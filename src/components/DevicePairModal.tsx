import React, { useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { Check, Copy, Link2, RefreshCw, Smartphone, X } from 'lucide-react';
import {
  collectLocalSyncBundle,
  createPairingTicket,
  decryptSyncBundle,
  encodePairingLink,
  encryptSyncBundle,
  mergeSyncBundle,
  parsePairingInput,
  previewSyncBundleMerge,
  type EncryptedSyncEnvelope,
  type PairingTicket,
  type SyncBundlePayload,
  type SyncMergePreview,
} from '../core/deviceSync';
import type { HarnessPrefs } from '../core/types';
import { closeP2PRoom, openP2PRoom } from '../transport/trysteroService';
import { Button, IconButton, ModalFrame, SegmentedControl, Textarea } from './ui/primitives';

interface DevicePairModalProps {
  open: boolean;
  onClose: () => void;
  prefs: HarnessPrefs;
  hostLabel: string;
  onSynced?: () => void;
  onNotify: (msg: string, tone?: 'neutral' | 'ok' | 'warn' | 'err') => void;
}

export const DevicePairModal: React.FC<DevicePairModalProps> = ({
  open,
  onClose,
  prefs,
  hostLabel,
  onSynced,
  onNotify,
}) => {
  const [mode, setMode] = useState<'host' | 'join'>('host');
  const [ticket, setTicket] = useState<PairingTicket | null>(null);
  const [qrUrl, setQrUrl] = useState('');
  const [joinInput, setJoinInput] = useState('');
  const [status, setStatus] = useState('Waiting for second device…');
  const [peerConnected, setPeerConnected] = useState(false);
  const [copied, setCopied] = useState(false);
  const [incomingBundle, setIncomingBundle] = useState<SyncBundlePayload | null>(null);
  const [mergePreview, setMergePreview] = useState<SyncMergePreview | null>(null);
  const activeRoomRef = useRef<string | null>(null);

  const linkUrl = useMemo(() => (ticket ? encodePairingLink(ticket) : ''), [ticket]);

  const teardownRoom = () => {
    if (activeRoomRef.current) {
      closeP2PRoom(activeRoomRef.current);
      activeRoomRef.current = null;
    }
    setPeerConnected(false);
  };

  useEffect(() => {
    if (!open) {
      teardownRoom();
      setIncomingBundle(null);
      setMergePreview(null);
      setJoinInput('');
      return;
    }
    if (mode !== 'host') return;
    const t = createPairingTicket(hostLabel);
    setTicket(t);
    setStatus('Waiting for second device…');
    void QRCode.toDataURL(encodePairingLink(t), {
      margin: 2,
      width: 220,
      color: { dark: '#08090A', light: '#FFFFFF' },
    })
      .then(setQrUrl)
      .catch(() => setQrUrl(''));

    try {
      const room = openP2PRoom(t.roomId, {
        strategy: prefs.relayStrategy,
        customRelays: prefs.customRelays,
        turnUrls: prefs.turnUrls,
      });
      activeRoomRef.current = t.roomId;
      const syncAction = room.makeAction<EncryptedSyncEnvelope>('sync-bundle');

      const unsubJoin = room.onPeerJoin(() => {
        setPeerConnected(true);
        setStatus('Device connected — exchanging encrypted snapshot…');
        void (async () => {
          try {
            const local = await collectLocalSyncBundle();
            const env = await encryptSyncBundle(local, t.keyB64, t.roomId);
            await syncAction.send(env);
          } catch {
            setStatus('Failed to send snapshot.');
          }
        })();
      });
      const unsubLeave = room.onPeerLeave(() => setPeerConnected(false));
      const unsubMsg = syncAction.onMessage(async (env) => {
        try {
          const bundle = await decryptSyncBundle(env, t.keyB64, t.roomId);
          const preview = await previewSyncBundleMerge(bundle);
          setIncomingBundle(bundle);
          setMergePreview(preview);
          setStatus('Received encrypted snapshot — review merge preview below.');
        } catch {
          setStatus('Could not decrypt incoming payload.');
        }
      });

      return () => {
        unsubJoin();
        unsubLeave();
        unsubMsg();
        teardownRoom();
      };
    } catch {
      setStatus('Unable to open P2P pairing room.');
      return undefined;
    }
  }, [open, mode, hostLabel, prefs.relayStrategy, prefs.customRelays, prefs.turnUrls]);

  const handleJoinRoom = () => {
    const parsed = parsePairingInput(joinInput);
    if (!parsed) {
      onNotify('Invalid or expired pairing link.', 'err');
      return;
    }
    teardownRoom();
    setTicket(parsed);
    setStatus('Connecting to host device…');
    try {
      const room = openP2PRoom(parsed.roomId, {
        strategy: prefs.relayStrategy,
        customRelays: prefs.customRelays,
        turnUrls: prefs.turnUrls,
      });
      activeRoomRef.current = parsed.roomId;
      const syncAction = room.makeAction<EncryptedSyncEnvelope>('sync-bundle');
      room.onPeerJoin(() => {
        setPeerConnected(true);
        setStatus('Connected — sending encrypted snapshot…');
        void (async () => {
          try {
            const local = await collectLocalSyncBundle();
            const env = await encryptSyncBundle(local, parsed.keyB64, parsed.roomId);
            await syncAction.send(env);
          } catch {
            setStatus('Failed to transmit snapshot.');
          }
        })();
      });
      syncAction.onMessage(async (env) => {
        try {
          const bundle = await decryptSyncBundle(env, parsed.keyB64, parsed.roomId);
          const preview = await previewSyncBundleMerge(bundle);
          setIncomingBundle(bundle);
          setMergePreview(preview);
          setStatus('Received encrypted snapshot — review merge preview below.');
        } catch {
          setStatus('Decryption failed — pairing ticket mismatch.');
        }
      });
    } catch {
      setStatus('Failed to connect to pairing room.');
    }
  };

  const handleConfirmMerge = async () => {
    if (!incomingBundle) return;
    const result = await mergeSyncBundle(incomingBundle);
    setIncomingBundle(null);
    setMergePreview(null);
    onSynced?.();
    const parts = [
      result.contactsAdded ? `${result.contactsAdded} contacts` : null,
      result.docsMerged ? `${result.docsMerged} docs` : null,
      result.eventsMerged ? `${result.eventsMerged} events` : null,
      result.aliasesAdded ? `${result.aliasesAdded} aliases` : null,
      result.domainsAdded ? `${result.domainsAdded} domains` : null,
    ].filter(Boolean);
    onNotify(
      parts.length > 0 ? `Merged ${parts.join(', ')}.` : 'All records were already up to date.',
      'ok'
    );
    onClose();
  };

  return (
    <ModalFrame open={open} onClose={onClose} ariaLabel="Pair device to sync" maxWidthClass="max-w-sm">
      <div className="p-5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Smartphone className="h-4 w-4" strokeWidth={1.5} />
            <h3 className="text-[14px] font-semibold tracking-[-0.014em]">QR Device Sync</h3>
          </div>
          <IconButton size="xs" onClick={onClose} aria-label="Close">
            <X className="h-3.5 w-3.5" strokeWidth={1.5} />
          </IconButton>
        </div>

        <p className="mt-1 text-xs" style={{ color: 'var(--text-muted)' }}>
          Syncs Contacts, Docs, Calendar events, and identity aliases over a one-time AES-256-GCM WebRTC room. Private identity keys never leave your device.
        </p>

        <SegmentedControl
          fullWidth
          className="mt-3.5"
          ariaLabel="Device pairing mode"
          value={mode}
          onChange={(v) => {
            teardownRoom();
            setIncomingBundle(null);
            setMergePreview(null);
            setMode(v);
          }}
          options={[
            { value: 'host', label: 'Show QR Code' },
            { value: 'join', label: 'Enter Link' },
          ]}
        />

        {incomingBundle ? (
          <div className="mt-4 space-y-3">
            <div
              className="rounded-[6px] border p-3.5 text-xs"
              style={{ borderColor: 'var(--semantic-ok)', backgroundColor: 'var(--bg-rail)' }}
            >
              <p className="font-medium" style={{ color: 'var(--semantic-ok)' }}>
                Encrypted snapshot ready ({incomingBundle.version === 2 ? 'v2' : 'v1'})
              </p>
              {mergePreview ? (
                <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1.5 text-[11px]">
                  <div>
                    <dt style={{ color: 'var(--text-faint)' }}>Contacts</dt>
                    <dd className="font-mono-tabular" style={{ color: 'var(--text-secondary)' }}>
                      +{mergePreview.contactsNew} new · {mergePreview.contactsSkipped} kept
                    </dd>
                  </div>
                  <div>
                    <dt style={{ color: 'var(--text-faint)' }}>Documents</dt>
                    <dd className="font-mono-tabular" style={{ color: 'var(--text-secondary)' }}>
                      +{mergePreview.docsNew} new · {mergePreview.docsUpdated} upd
                    </dd>
                  </div>
                  <div>
                    <dt style={{ color: 'var(--text-faint)' }}>Calendar</dt>
                    <dd className="font-mono-tabular" style={{ color: 'var(--text-secondary)' }}>
                      +{mergePreview.eventsNew} new · {mergePreview.eventsUpdated} upd
                    </dd>
                  </div>
                  <div>
                    <dt style={{ color: 'var(--text-faint)' }}>Aliases &amp; Domains</dt>
                    <dd className="font-mono-tabular" style={{ color: 'var(--text-secondary)' }}>
                      +{mergePreview.aliasesNew} / +{mergePreview.domainsNew}
                    </dd>
                  </div>
                </dl>
              ) : (
                <p className="font-mono-tabular mt-1.5" style={{ color: 'var(--text-secondary)' }}>
                  {incomingBundle.contacts.length} contacts · {incomingBundle.docs.length} documents
                </p>
              )}
              <p className="mt-2 text-[11px]" style={{ color: 'var(--text-faint)' }}>
                Non-destructive merge: pinned contact keys are never overwritten and newer timestamps win.
              </p>
            </div>
            <div className="flex justify-end gap-2">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setIncomingBundle(null);
                  setMergePreview(null);
                }}
              >
                Discard
              </Button>
              <Button variant="primary" size="sm" onClick={() => void handleConfirmMerge()}>
                Confirm &amp; Merge
              </Button>
            </div>
          </div>
        ) : mode === 'host' ? (
          <div className="mt-4 space-y-3">
            <div
              className="flex flex-col items-center rounded-[8px] border p-4"
              style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)' }}
            >
              {qrUrl ? (
                <img src={qrUrl} alt="Device pairing QR" className="h-[168px] w-[168px] rounded-[6px] bg-white p-1.5" />
              ) : (
                <div className="flex h-[168px] w-[168px] items-center justify-center text-xs" style={{ color: 'var(--text-faint)' }}>
                  Generating QR…
                </div>
              )}
              <p className="mt-2.5 text-[11px]" style={{ color: peerConnected ? 'var(--semantic-ok)' : 'var(--text-faint)' }}>
                {status}
              </p>
            </div>
            <div className="flex gap-2">
              <Button
                variant="secondary"
                size="sm"
                fullWidth
                onClick={() => {
                  if (!linkUrl) return;
                  void navigator.clipboard.writeText(linkUrl);
                  setCopied(true);
                  onNotify('Pairing link copied (valid for 10 min).', 'ok');
                  window.setTimeout(() => setCopied(false), 1600);
                }}
              >
                {copied ? <Check className="h-3.5 w-3.5" strokeWidth={1.5} /> : <Copy className="h-3.5 w-3.5" strokeWidth={1.5} />}
                {copied ? 'Copied' : 'Copy Link'}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setMode('join');
                  window.setTimeout(() => setMode('host'), 10);
                }}
              >
                <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.5} />
              </Button>
            </div>
          </div>
        ) : (
          <div className="mt-4 space-y-3">
            <Textarea
              mono
              rows={3}
              value={joinInput}
              onChange={(e) => setJoinInput(e.target.value)}
              placeholder="Paste https://…/#pair=… pairing link"
              className="resize-none"
            />
            <p className="text-[11px]" style={{ color: peerConnected ? 'var(--semantic-ok)' : 'var(--text-faint)' }}>
              {status}
            </p>
            <Button variant="primary" size="sm" fullWidth disabled={!joinInput.trim()} onClick={handleJoinRoom}>
              <Link2 className="h-3.5 w-3.5" strokeWidth={1.5} />
              Connect &amp; Sync
            </Button>
          </div>
        )}
      </div>
    </ModalFrame>
  );
};
