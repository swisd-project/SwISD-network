/**
 * 1. Relative path: test/swarmId.test.ts
 * 2. Description: Unit tests for swarm identity derivation (ownership/schema.ts).
 * 3. Expects: node:test runner.
 * 4. Provides: Determinism, distinctness, and mutation-sensitivity guarantees.
 * 5. SPDX-License-Identifier: MPL-2.0
 * 6. Copyright (c) 2026 Homahuki GmbH
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { deriveSwarmId, assertOwnershipLedger } from '../src/ownership/schema.js';

const pubKey = `0x${'ab'.repeat(32)}`;
const sig = `0x${'cd'.repeat(64)}`;

const ledger = (overrides: Record<string, unknown> = {}) =>
  assertOwnershipLedger({
    swarmName: 'test-swarm',
    revision: 1,
    conductors: [],
    policy: 'locked',
    keystoneWorkload: 'forbidden',
    recoveryPhraseHash: '0x1234',
    previousRevisionHash: null,
    successorKey: null,
    keystonePublicKey: pubKey,
    event: null,
    updatedAt: 1700000000000,
    updatedBy: pubKey,
    signature: sig,
    ...overrides,
  });

describe('deriveSwarmId', () => {
  it('is deterministic for the same ledger', () => {
    assert.equal(deriveSwarmId(ledger()), deriveSwarmId(ledger()));
  });

  it('differs for different swarm names', () => {
    assert.notEqual(deriveSwarmId(ledger()), deriveSwarmId(ledger({ swarmName: 'other' })));
  });

  it('differs for different recovery phrases', () => {
    assert.notEqual(deriveSwarmId(ledger()), deriveSwarmId(ledger({ recoveryPhraseHash: '0x5678' })));
  });

  it('returns a 0x-prefixed 64-hex-digit id', () => {
    assert.match(deriveSwarmId(ledger()), /^0x[0-9a-f]{64}$/);
  });
});
