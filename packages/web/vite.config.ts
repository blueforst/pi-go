import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

function readWebPackageVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, 'package.json'), 'utf8')) as { version?: string };
    return pkg.version || '0.1.0';
  } catch {
    return '0.1.0';
  }
}

function resolveBuildId(): string {
  const explicit = process.env.PI_GO_BUILD_ID?.trim();
  if (explicit) return explicit;
  let gitSha = '';
  try {
    gitSha = execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString('utf8').trim();
  } catch {
    gitSha = '';
  }
  const stamp = Math.floor(Date.now() / 1000).toString(36);
  return gitSha ? `${gitSha}-${stamp}` : `b-${stamp}`;
}

const appVersion = readWebPackageVersion();
const appBuildId = resolveBuildId();
const appBuiltAt = new Date().toISOString();

function emitVersionJsonPlugin(): Plugin {
  return {
    name: 'pi-go-version-json',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'version.json',
        source: JSON.stringify(
          {
            version: appVersion,
            buildId: appBuildId,
            builtAt: appBuiltAt
          },
          null,
          2
        )
      });
    }
  };
}

export default defineConfig({
  base: './',
  define: {
    __PIGO_APP_VERSION__: JSON.stringify(appVersion),
    __PIGO_BUILD_ID__: JSON.stringify(appBuildId)
  },
  plugins: [react(), tailwindcss(), emitVersionJsonPlugin()],
  // Let Rollup isolate shared helpers. Forcing the full Mermaid graph into
  // a manual chunk makes it a startup dependency of the chat view.
  build: { outDir: 'dist' }
});
