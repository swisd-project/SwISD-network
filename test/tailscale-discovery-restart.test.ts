// test/tailscale-discovery-restart.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TailnetPeerDiscoveryService } from '../src/network/libp2p.js';

// A real, parseable peer id — minted once via @libp2p/crypto/keys, same id as
// test/tailscale-discovery.test.ts (peerIdFromString rejects fabricated strings).
const node2Id = '12D3KooWCAJHj5mFD5rpr4RaVPMbfa3VEFZsdkMAUmM23d9WrdbT';

test('consume loop survives a listPeers rejection and re-enters', async () => {
  let calls = 0;
  const source = {
    async *[Symbol.asyncIterator]() {
      calls += 1;
      if (calls === 1) throw new Error('daemon hiccup'); // first pass rejects
      if (calls === 2) yield { detail: { id: node2Id as never, multiaddrs: [] } };
      // second pass yields one peer then ends (idle) — bridge must re-enter with backoff
    },
    stop() { /* no-op */ },
  };
  const service = new TailnetPeerDiscoveryService(source as never, { backoffMs: 10 });
  const received: unknown[] = [];
  const listener = (evt: CustomEvent): void => received.push(evt.detail);
  service.addEventListener('peer', listener);
  await service.start();
  const deadline = Date.now() + 12_000;
  while (received.length === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await service.stop();
  assert.equal(received.length, 1, 'bridge recovered from rejection and delivered the peer event');
});
