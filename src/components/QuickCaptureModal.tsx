import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, FilePlus2, NotebookPen, Trash2, X } from 'lucide-react';
import { Button, IconButton, Keycap, ModalFrame, Shortcut } from './ui/primitives';

const DRAFT_KEY = 'nw-quick-capture-v1';

interface DraftState {
  title: string;
  body: string;
}

function loadDraft(): DraftState {
  try {
    const raw = window.localStorage.getItem(DRAFT_KEY);
    if (!raw) return { title: '', body: '' };
    const parsed = JSON.parse(raw) as Partial<DraftState>;
    return {
      title: typeof parsed.title === 'string' ? parsed.title : '',
      body: typeof parsed.body === 'string' ? parsed.body : '',
    };
  } catch {
    return { title: '', body: '' };
  }
}

function saveDraft(draft: DraftState) {
  try {
    if (!draft.title && !draft.body) {
      window.localStorage.removeItem(DRAFT_KEY);
      return;
    }
    window.localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
  } catch {
    // Ignore storage quota errors
  }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function plainTextToDocHtml(title: string, body: string): string {
  const safeTitle = escapeHtml(title.trim());
  const blocks = body
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      const lines = block.split('\n').map((line) => escapeHtml(line));
      return `<p>${lines.join('<br />')}</p>`;
    });

  const parts: string[] = [];
  if (safeTitle) parts.push(`<h1>${safeTitle}</h1>`);
  if (blocks.length > 0) {
    parts.push(...blocks);
  } else {
    parts.push('<p></p>');
  }
  return parts.join('');
}

interface QuickCaptureModalProps {
  open: boolean;
  onClose: () => void;
  onSaveAsDoc: (title: string, body: string, html: string) => Promise<void>;
  onNotify: (message: string, tone?: 'neutral' | 'ok' | 'warn' | 'err') => void;
}

export const QuickCaptureModal: React.FC<QuickCaptureModalProps> = ({
  open,
  onClose,
  onSaveAsDoc,
  onNotify,
}) => {
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!open) return;
    const draft = loadDraft();
    setTitle(draft.title);
    setBody(draft.body);
    setCopied(false);
    const id = window.setTimeout(() => textareaRef.current?.focus(), 20);
    return () => window.clearTimeout(id);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    saveDraft({ title, body });
  }, [open, title, body]);

  const stats = useMemo(() => {
    const trimmed = body.trim();
    const words = trimmed ? trimmed.split(/\s+/).length : 0;
    return { words, chars: body.length };
  }, [body]);

  const handleSave = async () => {
    if (saving) return;
    const trimmedBody = body.trim();
    const trimmedTitle = title.trim();
    if (!trimmedTitle && !trimmedBody) {
      textareaRef.current?.focus();
      return;
    }
    setSaving(true);
    try {
      const now = new Date();
      const stamp = now.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
      const finalTitle = trimmedTitle || `Quick Note — ${stamp}`;
      const html = plainTextToDocHtml(finalTitle, body);
      await onSaveAsDoc(finalTitle, trimmedBody, html);
      setTitle('');
      setBody('');
      saveDraft({ title: '', body: '' });
      onClose();
    } catch {
      onNotify('Could not save note as document.', 'err');
    } finally {
      setSaving(false);
    }
  };

  const handleCopy = async () => {
    const payload = [title.trim(), body.trim()].filter(Boolean).join('\n\n');
    if (!payload) return;
    try {
      await navigator.clipboard.writeText(payload);
      setCopied(true);
      onNotify('Copied note to clipboard.', 'ok');
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      onNotify('Clipboard access denied.', 'err');
    }
  };

  const handleClear = () => {
    setTitle('');
    setBody('');
    saveDraft({ title: '', body: '' });
    textareaRef.current?.focus();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      void handleSave();
    }
  };

  return (
    <ModalFrame
      open={open}
      onClose={onClose}
      ariaLabel="Quick Capture scratchpad"
      maxWidthClass="max-w-lg"
    >
      <div className="flex flex-col" onKeyDown={handleKeyDown}>
        <div
          className="flex items-center justify-between gap-3 border-b px-4 py-3"
          style={{ borderColor: 'var(--border-hairline)' }}
        >
          <div className="flex items-center gap-2">
            <NotebookPen
              className="h-3.5 w-3.5"
              strokeWidth={1.5}
              style={{ color: 'var(--accent-text)' }}
            />
            <span
              className="text-[12.5px] font-medium tracking-[-0.01em]"
              style={{ color: 'var(--text-primary)' }}
            >
              Quick Capture
            </span>
            <span className="text-[11px]" style={{ color: 'var(--text-faint)' }}>
              Draft saved locally
            </span>
          </div>
          <div className="flex items-center gap-2">
            <Keycap>Esc</Keycap>
            <IconButton size="xs" onClick={onClose} aria-label="Close quick capture">
              <X className="h-3.5 w-3.5" strokeWidth={1.5} />
            </IconButton>
          </div>
        </div>

        <div className="flex flex-col px-4 pt-3 pb-2">
          <input
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Title (optional)"
            className="w-full bg-transparent text-[14px] font-medium tracking-[-0.014em] outline-none placeholder:text-[var(--text-faint)]"
            style={{ color: 'var(--text-primary)' }}
          />
          <textarea
            ref={textareaRef}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            placeholder="Capture a thought, snippet, or meeting note… Use [[Doc Title]] later to link it."
            rows={7}
            className="mt-2.5 w-full resize-none bg-transparent text-[13px] leading-[1.6] outline-none placeholder:text-[var(--text-faint)]"
            style={{ color: 'var(--text-secondary)' }}
          />
        </div>

        <div
          className="flex flex-wrap items-center justify-between gap-2 border-t px-4 py-2.5"
          style={{
            borderColor: 'var(--border-hairline)',
            backgroundColor: 'var(--bg-rail)',
          }}
        >
          <span
            className="font-mono-tabular text-[11px]"
            style={{ color: 'var(--text-faint)' }}
          >
            {stats.words} {stats.words === 1 ? 'word' : 'words'} · {stats.chars} chars
          </span>

          <div className="flex items-center gap-1.5">
            {(title || body) && (
              <Button variant="ghost" size="xs" onClick={handleClear} title="Clear scratchpad">
                <Trash2 className="h-3 w-3" strokeWidth={1.5} />
                Clear
              </Button>
            )}
            <Button
              variant="secondary"
              size="xs"
              disabled={!title.trim() && !body.trim()}
              onClick={() => void handleCopy()}
            >
              {copied ? (
                <Check className="h-3 w-3" strokeWidth={1.5} style={{ color: 'var(--semantic-ok)' }} />
              ) : (
                <Copy className="h-3 w-3" strokeWidth={1.5} />
              )}
              {copied ? 'Copied' : 'Copy'}
            </Button>
            <Button
              variant="accent"
              size="xs"
              disabled={saving || (!title.trim() && !body.trim())}
              onClick={() => void handleSave()}
            >
              <FilePlus2 className="h-3 w-3" strokeWidth={1.5} />
              {saving ? 'Saving…' : 'Save as Doc'}
              <Shortcut keys={['⌘', '↵']} />
            </Button>
          </div>
        </div>
      </div>
    </ModalFrame>
  );
};
