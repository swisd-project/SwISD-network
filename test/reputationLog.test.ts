/**
 * 1. Relative path: test/reputationLog.test.ts
 * 2. Description: Regression tests for the ReputationLog.append() signature-verification path.
 * 3. Expects: node:test runner.
 * 4. Provides: A real sign -> verify round-trip through append() so a broken signature check
 *              cannot hide behind a green suite. The pure calculateReputationScore projection
 *              (reputation.test.ts) never exercised append(); this does.
 * 5. SPDX-License-Identifier: MPL-2.0
 * 6. Copyright (c) 2026 Homahuki GmbH
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ReputationLog } from '../src/crdt/reputationLog.js';
import { TrustRegistry } from '../src/peer/index.js';
import { SwISDError } from '../src/errors.js';
import { signEd25519, generateEd25519KeyPair } from 'swisd-core/crypto';
import type { Ed25519KeyPair } from 'swisd-core/crypto';
import type { ReputationEvent } from '../src/types.js';

/** Build a registry with a discovered, registered, and TRUSTED peer. */
function trustedRegistry(peerId: string, publicKey: Uint8Array): TrustRegistry {
  const reg = new TrustRegistry();
  reg.discoverPeer(peerId, 'gossip');
  reg.registerPublicKey(peerId, publicKey);
  reg.trustPeer(peerId);
  return reg;
}

type EventBody = Omit<ReputationEvent, 'signature'>;

/**
 * Sign the exact payload ReputationLog.append() re-serializes: the event with
 * `signature` stripped, then JSON.stringify in field order. This mirrors
 * `const { signature, ...payloadWithoutSig } = event;
 *  const dataToVerify = new TextEncoder().encode(JSON.stringify(payloadWithoutSig));`
 * so the signature verifies against the live canonicalization, not a guess.
 */
function signedEvent(body: EventBody, keyPair: Ed25519KeyPair): ReputationEvent {
  const dataToVerify = new TextEncoder().encode(JSON.stringify(body));
  const signature = signEd25519(keyPair.privateKey, dataToVerify);
  return { ...body, signature };
}

function baseBody(eventId: string, authorPeerId: string, targetPeerId: string): EventBody {
  return {
    eventId,
    authorPeerId,
    targetPeerId,
    outcome: 'success',
    latencyMs: 100,
    timestamp: Date.now(),
  };
}

describe('ReputationLog.append() signature verification', () => {
  it('accepts a validly-signed event from a trusted author with a registered key', () => {
    const keyPair = generateEd25519KeyPair();
    const authorPeerId = 'author-accept';
    const log = new ReputationLog({ trustRegistry: trustedRegistry(authorPeerId, keyPair.publicKey) });

    const event = signedEvent(baseBody('ev-accept', authorPeerId, 'target-accept'), keyPair);

    // Before the fix, append called verifyEd25519(signature, data, publicKey):
    // the 64-byte signature was fed as the SPKI key and createPublicKey threw,
    // so a valid event could never be admitted. This asserts the live path works.
    assert.doesNotThrow(() => log.append(event));
    assert.equal(log.getEventsForPeer('target-accept').length, 1);
  });

  it('rejects a trusted author whose signature does not verify (wrong signing key)', () => {
    const signingKey = generateEd25519KeyPair();
    const verifiedKey = generateEd25519KeyPair();
    const authorPeerId = 'author-badsig';
    const log = new ReputationLog({ trustRegistry: trustedRegistry(authorPeerId, verifiedKey.publicKey) });

    // Signed by a key that does NOT match the registered public key -> verify is false.
    const event = signedEvent(baseBody('ev-badsig', authorPeerId, 'target-badsig'), signingKey);

    assert.throws(
      () => log.append(event),
      (err: unknown) => err instanceof SwISDError && (err as { code?: string }).code === 'ERR_CRYPTO_INVALID',
    );
  });

  it('rejects a validly-signed event from an untrusted author', () => {
    const keyPair = generateEd25519KeyPair();
    const authorPeerId = 'author-untrusted';
    // Discovered + registered, but never trusted.
    const registry = new TrustRegistry();
    registry.discoverPeer(authorPeerId, 'gossip');
    registry.registerPublicKey(authorPeerId, keyPair.publicKey);
    const log = new ReputationLog({ trustRegistry: registry });

    const event = signedEvent(baseBody('ev-untrusted', authorPeerId, 'target-untrusted'), keyPair);

    assert.throws(
      () => log.append(event),
      (err: unknown) => err instanceof SwISDError && (err as { code?: string }).code === 'ERR_TRUST_INVALID',
    );
  });
});
