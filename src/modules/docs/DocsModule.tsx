import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useEditor, EditorContent } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import Collaboration from '@tiptap/extension-collaboration';
import Placeholder from '@tiptap/extension-placeholder';
import TaskList from '@tiptap/extension-task-list';
import TaskItem from '@tiptap/extension-task-item';
import { Table, TableRow, TableHeader, TableCell } from '@tiptap/extension-table';
import { EncryptedPhotoNode } from '../../components/docs/EncryptedPhotoNode';
import { PhotoEmbedPicker } from '../../components/docs/PhotoEmbedPicker';
import { toSafeErrorMessage } from '../../core/safeError';
import {
  AlignCenter,
  ArrowLeft,
  Bold,
  CheckSquare,
  ChevronDown,
  Code,
  Copy,
  Download,
  FilePlus2,
  Files,
  Heading1,
  Heading2,
  Heading3,
  History,
  Italic,
  Image as ImageIcon,
  KeyRound,
  LayoutTemplate,
  Link2,
  List,
  ListOrdered,
  ListTodo,
  ListTree,
  Lock,
  MapPin,
  Minimize,
  Minus,
  Network,
  Pin,
  Printer,
  Quote,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  SquareCode,
  Table2,
  Trash2,
  Unlock,
  Upload,
  UserMinus,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import {
  OWASP_PBKDF2_ITERATIONS,
  decryptDocSnapshot,
  encryptDocSnapshot,
  generateEpochKeyB64,
  randomB64,
  randomId,
} from '../../core/crypto';
import { db, formatBytes, formatRelativeTime } from '../../core/db';
import { filterByVault, getActiveVaultId } from '../../core/vaultScope';
import { safeDbQuery, useMountedRef } from '../../core/safeAsync';
import { DOC_TEMPLATES, type DocTemplate } from '../../core/docTemplates';
import { seedPersistedDocUpdate } from '../../core/dexieYjsPersistence';
import {
  htmlToMarkdown,
  slugifyFilename,
  wrapStandaloneHtml,
} from '../../core/exportHelpers';
import { indexUnlockedDocHtml, removeIndexedDocHtml } from '../../core/fullTextSearch';
import { sanitizeHtml } from '../../core/htmlSanitizer';
import { recordRecentItem } from '../../core/recentItems';
import { downloadTextFile } from '../../core/selfHost';
import { zeroizeBytes } from '../../core/sessionDek';
import { moveDocToTrash, restoreTrashItem } from '../../core/trash';
import type {
  DocRecord,
  DocVersionSnapshot,
  EncryptedDocSnapshot,
  HarnessPrefs,
  VaultRecord,
} from '../../core/types';
import { deriveKeyBytesWithFallback } from '../../core/workerClient';
import {
  acquireDocSession,
  getLiveDocCacheCount,
  type AwarenessPeerState,
  type YjsTrysteroSession,
} from '../../transport/yjsTrysteroProvider';
import {
  clearUnlockedDoc,
  getUnlockedDocHtml,
  lockDocContent,
  unlockDocContent,
} from '../../core/docLock';
import { readEncryptedBlob } from '../../core/opfsStorage';
import { decryptFileOffThread } from '../../core/workerClient';
import { CommentsPanel } from '../../components/CommentsPanel';
import { StatusMark } from '../../components/ui/marks';
import {
  AdaptiveInspector,
  Button,
  EmptyState,
  IconButton,
  Input,
  MetaLine,
  ModalFrame,
  SegmentedControl,
} from '../../components/ui/primitives';
import { recordActivity } from '../../core/activityLog';
import { DocDiffModal } from './DocDiffModal';
import { markdownToHtml } from './docMarkdown';
import { KnowledgeGraphView } from './KnowledgeGraphView';
import { TasksPanel } from './TasksPanel';

function saveDocHtmlIndexEntry(docId: string, html: string | null): void {
  if (html === null) {
    removeIndexedDocHtml(docId);
  } else {
    indexUnlockedDocHtml(docId, html.slice(0, 60_000));
  }
}

interface DocsModuleProps {
  vault: VaultRecord | null;
  prefs: HarnessPrefs;
  initialDocId?: string | null;
  onConsumeInitialDoc?: () => void;
  onUpdatePrefs?: (patch: Partial<HarnessPrefs>) => void;
  onTrashChanged: () => void;
  onBreadcrumbChange: (label: string) => void;
  onNotify: (
    msg: string,
    tone?: 'neutral' | 'ok' | 'warn' | 'err',
    action?: { label: string; onAction: () => void }
  ) => void;
}

interface OutlineHeading {
  level: 1 | 2 | 3;
  text: string;
  pos: number;
}

interface EditorLiveStats {
  words: number;
  chars: number;
  readingMins: number;
  headings: OutlineHeading[];
  wikiLinks: string[];
}

interface SlashCommandItem {
  id: string;
  label: string;
  hint: string;
  keywords: string;
  icon: React.ReactNode;
  run: (chain: any) => void;
}

const SLASH_COMMANDS: SlashCommandItem[] = [
  {
    id: 'h1',
    label: 'Heading 1',
    hint: 'Large section title',
    keywords: 'h1 title heading large',
    icon: <Heading1 className="h-3.5 w-3.5" strokeWidth={1.5} />,
    run: (c) => c.toggleHeading({ level: 1 }).run(),
  },
  {
    id: 'h2',
    label: 'Heading 2',
    hint: 'Medium section heading',
    keywords: 'h2 subtitle heading',
    icon: <Heading2 className="h-3.5 w-3.5" strokeWidth={1.5} />,
    run: (c) => c.toggleHeading({ level: 2 }).run(),
  },
  {
    id: 'h3',
    label: 'Heading 3',
    hint: 'Compact heading',
    keywords: 'h3 heading small',
    icon: <Heading3 className="h-3.5 w-3.5" strokeWidth={1.5} />,
    run: (c) => c.toggleHeading({ level: 3 }).run(),
  },
  {
    id: 'task',
    label: 'Task Checklist',
    hint: 'Interactive checkboxes',
    keywords: 'todo task check checkbox list',
    icon: <CheckSquare className="h-3.5 w-3.5" strokeWidth={1.5} />,
    run: (c) => c.toggleTaskList().run(),
  },
  {
    id: 'bullet',
    label: 'Bullet List',
    hint: 'Simple unordered list',
    keywords: 'ul bullet list dots',
    icon: <List className="h-3.5 w-3.5" strokeWidth={1.5} />,
    run: (c) => c.toggleBulletList().run(),
  },
  {
    id: 'ordered',
    label: 'Numbered List',
    hint: 'Sequential ordered list',
    keywords: 'ol numbered order list',
    icon: <ListOrdered className="h-3.5 w-3.5" strokeWidth={1.5} />,
    run: (c) => c.toggleOrderedList().run(),
  },
  {
    id: 'quote',
    label: 'Blockquote',
    hint: 'Highlight a note or quote',
    keywords: 'quote callout cite',
    icon: <Quote className="h-3.5 w-3.5" strokeWidth={1.5} />,
    run: (c) => c.toggleBlockquote().run(),
  },
  {
    id: 'codeblock',
    label: 'Code Block',
    hint: 'Monospace fenced snippet',
    keywords: 'code pre snippet block',
    icon: <SquareCode className="h-3.5 w-3.5" strokeWidth={1.5} />,
    run: (c) => c.toggleCodeBlock().run(),
  },
  {
    id: 'divider',
    label: 'Divider',
    hint: 'Horizontal hairline rule',
    keywords: 'hr line divider separator rule',
    icon: <Minus className="h-3.5 w-3.5" strokeWidth={1.5} />,
    run: (c) => c.setHorizontalRule().run(),
  },
  {
    id: 'table',
    label: 'Table',
    hint: '3×3 structured grid with header',
    keywords: 'table grid spreadsheet columns rows',
    icon: <Table2 className="h-3.5 w-3.5" strokeWidth={1.5} />,
    run: (c) => c.insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(),
  },
  {
    id: 'callout',
    label: 'Callout',
    hint: 'Highlighted note or warning box',
    keywords: 'callout note info warning tip alert',
    icon: <Quote className="h-3.5 w-3.5" strokeWidth={1.5} />,
    run: (c) => c.toggleBlockquote().insertContent('Note: ').run(),
  },
  {
    id: 'photo',
    label: 'Encrypted Photo',
    hint: 'Embed reference from Photos / Drive',
    keywords: 'photo image picture embed media drive',
    icon: <ImageIcon className="h-3.5 w-3.5" strokeWidth={1.5} />,
    run: () => undefined,
  },
];

interface EditorBridge {
  getHTML: () => string;
  getText: () => string;
  setHTML: (html: string) => void;
  jumpToPos: (pos: number) => void;
}

const CollaboratorEditor: React.FC<{
  session: YjsTrysteroSession;
  docRecord: DocRecord;
  typewriterMode: boolean;
  onToggleTypewriter: () => void;
  initialSeedHtml?: string | null;
  onConsumedSeedHtml?: () => void;
  editorBridgeRef: React.MutableRefObject<EditorBridge | null>;
  onStatsChange: (stats: EditorLiveStats) => void;
  onContentPreview: (text: string) => void;
  onHtmlSnapshot?: (html: string) => void;
  onOpenInsertMedia?: () => void;
  onNotify: (msg: string, tone?: 'neutral' | 'ok' | 'warn' | 'err') => void;
}> = ({
  session,
  docRecord,
  typewriterMode,
  onToggleTypewriter,
  initialSeedHtml,
  onConsumedSeedHtml,
  editorBridgeRef,
  onStatsChange,
  onContentPreview,
  onHtmlSnapshot,
  onOpenInsertMedia,
  onNotify,
}) => {
  const [slashState, setSlashState] = useState<{
    open: boolean;
    query: string;
    from: number;
    to: number;
    top: number;
    left: number;
    index: number;
  }>({ open: false, query: '', from: 0, to: 0, top: 0, left: 0, index: 0 });
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [photoPickerOpen, setPhotoPickerOpen] = useState(false);
  const [stats, setStats] = useState<EditorLiveStats>({
    words: 0,
    chars: 0,
    readingMins: 0,
    headings: [],
    wikiLinks: [],
  });
  const editorContainerRef = useRef<HTMLDivElement>(null);
  const exportMenuRef = useRef<HTMLDivElement>(null);
  const typewriterRef = useRef(typewriterMode);
  typewriterRef.current = typewriterMode;
  const onStatsChangeRef = useRef(onStatsChange);
  onStatsChangeRef.current = onStatsChange;
  const onContentPreviewRef = useRef(onContentPreview);
  onContentPreviewRef.current = onContentPreview;
  const onConsumedSeedHtmlRef = useRef(onConsumedSeedHtml);
  onConsumedSeedHtmlRef.current = onConsumedSeedHtml;

  const extractStats = useCallback((ed: NonNullable<ReturnType<typeof useEditor>>): EditorLiveStats => {
    const rawText = ed.getText();
    const trimmed = rawText.trim();
    const words = trimmed ? trimmed.split(/\s+/).length : 0;
    const chars = rawText.length;
    const readingMins = words === 0 ? 0 : Math.max(1, Math.ceil(words / 220));
    const headings: OutlineHeading[] = [];
    ed.state.doc.descendants((node, pos) => {
      if (node.type.name === 'heading' && node.attrs.level <= 3) {
        const text = node.textContent.trim();
        if (text) {
          headings.push({ level: node.attrs.level as 1 | 2 | 3, text, pos });
        }
      }
    });
    const linkMatches = rawText.match(/\[\[([^\]]+)\]\]/g) ?? [];
    const wikiLinks = Array.from(
      new Set(linkMatches.map((m) => m.slice(2, -2).trim()).filter(Boolean))
    );
    return { words, chars, readingMins, headings, wikiLinks };
  }, []);

  const centerCursorIfTypewriter = useCallback((ed: NonNullable<ReturnType<typeof useEditor>>) => {
    if (!typewriterRef.current || !editorContainerRef.current) return;
    try {
      const container = editorContainerRef.current;
      const coords = ed.view.coordsAtPos(ed.state.selection.from);
      const rect = container.getBoundingClientRect();
      const targetOffset = coords.top - rect.top + container.scrollTop - rect.height * 0.42;
      container.scrollTo({ top: Math.max(0, targetOffset), behavior: 'smooth' });
    } catch {
      // Ignore transient selection coords errors
    }
  }, []);

  const editor = useEditor(
    {
      extensions: [
        StarterKit.configure({
          undoRedo: false, // Collaboration handles CRDT undo/redo
        }),
        TaskList,
        TaskItem.configure({
          nested: true,
        }),
        Table.configure({ resizable: false }),
        TableRow,
        TableHeader,
        TableCell,
        EncryptedPhotoNode,
        Collaboration.configure({
          document: session.doc,
          field: 'default',
        }),
        Placeholder.configure({
          placeholder:
            'Start writing, or type / for headings, checklists, tables, callouts, and dividers…',
        }),
      ],
      onUpdate: ({ editor: ed }) => {
        const plain = ed.getText().trim().slice(0, 140);
        onContentPreviewRef.current(plain);
        if (!docRecord.lockMeta && onHtmlSnapshot) {
          onHtmlSnapshot(ed.getHTML());
        }
        const nextStats = extractStats(ed);
        setStats(nextStats);
        onStatsChangeRef.current(nextStats);
        centerCursorIfTypewriter(ed);

        const { from } = ed.state.selection;
        const textBefore = ed.state.doc.textBetween(
          Math.max(0, from - 32),
          from,
          '\n',
          '\0'
        );
        const match = textBefore.match(/(?:^|\s)\/([a-z0-9]*)$/i);
        if (match && editorContainerRef.current) {
          const query = match[1] ?? '';
          const slashLen = query.length + 1;
          const coords = ed.view.coordsAtPos(from);
          const rect = editorContainerRef.current.getBoundingClientRect();
          const scrollTop = editorContainerRef.current.scrollTop;
          setSlashState((prev) => ({
            open: true,
            query,
            from: from - slashLen,
            to: from,
            top: Math.max(8, coords.bottom - rect.top + scrollTop + 6),
            left: Math.min(
              Math.max(12, coords.left - rect.left),
              Math.max(12, rect.width - 252)
            ),
            index: prev.open && prev.query === query ? prev.index : 0,
          }));
        } else {
          setSlashState((prev) => (prev.open ? { ...prev, open: false } : prev));
        }
      },
      onSelectionUpdate: ({ editor: ed }) => {
        centerCursorIfTypewriter(ed);
      },
      immediatelyRender: true,
    },
    [session.doc, docRecord.id]
  );

  // Sync live stats + imperative bridge for outline jump & version snapshots
  useEffect(() => {
    if (!editor) {
      editorBridgeRef.current = null;
      return;
    }
    const nextStats = extractStats(editor);
    setStats(nextStats);
    onStatsChangeRef.current(nextStats);
    editorBridgeRef.current = {
      getHTML: () => editor.getHTML(),
      getText: () => editor.getText(),
      setHTML: (html: string) => {
        editor.commands.setContent(html);
        const refreshed = extractStats(editor);
        setStats(refreshed);
        onStatsChangeRef.current(refreshed);
        onContentPreviewRef.current(editor.getText().trim().slice(0, 140));
      },
      jumpToPos: (pos: number) => {
        editor.chain().focus().setTextSelection(pos + 1).run();
        if (editorContainerRef.current) {
          try {
            const container = editorContainerRef.current;
            const coords = editor.view.coordsAtPos(pos + 1);
            const rect = container.getBoundingClientRect();
            const target = coords.top - rect.top + container.scrollTop - 64;
            container.scrollTo({ top: Math.max(0, target), behavior: 'smooth' });
          } catch {
            // Safe fallback
          }
        }
      },
    };
    return () => {
      editorBridgeRef.current = null;
    };
  }, [editor, extractStats, editorBridgeRef]);

  // Apply one-shot seed HTML when creating from a starter template or duplicating
  useEffect(() => {
    if (!editor || !initialSeedHtml) return;
    const timer = window.setTimeout(() => {
      editor.commands.setContent(initialSeedHtml);
      const refreshed = extractStats(editor);
      setStats(refreshed);
      onStatsChangeRef.current(refreshed);
      onContentPreviewRef.current(editor.getText().trim().slice(0, 140));
      onConsumedSeedHtmlRef.current?.();
    }, 30);
    return () => window.clearTimeout(timer);
  }, [editor, initialSeedHtml, extractStats]);

  useEffect(() => {
    if (!exportMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (exportMenuRef.current && !exportMenuRef.current.contains(e.target as Node)) {
        setExportMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [exportMenuOpen]);

  const filteredSlash = useMemo(() => {
    const q = slashState.query.trim().toLowerCase();
    if (!q) return SLASH_COMMANDS;
    return SLASH_COMMANDS.filter(
      (cmd) =>
        cmd.label.toLowerCase().includes(q) ||
        cmd.keywords.includes(q)
    );
  }, [slashState.query]);

  const applySlashCommand = useCallback(
    (item?: SlashCommandItem) => {
      if (!editor || !item) return;
      if (item.id === 'photo') {
        editor.chain().focus().deleteRange({ from: slashState.from, to: slashState.to }).run();
        setSlashState((prev) => ({ ...prev, open: false, query: '', index: 0 }));
        setPhotoPickerOpen(true);
        return;
      }
      const chain = editor
        .chain()
        .focus()
        .deleteRange({ from: slashState.from, to: slashState.to });
      item.run(chain);
      setSlashState((prev) => ({ ...prev, open: false, query: '', index: 0 }));
    },
    [editor, slashState.from, slashState.to]
  );

  if (!editor) {
    return (
      <div className="p-8 text-xs" style={{ color: 'var(--text-muted)' }}>
        Loading CRDT document…
      </div>
    );
  }

  const toolbarBtn = (
    active: boolean,
    label: string,
    onClick: () => void,
    icon: React.ReactNode
  ) => (
    <IconButton
      size="xs"
      active={active}
      onClick={onClick}
      title={label}
      aria-label={label}
      style={active ? { color: 'var(--accent)', backgroundColor: 'var(--bg-active)' } : undefined}
    >
      {icon}
    </IconButton>
  );

  const slug = slugifyFilename(docRecord.title);

  return (
    <div className="flex h-full flex-col">
      <div
        className="nw-scroll-x flex flex-nowrap items-center gap-0.5 border-b px-3 py-1.5 sm:flex-wrap sm:px-5"
        style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)' }}
      >
        {toolbarBtn(editor.isActive('bold'), 'Bold', () => editor.chain().focus().toggleBold().run(), <Bold className="h-3.5 w-3.5" strokeWidth={1.5} />)}
        {toolbarBtn(editor.isActive('italic'), 'Italic', () => editor.chain().focus().toggleItalic().run(), <Italic className="h-3.5 w-3.5" strokeWidth={1.5} />)}
        {toolbarBtn(editor.isActive('code'), 'Inline code', () => editor.chain().focus().toggleCode().run(), <Code className="h-3.5 w-3.5" strokeWidth={1.5} />)}
        <span className="mx-1.5 h-3.5 w-px" style={{ backgroundColor: 'var(--border-hairline)' }} />
        {toolbarBtn(editor.isActive('heading', { level: 1 }), 'Heading 1', () => editor.chain().focus().toggleHeading({ level: 1 }).run(), <Heading1 className="h-3.5 w-3.5" strokeWidth={1.5} />)}
        {toolbarBtn(editor.isActive('heading', { level: 2 }), 'Heading 2', () => editor.chain().focus().toggleHeading({ level: 2 }).run(), <Heading2 className="h-3.5 w-3.5" strokeWidth={1.5} />)}
        <span className="mx-1.5 h-3.5 w-px" style={{ backgroundColor: 'var(--border-hairline)' }} />
        {toolbarBtn(editor.isActive('bulletList'), 'Bullet list', () => editor.chain().focus().toggleBulletList().run(), <List className="h-3.5 w-3.5" strokeWidth={1.5} />)}
        {toolbarBtn(editor.isActive('orderedList'), 'Numbered list', () => editor.chain().focus().toggleOrderedList().run(), <ListOrdered className="h-3.5 w-3.5" strokeWidth={1.5} />)}
        {toolbarBtn(editor.isActive('taskList'), 'Task checklist', () => editor.chain().focus().toggleTaskList().run(), <CheckSquare className="h-3.5 w-3.5" strokeWidth={1.5} />)}
        {toolbarBtn(editor.isActive('blockquote'), 'Quote / Callout', () => editor.chain().focus().toggleBlockquote().run(), <Quote className="h-3.5 w-3.5" strokeWidth={1.5} />)}
        {toolbarBtn(editor.isActive('codeBlock'), 'Code block', () => editor.chain().focus().toggleCodeBlock().run(), <SquareCode className="h-3.5 w-3.5" strokeWidth={1.5} />)}
        {toolbarBtn(
          editor.isActive('table'),
          'Insert 3×3 table',
          () => editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(),
          <Table2 className="h-3.5 w-3.5" strokeWidth={1.5} />
        )}
        {onOpenInsertMedia &&
          toolbarBtn(
            false,
            'Insert media or GPS snapshot',
            onOpenInsertMedia,
            <ImageIcon className="h-3.5 w-3.5" strokeWidth={1.5} />
          )}

        <span className="ml-auto hidden pr-1 font-mono-tabular text-[10.5px] sm:inline" style={{ color: 'var(--text-faint)' }}>
          {stats.words} words{stats.readingMins > 0 ? ` · ${stats.readingMins}m read` : ''}
        </span>
        {toolbarBtn(
          typewriterMode,
          typewriterMode ? 'Exit focus typewriter mode' : 'Focus typewriter mode',
          onToggleTypewriter,
          <AlignCenter className="h-3.5 w-3.5" strokeWidth={1.5} />
        )}

        <div ref={exportMenuRef} className="relative">
          <Button
            variant="ghost"
            size="xs"
            onClick={() => setExportMenuOpen((v) => !v)}
          >
            <Download className="h-3 w-3" strokeWidth={1.5} />
            Export
            <ChevronDown className="h-3 w-3 opacity-60" strokeWidth={1.5} />
          </Button>
          {exportMenuOpen && (
            <div className="nw-float nw-animate-float absolute right-0 top-full z-30 mt-1.5 w-48 p-1">
              <button
                type="button"
                onClick={() => {
                  const md = `# ${docRecord.title || 'Untitled Document'}\n\n${htmlToMarkdown(editor.getHTML())}`;
                  downloadTextFile(`${slug}.md`, md, 'text/markdown');
                  setExportMenuOpen(false);
                  onNotify(`Exported ${slug}.md`, 'ok');
                }}
                className="flex w-full items-center justify-between rounded-[4px] px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-[var(--bg-hover)]"
                style={{ color: 'var(--text-primary)' }}
              >
                <span>Markdown</span>
                <span className="font-mono-tabular text-[10.5px]" style={{ color: 'var(--text-faint)' }}>
                  .md
                </span>
              </button>
              <button
                type="button"
                onClick={() => {
                  const docHtml = wrapStandaloneHtml(docRecord.title, editor.getHTML());
                  downloadTextFile(`${slug}.html`, docHtml, 'text/html');
                  setExportMenuOpen(false);
                  onNotify(`Exported ${slug}.html`, 'ok');
                }}
                className="flex w-full items-center justify-between rounded-[4px] px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-[var(--bg-hover)]"
                style={{ color: 'var(--text-primary)' }}
              >
                <span>Standalone HTML</span>
                <span className="font-mono-tabular text-[10.5px]" style={{ color: 'var(--text-faint)' }}>
                  .html
                </span>
              </button>
              <button
                type="button"
                onClick={() => {
                  downloadTextFile(`${slug}.txt`, editor.getText(), 'text/plain');
                  setExportMenuOpen(false);
                  onNotify(`Exported ${slug}.txt`, 'ok');
                }}
                className="flex w-full items-center justify-between rounded-[4px] px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-[var(--bg-hover)]"
                style={{ color: 'var(--text-primary)' }}
              >
                <span>Plain text</span>
                <span className="font-mono-tabular text-[10.5px]" style={{ color: 'var(--text-faint)' }}>
                  .txt
                </span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setExportMenuOpen(false);
                  window.setTimeout(() => window.print(), 80);
                }}
                className="flex w-full items-center justify-between rounded-[4px] px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-[var(--bg-hover)]"
                style={{ color: 'var(--text-primary)' }}
              >
                <span className="inline-flex items-center gap-1.5">
                  <Printer className="h-3 w-3 opacity-70" strokeWidth={1.5} />
                  Print / Save PDF
                </span>
                <span className="font-mono-tabular text-[10.5px]" style={{ color: 'var(--text-faint)' }}>
                  PDF
                </span>
              </button>
            </div>
          )}
        </div>
      </div>

      <div
        ref={editorContainerRef}
        className="nw-editor relative flex-1 overflow-y-auto px-4 py-5 sm:px-14 sm:py-10"
        onKeyDownCapture={(e) => {
          if (!slashState.open) return;
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            e.stopPropagation();
            setSlashState((prev) => ({
              ...prev,
              index: Math.min(prev.index + 1, Math.max(0, filteredSlash.length - 1)),
            }));
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            e.stopPropagation();
            setSlashState((prev) => ({
              ...prev,
              index: Math.max(prev.index - 1, 0),
            }));
          } else if (e.key === 'Enter') {
            if (filteredSlash.length > 0) {
              e.preventDefault();
              e.stopPropagation();
              applySlashCommand(filteredSlash[slashState.index]);
            }
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            setSlashState((prev) => ({ ...prev, open: false }));
          }
        }}
      >
        <div className={`mx-auto max-w-[65ch] ${typewriterMode ? 'py-[30vh]' : ''}`}>
          <EditorContent editor={editor} />
        </div>

        {/* Slash Command Menu */}
        {slashState.open && (
          <div
            className="nw-float nw-animate-float absolute z-30 w-[236px] max-w-[calc(100%-16px)] p-1"
            style={{
              top: slashState.top,
              left: Math.max(
                8,
                Math.min(slashState.left, (editorContainerRef.current?.clientWidth ?? 320) - 244)
              ),
            }}
          >
            <p className="px-2 pb-1 pt-1 text-[10.5px] font-medium" style={{ color: 'var(--text-faint)' }}>
              Insert block
            </p>
            {filteredSlash.length === 0 ? (
              <p className="px-2 py-3 text-center text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                No matching block
              </p>
            ) : (
              filteredSlash.map((cmd, idx) => {
                const active = idx === slashState.index;
                return (
                  <button
                    key={cmd.id}
                    type="button"
                    onMouseEnter={() => setSlashState((prev) => ({ ...prev, index: idx }))}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      applySlashCommand(cmd);
                    }}
                    className="flex w-full items-center gap-2.5 rounded-[5px] px-2 py-1.5 text-left transition-colors"
                    style={{
                      backgroundColor: active ? 'var(--bg-active)' : 'transparent',
                      color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                    }}
                  >
                    <span
                      className="shrink-0"
                      style={{ color: active ? 'var(--accent)' : 'var(--text-muted)' }}
                    >
                      {cmd.icon}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[12px] font-medium">{cmd.label}</span>
                      <span className="block truncate text-[10.5px]" style={{ color: 'var(--text-faint)' }}>
                        {cmd.hint}
                      </span>
                    </span>
                  </button>
                );
              })
            )}
          </div>
        )}
      </div>
      <PhotoEmbedPicker
        open={photoPickerOpen}
        onClose={() => setPhotoPickerOpen(false)}
        onSelect={(node) => {
          editor
            .chain()
            .focus()
            .insertContent({
              type: 'encryptedPhoto',
              attrs: { driveNodeId: node.id, caption: node.name },
            })
            .run();
        }}
      />
    </div>
  );
};

export const DocsModule: React.FC<DocsModuleProps> = ({
  vault,
  prefs,
  initialDocId,
  onConsumeInitialDoc,
  onUpdatePrefs,
  onTrashChanged,
  onBreadcrumbChange,
  onNotify,
}) => {
  const [docs, setDocs] = useState<DocRecord[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [mobileShowList, setMobileShowList] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth < 768 : false
  );
  const [search, setSearch] = useState('');
  const [listWidth, setListWidth] = useState(prefs.listPaneWidth || 280);
  const [session, setSession] = useState<YjsTrysteroSession | null>(null);
  const [localSynced, setLocalSynced] = useState(false);
  const [livePeers, setLivePeers] = useState<AwarenessPeerState[]>([]);
  const [peerCount, setPeerCount] = useState(0);
  const [joinRoomCode, setJoinRoomCode] = useState('');
  const [newCollabHandle, setNewCollabHandle] = useState('');
  const [newCollabRole, setNewCollabRole] = useState<'editor' | 'commenter' | 'viewer'>('editor');
  const [compacting, setCompacting] = useState(false);
  const [editorStats, setEditorStats] = useState<EditorLiveStats>({
    words: 0,
    chars: 0,
    readingMins: 0,
    headings: [],
    wikiLinks: [],
  });
  const [pendingSeedMap, setPendingSeedMap] = useState<Record<string, string>>({});
  const [snapshotLabel, setSnapshotLabel] = useState('');
  const [showTemplatesModal, setShowTemplatesModal] = useState(false);

  const editorBridgeRef = useRef<EditorBridge | null>(null);

  // Encrypted .nwdoc.json & Markdown import modal state
  const [showExportModal, setShowExportModal] = useState(false);
  const [exportPassphrase, setExportPassphrase] = useState('');
  const [exportBusy, setExportBusy] = useState(false);
  const [showImportModal, setShowImportModal] = useState(false);
  const [importKind, setImportKind] = useState<'encrypted' | 'markdown'>('markdown');
  const [importPassphrase, setImportPassphrase] = useState('');
  const [importFile, setImportFile] = useState<File | null>(null);
  const [importBusy, setImportBusy] = useState(false);
  const [showDiffModal, setShowDiffModal] = useState(false);

  // Docs view mode, cached HTML index, per-doc lock & media insert modals
  const [viewMode, setViewMode] = useState<'editor' | 'tasks' | 'graph'>('editor');
  const [docHtmlMap, setDocHtmlMap] = useState<Record<string, string>>({});
  const [unlockedVersion, setUnlockedVersion] = useState(0);
  const [showLockModal, setShowLockModal] = useState(false);
  const [lockPassphrase, setLockPassphrase] = useState('');
  const [unlockPassphrase, setUnlockPassphrase] = useState('');
  const [lockBusy, setLockBusy] = useState(false);
  const [showInsertMediaModal, setShowInsertMediaModal] = useState(false);
  const [mediaDriveFiles, setMediaDriveFiles] = useState<
    { id: string; name: string; mimeType: string; ivB64?: string; fileKeyB64?: string; storageBackend?: 'opfs' | 'idb' }[]
  >([]);

  const mountedRef = useMountedRef();
  const loadDocs = useCallback(async () => {
    const raw = await safeDbQuery(
      () => db.docs.orderBy('updatedAt').reverse().toArray(),
      [],
      'docs.load'
    );
    const all = filterByVault(raw);
    if (!mountedRef.current) return;
    all.sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return b.updatedAt - a.updatedAt;
    });
    setDocs(all);
    if (!selectedId && all.length > 0 && !initialDocId) {
      setSelectedId(all[0].id);
    }
  }, [selectedId, initialDocId, mountedRef]);

  useEffect(() => {
    void loadDocs();
  }, [loadDocs]);

  useEffect(() => {
    if (!initialDocId) return;
    const seedKey = `nw-doc-seed-${initialDocId}`;
    const queuedHtml = window.sessionStorage.getItem(seedKey);
    if (queuedHtml) {
      window.sessionStorage.removeItem(seedKey);
      setPendingSeedMap((prev) => ({ ...prev, [initialDocId]: queuedHtml }));
    }
    setSelectedId(initialDocId);
    setMobileShowList(false);
    void loadDocs();
    onConsumeInitialDoc?.();
  }, [initialDocId, loadDocs, onConsumeInitialDoc]);

  const activeDoc = useMemo(
    () => docs.find((d) => d.id === selectedId) ?? null,
    [docs, selectedId]
  );

  useEffect(() => {
    onBreadcrumbChange(activeDoc?.title ?? 'Documents');
    if (activeDoc) {
      recordRecentItem({
        id: activeDoc.id,
        kind: 'doc',
        module: 'docs',
        label: activeDoc.title || 'Untitled Document',
        subtitle: activeDoc.pinned ? 'Pinned' : undefined,
      });
    }
  }, [activeDoc?.id, activeDoc?.title, activeDoc?.pinned, onBreadcrumbChange]);

  // Bind LRU-managed Yjs + Trystero session for active document
  useEffect(() => {
    if (!activeDoc) {
      setSession(null);
      return;
    }

    const handle = vault?.handle ?? 'Guest (Local)';
    const s = acquireDocSession(
      activeDoc.id,
      activeDoc.roomId,
      {
        strategy: prefs.relayStrategy,
        customRelays: prefs.customRelays,
        turnUrls: prefs.turnUrls,
      },
      { handle, color: '#6E77E5' }
    );
    setSession(s);

    const unsubSync = s.onLocalSynced(setLocalSynced);
    const unsubAwr = s.onAwareness(setLivePeers);
    const unsubPeers = s.onPeerCount(setPeerCount);

    return () => {
      unsubSync();
      unsubAwr();
      unsubPeers();
    };
  }, [activeDoc?.id, activeDoc?.roomId, vault?.handle, prefs.relayStrategy, prefs.customRelays, prefs.turnUrls]);

  const filteredDocs = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return docs;
    return docs.filter(
      (d) =>
        d.title.toLowerCase().includes(q) ||
        d.previewText.toLowerCase().includes(q) ||
        d.roomId.toLowerCase().includes(q)
    );
  }, [docs, search]);

  const backlinks = useMemo(() => {
    if (!activeDoc || !activeDoc.title.trim()) return [];
    const target = `[[${activeDoc.title.trim().toLowerCase()}]]`;
    return docs.filter((d) => {
      if (d.id === activeDoc.id) return false;
      if (d.previewText.toLowerCase().includes(target)) return true;
      return Boolean(
        d.snapshots?.some((s) => s.html.toLowerCase().includes(target))
      );
    });
  }, [docs, activeDoc]);

  // Keyboard J/K navigation across filtered doc list
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target;
      if (
        t instanceof HTMLElement &&
        (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)
      ) {
        return;
      }
      if (filteredDocs.length === 0) return;
      const k = e.key.toLowerCase();
      if (k !== 'j' && k !== 'k') return;
      e.preventDefault();
      const idx = filteredDocs.findIndex((d) => d.id === selectedId);
      const nextIdx =
        k === 'j'
          ? Math.min(idx < 0 ? 0 : idx + 1, filteredDocs.length - 1)
          : Math.max(idx <= 0 ? 0 : idx - 1, 0);
      setSelectedId(filteredDocs[nextIdx].id);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [filteredDocs, selectedId]);

  const handleTogglePin = async (doc: DocRecord) => {
    const nextPinned = !doc.pinned;
    await db.docs.update(doc.id, { pinned: nextPinned });
    await loadDocs();
    onNotify(nextPinned ? `Pinned "${doc.title}".` : `Unpinned "${doc.title}".`, 'neutral');
  };

  const handleCreateDoc = async (template?: DocTemplate, customTitle?: string) => {
    const now = Date.now();
    const id = `doc-${randomId(6)}`;
    const newDoc: DocRecord = {
      id,
      title: customTitle ?? template?.defaultTitle ?? 'Untitled Document',
      roomId: `nw-doc-${randomId(8)}`,
      epoch: 1,
      epochKeyB64: generateEpochKeyB64(),
      collaborators: [
        {
          handle: vault?.handle ?? 'Local Workspace',
          fingerprint: vault?.fingerprint ?? 'LOCAL DRAFT',
          role: 'owner',
          addedAt: now,
        },
      ],
      createdAt: now,
      updatedAt: now,
      rawBytesEstimate: 64,
      compactedBytesEstimate: 64,
      updateCountSinceCompact: 0,
      previewText: template?.previewText ?? 'Empty collaborative document',
      vaultId: getActiveVaultId(),
    };
    await db.docs.put(newDoc);
    if (template && template.html !== '<p></p>') {
      setPendingSeedMap((prev) => ({ ...prev, [id]: template.html }));
    }
    setShowTemplatesModal(false);
    setSelectedId(id);
    setMobileShowList(false);
    await loadDocs();
    onNotify(
      template ? `Created from "${template.name}" template.` : 'Created local-first collaborative document.',
      'ok'
    );
  };

  const handleDuplicateDoc = async (doc: DocRecord) => {
    const now = Date.now();
    const id = `doc-${randomId(6)}`;
    const liveHtml = doc.id === activeDoc?.id ? editorBridgeRef.current?.getHTML() : undefined;
    const copy: DocRecord = {
      ...doc,
      id,
      title: `${doc.title || 'Untitled'} (Copy)`,
      roomId: `nw-doc-${randomId(8)}`,
      epoch: 1,
      epochKeyB64: generateEpochKeyB64(),
      createdAt: now,
      updatedAt: now,
      pinned: false,
      snapshots: undefined,
      vaultId: getActiveVaultId(),
    };
    await db.docs.put(copy);
    if (liveHtml) {
      setPendingSeedMap((prev) => ({ ...prev, [id]: liveHtml }));
    }
    setSelectedId(id);
    setMobileShowList(false);
    await loadDocs();
    onNotify(`Duplicated "${doc.title}".`, 'ok');
  };

  const handleSaveSnapshot = async () => {
    if (!activeDoc || !editorBridgeRef.current) return;
    const html = editorBridgeRef.current.getHTML();
    const text = editorBridgeRef.current.getText().trim();
    const words = text ? text.split(/\s+/).length : 0;
    const snap: DocVersionSnapshot = {
      id: `snap-${randomId(5)}`,
      label: snapshotLabel.trim() || `Snapshot ${(activeDoc.snapshots?.length ?? 0) + 1}`,
      createdAt: Date.now(),
      html,
      previewText: text.slice(0, 120) || 'Empty snapshot',
      wordCount: words,
    };
    const nextSnapshots = [snap, ...(activeDoc.snapshots ?? [])].slice(0, 12);
    await db.docs.update(activeDoc.id, { snapshots: nextSnapshots });
    setSnapshotLabel('');
    await loadDocs();
    onNotify(`Saved snapshot "${snap.label}".`, 'ok');
  };

  const handleRestoreSnapshot = async (snap: DocVersionSnapshot) => {
    if (!activeDoc || !editorBridgeRef.current) return;
    editorBridgeRef.current.setHTML(snap.html);
    await db.docs.update(activeDoc.id, {
      previewText: snap.previewText,
      updatedAt: Date.now(),
    });
    await loadDocs();
    onNotify(`Restored snapshot "${snap.label}".`, 'ok');
  };

  const handleDeleteSnapshot = async (snapId: string) => {
    if (!activeDoc) return;
    const next = (activeDoc.snapshots ?? []).filter((s) => s.id !== snapId);
    await db.docs.update(activeDoc.id, { snapshots: next });
    await loadDocs();
  };

  const handleOpenWikiLink = async (title: string) => {
    const existing = docs.find((d) => d.title.trim().toLowerCase() === title.trim().toLowerCase());
    if (existing) {
      setSelectedId(existing.id);
      setMobileShowList(false);
      return;
    }
    await handleCreateDoc(undefined, title.trim());
  };

  const handleJoinRoom = async () => {
    const code = joinRoomCode.trim();
    if (!code) return;
    const existing = docs.find((d) => d.roomId === code);
    if (existing) {
      setSelectedId(existing.id);
      setJoinRoomCode('');
      return;
    }
    const now = Date.now();
    const id = `doc-${randomId(6)}`;
    const joined: DocRecord = {
      id,
      title: `Shared Doc (${code.slice(-6)})`,
      roomId: code,
      epoch: 1,
      epochKeyB64: generateEpochKeyB64(),
      collaborators: [
        {
          handle: vault?.handle ?? 'Local Workspace',
          fingerprint: vault?.fingerprint ?? 'LOCAL',
          role: 'editor',
          addedAt: now,
        },
      ],
      createdAt: now,
      updatedAt: now,
      rawBytesEstimate: 64,
      compactedBytesEstimate: 64,
      updateCountSinceCompact: 0,
      previewText: `Connected to room ${code}`,
      vaultId: getActiveVaultId(),
    };
    await db.docs.put(joined);
    setJoinRoomCode('');
    setSelectedId(id);
    await loadDocs();
    onNotify(`Joined collaborative room ${code}.`, 'ok');
  };

  const handleTitleChange = async (title: string) => {
    if (!activeDoc) return;
    const updatedAt = Date.now();
    setDocs((prev) =>
      prev.map((d) => (d.id === activeDoc.id ? { ...d, title, updatedAt } : d))
    );
    await db.docs.update(activeDoc.id, { title, updatedAt });
  };

  const handlePreviewUpdate = useCallback(
    async (text: string) => {
      if (!activeDoc || !session) return;
      const now = Date.now();
      const rawBytes = Math.max(session.estimateBytes(), activeDoc.compactedBytesEstimate + session.updateCount * 42);
      await db.docs.update(activeDoc.id, {
        previewText: text || 'Empty collaborative document',
        updatedAt: now,
        rawBytesEstimate: rawBytes,
        updateCountSinceCompact: session.updateCount,
      });
    },
    [activeDoc, session]
  );

  const handleCompactDoc = async () => {
    if (!activeDoc || !session) return;
    setCompacting(true);
    try {
      const { beforeBytes, afterBytes } = await session.compactSnapshot();
      const now = Date.now();
      await db.docs.update(activeDoc.id, {
        lastCompactedAt: now,
        rawBytesEstimate: afterBytes,
        compactedBytesEstimate: afterBytes,
        updateCountSinceCompact: 0,
      });
      await loadDocs();
      const saved = Math.max(0, beforeBytes - afterBytes);
      onNotify(
        `Snapshot compacted: ${formatBytes(afterBytes)} (${saved > 0 ? `saved ${formatBytes(saved)}` : 'already minimal'}).`,
        'ok'
      );
    } finally {
      setCompacting(false);
    }
  };

  const handleAddCollaborator = async () => {
    if (!activeDoc || !newCollabHandle.trim()) return;
    const handle = newCollabHandle.trim().startsWith('@')
      ? newCollabHandle.trim()
      : `@${newCollabHandle.trim()}`;
    if (activeDoc.collaborators.some((c) => c.handle === handle)) {
      setNewCollabHandle('');
      return;
    }
    const next = [
      ...activeDoc.collaborators,
      {
        handle,
        fingerprint: 'PENDING VERIFY',
        role: newCollabRole,
        addedAt: Date.now(),
      },
    ];
    await db.docs.update(activeDoc.id, { collaborators: next, updatedAt: Date.now() });
    await recordActivity({
      actorHandle: vault?.handle,
      action: 'doc:acl_add',
      targetKind: 'doc',
      targetTitle: activeDoc.title,
      detail: `${handle} (${newCollabRole})`,
    });
    setNewCollabHandle('');
    await loadDocs();
    onNotify(`Added ${handle} (${newCollabRole}). Share the room code to collaborate live.`, 'ok');
  };

  const handleChangeCollaboratorRole = async (
    collabHandle: string,
    role: 'editor' | 'commenter' | 'viewer'
  ) => {
    if (!activeDoc) return;
    const next = activeDoc.collaborators.map((c) =>
      c.handle === collabHandle && c.role !== 'owner' ? { ...c, role } : c
    );
    await db.docs.update(activeDoc.id, { collaborators: next, updatedAt: Date.now() });
    await recordActivity({
      actorHandle: vault?.handle,
      action: 'doc:acl_role',
      targetKind: 'doc',
      targetTitle: activeDoc.title,
      detail: `${collabHandle} -> ${role}`,
    });
    await loadDocs();
  };

  /** Removes collaborator AND rotates the document's symmetric epoch key. */
  const handleRemoveAndRekey = async (handleToRemove: string) => {
    if (!activeDoc) return;
    const remaining = activeDoc.collaborators.filter((c) => c.handle !== handleToRemove);
    const nextEpoch = activeDoc.epoch + 1;
    const nextKey = generateEpochKeyB64();
    await db.docs.update(activeDoc.id, {
      collaborators: remaining,
      epoch: nextEpoch,
      epochKeyB64: nextKey,
      updatedAt: Date.now(),
    });
    await recordActivity({
      actorHandle: vault?.handle,
      action: 'doc:rekey',
      targetKind: 'doc',
      targetTitle: activeDoc.title,
      detail: `Removed ${handleToRemove} · rotated to Epoch ${nextEpoch}`,
    });
    await loadDocs();
    onNotify(`Removed ${handleToRemove} and rotated doc key to Epoch ${nextEpoch}.`, 'ok');
  };

  const handleDeleteDoc = async (id: string) => {
    const target = docs.find((d) => d.id === id);
    if (!target) return;
    const entry = await moveDocToTrash(target);
    if (selectedId === id) {
      setSelectedId(null);
    }
    await loadDocs();
    onTrashChanged();
    onNotify(`Moved "${target.title}" to Trash (30 days).`, 'neutral', {
      label: 'Undo',
      onAction: () => {
        void restoreTrashItem(entry).then(async () => {
          await loadDocs();
          onTrashChanged();
          setSelectedId(target.id);
        });
      },
    });
  };

  const handleExportEncryptedDoc = async () => {
    if (!activeDoc || !session) return;
    if (exportPassphrase.length < 6) {
      onNotify('Use a passphrase with at least 6 characters.', 'warn');
      return;
    }
    setExportBusy(true);
    try {
      const saltB64 = randomB64(16);
      const keyRes = await deriveKeyBytesWithFallback(
        exportPassphrase,
        saltB64,
        'argon2id',
        OWASP_PBKDF2_ITERATIONS
      );
      let snapshot: EncryptedDocSnapshot;
      try {
        snapshot = await encryptDocSnapshot({
          title: activeDoc.title,
          roomId: activeDoc.roomId,
          epoch: activeDoc.epoch,
          yjsUpdate: session.exportSnapshotBytes(),
          saltB64,
          keyBytes: keyRes.keyBytes,
          kdfAlgo: keyRes.algo,
        });
      } finally {
        zeroizeBytes(new Uint8Array(keyRes.keyBytes));
      }
      const slug = activeDoc.title.toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'document';
      downloadTextFile(`${slug}.nwdoc.json`, JSON.stringify(snapshot, null, 2), 'application/json');
      setExportPassphrase('');
      setShowExportModal(false);
      onNotify(
        `Exported encrypted .nwdoc.json (${keyRes.algo === 'argon2id' ? 'Argon2id' : 'PBKDF2 600k'}).`,
        'ok'
      );
    } catch {
      onNotify('Failed to export encrypted document.', 'err');
    } finally {
      setExportBusy(false);
    }
  };

  const handleImportEncryptedDoc = async () => {
    if (!importFile) {
      onNotify('Select an encrypted .nwdoc.json file.', 'warn');
      return;
    }
    if (!importPassphrase) {
      onNotify('Enter the document passphrase.', 'warn');
      return;
    }
    setImportBusy(true);
    try {
      const raw = await importFile.text();
      const snapshot = JSON.parse(raw) as EncryptedDocSnapshot;
      const keyRes = await deriveKeyBytesWithFallback(
        importPassphrase,
        snapshot.saltB64,
        snapshot.kdfAlgo ?? 'pbkdf2',
        snapshot.iterations || OWASP_PBKDF2_ITERATIONS
      );
      let yjsUpdate: Uint8Array;
      try {
        yjsUpdate = await decryptDocSnapshot(snapshot, keyRes.keyBytes);
      } finally {
        zeroizeBytes(new Uint8Array(keyRes.keyBytes));
      }
      const now = Date.now();
      const id = `doc-${randomId(6)}`;
      const importedDoc: DocRecord = {
        id,
        title: snapshot.title || 'Imported Encrypted Doc',
        roomId: `nw-doc-${randomId(8)}`,
        epoch: snapshot.epoch || 1,
        epochKeyB64: generateEpochKeyB64(),
        collaborators: [
          {
            handle: vault?.handle ?? 'Local Workspace',
            fingerprint: vault?.fingerprint ?? 'LOCAL',
            role: 'owner',
            addedAt: now,
          },
        ],
        createdAt: now,
        updatedAt: now,
        rawBytesEstimate: yjsUpdate.byteLength,
        compactedBytesEstimate: yjsUpdate.byteLength,
        updateCountSinceCompact: 0,
        previewText: 'Imported from encrypted .nwdoc.json snapshot',
        vaultId: getActiveVaultId(),
      };
      await seedPersistedDocUpdate(id, yjsUpdate);
      await db.docs.put(importedDoc);
      setImportFile(null);
      setImportPassphrase('');
      setShowImportModal(false);
      setSelectedId(id);
      await loadDocs();
      onNotify(`Imported encrypted doc "${importedDoc.title}".`, 'ok');
    } catch {
      onNotify('Could not decrypt document. Check passphrase and file integrity.', 'err');
    } finally {
      setImportBusy(false);
    }
  };

  const handleImportMarkdownDoc = async () => {
    if (!importFile) {
      onNotify('Select a .md or .txt file to import.', 'warn');
      return;
    }
    setImportBusy(true);
    try {
      const rawText = await importFile.text();
      const lines = rawText.replace(/\r\n/g, '\n').split('\n');
      const firstH1 = lines.find((l) => /^#\s+/.test(l.trim()));
      const baseName = importFile.name.replace(/\.(md|markdown|txt)$/i, '').trim();
      const title = firstH1 ? firstH1.replace(/^#\s+/, '').trim() : baseName || 'Imported Note';
      const safeHtml = sanitizeHtml(markdownToHtml(rawText)) || '<p></p>';
      const now = Date.now();
      const id = `doc-${randomId(6)}`;
      const preview = rawText.replace(/[#>*`_\-\[\]]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180) || title;

      const importedDoc: DocRecord = {
        id,
        vaultId: getActiveVaultId(),
        title,
        roomId: `nw-doc-${randomId(8)}`,
        epoch: 1,
        epochKeyB64: generateEpochKeyB64(),
        collaborators: [
          {
            handle: vault?.handle ?? 'Local Workspace',
            fingerprint: vault?.fingerprint ?? 'LOCAL',
            role: 'owner',
            addedAt: now,
          },
        ],
        createdAt: now,
        updatedAt: now,
        rawBytesEstimate: Math.max(64, safeHtml.length),
        compactedBytesEstimate: Math.max(64, safeHtml.length),
        updateCountSinceCompact: 0,
        previewText: preview,
      };
      await db.docs.put(importedDoc);
      setPendingSeedMap((prev) => ({ ...prev, [id]: safeHtml }));
      setImportFile(null);
      setShowImportModal(false);
      setSelectedId(id);
      setMobileShowList(false);
      await loadDocs();
      onNotify(`Imported "${title}" from Markdown.`, 'ok');
    } catch {
      onNotify('Could not read Markdown file.', 'err');
    } finally {
      setImportBusy(false);
    }
  };

  const startResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const initial = listWidth;
    let latest = initial;
    const onMove = (ev: MouseEvent) => {
      latest = Math.max(240, Math.min(420, initial + ev.clientX - startX));
      setListWidth(latest);
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      onUpdatePrefs?.({ listPaneWidth: latest });
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  return (
    <div className="flex h-full w-full overflow-hidden">
      {/* Document List Pane */}
      <section
        className={`${
          mobileShowList || !activeDoc ? 'nw-mobile-slide-back flex w-full' : 'hidden'
        } h-full shrink-0 flex-col border-r md:flex md:w-[var(--docs-list-w)]`}
        style={{
          ['--docs-list-w' as string]: `${listWidth}px`,
          borderColor: 'var(--border-hairline)',
          backgroundColor: 'var(--bg-rail)',
        }}
      >
        <div
          className="space-y-2 border-b p-3"
          style={{ borderColor: 'var(--border-hairline)' }}
        >
          <div className="flex items-center gap-1.5">
            <div className="relative flex-1">
              <Search
                className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2"
                strokeWidth={1.5}
                style={{ color: 'var(--text-faint)' }}
              />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search docs…"
                className="h-[30px] pl-8 text-xs"
              />
            </div>
            <Button
              variant="primary"
              size="sm"
              onClick={() => {
                void handleCreateDoc();
                setMobileShowList(false);
              }}
              title="New document"
              aria-label="New document"
              className="w-[30px] px-0"
            >
              <FilePlus2 className="h-3.5 w-3.5" strokeWidth={1.5} />
            </Button>
          </div>

          <form
            className="flex items-center gap-1.5"
            onSubmit={(e) => {
              e.preventDefault();
              void handleJoinRoom();
            }}
          >
            <Input
              mono
              value={joinRoomCode}
              onChange={(e) => setJoinRoomCode(e.target.value)}
              placeholder="Join room code…"
              className="h-[28px] flex-1 text-[11px]"
            />
            <Button
              type="submit"
              variant="secondary"
              size="xs"
              className="h-[28px]"
              disabled={!joinRoomCode.trim()}
            >
              Join
            </Button>
          </form>

          <div className="flex items-center gap-1.5">
            <Button
              variant="ghost"
              size="xs"
              fullWidth
              onClick={() => setShowTemplatesModal(true)}
              className="h-[26px] flex-1"
            >
              <LayoutTemplate className="h-3 w-3" strokeWidth={1.5} />
              Templates
            </Button>
            <Button
              variant="ghost"
              size="xs"
              fullWidth
              onClick={() => setShowImportModal(true)}
              className="h-[26px] flex-1"
            >
              <Upload className="h-3 w-3" strokeWidth={1.5} />
              Import
            </Button>
          </div>

          <SegmentedControl
            fullWidth
            ariaLabel="Docs view mode"
            value={viewMode}
            onChange={setViewMode}
            options={[
              { value: 'editor', label: 'Docs' },
              {
                value: 'tasks',
                label: (
                  <span className="inline-flex items-center gap-1">
                    <ListTodo className="h-3 w-3" strokeWidth={1.5} />
                    Tasks
                  </span>
                ),
              },
              {
                value: 'graph',
                label: (
                  <span className="inline-flex items-center gap-1">
                    <Network className="h-3 w-3" strokeWidth={1.5} />
                    Graph
                  </span>
                ),
              },
            ]}
          />
        </div>

        <div className="flex-1 overflow-y-auto p-1.5 space-y-0.5">
          {filteredDocs.map((doc, idx) => {
            const active = doc.id === selectedId;
            const prevPinned = idx > 0 ? Boolean(filteredDocs[idx - 1].pinned) : null;
            const showPinnedHeader = idx === 0 && doc.pinned;
            const showAllHeader = prevPinned === true && !doc.pinned;
            return (
              <React.Fragment key={doc.id}>
                {showPinnedHeader && (
                  <p className="px-2.5 pb-0.5 pt-1 text-[10.5px] font-medium" style={{ color: 'var(--text-faint)' }}>
                    Pinned
                  </p>
                )}
                {showAllHeader && (
                  <p className="px-2.5 pb-0.5 pt-2.5 text-[10.5px] font-medium" style={{ color: 'var(--text-faint)' }}>
                    Documents
                  </p>
                )}
                <div
                  onClick={() => {
                    setSelectedId(doc.id);
                    setMobileShowList(false);
                  }}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      setSelectedId(doc.id);
                      setMobileShowList(false);
                    }
                  }}
                  className="group flex w-full cursor-pointer flex-col justify-center rounded-[6px] px-2.5 py-2 transition-colors"
                  style={{
                    minHeight: 'var(--row-height)',
                    backgroundColor: active ? 'var(--bg-active)' : 'transparent',
                    boxShadow: active ? 'inset 0 1px 0 var(--sheen-top)' : 'none',
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className="flex min-w-0 items-center gap-1.5 truncate text-[12.5px] font-medium"
                      style={{ color: active ? 'var(--text-primary)' : 'var(--text-secondary)' }}
                    >
                      {doc.lockMeta && (
                        <Lock
                          className="h-3 w-3 shrink-0"
                          strokeWidth={1.5}
                          style={{ color: 'var(--semantic-warn)' }}
                        />
                      )}
                      {doc.pinned && (
                        <Pin
                          className="h-3 w-3 shrink-0"
                          strokeWidth={1.5}
                          style={{ color: 'var(--accent)' }}
                        />
                      )}
                      <span className="truncate">{doc.title || 'Untitled'}</span>
                    </span>
                    <span className="flex shrink-0 items-center gap-0.5">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleTogglePin(doc);
                        }}
                        aria-label={doc.pinned ? 'Unpin document' : 'Pin document'}
                        className={`rounded p-0.5 transition-opacity hover:!opacity-100 ${
                          doc.pinned ? 'opacity-70' : 'opacity-0 group-hover:opacity-60'
                        }`}
                        style={{ color: doc.pinned ? 'var(--accent)' : 'var(--text-muted)' }}
                      >
                        <Pin className="h-3 w-3" strokeWidth={1.5} />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleDuplicateDoc(doc);
                        }}
                        title="Duplicate document"
                        aria-label="Duplicate document"
                        className="rounded p-0.5 opacity-0 transition-opacity group-hover:opacity-60 hover:!opacity-100"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        <Files className="h-3 w-3" strokeWidth={1.5} />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleDeleteDoc(doc.id);
                        }}
                        aria-label="Delete document"
                        className="rounded p-0.5 opacity-0 transition-opacity group-hover:opacity-60 hover:!opacity-100"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        <Trash2 className="h-3 w-3" strokeWidth={1.5} />
                      </button>
                    </span>
                  </div>
                  <p className="mt-0.5 flex items-center justify-between gap-2 text-[11px]" style={{ color: 'var(--text-faint)' }}>
                    <span className="truncate">
                      {doc.lockMeta ? 'Passphrase-encrypted content' : doc.previewText}
                    </span>
                    <span className="font-mono-tabular shrink-0 text-[10px]">
                      {formatRelativeTime(doc.updatedAt)}
                    </span>
                  </p>
                </div>
              </React.Fragment>
            );
          })}
        </div>

        <div
          className="border-t px-3 py-2 font-mono-tabular text-[10.5px]"
          style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-faint)' }}
        >
          Cache · {getLiveDocCacheCount()}/5 live docs
        </div>
      </section>

      <div
        onMouseDown={startResize}
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize document list"
        className="hidden w-px shrink-0 cursor-col-resize transition-colors hover:bg-[var(--accent)] md:block"
        style={{ backgroundColor: 'transparent' }}
      />

      {/* Editor / Tasks / Knowledge Graph Canvas */}
      <section
        className={`${
          mobileShowList && activeDoc && viewMode === 'editor' ? 'hidden md:flex' : 'nw-mobile-slide-in flex'
        } min-w-0 flex-1 flex-col`}
        style={{ backgroundColor: 'var(--bg-canvas)' }}
      >
        {viewMode === 'tasks' ? (
          <div className="flex-1 overflow-y-auto">
            <TasksPanel
              docs={docs}
              docHtmlMap={docHtmlMap}
              onOpenDoc={(id) => {
                setSelectedId(id);
                setViewMode('editor');
                setMobileShowList(false);
              }}
              onToggleTask={(docId, indexInDoc, nextChecked) => {
                const html = docHtmlMap[docId];
                if (!html) return;
                const parsed = new DOMParser().parseFromString(html, 'text/html');
                const items = parsed.querySelectorAll('li[data-type="taskItem"]');
                const target = items[indexInDoc];
                if (!target) return;
                target.setAttribute('data-checked', nextChecked ? 'true' : 'false');
                const nextHtml = sanitizeHtml(parsed.body.innerHTML);
                saveDocHtmlIndexEntry(docId, nextHtml);
                setDocHtmlMap((prev) => ({ ...prev, [docId]: nextHtml }));
                if (activeDoc?.id === docId && editorBridgeRef.current) {
                  editorBridgeRef.current.setHTML(nextHtml);
                } else {
                  setPendingSeedMap((prev) => ({ ...prev, [docId]: nextHtml }));
                }
                onNotify(nextChecked ? 'Task completed.' : 'Task reopened.', 'ok');
              }}
            />
          </div>
        ) : viewMode === 'graph' ? (
          <KnowledgeGraphView
            docs={docs}
            docHtmlMap={docHtmlMap}
            onOpenDoc={(id) => {
              setSelectedId(id);
              setViewMode('editor');
              setMobileShowList(false);
            }}
          />
        ) : !activeDoc || !session ? (
          <div className="flex h-full items-center justify-center">
            <EmptyState
              icon={<FilePlus2 className="h-4 w-4" strokeWidth={1.5} />}
              title="Select or create a document"
              description="Documents persist offline as Yjs CRDT deltas and sync directly over WebRTC."
              action={
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <Button variant="primary" onClick={() => void handleCreateDoc()}>
                    <FilePlus2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                    New Collaborative Doc
                  </Button>
                  <Button variant="secondary" onClick={() => setShowTemplatesModal(true)}>
                    <LayoutTemplate className="h-3.5 w-3.5" strokeWidth={1.5} />
                    Templates
                  </Button>
                </div>
              }
            />
          </div>
        ) : activeDoc.lockMeta && !getUnlockedDocHtml(activeDoc.id) && unlockedVersion >= 0 ? (
          <div className="flex h-full flex-col items-center justify-center p-6 text-center">
            <div
              className="w-full max-w-sm rounded-[8px] border p-6"
              style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)' }}
            >
              <Lock className="mx-auto h-5 w-5" strokeWidth={1.5} style={{ color: 'var(--semantic-warn)' }} />
              <h3 className="mt-3 text-[15px] font-semibold">{activeDoc.title || 'Locked Document'}</h3>
              <p className="mt-1 text-xs" style={{ color: 'var(--text-muted)' }}>
                This document is encrypted with a separate passphrase. Enter it to unlock in memory.
              </p>
              <form
                className="mt-4 space-y-2.5"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!activeDoc.lockMeta || lockBusy) return;
                  setLockBusy(true);
                  void unlockDocContent(activeDoc.id, activeDoc.lockMeta, unlockPassphrase)
                    .then((html) => {
                      setPendingSeedMap((prev) => ({ ...prev, [activeDoc.id]: html }));
                      setUnlockPassphrase('');
                      setUnlockedVersion((v) => v + 1);
                      onNotify('Document unlocked in memory.', 'ok');
                    })
                    .catch(() => onNotify('Incorrect document passphrase.', 'err'))
                    .finally(() => setLockBusy(false));
                }}
              >
                <Input
                  type="password"
                  value={unlockPassphrase}
                  onChange={(e) => setUnlockPassphrase(e.target.value)}
                  placeholder="Enter passphrase…"
                  autoFocus
                />
                <Button type="submit" variant="primary" size="sm" fullWidth disabled={lockBusy || !unlockPassphrase}>
                  <Unlock className="h-3.5 w-3.5" strokeWidth={1.5} />
                  {lockBusy ? 'Decrypting…' : 'Unlock Document'}
                </Button>
              </form>
            </div>
          </div>
        ) : (
          <>
            <div
              className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2.5 sm:gap-3 sm:px-6 sm:py-3"
              style={{ borderColor: 'var(--border-hairline)' }}
            >
              <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-2">
                <IconButton
                  size="sm"
                  onClick={() => setMobileShowList(true)}
                  aria-label="Back to document list"
                  className="min-w-[44px] md:hidden"
                >
                  <ArrowLeft className="h-4 w-4" strokeWidth={1.5} />
                </IconButton>
                <input
                  value={activeDoc.title}
                  onChange={(e) => void handleTitleChange(e.target.value)}
                  className="min-w-0 flex-1 bg-transparent text-[16px] font-semibold tracking-[-0.02em] outline-none placeholder:text-[var(--text-faint)] sm:text-[18px]"
                  placeholder="Untitled Document"
                />
              </div>
              <div className="flex items-center gap-2">
                <div className="hidden items-center gap-2 sm:flex">
                  <StatusMark
                    variant={localSynced ? 'verified' : 'syncing'}
                    size={13}
                    title={localSynced ? 'Saved locally in IndexedDB' : 'Syncing local delta log'}
                  />
                  <MetaLine
                    mono
                    items={[
                      localSynced ? 'Saved' : 'Syncing',
                      `${peerCount} peers`,
                      `E${activeDoc.epoch}`,
                    ]}
                  />
                </div>
                <IconButton
                  size="xs"
                  active={Boolean(activeDoc.lockMeta)}
                  onClick={() => {
                    if (activeDoc.lockMeta && getUnlockedDocHtml(activeDoc.id)) {
                      clearUnlockedDoc(activeDoc.id);
                      setUnlockedVersion((v) => v + 1);
                      onNotify('Document re-locked.', 'neutral');
                    } else {
                      setLockPassphrase('');
                      setShowLockModal(true);
                    }
                  }}
                  title={activeDoc.lockMeta ? 'Re-lock document' : 'Lock document with passphrase'}
                  aria-label={activeDoc.lockMeta ? 'Re-lock document' : 'Lock document'}
                  style={activeDoc.lockMeta ? { color: 'var(--semantic-warn)' } : undefined}
                >
                  <Lock className="h-3.5 w-3.5" strokeWidth={1.5} />
                </IconButton>
                <IconButton
                  size="xs"
                  active={Boolean(activeDoc.pinned)}
                  onClick={() => void handleTogglePin(activeDoc)}
                  title={activeDoc.pinned ? 'Unpin document' : 'Pin document'}
                  aria-label={activeDoc.pinned ? 'Unpin document' : 'Pin document'}
                  style={activeDoc.pinned ? { color: 'var(--accent)' } : undefined}
                >
                  <Pin className="h-3.5 w-3.5" strokeWidth={1.5} />
                </IconButton>
                <IconButton
                  size="xs"
                  onClick={() => void handleDuplicateDoc(activeDoc)}
                  title="Duplicate document"
                  aria-label="Duplicate document"
                >
                  <Files className="h-3.5 w-3.5" strokeWidth={1.5} />
                </IconButton>
                {(activeDoc.snapshots?.length ?? 0) > 0 && (
                  <IconButton
                    size="xs"
                    onClick={() => setShowDiffModal(true)}
                    title="Compare saved snapshots (Diff)"
                    aria-label="Compare versions"
                  >
                    <History className="h-3.5 w-3.5" strokeWidth={1.5} />
                  </IconButton>
                )}
                <Button
                  variant="secondary"
                  size="xs"
                  onClick={() => setShowExportModal(true)}
                >
                  <Download className="h-3 w-3" strokeWidth={1.5} />
                  <span className="hidden sm:inline">Export encrypted</span>
                </Button>
                <Button
                  variant="secondary"
                  size="xs"
                  onClick={() => {
                    void navigator.clipboard.writeText(activeDoc.roomId);
                    onNotify('Shareable room code copied.', 'ok');
                  }}
                >
                  <Copy className="h-3 w-3" strokeWidth={1.5} />
                  <span className="hidden sm:inline">Share room</span>
                </Button>
              </div>
            </div>

            <CollaboratorEditor
              session={session}
              docRecord={activeDoc}
              typewriterMode={Boolean(prefs.typewriterMode)}
              onToggleTypewriter={() =>
                onUpdatePrefs?.({ typewriterMode: !prefs.typewriterMode })
              }
              initialSeedHtml={pendingSeedMap[activeDoc.id] ?? null}
              onConsumedSeedHtml={() =>
                setPendingSeedMap((prev) => {
                  const next = { ...prev };
                  delete next[activeDoc.id];
                  return next;
                })
              }
              editorBridgeRef={editorBridgeRef}
              onStatsChange={setEditorStats}
              onContentPreview={(text) => {
                if (!activeDoc.lockMeta) void handlePreviewUpdate(text);
              }}
              onHtmlSnapshot={(html) => {
                if (!activeDoc.lockMeta) {
                  saveDocHtmlIndexEntry(activeDoc.id, html);
                  setDocHtmlMap((prev) =>
                    prev[activeDoc.id] === html ? prev : { ...prev, [activeDoc.id]: html }
                  );
                }
              }}
              onOpenInsertMedia={() => {
                void safeDbQuery(
                  () => db.driveNodes.filter((n) => n.type === 'file').toArray(),
                  [],
                  'docs.insertMedia'
                ).then((rawFiles) => {
                  const files = filterByVault(rawFiles);
                  setMediaDriveFiles(files.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 30));
                  setShowInsertMediaModal(true);
                });
              }}
              onNotify={onNotify}
            />
          </>
        )}
      </section>

      {/* Right CRDT Inspector (Docked lg+ · Slide-over drawer <1024px) */}
      <AdaptiveInspector
        open={Boolean(prefs.inspectorOpen && activeDoc)}
        onClose={() => onUpdatePrefs?.({ inspectorOpen: false })}
        title={activeDoc ? `${activeDoc.title || 'Untitled'} · Inspector` : 'Document Inspector'}
        widthClass="w-[292px]"
      >
        {activeDoc && (
          <div className="divide-y" style={{ borderColor: 'var(--border-hairline)' }}>
            {/* Live Document Outline */}
            <div className="p-4">
              <div className="flex items-center justify-between">
                <p className="text-[12px] font-medium" style={{ color: 'var(--text-primary)' }}>
                  Outline
                </p>
                <ListTree className="h-3.5 w-3.5" strokeWidth={1.5} style={{ color: 'var(--text-faint)' }} />
              </div>
              {editorStats.headings.length === 0 ? (
                <p className="mt-2 text-[11px]" style={{ color: 'var(--text-faint)' }}>
                  Add headings (H1–H3) to build a live table of contents.
                </p>
              ) : (
                <nav className="mt-2.5 space-y-1">
                  {editorStats.headings.map((h) => (
                    <button
                      key={`${h.pos}-${h.text}`}
                      type="button"
                      onClick={() => editorBridgeRef.current?.jumpToPos(h.pos)}
                      className="block w-full truncate rounded-[4px] py-1 text-left text-[11.5px] transition-colors hover:bg-[var(--bg-hover)]"
                      style={{
                        paddingLeft: `${(h.level - 1) * 10 + 6}px`,
                        paddingRight: 6,
                        color: h.level === 1 ? 'var(--text-primary)' : 'var(--text-secondary)',
                      }}
                    >
                      {h.text}
                    </button>
                  ))}
                </nav>
              )}
              <div
                className="mt-3 flex items-center gap-2 border-t pt-2.5 font-mono-tabular text-[10.5px]"
                style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-faint)' }}
              >
                <span>{editorStats.words} words</span>
                <span>·</span>
                <span>{editorStats.chars} chars</span>
                <span>·</span>
                <span>{editorStats.readingMins}m read</span>
              </div>
            </div>

            {/* Wiki-links & Backlinks */}
            <div className="p-4" style={{ borderColor: 'var(--border-hairline)' }}>
              <div className="flex items-center justify-between">
                <p className="text-[12px] font-medium" style={{ color: 'var(--text-primary)' }}>
                  Links & backlinks
                </p>
                <Link2 className="h-3.5 w-3.5" strokeWidth={1.5} style={{ color: 'var(--text-faint)' }} />
              </div>
              {editorStats.wikiLinks.length === 0 && backlinks.length === 0 ? (
                <p className="mt-2 text-[11px] leading-relaxed" style={{ color: 'var(--text-faint)' }}>
                  Type <span className="font-mono-tabular">[[Doc Title]]</span> to link related documents.
                </p>
              ) : (
                <div className="mt-2.5 space-y-2.5">
                  {editorStats.wikiLinks.length > 0 && (
                    <div>
                      <p className="text-[10.5px]" style={{ color: 'var(--text-faint)' }}>
                        Outgoing
                      </p>
                      <div className="mt-1 space-y-1">
                        {editorStats.wikiLinks.map((title) => {
                          const exists = docs.some(
                            (d) => d.title.trim().toLowerCase() === title.toLowerCase()
                          );
                          return (
                            <button
                              key={title}
                              type="button"
                              onClick={() => void handleOpenWikiLink(title)}
                              className="flex w-full items-center justify-between gap-2 rounded-[4px] px-1.5 py-1 text-left text-[11.5px] transition-colors hover:bg-[var(--bg-hover)]"
                              style={{ color: exists ? 'var(--accent)' : 'var(--text-secondary)' }}
                            >
                              <span className="truncate">[[{title}]]</span>
                              {!exists && (
                                <span className="shrink-0 text-[10px]" style={{ color: 'var(--text-faint)' }}>
                                  create
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                  {backlinks.length > 0 && (
                    <div>
                      <p className="text-[10.5px]" style={{ color: 'var(--text-faint)' }}>
                        Backlinks ({backlinks.length})
                      </p>
                      <div className="mt-1 space-y-1">
                        {backlinks.map((b) => (
                          <button
                            key={b.id}
                            type="button"
                            onClick={() => {
                              setSelectedId(b.id);
                              setMobileShowList(false);
                            }}
                            className="block w-full truncate rounded-[4px] px-1.5 py-1 text-left text-[11.5px] transition-colors hover:bg-[var(--bg-hover)]"
                            style={{ color: 'var(--text-secondary)' }}
                          >
                            {b.title || 'Untitled Document'}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Named Version Snapshots */}
            <div className="p-4" style={{ borderColor: 'var(--border-hairline)' }}>
              <div className="flex items-center justify-between">
                <p className="text-[12px] font-medium" style={{ color: 'var(--text-primary)' }}>
                  Version snapshots
                </p>
                <div className="flex items-center gap-1.5">
                  {(activeDoc.snapshots?.length ?? 0) > 0 && (
                    <button
                      type="button"
                      onClick={() => setShowDiffModal(true)}
                      className="text-[11px] font-medium hover:underline"
                      style={{ color: 'var(--accent)' }}
                    >
                      Compare Diff
                    </button>
                  )}
                  <History className="h-3.5 w-3.5" strokeWidth={1.5} style={{ color: 'var(--text-faint)' }} />
                </div>
              </div>
              <form
                className="mt-2.5 flex items-center gap-1.5"
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleSaveSnapshot();
                }}
              >
                <Input
                  value={snapshotLabel}
                  onChange={(e) => setSnapshotLabel(e.target.value)}
                  placeholder="Snapshot label…"
                  className="h-[28px] flex-1 text-[11px]"
                />
                <IconButton
                  type="submit"
                  variant="secondary"
                  size="xs"
                  className="h-[28px] w-[28px]"
                  title="Save named snapshot"
                  aria-label="Save named snapshot"
                >
                  <Save className="h-3 w-3" strokeWidth={1.5} />
                </IconButton>
              </form>
              {(activeDoc.snapshots?.length ?? 0) === 0 ? (
                <p className="mt-2 text-[11px]" style={{ color: 'var(--text-faint)' }}>
                  Save checkpoints for instant one-click restore.
                </p>
              ) : (
                <div className="mt-2.5 space-y-1.5">
                  {activeDoc.snapshots!.map((snap) => (
                    <div
                      key={snap.id}
                      className="flex items-center justify-between gap-2 rounded-[5px] border px-2 py-1.5 text-[11px]"
                      style={{
                        borderColor: 'var(--border-hairline)',
                        backgroundColor: 'var(--bg-subtle)',
                      }}
                    >
                      <div className="min-w-0">
                        <p className="truncate font-medium" style={{ color: 'var(--text-primary)' }}>
                          {snap.label}
                        </p>
                        <p className="font-mono-tabular text-[10px]" style={{ color: 'var(--text-faint)' }}>
                          {snap.wordCount}w · {formatRelativeTime(snap.createdAt)}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-0.5">
                        <IconButton
                          size="xs"
                          onClick={() => void handleRestoreSnapshot(snap)}
                          title="Restore snapshot"
                          aria-label={`Restore ${snap.label}`}
                        >
                          <RotateCcw className="h-3 w-3" strokeWidth={1.5} />
                        </IconButton>
                        <IconButton
                          size="xs"
                          onClick={() => void handleDeleteSnapshot(snap.id)}
                          title="Delete snapshot"
                          aria-label={`Delete ${snap.label}`}
                        >
                          <Trash2 className="h-3 w-3" strokeWidth={1.5} />
                        </IconButton>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="p-4" style={{ borderColor: 'var(--border-hairline)' }}>
              <p className="text-[12px] font-medium" style={{ color: 'var(--text-primary)' }}>
                Room & live presence
              </p>
              <p className="font-mono-tabular mt-1.5 break-all text-[11px]" style={{ color: 'var(--text-muted)' }}>
                {activeDoc.roomId}
              </p>
              <div className="mt-3 space-y-2">
                {livePeers.map((p) => (
                  <div key={p.clientId} className="flex items-center justify-between text-xs">
                    <span className="font-mono-tabular flex items-center gap-2 truncate">
                      <Users className="h-3 w-3 shrink-0" strokeWidth={1.5} style={{ color: 'var(--accent)' }} />
                      {p.handle}
                    </span>
                    <StatusMark variant="connected" size={12} title="Active peer" />
                  </div>
                ))}
              </div>
            </div>

            <div className="p-4" style={{ borderColor: 'var(--border-hairline)' }}>
              <div className="flex items-center justify-between">
                <p className="text-[12px] font-medium" style={{ color: 'var(--text-primary)' }}>
                  CRDT compaction
                </p>
                <Minimize className="h-3.5 w-3.5" strokeWidth={1.5} style={{ color: 'var(--text-faint)' }} />
              </div>
              <dl className="mt-3 space-y-2 text-xs">
                <div className="flex justify-between">
                  <dt style={{ color: 'var(--text-muted)' }}>Raw estimate</dt>
                  <dd className="font-mono-tabular">{formatBytes(activeDoc.rawBytesEstimate)}</dd>
                </div>
                <div className="flex justify-between">
                  <dt style={{ color: 'var(--text-muted)' }}>Compacted state</dt>
                  <dd className="font-mono-tabular">{formatBytes(activeDoc.compactedBytesEstimate)}</dd>
                </div>
                <div className="flex justify-between">
                  <dt style={{ color: 'var(--text-muted)' }}>Pending deltas</dt>
                  <dd className="font-mono-tabular">{activeDoc.updateCountSinceCompact}</dd>
                </div>
              </dl>
              <Button
                variant="secondary"
                size="sm"
                fullWidth
                className="mt-3.5"
                disabled={compacting}
                onClick={() => void handleCompactDoc()}
              >
                <RefreshCw className={`h-3 w-3 ${compacting ? 'animate-spin' : ''}`} strokeWidth={1.5} />
                {compacting ? 'Compacting…' : 'Compact Snapshot'}
              </Button>
            </div>

            <div className="p-4" style={{ borderColor: 'var(--border-hairline)' }}>
              <div className="flex items-center justify-between">
                <p className="text-[12px] font-medium" style={{ color: 'var(--text-primary)' }}>
                  Epoch key rotation
                </p>
                <KeyRound className="h-3.5 w-3.5" strokeWidth={1.5} style={{ color: 'var(--text-faint)' }} />
              </div>
              <MetaLine
                mono
                className="mt-1.5"
                items={[`Epoch ${activeDoc.epoch}`, `${activeDoc.epochKeyB64.slice(0, 12)}…`]}
              />

              <div className="mt-3 space-y-2">
                {activeDoc.collaborators.map((c) => (
                  <div key={c.handle} className="flex items-center justify-between gap-2 text-xs">
                    <span className="font-mono-tabular min-w-0 flex-1 truncate" style={{ color: 'var(--text-secondary)' }}>
                      {c.handle}
                    </span>
                    {c.role === 'owner' ? (
                      <span className="text-[11px]" style={{ color: 'var(--text-faint)' }}>
                        owner
                      </span>
                    ) : (
                      <div className="flex shrink-0 items-center gap-1.5">
                        <select
                          value={c.role}
                          aria-label={`Role for ${c.handle}`}
                          onChange={(e) =>
                            void handleChangeCollaboratorRole(
                              c.handle,
                              e.target.value as 'editor' | 'commenter' | 'viewer'
                            )
                          }
                          className="nw-input h-[24px] px-1.5 text-[10.5px]"
                        >
                          <option value="editor">Editor</option>
                          <option value="commenter">Commenter</option>
                          <option value="viewer">Viewer</option>
                        </select>
                        <button
                          type="button"
                          onClick={() => void handleRemoveAndRekey(c.handle)}
                          title="Remove collaborator and rotate symmetric key"
                          className="inline-flex items-center gap-1 text-[11px] font-medium hover:underline"
                          style={{ color: 'var(--semantic-err)' }}
                        >
                          <UserMinus className="h-3 w-3" strokeWidth={1.5} />
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>

              <form
                className="mt-3.5 space-y-1.5"
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleAddCollaborator();
                }}
              >
                <div className="flex items-center gap-1.5">
                  <Input
                    mono
                    value={newCollabHandle}
                    onChange={(e) => setNewCollabHandle(e.target.value)}
                    placeholder="@peer@domain"
                    className="h-[30px] flex-1 text-[11px]"
                  />
                  <select
                    value={newCollabRole}
                    aria-label="Collaborator role"
                    onChange={(e) =>
                      setNewCollabRole(e.target.value as 'editor' | 'commenter' | 'viewer')
                    }
                    className="nw-input h-[30px] px-1.5 text-[11px]"
                  >
                    <option value="editor">Editor</option>
                    <option value="commenter">Commenter</option>
                    <option value="viewer">Viewer</option>
                  </select>
                  <IconButton
                    type="submit"
                    variant="secondary"
                    size="sm"
                    aria-label="Add collaborator"
                  >
                    <UserPlus className="h-3.5 w-3.5" strokeWidth={1.5} />
                  </IconButton>
                </div>
              </form>
            </div>

            <div className="p-4" style={{ borderColor: 'var(--border-hairline)' }}>
              <CommentsPanel
                resourceKind="doc"
                resourceId={activeDoc.id}
                resourceTitle={activeDoc.title || 'Untitled Document'}
                actorHandle={vault?.handle ?? 'Local Workspace'}
                actorFingerprint={vault?.fingerprint ?? 'LOCAL'}
                onNotify={onNotify}
              />
            </div>
          </div>
        )}
      </AdaptiveInspector>

      {/* Export Encrypted .nwdoc.json Modal */}
      <ModalFrame
        open={Boolean(showExportModal && activeDoc)}
        onClose={() => setShowExportModal(false)}
        ariaLabel="Export encrypted document"
        maxWidthClass="max-w-md"
      >
        {activeDoc && (
          <div className="p-5">
            <div className="flex items-center justify-between">
              <h3 className="text-[13.5px] font-semibold">Export encrypted document</h3>
              <IconButton size="xs" onClick={() => setShowExportModal(false)} aria-label="Close">
                <X className="h-4 w-4" strokeWidth={1.5} />
              </IconButton>
            </div>
            <p className="mt-1.5 text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
              Encrypts the compacted Yjs snapshot of{' '}
              <span className="font-medium" style={{ color: 'var(--text-primary)' }}>
                {activeDoc.title}
              </span>{' '}
              with AES-256-GCM (Argon2id default / PBKDF2 fallback).
            </p>
            <Input
              type="password"
              value={exportPassphrase}
              onChange={(e) => setExportPassphrase(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !exportBusy) void handleExportEncryptedDoc();
              }}
              placeholder="Passphrase (6+ characters)"
              autoFocus
              className="mt-4"
            />
            <div className="mt-5 flex justify-end gap-2">
              <Button variant="ghost" size="sm" onClick={() => setShowExportModal(false)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={exportBusy}
                onClick={() => void handleExportEncryptedDoc()}
              >
                {exportBusy ? 'Encrypting…' : 'Export .nwdoc.json'}
              </Button>
            </div>
          </div>
        )}
      </ModalFrame>

      {/* Import Markdown or Encrypted .nwdoc.json Modal */}
      <ModalFrame
        open={showImportModal}
        onClose={() => setShowImportModal(false)}
        ariaLabel="Import document"
        maxWidthClass="max-w-md"
      >
        <div className="p-5">
          <div className="flex items-center justify-between">
            <h3 className="text-[13.5px] font-semibold">Import document</h3>
            <IconButton size="xs" onClick={() => setShowImportModal(false)} aria-label="Close">
              <X className="h-4 w-4" strokeWidth={1.5} />
            </IconButton>
          </div>
          <div className="mt-3">
            <SegmentedControl<'markdown' | 'encrypted'>
              fullWidth
              value={importKind}
              onChange={(val) => {
                setImportKind(val);
                setImportFile(null);
                setImportPassphrase('');
              }}
              options={[
                { value: 'markdown', label: 'Markdown (.md / .txt)' },
                { value: 'encrypted', label: 'Encrypted (.nwdoc.json)' },
              ]}
            />
          </div>
          <div className="mt-4 space-y-3">
            <input
              type="file"
              accept={
                importKind === 'markdown'
                  ? '.md,.markdown,.txt,text/markdown,text/plain'
                  : 'application/json,.json'
              }
              onChange={(e) => setImportFile(e.target.files?.[0] ?? null)}
              className="nw-input block w-full cursor-pointer px-3 py-2 text-xs file:mr-3 file:border-0 file:bg-transparent file:text-xs file:font-medium"
            />
            {importKind === 'encrypted' && (
              <Input
                type="password"
                value={importPassphrase}
                onChange={(e) => setImportPassphrase(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !importBusy) void handleImportEncryptedDoc();
                }}
                placeholder="Document passphrase"
              />
            )}
          </div>
          <div className="mt-5 flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => setShowImportModal(false)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={importBusy}
              onClick={() =>
                void (importKind === 'markdown'
                  ? handleImportMarkdownDoc()
                  : handleImportEncryptedDoc())
              }
            >
              {importBusy
                ? importKind === 'markdown'
                  ? 'Importing…'
                  : 'Decrypting…'
                : importKind === 'markdown'
                  ? 'Import Markdown'
                  : 'Decrypt & Import'}
            </Button>
          </div>
        </div>
      </ModalFrame>
      {/* Starter Templates Modal */}
      <ModalFrame
        open={showTemplatesModal}
        onClose={() => setShowTemplatesModal(false)}
        ariaLabel="Create document from template"
        maxWidthClass="max-w-lg"
      >
        <div className="p-5">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-[14px] font-semibold tracking-[-0.014em]">Starter templates</h3>
              <p className="mt-0.5 text-xs" style={{ color: 'var(--text-muted)' }}>
                Choose a structured layout to start writing faster.
              </p>
            </div>
            <IconButton size="xs" onClick={() => setShowTemplatesModal(false)} aria-label="Close">
              <X className="h-4 w-4" strokeWidth={1.5} />
            </IconButton>
          </div>
          <div className="mt-4 divide-y border-y" style={{ borderColor: 'var(--border-hairline)' }}>
            {DOC_TEMPLATES.map((tpl) => (
              <button
                key={tpl.id}
                type="button"
                onClick={() => void handleCreateDoc(tpl)}
                className="flex w-full items-center justify-between gap-3 py-3 text-left transition-colors hover:bg-[var(--bg-hover)] px-2 -mx-2 rounded-[4px]"
                style={{ borderColor: 'var(--border-hairline)' }}
              >
                <div className="min-w-0">
                  <p className="text-[13px] font-medium" style={{ color: 'var(--text-primary)' }}>
                    {tpl.name}
                  </p>
                  <p className="mt-0.5 text-xs" style={{ color: 'var(--text-muted)' }}>
                    {tpl.summary}
                  </p>
                </div>
                <span className="shrink-0 text-[11px] font-medium" style={{ color: 'var(--accent)' }}>
                  Use
                </span>
              </button>
            ))}
          </div>
        </div>
      </ModalFrame>

      {/* Lock Document with Passphrase Modal */}
      <ModalFrame
        open={showLockModal && Boolean(activeDoc)}
        onClose={() => setShowLockModal(false)}
        ariaLabel="Lock document with passphrase"
        maxWidthClass="max-w-sm"
      >
        {activeDoc && (
          <div className="p-5">
            <h3 className="text-[14px] font-semibold">Lock Document</h3>
            <p className="mt-1 text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
              Encrypts <span className="font-medium">{activeDoc.title || 'this document'}</span> with AES-256-GCM (PBKDF2 600k iterations) and hides its preview from Search, Tasks, and Graph.
            </p>
            <Input
              type="password"
              value={lockPassphrase}
              onChange={(e) => setLockPassphrase(e.target.value)}
              placeholder="Choose passphrase (min 4 chars)…"
              className="mt-3"
              autoFocus
            />
            <div className="mt-4 flex justify-end gap-2">
              <Button variant="ghost" size="sm" onClick={() => setShowLockModal(false)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={lockBusy || lockPassphrase.trim().length < 4}
                onClick={() => {
                  setLockBusy(true);
                  const html = editorBridgeRef.current?.getHTML() ?? '';
                  void lockDocContent(activeDoc.id, html, lockPassphrase)
                    .then(async (lockMeta) => {
                      await db.docs.update(activeDoc.id, {
                        lockMeta,
                        previewText: 'Passphrase-encrypted content',
                      });
                      saveDocHtmlIndexEntry(activeDoc.id, null);
                      setDocHtmlMap((prev) => {
                        const next = { ...prev };
                        delete next[activeDoc.id];
                        return next;
                      });
                      setShowLockModal(false);
                      setLockPassphrase('');
                      await loadDocs();
                      onNotify('Document locked with passphrase.', 'ok');
                    })
                    .catch((err) => onNotify(toSafeErrorMessage(err, 'Failed to lock doc.', 'docs.lock'), 'err'))
                    .finally(() => setLockBusy(false));
                }}
              >
                <Lock className="h-3.5 w-3.5" strokeWidth={1.5} />
                {lockBusy ? 'Encrypting…' : 'Lock Document'}
              </Button>
            </div>
          </div>
        )}
      </ModalFrame>

      {/* Insert Drive Media / Voice Memo / GPS Snapshot Modal */}
      <ModalFrame
        open={showInsertMediaModal}
        onClose={() => setShowInsertMediaModal(false)}
        ariaLabel="Insert media or GPS snapshot"
        maxWidthClass="max-w-md"
      >
        <div className="p-5">
          <div className="flex items-center justify-between">
            <h3 className="text-[14px] font-semibold">Insert Media or Location</h3>
            <IconButton size="xs" onClick={() => setShowInsertMediaModal(false)} aria-label="Close">
              <X className="h-3.5 w-3.5" strokeWidth={1.5} />
            </IconButton>
          </div>
          <Button
            variant="secondary"
            size="sm"
            fullWidth
            className="mt-3"
            onClick={() => {
              if (!navigator.geolocation) {
                onNotify('Geolocation API unavailable in this browser.', 'warn');
                return;
              }
              navigator.geolocation.getCurrentPosition(
                (pos) => {
                  const lat = pos.coords.latitude.toFixed(5);
                  const lng = pos.coords.longitude.toFixed(5);
                  const cur = editorBridgeRef.current?.getHTML() ?? '';
                  const card = `<blockquote><strong>GPS Snapshot</strong> — ${lat}, ${lng} (±${Math.round(pos.coords.accuracy)}m) · ${new Date().toLocaleString()}</blockquote>`;
                  editorBridgeRef.current?.setHTML(`${cur}${card}`);
                  setShowInsertMediaModal(false);
                  onNotify('Inserted GPS snapshot card.', 'ok');
                },
                (err) => onNotify(toSafeErrorMessage(err, 'Location permission denied.', 'docs.geo'), 'warn')
              );
            }}
          >
            <MapPin className="h-3.5 w-3.5" strokeWidth={1.5} />
            Insert Current GPS Location Card
          </Button>
          <p className="mt-4 text-[11px] font-medium" style={{ color: 'var(--text-faint)' }}>
            Encrypted Drive Media &amp; Voice Memos
          </p>
          <div className="mt-1.5 max-h-56 space-y-1 overflow-y-auto">
            {mediaDriveFiles.length === 0 ? (
              <p className="py-6 text-center text-xs" style={{ color: 'var(--text-faint)' }}>
                No files in Drive yet. Capture photos or voice memos in Capture first.
              </p>
            ) : (
              mediaDriveFiles.map((f) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => {
                    void (async () => {
                      try {
                        const cur = editorBridgeRef.current?.getHTML() ?? '';
                        if (f.mimeType.startsWith('image/') && f.ivB64 && f.fileKeyB64) {
                          const cipher = await readEncryptedBlob(f.id, f.storageBackend);
                          if (cipher) {
                            const plain = await decryptFileOffThread(cipher, f.ivB64, f.fileKeyB64, f.id, f.name);
                            const blobUrl = URL.createObjectURL(new Blob([plain], { type: f.mimeType }));
                            editorBridgeRef.current?.setHTML(`${cur}<p><img src="${blobUrl}" alt="${f.name}" style="max-width:100%;border-radius:6px;" /></p>`);
                            setShowInsertMediaModal(false);
                            onNotify(`Inserted image ${f.name}.`, 'ok');
                            return;
                          }
                        }
                        editorBridgeRef.current?.setHTML(`${cur}<blockquote><strong>Attachment:</strong> ${f.name} (${f.mimeType})</blockquote>`);
                        setShowInsertMediaModal(false);
                        onNotify(`Inserted reference to ${f.name}.`, 'ok');
                      } catch {
                        onNotify('Could not decrypt file for inline insert.', 'err');
                      }
                    })();
                  }}
                  className="flex w-full items-center justify-between gap-2 rounded-[6px] border px-3 py-2 text-left text-xs transition-colors hover:bg-[var(--bg-hover)]"
                  style={{ borderColor: 'var(--border-hairline)' }}
                >
                  <span className="truncate font-medium" style={{ color: 'var(--text-primary)' }}>
                    {f.name}
                  </span>
                  <span className="font-mono-tabular shrink-0 text-[10.5px]" style={{ color: 'var(--text-faint)' }}>
                    {f.mimeType.split('/')[0]}
                  </span>
                </button>
              ))
            )}
          </div>
        </div>
      </ModalFrame>

      {activeDoc && (
        <DocDiffModal
          open={showDiffModal}
          onClose={() => setShowDiffModal(false)}
          docTitle={activeDoc.title}
          currentHtml={editorBridgeRef.current?.getHTML() ?? docHtmlMap[activeDoc.id] ?? ''}
          snapshots={activeDoc.snapshots ?? []}
          onRestoreSnapshot={(snap) => void handleRestoreSnapshot(snap)}
        />
      )}
    </div>
  );
};
