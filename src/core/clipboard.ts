/**
 * @file clipboard.ts
 * @description Clipboard helper with optional automatic clear timer for sensitive
 * keys, public contact cards, and recovery artifacts.
 */

let clearTimer: number | null = null;
let lastCopied = '';

export async function copySensitiveText(
  text: string,
  clearAfterSeconds: number,
  onCleared?: () => void
): Promise<void> {
  await navigator.clipboard.writeText(text);
  lastCopied = text;

  if (clearTimer !== null) {
    window.clearTimeout(clearTimer);
    clearTimer = null;
  }

  if (clearAfterSeconds > 0) {
    clearTimer = window.setTimeout(async () => {
      clearTimer = null;
      try {
        if (document.hasFocus()) {
          const current = await navigator.clipboard.readText().catch(() => lastCopied);
          if (current === lastCopied) {
            await navigator.clipboard.writeText('');
            onCleared?.();
          }
        }
      } catch {
        // Ignore clipboard permission denials in background contexts
      } finally {
        lastCopied = '';
      }
    }, clearAfterSeconds * 1000);
  }
}

export function clearClipboardTimer(): void {
  if (clearTimer !== null) {
    window.clearTimeout(clearTimer);
    clearTimer = null;
  }
  lastCopied = '';
}
