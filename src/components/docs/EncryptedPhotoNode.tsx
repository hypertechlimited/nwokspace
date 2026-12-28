/**
 * @file EncryptedPhotoNode.tsx
 * @description Custom TipTap Node + React NodeView storing strictly driveNodeId
 * and caption (zero base64 inside CRDT state). Lazily decrypts via
 * decryptDriveNodeToBlob and revokes Object URLs on unmount.
 */

import React, { useEffect, useState } from 'react';
import { Node, mergeAttributes } from '@tiptap/core';
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react';
import { Image as ImageIcon } from 'lucide-react';
import { db } from '../../core/db';
import { decryptDriveNodeToBlob } from '../../core/photosEngine';

const EncryptedPhotoNodeView: React.FC<NodeViewProps> = ({ node, updateAttributes }) => {
  const driveNodeId = String(node.attrs.driveNodeId || '');
  const caption = String(node.attrs.caption || '');
  const [imgUrl, setImgUrl] = useState<string | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'missing'>('loading');

  useEffect(() => {
    let cancelled = false;
    let urlToRevoke: string | null = null;

    const load = async () => {
      if (!driveNodeId) {
        setStatus('missing');
        return;
      }
      try {
        const meta = await db.driveNodes.get(driveNodeId);
        if (!meta) {
          if (!cancelled) setStatus('missing');
          return;
        }
        const blob = await decryptDriveNodeToBlob(meta);
        if (!blob || cancelled) {
          if (!cancelled) setStatus('missing');
          return;
        }
        urlToRevoke = URL.createObjectURL(blob);
        setImgUrl(urlToRevoke);
        setStatus('ready');
      } catch {
        if (!cancelled) setStatus('missing');
      }
    };

    void load();
    return () => {
      cancelled = true;
      if (urlToRevoke) URL.revokeObjectURL(urlToRevoke);
    };
  }, [driveNodeId]);

  return (
    <NodeViewWrapper
      className="my-3 overflow-hidden rounded-[8px] border"
      style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)' }}
      contentEditable={false}
    >
      {status === 'ready' && imgUrl ? (
        <img
          src={imgUrl}
          alt={caption || 'Encrypted photo'}
          className="max-h-[420px] w-full object-contain"
          style={{ backgroundColor: 'var(--bg-canvas)' }}
        />
      ) : (
        <div
          className="flex h-[120px] flex-col items-center justify-center gap-1.5 text-xs"
          style={{ color: 'var(--text-muted)' }}
        >
          <ImageIcon className="h-5 w-5" strokeWidth={1.5} />
          <span>{status === 'loading' ? 'Decrypting photo…' : 'Referenced photo unavailable'}</span>
        </div>
      )}
      <div className="border-t px-3 py-1.5" style={{ borderColor: 'var(--border-hairline)' }}>
        <input
          type="text"
          value={caption}
          onChange={(e) => updateAttributes({ caption: e.target.value })}
          placeholder="Add caption…"
          className="w-full bg-transparent text-[11.5px] outline-none"
          style={{ color: 'var(--text-secondary)' }}
        />
      </div>
    </NodeViewWrapper>
  );
};

export const EncryptedPhotoNode = Node.create({
  name: 'encryptedPhoto',
  group: 'block',
  atom: true,
  draggable: true,

  addAttributes() {
    return {
      driveNodeId: { default: '' },
      caption: { default: '' },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-afno-photo]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      'div',
      mergeAttributes(HTMLAttributes, { 'data-afno-photo': HTMLAttributes.driveNodeId || '' }),
    ];
  },

  addNodeView() {
    return ReactNodeViewRenderer(EncryptedPhotoNodeView);
  },
});
