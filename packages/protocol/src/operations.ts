import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, utf8ToBytes } from './encoding.js';

// A compact equality key for bounded delivery receipts. Never save prompt text.
export function operationFingerprint(value: unknown): string {
  return bytesToHex(sha256(utf8ToBytes(JSON.stringify(value))));
}

export type OperationStatus =
  | { state: 'unknown' | 'pending' }
  | { state: 'failed'; error: string }
  | { state: 'accepted'; sessionId: string; disposition?: 'handled' };
