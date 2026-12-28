/**
 * @file htmlSanitizer.ts
 * @description Strict DOM allowlist HTML sanitizer for pasted rich text, imported
 * documents, and offline exports. Blocks scripts, inline event handlers, iframes,
 * form injection, CSS expressions, and unsafe URL schemes (`javascript:`, `vbscript:`,
 * non-image `data:`).
 */

const ALLOWED_TAGS = new Set([
  'a',
  'blockquote',
  'br',
  'code',
  'del',
  'div',
  'em',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'i',
  'img',
  'input',
  'li',
  'mark',
  'ol',
  'p',
  'pre',
  's',
  'span',
  'strong',
  'sub',
  'sup',
  'table',
  'tbody',
  'td',
  'th',
  'thead',
  'tr',
  'u',
  'ul',
  'b',
  'details',
  'summary',
  'figure',
  'figcaption',
]);

const DROP_WITH_CONTENT_TAGS = new Set([
  'script',
  'style',
  'iframe',
  'object',
  'embed',
  'applet',
  'noscript',
  'template',
  'svg',
  'math',
  'form',
  'textarea',
  'select',
  'button',
  'meta',
  'link',
  'base',
]);

const ALLOWED_ATTRS: Record<string, Set<string>> = {
  a: new Set(['href', 'title', 'rel', 'target']),
  img: new Set(['src', 'alt', 'title', 'width', 'height']),
  input: new Set(['type', 'checked', 'disabled']),
  td: new Set(['colspan', 'rowspan']),
  th: new Set(['colspan', 'rowspan', 'scope']),
  code: new Set(['class']),
  pre: new Set(['class']),
  div: new Set(['data-type', 'data-callout', 'class']),
  span: new Set(['data-type', 'class']),
  li: new Set(['data-type', 'data-checked']),
  ul: new Set(['data-type']),
};

export function isSafeUrl(rawUrl: string, allowImageData = false): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  // Relative or hash links are safe
  if (trimmed.startsWith('#') || trimmed.startsWith('/') || trimmed.startsWith('./')) {
    return true;
  }
  const normalized = trimmed.replace(/[\u0000-\u0020\u007f]+/g, '').toLowerCase();
  if (
    normalized.startsWith('http://') ||
    normalized.startsWith('https://') ||
    normalized.startsWith('mailto:') ||
    normalized.startsWith('tel:')
  ) {
    return true;
  }
  if (
    allowImageData &&
    /^data:image\/(png|jpe?g|gif|webp|avif);base64,/i.test(normalized)
  ) {
    return true;
  }
  return false;
}

function sanitizeElement(node: Element): void {
  const children = Array.from(node.children);
  for (const child of children) {
    const tag = child.tagName.toLowerCase();

    if (DROP_WITH_CONTENT_TAGS.has(tag)) {
      child.remove();
      continue;
    }

    if (!ALLOWED_TAGS.has(tag)) {
      // Unwrap unknown elements while preserving sanitized text/children
      sanitizeElement(child);
      const frag = document.createDocumentFragment();
      while (child.firstChild) {
        frag.appendChild(child.firstChild);
      }
      child.replaceWith(frag);
      continue;
    }

    // Only checkbox inputs are allowed (used by task lists)
    if (tag === 'input' && child.getAttribute('type')?.toLowerCase() !== 'checkbox') {
      child.remove();
      continue;
    }

    const allowedForTag = ALLOWED_ATTRS[tag];
    for (const attr of Array.from(child.attributes)) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on') || name === 'style' || name === 'srcdoc') {
        child.removeAttribute(attr.name);
        continue;
      }
      if (!allowedForTag || !allowedForTag.has(name)) {
        child.removeAttribute(attr.name);
        continue;
      }
      if (name === 'href' && !isSafeUrl(attr.value, false)) {
        child.removeAttribute(attr.name);
      } else if (name === 'src' && !isSafeUrl(attr.value, true)) {
        child.removeAttribute(attr.name);
      } else if (name === 'target') {
        if (attr.value.toLowerCase() === '_blank') {
          child.setAttribute('target', '_blank');
          child.setAttribute('rel', 'noopener noreferrer');
        } else {
          child.removeAttribute(attr.name);
        }
      } else if (name === 'colspan' || name === 'rowspan') {
        const n = Number(attr.value);
        if (!Number.isInteger(n) || n < 1 || n > 100) child.removeAttribute(attr.name);
      } else if (name === 'width' || name === 'height') {
        const n = Number(attr.value);
        if (!Number.isFinite(n) || n < 1 || n > 4096) child.removeAttribute(attr.name);
      } else if (name === 'data-type' && !/^(taskList|taskItem|callout|heading)$/i.test(attr.value)) {
        child.removeAttribute(attr.name);
      } else if (name === 'class') {
        // Restrict class names to safe identifier chars
        const clean = attr.value
          .split(/\s+/)
          .filter((c) => /^(language-[a-z0-9_-]+|callout-[a-z0-9_-]+|nw-[a-z0-9_-]+|task-[a-z0-9_-]+)$/i.test(c))
          .join(' ');
        if (clean) child.setAttribute('class', clean);
        else child.removeAttribute('class');
      }
    }

    if (tag === 'a' && child.getAttribute('target') === '_blank') {
      child.setAttribute('rel', 'noopener noreferrer');
    }

    sanitizeElement(child);
  }
}

export function sanitizeHtml(dirtyHtml: string): string {
  if (!dirtyHtml) return '';
  if (typeof DOMParser === 'undefined') {
    // Fallback for non-DOM environments: escape everything
    return dirtyHtml
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }
  const parser = new DOMParser();
  const doc = parser.parseFromString(dirtyHtml, 'text/html');
  sanitizeElement(doc.body);
  return doc.body.innerHTML;
}

export function stripHtmlToText(html: string): string {
  if (!html) return '';
  if (typeof DOMParser === 'undefined') {
    return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  }
  const clean = sanitizeHtml(html);
  const parser = new DOMParser();
  const doc = parser.parseFromString(clean, 'text/html');
  return (doc.body.textContent ?? '').replace(/\s+/g, ' ').trim();
}
