<!--
- Path: 12_SwISD-collection/SwISD-network/mcp/specs/multi-bond-cockpit-scope-2026-12-19.md
- Description: Scope + cut shape for the "multi-bond cockpit" version event — one keystone / one cockpit holding many bonds.
- Input: Verified code seam (2026-12-19); the single-bond invariant flipped to many-bonds.
- Output: A contained version event — storage container + single-ledger assumptions, not a signed-schema change.
- Provides: Model, breaking seam (cited), good news, cut shape, risk, current state, lane discipline, the one pending user decision.
-->

# Multi-bond cockpit — scope

> **Version event.** Not a silent cut. Flips the single-bond invariant to many-bonds; touches 6+ files; needs a version bump (Queen Mom lane) + books (Murtle lane). State: `[ ]` open · `[~]` wip · `[x]` done · `[o]` faulty/blocked.

## Model (user's intent)

- bond → one session. **Unchanged.**
- session → many swarms. **Already works** — the catalog folds swarms under a session.
- keystone → **many bonds**. **THE CHANGE.**
- cockpit → **many bonds**. **THE CHANGE.**
- "create new session" = found a **new bond** (a new ledger), for a new session / swarm.

## Breaking seam (verified, cited)

Invariant today = single-bond. `SwISD-cockpit/src/hooks.server.ts:90` in plain English: *"The bond/keystone stay global — one bond, one cockpit."*

- `Keystone.currentLedger: OwnershipLedger | null` — `SwISD-network/src/ownership/keystone.ts:72` — one ledger in memory.
- `foundSwarm` throws `AlreadyFoundedError` if a ledger exists — `keystone.ts:126` — founding a 2nd bond is an error **by design**. This is the flip.
- `setSession` `keystone.ts:265-278`, `buildNextPayload` `keystone.ts:325-341`, `assertActiveKeystone` `keystone.ts:315-323` — all single-ledger.
- `BondAnchor.cachedLedger` + single `bondPath` / `cachePath` — `SwISD-network/src/ownership/anchor.ts:56, 135-326` — one bond on disk.
- `bond` / `verifyAndCacheLedger` / `verifyCommand` / `isConductorAuthorized` — `anchor.ts:159-266` — all single-ledger.
- On disk: one `ledger.json` / `bond.json` / `ledger-cache.json` at `.swisd/delivery/state/ownership/` — one file, not a collection.
- `succession.ts:93` + `ownership.ts:93` — carry `session` singular into new payloads.
- Catalog `SwISD-cockpit/src/lib/server/swarmGrouping.ts:74`: `/api/sessions` → `groupSwarms(getDiscoveredNodes(), { session: ledger?.session })`; override `sessionTag = session ?? node.session`. The bond's single session collapses all `'unknown'` peers into it — why the dropdown shows one.
- Discovery already records **every** peer — no single `cockpitSwarmId` filter — `hooks.server.ts:90-93`. The wire is already multi-swarmed; the **bond** is the only bottleneck.
- Client: `SwISD-cockpit/src/lib/session.svelte.ts` picks one; login dropdown `SwISD-cockpit/src/lib/components/SessionLockOverlay.svelte` lists the catalog; pick is pick-required (login form requires a real session).

## Good news (contained, not a signed-schema change)

Change = one ledger → **many ledgers**, NOT `session: string` → `sessions: []` on one ledger.

- `serializeLedgerPayload` `SwISD-network/src/ownership/schema.ts:78-92`, `deriveSwarmId` `schema.ts:111-113`, `assertOwnershipLedger` `schema.ts:128-183` — **UNCHANGED**.
- Each bond stays a valid single-session signed ledger. `schema.ts:53` `session?: string` is a scalar.
- No signed-schema migration. No re-signing of signed bytes. No per-bond `swarmId` re-derivation surprise.
- What breaks = the **container** (one file → a collection) + the single-ledger assumptions in `keystone` / `anchor`.
- Real version event — **contained**. Smaller than the earlier "bond holds many sessions" road.

## Cut shape (the version event)

- **Storage:** one `ledger.json` / `bond.json` / `ledger-cache.json` → a **bonds collection** (per-bond files, or an array). The current single bond migrates into a one-bond collection.
- **Keystone:** `currentLedger` → a keyed collection (by session or by swarmId). `foundSwarm` founds a **new bond** instead of throwing `AlreadyFoundedError` on the 2nd. `setSession` / `buildNextPayload` / `assertActiveKeystone` → per-bond.
- **BondAnchor:** `cachedLedger` / `bondState` → a collection. `getCachedLedger(session)` / `bond` / `verifyAndCacheLedger` / `verifyCommand` / `isConductorAuthorized` → per-bond (keyed by session or swarmId).
- **Succession / ownership:** per-bond (they carry `session` singular today).
- **Catalog + UI:** `/api/sessions` shows one entry per bond's session (drop, or make per-bond, the collapse-into-one override). Login dropdown lists the bonds. "create new session" = found a new bond (a new `FoundingModal`-style ceremony). `sessionStore` picks among them.
- **Security gate:** founding a new bond is a mutation → 401-gated like the rename route (`/api/ownership/session` gated: *"a bond mutation must not run while the cockpit is locked"*). "create new session" needs either an **unlock-then-found** flow, or a **deliberate ungated** route. Same gate the rename hit. **USER DECISION PENDING.**
- **deriveSwarmId:** per-bond (each bond → its own swarmId — correct; a bond is one swarm; **not** a surprise — signed schema unchanged).

## Risk — why it is a version event

- Invalidates the current on-disk layout (one file → a collection) → a **migration path** is needed.
- Flips founding semantics (`AlreadyFoundedError`).
- 6+ files: `schema.ts` untouched; storage, `keystone.ts`, `anchor.ts`, `succession.ts`, `ownership.ts`, catalog (`swarmGrouping.ts` / `+server.ts`), cockpit UI (`SessionLockOverlay.svelte`, `+layout.svelte`, `session.svelte.ts`) change.
- Needs a version bump (Queen Mom lane) + books (Murtle lane). **Not a silent cut.**

## Current state (context)

- Cockpit is session-locked (401 gate; `isSessionRoute = path.startsWith('/api/session')` is the exception).
- On-disk bond at `.swisd/delivery/state/ownership/ledger.json`: `session` `cell_ai_session`, `swarmName` `CellAI`, `revision` 2, `policy` `open`, `keystoneWorkload` `forbidden`. `bond.json`: `nodePolicy` `locked`, `revision` 2.
- Prior round (this same session, **uncommitted / working-tree only**): a "Logout" button under the dark/light toggle in the left menu (`+layout.svelte`); a session-rename feature (`setSession` keystone + `/api/ownership/session` route + `RenameSessionModal`), done and green.
- Change made this session, green (`svelte-check` 0/0): login dropdown shows the session name **only** (no swarm names) — `SessionLockOverlay.svelte` `sessionOptions`. **Change 1 of the dropdown task; independent of this multi-bond scope.**

## Lane discipline

- **Murtle:** books only (any `.md` + `docs/*`). No code. No folder founding (Priscilla founds shelves). No push (Queen Mom).
- **This event:** network code (Priscilla lane) + cockpit code (Priscilla lane) + version bump (Queen Mom lane) + books (Murtle lane). This book is the Murtle-lane scope.

## Open

- `[ ]` Decide the security-gate shape for "create new session": **unlock-then-found** vs **deliberate ungated** route. **USER DECISION PENDING.**
- `[ ]` Storage shape for the bonds collection: per-bond files vs an array.
- `[ ]` Collection key: by session vs by swarmId.
- `[ ]` Implement + migrate (Priscilla lane). Version bump (Queen Mom lane).
