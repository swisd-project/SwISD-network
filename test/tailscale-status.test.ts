// test/tailscale-status.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTailscaleStatus } from '../src/network/tailscale/status.js';

const FIXTURE = {
  BackendState: 'Running',
  Self: { TailscaleIPs: ['100.64.0.1'], DNSName: 'node1.tailnet-name.ts.net.', Online: true },
  Peer: {
    'peer-key-2': { TailscaleIPs: ['100.64.0.2'], DNSName: 'node2.tailnet-name.ts.net.', Online: true },
    'peer-key-3': { TailscaleIPs: ['100.64.0.3'], DNSName: 'node3.tailnet-name.ts.net.', Online: false },
  },
};

test('parseTailscaleStatus returns self + online peers only', () => {
  const status = parseTailscaleStatus(FIXTURE);
  assert.equal(status.backendState, 'Running');
  assert.deepEqual(status.selfIp, '100.64.0.1');
  assert.deepEqual(
    status.onlinePeers.map((p) => p.ip),
    ['100.64.0.2']
  );
});

test('non-running backend state is reported, peers still parsed', () => {
  const status = parseTailscaleStatus({ ...FIXTURE, BackendState: 'NeedsLogin' });
  assert.equal(status.backendState, 'NeedsLogin');
});

test('garbage input throws', () => {
  assert.throws(() => parseTailscaleStatus({ Peer: 'nope' }));
});
