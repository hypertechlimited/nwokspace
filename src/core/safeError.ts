/**
 * @file safeError.ts
 * @description Maps raw runtime, DOM, IndexedDB, Web Crypto, filesystem, and network
 * exceptions to stable, user-safe messages and error codes. Prevents leaking internal
 * stack details, paths, or browser internals in visible UI banners/toasts.
 */

export type SafeErrorCode =
  | 'PERMISSION_DENIED'
  | 'NOT_FOUND'
  | 'STORAGE_QUOTA'
  | 'NETWORK_OFFLINE'
  | 'TIMEOUT'
  | 'DECRYPT_FAILED'
  | 'INVALID_INPUT'
  | 'CONFLICT'
  | 'UNKNOWN';

export function classifyErrorCode(err: unknown): SafeErrorCode {
  if (!err || typeof err !== 'object') return 'UNKNOWN';
  const name = 'name' in err && typeof err.name === 'string' ? err.name : '';
  const msg = 'message' in err && typeof err.message === 'string' ? err.message.toLowerCase() : '';

  if (name === 'NotAllowedError' || name === 'SecurityError' || /permission|denied|unauthorized|forbidden/.test(msg)) {
    return 'PERMISSION_DENIED';
  }
  if (name === 'QuotaExceededError' || /quota|disk full|storage.*full|insufficient storage/.test(msg)) {
    return 'STORAGE_QUOTA';
  }
  if (name === 'AbortError' || name === 'TimeoutError' || /timed out|timeout|aborted/.test(msg)) {
    return 'TIMEOUT';
  }
  if (name === 'NotFoundError' || /not found|missing|enoent/.test(msg)) {
    return 'NOT_FOUND';
  }
  if (/decrypt|bad decrypt|operationerror|invalid key|authentication tag/.test(msg) || name === 'OperationError') {
    return 'DECRYPT_FAILED';
  }
  if (/offline|failed to fetch|networkerror|load failed|err_internet|econnrefused/.test(msg)) {
    return 'NETWORK_OFFLINE';
  }
  if (/conflict|already exists|duplicate|constraint/.test(msg)) {
    return 'CONFLICT';
  }
  if (/invalid|malformed|syntax|parse|bad request/.test(msg)) {
    return 'INVALID_INPUT';
  }
  return 'UNKNOWN';
}

const DEFAULT_SAFE_MESSAGES: Record<SafeErrorCode, string> = {
  PERMISSION_DENIED: 'Permission denied. Check browser or device permissions and try again.',
  STORAGE_QUOTA: 'Storage is full. Free space or archive old items and try again.',
  TIMEOUT: 'The request timed out. Please try again.',
  NOT_FOUND: 'The requested item could not be found.',
  DECRYPT_FAILED: 'Could not decrypt this item with the current key.',
  NETWORK_OFFLINE: 'Network unavailable. Changes remain safe locally.',
  CONFLICT: 'A conflict occurred with an existing item. Please refresh and retry.',
  INVALID_INPUT: 'Invalid input. Please check the values and try again.',
  UNKNOWN: 'Something went wrong. Please try again.',
};

/**
 * Converts any caught error into a calm, user-safe message while logging the raw
 * error to `console.error` for developer debugging.
 */
export function toSafeErrorMessage(err: unknown, fallback?: string, logScope?: string): string {
  if (logScope && typeof console !== 'undefined') {
    console.error(`[${logScope}]`, err);
  }
  const code = classifyErrorCode(err);
  if (code === 'UNKNOWN' && fallback) {
    return fallback;
  }
  return DEFAULT_SAFE_MESSAGES[code];
}
