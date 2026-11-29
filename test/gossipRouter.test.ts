// 1. Relative path: test/gossipRouter.test.ts
// 2. Description: Unit tests for the capability-aware gossip router's admission and propagation law.
// 3. Expects: node:test runner; stubbed TrustRegistry, ReputationLog, and SwISDNode (pubsub spy).
// 4. Provides: Coverage for trust boundary, loop prevention, load shedding, capability matching,
//              reputation handling, preemption, and re-sign/republish propagation.
// 5. SPDX-License-Identifier: MPL-2.0
// 6. Copyright (c) 2026 Homahuki GmbH

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { handleIncomingGossipMessage, generateMessageId } from '../src/network/router/gossipRouter.js';
import { addToBloomFilter, createBloomFilter, mightContain, type BloomFilterState } from '../src/network/bloom.js';
import type { GossipMessage, GossipPayload, ExecutionPayload, TaskResultPayload, ReputationEvent, TaskHistoryEvent } from '../src/types.js';
import type { GossipRouterDependencies } from '../src/network/router/gossipRouter.js';

const LOCAL = 'local-peer';

function executionPayload(overrides: Partial<ExecutionPayload> = {}): ExecutionPayload {
  return {
    taskId: 'task-1',
    requiredExecutorType: 'kokoro-tts',
    chunkCids: ['cid-1'],
    deadlineMs: 1000,
    returnAddress: 'conductor-peer',
    ...overrides,
  };
}

function taskResult(overrides: Partial<TaskResultPayload> = {}): TaskResultPayload {
  return { taskId: 'task-1', resultCid: 'res-cid', returnAddress: 'conductor-peer', success: true, ...overrides };
}

function reputationEvent(overrides: Partial<ReputationEvent> = {}): ReputationEvent {
  return {
    eventId: 'rep-1',
    authorPeerId: 'pi-1',
    targetPeerId: 'pi-2',
    outcome: 'success',
    latencyMs: 100,
    timestamp: Date.now(),
    signature: new Uint8Array(64),
    ...overrides,
  } as ReputationEvent;
}

function taskHistory(overrides: Partial<TaskHistoryEvent> = {}): TaskHistoryEvent {
  return {
    eventId: 'hist-1',
    taskId: 'task-1',
    action: 'created',
    peerId: 'pi-1',
    timestamp: Date.now(),
    ...overrides,
  } as TaskHistoryEvent;
}

const BLOOM = createBloomFilter(64, 3);

function message(payload: GossipPayload, overrides: Partial<GossipMessage> = {}): GossipMessage<GossipPayload> {
  return {
    messageId: 'msg-1',
    senderPeerId: 'pi-1',
    timestamp: Date.now(),
    ttlBloom: BLOOM,
    payload,
    signature: new Uint8Array(64),
    ...overrides,
  };
}

interface Deps {
  trusted: boolean;
  loadScore: number;
  tokens: boolean;
  capablePeers: string[];
  repScore: number;
}

function makeDeps(overrides: Partial<Deps> = {}): GossipRouterDependencies {
  const d: Deps = { trusted: true, loadScore: 0, tokens: true, capablePeers: [LOCAL], repScore: 1, ...overrides };
  const published: Array<{ topic: string; bytes: Uint8Array }> = [];
  const appended: unknown[] = [];
  const preempted: Array<{ taskId: string; event: TaskHistoryEvent }> = [];

  const deps: GossipRouterDependencies = {
    localPeerId: LOCAL,
    trustRegistry: {
      getPeer: () => (d.trusted ? { state: 'trusted' } : { state: 'pending' }),
    } as never,
    reputationLog: {
      readScore: () => d.repScore,
      append: (event: unknown) => {
        appended.push(event);
      },
    } as never,
    node: {
      services: {
        pubsub: {
          publish: (topic: string, bytes: Uint8Array) => {
            published.push({ topic, bytes });
            return Promise.resolve();
          },
        },
      },
    } as never,
    signPayload: async () => new Uint8Array(32).fill(7),
    onTaskPreempted: (taskId: string, event: TaskHistoryEvent) => {
      preempted.push({ taskId, event });
    },
    getLoadScore: () => d.loadScore,
    tryConsumeGossipToken: () => d.tokens,
    getCapablePeers: () => d.capablePeers,
  };
  return Object.assign(deps, { published, appended, preempted });
}

describe('handleIncomingGossipMessage — trust boundary', () => {
  it('drops messages from untrusted senders without publishing', async () => {
    const deps = makeDeps({ trusted: false });
    await handleIncomingGossipMessage(message(executionPayload()), deps);
    assert.equal(deps.published.length, 0);
  });
});

describe('handleIncomingGossipMessage — loop prevention', () => {
  it('drops messages whose TTL bloom already contains this peer', async () => {
    const deps = makeDeps();
    const seen = addToBloomFilter(createBloomFilter(64, 3), LOCAL);
    await handleIncomingGossipMessage(message(executionPayload(), { ttlBloom: seen }), deps);
    assert.equal(deps.published.length, 0);
  });
});

describe('handleIncomingGossipMessage — load shedding', () => {
  it('throws BackpressureError for execution payloads when load exceeds the shedding threshold', async () => {
    const deps = makeDeps({ loadScore: 1.0 });
    await assert.rejects(
      () => handleIncomingGossipMessage(message(executionPayload()), deps),
      (err: Error) => /load/i.test(err.message),
    );
    assert.equal(deps.published.length, 0);
  });

  it('throttles republish under high load when no gossip token is available', async () => {
    // Reputation events pass the execution-payload shedding check and reach the token gate.
    const deps = makeDeps({ loadScore: 0.99, tokens: false });
    await handleIncomingGossipMessage(message(reputationEvent()), deps);
    assert.equal(deps.published.length, 0);
  });

  it('republishes under high load when a gossip token is consumed', async () => {
    const deps = makeDeps({ loadScore: 0.99, tokens: true });
    await handleIncomingGossipMessage(message(reputationEvent()), deps);
    assert.equal(deps.published.length, 1);
  });
});

describe('handleIncomingGossipMessage — capability matching', () => {
  it('drops execution payloads this peer cannot execute', async () => {
    const deps = makeDeps({ capablePeers: ['other-peer'] });
    await handleIncomingGossipMessage(message(executionPayload()), deps);
    assert.equal(deps.published.length, 0);
  });

  it('propagates execution payloads for capable peers', async () => {
    const deps = makeDeps();
    await handleIncomingGossipMessage(message(executionPayload()), deps);
    assert.equal(deps.published.length, 1);
    assert.equal(deps.published[0]!.topic, 'swisd-gossip-v1');
  });
});

describe('handleIncomingGossipMessage — egress and events', () => {
  it('routes task results to the egress tunnel — a dead dial surfaces as a SwISDError', async () => {
    const deps = makeDeps();
    await assert.rejects(
      () => handleIncomingGossipMessage(message(taskResult()), deps),
      (err: Error) => /Failed to send result via egress/.test(err.message),
    );
    assert.equal(deps.published.length, 0);
  });

  it('appends reputation events to the local log and republishes them', async () => {
    const deps = makeDeps();
    const event = reputationEvent();
    await handleIncomingGossipMessage(message(event), deps);
    assert.equal(deps.appended.length, 1);
    assert.equal(deps.appended[0], event);
    // No early return at step 6 — the event also flows through propagation.
    assert.equal(deps.published.length, 1);
  });

  it('invokes the preemption hook for preempted task history', async () => {
    const deps = makeDeps();
    const event = taskHistory({ action: 'preempted' });
    await handleIncomingGossipMessage(message(event), deps);
    assert.equal(deps.preempted.length, 1);
    assert.equal(deps.preempted[0]!.taskId, 'task-1');
  });

  it('ignores benign task history actions', async () => {
    const deps = makeDeps();
    await handleIncomingGossipMessage(message(taskHistory({ action: 'created' })), deps);
    assert.equal(deps.preempted.length, 0);
  });
});

describe('handleIncomingGossipMessage — propagation', () => {
  it('republishes with a fresh signature and this peer added to the TTL bloom', async () => {
    const deps = makeDeps();
    const original = message(executionPayload(), { senderPeerId: 'pi-1' });
    await handleIncomingGossipMessage(original, deps);

    assert.equal(deps.published.length, 1);
    const decoded = JSON.parse(new TextDecoder().decode(deps.published[0]!.bytes));
    assert.equal(decoded.senderPeerId, 'pi-1');
    assert.equal(decoded.messageId, original.messageId);
    // JSON.stringify flattens Uint8Array fields — rebuild them, then prove the loop check fires downstream.
    const decodedBloom: BloomFilterState = {
      filter: Uint8Array.from(Object.values(decoded.ttlBloom.filter)),
      hashFunctionsCount: decoded.ttlBloom.hashFunctionsCount,
    };
    assert.ok(mightContain(decodedBloom, LOCAL), 'republished bloom must contain the local peer');
  });

  it('generateMessageId is deterministic per payload+timestamp', () => {
    const payload = executionPayload();
    const a = generateMessageId(payload, 1234);
    const b = generateMessageId(payload, 1234);
    const c = generateMessageId(payload, 5678);
    assert.equal(a, b);
    assert.notEqual(a, c);
  });
});
