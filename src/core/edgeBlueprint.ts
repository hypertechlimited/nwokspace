/**
 * @file edgeBlueprint.ts
 * @description Generates downloadable Afno (afno.me) deployment & portability artifacts:
 *  1) Self-contained Portable Offline Backup (.html) embedding sanitized non-secret
 *     workspace state (strictly omitting plaintext private CryptoKeys and locked Docs).
 *  2) Thin Cloudflare Worker + D1 SQL composite (canonical_handle, domain) schema + wrangler.toml.
 */

import { db } from './db';
import { formatCleanHandle, PLATFORM_DOMAIN } from './hybridIdentity';
import { filterByVault } from './vaultScope';

function escapeHtml(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export async function generatePortableHtmlBackup(
  workspaceHandle = `demo@${PLATFORM_DOMAIN}`
): Promise<string> {
  const [allDocs, allEvents, allContacts, allAliases, allDomains, allRuns] =
    await Promise.all([
      db.docs.toArray(),
      db.calendarEvents.toArray(),
      db.contacts.toArray(),
      db.aliases.toArray(),
      db.customDomains.toArray(),
      db.harnessRuns.orderBy('createdAt').reverse().toArray(),
    ]);
  const docs = filterByVault(allDocs);
  const events = filterByVault(allEvents);
  const contacts = filterByVault(allContacts);
  const aliases = filterByVault(allAliases);
  const domains = filterByVault(allDomains);
  const harnessRuns = filterByVault(allRuns);

  const sanitizedSnapshot = {
    app: 'Afno Portable Snapshot',
    version: 1,
    exportedAt: new Date().toISOString(),
    handle: formatCleanHandle(workspaceHandle),
    note: 'Contains non-secret workspace metadata and unlocked doc previews only. Private Vault keys are never exported here.',
    docs: docs.map((d) => ({
      id: d.id,
      title: d.lockMeta ? 'Locked Document' : d.title,
      locked: Boolean(d.lockMeta),
      previewText: d.lockMeta ? '[Passphrase-locked — omitted from portable HTML]' : d.previewText,
      updatedAt: new Date(d.updatedAt).toISOString(),
    })),
    calendar: events,
    contacts: contacts.map((c) => ({
      displayName: c.displayName,
      handle: formatCleanHandle(c.handle),
      fingerprint: c.fingerprint,
      trustLevel: c.trustLevel ?? (c.verified ? 'verified' : 'unverified'),
    })),
    aliases: aliases.map((a) => ({
      address: `${a.aliasHandle}@${a.domain}`,
      kind: a.kind,
      active: a.active,
      label: a.label,
    })),
    customDomains: domains.map((d) => ({ domain: d.domain, verified: d.verified })),
    harnessRuns: harnessRuns.slice(0, 100),
  };

  const jsonSafe = JSON.stringify(sanitizedSnapshot, null, 2).replace(/<\//g, '<\\/');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'" />
  <title>Afno Portable Backup — ${escapeHtml(sanitizedSnapshot.handle)}</title>
  <style>
    :root { --bg:#08090A; --surface:#111214; --border:#23252A; --text:#F4F4F5; --muted:#9A9DA6; --accent:#6366F1; --mono:ui-monospace,SFMono-Regular,Menlo,monospace; --font:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; }
    *{box-sizing:border-box;margin:0;padding:0}
    body{background:var(--bg);color:var(--text);font-family:var(--font);font-size:13.5px;line-height:1.55;padding:28px}
    .wrap{max-width:960px;margin:0 auto}
    h1{font-size:20px;font-weight:600;letter-spacing:-.02em}
    .meta{color:var(--muted);font-family:var(--mono);font-size:12px;margin-top:4px}
    .tabs{display:flex;gap:8px;flex-wrap:wrap;margin:20px 0;border-bottom:1px solid var(--border);padding-bottom:12px}
    button{background:var(--surface);color:var(--muted);border:1px solid var(--border);border-radius:6px;padding:6px 12px;font-size:12.5px;cursor:pointer}
    button.active{background:var(--accent);color:#fff;border-color:var(--accent)}
    .card{background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:16px;margin-bottom:12px}
    .row{padding:10px 0;border-bottom:1px solid var(--border)}
    .row:last-child{border-bottom:none}
    table{width:100%;border-collapse:collapse;font-size:12px;font-family:var(--mono)}
    th,td{padding:7px 10px;border-bottom:1px solid var(--border);text-align:left}
    th{color:var(--muted)}
    .muted{color:var(--muted);font-size:12px}
  </style>
</head>
<body>
  <div class="wrap">
    <h1>Afno Portable Backup</h1>
    <p class="meta">${escapeHtml(sanitizedSnapshot.handle)} · Exported ${escapeHtml(sanitizedSnapshot.exportedAt)}</p>
    <p class="muted" style="margin-top:8px">${escapeHtml(sanitizedSnapshot.note)}</p>
    <div class="tabs" id="tabs"></div>
    <div id="view"></div>
  </div>
  <script type="application/json" id="afno-snapshot">${jsonSafe}</script>
  <script>
    const data = JSON.parse(document.getElementById('afno-snapshot').textContent || '{}');
    const tabs = ['docs','calendar','contacts','aliases','harness'];
    let current = 'docs';
    function mk(tag, cls, text){
      const el = document.createElement(tag);
      if (cls) el.className = cls;
      if (text !== undefined && text !== null) el.textContent = String(text);
      return el;
    }
    function render(){
      const tabBar = document.getElementById('tabs');
      tabBar.replaceChildren();
      tabs.forEach(t => {
        const b = mk('button', current === t ? 'active' : '', t.toUpperCase());
        b.type = 'button';
        b.addEventListener('click', () => { current = t; render(); });
        tabBar.appendChild(b);
      });
      const el = document.getElementById('view');
      el.replaceChildren();
      const card = mk('div', 'card');
      const items = current === 'docs' ? (data.docs || []) :
        current === 'calendar' ? (data.calendar || []) :
        current === 'contacts' ? (data.contacts || []) :
        current === 'aliases' ? (data.aliases || []) : (data.harnessRuns || []);
      if (!items.length) {
        card.appendChild(mk('p', 'muted', 'No entries in this section.'));
      } else {
        items.forEach(item => {
          const row = mk('div', 'row');
          if (current === 'docs') {
            row.appendChild(mk('strong', '', item.title || 'Untitled'));
            row.appendChild(mk('div', 'muted', item.previewText || ''));
          } else if (current === 'calendar') {
            row.appendChild(mk('strong', '', item.title || 'Event'));
            row.appendChild(mk('div', 'muted', (item.date || '') + ' ' + (item.startTime || '')));
          } else if (current === 'contacts') {
            row.appendChild(mk('strong', '', item.displayName || item.handle || ''));
            row.appendChild(mk('div', 'muted', (item.handle || '') + ' · ' + (item.trustLevel || '')));
          } else if (current === 'aliases') {
            row.appendChild(mk('strong', '', item.address || ''));
            row.appendChild(mk('div', 'muted', (item.active ? 'Active' : 'Killed') + ' · ' + (item.label || '')));
          } else {
            row.appendChild(mk('strong', '', item.skill || ''));
            row.appendChild(mk('div', 'muted', 'Tier ' + (item.tier ?? '') + ' · ' + (item.status || '') + ' — ' + (item.summary || '')));
          }
          card.appendChild(row);
        });
      }
      el.appendChild(card);
    }
    render();
  </script>
</body>
</html>`;
}

export function generateCloudflareD1Schema(): string {
  return `-- Afno (afno.me) Cloudflare D1 SQL Schema
-- Composite (canonical_handle, domain) uniqueness blocks dot/case spoofing
-- while allowing custom domains (e.g. hello@naumakirana.com) without touching hello@afno.me.

CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  nostr_pubkey TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL DEFAULT 'user', -- 'user' | 'platform_admin' (never tied to short handles)
  plan TEXT NOT NULL DEFAULT 'free', -- 'free' | 'business' | 'pro'
  outbound_smtp_enabled INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS handles (
  canonical_handle TEXT NOT NULL,
  domain TEXT NOT NULL,
  display_handle TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  kind TEXT NOT NULL DEFAULT 'primary', -- 'primary' | 'short_vip' | 'alias'
  is_active INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (canonical_handle, domain)
);

CREATE TABLE IF NOT EXISTS reserved_handles (
  canonical_handle TEXT NOT NULL,
  domain TEXT NOT NULL,
  reason TEXT NOT NULL, -- 'system' | 'brand' | 'deleted_cooldown' | 'vip'
  reserved_until INTEGER,
  PRIMARY KEY (canonical_handle, domain)
);

CREATE TABLE IF NOT EXISTS custom_domains (
  domain TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  verify_token TEXT NOT NULL,
  verified INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
`;
}

export function generateCloudflareWorker(
  domain = PLATFORM_DOMAIN,
  relayUrl = `wss://relay.${PLATFORM_DOMAIN}`
): string {
  return `/**
 * Afno Thin Edge Worker (${domain})
 * Serves:
 *  - /.well-known/nostr.json (Hybrid dot logic + composite handle/domain lookup)
 *  - /.well-known/webfinger  (Federated acct: discovery)
 *  - Inbound Email Routing   (Dead-alias 550 rejection + zero-access storage hook)
 */

const PLATFORM_DOMAIN = '${domain}';
const RELAY_URL = '${relayUrl}';

function canonicalize(rawLocal) {
  const base = String(rawLocal || '').trim().toLowerCase().split('+')[0];
  return { base, canonical: base.replace(/[._-]/g, '') };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const host = (request.headers.get('Host') || PLATFORM_DOMAIN).split(':')[0].toLowerCase();

    if (url.pathname === '/.well-known/nostr.json') {
      const { base, canonical } = canonicalize(url.searchParams.get('name') || '_');
      const row = await env.AFNO_DB.prepare(
        \`SELECT a.nostr_pubkey FROM handles h
         JOIN accounts a ON a.id = h.account_id
         WHERE h.canonical_handle = ? AND h.domain = ? AND h.is_active = 1\`
      ).bind(canonical, host).first();

      if (!row) {
        return Response.json({ names: {} }, { status: 404 });
      }
      return new Response(
        JSON.stringify({
          names: { [base]: row.nostr_pubkey },
          relays: { [row.nostr_pubkey]: [RELAY_URL] },
        }),
        {
          headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
          },
        }
      );
    }

    if (url.pathname === '/.well-known/webfinger') {
      const resource = url.searchParams.get('resource') || '';
      const clean = resource.replace(/^acct:/i, '').toLowerCase();
      const [local, resDomain] = clean.split('@');
      if (!local || !resDomain) return new Response('Bad Request', { status: 400 });
      const { base, canonical } = canonicalize(local);
      const row = await env.AFNO_DB.prepare(
        \`SELECT display_handle FROM handles WHERE canonical_handle = ? AND domain = ? AND is_active = 1\`
      ).bind(canonical, resDomain).first();
      if (!row) return new Response('Not Found', { status: 404 });
      return Response.json({
        subject: \`acct:\${base}@\${resDomain}\`,
        links: [
          { rel: 'self', type: 'application/json', href: \`https://\${resDomain}/.well-known/nostr.json?name=\${encodeURIComponent(base)}\` },
        ],
      });
    }

    return env.ASSETS.fetch(request);
  },

  async email(message, env) {
    const [rawLocal, rawDomain] = message.to.toLowerCase().split('@');
    const [base, ...tagParts] = rawLocal.split('+');
    const canonical = base.replace(/[._-]/g, '');
    const autoTag = tagParts.join('+');

    const row = await env.AFNO_DB.prepare(
      \`SELECT h.account_id, h.is_active, a.nostr_pubkey
       FROM handles h JOIN accounts a ON a.id = h.account_id
       WHERE h.canonical_handle = ? AND h.domain = ?\`
    ).bind(canonical, rawDomain).first();

    if (!row) return message.setReject('Unknown address');
    if (row.is_active !== 1) return message.setReject('Alias disabled by owner');

    // Note: Plug in your Zero-Access encryption step (seal to row.nostr_pubkey) before storing!
    const key = \`inbox:\${row.account_id}:\${Date.now()}\`;
    await env.AFNO_INBOX_KV.put(key, JSON.stringify({
      protocol: 'smtp',
      from: message.from,
      to: message.to,
      autoTag,
      receivedAt: Date.now(),
    }));
  },
};
`;
}

export function generateWranglerToml(domain = PLATFORM_DOMAIN): string {
  return `name = "afno-edge"
main = "worker.js"
compatibility_date = "2026-01-01"

[vars]
AFNO_DOMAIN = "${domain}"

[[d1_databases]]
binding = "AFNO_DB"
database_name = "afno_identity"
database_id = "REPLACE_WITH_YOUR_D1_ID"

[[kv_namespaces]]
binding = "AFNO_INBOX_KV"
id = "REPLACE_WITH_YOUR_KV_ID"
`;
}
