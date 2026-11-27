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
