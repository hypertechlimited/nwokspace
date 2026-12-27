/**
 * @file crossTabLock.ts
 * @description Synchronizes vault lock/unlock events across every open nWokspace
 * browser tab via BroadcastChannel, and provides clipboard auto-clear for
 * sensitive secrets like 12-word recovery phrases.
 */

const CHANNEL_NAME = 'nwokspace-vault-sync-v2';

type LockEvent =
  | { type: 'LOCK'; sourceTabId: string; timestamp: number }
  | { type: 'VAULT_UPDATED'; sourceTabId: string; timestamp: number };

const TAB_ID = `tab-${Math.random().toString(36).slice(2, 10)}`;

export class CrossTabLockSync {
  private channel: BroadcastChannel | null = null;
  private onLock: () => void;
  private onVaultUpdated?: () => void;

  constructor(onLock: () => void, onVaultUpdated?: () => void) {
    this.onLock = onLock;
    this.onVaultUpdated = onVaultUpdated;

    if (typeof BroadcastChannel !== 'undefined') {
      try {
        this.channel = new BroadcastChannel(CHANNEL_NAME);
        this.channel.onmessage = (event: MessageEvent<LockEvent>) => {
          const data = event.data;
          if (!data || data.sourceTabId === TAB_ID) return;
          if (data.type === 'LOCK') {
            this.onLock();
          } else if (data.type === 'VAULT_UPDATED') {
            this.onVaultUpdated?.();
          }
        };
      } catch {
        this.channel = null;
      }
    }
  }

  broadcastLock(): void {
    this.channel?.postMessage({
      type: 'LOCK',
      sourceTabId: TAB_ID,
      timestamp: Date.now(),
    } satisfies LockEvent);
  }

  broadcastVaultUpdated(): void {
    this.channel?.postMessage({
      type: 'VAULT_UPDATED',
      sourceTabId: TAB_ID,
      timestamp: Date.now(),
    } satisfies LockEvent);
  }

  destroy(): void {
    this.channel?.close();
    this.channel = null;
  }
}

/**
 * Copies sensitive text to the clipboard and schedules an automatic clear
 * after `clearAfterMs` (default 45 seconds) to reduce exposure window.
 */
export async function copyWithAutoClear(text: string, clearAfterMs = 45_000): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    window.setTimeout(async () => {
      try {
        const current = await navigator.clipboard.readText();
        if (current === text) {
          await navigator.clipboard.writeText('');
        }
      } catch {
        // Ignore readText permission denials silently
      }
    }, clearAfterMs);
    return true;
  } catch {
    return false;
  }
}
