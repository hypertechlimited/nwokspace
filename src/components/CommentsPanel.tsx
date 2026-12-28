import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Check, MessageSquare, RotateCcw, Send, Trash2 } from 'lucide-react';
import { recordActivity } from '../core/activityLog';
import { randomId } from '../core/crypto';
import { db, formatRelativeTime } from '../core/db';
import { useMountedRef } from '../core/safeAsync';
import type { DocCommentRecord } from '../core/types';
import { filterByVault, getActiveVaultId } from '../core/vaultScope';
import { Button, Input, SegmentedControl } from './ui/primitives';

interface CommentsPanelProps {
  resourceKind: 'doc' | 'sheet';
  resourceId: string;
  resourceTitle: string;
  actorHandle: string;
  actorFingerprint: string;
  canComment?: boolean;
  onNotify: (msg: string, tone?: 'neutral' | 'ok' | 'warn' | 'err') => void;
}

export const CommentsPanel: React.FC<CommentsPanelProps> = ({
  resourceKind,
  resourceId,
  resourceTitle,
  actorHandle,
  actorFingerprint,
  canComment = true,
  onNotify,
}) => {
  const mountedRef = useMountedRef();
  const [comments, setComments] = useState<DocCommentRecord[]>([]);
  const [body, setBody] = useState('');
  const [anchorLabel, setAnchorLabel] = useState('');
  const [filter, setFilter] = useState<'open' | 'resolved' | 'all'>('open');

  const loadComments = useCallback(async () => {
    const all = filterByVault(
      await db.docComments.orderBy('createdAt').reverse().toArray()
    );
    if (!mountedRef.current) return;
    setComments(
      all.filter((c) => c.resourceKind === resourceKind && c.resourceId === resourceId)
    );
  }, [resourceKind, resourceId, mountedRef]);

  useEffect(() => {
    void loadComments();
  }, [loadComments]);

  const visibleComments = useMemo(() => {
    if (filter === 'open') return comments.filter((c) => !c.resolved);
    if (filter === 'resolved') return comments.filter((c) => c.resolved);
    return comments;
  }, [comments, filter]);

  const handleAddComment = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = body.trim();
    if (!trimmed || !canComment) return;
    const item: DocCommentRecord = {
      id: `cmt-${randomId(7)}`,
      resourceKind,
      resourceId,
      authorHandle: actorHandle || 'local-vault',
      authorFingerprint: actorFingerprint || 'LOCAL',
      body: trimmed,
      anchorLabel: anchorLabel.trim() || undefined,
      resolved: false,
      createdAt: Date.now(),
      vaultId: getActiveVaultId(),
    };
    await db.docComments.put(item);
    await recordActivity({
      actorHandle,
      action: 'comment:add',
      targetKind: resourceKind,
      targetTitle: resourceTitle,
      detail: anchorLabel.trim() ? `${anchorLabel.trim()}: ${trimmed.slice(0, 64)}` : trimmed.slice(0, 80),
    });
    setBody('');
    setAnchorLabel('');
    await loadComments();
    onNotify('Comment added.', 'ok');
  };

  const handleToggleResolved = async (c: DocCommentRecord) => {
    const next = !c.resolved;
    await db.docComments.update(c.id, { resolved: next });
    await recordActivity({
      actorHandle,
      action: next ? 'comment:resolve' : 'comment:reopen',
      targetKind: resourceKind,
      targetTitle: resourceTitle,
      detail: c.body.slice(0, 72),
    });
    await loadComments();
  };

  const handleDelete = async (c: DocCommentRecord) => {
    await db.docComments.delete(c.id);
    await loadComments();
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-[12px] font-medium" style={{ color: 'var(--text-primary)' }}>
          <MessageSquare className="h-3.5 w-3.5" strokeWidth={1.5} style={{ color: 'var(--accent)' }} />
          Comments ({comments.filter((c) => !c.resolved).length})
        </span>
        <SegmentedControl<'open' | 'resolved' | 'all'>
          ariaLabel="Filter comments"
          value={filter}
          onChange={setFilter}
          options={[
            { value: 'open', label: 'Open' },
            { value: 'resolved', label: 'Resolved' },
            { value: 'all', label: 'All' },
          ]}
        />
      </div>

      {canComment && (
        <form onSubmit={(e) => void handleAddComment(e)} className="space-y-1.5">
          <Input
            value={anchorLabel}
            onChange={(e) => setAnchorLabel(e.target.value)}
            placeholder={resourceKind === 'sheet' ? 'Cell or range (e.g. B4)' : 'Section or quote (optional)'}
            className="h-[28px] text-[11px]"
          />
          <div className="flex items-center gap-1.5">
            <Input
              value={body}
              onChange={(e) => setBody(e.target.value)}
              placeholder="Write a comment or @mention…"
              className="h-[30px] flex-1 text-xs"
            />
            <Button type="submit" variant="primary" size="xs" disabled={!body.trim()}>
              <Send className="h-3 w-3" strokeWidth={1.5} />
              Post
            </Button>
          </div>
        </form>
      )}

      {visibleComments.length === 0 ? (
        <p className="py-2 text-[11px]" style={{ color: 'var(--text-faint)' }}>
          {filter === 'resolved'
            ? 'No resolved comments yet.'
            : 'No open comments. Mention a collaborator or note a cell/section above.'}
        </p>
      ) : (
        <div className="divide-y rounded-[6px] border" style={{ borderColor: 'var(--border-hairline)' }}>
          {visibleComments.map((c) => (
            <div
              key={c.id}
              className="space-y-1.5 px-3 py-2.5 text-xs"
              style={{ borderColor: 'var(--border-hairline)' }}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono-tabular truncate text-[11px] font-medium" style={{ color: 'var(--text-primary)' }}>
                  {c.authorHandle}
                </span>
                <span className="font-mono-tabular shrink-0 text-[10px]" style={{ color: 'var(--text-faint)' }}>
                  {formatRelativeTime(c.createdAt)}
                </span>
              </div>
              {c.anchorLabel && (
                <p className="font-mono-tabular text-[10.5px]" style={{ color: 'var(--accent)' }}>
                  Ref: {c.anchorLabel}
                </p>
              )}
              <p
                className="text-[11.5px] leading-relaxed"
                style={{ color: c.resolved ? 'var(--text-faint)' : 'var(--text-secondary)' }}
              >
                {c.body}
              </p>
              <div className="flex items-center gap-3 pt-0.5 text-[10.5px]">
                <button
                  type="button"
                  onClick={() => void handleToggleResolved(c)}
                  className="inline-flex items-center gap-1 hover:underline"
                  style={{ color: c.resolved ? 'var(--text-muted)' : 'var(--semantic-ok)' }}
                >
                  {c.resolved ? (
                    <>
                      <RotateCcw className="h-3 w-3" strokeWidth={1.5} />
                      Reopen
                    </>
                  ) : (
                    <>
                      <Check className="h-3 w-3" strokeWidth={1.5} />
                      Resolve
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => void handleDelete(c)}
                  className="inline-flex items-center gap-1 hover:underline"
                  style={{ color: 'var(--text-faint)' }}
                >
                  <Trash2 className="h-3 w-3" strokeWidth={1.5} />
                  Delete
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
