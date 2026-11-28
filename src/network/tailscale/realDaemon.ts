// 1. Relative path: src/network/tailscale/realDaemon.ts
// 2. Description: REAL DaemonCommands adapter — attach-or-spawn plumbing against child_process + fs (A3b). Testable via injectable runtime fakes.
// 3. Expects: stateDir for tailscaled.state + tailscaled.sock; binaryDir where the managed binaries live (default <stateDir>/bin). Fake-injectable DaemonRuntime { existsSync, execFile, spawn }.
// 4. Provides: createRealDaemonCommands(options, runtime?) -> DaemonCommands; plus getLoginUrl(options, runtime?) — B-task note: the host injects this as core's TailscaleAuthPort.requestAuthUrl. DaemonCommands itself is untouched (daemon.ts holds the law).
// 5. SPDX-License-Identifier: MPL-2.0

import { SwISDError } from '../../errors.js';
import { parseTailscaleStatus, type TailscaleStatusView } from './status.js';
import type { DaemonCommands } from './daemon.js';
import { promisify } from 'node:util';
import * as nodeCp from 'node:child_process';
import * as nodeFs from 'node:fs';

const SYSTEM_SOCKET = '/var/run/tailscale/tailscaled.sock';

export interface DaemonRuntime {
  existsSync(path: string): boolean;
  execFile(file: string, args: string[], options: { timeout?: number }): Promise<{ stdout: string; stderr: string }>;
  spawn(file: string, args: string[], options: { detached: boolean; stdio: 'ignore' }): { unref(): void; pid: number; kill?(signal?: string): boolean };
}

export interface RealDaemonOptions {
  stateDir: string;
  binaryDir?: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
}

export function createRealDaemonCommands(
  options: RealDaemonOptions,
  injected?: Partial<DaemonRuntime>,
): DaemonCommands & { getLoginUrl(): Promise<string | null> } {
  if (injected) {
    const missing = (['existsSync', 'execFile', 'spawn'] as const).filter((k) => typeof injected[k] !== 'function');
    if (missing.length > 0) {
      throw new SwISDError('ERR_INVALID_STATE', `DaemonRuntime injection incomplete: missing ${missing.join(', ')}`);
    }
  }
  const rt: DaemonRuntime = {
    existsSync: injected?.existsSync ?? ((path) => nodeFs.existsSync(path)),
    execFile: injected?.execFile ?? ((file, args, o) => promisify(nodeCp.execFile)(file, args, { timeout: o?.timeout, encoding: 'utf8' }) as Promise<{ stdout: string; stderr: string }>),
    spawn: injected?.spawn ?? ((file, args, o) => nodeCp.spawn(file, args, o) as unknown as ReturnType<DaemonRuntime['spawn']>),
  };
  const binaryDir = options.binaryDir ?? `${options.stateDir}/bin`;
  const socket = `${options.stateDir}/tailscaled.sock`;
  const stateFile = `${options.stateDir}/tailscaled.state`;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const pollIntervalMs = options.pollIntervalMs ?? 100;

  let ownChild: ReturnType<DaemonRuntime['spawn']> | null = null;
  let weSpawned = false; // partial-failure latch inside the adapter too
  let loginTriggered = false;
  let lastState: string | null = null;

  function tsArgs(extra: string[]): string[] {
    return [`--socket=${socket}`, ...extra];
  }

  return {
    async isSystemDaemonPresent(): Promise<boolean> {
      try {
        if (rt.existsSync(SYSTEM_SOCKET)) return true;
        await rt.execFile('tailscale', ['status'], { timeout: 3_000 });
        return true;
      } catch {
        return false;
      }
    },

    async binaryPresent(): Promise<boolean> {
      return rt.existsSync(`${binaryDir}/tailscale`) && rt.existsSync(`${binaryDir}/tailscaled`);
    },

    async spawnUserspace(): Promise<void> {
      if (weSpawned) return; // latched: never double-spawn on retry
      const child = rt.spawn('tailscaled', [
        '--tun=userspace-networking',
        `--state=${stateFile}`,
        `--socket=${socket}`,
      ], { detached: true, stdio: 'ignore' });
      child.unref();
      ownChild = child;
      weSpawned = true;
      const deadline = Date.now() + timeoutMs;
      while (!rt.existsSync(socket)) {
        if (Date.now() > deadline) {
          if (child.kill) child.kill('SIGTERM'); // same hygiene as stop(): no orphaned child on timeout
          throw new SwISDError('ERR_TAILSCALE_SPAWN_FAILED', `tailscaled socket did not appear within ${timeoutMs}ms`);
        }
        await new Promise((r) => setTimeout(r, pollIntervalMs));
      }
    },

    async ensureLoggedIn(): Promise<TailscaleStatusView> {
      const { stdout } = await rt.execFile('tailscale', tsArgs(['status', '--json']), { timeout: 5_000 });
      const view = parseTailscaleStatus(JSON.parse(stdout));
      const isRunning = view.backendState === 'Running';
      if (lastState === 'Running' && !isRunning) loginTriggered = false; // regression re-arms the latch
      lastState = view.backendState;
      if (!isRunning && !loginTriggered) { // exactly one login trigger per armed latch
        loginTriggered = true;
        // fire-and-forget: `login` blocks until auth completes; the wizard polls status instead
        rt.spawn('tailscale', tsArgs(['login']), { detached: true, stdio: 'ignore' }).unref();
      }
      return view;
    },

    async getLoginUrl(): Promise<string | null> {
      try {
        const { stdout, stderr } = await rt.execFile('tailscale', tsArgs(['login']), { timeout: 5_000 });
        const match = `${stdout}\n${stderr}`.match(/https:\/\/login\.tailscale\.com\/\S+/);
        return match ? match[0] : null;
      } catch {
        return null;
      }
    },

    stop(): void {
      if (ownChild?.kill) ownChild.kill('SIGTERM'); // only kill what we own
      ownChild = null;
      weSpawned = false;
      loginTriggered = false;
      lastState = null;
    },
  };
}
