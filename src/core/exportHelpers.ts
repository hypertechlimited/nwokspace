/**
 * @file exportHelpers.ts
 * @description Zero-dependency HTML → Markdown and standalone HTML export helpers
 * for Docs, plus safe Drive MIME preview classification.
 */

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function nodeToMarkdown(node: Node, listDepth = 0): string {
  if (node.nodeType === Node.TEXT_NODE) {
    return node.textContent ?? '';
  }
  if (node.nodeType !== Node.ELEMENT_NODE) {
    return '';
  }
  const el = node as HTMLElement;
  const tag = el.tagName.toLowerCase();

  const inner = () =>
    Array.from(el.childNodes)
      .map((child) => nodeToMarkdown(child, listDepth))
      .join('');

  switch (tag) {
    case 'h1':
      return `# ${inner().trim()}\n\n`;
    case 'h2':
      return `## ${inner().trim()}\n\n`;
    case 'h3':
      return `### ${inner().trim()}\n\n`;
    case 'p': {
      const content = inner().trim();
      return content ? `${content}\n\n` : '';
    }
    case 'br':
      return '\n';
    case 'strong':
    case 'b':
      return `**${inner()}**`;
    case 'em':
    case 'i':
      return `*${inner()}*`;
    case 'code': {
      if (el.parentElement?.tagName.toLowerCase() === 'pre') {
        return el.textContent ?? '';
      }
      return `\`${inner()}\``;
    }
    case 'pre': {
      const code = (el.textContent ?? '').replace(/\n$/, '');
      return `\`\`\`\n${code}\n\`\`\`\n\n`;
    }
    case 'blockquote': {
      const lines = inner()
        .trim()
        .split('\n')
        .map((line) => `> ${line}`)
        .join('\n');
      return `${lines}\n\n`;
    }
    case 'hr':
      return '---\n\n';
    case 'ul': {
      const isTaskList = el.getAttribute('data-type') === 'taskList';
      const items = Array.from(el.children)
        .filter((c) => c.tagName.toLowerCase() === 'li')
        .map((li) => {
          const indent = '  '.repeat(listDepth);
          if (isTaskList || li.getAttribute('data-type') === 'taskItem') {
            const checked = li.getAttribute('data-checked') === 'true';
            const text = Array.from(li.childNodes)
              .map((child) => {
                if (
                  child.nodeType === Node.ELEMENT_NODE &&
                  (child as HTMLElement).tagName.toLowerCase() === 'label'
                ) {
                  return '';
                }
                return nodeToMarkdown(child, listDepth + 1);
              })
              .join('')
              .trim();
            return `${indent}- [${checked ? 'x' : ' '}] ${text}`;
          }
          const text = Array.from(li.childNodes)
            .map((child) => nodeToMarkdown(child, listDepth + 1))
            .join('')
            .trim();
          return `${indent}- ${text}`;
        })
        .join('\n');
      return `${items}\n\n`;
    }
    case 'ol': {
      const items = Array.from(el.children)
        .filter((c) => c.tagName.toLowerCase() === 'li')
        .map((li, i) => {
          const indent = '  '.repeat(listDepth);
          const text = Array.from(li.childNodes)
            .map((child) => nodeToMarkdown(child, listDepth + 1))
            .join('')
            .trim();
          return `${indent}${i + 1}. ${text}`;
        })
        .join('\n');
      return `${items}\n\n`;
    }
    case 'a': {
      const href = el.getAttribute('href') ?? '';
      return href ? `[${inner()}](${href})` : inner();
    }
    default:
      return inner();
  }
}

export function htmlToMarkdown(html: string): string {
  if (typeof DOMParser === 'undefined') {
    return html.replace(/<[^>]+>/g, '');
  }
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');
  return nodeToMarkdown(doc.body)
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function wrapStandaloneHtml(title: string, bodyHtml: string): string {
  const safeTitle = escapeHtml(title || 'Untitled Document');
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeTitle}</title>
  <style>
    :root { color-scheme: dark light; }
    body {
      max-width: 68ch;
      margin: 4rem auto;
      padding: 0 1.5rem;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
      font-size: 15px;
      line-height: 1.65;
      color: #18181B;
      background: #FFFFFF;
    }
    @media (prefers-color-scheme: dark) {
      body { color: #E4E4E7; background: #08090A; }
      code, pre { background: #14161A; border-color: rgba(255,255,255,0.09); }
      blockquote { border-color: rgba(255,255,255,0.18); color: #A1A1AA; }
      hr { border-color: rgba(255,255,255,0.09); }
    }
    h1 { font-size: 1.9em; letter-spacing: -0.025em; line-height: 1.2; margin: 1.2em 0 0.5em; }
    h2 { font-size: 1.35em; letter-spacing: -0.018em; margin: 1.3em 0 0.45em; }
    h3 { font-size: 1.08em; margin: 1em 0 0.35em; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.88em; padding: 0.12em 0.36em; border-radius: 4px; background: #F4F4F5; border: 1px solid rgba(0,0,0,0.08); }
    pre { padding: 1em; border-radius: 6px; overflow-x: auto; background: #F4F4F5; border: 1px solid rgba(0,0,0,0.08); }
    pre code { border: none; padding: 0; background: transparent; }
    blockquote { border-left: 1px solid rgba(0,0,0,0.18); padding-left: 1em; margin: 1em 0; color: #52525B; }
    hr { border: none; border-top: 1px solid rgba(0,0,0,0.08); margin: 1.8em 0; }
    ul[data-type="taskList"] { list-style: none; padding-left: 0; }
    ul[data-type="taskList"] li { display: flex; align-items: flex-start; gap: 0.55em; }
  </style>
</head>
<body>
  <article>
    <h1>${safeTitle}</h1>
    ${bodyHtml}
  </article>
</body>
</html>`;
}

export function slugifyFilename(title: string): string {
  return (
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'document'
  );
}

export type DrivePreviewKind = 'image' | 'pdf' | 'text' | 'unsupported';

const TEXT_EXTENSIONS = new Set([
  'txt',
  'md',
  'markdown',
  'json',
  'js',
  'mjs',
  'ts',
  'tsx',
  'jsx',
  'css',
  'html',
  'xml',
  'svg',
  'yml',
  'yaml',
  'toml',
  'ini',
  'csv',
  'log',
  'sh',
  'py',
  'rs',
  'go',
  'sql',
  'env',
]);

export function classifyDrivePreview(mimeType: string, fileName: string): DrivePreviewKind {
  const mime = (mimeType || '').toLowerCase();
  const ext = fileName.split('.').pop()?.toLowerCase() ?? '';

  if (mime === 'application/pdf' || ext === 'pdf') return 'pdf';
  // Render SVG as safe plain text source rather than inline executable image
  if (mime === 'image/svg+xml' || ext === 'svg') return 'text';
  if (mime.startsWith('image/')) return 'image';
  if (
    mime.startsWith('text/') ||
    mime === 'application/json' ||
    mime === 'application/javascript' ||
    mime === 'application/xml' ||
    TEXT_EXTENSIONS.has(ext)
  ) {
    return 'text';
  }
  return 'unsupported';
}
