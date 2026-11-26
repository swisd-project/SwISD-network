<!--
- Path: 13_swisd-network/mcp/specs/tailscale-transport-plan-2026-11-27.md
- Description: Implementation plan for the Tailscale transport spec (tailscale-transport-design-2026-11-27.md), bite-sized TDD tasks per domain.
- Input: The approved design spec; D-101…D-107 in GOSPEL.md; current factory/portal/bench code.
- Output: Task-by-task implementation; executed via subagent-driven-development or executing-plans.
- Provides: Exact files, code, commands, and expected outcomes for every task.
-->

# Tailscale Transport Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: use subagent-driven-development (recommended) or
> executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Add `transport: "tailscale"` beside the default `tcp-mdns` so swarm nodes reach each other over the internet, onboarded through the existing provisioning wizard.

**Architecture:** One libp2p node per swarm node (D-102); the factory in `13_swisd-network/src/network/libp2p.ts` branches on `config.transport` — tailscale swaps only the listen address (tailnet IP) and discovery (tailnet peer list via `/v1/health`). A new `src/network/tailscale/` module manages the daemon (attach-or-spawn userspace `tailscaled`) and discovery. Core's portal gains an *injected* `TailscaleAuthPort` (D-003: core imports nothing from network — the host injects the implementation). The cockpit bench extends its simulated backend for the new step.

**Tech Stack:** Node 22+, libp2p (unchanged protocols), `tailscale status --json` CLI-over-socket, node:test + tsx (core gospel D-004), SvelteKit bench (existing).

**Deviation from spec (owner-flagged, 2026-11-27):** QR rendering dropped — the wizard page is displayed on the phone that would scan it; a tappable auth-URL link replaces it. Spec §3/§4 mention "URL + QR"; QR is a backlog candidate if the owner insists.

---

## Phase A — 13_swisd-network (engine)

### Task A1: Transport field + validation

**Files:**
- Modify: `13_swisd-network/src/network/libp2p.ts` (config interface + guard)
- Test: `13_swisd-network/test/transport-config.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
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
```

- [ ] **Step 2: Run it** — `npm test` in `13_swisd-network`; expect FAIL (`assertTransport is not exported`).

- [ ] **Step 3: Write minimal implementation** — in `src/network/libp2p.ts`:

```ts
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
    throw new SwISDError('ERR_INVALID_CONFIG', `Unknown transport: ${String(config.transport)}`);
  }
  return config.transport;
}
```

- [ ] **Step 4: Run it** — `npm test`; expect PASS (4 tests).
- [ ] **Step 5: Commit** — `git add src/network/libp2p.ts test/transport-config.test.ts && git commit -m "Transport selection field + validation (D-101)"`

### Task A2: Tailnet status parser

**Files:**
- Create: `13_swisd-network/src/network/tailscale/status.ts`
- Test: `13_swisd-network/test/tailscale-status.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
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
```

- [ ] **Step 2: Run it** — `npm test`; expect FAIL (module missing).
- [ ] **Step 3: Implement** — `src/network/tailscale/status.ts`:

```ts
// 1. Relative path: src/network/tailscale/status.ts
// 2. Description: Strict parser for `tailscale status --json` output — self IP, backend state, online peers.
// 3. Expects: Parsed JSON from the tailscale CLI (or a test fixture).
// 4. Provides: parseTailscaleStatus — typed tailnet view used by daemon management and discovery (D-104).

export interface TailscalePeerView {
  readonly ip: string;
  readonly dnsName: string;
}

export interface TailscaleStatusView {
  readonly backendState: string;
  readonly selfIp: string | null;
  readonly onlinePeers: readonly TailscalePeerView[];
}

interface RawPeer {
  TailscaleIPs?: unknown;
  DNSName?: unknown;
  Online?: unknown;
}

function asStringArray(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

export function parseTailscaleStatus(data: unknown): TailscaleStatusView {
  const raw = data as { BackendState?: unknown; Self?: RawPeer; Peer?: unknown };
  if (typeof raw.BackendState !== 'string' || typeof raw.Peer !== 'object' || raw.Peer === null) {
    throw new Error('Unrecognized tailscale status JSON');
  }
  const peers = Object.values(raw.Peer as Record<string, RawPeer>).map<RawPeer>((p) => p ?? {});
  return {
    backendState: raw.BackendState,
    selfIp: asStringArray(raw.Self?.TailscaleIPs)[0] ?? null,
    onlinePeers: peers
      .filter((p) => p.Online === true && asStringArray(p.TailscaleIPs).length > 0)
      .map((p) => ({ ip: asStringArray(p.TailscaleIPs)[0], dnsName: typeof p.DNSName === 'string' ? p.DNSName : '' })),
  };
}
```

- [ ] **Step 4: Run it** — `npm test`; PASS.
- [ ] **Step 5: Commit** — `git add src/network/tailscale/ test/tailscale-status.test.ts && git commit -m "Tailnet status parser (D-104)"`

### Task A3: Daemon manager (attach-or-spawn)

**Files:**
- Create: `13_swisd-network/src/network/tailscale/daemon.ts`
- Test: `13_swisd-network/test/tailscale-daemon.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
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

test('spawn with missing managed binary is a hard error (never unverified)', async () => {
  const cmd = fakeCommands({ binaryPresent: false });
  const mgr = createDaemonManager(cmd);
  await assert.rejects(mgr.ensureRunning(), /ERR_TAILSCALE_BINARY_MISSING/);
});
```

- [ ] **Step 2: Run it** — `npm test`; FAIL (module missing).
- [ ] **Step 3: Implement** — `src/network/tailscale/daemon.ts`:

```ts
// 1. Relative path: src/network/tailscale/daemon.ts
// 2. Description: Tailscale daemon lifecycle — attach to a system tailscaled, else spawn per-user userspace; CLI over socket (D-103).
// 3. Expects: A DaemonCommands adapter (real: child_process + fs; tests: fakes). SwISDError from core errors.
// 4. Provides: createDaemonManager().ensureRunning() — idempotent; status() passthrough for discovery/config guard.

import { SwISDError } from '../../errors.js';
import type { TailscaleStatusView } from './status.js';

export interface DaemonCommands {
  isSystemDaemonPresent(): Promise<boolean>;
  binaryPresent(): Promise<boolean>;
  spawnUserspace(): Promise<void>;
  ensureLoggedIn(): Promise<TailscaleStatusView>;
  stop(): void;
}

export interface DaemonManager {
  ensureRunning(): Promise<void>;
  status(): Promise<TailscaleStatusView>;
  stop(): void;
}

export function createDaemonManager(commands: DaemonCommands): DaemonManager {
  let running = false;
  return {
    async ensureRunning(): Promise<void> {
      if (running) return;
      if (!(await commands.isSystemDaemonPresent())) {
        if (!(await commands.binaryPresent())) {
          throw new SwISDError('ERR_TAILSCALE_BINARY_MISSING', 'No system tailscaled and no managed binary available');
        }
        await commands.spawnUserspace();
      }
      const status = await commands.ensureLoggedIn();
      if (status.backendState !== 'Running') {
        throw new SwISDError('ERR_TAILSCALE_NOT_LOGGED_IN', `Daemon state: ${status.backendState}`);
      }
      running = true;
    },
    async status(): Promise<TailscaleStatusView> {
      return await commands.ensureLoggedIn();
    },
    stop(): void {
      commands.stop();
      running = false;
    },
  };
}
```

> The real `DaemonCommands` adapter (child_process spawning `tailscaled --tun=userspace-networking --state=… --socket=…`, `tailscale --socket=… status --json`, managed-binary fetch into a state dir with checksum verification) lands as **Task A3b** — same test pattern, fakes swapped for the real socket path. Kept as a separate task so A3's law (attach-or-spawn, never an unverified binary) is proven before the process plumbing exists.

- [ ] **Step 4: Run it** — `npm test`; PASS.
- [ ] **Step 5: Commit** — `git add src/network/tailscale/daemon.ts test/tailscale-daemon.test.ts && git commit -m "Tailscale daemon manager law (D-103)"`

### Task A4: Tailnet peer discovery

**Files:**
- Create: `13_swisd-network/src/network/tailscale/discovery.ts`
- Test: `13_swisd-network/test/tailscale-discovery.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
// test/tailscale-discovery.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTailnetDiscovery, type HealthProbe } from '../src/network/tailscale/discovery.js';

const fakeProbe: HealthProbe = async (ip) =>
  ip === '100.64.0.2'
    ? { peerId: '12D3KooWNode2', version: '0.1.0', uptimeMs: 1 }
    : Promise.reject(new Error('not a swarm node'));

test('emits PeerInfo only for tailnet peers answering /v1/health', async () => {
  const discovery = createTailnetDiscovery({
    listPeers: async () => [{ ip: '100.64.0.2', dnsName: 'n2.ts.net.' }, { ip: '100.64.0.3', dnsName: 'n3.ts.net.' }],
    probe: fakeProbe,
    listenPort: 4102,
  });
  const peers: { id: string; addrs: string[] }[] = [];
  for await (const evt of discovery) {
    peers.push({ id: evt.detail.id.toString(), addrs: evt.detail.addrs.map((a) => a.toString()) });
  }
  assert.deepEqual(peers, [{ id: '12D3KooWNode2', addrs: ['/ip4/100.64.0.2/tcp/4102'] }]);
});
```

- [ ] **Step 2: Run it** — `npm test`; FAIL.
- [ ] **Step 3: Implement** — `src/network/tailscale/discovery.ts`:

```ts
// 1. Relative path: src/network/tailscale/discovery.ts
// 2. Description: Tailnet peer discovery — replaces mDNS in tailscale mode (D-104). Peers are identified
//    by probing the existing admin /v1/health surface (peerId already exposed there); identity comes
//    from the swarm itself, the tailnet only supplies reachability.
// 3. Expects: A peer list provider (from tailscale status), an async health probe, the admin listen port.
// 4. Provides: An async-iterable peer stream of libp2p PeerInfo for reachable swarm nodes.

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

export function createTailnetDiscovery(deps: TailnetDiscoveryDeps): TailnetDiscovery {
  let stopped = false;
  return {
    // One pass per poll interval; the for-await consumer (factory) decides cadence via next().
    async *[Symbol.asyncIterator]() {
      while (!stopped) {
        const peers = await deps.listPeers();
        for (const peer of peers) {
          if (stopped) return;
          try {
            const health = await deps.probe(peer.ip);
            yield {
              detail: {
                id: peerIdFromString(health.peerId),
                multiaddrs: [multiaddr(`/ip4/${peer.ip}/tcp/${deps.listenPort}`)],
              },
            };
          } catch {
            // Not a swarm node (or temporarily unreachable) — skip silently; next poll retries.
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 10_000));
      }
    },
    stop() {
      stopped = true;
    },
  };
}
```

> The real `probe` adapter (HTTP GET `http://<ip>:<port>/v1/health` → `{ peerId, version, uptimeMs }`, response already shipped by `src/admin/server.ts:211`) is a 10-line function included in **Task A5** where it gets wired into the factory.

- [ ] **Step 4: Run it** — `npm test`; PASS.
- [ ] **Step 5: Commit** — `git add src/network/tailscale/discovery.ts test/tailscale-discovery.test.ts && git commit -m "Tailnet peer discovery via /v1/health (D-104)"`

### Task A5: Factory branch + config guard

**Files:**
- Modify: `13_swisd-network/src/network/libp2p.ts` (createSwISDNode assembly)
- Modify: `13_swisd-network/src/network/tailscale/daemon.ts` (real DaemonCommands adapter)
- Modify: `13_swisd-network/src/network/index.ts` (barrel)
- Test: `13_swisd-network/test/transport-factory.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
// test/transport-factory.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildListenAddrs, type SwISDLibp2pConfig } from '../src/network/libp2p.js';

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
```

- [ ] **Step 2: Run it** — `npm test`; FAIL (`buildListenAddrs` missing).
- [ ] **Step 3: Implement** — in `libp2p.ts`, extract the assembly branch:

```ts
import { createTailnetDiscovery, type HealthProbe } from './tailscale/discovery.js';
import type { DaemonManager } from './tailscale/daemon.js';

/** Resolve the listen multiaddrs per transport (D-101; guard per GOSPEL §5 error table). */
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
```

Inside `createSwISDNode`, before `createLibp2p`:

```ts
const transport = assertTransport(config);
let tailnetIp: string | undefined;
let discovery: ReturnType<typeof createTailnetDiscovery> | undefined;

if (transport === 'tailscale') {
  // injected on SwISDNodeDependencies: readonly tailscale?: { daemon: DaemonManager; probe: HealthProbe }
  const ts = deps.tailscale;
  if (!ts) throw new SwISDError('ERR_TAILSCALE_NOT_CONFIGURED', 'tailscale transport requires injected daemon + probe');
  await ts.daemon.ensureRunning(); // config guard: fails fast before libp2p creation
  const status = await ts.daemon.status();
  tailnetIp = status.selfIp ?? undefined;
  discovery = createTailnetDiscovery({
    listPeers: async () => (await ts.daemon.status()).onlinePeers,
    probe: ts.probe,
    listenPort: config.listenPort,
  });
}

const node = await createLibp2p<SwISDServiceMap>({
  privateKey,
  addresses: { listen: buildListenAddrs(config, tailnetIp) },
  transports: [tcp()],
  connectionEncrypters: [noise()],
  streamMuxers: [yamux()],
  peerDiscovery: discovery ? [discovery as never] : [mdns()],
  services: {
    pubsub: gossipsub({ allowPublishToZeroTopicPeers: true, fallbackToFloodsub: false }),
    ping: ping(),
  },
});
```

`SwISDNodeDependencies` gains:

```ts
/** Required only when transport is 'tailscale'. The host owns daemon lifecycle; network owns the law. */
readonly tailscale?: { readonly daemon: DaemonManager; readonly probe: HealthProbe };
```

Barrel `src/network/index.ts` adds:

```ts
export * from './tailscale/daemon.js';
export * from './tailscale/discovery.js';
export * from './tailscale/status.js';
```

(The `./network/*` package export subpath already covers the new files.)

- [ ] **Step 4: Run it** — `npm test`; PASS (all suites; existing tests prove the default branch is unchanged in behavior).
- [ ] **Step 5: Commit** — `git add -A src/network test && git commit -m "Factory transport branch: tailscale listen + discovery, config guard (D-101/D-102/D-104)"`

---

## Phase B — 12_swisd-core (wizard step)

### Task B1: Tailscale port + schema

**Files:**
- Modify: `12_swisd-core/src/provision/schema.ts`
- Test: `12_swisd-core/test/tailscale-port.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
// test/tailscale-port.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isTailscaleAuthState, type TailscaleAuthState } from '../src/provision/schema.js';

test('auth state guard accepts the three legal values', () => {
  const states: TailscaleAuthState[] = ['waiting', 'running', 'error'];
  for (const s of states) assert.equal(isTailscaleAuthState(s), true);
});

test('guard rejects garbage', () => {
  assert.equal(isTailscaleAuthState('joined'), false);
  assert.equal(isTailscaleAuthState(42), false);
});
```

- [ ] **Step 2: Run it** — `npm test` in `12_swisd-core`; FAIL.
- [ ] **Step 3: Implement** — in `schema.ts`:

```ts
/** Auth lifecycle of the node's tailnet join, as seen by the portal (D-105). */
export type TailscaleAuthState = 'waiting' | 'running' | 'error';

export function isTailscaleAuthState(value: unknown): value is TailscaleAuthState {
  return value === 'waiting' || value === 'running' || value === 'error';
}

/**
 * The portal's tailscale port (D-003 inversion): core defines the contract,
 * the host injects the implementation (network's daemon manager). Never imported from network.
 */
export interface TailscaleAuthPort {
  /** Kick off (or resume) the login flow; returns the auth URL the phone must open. */
  requestAuthUrl(): Promise<{ authUrl: string; state: TailscaleAuthState }>;
  /** Poll current auth state; 'running' means the node joined the tailnet. */
  pollState(): Promise<TailscaleAuthState>;
}
```

Also extend the persisted provisioning config (in `schema.ts`, alongside `PortalJoinRequest`) with `readonly transport?: 'wifi' | 'tailscale'` — default `'wifi'`, recorded as `'tailscale'` on success and `'wifi'` (declined) on fallback.

- [ ] **Step 4: Run it** — `npm test`; PASS.
- [ ] **Step 5: Commit** — `git add src/provision/schema.ts test/tailscale-port.test.ts && git commit -m "Tailscale auth port + provisioning transport choice (D-105)"`

### Task B2: Portal route for the auth step

**Files:**
- Modify: `12_swisd-core/src/provision/portal.ts`
- Test: `12_swisd-core/test/portal-tailscale.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
// test/portal-tailscale.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startPortalServer, type PortalServerOptions } from '../src/provision/portal.js';
import type { TailscaleAuthPort } from '../src/provision/schema.js';

function fakePort(over: Partial<TailscaleAuthPort> = {}): TailscaleAuthPort & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async requestAuthUrl() { calls.push('request'); return over.requestAuthUrl?.() ?? { authUrl: 'https://login.tailscale.com/a/abc123', state: 'waiting' }; },
    async pollState() { calls.push('poll'); return over.pollState?.() ?? 'running'; },
  };
}

async function withPortal(tailscalePort: TailscaleAuthPort, fn: (base: string) => Promise<void>): Promise<void> {
  const options: PortalServerOptions = {
    port: 0, // ephemeral
    onJoin: async () => ({ status: 'joined', ssid: 'test-ssid' }),
    tailscale: tailscalePort,
  };
  const handle = await startPortalServer(options);
  try { await fn(`http://127.0.0.1:${handle.boundPort()}`); } finally { await handle.stop(); }
}

test('POST /tailscale returns the auth URL', async () => {
  const port = fakePort();
  await withPortal(port, async (base) => {
    const res = await fetch(`${base}/tailscale`, { method: 'POST' });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.match(body.authUrl, /^https:\/\/login\.tailscale\.com\//);
    assert.deepEqual(port.calls, ['request']);
  });
});

test('GET /tailscale/status mirrors the port poll', async () => {
  const port = fakePort();
  await withPortal(port, async (base) => {
    const res = await fetch(`${base}/tailscale/status`);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).state, 'running');
  });
});

test('portal without injected port answers 503 (tailscale not offered)', async () => {
  const handle = await startPortalServer({ port: 0, onJoin: async () => ({ status: 'joined', ssid: 's' }) });
  try {
    const res = await fetch(`http://127.0.0.1:${handle.boundPort()}/tailscale`, { method: 'POST' });
    assert.equal(res.status, 503);
  } finally { await handle.stop(); }
});
```

- [ ] **Step 2: Run it** — `npm test`; FAIL.
- [ ] **Step 3: Implement** — in `portal.ts`: `PortalServerOptions` gains `readonly tailscale?: TailscaleAuthPort`; the handle gains `boundPort(): number` (from `server.address()` after listen, resolving port 0). Routes:

```ts
if (req.method === 'POST' && pathname === '/tailscale') {
  if (!options.tailscale) {
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'tailscale not available' }));
    return;
  }
  try {
    const { authUrl, state } = await options.tailscale.requestAuthUrl();
    tailscaleState = state; // module-level, alongside currentState
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ authUrl, state }));
  } catch (error) {
    tailscaleState = 'error';
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: error instanceof Error ? error.message : 'tailscale error' }));
  }
  return;
}

if (req.method === 'GET' && pathname === '/tailscale/status') {
  const state = options.tailscale && tailscaleState !== 'error'
    ? await options.tailscale.pollState()
    : 'error';
  tailscaleState = state;
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ state }));
  return;
}
```

- [ ] **Step 4: Run it** — `npm test`; PASS.
- [ ] **Step 5: Commit** — `git add src/provision/portal.ts test/portal-tailscale.test.ts && git commit -m "Portal tailscale auth routes (D-105)"`

### Task B3: Wizard page step

**Files:**
- Modify: `12_swisd-core/src/provision/wizardPage.ts`
- Test: `12_swisd-core/test/wizardpage-tailscale.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
// test/wizardpage-tailscale.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderWizardPage } from '../src/provision/wizardPage.js';

test('idle page advertises the tailscale option', () => {
  const html = renderWizardPage('idle');
  assert.match(html, /tailscale/i);
  assert.match(html, /id="ts-choice"/);
});

test('auth page renders the auth URL as a tappable link (no QR — owner-flagged deviation)', () => {
  const html = renderWizardPage('idle', undefined, undefined, {
    authUrl: 'https://login.tailscale.com/a/abc123',
    authState: 'waiting',
  });
  assert.match(html, /login\.tailscale\.com\/a\/abc123/);
  assert.match(html, /href="https:\/\/login\.tailscale\.com\/a\/abc123"/);
  assert.doesNotMatch(html, /<canvas|qrcode/i);
});

test('running state says joined and shows the continuation', () => {
  const html = renderWizardPage('idle', undefined, undefined, {
    authUrl: 'https://login.tailscale.com/a/abc123',
    authState: 'running',
  });
  assert.match(html, /Joined your tailnet/i);
});

test('error state offers the Wi-Fi fallback', () => {
  const html = renderWizardPage('idle', undefined, undefined, {
    authUrl: 'https://login.tailscale.com/a/abc123',
    authState: 'error',
  });
  assert.match(html, /continue on Wi-Fi/i);
});
```

- [ ] **Step 2: Run it** — `npm test`; FAIL.
- [ ] **Step 3: Implement** — `renderWizardPage` gains an optional 4th parameter:

```ts
export interface WizardTailscaleView {
  readonly authUrl: string;
  readonly authState: 'waiting' | 'running' | 'error';
}

export function renderWizardPage(
  state: PortalState,
  error?: string,
  joinedSsid?: string,
  tailscale?: WizardTailscaleView
): string { /* existing body; when `tailscale` is provided, inject the TS section */ }
```

The injected section (inside the idle screen, self-contained CSS matching the Midnight Violet tokens already in the file):

- `#ts-choice`: a toggle row "Connect over the internet (Tailscale)" with the same `.toggle` markup as the existing toggles.
- `#ts-auth` (shown when chosen): `<a id="ts-auth-link" href="{authUrl}">Open Tailscale login</a>` as a large tap target, plus "Approve this node in the browser, then come back here."
- `#ts-state-running`: "Joined your tailnet — provisioning continues."
- `#ts-state-error`: "Couldn't reach Tailscale. Continue on Wi-Fi instead." + button re-submitting the plain join form.
- Template JS (same inline script block): the toggle's `change` handler POSTs `/tailscale`, stores the returned `authUrl`, swaps to the auth section, then polls `GET /tailscale/status` every 1.5 s — `running` → show running section; `error` or 60 s timeout → show error section. **The existing join flow is untouched; the tailscale section only adds UI.**

- [ ] **Step 4: Run it** — `npm test`; PASS.
- [ ] **Step 5: Commit** — `git add src/provision/wizardPage.ts test/wizardpage-tailscale.test.ts && git commit -m "Wizard tailscale step: choice, auth link, fallback (D-105)"`

### Task B4: Provisioning wiring (host side)

**Files:**
- Modify: `12_swisd-core/src/provision/setupAgent.ts` (the call site assembling `PortalServerOptions`)
- Test: `12_swisd-core/test/setup-tailscale.test.ts`

- [ ] **Step 1: Write the failing test** — `runSetupEpisode` with a stubbed `TailscaleAuthPort` that reports `waiting` forever must still complete provisioning after a Wi-Fi join, and the persisted provisioning config must record `transport: 'wifi'` (declined):

```ts
// test/setup-tailscale.test.ts
// Harness reuses the existing setupAgent test fixtures (fake nmcli, temp delivery root) —
// see test/setup-agent.test.ts for the established stub pattern; only the tailscale port is new.
import { runSetupEpisode } from '../src/provision/setupAgent.js';
// ... assert persisted config.transport === 'wifi' when the injected port never reaches 'running'
```

(Full test body mirrors the existing `setup-agent.test.ts` stub pattern — copy its fixture setup and add the never-running `TailscaleAuthPort` + the transport assertion. The pattern, not new plumbing, is the point.)

- [ ] **Step 2: Run it** — `npm test`; FAIL (transport not recorded).
- [ ] **Step 3: Implement** — `runSetupEpisode` accepts `tailscale?: TailscaleAuthPort`; the Wi-Fi join path persists `transport: 'wifi'` when tailscale was offered but never reached `running`; if the portal reports `running` before the join completes, persist `transport: 'tailscale'` + the tailnet IP in provisioning config. No import from network — the port arrives injected.
- [ ] **Step 4: Run it** — `npm test`; PASS.
- [ ] **Step 5: Commit** — `git add src/provision/setupAgent.ts test/setup-tailscale.test.ts && git commit -m "Provisioning records tailscale choice; fallback law enforced (D-105)"`

---

## Phase C — 14_swisd-cockpit (bench)

### Task C1: Bench simulates the tailscale step

**Files:**
- Modify: `14_swisd-cockpit/src/lib/server/wizardBench.ts`
- Modify: `14_swisd-cockpit/src/routes/wizard/+page.svelte`
- Test: `npm run check` + manual bench pass (§6 marks bench coverage as the gate; verified in C2)

- [ ] **Step 1: Extend `SIM_BACKEND`** — inside `wizardBench.ts`, add two intercepts to the override script (same postMessage pattern as `/join` and `/status`):

```js
if (path === '/tailscale' && init && init.method === 'POST') {
  parent.postMessage({ source: 'wizard-bench', type: 'ts-request' }, '*');
  return new Promise(function (resolve) {
    function onMessage(event) {
      var msg = event.data;
      if (!msg || msg.source !== 'bench-host' || msg.type !== 'ts-auth') return;
      window.removeEventListener('message', onMessage);
      if (msg.outcome === 'timeout') {
        resolve(new Response(JSON.stringify({ error: 'tailscale not available' }), { status: 502 }));
        return;
      }
      resolve(new Response(
        JSON.stringify({ authUrl: 'https://login.tailscale.com/a/bench-sim', state: 'waiting' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      ));
    }
    window.addEventListener('message', onMessage);
  });
}
if (path === '/tailscale/status') {
  return new Promise(function (resolve) {
    function onMessage(event) {
      var msg = event.data;
      if (!msg || msg.source !== 'bench-host' || msg.type !== 'ts-status') return;
      window.removeEventListener('message', onMessage);
      resolve(new Response(JSON.stringify({ state: msg.state }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    }
    window.addEventListener('message', onMessage);
    parent.postMessage({ source: 'wizard-bench', type: 'ts-poll' }, '*');
  });
}
```

- [ ] **Step 2: Extend the bench UI** — in `+page.svelte`, add to `onMessage`: handle `ts-request` (log "POST /tailscale — auth requested") and `ts-poll` (log "GET /tailscale/status — awaiting verdict"). Add a second resolve `Card` titled "Resolve tailscale auth" with buttons: **Approve** (`ts-auth` → waiting; `ts-status` → running), **Decline** (`ts-status` → error), **Timeout** (`ts-auth` → 502). Reset clears both verdicts.

- [ ] **Step 3: Verify** — `npm run check` PASS; build PASS; manual: preview → `/wizard` → choose Tailscale → approve → running state shown; decline → fallback text; timeout → error + Wi-Fi fallback.

- [ ] **Step 4: Commit** — `git add src/lib/server/wizardBench.ts src/routes/wizard/+page.svelte && git commit -m "Bench: tailscale step simulation (approve/decline/timeout) (D-106)"`

### Task C2: Bench verification run

- [ ] **Step 1:** `npm run check` → 0 errors.
- [ ] **Step 2:** `npm run build` → done.
- [ ] **Step 3:** preview + curl `http://localhost:4173/wizard` → HTTP 200, contains `ts-request`, `ts-auth`, `Resolve tailscale auth`.
- [ ] **Step 4:** Commit any stragglers: `git commit -am "Bench tailscale verification" || true`

---

## Phase D — books + ship (Murtle / Queen Mom lane)

### Task D1: Books
- [ ] 13 BACKLOG: implementation tasks recorded; deferred real-tailnet integration as its own `[ ]` item (D-107).
- [ ] 13 FILETREE: `src/network/tailscale/` flips PLANNED → real; status.ts/daemon.ts/discovery.ts paths.
- [ ] 12 FILETREE: portal/schema/wizardPage tailscale additions noted.
- [ ] 14 FILETREE: bench tailscale simulation noted.
- [ ] 12 + 14: one-line pointer to the spec (no copies).

### Task D2: Ship
- [ ] Commit books per repo; Queen Mom pushes 12/13/14.

---

## Self-review (performed at write time)

- **Spec coverage:** §2 factory branch → A1/A5; lifecycle → A3; discovery → A4; §3 core → B1–B4; §3 bench → C1; §4 data flow → B2–B4 + factory; §5 error table → A3 (binary), A5 (guard), B2 (503), B3 (fallback UI), B4 (declined recording); §6 testing → every task TDD + C2 bench gate; §7 D-101…D-107 map to A1(D-101), A5(D-102), A3(D-103), A4(D-104), B1–B4(D-105), C1(D-106), D1(D-107).
- **Known risk, flagged:** the real `DaemonCommands` adapter (A3b) is the only task touching process spawning — its test needs the managed-binary path factored as an injectable (binary fetcher) so the spawn logic stays fake-testable. If pkgs.tailscale.com versioning shifts, the fetcher is the single file to fix.
- **Type consistency:** `TailscaleAuthState` (B1) = `WizardTailscaleView.authState` (B3) = bench `ts-status` states (C1) — 'waiting' | 'running' | 'error' throughout. `DaemonManager.status()` returns `TailscaleStatusView` (A2) consumed by A5.
