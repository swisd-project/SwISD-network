// 1. Relative path: src/network/tailscale/daemon.ts
// 2. Description: Tailscale daemon lifecycle law — attach to a system tailscaled, else spawn per-user userspace; never an unverified binary (D-103).
// 3. Expects: A DaemonCommands adapter (real: child_process + fs, later task; tests: fakes). SwISDError from core errors.
// 4. Provides: createDaemonManager() — ensureRunning() idempotent AND single-flight (shared promise); partial-failure latch (a spawned daemon is re-attached, never double-spawned); stop() wins over an in-flight ladder (running stays false against a stopped daemon).

import { SwISDError } from '../../errors.js';
import type { TailscaleStatusView } from './status.js';

export interface DaemonCommands {
  isSystemDaemonPresent(): Promise<boolean>;
  binaryPresent(): Promise<boolean>;
  spawnUserspace(): Promise<void>;
  ensureLoggedIn(): Promise<TailscaleStatusView>;
  stop(): void;
}

export interface DaemonManager {
  ensureRunning(): Promise<void>;
  status(): Promise<TailscaleStatusView>;
  stop(): void;
}

export function createDaemonManager(commands: DaemonCommands): DaemonManager {
  let running = false;
  let spawned = false; // partial-failure latch: once we spawned, retries re-attach, never re-spawn
  let stopped = false; // stop-vs-ladder ordering: stop() wins over the in-flight flag write
  let inflight: Promise<void> | null = null;

  async function ladder(): Promise<void> {
    if (!running) {
      const stopAtEntry = stopped; // a stop() BEFORE this ladder converges; a stop() DURING it still wins
      if (!spawned) {
        if (!(await commands.isSystemDaemonPresent())) {
          if (!(await commands.binaryPresent())) {
            throw new SwISDError('ERR_TAILSCALE_BINARY_MISSING', 'No system tailscaled and no managed binary available');
          }
          await commands.spawnUserspace();
          spawned = true;
        }
      }
      const status = await commands.ensureLoggedIn();
      if (status.backendState !== 'Running') {
        throw new SwISDError('ERR_TAILSCALE_NOT_LOGGED_IN', `Daemon state: ${status.backendState}`);
      }
      if (stopped === stopAtEntry) running = true; // stop() during the ladder wins: no running=true against a stopped daemon
    }
  }

  return {
    ensureRunning(): Promise<void> {
      if (running) return Promise.resolve();
      inflight ??= ladder().finally(() => { inflight = null; });
      return inflight;
    },
    async status(): Promise<TailscaleStatusView> {
      return await commands.ensureLoggedIn();
    },
    stop(): void {
      stopped = true;
      commands.stop();
      running = false;
      spawned = false;
      inflight = null;
    },
  };
}
