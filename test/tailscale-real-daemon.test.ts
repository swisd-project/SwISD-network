// test/tailscale-real-daemon.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRealDaemonCommands, type DaemonRuntime } from '../src/network/tailscale/realDaemon.js';

function fakeRuntime(opts: {
  existing?: string[];
  socketAppearsAfterPolls?: number;
  statusJson?: Record<string, unknown>;
  loginOutput?: string;
  execFileDelayMs?: number;
} = {}): DaemonRuntime & { spawns: Array<{ file: string; args: string[] }>; polls: string[] } {
  const spawns: Array<{ file: string; args: string[] }> = [];
  const polls: string[] = [];
  let pollCount = 0;
  const paths = new Set(opts.existing ?? []);
  return {
    spawns,
    polls,
    existsSync(path: string): boolean {
      polls.push(path);
      pollCount += 1;
      if (opts.socketAppearsAfterPolls !== undefined && path.endsWith('tailscaled.sock')) {
        if (pollCount >= opts.socketAppearsAfterPolls) paths.add(path);
      }
      return paths.has(path);
    },
    async execFile(file: string, args: string[], o: { timeout?: number }) {
      if (opts.execFileDelayMs) await new Promise((r) => setTimeout(r, opts.execFileDelayMs));
      if (args.includes('status')) {
        return { stdout: JSON.stringify(opts.statusJson ?? { BackendState: 'Running', Peer: {} }), stderr: '' };
      }
      return { stdout: opts.loginOutput ?? '', stderr: opts.loginOutput ?? '' };
    },
    spawn(file: string, args: string[]) {
      spawns.push({ file, args });
      return { unref() {}, pid: 4242 };
    },
  };
}

test('isSystemDaemonPresent: true when the system socket exists', async () => {
  const rt = fakeRuntime({ existing: ['/var/run/tailscale/tailscaled.sock'] });
  const cmds = createRealDaemonCommands({ stateDir: '/tmp/x' }, rt);
  assert.equal(await cmds.isSystemDaemonPresent(), true);
  assert.deepEqual(rt.spawns, []);
});

test('isSystemDaemonPresent: false without socket and failing system CLI', async () => {
  const rt = fakeRuntime();
  (rt as { execFile }).execFile = async () => { throw new Error('no daemon'); };
  const cmds = createRealDaemonCommands({ stateDir: '/tmp/x' }, rt);
  assert.equal(await cmds.isSystemDaemonPresent(), false);
});

test('spawnUserspace: exact args, detached, waits for socket appearance', async () => {
  const rt = fakeRuntime({ socketAppearsAfterPolls: 3 });
  const cmds = createRealDaemonCommands({ stateDir: '/tmp/x', pollIntervalMs: 1 }, rt);
  await cmds.spawnUserspace();
  assert.equal(rt.spawns.length, 1);
  assert.deepEqual(rt.spawns[0].args, [
    '--tun=userspace-networking',
    '--state=/tmp/x/tailscaled.state',
    '--socket=/tmp/x/tailscaled.sock',
  ]);
});

test('spawnUserspace: timeout -> ERR_TAILSCALE_SPAWN_FAILED', async () => {
  const rt = fakeRuntime();
  const cmds = createRealDaemonCommands({ stateDir: '/tmp/x', timeoutMs: 30, pollIntervalMs: 1 }, rt);
  await assert.rejects(cmds.spawnUserspace(), (err: unknown) =>
    err instanceof Error && (err as { code?: string }).code === 'ERR_TAILSCALE_SPAWN_FAILED');
});

test('ensureLoggedIn: NeedsLogin triggers exactly one login spawn and returns the view', async () => {
  const rt = fakeRuntime({ statusJson: { BackendState: 'NeedsLogin', Peer: {} } });
  const cmds = createRealDaemonCommands({ stateDir: '/tmp/x' }, rt);
  const view = await cmds.ensureLoggedIn();
  assert.equal(view.backendState, 'NeedsLogin');
  assert.equal(rt.spawns.length, 1);
  assert.deepEqual(rt.spawns[0].args, ['--socket=/tmp/x/tailscaled.sock', 'login']);
  // second call: still NeedsLogin but login is latched — no second trigger
  await cmds.ensureLoggedIn();
  assert.equal(rt.spawns.length, 1);
});

test('ensureLoggedIn: Running state does not trigger login', async () => {
  const rt = fakeRuntime({ statusJson: { BackendState: 'Running', Peer: {} } });
  const cmds = createRealDaemonCommands({ stateDir: '/tmp/x' }, rt);
  const view = await cmds.ensureLoggedIn();
  assert.equal(view.backendState, 'Running');
  assert.equal(rt.spawns.length, 0);
});

test('getLoginUrl: extracts login URL, null when absent', async () => {
  const rt = fakeRuntime({ loginOutput: 'To authenticate, visit:\n\n\thttps://login.tailscale.com/a/abc123\n' });
  const cmds = createRealDaemonCommands({ stateDir: '/tmp/x' }, rt);
  assert.match(await cmds.getLoginUrl(), /^https:\/\/login\.tailscale\.com\/a\/abc123$/);

  const rt2 = fakeRuntime({ loginOutput: 'nothing here' });
  const cmds2 = createRealDaemonCommands({ stateDir: '/tmp/x' }, rt2);
  assert.equal(await cmds2.getLoginUrl(), null);
});

test('stop(): kills the spawned child only when we own it', async () => {
  const rt = fakeRuntime({ socketAppearsAfterPolls: 1 });
  let killed = 0;
  (rt as { spawn }).spawn = (file: string, args: string[]) => {
    rt.spawns.push({ file, args });
    return { unref() {}, pid: 1, kill() { killed += 1; } };
  };
  const cmds = createRealDaemonCommands({ stateDir: '/tmp/x', pollIntervalMs: 1 }, rt);
  await cmds.spawnUserspace();
  cmds.stop();
  assert.equal(killed, 1);
  const rt2 = fakeRuntime();
  const cmds2 = createRealDaemonCommands({ stateDir: '/tmp/x' }, rt2);
  cmds2.stop(); // attached case: no-op, must not throw
  assert.equal(rt2.spawns.length, 0);
});

test('spawnUserspace: timeout kills the spawned child before throwing', async () => {
  const rt = fakeRuntime();
  let killed: string | undefined;
  (rt as { spawn: DaemonRuntime['spawn'] }).spawn = (file: string, args: string[]) => {
    rt.spawns.push({ file, args });
    return { unref() {}, pid: 1, kill(signal?: string) { killed = signal; return true; } };
  };
  const cmds = createRealDaemonCommands({ stateDir: '/tmp/x', timeoutMs: 20, pollIntervalMs: 1 }, rt);
  await assert.rejects(cmds.spawnUserspace(), (err: unknown) =>
    err instanceof Error && (err as { code?: string }).code === 'ERR_TAILSCALE_SPAWN_FAILED');
  assert.equal(killed, 'SIGTERM');
});

test('ensureLoggedIn: regression from Running re-arms the login latch', async () => {
  const rt = fakeRuntime();
  let state = 'Running';
  (rt as { execFile: DaemonRuntime['execFile'] }).execFile = async (_file: string, args: string[]) => {
    if (args.includes('status')) return { stdout: JSON.stringify({ BackendState: state, Peer: {} }), stderr: '' };
    return { stdout: '', stderr: '' };
  };
  const cmds = createRealDaemonCommands({ stateDir: '/tmp/x' }, rt);
  await cmds.ensureLoggedIn(); // Running: no trigger
  assert.equal(rt.spawns.length, 0);
  state = 'NeedsLogin';
  await cmds.ensureLoggedIn(); // first regression: triggers login, latch set
  assert.equal(rt.spawns.length, 1);
  state = 'Running';
  await cmds.ensureLoggedIn();
  state = 'NeedsLogin';
  await cmds.ensureLoggedIn(); // regression AFTER having been Running: must trigger again
  assert.equal(rt.spawns.length, 2);
});
