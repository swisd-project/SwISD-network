// 1. Relative path: src/network/tailscale/daemon.ts
// 2. Description: Tailscale daemon lifecycle law — attach to a system tailscaled, else spawn per-user userspace; never an unverified binary (D-103).
// 3. Expects: A DaemonCommands adapter (real: child_process + fs, later task; tests: fakes). SwISDError from core errors.
// 4. Provides: createDaemonManager() — ensureRunning() idempotent; status() passthrough; stop() resets.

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
  return {
    async ensureRunning(): Promise<void> {
      if (running) return;
      if (!(await commands.isSystemDaemonPresent())) {
        if (!(await commands.binaryPresent())) {
          throw new SwISDError('ERR_TAILSCALE_BINARY_MISSING', 'No system tailscaled and no managed binary available');
        }
        await commands.spawnUserspace();
      }
      const status = await commands.ensureLoggedIn();
      if (status.backendState !== 'Running') {
        throw new SwISDError('ERR_TAILSCALE_NOT_LOGGED_IN', `Daemon state: ${status.backendState}`);
      }
      running = true;
    },
    async status(): Promise<TailscaleStatusView> {
      return await commands.ensureLoggedIn();
    },
    stop(): void {
      commands.stop();
      running = false;
    },
  };
}
