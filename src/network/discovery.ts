// 1. Relative path: src/network/discovery.ts
// 2. Description: mDNS broadcaster for the SwISD Admin HTTP API, allowing zero-config discovery by the Conductor Cockpit.
// 3. Expects: Peer identity, role, version, hostname, the HTTP server's host/port, and
//    (optionally) the swarm identity a node belongs to — swarmId, swarmName, and session.
// 4. Provides: A strictly typed handle to start and stop the mDNS service advertisement on the
//    local network. swarmId/swarmName/session ride the TXT so the cockpit can group many swarms
//    into sessions without any bond-side change; the keystone bond stays global, one per cockpit.
// 5. SPDX-License-Identifier: MPL-2.0
// 6. Copyright (c) 2026 Homahuki GmbH

import { Bonjour, type Service } from 'bonjour-service';

export interface DiscoveryConfig {
  readonly peerId: string;
  readonly role: string;
  readonly version: string;
  readonly hostname: string;
  readonly host: string;
  readonly port: number;
  /** Stable swarm identity (grouping key). Omit when the node has no swarm yet. */
  readonly swarmId?: string;
  /** Human display name for the swarm (may repeat across swarms). Omit when unknown. */
  readonly swarmName?: string;
  /** Major-session tag the swarm belongs to (e.g. "office", "home"). Omit when ungrouped. */
  readonly session?: string;
}

export interface DiscoveryHandle {
  stop(): void;
}

export function startAdminDiscovery(config: DiscoveryConfig): DiscoveryHandle {
  const bonjour = new Bonjour();
  
  // We use the high-entropy tail of the peerId for the service name to keep it mDNS-friendly (max 63 chars)
  const serviceName = `swisd-${config.peerId.slice(-8)}`;

  // Swarm identity rides the TXT so the cockpit can group swarms into sessions. A swarmless
  // node omits these entirely (never an empty string) so the reader treats them as "unknown".
  const txt: Record<string, string> = {
    peerId: config.peerId,
    role: config.role,
    version: config.version,
    hostname: config.hostname,
  };
  if (config.swarmId) txt.swarmId = config.swarmId;
  if (config.swarmName) txt.swarmName = config.swarmName;
  if (config.session) txt.session = config.session;

  const service: Service = bonjour.publish({
    name: serviceName,
    type: 'swisd',
    protocol: 'tcp',
    port: config.port,
    host: config.host,
    txt,
  });

  console.log(`[Discovery] Broadcasting SwISD Admin API via mDNS: ${serviceName}._swisd._tcp.local`);

  return {
    stop(): void {
      service.stop();
      bonjour.destroy();
      console.log('[Discovery] Stopped mDNS broadcasting.');
    },
  };
}