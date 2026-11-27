// test/tailscale-discovery.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTailnetDiscovery, type HealthProbe } from '../src/network/tailscale/discovery.js';

// A real, parseable peer id — '12D3KooWNode2' from the draft plan is not a valid
// libp2p peer id string (peerIdFromString rejects it: "Incorrect length"); this one
// was minted once via @libp2p/crypto/keys generateKeyPair + peerIdFromPrivateKey.
const node2Id = '12D3KooWCAJHj5mFD5rpr4RaVPMbfa3VEFZsdkMAUmM23d9WrdbT';

const fakeProbe: HealthProbe = async (ip) =>
  ip === '100.64.0.2'
    ? { peerId: node2Id, version: '0.1.0', uptimeMs: 1 }
    : Promise.reject(new Error('not a swarm node'));

test('emits PeerInfo only for tailnet peers answering /v1/health', async () => {
  const discovery = createTailnetDiscovery({
    listPeers: async () => [{ ip: '100.64.0.2', dnsName: 'n2.ts.net.' }, { ip: '100.64.0.3', dnsName: 'n3.ts.net.' }],
    probe: fakeProbe,
    listenPort: 4102,
  });
  const peers: { id: string; addrs: string[] }[] = [];
  for await (const evt of discovery) {
    peers.push({ id: evt.detail.id.toString(), // PeerInfo's field is multiaddrs (the plan's draft used 'addrs' — shape reality).
      addrs: evt.detail.multiaddrs.map((a) => a.toString()) });
    break; // one pass suffices for the assertion
  }
  discovery.stop();
  assert.deepEqual(peers, [{ id: node2Id, addrs: ['/ip4/100.64.0.2/tcp/4102'] }]);
});

test('stop() ends the iteration instead of polling forever', async () => {
  const discovery = createTailnetDiscovery({
    listPeers: async () => [],
    probe: fakeProbe,
    listenPort: 4102,
  });
  const iterator = discovery[Symbol.asyncIterator]();
  const first = await iterator.next(); // empty poll; pass completes without yields
  discovery.stop();
  const second = await iterator.next();
  assert.equal(second.done, true);
});
