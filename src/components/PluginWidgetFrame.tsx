import React, { useMemo } from 'react';
import { sanitizeHtml } from '../core/htmlSanitizer';
import type { PluginManifest } from '../core/types';

interface PluginWidgetFrameProps {
  manifest: PluginManifest;
}

export const PluginWidgetFrame: React.FC<PluginWidgetFrameProps> = ({ manifest }) => {
  const slot = manifest.widgetSlot;
  const height = Math.max(96, Math.min(420, slot?.heightPx ?? 160));

  const srcDoc = useMemo(() => {
    if (!slot) return '';
    const safeTitle = slot.title.replace(/[<>&"'`]/g, '').slice(0, 64);
    const cleanBody = sanitizeHtml(slot.htmlContent);
    return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'" />
<title>${safeTitle}</title>
<style>
  :root { color-scheme: dark light; }
  html, body {
    margin: 0;
    padding: 10px 12px;
    font-family: ui-sans-serif, system-ui, -apple-system, sans-serif;
    font-size: 12.5px;
    line-height: 1.5;
    background: transparent;
    color: #e5e7eb;
  }
  ul { margin: 6px 0 0; padding-left: 18px; }
  summary { cursor: pointer; font-weight: 600; }
  @media (prefers-color-scheme: light) {
    html, body { color: #111318; }
  }
</style>
</head>
<body>${cleanBody}</body>
</html>`;
  }, [slot]);

  if (!slot) return null;

  return (
    <div
      className="overflow-hidden rounded-[8px] border"
      style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)' }}
    >
      <div
        className="flex items-center justify-between border-b px-3.5 py-2 text-[11.5px]"
        style={{ borderColor: 'var(--border-hairline)' }}
      >
        <span className="font-medium" style={{ color: 'var(--text-primary)' }}>
          {slot.title}
        </span>
        <span className="font-mono-tabular text-[10.5px]" style={{ color: 'var(--text-faint)' }}>
          {manifest.name} · isolated
        </span>
      </div>
      <iframe
        title={`${manifest.name}: ${slot.title}`}
        sandbox=""
        referrerPolicy="no-referrer"
        srcDoc={srcDoc}
        style={{ height, width: '100%', border: 'none', display: 'block' }}
      />
    </div>
  );
};
