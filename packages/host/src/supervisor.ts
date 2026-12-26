import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import {
  HOST_UPDATE_EXIT_CODE,
  ReleaseStateManager,
  type HostReleaseSlot
} from './updater.js';

export type SupervisorEvent =
  | { type: 'spawn'; releaseId: string; entryPath: string; isPending: boolean; attempt: number }
  | { type: 'promoted'; releaseId: string }
  | { type: 'rollback'; failedReleaseId: string; restoredReleaseId: string }
  | { type: 'update_restart'; releaseId: string }
  | { type: 'crash'; releaseId: string; exitCode: number | null; signal: NodeJS.Signals | null };

export interface HostSupervisorOptions {
  configDir: string;
  builtinEntryPath: string;
  childArgs?: string[];
  maxBootAttempts?: number;
  healthConfirmDelayMs?: number;
  /** Maximum wait for the pending child to report ready via IPC. */
  healthFallbackMs?: number;
  crashBackoffMs?: number;
  extraEnv?: Record<string, string>;
  signal?: AbortSignal;
  onEvent?: (event: SupervisorEvent) => void;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function slotEntryExists(releases: ReleaseStateManager, slot?: HostReleaseSlot): string | null {
  if (!slot) return null;
  try {
    const entry = releases.resolveEntryPath(slot);
    return fs.existsSync(entry) && fs.statSync(entry).isFile() ? entry : null;
  } catch {
    return null;
  }
}

export async function runHostSupervisor(opts: HostSupervisorOptions): Promise<void> {
  const releases = new ReleaseStateManager(opts.configDir);
  const childArgs = opts.childArgs ?? ['daemon'];
  const maxBootAttempts = opts.maxBootAttempts ?? 2;
  const healthConfirmDelayMs = opts.healthConfirmDelayMs ?? 2_500;
  const healthFallbackMs = opts.healthFallbackMs ?? 15_000;
  const crashBackoffMs = opts.crashBackoffMs ?? 1_500;

  let activeChild: ChildProcess | null = null;
  let shuttingDown = Boolean(opts.signal?.aborted);

  const forwardShutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (activeChild && activeChild.exitCode === null && !activeChild.killed) {
      try {
        activeChild.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
  };

  opts.signal?.addEventListener('abort', forwardShutdown, { once: true });

  const onSigInt = () => forwardShutdown();
  const onSigTerm = () => forwardShutdown();
  const bindProcessSignals = !opts.signal;
  if (bindProcessSignals) {
    process.on('SIGINT', onSigInt);
    process.on('SIGTERM', onSigTerm);
  }

  try {
    while (!shuttingDown) {
      const state = releases.load();
      let targetSlot: HostReleaseSlot | undefined;
      let targetEntry = opts.builtinEntryPath;
      let isPending = false;
      let attempt = 0;

      if (state.pending) {
        const pendingEntry = slotEntryExists(releases, state.pending);
        if (!pendingEntry || state.bootAttempt >= maxBootAttempts) {
          // Automatic rollback to previous known-good slot (or built-in image)
          const failedId = state.pending.releaseId;
          const restoredSlot = slotEntryExists(releases, state.previous) ? state.previous : undefined;
          releases.save({
            ...(restoredSlot ? { active: restoredSlot } : {}),
            bootAttempt: 0,
            rollbackFrom: failedId,
            updatedAt: new Date().toISOString()
          });
          opts.onEvent?.({
            type: 'rollback',
            failedReleaseId: failedId,
            restoredReleaseId: restoredSlot?.releaseId ?? 'builtin'
          });
          continue;
        }
        attempt = state.bootAttempt + 1;
        releases.save({
          ...state,
          bootAttempt: attempt,
          updatedAt: new Date().toISOString()
        });
        targetSlot = state.pending;
        targetEntry = pendingEntry;
        isPending = true;
      } else if (state.active) {
        const activeEntry = slotEntryExists(releases, state.active);
        if (activeEntry) {
          targetSlot = state.active;
          targetEntry = activeEntry;
        } else {
          releases.save({
            bootAttempt: 0,
            ...(state.rollbackFrom ? { rollbackFrom: state.rollbackFrom } : {}),
            updatedAt: new Date().toISOString()
          });
        }
      }

      const releaseId = targetSlot?.releaseId ?? 'builtin';
      opts.onEvent?.({
        type: 'spawn',
        releaseId,
        entryPath: targetEntry,
        isPending,
        attempt
      });

      const child = spawn(process.execPath, [targetEntry, ...childArgs], {
        windowsHide: true,
        stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
        env: {
          ...process.env,
          ...(opts.extraEnv ?? {}),
          PI_GO_SUPERVISED: '1',
          PI_GO_RELEASE_ID: releaseId
        }
      });
      activeChild = child;

      let promoted = false;
      let confirmTimer: ReturnType<typeof setTimeout> | null = null;
      let bootTimer: ReturnType<typeof setTimeout> | null = null;

      const promotePending = () => {
        if (!isPending || !targetSlot || promoted || shuttingDown) return;
        if (child.exitCode !== null || child.signalCode !== null || child.killed) return;
        const cur = releases.load();
        if (cur.pending?.releaseId === targetSlot.releaseId) {
          releases.save({
            active: targetSlot,
            ...(cur.previous ? { previous: cur.previous } : {}),
            bootAttempt: 0,
            updatedAt: new Date().toISOString()
          });
          promoted = true;
          opts.onEvent?.({ type: 'promoted', releaseId: targetSlot.releaseId });
        }
      };

      if (isPending) {
        // A hung bootstrap can keep Node alive without ever opening the Host port.
        bootTimer = setTimeout(() => {
          if (shuttingDown || child.exitCode !== null || child.signalCode !== null) return;
          child.kill('SIGTERM');
          bootTimer = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
          }, 2_000);
          bootTimer.unref();
        }, healthFallbackMs);
        bootTimer.unref();
        child.on('message', (msg: unknown) => {
          if (shuttingDown || child.killed || confirmTimer) return;
          if (msg && typeof msg === 'object' && (msg as { type?: string }).type === 'pigo_host_healthy') {
            if (bootTimer) clearTimeout(bootTimer);
            confirmTimer = setTimeout(promotePending, healthConfirmDelayMs);
            confirmTimer.unref();
          }
        });
      }

      const { exitCode, exitSignal } = await new Promise<{
        exitCode: number | null;
        exitSignal: NodeJS.Signals | null;
      }>((resolve) => {
        child.once('exit', (code, sig) => resolve({ exitCode: code, exitSignal: sig }));
        child.once('error', () => resolve({ exitCode: 1, exitSignal: null }));
      });

      if (confirmTimer) clearTimeout(confirmTimer);
      if (bootTimer) clearTimeout(bootTimer);
      activeChild = null;

      if (shuttingDown) {
        break;
      }

      // Even exit(0) before confirmation is a failed attempt, unless the
      // supervisor itself is shutting down.
      const failedBoot = isPending && !promoted;
      if (!failedBoot && exitCode === HOST_UPDATE_EXIT_CODE) {
        opts.onEvent?.({ type: 'update_restart', releaseId });
        continue;
      }

      if (!failedBoot && exitCode === 0) {
        break;
      }

      opts.onEvent?.({
        type: 'crash',
        releaseId,
        exitCode,
        signal: exitSignal
      });
      await sleep(crashBackoffMs, opts.signal);
    }
  } finally {
    if (bindProcessSignals) {
      process.off('SIGINT', onSigInt);
      process.off('SIGTERM', onSigTerm);
    }
    opts.signal?.removeEventListener('abort', forwardShutdown);
  }
}
