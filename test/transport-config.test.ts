// test/transport-config.test.ts
// node:test + tsx per core gospel D-004
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertTransport, type SwISDLibp2pConfig } from '../src/network/libp2p.js';
import { SwISDError } from '../src/errors.js';

test('default transport resolves to tcp-mdns', () => {
  const config: SwISDLibp2pConfig = { listenPort: 4102 };
  assert.equal(assertTransport(config), 'tcp-mdns');
});

test('explicit tcp-mdns passes through', () => {
  assert.equal(assertTransport({ listenPort: 4102, transport: 'tcp-mdns' }), 'tcp-mdns');
});

test('explicit tailscale passes through', () => {
  assert.equal(assertTransport({ listenPort: 4102, transport: 'tailscale' }), 'tailscale');
});

test('unknown transport value fails fast', () => {
  assert.throws(
    () => assertTransport({ listenPort: 4102, transport: 'carrier-pigeon' as never }),
    SwISDError
  );
});
