import type { DesktopEnvStatus, PiRuntimeProfile } from '@pi-go/protocol';
import { localHostPort } from './connectionAddress';

export function desktopSearchPort(env: DesktopEnvStatus | null, route: string): number | null {
  if (!env?.canSetupSearchTools || !env.canRepairDependencies || !env.hostRunning) return null;
  const port = localHostPort(route);
  return port && env.hostDirectUrl === `http://127.0.0.1:${port}` ? port : null;
}

export function newSearchBinaries(before: PiRuntimeProfile, after: PiRuntimeProfile) {
  const added = (tool: 'grep' | 'find') => after.toolsEnabled && after.enabledTools.includes(tool) &&
    (!before.toolsEnabled || !before.enabledTools.includes(tool));
  return { grep: added('grep') ? 'rg' : null, find: added('find') ? 'fd' : null };
}
