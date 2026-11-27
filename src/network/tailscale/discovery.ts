// 1. Relative path: src/network/tailscale/discovery.ts
// 2. Description: Tailnet peer discovery — replaces mDNS in tailscale mode (D-104). Peers are identified
//    by probing the existing admin /v1/health surface (peerId already exposed there); identity comes
//    from the swarm itself, the tailnet only supplies reachability.
// 3. Expects: A peer list provider (from tailscale status), an async health probe, the admin listen port.
// 4. Provides: An async-iterable peer stream of libp2p PeerInfo for reachable swarm nodes; stop() ends it.

import { peerIdFromString } from '@libp2p/peer-id';
import { multiaddr } from '@multiformats/multiaddr';
import type { PeerInfo } from '@libp2p/interface';
import type { TailscalePeerView } from './status.js';

export interface HealthProbeResult {
  readonly peerId: string;
  readonly version: string;
  readonly uptimeMs: number;
}

export type HealthProbe = (ip: string) => Promise<HealthProbeResult>;

export interface TailnetDiscoveryDeps {
  listPeers(): Promise<readonly TailscalePeerView[]>;
  probe: HealthProbe;
  listenPort: number;
}

export interface TailnetDiscovery extends AsyncIterable<{ detail: PeerInfo }> {
  stop(): void;
}

const POLL_INTERVAL_MS = 10_000;

export function createTailnetDiscovery(deps: TailnetDiscoveryDeps): TailnetDiscovery {
  let stopped = false;
  return {
    async *[Symbol.asyncIterator]() {
      while (!stopped) {
        const peers = await deps.listPeers();
        let found = false;
        for (const peer of peers) {
          if (stopped) return;
          try {
            const health = await deps.probe(peer.ip);
            found = true;
            yield {
              detail: {
                id: peerIdFromString(health.peerId),
                multiaddrs: [multiaddr(`/ip4/${peer.ip}/tcp/${deps.listenPort}`)],
              },
            };
          } catch {
            // Not a swarm node (or temporarily unreachable) — skip.
          }
        }
        // A pass that finds nothing completes the stream: an async generator can only
        // resolve next() on yield or return, so an idle pass must end it rather than
        // pend forever. Callers re-enter iteration for the next poll cycle.
        if (!found || stopped) return;
        await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
      }
    },
    stop() {
      stopped = true;
    },
  };
}
