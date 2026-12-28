import React, { useEffect, useMemo, useState } from 'react';
import { Lock, Network, Search, ZoomIn, ZoomOut } from 'lucide-react';
import { EmptyState, IconButton, Input, SegmentedControl } from '../../components/ui/primitives';
import { db } from '../../core/db';
import { filterByVault } from '../../core/vaultScope';
import {
  buildUnifiedKnowledgeGraph,
  type KnowledgeNode,
  type KnowledgeNodeKind,
} from '../../core/knowledgeIndex';
import type {
  CalendarEventRecord,
  ContactRecord,
  DocRecord,
  DriveNode,
  InboxMessage,
} from '../../core/types';

interface KnowledgeGraphViewProps {
  docs: DocRecord[];
  docHtmlMap: Record<string, string>;
  onOpenDoc: (docId: string) => void;
}

const KIND_COLORS: Record<KnowledgeNodeKind, string> = {
  doc: 'var(--accent)',
  contact: '#10b981',
  event: '#f59e0b',
  drive: '#38bdf8',
  inbox: '#a78bfa',
};

const KIND_LABELS: Record<KnowledgeNodeKind, string> = {
  doc: 'Doc',
  contact: 'Contact',
  event: 'Event',
  drive: 'Drive',
  inbox: 'Inbox',
};

interface PositionedNode extends KnowledgeNode {
  x: number;
  y: number;
}

export const KnowledgeGraphView: React.FC<KnowledgeGraphViewProps> = ({
  docs,
  docHtmlMap,
  onOpenDoc,
}) => {
  const [query, setQuery] = useState('');
  const [kindFilter, setKindFilter] = useState<'all' | KnowledgeNodeKind>('all');
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);

  const [contacts, setContacts] = useState<ContactRecord[]>([]);
  const [events, setEvents] = useState<CalendarEventRecord[]>([]);
  const [driveNodes, setDriveNodes] = useState<DriveNode[]>([]);
  const [messages, setMessages] = useState<InboxMessage[]>([]);

  useEffect(() => {
    let active = true;
    void Promise.all([
      db.contacts.toArray(),
      db.calendarEvents.toArray(),
      db.driveNodes.toArray(),
      db.messages.orderBy('timestamp').reverse().toArray(),
    ]).then(([c, e, d, m]) => {
      if (!active) return;
      setContacts(filterByVault(c));
      setEvents(filterByVault(e));
      setDriveNodes(filterByVault(d));
      setMessages(filterByVault(m).slice(0, 120));
    });
    return () => {
      active = false;
    };
  }, []);

  const { nodes, edges } = useMemo(() => {
    const graph = buildUnifiedKnowledgeGraph({
      docs,
      docHtmlMap,
      contacts,
      events,
      driveNodes,
      messages,
    });

    const filteredNodes =
      kindFilter === 'all'
        ? graph.nodes
        : graph.nodes.filter((n) => n.kind === kindFilter);
    const allowedIds = new Set(filteredNodes.map((n) => n.id));
    const filteredEdges = graph.edges.filter(
      (e) => allowedIds.has(e.from) && allowedIds.has(e.to)
    );

    const width = 760;
    const height = 460;
    const cx = width / 2;
    const cy = height / 2;
    const count = Math.max(1, filteredNodes.length);

    const sorted = [...filteredNodes].sort((a, b) => b.degree - a.degree);
    const positioned: PositionedNode[] = sorted.map((n, i) => {
      const angle = (i / count) * Math.PI * 2 - Math.PI / 2;
      const radius =
        count === 1
          ? 0
          : n.degree > 0
            ? Math.min(138, 58 + i * 9)
            : 182 + (i % 3) * 18;
      return {
        ...n,
        x: cx + Math.cos(angle) * radius * 1.18,
        y: cy + Math.sin(angle) * radius * 0.88,
      };
    });

    return { nodes: positioned, edges: filteredEdges };
  }, [docs, docHtmlMap, contacts, events, driveNodes, messages, kindFilter]);

  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const q = query.trim().toLowerCase();

  const connectedToHover = useMemo(() => {
    if (!hoveredId) return new Set<string>();
    const set = new Set<string>([hoveredId]);
    for (const e of edges) {
      if (e.from === hoveredId) set.add(e.to);
      if (e.to === hoveredId) set.add(e.from);
    }
    return set;
  }, [hoveredId, edges]);

  const hoveredNode = hoveredId ? nodeById.get(hoveredId) ?? null : null;

  return (
    <div className="flex h-full flex-col p-5 sm:p-6 nw-animate-in">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-[18px] font-semibold tracking-[-0.02em]">
            Unified Knowledge Graph
          </h2>
          <p className="font-mono-tabular mt-0.5 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
            {nodes.length} nodes · {edges.length} cross-module links · [[links]], @mentions &amp; attachments
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-44">
            <Search
              className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2"
              strokeWidth={1.5}
              style={{ color: 'var(--text-faint)' }}
            />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Highlight node…"
              className="h-[30px] pl-8 text-xs"
            />
          </div>
          <IconButton
            size="sm"
            aria-label="Zoom out"
            onClick={() => setZoom((z) => Math.max(0.65, Number((z - 0.15).toFixed(2))))}
          >
            <ZoomOut className="h-3.5 w-3.5" strokeWidth={1.5} />
          </IconButton>
          <IconButton
            size="sm"
            aria-label="Zoom in"
            onClick={() => setZoom((z) => Math.min(1.6, Number((z + 0.15).toFixed(2))))}
          >
            <ZoomIn className="h-3.5 w-3.5" strokeWidth={1.5} />
          </IconButton>
        </div>
      </div>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        <SegmentedControl<'all' | KnowledgeNodeKind>
          ariaLabel="Filter graph by entity type"
          value={kindFilter}
          onChange={setKindFilter}
          options={[
            { value: 'all', label: 'All' },
            { value: 'doc', label: 'Docs' },
            { value: 'contact', label: 'Contacts' },
            { value: 'event', label: 'Events' },
            { value: 'drive', label: 'Drive' },
            { value: 'inbox', label: 'Inbox' },
          ]}
        />
        <span className="text-[11px]" style={{ color: 'var(--text-faint)' }}>
          {hoveredNode
            ? `${KIND_LABELS[hoveredNode.kind]} · ${hoveredNode.title}${hoveredNode.subtitle ? ` (${hoveredNode.subtitle})` : ''} · ${hoveredNode.degree} link(s)`
            : 'Use [[Title]] or @handle inside Docs & Calendar to connect items'}
        </span>
      </div>

      {nodes.length === 0 ? (
        <EmptyState
          icon={<Network className="h-5 w-5" strokeWidth={1.5} />}
          title="No items in this graph filter"
          description="Create Docs, Contacts, Events, or Drive files and connect them with [[Title]] or @mentions."
          className="mt-6 flex-1"
        />
      ) : (
        <div
          className="mt-4 flex-1 overflow-hidden rounded-[8px] border"
          style={{
            borderColor: 'var(--border-hairline)',
            backgroundColor: 'var(--bg-rail)',
          }}
        >
          <svg
            viewBox="0 0 760 460"
            className="h-full w-full select-none"
            style={{ transform: `scale(${zoom})`, transformOrigin: 'center center' }}
          >
            {edges.map((e) => {
              const from = nodeById.get(e.from);
              const to = nodeById.get(e.to);
              if (!from || !to) return null;
              const active = hoveredId ? e.from === hoveredId || e.to === hoveredId : true;
              return (
                <line
                  key={`${e.from}-${e.to}`}
                  x1={from.x}
                  y1={from.y}
                  x2={to.x}
                  y2={to.y}
                  stroke={active && hoveredId ? 'var(--accent)' : 'var(--border-strong)'}
                  strokeDasharray={e.relation === 'mention' ? '3 3' : undefined}
                  strokeWidth={active && hoveredId ? 1.8 : 1.05}
                  strokeOpacity={hoveredId && !active ? 0.14 : 0.65}
                />
              );
            })}

            {nodes.map((node) => {
              const matchesSearch =
                !q ||
                node.title.toLowerCase().includes(q) ||
                (node.subtitle ?? '').toLowerCase().includes(q);
              const isHighlighted =
                hoveredId !== null ? connectedToHover.has(node.id) : matchesSearch;
              const radius = node.degree > 0 ? Math.min(13, 6.5 + node.degree * 1.4) : 5;
              const fill = node.locked
                ? 'var(--bg-subtle)'
                : node.degree > 0
                  ? KIND_COLORS[node.kind]
                  : 'var(--bg-canvas)';
              return (
                <g
                  key={node.id}
                  transform={`translate(${node.x}, ${node.y})`}
                  className={node.kind === 'doc' ? 'cursor-pointer transition-opacity' : 'transition-opacity'}
                  style={{ opacity: isHighlighted ? 1 : 0.22 }}
                  onMouseEnter={() => setHoveredId(node.id)}
                  onMouseLeave={() => setHoveredId(null)}
                  onClick={() => {
                    if (node.kind === 'doc') onOpenDoc(node.rawId);
                  }}
                >
                  <circle
                    r={radius}
                    fill={fill}
                    stroke={
                      hoveredId === node.id || (q && matchesSearch)
                        ? 'var(--text-primary)'
                        : KIND_COLORS[node.kind]
                    }
                    strokeWidth={hoveredId === node.id ? 2 : 1.25}
                  />
                  {node.locked && (
                    <foreignObject x={-6} y={-6} width={12} height={12}>
                      <Lock className="h-3 w-3" style={{ color: 'var(--text-faint)' }} />
                    </foreignObject>
                  )}
                  <text
                    y={radius + 12}
                    textAnchor="middle"
                    fontSize={10}
                    fontFamily="Plus Jakarta Sans, system-ui, sans-serif"
                    fill={hoveredId === node.id ? 'var(--text-primary)' : 'var(--text-muted)'}
                  >
                    {node.title.length > 22 ? `${node.title.slice(0, 20)}…` : node.title}
                  </text>
                </g>
              );
            })}
          </svg>
        </div>
      )}
    </div>
  );
};
