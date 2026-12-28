/**
 * @file ShareDecryptViewer.tsx
 * @description Standalone unauthenticated read-only viewer for encrypted
 * #album=, #file=, #doc=, and #share= capability links.
 *
 * Security invariants:
 * - Decryption key stays strictly inside browser RAM from location.hash;
 *   never sent in HTTP requests, query params, cookies, or localStorage.
 * - Renders calm revoked/expired/invalid states without leaking vault metadata.
 * - Uses safe React text nodes (no raw innerHTML injection).
 */

import React, { useEffect, useState } from 'react';
import { ArrowLeft, Download, FileText, Image as ImageIcon, Lock, ShieldAlert } from 'lucide-react';
import { fetchRemoteShare } from '../core/byoServer';
import { b64ToBytes } from '../core/crypto';
import { BrandMark } from './ui/marks';
import { Button } from './ui/primitives';

export interface ParsedShareHash {
  kind: 'album' | 'file' | 'doc' | 'share';
  id: string;
  keyB64Url: string;
}

export function parseShareLocationHash(hash: string): ParsedShareHash | null {
  const clean = hash.replace(/^#/, '');
  if (!clean) return null;
  const params = new URLSearchParams(clean);
  const keyB64Url = params.get('key') || params.get('k') || '';
  for (const kind of ['album', 'file', 'doc', 'share'] as const) {
    const id = params.get(kind);
    if (id && id.length >= 2) {
      return { kind, id, keyB64Url };
    }
  }
  return null;
}

function b64UrlToBytes(input: string): Uint8Array<ArrayBuffer> {
  const norm = input.replace(/-/g, '+').replace(/_/g, '/');
  const padded = norm + '='.repeat((4 - (norm.length % 4)) % 4);
  return b64ToBytes(padded);
}

interface DecryptedAlbumItem {
  name: string;
  mimeType: string;
  dataUrl: string;
}

interface ShareDecryptViewerProps {
  share: ParsedShareHash;
  onExit: () => void;
}

export const ShareDecryptViewer: React.FC<ShareDecryptViewerProps> = ({ share, onExit }) => {
  const [status, setStatus] = useState<'loading' | 'ready' | 'revoked' | 'expired' | 'error'>('loading');
  const [errorMsg, setErrorMsg] = useState('');
  const [title, setTitle] = useState('Encrypted Share');
  const [mimeType, setMimeType] = useState('text/plain');
  const [textContent, setTextContent] = useState<string | null>(null);
  const [mediaUrl, setMediaUrl] = useState<string | null>(null);
  const [albumItems, setAlbumItems] = useState<DecryptedAlbumItem[]>([]);
  const [activeAlbumIdx, setActiveAlbumIdx] = useState<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    let objectUrl: string | null = null;

    const loadAndDecrypt = async () => {
      try {
        setStatus('loading');
        const res = await fetchRemoteShare(window.location.origin, share.id);
        if (cancelled) return;
        if (!res.ok || !res.record) {
          if (res.revoked) {
            setStatus('revoked');
            return;
          }
          if (res.expired) {
            setStatus('expired');
            return;
          }
          setErrorMsg(
            res.status === 404
              ? 'This encrypted share link was not found on the current server. Make sure you are opening it on the host where it was published.'
              : res.error || 'Could not retrieve encrypted share payload.'
          );
          setStatus('error');
          return;
        }

        const rec = res.record;
        setTitle(rec.name || `Shared ${share.kind}`);
        setMimeType(rec.mimeType || 'application/octet-stream');

        if (!share.keyB64Url) {
          setErrorMsg('Decryption key is missing from the link fragment (#key=…).');
          setStatus('error');
          return;
        }

        const rawKey = b64UrlToBytes(share.keyB64Url);
        if (rawKey.byteLength !== 32 && rawKey.byteLength !== 16) {
          setErrorMsg('Invalid decryption key length in URL fragment.');
          setStatus('error');
          return;
        }

        const key = await crypto.subtle.importKey(
          'raw',
          rawKey,
          { name: 'AES-GCM', length: rawKey.byteLength * 8 },
          false,
          ['decrypt']
        );
        const iv = b64ToBytes(rec.ivB64);
        const cipher = b64ToBytes(rec.ciphertextB64);
        const plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher);
        if (cancelled) return;

        const mime = rec.mimeType || '';
        if (share.kind === 'album' || mime === 'application/x-afno-album+json') {
          const decoded = JSON.parse(new TextDecoder().decode(plainBuf)) as {
            title?: string;
            items?: DecryptedAlbumItem[];
          };
          if (decoded.title) setTitle(decoded.title);
          setAlbumItems(Array.isArray(decoded.items) ? decoded.items : []);
        } else if (mime.startsWith('image/') || mime.startsWith('video/') || mime.startsWith('audio/')) {
          const blob = new Blob([plainBuf], { type: mime });
          objectUrl = URL.createObjectURL(blob);
          setMediaUrl(objectUrl);
        } else if (mime === 'application/pdf') {
          const blob = new Blob([plainBuf], { type: 'application/pdf' });
          objectUrl = URL.createObjectURL(blob);
          setMediaUrl(objectUrl);
        } else {
          const text = new TextDecoder().decode(plainBuf);
          setTextContent(text);
        }
        setStatus('ready');
      } catch {
        if (!cancelled) {
          setErrorMsg('Failed to decrypt this link. The fragment key may be incorrect or the ciphertext was modified.');
          setStatus('error');
        }
      }
    };

    void loadAndDecrypt();
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [share.id, share.keyB64Url, share.kind]);

  const handleDownload = () => {
    if (mediaUrl) {
      const a = document.createElement('a');
      a.href = mediaUrl;
      a.download = title;
      a.click();
      return;
    }
    if (textContent !== null) {
      const blob = new Blob([textContent], { type: mimeType || 'text/plain' });
      const u = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = u;
      a.download = title.endsWith('.txt') || title.endsWith('.md') ? title : `${title}.txt`;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(u), 1000);
    }
  };

  return (
    <div
      className="flex min-h-screen w-screen flex-col"
      style={{ backgroundColor: 'var(--bg-canvas)', color: 'var(--text-primary)' }}
    >
      <header
        className="flex h-[52px] shrink-0 items-center justify-between border-b px-5"
        style={{ backgroundColor: 'var(--bg-rail)', borderColor: 'var(--border-hairline)' }}
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <BrandMark size={18} />
          <span className="text-[13px] font-semibold tracking-[-0.02em]">Afno Encrypted Share</span>
          <span className="text-xs" style={{ color: 'var(--text-faint)' }}>/</span>
          <span className="truncate text-xs" style={{ color: 'var(--text-secondary)' }}>
            {title}
          </span>
        </div>
        <div className="flex items-center gap-2">
          {status === 'ready' && (mediaUrl || textContent !== null) && (
            <Button variant="secondary" size="xs" onClick={handleDownload}>
              <Download className="h-3.5 w-3.5" strokeWidth={1.5} />
              Download
            </Button>
          )}
          <Button variant="ghost" size="xs" onClick={onExit}>
            <ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.5} />
            Open Workspace
          </Button>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-[960px] flex-1 flex-col items-center justify-center p-6">
        {status === 'loading' && (
          <div className="flex flex-col items-center gap-3 text-center">
            <Lock className="h-7 w-7 animate-pulse" strokeWidth={1.5} style={{ color: 'var(--accent)' }} />
            <p className="text-sm font-medium">Decrypting locally in your browser…</p>
            <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
              The decryption key never leaves your device memory.
            </p>
          </div>
        )}

        {(status === 'revoked' || status === 'expired' || status === 'error') && (
          <div
            className="w-full max-w-md rounded-[8px] border p-6 text-center"
            style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-hairline)' }}
          >
            <ShieldAlert
              className="mx-auto mb-3 h-7 w-7"
              strokeWidth={1.5}
              style={{ color: status === 'error' ? 'var(--semantic-err)' : 'var(--semantic-warn)' }}
            />
            <h1 className="text-sm font-semibold">
              {status === 'revoked'
                ? 'Share link revoked'
                : status === 'expired'
                ? 'Share link expired'
                : 'Unable to open share link'}
            </h1>
            <p className="mt-2 text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
              {status === 'revoked'
                ? 'The owner revoked access to this encrypted link.'
                : status === 'expired'
                ? 'This capability link passed its expiration time.'
                : errorMsg}
            </p>
            <div className="mt-5">
              <Button variant="primary" size="sm" onClick={onExit}>
                Go to Afno Workspace
              </Button>
            </div>
          </div>
        )}

        {status === 'ready' && (
          <div className="w-full space-y-4">
            {albumItems.length > 0 && (
              <div className="space-y-4">
                <div className="flex items-center gap-2 text-xs" style={{ color: 'var(--text-muted)' }}>
                  <ImageIcon className="h-4 w-4" strokeWidth={1.5} />
                  <span className="tabular-nums">{albumItems.length} decrypted items</span>
                </div>
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
                  {albumItems.map((item, idx) => (
                    <button
                      key={`${item.name}-${idx}`}
                      type="button"
                      onClick={() => setActiveAlbumIdx(idx)}
                      className="group overflow-hidden rounded-[6px] border text-left"
                      style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-surface)' }}
                    >
                      <img
                        src={item.dataUrl}
                        alt={item.name}
                        className="aspect-square w-full object-cover transition-transform duration-150 group-hover:scale-[1.02]"
                      />
                      <p className="truncate px-2 py-1.5 text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                        {item.name}
                      </p>
                    </button>
                  ))}
                </div>
                {activeAlbumIdx !== null && albumItems[activeAlbumIdx] && (
                  <div
                    className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-6"
                    onClick={() => setActiveAlbumIdx(null)}
                  >
                    <img
                      src={albumItems[activeAlbumIdx].dataUrl}
                      alt={albumItems[activeAlbumIdx].name}
                      className="max-h-[90vh] max-w-[90vw] rounded-[6px] object-contain"
                      onClick={(e) => e.stopPropagation()}
                    />
                  </div>
                )}
              </div>
            )}

            {mediaUrl && mimeType.startsWith('image/') && (
              <div className="flex justify-center">
                <img src={mediaUrl} alt={title} className="max-h-[78vh] max-w-full rounded-[8px] border" style={{ borderColor: 'var(--border-hairline)' }} />
              </div>
            )}

            {mediaUrl && mimeType.startsWith('video/') && (
              <video src={mediaUrl} controls className="mx-auto max-h-[78vh] w-full rounded-[8px] bg-black" />
            )}

            {mediaUrl && mimeType.startsWith('audio/') && (
              <div className="mx-auto max-w-lg rounded-[8px] border p-6" style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-hairline)' }}>
                <audio src={mediaUrl} controls className="w-full" />
              </div>
            )}

            {mediaUrl && mimeType === 'application/pdf' && (
              <iframe src={mediaUrl} title={title} className="h-[78vh] w-full rounded-[8px] border" style={{ borderColor: 'var(--border-hairline)' }} />
            )}

            {textContent !== null && (
              <article
                className="w-full rounded-[8px] border p-6"
                style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-hairline)' }}
              >
                <div className="mb-4 flex items-center gap-2 border-b pb-3 text-xs" style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-muted)' }}>
                  <FileText className="h-4 w-4" strokeWidth={1.5} />
                  <span>Read-only decrypted view · end-to-end encrypted</span>
                </div>
                <pre className="whitespace-pre-wrap break-words font-sans text-[13.5px] leading-relaxed" style={{ color: 'var(--text-primary)' }}>
                  {textContent}
                </pre>
              </article>
            )}
          </div>
        )}
      </main>
    </div>
  );
};
