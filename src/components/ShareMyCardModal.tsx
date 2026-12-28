import React, { useEffect, useMemo, useState } from 'react';
import QRCode from 'qrcode';
import { Check, Copy, Download, Link2, Share2, X } from 'lucide-react';
import { copySensitiveText } from '../core/clipboard';
import { buildContactInviteUrl, buildVaultPublicCard } from '../core/contactShare';
import { downloadTextFile } from '../core/selfHost';
import type { VaultRecord } from '../core/types';
import { Button, IconButton, ModalFrame } from './ui/primitives';

interface ShareMyCardModalProps {
  open: boolean;
  onClose: () => void;
  vault: VaultRecord | null;
  clipboardClearSeconds?: number;
  onStartClaimVault: () => void;
  onNotify: (msg: string, tone?: 'neutral' | 'ok' | 'warn' | 'err') => void;
}

export const ShareMyCardModal: React.FC<ShareMyCardModalProps> = ({
  open,
  onClose,
  vault,
  clipboardClearSeconds = 30,
  onStartClaimVault,
  onNotify,
}) => {
  const [qrUrl, setQrUrl] = useState('');
  const [copiedMode, setCopiedMode] = useState<'link' | 'json' | null>(null);

  const card = useMemo(() => (vault ? buildVaultPublicCard(vault) : null), [vault]);
  const inviteUrl = useMemo(() => (card ? buildContactInviteUrl(card) : ''), [card]);
  const cardJson = useMemo(() => (card ? JSON.stringify(card) : ''), [card]);
  const canNativeShare = typeof navigator !== 'undefined' && typeof navigator.share === 'function';

  useEffect(() => {
    if (!open || !inviteUrl) {
      setQrUrl('');
      return;
    }
    let cancelled = false;
    void QRCode.toDataURL(inviteUrl, {
      margin: 2,
      width: 240,
      color: { dark: '#08090A', light: '#FFFFFF' },
    })
      .then((url) => {
        if (!cancelled) setQrUrl(url);
      })
      .catch(() => {
        if (!cancelled) setQrUrl('');
      });
    return () => {
      cancelled = true;
    };
  }, [open, inviteUrl]);

  const handleCopy = async (mode: 'link' | 'json') => {
    const payload = mode === 'link' ? inviteUrl : cardJson;
    if (!payload) return;
    await copySensitiveText(payload, clipboardClearSeconds);
    setCopiedMode(mode);
    onNotify(
      mode === 'link' ? 'Copied invite link.' : 'Copied public contact card JSON.',
      'ok'
    );
    window.setTimeout(() => setCopiedMode(null), 1600);
  };

  const handleNativeShare = async () => {
    if (!vault || !inviteUrl) return;
    try {
      await navigator.share({
        title: `Connect with ${vault.handle} on Afno Workspace`,
        text: `Public key fingerprint: ${vault.fingerprint}`,
        url: inviteUrl,
      });
    } catch {
      // User dismissed share sheet
    }
  };

  const handleDownloadCard = () => {
    if (!vault || !card) return;
    const safeName = vault.username.replace(/[^a-z0-9_-]/gi, '').toLowerCase() || 'identity';
    downloadTextFile(
      `${safeName}.nwcard.json`,
      JSON.stringify(card, null, 2),
      'application/json'
    );
    onNotify('Downloaded .nwcard.json file.', 'ok');
  };

  return (
    <ModalFrame
      open={open}
      onClose={onClose}
      ariaLabel="Share my contact card"
      maxWidthClass="max-w-sm"
    >
      <div className="p-5">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h3 className="text-[14px] font-semibold tracking-[-0.014em]">
              Share Contact Card
            </h3>
            <p className="mt-0.5 text-xs" style={{ color: 'var(--text-muted)' }}>
              Public keys only — safe to send anywhere.
            </p>
          </div>
          <IconButton size="xs" aria-label="Close share modal" onClick={onClose}>
            <X className="h-3.5 w-3.5" strokeWidth={1.5} />
          </IconButton>
        </div>

        {!vault || !card ? (
          <div className="mt-5 space-y-3 text-center">
            <p className="text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
              Create an identity vault first to generate your cryptographic contact link and QR code.
            </p>
            <Button
              variant="primary"
              size="sm"
              fullWidth
              onClick={() => {
                onClose();
                onStartClaimVault();
              }}
            >
              Create Vault Identity
            </Button>
          </div>
        ) : (
          <div className="mt-4 space-y-4">
            <div
              className="flex flex-col items-center rounded-[8px] border p-4"
              style={{
                borderColor: 'var(--border-hairline)',
                backgroundColor: 'var(--bg-rail)',
              }}
            >
              {qrUrl ? (
                <img
                  src={qrUrl}
                  alt={`Invite QR code for ${vault.handle}`}
                  className="h-[176px] w-[176px] rounded-[6px] bg-white p-1.5"
                />
              ) : (
                <div className="flex h-[176px] w-[176px] items-center justify-center text-xs" style={{ color: 'var(--text-faint)' }}>
                  Generating QR…
                </div>
              )}
              <p className="font-mono-tabular mt-3 text-[12.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                {vault.handle}
              </p>
              <p className="font-mono-tabular mt-0.5 text-[10.5px]" style={{ color: 'var(--text-faint)' }}>
                {vault.fingerprint}
              </p>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <Button variant="primary" size="sm" onClick={() => void handleCopy('link')}>
                {copiedMode === 'link' ? (
                  <Check className="h-3.5 w-3.5" strokeWidth={1.5} />
                ) : (
                  <Link2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                )}
                {copiedMode === 'link' ? 'Copied' : 'Copy Link'}
              </Button>
              <Button variant="secondary" size="sm" onClick={() => void handleCopy('json')}>
                {copiedMode === 'json' ? (
                  <Check className="h-3.5 w-3.5" strokeWidth={1.5} />
                ) : (
                  <Copy className="h-3.5 w-3.5" strokeWidth={1.5} />
                )}
                {copiedMode === 'json' ? 'Copied' : 'Copy JSON'}
              </Button>
              <Button variant="secondary" size="sm" onClick={handleDownloadCard}>
                <Download className="h-3.5 w-3.5" strokeWidth={1.5} />
                Download File
              </Button>
              {canNativeShare ? (
                <Button variant="secondary" size="sm" onClick={() => void handleNativeShare()}>
                  <Share2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                  Share…
                </Button>
              ) : (
                <Button variant="ghost" size="sm" onClick={onClose}>
                  Done
                </Button>
              )}
            </div>
          </div>
        )}
      </div>
    </ModalFrame>
  );
};
