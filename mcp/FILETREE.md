<!--
- Path: 12_SwISD-collection/SwISD-network/mcp/FILETREE.md
- Description: Target tree of swisd-network — the single owner of all paths and module boundaries.
- Input: The actual repository shape.
- Output: The tree as it should look.
- Provides: Paths, module boundaries, naming. Concepts and decisions live in GUIDE/GOSPEL.
-->

# SwISD-Network file tree

```
12_SwISD-collection/SwISD-network/
├── src/
│   ├── index.ts                 # barrel export
│   ├── errors.ts                # LedgerCorruptError etc.
│   ├── utils.ts
│   ├── types.ts
│   ├── network/                 # libp2p, discovery (mDNS), bloom, health
│   │   ├── libp2p.ts / discovery.ts / bloom.ts / health.ts
│   │   ├── tailscale/           # PLANNED (D-101…D-107): tailscaled.ts (daemon), discovery.ts (peer list)
│   │   └── router/              # gossipRouter, egressTunnel
│   ├── crdt/                    # merkle (Merkle-DAG), reputation, reputationLog, structures
│   ├── peer/                    # trust (TrustRegistry), trustLedger (signed trust-event ledger: Merkle root + replay + JSONL)
│   ├── ownership/               # keystone, anchor (ownership/bond), succession, recoveryRateLimiter, schema
│   ├── executor/                # registry
│   ├── tasks/                   # locator, capabilities, lifecycle, ingestion
│   ├── models/                  # seeder, fetcher, framing
│   └── admin/                   # server (admin API), snapshot
├── test/                        # node:test + tsx
│   ├── trustLedger.test.ts / swarmId.test.ts / reputation.test.ts / trust.test.ts
│   ├── merkle.test.ts / bloom.test.ts / locator.test.ts
│   ├── ownership-schema.test.ts / executor.test.ts
├── dist/                        # tsc output (gitignored)
├── package.json                 # libp2p stack + swisd-core (file:../SwISD-core)
├── tsconfig.json
├── README.md
└── mcp/                         # this folder (docs, uncommitted)
    └── specs/                   # design specs; tailscale-transport-design-2026-11-27.md (D-101…D-107 detail home)
```
