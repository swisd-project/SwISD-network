// 1. Relative path: src/network/libp2p.ts
// 2. Description: Factory function to initialize and configure the libp2p node for the SwISD swarm, including gossip routing, ping, and backpressure.
// 3. Expects: Network configuration, optional protobuf-encoded private key, and router dependencies including a load score evaluator.
// 4. Provides: A fully typed, strictly configured libp2p node instance with TCP, mDNS, Noise, Yamux, Gossipsub, Ping, and active routing.

import { createLibp2p } from 'libp2p';
import { tcp } from '@libp2p/tcp';
import { mdns } from '@libp2p/mdns';
import { noise } from '@chainsafe/libp2p-noise';
import { yamux } from '@chainsafe/libp2p-yamux';
import { gossipsub, type GossipSub } from '@libp2p/gossipsub';
import { ping } from '@libp2p/ping';
import { privateKeyFromProtobuf } from '@libp2p/crypto/keys';
import { peerIdFromString } from '@libp2p/peer-id';
import type { PrivateKey, Libp2p, PeerId, Stream, PeerInfo } from '@libp2p/interface';
import { CHUNK_PROTOCOL } from '../models/framing.js';
import { createHash } from 'node:crypto';

import type { GossipMessage, GossipPayload, TaskResultPayload, TaskHistoryEvent, ReputationEvent } from '../types.js';
import { initEgressTunnel, type EgressTunnelDependencies } from './router/egressTunnel.js';
import { handleIncomingGossipMessage } from './router/gossipRouter.js';
import type { GossipRouterDependencies } from './router/index.js';
import type { TrustRegistry } from '../peer/index.js';
import type { ExecutorRegistry } from '../executor/index.js';
import type { ReputationLog } from '../crdt/index.js';
import { SwISDError, BackpressureError } from '../errors.js';
import { TypedEventEmitter } from 'main-event';
import type { DaemonManager } from './tailscale/daemon.js';
import { createTailnetDiscovery, type HealthProbe, type TailnetDiscovery } from './tailscale/discovery.js';
import type { ModelRegistry } from 'swisd-core/models';
import { createModelSeederHandler } from '../models/seeder.js';

export type SwISDTransport = 'tcp-mdns' | 'tailscale';

export interface SwISDLibp2pConfig {
  readonly listenPort: number;
  readonly privateKeyBytes?: Uint8Array;
  /** Transport selection; default 'tcp-mdns' (GOSPEL D-101). */
  readonly transport?: SwISDTransport;
}

/** Resolve and validate the transport selection before any node assembly (GOSPEL D-101). */
export function assertTransport(config: SwISDLibp2pConfig): SwISDTransport {
  if (config.transport === undefined) return 'tcp-mdns';
  if (config.transport !== 'tcp-mdns' && config.transport !== 'tailscale') {
    throw new SwISDError('ERR_INVALID_STATE', `Unknown transport: ${String(config.transport)}`);
  }
  return config.transport;
}

/** Resolve the listen multiaddrs per transport (D-101; guard per spec §5 error table). */
export function buildListenAddrs(config: SwISDLibp2pConfig, tailnetIp?: string): string[] {
  const transport = assertTransport(config);
  if (transport === 'tailscale') {
    if (!tailnetIp) {
      throw new SwISDError('ERR_TAILSCALE_NOT_READY', 'tailscale transport requires a tailnet IP');
    }
    return [`/ip4/${tailnetIp}/tcp/${config.listenPort}`];
  }
  return [`/ip4/0.0.0.0/tcp/${config.listenPort}`];
}

export interface SwISDNodeDependencies {
  readonly trustRegistry: TrustRegistry;
  readonly executorRegistry: ExecutorRegistry;
  readonly reputationLog: ReputationLog;
  readonly getCapablePeers: (requiredType: string) => ReadonlyArray<string>;
  readonly onTaskResultReceived: (result: TaskResultPayload, senderPeerId: string) => Promise<void>;
  readonly onReputationEvent: (event: ReputationEvent) => void;
  readonly getTaskLatencyMs: (taskId: string) => number;
  readonly onTaskPreempted: (taskId: string, event: TaskHistoryEvent) => void;
  readonly getLoadScore: () => number;
  readonly tryConsumeGossipToken: () => boolean;
  readonly modelRegistry: ModelRegistry;
  readonly deliveryRoot: string;
  /** Required only when transport is 'tailscale' (D-102). The host owns daemon lifecycle; the network owns the law. */
  readonly tailscale?: { readonly daemon: DaemonManager };
}

export interface PingService {
  ping(peerId: PeerId): Promise<number>;
}

export interface SwISDServiceMap {
  pubsub: GossipSub;
  ping: PingService;
  [key: string]: unknown;
}

export type SwISDNode = Libp2p<SwISDServiceMap>;

const TAILNET_DISCOVERY_PASS_BACKOFF_DEFAULT_MS = 10_000;

interface TailnetPeerDiscoveryOptions {
  /** Backoff between discovery passes; overridable for tests. */
  readonly backoffMs?: number;
}

/**
 * Bridge the async-iterable tailnet discovery stream (D-104) onto the real
 * PeerDiscovery interface of @libp2p/interface, which is EVENT-based: a
 * TypedEventTarget emitting CustomEvent<'peer', PeerInfo>, started as a
 * Startable service. Our source ENDS its stream on an idle pass, so this
 * consumer re-enters iteration for the next cycle until stop(), backing off
 * between passes so an idle tailnet cannot spin on the status endpoint.
 */
/** Exported for tests (test/tailscale-discovery-restart.test.ts); production wires it via createSwISDNode. */
export class TailnetPeerDiscoveryService extends TypedEventEmitter<{ peer: CustomEvent<PeerInfo> }> {
  private readonly source: TailnetDiscovery;
  private readonly backoffMs: number;
  private running = false;

  constructor(source: TailnetDiscovery, options?: TailnetPeerDiscoveryOptions) {
    super();
    this.source = source;
    this.backoffMs = options?.backoffMs ?? TAILNET_DISCOVERY_PASS_BACKOFF_DEFAULT_MS;
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    void this.consume();  // guarded below: a failed pass degrades for one cycle, not amputated
  }

  async stop(): Promise<void> {
    this.running = false;
    this.source.stop();
  }

  private async consume(): Promise<void> {
    while (this.running) {
      try {
        for await (const evt of this.source) {
          if (!this.running) return;
          this.dispatchEvent(new CustomEvent('peer', { detail: evt.detail }));
        }
      } catch (error) {
        // Spec §5 error law: a transient daemon failure degrades for one cycle,
        // it does not kill discovery until node restart.
        console.warn('[TailnetDiscovery] discovery pass failed; retrying:', error);
      }
      // The pass ended (idle, stopped, or failed): re-enter for the next cycle.
      if (!this.running) return;
      await new Promise((resolve) => setTimeout(resolve, this.backoffMs));
    }
  }
}

export async function createSwISDNode(
  config: SwISDLibp2pConfig,
  deps: SwISDNodeDependencies
): Promise<SwISDNode> {
  let privateKey: PrivateKey | undefined;

  if (config.privateKeyBytes) {
    privateKey = await privateKeyFromProtobuf(config.privateKeyBytes);
  }

  const transport = assertTransport(config);
  let tailnetIp: string | undefined;
  let tailnetDiscovery: TailnetDiscovery | undefined;

  if (transport === 'tailscale') {
    const ts = deps.tailscale;
    if (!ts) {
      throw new SwISDError('ERR_TAILSCALE_NOT_READY', 'tailscale transport requires an injected daemon manager');
    }
    await ts.daemon.ensureRunning(); // config guard: fails fast before libp2p creation
    const status = await ts.daemon.status();
    tailnetIp = status.selfIp ?? undefined;
    // The /v1/health probe is built here, not injected: the admin surface is the
    // discovery law's own business (D-104), not a host dependency.
    const adminProbe: HealthProbe = async (ip) => {
      const res = await fetch(`http://${ip}:${config.listenPort}/v1/health`);
      if (!res.ok) throw new Error(`health probe failed: ${res.status}`);
      return (await res.json()) as { peerId: string; version: string; uptimeMs: number };
    };
    tailnetDiscovery = createTailnetDiscovery({
      listPeers: async () => (await ts.daemon.status()).onlinePeers,
      probe: adminProbe,
      listenPort: config.listenPort,
    });
  }

  const source = tailnetDiscovery;
  const peerDiscovery =
    source === undefined
      ? [mdns()]
      : [() => new TailnetPeerDiscoveryService(source)];

  const node = await createLibp2p<SwISDServiceMap>({
    privateKey,
    addresses: {
      listen: buildListenAddrs(config, tailnetIp),
    },
    transports: [tcp()],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    peerDiscovery,
    services: {
      pubsub: gossipsub({
        allowPublishToZeroTopicPeers: true,
        fallbackToFloodsub: false,
      }),
      ping: ping(),
    },
  });

  const localPeerId = node.peerId.toString();

  const signPayload = async (payloadToSign: string): Promise<Uint8Array> => {
    if (!privateKey) {
      throw new SwISDError('ERR_CRYPTO_VERIFICATION_FAILED', 'Cannot sign payload: private key missing');
    }
    const hash = createHash('sha256').update(payloadToSign).digest();
    return await privateKey.sign(hash);
  };

  const routerDeps: GossipRouterDependencies = {
    localPeerId,
    trustRegistry: deps.trustRegistry,
    reputationLog: deps.reputationLog,
    node,
    signPayload,
    onTaskPreempted: deps.onTaskPreempted,
    getLoadScore: deps.getLoadScore,
    tryConsumeGossipToken: deps.tryConsumeGossipToken,
    getCapablePeers: deps.getCapablePeers,
  };

  const egressDeps: EgressTunnelDependencies = {
    localPeerId,
    signPayload,
    onReputationEvent: deps.onReputationEvent,
    getTaskLatencyMs: deps.getTaskLatencyMs,
  };

  await initEgressTunnel(node, deps.onTaskResultReceived, egressDeps);

  const topic = 'swisd-gossip-v1';
  await node.services.pubsub.subscribe(topic);

  node.services.pubsub.addEventListener('message', (evt) => {
    if (evt.detail.topic !== topic) return;

    // Trust boundary: the transport-authenticated peer is the only identity we honor.
    // Gossipsub runs StrictSign — incoming messages are SignedMessage with `from`.
    if (evt.detail.type !== 'signed') {
      console.warn('[Libp2p] Unsigned gossip message. Dropping.');
      return;
    }
    const fromPeerId = evt.detail.from;
    const fromPeerIdStr = fromPeerId.toString();

    try {
      const textDecoder = new TextDecoder();
      const parsed = JSON.parse(textDecoder.decode(evt.detail.data)) as unknown;

      if (!isValidGossipMessage(parsed)) {
        console.warn(`[Libp2p] Invalid GossipMessage structure from ${fromPeerIdStr}. Dropping.`);
        return;
      }

      // Cryptographic trust boundary: verify the signature over the canonical
      // (re-serialized) message against the transport peer's own public key.
      const messageToVerify = {
        messageId: parsed.messageId,
        senderPeerId: parsed.senderPeerId,
        timestamp: parsed.timestamp,
        ttlBloom: parsed.ttlBloom,
        payload: parsed.payload,
      };
      const payloadString = JSON.stringify(messageToVerify);
      const hash = createHash('sha256').update(payloadString).digest();
      const publicKey = fromPeerId.publicKey;
      if (!publicKey) {
        console.warn(`[Libp2p] No public key for transport peer ${fromPeerIdStr}. Dropping.`);
        return;
      }
      const verified = publicKey.verify(hash, parsed.signature);
      if (!verified) {
        console.warn(`[Libp2p] Signature verification failed for peer ${fromPeerIdStr}. Dropping.`);
        return;
      }

      // The transport peer is the effective sender — override the payload field.
      const authenticatedMessage: GossipMessage<GossipPayload> = {
        ...parsed,
        senderPeerId: fromPeerIdStr,
      };

      handleIncomingGossipMessage(authenticatedMessage, routerDeps).catch((error) => {
        if (error instanceof BackpressureError) {
          console.debug(`[Libp2p] Backpressure: ${error.message}`);
        } else {
          console.error(`[Libp2p] GossipRouter error for message ${authenticatedMessage.messageId}:`, error);
        }
      });
    } catch (error) {
      console.error(`[Libp2p] Failed to parse gossip message from ${fromPeerIdStr}:`, error);
    }
  });

  const seederHandler = createModelSeederHandler(deps.modelRegistry, deps.deliveryRoot);
  node.handle(CHUNK_PROTOCOL, async (stream: Stream) => {
    await seederHandler(stream);
  });

  return node;
}

export async function dialChunkStream(node: SwISDNode, peerId: string | PeerId): Promise<Stream> {
  const target = typeof peerId === 'string' ? peerIdFromString(peerId) : peerId;
  return await node.dialProtocol(target, CHUNK_PROTOCOL);
}

function isValidGossipMessage(msg: unknown): msg is GossipMessage<GossipPayload> {
  const m = msg as Record<string, unknown>;
  return (
    typeof m?.messageId === 'string' &&
    typeof m?.senderPeerId === 'string' &&
    typeof m?.timestamp === 'number' &&
    typeof m?.ttlBloom === 'object' &&
    m.ttlBloom !== null &&
    'filter' in m.ttlBloom &&
    'hashFunctionsCount' in m.ttlBloom &&
    m?.signature instanceof Uint8Array &&
    typeof m?.payload === 'object' &&
    m?.payload !== null
  );
}