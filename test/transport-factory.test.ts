// 1. Relative path: test/transport-factory.test.ts
// 2. Description: Transport factory branch (D-101/D-102) — listen-address resolution per transport.
// 3. Expects: Nothing (pure function tests).
// 4. Provides: Proof that tcp-mdns listens on all interfaces and tailscale pins to the tailnet IP.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildListenAddrs } from '../src/network/libp2p.js';

test('tcp-mdns listens on all interfaces (unchanged default)', () => {
  assert.deepEqual(buildListenAddrs({ listenPort: 4102 }), ['/ip4/0.0.0.0/tcp/4102']);
});

test('tailscale listens on the tailnet IP only', () => {
  assert.deepEqual(
    buildListenAddrs({ listenPort: 4102, transport: 'tailscale' }, '100.64.0.9'),
    ['/ip4/100.64.0.9/tcp/4102']
  );
});

test('tailscale without a tailnet IP fails fast (config guard)', () => {
  assert.throws(() => buildListenAddrs({ listenPort: 4102, transport: 'tailscale' }, undefined));
});
