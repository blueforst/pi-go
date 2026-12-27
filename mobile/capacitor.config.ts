import type { CapacitorConfig } from '@capacitor/cli';
import type {} from '@capgo/capacitor-updater';

const config: CapacitorConfig = {
  appId: 'dev.pigo.mobile',
  appName: 'Pi-Go',
  webDir: '../packages/web/dist',
  plugins: {
    CapacitorUpdater: {
      // Pi-Go checks its own Relay. Only an explicit user action applies a bundle.
      autoUpdate: false,
      statsUrl: '',
      appReadyTimeout: 10000,
      responseTimeout: 90
    }
  },
  server: {
    androidScheme: 'https'
  },
  ios: {
    contentInset: 'automatic'
  },
  android: {
    allowMixedContent: false
  }
};

export default config;
