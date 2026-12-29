// 1. Relative path: src/runner.ts
// 2. Description: Process entrypoint for the SwISD network layer — the swarmless mDNS announcer.
// 3. Expects: SWISD_PEER_ID / SWISD_DELIVERY_ROOT from the unit, Node 22+, bonjour on the path.
// 3b.      Optional swarm identity — SWISD_SWARM_ID / SWISD_SWARM_NAME / SWISD_SESSION — let a
// 3c.      node ride its swarm into the mDNS TXT so the cockpit groups swarms into sessions.
// 4. Provides: A signal-aware process that advertises this node over mDNS so the cockpit can find it.
// 5.          A swarmless node needs no credential: startAdminDiscovery advertises the mDNS record
// 6.          (peerId/role/version/hostname/host/port) with no token, so the node is discoverable
// 7.          before it is added to the swarm. The token-guarded Admin API is a future (post-
// 8.          enrollment) wiring and is intentionally NOT started here.
// 9. SPDX-License-Identifier: MPL-2.0
// 10. Copyright (c) 2026 Homahuki GmbH

import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { startAdminDiscovery } from './network/discovery.js';

const deliveryRoot = process.env['SWISD_DELIVERY_ROOT'] ?? '/opt/swisd';

function readEnv(name: string, fallback: string): string {
  const value = process.env[name];
  return value !== undefined && value.trim().length > 0 ? value : fallback;
}

function readVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8')) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function main(): void {
  const peerId = readEnv('SWISD_PEER_ID', hostname());
  // Both interfaces are up (eth0 + wlan0); mDNS broadcasts on the LAN the cockpit shares.
  const host = readEnv('SWISD_HOST', '192.168.199.20');
  const port = Number.parseInt(readEnv('SWISD_PORT', '0'), 10);
  const version = readVersion();
  // Swarm identity is optional — a node without a swarm stays discoverable as a pending ghost
  // and the cockpit simply does not group it. Empty/unset env vars are dropped, never sent blank.
  const swarmId = process.env['SWISD_SWARM_ID']?.trim() || undefined;
  const swarmName = process.env['SWISD_SWARM_NAME']?.trim() || undefined;
  const session = process.env['SWISD_SESSION']?.trim() || undefined;

  // Swarmless, cred-free: always announce. The record needs no token, so a node without a
  // credential is still discoverable — the cockpit sees it as a pending ghost.
  const discovery = startAdminDiscovery({
    peerId,
    role: 'node',
    version,
    hostname: hostname(),
    host,
    port,
    swarmId,
    swarmName,
    session,
  });

  const shutdown = (signal: string): void => {
    discovery.stop();
    console.log(`[runner] ${signal} received, mDNS stopped, exiting cleanly`);
    // A real exit (not just exitCode): the ref'd keep-alive below would otherwise keep the
    // process alive and ignore the signal, so `systemctl stop` / `timeout` would never land.
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  // Ref'd keep-alive: the process stays up regardless of the mDNS socket's ref state.
  const keepAlive = setInterval(() => void 0, 60_000);

  console.log(`[runner] network layer up — peer=${peerId} host=${host} port=${port} root=${deliveryRoot}`);
}

void main();
