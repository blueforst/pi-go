import { detectPlatformBridge } from './platform';
import { PiGoTransport } from './transport';

export const platformBridge = detectPlatformBridge();
export const liveTransport = new PiGoTransport();
