<!--
- Path: 12_SwISD-collection/SwISD-network/mcp/GOSPEL.md
- Description: Locked decisions and environment law for swisd-network.
- Input: Owner decisions, the codebase, and the shared SwISD laws in ../SwISD-core/mcp/GOSPEL.md.
- Output: Domain-specific law; pointers to the canonical shared laws.
- Provides: The law for this domain. Shared SwISD laws are pointed at, never copied.
-->

# SwISD-Network gospel

Shared SwISD laws (key format, ledger integrity, dependency direction, test harness, README style) live canonically in `../SwISD-core/mcp/GOSPEL.md` (D-001…D-005). Pointers only:

- Keys in ledgers, ledger integrity, `LedgerCorruptError` — core gospel D-001/D-002.
- Dependency direction: network → core, never the reverse; core depends on nothing — core gospel D-003.
- Tests: node:test + tsx only — core gospel D-004. READMEs dry — core gospel D-005.

Domain decisions

13's own decisions are numbered D-101+; D-001…D-005 belong to core's shared law (see pointers above). Numbering scheme (2026-11-27): 13's domain decisions start at D-101 so the shared-law namespace stays untouched.

- Trust decisions are keystone-signed events, never memory-only (canonical statement: core gospel D-002). Domain consequence: TrustRegistry is backed by the TrustLedger (`src/peer/trustLedger.ts` — Merkle root + replay + JSONL persistence).
- `deriveSwarmId` determines membership; mDNS discovery is filtered by swarm ID.

### Tailscale transport (detail: `specs/tailscale-transport-design-2026-11-27.md`)

Locked 2026-11-27; not yet implemented. One-line law each; the spec is the detail home — pointer, not copy.

- **D-101** — Transport selection is a config value `transport: "tcp-mdns" | "tailscale"` in the `createSwISDNode` factory; default `"tcp-mdns"`, behavior byte-for-byte unchanged.
- **D-102** — One libp2p swarm node; Tailscale changes wire + discovery only. No parallel swarm, no new package, no core network changes.
- **D-103** — Runtime is auto-managed userspace `tailscaled` (per-user, no root, managed binary); attach to an existing system daemon when present. tsnet excluded (Go-only; runtime is Node 22+).
- **D-104** — Tailnet peer list (MagicDNS / `tailscale status`) replaces mDNS in tailscale mode; swarm-ID filtering identical.
- **D-105** — Wizard journey: captive-portal user chooses Tailscale, opens auth URL/QR on phone, node joins tailnet, provisioning continues. Graceful fallback to plain Wi-Fi on auth timeout/decline.
- **D-106** — The /wizard bench renders the real template and simulates only the backend; the tailscale step is benchable (approve / decline / timeout).
- **D-107** — Integration testing against a real tailnet is deferred; unit + bench coverage is the shipped gate.

Environment

- Node 22+, strict ESM, TypeScript. Deps: libp2p stack + `swisd-core` (`file:../SwISD-core`).
- Remote: github.com/swisd-project/SwISD-network.
