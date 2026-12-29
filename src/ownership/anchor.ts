/**
 * 1. Relative path: src/ownership/anchor.ts
 * 2. Description: Worker-side bond anchor: a collection of fixed-size keystone bonds, offline
 *    whitelist cache per bond, revision monotonicity enforcement, key-rotation verification, and
 *    read-only backup blob custody. Node policy is node-local (shared across every bond).
 * 3. Expects: A state directory and signed ledger blobs received from the keystone or trusted peers.
 * 4. Provides: Bond ceremony, ledger verification with downgrade protection, conductor command
 *    authorization against the signed whitelist, and locked/open node policy enforcement.
 * 5. SPDX-License-Identifier: MPL-2.0
 * 6. Copyright (c) 2026 Homahuki GmbH
 */

import { randomBytes } from 'node:crypto';
import { readFile, writeFile, rename, mkdir, access, unlink, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { hexToBytes } from 'swisd-core/crypto/hex.js';
import { verifyEd25519 } from 'swisd-core/crypto/ed25519.js';
import {
  type OwnershipLedger,
  type LedgerBackupBlob,
  type NodePolicy,
  type Ed25519PublicKeyHex,
  type Ed25519SignatureHex,
  serializeLedgerPayload,
  assertOwnershipLedger,
  isEd25519PublicKeyHex,
} from './schema.js';
import { bondId } from './keystone.js';
import {
  BondMissingError,
  BondSealedError,
  CryptoVerificationError,
  DeliveryFilesystemError,
  LedgerCorruptError,
  StaleRevisionError,
} from '../errors.js';

export interface BondAnchorConfig {
  readonly stateDir: string;
}

/**
 * Per-bond bond state. The bondId is the map key (0x + sha256(recoveryPhraseHash));
 * node policy is NOT here — it is node-local and shared across every bond.
 */
interface BondStateFile {
  readonly keystonePublicKey: Ed25519PublicKeyHex;
  readonly revision: number;
}

/**
 * The anchor is a security anchor, not a cache: corrupt bond state is LOUD,
 * never silently reset. Missing bond state is the only quiet path (unbonded).
 *
 * Multi-bond: the anchor holds a collection of bonds, each with its own bond state
 * + cached ledger, keyed by a stable bondId. currentBond is the primary (the first
 * loaded bond) — every no-target method operates on it, so a single-bond cockpit
 * keeps working. node policy is node-local: one policy for the whole node.
 */
export class BondAnchor {
  private readonly ownershipDir: string;
  // The anchor's bond state + ledger cache live in anchor-bonds/, NOT bonds/.
  // The keystone owns bonds/ for its ledgers; sharing that dir clobbered each other
  // (bond-state stub vs full ledger in one <id>.json) and 500'd the whole cockpit.
  private readonly anchorBondsDir: string;
  private readonly nodePolicyPath: string;

  private bonds: Map<string, BondStateFile> = new Map();
  private caches: Map<string, { ledger: OwnershipLedger; raw: string }> = new Map();
  private primaryBondId: string | null = null;
  private nodePolicy: NodePolicy = 'open';

  constructor(config: BondAnchorConfig) {
    this.ownershipDir = join(config.stateDir, 'ownership');
    this.anchorBondsDir = join(this.ownershipDir, 'anchor-bonds');
    this.nodePolicyPath = join(this.ownershipDir, 'node-policy.json');
  }

  public async initialize(): Promise<void> {
    await mkdir(this.ownershipDir, { recursive: true });
    await mkdir(this.anchorBondsDir, { recursive: true });

    // Node policy is node-local: load it once (missing => 'open', unbonded default).
    // persistNodePolicy writes { policy }; read it back unwrapped, or it would be an
    // object (and getNodePolicy would return the wrong value on reload).
    try {
      const rawPolicy = await readFile(this.nodePolicyPath, 'utf-8');
      this.nodePolicy = (JSON.parse(rawPolicy) as { policy: NodePolicy }).policy;
    } catch (err: unknown) {
      if (!(err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'ENOENT')) {
        throw new LedgerCorruptError('Node policy file is corrupt; refusing to silently reset a security anchor', err);
      }
    }

    // Load the anchor-bonds/ collection. A bond is keyed by its stable bondId, so a legacy
    // bond and its mutated collection copy share one entry — nothing is lost.
    await this.loadBondsCollection();

    // If the collection is empty but a legacy single bond exists, migrate it into the
    // collection (and make its node policy node-local) — a pre-collection node keeps
    // its bond, a collection node never forks a stale bond.json.
    if (this.bonds.size === 0) {
      await this.migrateLegacyBond();
    }
  }

  /** Read + verify every bond file in the anchor-bonds/ collection. A corrupt or unverified bond is loud. */
  private async loadBondsCollection(): Promise<void> {
    let entries: string[];
    try {
      entries = await readdir(this.anchorBondsDir);
    } catch (err: unknown) {
      if (err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
        return; // No collection yet: unbonded, a legal first-boot state.
      }
      throw new DeliveryFilesystemError(`Failed to read bond collection at ${this.anchorBondsDir}`, err);
    }

    for (const entry of entries) {
      if (entry.endsWith('.cache') || entry.endsWith('.tmp')) continue;
      const bondIdKey = entry.replace(/\.json$/, '');
      await this.loadOneBond(bondIdKey);
    }
  }

  private async loadOneBond(id: string): Promise<void> {
    // Bond state file.
    let rawBond: string;
    try {
      rawBond = await readFile(join(this.anchorBondsDir, `${id}.json`), 'utf-8');
    } catch (err: unknown) {
      if (err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
        return; // A cache without its state is the missing path; skip quietly.
      }
      throw new DeliveryFilesystemError(`Failed to read bond ${id}`, err);
    }
    const bondState = this.parseBondState(rawBond, id);

    // Ledger cache (exact received bytes) — must exist if the bond state does.
    const rawCache = await this.readCache(id);
    const ledger = this.parseBlob(rawCache);
    this.verifySignature(ledger);

    // Monotonicity: bond state must not be ahead of the cached ledger.
    if (bondState.revision > ledger.revision) {
      throw new LedgerCorruptError(`Bond ${id} revision is ahead of its ledger cache; state is corrupt`);
    }
    if (bondState.revision === ledger.revision && bondState.keystonePublicKey !== ledger.keystonePublicKey) {
      throw new LedgerCorruptError(`Bond ${id} disagrees with its ledger cache at the same revision`);
    }

    // Repair a bond left stale by a crash mid-rotation; node policy is node-local, preserved.
    const repaired: BondStateFile = {
      keystonePublicKey: ledger.keystonePublicKey,
      revision: ledger.revision,
    };
    await this.persistBond(repaired, id);
    await this.persistCache(rawCache, id);

    this.bonds.set(id, repaired);
    this.caches.set(id, { ledger, raw: rawCache });

    // The primary is the first loaded bond.
    if (this.primaryBondId === null) {
      this.primaryBondId = id;
    }
  }

  /**
   * Migrate the legacy single bond (bond.json + ledger-cache.json) into the anchor-bonds/
   * collection. The legacy bond.json's node policy becomes the node-local policy.
   * Runs only when the collection is empty and a legacy bond exists, so a collection
   * node never re-forks a stale bond.json.
   */
  private async migrateLegacyBond(): Promise<void> {
    const legacyBondPath = join(this.ownershipDir, 'bond.json');
    const legacyCachePath = join(this.ownershipDir, 'ledger-cache.json');
    let exists = false;
    try {
      await access(legacyBondPath);
      exists = true;
    } catch (err: unknown) {
      if (err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new DeliveryFilesystemError(`Failed to access legacy bond at ${legacyBondPath}`, err);
      }
    }
    if (!exists) return;

    const rawBond = await readFile(legacyBondPath, 'utf-8');
    const parsedBond = JSON.parse(rawBond) as { keystonePublicKey: string; nodePolicy: string; revision: number };
    if (!this.isLegacyBondState(parsedBond)) {
      throw new LedgerCorruptError('Legacy bond anchor file is corrupt; refusing to silently reset a security anchor');
    }
    // The legacy node policy becomes the node-local policy (isLegacyBondState validated it).
    this.nodePolicy = parsedBond.nodePolicy as NodePolicy;

    const rawCache = await readFile(legacyCachePath, 'utf-8');
    const ledger = this.parseBlob(rawCache);
    this.verifySignature(ledger);

    const id = bondId(ledger);
    const repaired: BondStateFile = {
      keystonePublicKey: ledger.keystonePublicKey,
      revision: ledger.revision,
    };
    await this.persistBond(repaired, id);
    await this.persistCache(rawCache, id);

    this.bonds.set(id, repaired);
    this.caches.set(id, { ledger, raw: rawCache });
    this.primaryBondId = id;

    // Persist the node-local policy, then remove the legacy files (no stale fork).
    await this.persistNodePolicy(this.nodePolicy);
    await unlink(legacyBondPath).catch(() => {});
    await unlink(legacyCachePath).catch(() => {});
  }

  public isBonded(targetBondId?: string): boolean {
    const id = this.resolve(targetBondId);
    return id !== null && this.bonds.has(id) && this.caches.has(id);
  }

  /** Node policy is node-local: one policy for the whole node, not per bond. */
  public getNodePolicy(): NodePolicy {
    return this.nodePolicy;
  }

  public getBondedKeystoneKey(targetBondId?: string): Ed25519PublicKeyHex | null {
    const id = this.resolve(targetBondId);
    return id === null ? null : this.bonds.get(id)?.keystonePublicKey ?? null;
  }

  public getCachedLedger(targetBondId?: string): OwnershipLedger | null {
    const id = this.resolve(targetBondId);
    return id === null ? null : this.caches.get(id)?.ledger ?? null;
  }

  /** Exact signed bytes as received. Never re-serialized — this is the peer-side backup artifact. */
  public getBackupBlob(targetBondId?: string): LedgerBackupBlob | null {
    const id = this.resolve(targetBondId);
    const raw = id === null ? null : this.caches.get(id)?.raw ?? null;
    if (raw === null) return null;
    return new TextEncoder().encode(raw);
  }

  /** Operator action. Node-local: applies to the whole node, not one bond. */
  public async setNodePolicy(policy: NodePolicy): Promise<void> {
    this.nodePolicy = policy;
    await this.persistNodePolicy(policy);
  }

  /**
   * Bonding ceremony. Allowed only while node policy is 'open'.
   * Trust-on-first-use under direct operator action; the ledger's own signature
   * is verified, and its signer becomes the bonded keystone key for THIS bond.
   * The bond is keyed by its bondId, so a new bond lands beside the primary
   * instead of clobbering it.
   */
  public async bond(blobRaw: string, lockAfterBond = true): Promise<OwnershipLedger> {
    if (this.nodePolicy === 'locked') {
      throw new BondSealedError();
    }

    const ledger = this.parseBlob(blobRaw);
    this.verifySignature(ledger);

    const id = bondId(ledger);
    const nextBond: BondStateFile = {
      keystonePublicKey: ledger.keystonePublicKey,
      revision: ledger.revision,
    };

    await this.persistCache(blobRaw, id);
    await this.persistBond(nextBond, id);

    this.bonds.set(id, nextBond);
    this.caches.set(id, { ledger, raw: blobRaw });
    // A newly-bonded bond claims the primary slot if the node had none yet.
    if (this.primaryBondId === null) {
      this.primaryBondId = id;
    }

    // Node policy is node-local: bonding a new bond locks (or leaves open) the whole node.
    if (lockAfterBond) {
      await this.setNodePolicy('locked');
    }
    return ledger;
  }

  /**
   * Ingest a newer signed ledger revision. This is how bonded nodes — locked OR open —
   * refresh their offline whitelist. Verification order: shape, signature, monotonicity,
   * then signer authority (sitting keystone, or pre-registered successor via succession event).
   * Rotations move the bond anchor forward; stale keys are dead forever after.
   * The bond is resolved from the blob's bondId, so a newer revision of any bond lands
   * in the right slot.
   */
  public async verifyAndCacheLedger(blobRaw: string): Promise<OwnershipLedger> {
    const incoming = this.parseBlob(blobRaw);
    this.verifySignature(incoming);

    const id = bondId(incoming);
    const bondState = this.bonds.get(id);
    const cached = this.caches.get(id);
    if (bondState === undefined || cached === undefined) {
      throw new BondMissingError(`No bond ${id} on this node; run the bonding ceremony before ledger ingestion`);
    }

    if (incoming.revision <= cached.ledger.revision) {
      throw new StaleRevisionError(incoming.revision, cached.ledger.revision);
    }

    const bondedKey = bondState.keystonePublicKey;
    const signerIsBonded = incoming.keystonePublicKey === bondedKey;

    const successionPath =
      cached.ledger.successorKey !== null &&
      incoming.keystonePublicKey === cached.ledger.successorKey &&
      incoming.event !== null &&
      incoming.event.type === 'succession' &&
      incoming.event.previousKeystone === bondedKey &&
      incoming.event.newKeystone === incoming.keystonePublicKey;

    if (!signerIsBonded && !successionPath) {
      throw new LedgerCorruptError(
        `Revision ${incoming.revision} signed by an unrecognized key; foreign or resurrected keystone refused`
      );
    }

    let nextBondKey = bondedKey;

    if (incoming.event !== null && incoming.event.type === 'transfer') {
      if (!signerIsBonded) {
        throw new LedgerCorruptError('Transfer events must be signed by the sitting keystone');
      }
      if (incoming.event.previousKeystone !== bondedKey) {
        throw new LedgerCorruptError('Transfer event does not reference the bonded keystone');
      }
      nextBondKey = incoming.event.newKeystone;
    }

    if (successionPath) {
      nextBondKey = incoming.keystonePublicKey;
    }

    const nextBond: BondStateFile = {
      keystonePublicKey: nextBondKey,
      revision: incoming.revision,
    };

    await this.persistCache(blobRaw, id);
    await this.persistBond(nextBond, id);

    this.bonds.set(id, nextBond);
    this.caches.set(id, { ledger: incoming, raw: blobRaw });
    return incoming;
  }

  /** Whitelist membership against the latest verified ledger of a bond. No cache, no authority. */
  public isConductorAuthorized(publicKey: Ed25519PublicKeyHex, targetBondId?: string): boolean {
    const id = this.resolve(targetBondId);
    const ledger = id === null ? null : this.caches.get(id)?.ledger ?? null;
    if (ledger === null) return false;
    return ledger.conductors.some(c => c.publicKey === publicKey);
  }

  /**
   * Command gate for locked nodes (and open ones — bonding is the only policy-gated
   * difference): the signer must be whitelisted AND the signature must verify.
   */
  public verifyCommand(
    signerKey: Ed25519PublicKeyHex,
    signature: Ed25519SignatureHex,
    payload: Uint8Array,
    targetBondId?: string
  ): boolean {
    if (!this.isConductorAuthorized(signerKey, targetBondId)) return false;
    return verifyEd25519(hexToBytes(signerKey), payload, hexToBytes(signature));
  }

  private parseBlob(blobRaw: string): OwnershipLedger {
    let parsed: unknown;
    try {
      parsed = JSON.parse(blobRaw);
    } catch (err: unknown) {
      throw new LedgerCorruptError('Ledger blob is not valid JSON', err);
    }
    return assertOwnershipLedger(parsed);
  }

  private verifySignature(ledger: OwnershipLedger): void {
    const payloadBytes = serializeLedgerPayload(ledger);
    const ok = verifyEd25519(
      hexToBytes(ledger.keystonePublicKey),
      payloadBytes,
      hexToBytes(ledger.signature)
    );
    if (!ok) {
      throw new CryptoVerificationError(`Ledger revision ${ledger.revision} failed signature verification`);
    }
  }

  /** Resolve a target bondId to a held bond, or the primary when omitted. Null if none. */
  private resolve(targetBondId?: string): string | null {
    if (targetBondId === undefined) {
      return this.primaryBondId;
    }
    return this.bonds.has(targetBondId) ? targetBondId : null;
  }

  private parseBondState(rawBond: string, id: string): BondStateFile {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBond);
    } catch (err: unknown) {
      throw new LedgerCorruptError(`Bond ${id} file is not valid JSON`, err);
    }
    if (!this.isBondState(parsed)) {
      throw new LedgerCorruptError(`Bond ${id} file is corrupt; refusing to silently reset a security anchor`);
    }
    return parsed;
  }

  private isBondState(data: unknown): data is BondStateFile {
    if (typeof data !== 'object' || data === null) return false;
    const obj = data as Record<string, unknown>;
    return (
      typeof obj.keystonePublicKey === 'string' &&
      isEd25519PublicKeyHex(obj.keystonePublicKey) &&
      typeof obj.revision === 'number' &&
      Number.isInteger(obj.revision) &&
      obj.revision >= 1
    );
  }

  /** The legacy bond.json carried node policy in-band; the new format does not. */
  private isLegacyBondState(data: { keystonePublicKey: string; nodePolicy: string; revision: number }): boolean {
    return (
      isEd25519PublicKeyHex(data.keystonePublicKey) &&
      (data.nodePolicy === 'locked' || data.nodePolicy === 'open') &&
      typeof data.revision === 'number' &&
      Number.isInteger(data.revision) &&
      data.revision >= 1
    );
  }

  private async persistBond(state: BondStateFile, id: string): Promise<void> {
    await this.atomicWrite(join(this.anchorBondsDir, `${id}.json`), JSON.stringify(state, null, 2));
  }

  private async persistCache(blobRaw: string, id: string): Promise<void> {
    // The EXACT received bytes. Re-serialization here would be a doctrine violation.
    await this.atomicWrite(join(this.anchorBondsDir, `${id}.cache`), blobRaw);
  }

  private async persistNodePolicy(policy: NodePolicy): Promise<void> {
    await this.atomicWrite(this.nodePolicyPath, JSON.stringify({ policy }, null, 2));
  }

  private async readCache(id: string): Promise<string> {
    try {
      return await readFile(join(this.anchorBondsDir, `${id}.cache`), 'utf-8');
    } catch (err: unknown) {
      if (err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new LedgerCorruptError(`Bond ${id} exists but its ledger cache is missing`);
      }
      throw new DeliveryFilesystemError(`Failed to read bond ${id} cache`, err);
    }
  }

  // Unique temp name per write: concurrent writers never collide on one shared
  // ".tmp" — that collision was the ENOENT on the atomic rename.
  private async atomicWrite(targetPath: string, data: string): Promise<void> {
    const dir = targetPath.slice(0, targetPath.lastIndexOf('/'));
    const base = targetPath.slice(dir.length + 1);
    const tempPath = join(dir, `${base}.${randomBytes(8).toString('hex')}.tmp`);
    try {
      await writeFile(tempPath, data, 'utf-8');
      await rename(tempPath, targetPath);
    } catch (err: unknown) {
      // Clean up any partially-written temp so a failed write leaves no litter.
      await unlink(tempPath).catch(() => {});
      throw new DeliveryFilesystemError(`Failed to atomically write ${targetPath}`, err);
    }
  }
}
