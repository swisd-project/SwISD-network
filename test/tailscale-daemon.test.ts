// test/tailscale-daemon.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDaemonManager, type DaemonCommands } from '../src/network/tailscale/daemon.js';

function fakeCommands(over: Partial<DaemonCommands> = {}): DaemonCommands & { log: string[] } {
  const log: string[] = [];
  return {
    log,
    async isSystemDaemonPresent() { log.push('detect'); return over.isSystemDaemonPresent ?? false; },
    async binaryPresent() { log.push('bin'); return over.binaryPresent ?? true; },
    async spawnUserspace() { log.push('spawn'); },
    async ensureLoggedIn() { log.push('login'); return over.ensureLoggedIn ?? { backendState: 'Running', selfIp: '100.64.0.9', onlinePeers: [] }; },
    stop() { log.push('stop'); },
  };
}

test('attaches when a system daemon is present (no spawn)', async () => {
  const cmd = fakeCommands({ isSystemDaemonPresent: true });
  const mgr = createDaemonManager(cmd);
  await mgr.ensureRunning();
  assert.deepEqual(cmd.log, ['detect', 'login']);
});

test('spawns userspace daemon when absent and binary is managed', async () => {
  const cmd = fakeCommands();
  const mgr = createDaemonManager(cmd);
  await mgr.ensureRunning();
  assert.deepEqual(cmd.log, ['detect', 'bin', 'spawn', 'login']);
});

test('ensureRunning is idempotent (no re-login when already running)', async () => {
  const cmd = fakeCommands();
  const mgr = createDaemonManager(cmd);
  await mgr.ensureRunning();
  await mgr.ensureRunning();
  assert.deepEqual(cmd.log, ['detect', 'bin', 'spawn', 'login']);
});

test('spawn with missing managed binary is a hard error (never unverified)', async () => {
  const cmd = fakeCommands({ binaryPresent: false });
  const mgr = createDaemonManager(cmd);
  await assert.rejects(mgr.ensureRunning(), (err: unknown) => err instanceof Error && (err as { code?: string }).code === 'ERR_TAILSCALE_BINARY_MISSING');
});

test('stop() resets the running state (next ensureRunning re-runs the ladder)', async () => {
  const cmd = fakeCommands();
  const mgr = createDaemonManager(cmd);
  await mgr.ensureRunning();
  mgr.stop();
  await mgr.ensureRunning();
  assert.equal(cmd.log.filter((entry) => entry === 'login').length, 2);
});

// ---- A3b concurrency laws ----

test('concurrent ensureRunning calls produce a single ladder run', async () => {
  const cmd = fakeCommands();
  const origLogin = cmd.ensureLoggedIn;
  let loginCalls = 0;
  cmd.ensureLoggedIn = async () => {
    loginCalls += 1;
    await new Promise((r) => setTimeout(r, 20));
    return origLogin.call(cmd);
  };
  const mgr = createDaemonManager(cmd);
  await Promise.all([mgr.ensureRunning(), mgr.ensureRunning(), mgr.ensureRunning()]);
  assert.equal(loginCalls, 1);
  assert.deepEqual(cmd.log.filter((e) => e === 'spawn').length, 1);
});

test('spawn success + login failure -> retry re-attaches without re-spawning', async () => {
  const cmd = fakeCommands({ ensureLoggedIn: { backendState: 'NeedsLogin', selfIp: null, onlinePeers: [] } });
  const mgr = createDaemonManager(cmd);
  await assert.rejects(mgr.ensureRunning(), (err: unknown) =>
    err instanceof Error && (err as { code?: string }).code === 'ERR_TAILSCALE_NOT_LOGGED_IN');
  assert.deepEqual(cmd.log, ['detect', 'bin', 'spawn', 'login']);
  cmd.ensureLoggedIn = async () => { cmd.log.push('login'); return { backendState: 'Running', selfIp: '100.64.0.9', onlinePeers: [] }; };
  await mgr.ensureRunning();
  assert.deepEqual(cmd.log, ['detect', 'bin', 'spawn', 'login', 'login']);
  assert.deepEqual(cmd.log.filter((e) => e === 'spawn').length, 1);
});

test('stop() during in-flight ladder: running stays false against the stopped daemon', async () => {
  const cmd = fakeCommands();
  const origLogin = cmd.ensureLoggedIn;
  cmd.ensureLoggedIn = async () => {
    await new Promise((r) => setTimeout(r, 20));
    return origLogin.call(cmd);
  };
  const mgr = createDaemonManager(cmd);
  const p = mgr.ensureRunning();
  await new Promise((r) => setTimeout(r, 5));
  mgr.stop();
  await p;
  // ladder resolved but stop won: next ensureRunning must re-run the whole ladder
  await mgr.ensureRunning();
  assert.equal(cmd.log.filter((e) => e === 'spawn').length, 2);
});

test('after stop(), a new ensureRunning converges to running=true (idempotence restored)', async () => {
  const cmd = fakeCommands();
  const mgr = createDaemonManager(cmd);
  await mgr.ensureRunning();
  mgr.stop();
  await mgr.ensureRunning(); // re-runs the ladder
  await mgr.ensureRunning(); // must be idempotent: NO additional ladder calls
  assert.equal(cmd.log.filter((e) => e === 'login').length, 2);
  assert.equal(cmd.log.filter((e) => e === 'spawn').length, 2);
});
