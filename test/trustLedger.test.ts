/**
 * 1. Relative path: test/trustLedger.test.ts
 * 2. Description: Unit tests for the signed trust event ledger (peer/trustLedger.ts).
 * 3. Expects: node:test runner.
 * 4. Provides: Append-and-sign, forged-event rejection, replay determinism, revocation,
 *              convergence of diverged ledgers, persistence round-trip, corrupt-file rejection.
 * 5. SPDX-License-Identifier: MPL-2.0
 * 6. Copyright (c) 2026 Homahuki GmbH
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateEd25519KeyPair } from 'swisd-core/crypto/ed25519.js';
import { bytesToHex } from 'swisd-core/crypto/hex.js';
import { TrustRegistry } from '../src/peer/trust.js';
import {
  TrustLedger,
  createTrustEvent,
  serializeTrustEvent,
} from '../src/peer/trustLedger.js';

const keys = generateEd25519KeyPair();
const keystonePub = bytesToHex(keys.publicKey);

const grant = (peerId: string, timestamp = 1000) =>
  createTrustEvent({ peerId, action: 'trust-granted', timestamp, authorPeerId: 'keystone' }, keys.privateKey);

describe('createTrustEvent / serializeTrustEvent', () => {
  it('produces a verifiable signature over a canonical payload', () => {
    const event = grant('peer-1');
    assert.equal(event.signature.length > 0, true);
    assert.equal(serializeTrustEvent(event), serializeTrustEvent({ ...event }));
  });

  it('rejects an invalid action at creation', () => {
    assert.throws(
      () => createTrustEvent({ peerId: 'p', action: 'sideways' as never, timestamp: 1, authorPeerId: 'k' }, keys.privateKey),
      /action/,
    );
  });
});

describe('TrustLedger.append', () => {
  it('appends a signed event and exposes a stable root', () => {
    const ledger = new TrustLedger(keystonePub);
    ledger.append(grant('peer-1'));
    assert.equal(ledger.getEvents().length, 1);
    const root1 = ledger.getRoot();
    ledger.append(grant('peer-2', 2000));
    assert.notEqual(ledger.getRoot(), root1);
  });

  it('is idempotent for the same event', () => {
    const ledger = new TrustLedger(keystonePub);
    const event = grant('peer-1');
    assert.equal(ledger.append(event), true);
    assert.equal(ledger.append(event), false);
    assert.equal(ledger.getEvents().length, 1);
  });

  it('rejects a forged signature', () => {
    const ledger = new TrustLedger(keystonePub);
    const forged = { ...grant('peer-1'), signature: '0x' + '00'.repeat(64) };
    assert.equal(ledger.append(forged), false);
    assert.equal(ledger.getEvents().length, 0);
  });

  it('rejects an event signed by a foreign key', () => {
    const ledger = new TrustLedger(keystonePub);
    const rogue = generateEd25519KeyPair();
    assert.equal(ledger.append(createTrustEvent({ peerId: 'p', action: 'trust-granted', timestamp: 1, authorPeerId: 'rogue' }, rogue.privateKey)), false);
    assert.equal(ledger.getEvents().length, 0);
  });
});

describe('TrustLedger.replay', () => {
  it('projects events into a TrustRegistry in timestamp order', () => {
    const registry = new TrustRegistry();
    const ledger = new TrustLedger(keystonePub);
    ledger.append(grant('peer-1', 1000));
    ledger.append({ ...grant('peer-2', 2000) });
    ledger.replay(registry);
    assert.equal(registry.getPeer('peer-1')?.state, 'trusted');
    assert.equal(registry.getPeer('peer-2')?.state, 'trusted');
  });

  it('applies revocation as a later event', () => {
    const registry = new TrustRegistry();
    const ledger = new TrustLedger(keystonePub);
    ledger.append(grant('peer-1', 1000));
    ledger.append(createTrustEvent({ peerId: 'peer-1', action: 'trust-revoked', timestamp: 2000, authorPeerId: 'keystone' }, keys.privateKey));
    ledger.replay(registry);
    assert.equal(registry.getPeer('peer-1')?.state, 'pending');
  });

  it('converges two diverged registries to the same state', () => {
    const a = new TrustLedger(keystonePub);
    const b = new TrustLedger(keystonePub);
    a.append(grant('peer-1', 1000));
    b.append(grant('peer-2', 500));
    a.merge(b.getEvents());
    b.merge(a.getEvents());
    const ra = new TrustRegistry();
    const rb = new TrustRegistry();
    a.replay(ra);
    b.replay(rb);
    assert.deepEqual(
      ra.getAllPeers().map(p => [p.peerId, p.state]).sort(),
      rb.getAllPeers().map(p => [p.peerId, p.state]).sort(),
    );
    assert.equal(a.getRoot(), b.getRoot());
  });
});

describe('TrustLedger persistence', () => {
  it('round-trips through a JSONL file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'trust-ledger-'));
    const path = join(dir, 'trust.jsonl');
    const ledger = new TrustLedger(keystonePub);
    ledger.append(grant('peer-1', 1000));
    await ledger.persist(path);

    const loaded = await TrustLedger.load(path, keystonePub);
    assert.equal(loaded.getRoot(), ledger.getRoot());
    assert.equal(loaded.getEvents().length, 1);
  });

  it('rejects a corrupt file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'trust-ledger-'));
    const path = join(dir, 'trust.jsonl');
    writeFileSync(path, 'not json\n');
    await assert.rejects(() => TrustLedger.load(path, keystonePub), /corrupt/);
  });

  it('survives a tampered line by rejecting it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'trust-ledger-'));
    const path = join(dir, 'trust.jsonl');
    const ledger = new TrustLedger(keystonePub);
    ledger.append(grant('peer-1', 1000));
    await ledger.persist(path);
    // Tamper: rewrite peerId in the file, signature no longer matches.
    const raw = readFileSync(path, 'utf-8').replace('peer-1', 'peer-evil');
    writeFileSync(path, raw);
    await assert.rejects(() => TrustLedger.load(path, keystonePub), /signature|corrupt/);
  });
});
