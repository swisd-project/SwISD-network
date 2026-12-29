/**
 * 1. Relative path: src/ownership/keystone.ts
 * 2. Description: The Keystone role: single-writer of the Ownership Ledger.
 * 3. Expects: A configured state directory and Ed25519 keypairs for signing.
 * 4. Provides: Swarm founding, conductor enrollment, workload policy, keystone transfer,
 *    successor pre-registration, and atomic ledger persistence.
 * 5. SPDX-License-Identifier: MPL-2.0
 * 6. Copyright (c) 2026 Homahuki GmbH
 */

import { readFile, writeFile, rename, mkdir, access, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { bytesToHex, hexToBytes } from 'swisd-core/crypto/hex.js';
import { hashArgon2id, verifyArgon2id } from 'swisd-core/crypto/argon2.js';
import { signEd25519, verifyEd25519 } from 'swisd-core/crypto/ed25519.js';
import {
  type OwnershipLedger,
  type OwnershipLedgerPayload,
  type ConductorDevice,
  type NodePolicy,
  type KeystoneWorkloadPolicy,
  type Ed25519PublicKeyHex,
  type Ed25519SignatureHex,
  type LedgerBackupBlob,
  type LedgerEvent,
  serializeLedgerPayload,
  assertOwnershipLedger,
  isEd25519PublicKeyHex,
} from './schema.js';
import {
  SwISDError,
  DeliveryFilesystemError,
  LedgerCorruptError,
  InvalidCountersignError,
  RecoveryFailedError,
  NotKeystoneError,
} from '../errors.js';
import { RecoveryRateLimiter } from './recoveryRateLimiter.js';

export interface KeystoneConfig {
  readonly stateDir: string;
}

export interface FoundingOptions {
  readonly keystoneWorkload?: KeystoneWorkloadPolicy;
  /** Major-session the swarm rides in (e.g. "office"). Defaults to 'unknown' (ungrouped). */
  readonly session?: string;
}

export interface FoundingResult {
  readonly ledger: OwnershipLedger;
  readonly recoveryPhrase: Uint8Array;
}

export interface TransferResult {
  readonly ledger: OwnershipLedger;
  readonly blob: LedgerBackupBlob;
}

interface SigningKeyPair {
  readonly publicKey: Uint8Array;
  readonly privateKey: Uint8Array;
}

/**
 * Stable, unique bond identity — the collection key and the on-disk file name.
 * Derived from recoveryPhraseHash: set once at founding (a 128-bit random phrase),
 * carried forward unchanged by buildNextPayload, never mutated by any revision.
 * deriveSwarmId is NOT a bond key — it is mutation-sensitive (revision is in the signed
 * payload), so it shifts on every revision and would orphan a bond's file on rename.
 */
// Exported so the anchor (worker-side) keys its bond collection by the SAME bondId
// the keystone (founding-side) uses — one helper, no drift between the two.
export function bondId(ledger: OwnershipLedger): string {
  return `0x${createHash('sha256').update(ledger.recoveryPhraseHash).digest('hex')}`;
}

export class Keystone {
  private readonly ownershipDir: string;
  private readonly ledgerPath: string;
  private readonly ledgerTempPath: string;
  private readonly bondsDir: string;

  /** The primary bond: currentLedger is a pointer into the collection at primaryBondId. */
  private currentLedger: OwnershipLedger | null = null;
  /** The bondId of the primary bond — stable, set at initialize, never shifted by a mutation. */
  private primaryBondId: string | null = null;
  private lastPersistedRaw: string | null = null;
  private transferred = false;
  /** The collection the cockpit holds, keyed by a stable bondId. currentLedger is its primary. */
  private bonds: Map<string, OwnershipLedger> = new Map();
  /** Exact persisted raw bytes per bond (keyed by bondId) — the backup artifact, never re-serialized. */
  private persistedRaw: Map<string, string> = new Map();

  private readonly rateLimiter: RecoveryRateLimiter;

  constructor(config: KeystoneConfig) {
    this.ownershipDir = join(config.stateDir, 'ownership');
    this.ledgerPath = join(this.ownershipDir, 'ledger.json');
    this.ledgerTempPath = join(this.ownershipDir, 'ledger.json.tmp');
    this.bondsDir = join(this.ownershipDir, 'bonds');

    this.rateLimiter = new RecoveryRateLimiter({ ownershipDir: this.ownershipDir });
  }

  public async initialize(): Promise<void> {
    await mkdir(this.ownershipDir, { recursive: true });
    await this.rateLimiter.initialize();

    // The cockpit holds a collection of bonds. Load BOTH the bonds/ collection and
    // the legacy single ledger.json, so a pre-collection node keeps its bond and a
    // node that found a new bond does not orphan the legacy one. A bond is keyed by
    // its stable bondId, so a legacy bond and its mutated collection copy share one
    // entry — loadLegacyLedger wins with the newest revision; nothing is lost.
    await this.loadBondsCollection();
    await this.loadLegacyLedger();

    // currentLedger is the primary bond: the one every single-bond method + caller
    // still operates on. With a collection, the first loaded bond is the primary.
    // primaryBondId is the stable handle so a mutation can update the primary in place
    // without stealing currentLedger from a non-primary bond (see signAndPersist).
    this.currentLedger = this.bonds.size > 0 ? [...this.bonds.values()][0] : null;
    this.primaryBondId = this.currentLedger === null ? null : bondId(this.currentLedger);
    this.lastPersistedRaw = this.currentLedger === null ? null : await this.readPersistedRaw(this.currentLedger);
  }

  /** Read every bond in the bonds/ collection (if any). A missing dir is a legal empty state. */
  private async loadBondsCollection(): Promise<void> {
    let names: string[];
    try {
      names = await readdir(this.bondsDir);
    } catch (err: unknown) {
      if (err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
        return; // No collection yet.
      }
      throw new LedgerCorruptError('Failed to read bonds collection', err);
    }
    for (const name of names) {
      // The anchor's bond state + ledger cache live in a sibling anchor-bonds/ dir,
      // so bonds/ holds only the keystone's own ledgers; skip any stray .tmp/.cache.
      if (name.endsWith('.tmp') || name.endsWith('.cache')) continue;
      const ledger = await this.loadBondFile(name);
      if (ledger === null) continue;
      const id = bondId(ledger);
      // A collection file and a legacy bond can share a bondId (stable key). Keep
      // the newer revision so the legacy copy is never read stale.
      if (this.bonds.has(id) && (this.bonds.get(id) as OwnershipLedger).revision >= ledger.revision) {
        continue;
      }
      this.bonds.set(id, ledger);
    }
  }

  /** Read + verify one bond file. A corrupt or unverified bond is loud (a security anchor). */
  private async loadBondFile(fileName: string): Promise<OwnershipLedger | null> {
    const path = join(this.bondsDir, fileName);
    let raw: string;
    try {
      raw = await readFile(path, 'utf-8');
    } catch (err: unknown) {
      if (err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
        return null;
      }
      throw new LedgerCorruptError(`Failed to read bond ${path}`, err);
    }
    const parsed = JSON.parse(raw) as unknown;
    const ledger = assertOwnershipLedger(parsed);
    this.verifyLoadedSignature(ledger);
    this.persistedRaw.set(bondId(ledger), raw);
    return ledger;
  }

  /** Legacy single-ledger fallback: one bond, read from the old ledger.json path. */
  private async loadLegacyLedger(): Promise<void> {
    try {
      await access(this.ledgerPath);
      const raw = await readFile(this.ledgerPath, 'utf-8');
      const parsed = JSON.parse(raw) as unknown;
      const ledger = assertOwnershipLedger(parsed);
      this.verifyLoadedSignature(ledger);
      this.persistedRaw.set(bondId(ledger), raw);
      this.upsertBond(ledger);
    } catch (err: unknown) {
      if (err instanceof LedgerCorruptError) throw err;
      if (err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
        // No ledger yet: this node is unfounded. Legal state.
      } else {
        throw new LedgerCorruptError('Failed to load ownership ledger', err);
      }
    }
  }

  /** Add a bond by its stable id, or replace it with a newer revision. */
  private upsertBond(ledger: OwnershipLedger): void {
    const id = bondId(ledger);
    const existing = this.bonds.get(id);
    if (existing && existing.revision >= ledger.revision) return;
    this.bonds.set(id, ledger);
  }

  private verifyLoadedSignature(ledger: OwnershipLedger): void {
    const payloadBytes = serializeLedgerPayload(ledger);
    if (!verifyEd25519(hexToBytes(ledger.keystonePublicKey), payloadBytes, hexToBytes(ledger.signature))) {
      throw new LedgerCorruptError('Ledger signature verification failed on load');
    }
  }

  /** Exact persisted raw of a bond — the peer-side backup artifact (never re-serialized). */
  private async readPersistedRaw(ledger: OwnershipLedger): Promise<string | null> {
    const id = bondId(ledger);
    const cached = this.persistedRaw.get(id);
    if (cached !== undefined) return cached;
    try {
      return await readFile(join(this.bondsDir, this.bondFileName(ledger)), 'utf-8');
    } catch (err: unknown) {
      if (err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
        return this.persistedRaw.get(id) ?? null;
      }
      throw new LedgerCorruptError('Failed to read persisted bond', err);
    }
  }

  public getLedger(): OwnershipLedger | null {
    return this.currentLedger;
  }

  /** Every bond the cockpit holds, keyed by a stable bondId — the collection the multi-bond model is about. */
  public getBonds(): OwnershipLedger[] {
    return [...this.bonds.values()];
  }

  public isActiveKeystone(): boolean {
    return this.currentLedger !== null && !this.transferred;
  }

  public async foundSwarm(
    swarmName: string,
    keystoneKeyPair: SigningKeyPair,
    options: FoundingOptions = {}
  ): Promise<FoundingResult> {
    const recoveryPhrase = randomBytes(16); // 128-bit entropy
    const recoveryHash = hashArgon2id(recoveryPhrase);
    const keystonePubHex = bytesToHex(keystoneKeyPair.publicKey) as Ed25519PublicKeyHex;

    const payload: OwnershipLedgerPayload = {
      swarmName,
      session: options.session?.trim() || 'unknown',
      revision: 1,
      conductors: [{
        publicKey: keystonePubHex,
        enrolledAt: Date.now(),
        enrolledBy: 'genesis',
      }],
      policy: 'open',
      keystoneWorkload: options.keystoneWorkload ?? 'forbidden',
      recoveryPhraseHash: recoveryHash,
      successorKey: null,
      event: null,
    };

    // Founding a new bond needs the collection. If the node still holds a legacy
    // bond (no bonds/ dir yet), migrate it into the collection first — otherwise the
    // new bond would write to ledger.json and clobber the primary bond's file.
    if (!await this.collectionExists()) {
      await this.migrateLegacyToCollection();
    }
    const ledger = await this.signAndPersist(payload, keystoneKeyPair);
    // Founding a brand-new bond claims the primary slot if this node had none yet
    // (an empty node — primaryBondId is null from initialize). A node that already
    // holds a primary keeps it: a newly-founded bond is a sibling, never a
    // replacement. signAndPersist alone can't do this, because its "only update the
    // primary" guard is silent when primaryBondId is null.
    if (this.primaryBondId === null) {
      this.primaryBondId = bondId(ledger);
      this.currentLedger = ledger;
    }
    return { ledger, recoveryPhrase };
  }

  public async enrollConductor(
    newConductorPubKey: Ed25519PublicKeyHex,
    countersignature: Ed25519SignatureHex,
    countersignerPubKey: Ed25519PublicKeyHex,
    keystoneKeyPair: SigningKeyPair,
    targetBondId?: string
  ): Promise<OwnershipLedger> {
    const current = this.assertActiveKeystone(targetBondId);

    if (!isEd25519PublicKeyHex(newConductorPubKey)) {
      throw new SwISDError('ERR_CRYPTO_INVALID', 'New conductor key must be a valid Ed25519 public key');
    }

    const countersigner = current.conductors.find(c => c.publicKey === countersignerPubKey);
    if (!countersigner) {
      throw new InvalidCountersignError('Countersigner is not a whitelisted conductor.');
    }

    const dataToSign = hexToBytes(newConductorPubKey);
    const sigBytes = hexToBytes(countersignature);
    const verifierKey = hexToBytes(countersignerPubKey);

    if (!verifyEd25519(verifierKey, dataToSign, sigBytes)) {
      throw new InvalidCountersignError('Countersignature is invalid.');
    }

    if (current.conductors.some(c => c.publicKey === newConductorPubKey)) {
      return current; // Idempotent
    }

    const newConductor: ConductorDevice = {
      publicKey: newConductorPubKey,
      enrolledAt: Date.now(),
      enrolledBy: countersignerPubKey,
    };

    const payload = this.buildNextPayload(current, {
      conductors: [...current.conductors, newConductor],
    });

    return this.signAndPersist(payload, keystoneKeyPair);
  }

  public async enrollConductorWithPhrase(
    newConductorPubKey: Ed25519PublicKeyHex,
    phrase: Uint8Array,
    keystoneKeyPair: SigningKeyPair,
    targetBondId?: string
  ): Promise<OwnershipLedger> {
    const current = this.assertActiveKeystone(targetBondId);

    if (!isEd25519PublicKeyHex(newConductorPubKey)) {
      throw new SwISDError('ERR_CRYPTO_INVALID', 'New conductor key must be a valid Ed25519 public key');
    }

    this.rateLimiter.check();

    if (!verifyArgon2id(phrase, current.recoveryPhraseHash)) {
      await this.rateLimiter.recordAttempt();
      throw new RecoveryFailedError('Recovery phrase does not match ledger hash.');
    }

    // Successful recovery use resets the attempt window.
    await this.rateLimiter.reset();

    if (current.conductors.some(c => c.publicKey === newConductorPubKey)) {
      return current; // Idempotent
    }

    const newConductor: ConductorDevice = {
      publicKey: newConductorPubKey,
      enrolledAt: Date.now(),
      enrolledBy: 'recovery',
    };

    const payload = this.buildNextPayload(current, {
      conductors: [...current.conductors, newConductor],
    });

    return this.signAndPersist(payload, keystoneKeyPair);
  }

  public async preRegisterSuccessor(
    successorKey: Ed25519PublicKeyHex,
    keystoneKeyPair: SigningKeyPair,
    targetBondId?: string
  ): Promise<OwnershipLedger> {
    const current = this.assertActiveKeystone(targetBondId);
    if (!isEd25519PublicKeyHex(successorKey)) {
      throw new SwISDError('ERR_CRYPTO_INVALID', 'Successor key must be a valid Ed25519 public key');
    }

    const payload = this.buildNextPayload(current, { successorKey });
    return this.signAndPersist(payload, keystoneKeyPair);
  }

  public async updatePolicy(
    policy: NodePolicy,
    keystoneKeyPair: SigningKeyPair,
    targetBondId?: string
  ): Promise<OwnershipLedger> {
    const current = this.assertActiveKeystone(targetBondId);
    const payload = this.buildNextPayload(current, { policy });
    return this.signAndPersist(payload, keystoneKeyPair);
  }

  public async setKeystoneWorkload(
    keystoneWorkload: KeystoneWorkloadPolicy,
    keystoneKeyPair: SigningKeyPair,
    targetBondId?: string
  ): Promise<OwnershipLedger> {
    const current = this.assertActiveKeystone(targetBondId);
    const payload = this.buildNextPayload(current, { keystoneWorkload });
    return this.signAndPersist(payload, keystoneKeyPair);
  }

  public async setSession(
    session: string,
    keystoneKeyPair: SigningKeyPair,
    targetBondId?: string
  ): Promise<OwnershipLedger> {
    const current = this.assertActiveKeystone(targetBondId);
    const normalized = session.trim() || 'unknown';
    // A same-value rename is a no-op — don't bump the revision (which would move the
    // signed swarmId) or emit a revision the anchor would reject as non-advancing.
    if (current.session === normalized) {
      return current;
    }
    const payload = this.buildNextPayload(current, { session: normalized });
    return this.signAndPersist(payload, keystoneKeyPair);
  }

  public async transferKeystone(
    newKeystoneKey: Ed25519PublicKeyHex,
    keystoneKeyPair: SigningKeyPair,
    targetBondId?: string
  ): Promise<TransferResult> {
    const current = this.assertActiveKeystone(targetBondId);

    if (!isEd25519PublicKeyHex(newKeystoneKey)) {
      throw new SwISDError('ERR_CRYPTO_INVALID', 'New keystone key must be a valid Ed25519 public key');
    }
    const sittingKey = bytesToHex(keystoneKeyPair.publicKey);
    if (newKeystoneKey === sittingKey) {
      throw new SwISDError('ERR_CRYPTO_INVALID', 'Cannot transfer the keystone role to the sitting keystone');
    }

    const event: LedgerEvent = {
      type: 'transfer',
      previousKeystone: current.keystonePublicKey,
      newKeystone: newKeystoneKey,
    };

    const payload = this.buildNextPayload(current, { event });
    const ledger = await this.signAndPersist(payload, keystoneKeyPair);

    this.transferred = true;
    const blob = this.emitBackupBlob();
    return { ledger, blob };
  }

  public emitBackupBlob(): LedgerBackupBlob {
    if (this.lastPersistedRaw === null) {
      throw new NotKeystoneError('No ledger exists to back up on this node');
    }
    return new TextEncoder().encode(this.lastPersistedRaw);
  }

  /**
   * Resolve the bond a mutation operates on. A target bondId selects a specific bond in
   * the collection; omitting it targets the primary. Throws if the node is not an active
   * keystone, or the target bond is not held.
   */
  private assertActiveKeystone(targetBondId?: string): OwnershipLedger {
    if (this.transferred) {
      throw new NotKeystoneError('Keystone role was transferred to another node; this node no longer signs revisions');
    }
    if (targetBondId === undefined) {
      if (this.currentLedger === null) {
        throw new NotKeystoneError('Swarm is not founded on this node');
      }
      return this.currentLedger;
    }
    const ledger = this.bonds.get(targetBondId);
    if (ledger === undefined) {
      throw new NotKeystoneError(`No bond ${targetBondId} on this node`);
    }
    return ledger;
  }

  private buildNextPayload(
    current: OwnershipLedger,
    patch: Partial<Omit<OwnershipLedgerPayload, 'swarmName' | 'revision'>>
  ): OwnershipLedgerPayload {
    return {
      swarmName: current.swarmName,
      session: current.session,
      revision: current.revision + 1,
      conductors: current.conductors,
      policy: current.policy,
      keystoneWorkload: current.keystoneWorkload,
      recoveryPhraseHash: current.recoveryPhraseHash,
      successorKey: current.successorKey,
      event: null,
      ...patch,
    };
  }

  private async signAndPersist(
    payload: OwnershipLedgerPayload,
    keyPair: SigningKeyPair
  ): Promise<OwnershipLedger> {
    const payloadBytes = serializeLedgerPayload(payload);
    const signature = signEd25519(keyPair.privateKey, payloadBytes);

    const ledger: OwnershipLedger = {
      ...payload,
      keystonePublicKey: bytesToHex(keyPair.publicKey) as Ed25519PublicKeyHex,
      signature: bytesToHex(signature) as Ed25519SignatureHex,
    };

    const raw = JSON.stringify(ledger, null, 2);
    await this.persistBondRaw(ledger, raw);
    // The bondId is stable, so a mutation rewrites the SAME file and replaces the SAME
    // map entry — no orphaned file, no shifted key. foundSwarm (new bondId) adds.
    this.upsertBond(ledger);
    this.persistedRaw.set(bondId(ledger), raw);
    // Only refresh the primary pointer when the mutated bond IS the primary. A mutation
    // to a non-primary bond must not steal currentLedger (it would break getLedger and
    // every subsequent no-target mutation, which always operate on the primary).
    if (this.primaryBondId !== null && bondId(ledger) === this.primaryBondId) {
      this.currentLedger = ledger;
    }
    // lastPersistedRaw tracks the most-recently-persisted bond's raw, so emitBackupBlob
    // returns the bond just signed — exactly what the cockpit re-bonds the anchor to.
    this.lastPersistedRaw = raw;
    return ledger;
  }

  /**
   * Write one bond's exact raw bytes to its collection file. Once the node holds a
   * collection (bonds/ exists), every bond — including a legacy one being mutated —
   * writes there, so the legacy ledger.json is never a silent fork. A node with no
   * bonds/ yet writes to the legacy ledger.json (a single-bond cockpit keeps working).
   */
  private async persistBondRaw(ledger: OwnershipLedger, raw: string): Promise<void> {
    if (!await this.collectionExists()) {
      await this.atomicWrite(this.ledgerPath, this.ledgerTempPath, raw);
      return;
    }
    await this.atomicWrite(this.bondPath(ledger), this.bondTempPath(ledger), raw);
  }

  /** Whether the bonds/ collection has been created on disk. */
  private async collectionExists(): Promise<boolean> {
    try {
      await access(this.bondsDir);
      return true;
    } catch (err: unknown) {
      if (err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
        return false;
      }
      throw new LedgerCorruptError('Failed to check bonds collection', err);
    }
  }

  /**
   * Move a legacy single-ledger bond into the bonds/ collection so a subsequently
   * founded bond does not clobber it in ledger.json. Moves (does not copy) the
   * exact raw bytes, then deletes the legacy file so ledger.json can never become
   * a stale fork. The in-memory entry is unchanged (same bondId, same ledger).
   */
  private async migrateLegacyToCollection(): Promise<void> {
    if (!await this.collectionExists()) {
      await mkdir(this.bondsDir, { recursive: true });
    }
    for (const ledger of this.bonds.values()) {
      const raw = this.persistedRaw.get(bondId(ledger)) ?? JSON.stringify(ledger, null, 2);
      await this.atomicWrite(this.bondPath(ledger), this.bondTempPath(ledger), raw);
    }
    try {
      await rm(this.ledgerPath, { force: true });
    } catch (err: unknown) {
      if (err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new DeliveryFilesystemError('Failed to remove legacy ledger after migration', err);
      }
    }
  }

  /** The on-disk file name for a bond: the stable bondId is the key, fixed for the bond's life. */
  private bondFileName(ledger: OwnershipLedger): string {
    return `${bondId(ledger)}.json`;
  }

  /** Full path to a bond's collection file. */
  private bondPath(ledger: OwnershipLedger): string {
    return join(this.bondsDir, this.bondFileName(ledger));
  }

  /** Full path to a bond's temp file (same dir as the collection file, for an atomic rename). */
  private bondTempPath(ledger: OwnershipLedger): string {
    return join(this.bondsDir, `${bondId(ledger)}.tmp`);
  }

  private async atomicWrite(targetPath: string, tempPath: string, data: string): Promise<void> {
    try {
      await writeFile(tempPath, data, 'utf-8');
      await rename(tempPath, targetPath);
    } catch (err: unknown) {
      throw new DeliveryFilesystemError(`Failed to atomically write ${targetPath}`, err);
    }
  }
}