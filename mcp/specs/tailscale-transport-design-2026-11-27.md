<!--
- Path: 13_swisd-network/mcp/specs/tailscale-transport-design-2026-11-27.md
- Description: Design spec for optional Tailscale transport in the SwISD swarm (internet-wide peer reach without a parallel swarm or new packages).
- Input: Owner-locked design (2026-11-27), src/network/libp2p.ts, core provision/wizardPage.ts, cockpit wizardBench.ts, the three domain mcp/ sets.
- Output: Approved design basis for implementation; locked-decisions list to be lifted into GOSPEL by the owner.
- Provides: Architecture, component split (13/12/14), provisioning data flow, error handling, testing strategy.
-->

# Tailscale transport — design spec (2026-11-27)

Status: approved design, owner-locked. Not yet implemented. Gospel D-numbers pending owner assignment.

Placement decision: spec lives in `13_swisd-network/mcp/specs/` — 13 is the engine domain, `mcp/` is the domain's documented docs home (binder §3, FILETREE `mcp/ # docs, uncommitted`). 12 and 14 each get a one-line pointer from their spec-relevant section when their own work starts; no copies.

## 1. Goal and non-goals

Goal: offer Tailscale as a second transport beside the existing p2p (TCP + mDNS), so swarm nodes see each other across the internet.

Non-goals (locked):
- No parallel swarm. One libp2p node per swarm node, same identity, same protocols.
- No new package. Feature stays inside the existing three-domain dependency chain (cockpit → network → core).
- No core network changes. Core gains a wizard page step only.
- No tsnet. Go-only, incompatible with Node 22+ runtime. Runtime path is the `tailscaled` binary.
- No wire-protocol changes. Noise, Yamux, Gossipsub, Ping, the chunk protocol stay identical.

## 2. Architecture

Transport selection lives in the existing factory `createSwISDNode` (13 `src/network/libp2p.ts`):

- `SwISDLibp2pConfig` gains `transport: "tcp-mdns" | "tailscale"`, default `"tcp-mdns"`. Default behavior byte-for-byte unchanged.
- `tcp-mdns`: today's assembly — `tcp()` transport, `mdns()` discovery, listen `/ip4/0.0.0.0/tcp/<port>`.
- `tailscale`: same libp2p `tcp()` transport, same encrypters/muxers/services; two substitutions only:
  - listen: on the tailnet interface (`100.64.0.0/10` address reported by the daemon, or `/ip4/100.x.y.z/tcp/<port>` from `tailscale ip`). Port semantics unchanged.
  - discovery: mDNS replaced by a tailnet peer-list provider (MagicDNS / `tailscale status --json` peer list), filtered by `deriveSwarmId` exactly as mDNS discovery is filtered today. Peers are dialed by their tailnet IP or MagicDNS name; peer identity stays the libp2p PeerId.
- Tailscale is transport + discovery only. Gossip routing, egress tunnel, trust, ledger, admin API are untouched — they sit on the libp2p node above the transport.

### Tailscale lifecycle (13, new module `src/network/tailscale/`)

- `tailscaled.ts` — daemon manager. On `tailscale` mode:
  1. Detect a system tailscaled (Unix socket `/var/run/tailscale/tailscaled.sock` or `tailscale status` succeeding). If present: attach to it, do not spawn. Creation of a new node identity in an existing tailnet follows the same auth flow below.
  2. If absent: fetch the tailscaled userspace binary for the platform into a per-node state dir on first run (verified download; failure → error, see §5), then spawn `tailscaled --tun=userspace-networking --state=<stateDir>/tailscaled.state --socket=<stateDir>/tailscaled.sock` per-user, no root.
  3. Control the daemon through its socket with the `tailscale` CLI (`--socket` flag) — no Go client, no extra runtime deps beyond the binary fetch.
- `discovery.ts` — tailnet peer discovery: wraps `tailscale status --json`, returns reachable peer addresses, swarm-ID filter applied by the existing discovery pipeline.
- `errors.ts` additions or local error types: daemon spawn failure, auth timeout, binary fetch failure.

## 3. Components per domain

### 13_swisd-network (engine)

- `src/network/libp2p.ts` — factory branch on `config.transport`; extract the current tcp+mdns assembly as the default branch.
- `src/network/tailscale/` — `tailscaled.ts` (detect/attach/spawn), `discovery.ts` (peer list), index barrel; export from `src/index.ts` and package exports per GUIDE.
- Config guard: `transport: "tailscale"` validates daemon reachability before the libp2p node starts; `tcp-mdns` ignores all tailscale config keys.
- Tests under `test/` (node:test + tsx, core gospel D-004): factory selection unit test, config guard test, discovery provider unit test with a stubbed `tailscale status` JSON, daemon-manager test with a fake binary/socket.

### 12_swisd-core (wizard step, zero-dependency)

- `src/provision/wizardPage.ts` — one new step in the captive-portal wizard: choice "Connect over the internet (Tailscale)". When chosen, the page shows the node's tailscale auth URL + QR; the user opens it on their phone already sitting in the captive portal; node joins the tailnet; provisioning continues. Template stays zero-dependency, server-driven state machine unchanged (`renderWizardPage(state)` contract preserved).
- `src/provision/portal.ts` — backend route for the step: request the auth URL from the node's tailscale manager (13's module), poll auth state; on success feed the tailnet address into provisioning config.
- `src/provision/schema.ts` — persisted provisioning config gains the transport choice.
- Graceful degradation (locked): if tailscaled never authenticates (timeout or user decline), the wizard falls back to the plain Wi-Fi path with the user's consent-free continuation — Wi-Fi join completes provisioning without tailscale; the choice is recorded as declined.

### 14_swisd-cockpit (bench)

- `src/lib/server/wizardBench.ts` — extend the bench: it renders the real template (kept), and the simulated backend gains the tailscale step: `/join`-style request for the auth URL, a bench-host control to approve / decline / time out the auth, and a `/status` outcome. The bench simulates only the backend; the template's own JS performs the state transitions, as today.
- No new cockpit route or adapter. Node tailscale state surfaces later through the existing discovery/topology endpoints once peers dial over the tailnet; no work specified here.

## 4. Data flow (provisioning with tailscale choice)

1. Node boots provisioning portal (unchanged captive portal over Wi-Fi).
2. User picks "Connect over the internet (Tailscale)" in the wizard.
3. Portal → 13 tailscale manager: ensure daemon (attach or spawn userspace) → `tailscale up --auth-key=<none>` login mode → returns auth URL + QR payload.
4. wizardPage shows URL/QR; user authenticates on phone; daemon reports state change; portal polls and sees `running` + tailnet IP.
5. Portal persists `transport: "tailscale"` + tailnet address in provisioning config; applies it; provisioning continues exactly as the Wi-Fi path.
6. `createSwISDNode` runs with `transport: "tailscale"`; discovery = tailnet peer list; node dials and joins the swarm over the internet.
7. Fallback: auth timeout/decline at step 4 → wizard offers and continues on the plain Wi-Fi path (mDNS discovery, LAN-only swarm visibility).

## 5. Error handling

| Failure | Handling |
| --- | --- |
| Auth timeout or user declines auth URL | Wizard falls back to plain Wi-Fi path; provisioning completes without tailscale; choice recorded as declined. |
| Userspace spawn failure (binary fetch fail, arch unsupported, port/socket collision) | Fall back to attaching a system daemon if one exists; otherwise hard error surfaced in wizard UI, offering Wi-Fi fallback. |
| Binary download unverified / network fail | Hard error at that attempt; retry on next provisioning run; never silently run an unverified binary. |
| Daemon dies at runtime | Node logs and continues serving LAN peers; no automatic respawn in v1 (backlog candidate). |
| `transport: "tailscale"` with unreachable daemon at node start | Config guard fails fast with a typed error before libp2p creation. |

## 6. Testing strategy

- Unit (13): factory selection (`transport` default unchanged; tailscale branch assembles expected transports/discovery, no mDNS), config guard, tailscale discovery against stubbed `tailscale status --json` output, daemon-manager with fake binary + fake socket. node:test + tsx (core gospel D-004).
- Unit (12): wizardPage renders the tailscale step per state (choice, awaiting-auth, joined, declined-fallback, error); portal route state machine with a stubbed tailscale manager.
- Bench (14): the /wizard bench simulates the tailscale step end-to-end in-browser: approve → continue, decline → Wi-Fi fallback, timeout → fallback. Template stays the real artifact.
- Integration (real tailnet, two nodes dialing over the internet): **deferred** — requires a live tailnet with real accounts and an external control plane; cannot be hermetic or CI-stable. The stub-level unit + bench coverage above is the shipped gate; the deferred integration test is a backlog candidate, not a release blocker.

## 7. Locked decisions (for GOSPEL; D-numbers pending owner)

- D-pending-1: Transport selection is a config value `transport: "tcp-mdns" | "tailscale"` in the `createSwISDNode` factory; default `"tcp-mdns"` unchanged.
- D-pending-2: One libp2p swarm node; Tailscale changes wire + discovery only. No parallel swarm, no new package, no core network changes.
- D-pending-3: Runtime is auto-managed userspace `tailscaled` (per-user, no root, managed binary); attach to an existing system daemon when present. tsnet is excluded (Go-only; runtime is Node 22+).
- D-pending-4: Tailnet peer list (MagicDNS / `tailscale status`) replaces mDNS in tailscale mode; swarm-ID filtering identical.
- D-pending-5: Wizard journey: captive-portal user chooses Tailscale, opens auth URL/QR on phone, node joins tailnet, provisioning continues. Graceful fallback to the plain Wi-Fi path on auth timeout/decline.
- D-pending-6: The /wizard bench renders the real template and simulates only the backend; the tailscale step is benchable (approve / decline / timeout).
- D-pending-7: Integration testing against a real tailnet is deferred; unit + bench coverage is the shipped gate.
