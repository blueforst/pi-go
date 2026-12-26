// Shared by the Tauri shell and the web bridge embedded in a desktop build.
export interface LocalHostStatus {
  running: boolean;
  managedByDesktop: boolean;
  pid?: number;
  directUrl?: string;
}

export interface LocalPairing {
  directUrl: string;
  code: string;
  hostSignPub: string;
}

export interface DesktopEnvStatus {
  runtimeDir: string;
  nodeInstalled: boolean;
  nodeVersion?: string;
  nodePath?: string;
  nodeManaged?: boolean;
  npmInstalled: boolean;
  npmVersion?: string;
  gitVersion?: string;
  gitPath?: string;
  gitManaged?: boolean;
  bashVersion?: string;
  bashPath?: string;
  /** Only present when the selected Pi tools need external search binaries. */
  searchTools?: Array<{
    name: 'rg' | 'fd';
    version?: string;
    path?: string;
    managed: boolean;
    agentOverride: boolean;
  }>;
  /** Absent in older desktop builds which cannot provision dependencies. */
  dependenciesReady?: boolean;
  /** Desktop can retry dependency setup without replacing Host or Pi. */
  canRepairDependencies?: boolean;
  /** Desktop can provision configured search tools for its own running Host. */
  canSetupSearchTools?: boolean;
  /** Cancellation is scoped to a managed install's progress channel. */
  canCancelInstall?: boolean;
  hostInstalled: boolean;
  hostManaged: boolean;
  hostVersion?: string;
  hostBuildId?: string | null;
  bundledHostBuildId?: string | null;
  hostPath?: string;
  hostRunning: boolean;
  hostPid?: number;
  hostDirectUrl?: string;
  piInstalled: boolean;
  piManaged: boolean;
  /** Version available from optional local installation media. */
  offlinePiVersion?: string;
  piPackage: string;
  piVersion?: string;
  piLatestVersion?: string;
  piUpdateAvailable: boolean;
  piPath?: string;
  checkedAt: string;
}

export interface DesktopInstallResult {
  ok: boolean;
  source: string;
  version?: string;
  path?: string;
  output: string;
  error?: string;
  warning?: string;
}

export type InstallProgress = (message: string, cancel?: () => Promise<boolean>) => void;
export type LocalDependencyInstaller = (
  onProgress?: InstallProgress, search?: { port: number; offline: boolean }
) => Promise<DesktopInstallResult>;
export type DesktopEnvProbe = (opts?: { checkLatest?: boolean; piPackage?: string }) => Promise<DesktopEnvStatus>;
export type DesktopPiVersionCheck = (piPackage: string) => Promise<string | null>;
export type LocalHostInstaller = (
  opts?: { relayUrl?: string; packageSpec?: string }, onProgress?: InstallProgress
) => Promise<DesktopInstallResult>;
export interface LocalPiInstallOptions {
  packageSpec?: string;
  globalInstall?: boolean;
  offline?: boolean;
}
export type LocalPiInstaller = (
  opts?: LocalPiInstallOptions, onProgress?: InstallProgress
) => Promise<DesktopInstallResult>;
