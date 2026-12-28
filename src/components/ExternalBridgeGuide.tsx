import React, { useState } from 'react';
import { Copy, ExternalLink, Server, ShieldCheck } from 'lucide-react';
import { probeExternalBridge } from '../core/byoServer';
import { Button, Input, SegmentedControl } from './ui/primitives';

type BridgeProvider = 'stalwart' | 'proton' | 'fastmail' | 'nextcloud';

interface BridgeSpec {
  id: BridgeProvider;
  label: string;
  protocols: string;
  trustModel: string;
  summary: string;
  steps: string[];
  configSnippet: string;
}

const BRIDGE_SPECS: BridgeSpec[] = [
  {
    id: 'stalwart',
    label: 'Stalwart',
    protocols: 'IMAP · SMTP · JMAP · CalDAV',
    trustModel: 'Self-hosted TLS (Zero-Access optional with OpenPGP)',
    summary:
      'All-in-one Rust mail & CalDAV server designed for custom domains (BYOD). Pairs cleanly with your Afno custom domain MX records.',
    steps: [
      'Deploy Stalwart on your VPS or home server with TLS certificates for mail.yourdomain.com.',
      'Point your domain MX, SPF, DKIM, and DMARC records to your Stalwart host.',
      'Enable JMAP + CalDAV so external clients sync alongside Afno .ics exports.',
      'Never paste your SMTP password into browser localStorage — keep credentials in your OS keychain or edge proxy.',
    ],
    configSnippet: `# Stalwart DNS & Bridge Checklist
MX   @               10 mail.yourdomain.com.
TXT  @               "v=spf1 mx -all"
TXT  _dmarc          "v=DMARC1; p=quarantine; rua=mailto:dmarc@yourdomain.com"
CALDAV endpoint:     https://mail.yourdomain.com/dav/cal/
JMAP endpoint:       https://mail.yourdomain.com/jmap/session`,
  },
  {
    id: 'proton',
    label: 'Proton Bridge',
    protocols: 'IMAP (127.0.0.1:1143) · SMTP (127.0.0.1:1025)',
    trustModel: 'Zero-Access at rest on Proton, decrypted locally on device',
    summary:
      'Runs strictly on localhost to expose standard IMAP/SMTP sockets without putting plaintext mail on the wire.',
    steps: [
      'Install Proton Mail Bridge on desktop and sign in with your Proton account.',
      'Connect your desktop mail client to 127.0.0.1:1143 (IMAP) and 127.0.0.1:1025 (SMTP).',
      'Use Afno Inbox for true client-side P2P sealed envelopes and export .ics from Calendar for Proton Calendar import.',
    ],
    configSnippet: `# Localhost Bridge Ports
IMAP host: 127.0.0.1   port: 1143  (STARTTLS)
SMTP host: 127.0.0.1   port: 1025  (STARTTLS)
Note: Browsers cannot open raw TCP sockets directly; keep Bridge local.`,
  },
  {
    id: 'fastmail',
    label: 'Fastmail',
    protocols: 'IMAP · SMTP · JMAP · CalDAV',
    trustModel: 'Standard TLS transport (provider can scan unencrypted mail)',
    summary:
      'Fast standards-based mail and CalDAV with masked email aliases similar to Afno disposable kill-switch aliases.',
    steps: [
      'Create an app-specific password for IMAP/CalDAV instead of your primary account password.',
      'Export Afno Calendar (.ics) and subscribe/import inside Fastmail Calendar settings.',
      'Pair Fastmail Masked Email or your Afno +tag aliases for newsletter/shopping isolation.',
    ],
    configSnippet: `# Fastmail Standards Endpoints
IMAP:   imap.fastmail.com:993 (SSL/TLS)
SMTP:   smtp.fastmail.com:465 (SSL/TLS)
CalDAV: https://caldav.fastmail.com/dav/calendars/user/<email>/`,
  },
  {
    id: 'nextcloud',
    label: 'Nextcloud / Radicale',
    protocols: 'CalDAV · CardDAV · WebDAV',
    trustModel: 'Self-hosted under your own infrastructure',
    summary:
      'Lightweight calendar and contact synchronization for users who want automatic cross-device sync outside QR pairing.',
    steps: [
      'Run Radicale (tiny Python CalDAV/CardDAV server) or Nextcloud behind Caddy HTTPS.',
      'Import Afno Calendar .ics files (including recurring RRULE events) directly into your collection.',
      'Import exported vCard contacts from Afno Contacts for mobile address book sync.',
    ],
    configSnippet: `# Radicale minimal config (~/.config/radicale/config)
[server]
hosts = 127.0.0.1:5232
[auth]
type = htpasswd
htpasswd_filename = /etc/radicale/users`,
  },
];

interface ExternalBridgeGuideProps {
  onNotify: (msg: string, tone?: 'neutral' | 'ok' | 'warn' | 'err') => void;
}

export const ExternalBridgeGuide: React.FC<ExternalBridgeGuideProps> = ({ onNotify }) => {
  const [provider, setProvider] = useState<BridgeProvider>('stalwart');
  const [probeUrl, setProbeUrl] = useState('https://caldav.fastmail.com/.well-known/caldav');
  const [probing, setProbing] = useState(false);
  const [probeResult, setProbeResult] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  const spec = BRIDGE_SPECS.find((s) => s.id === provider) ?? BRIDGE_SPECS[0];

  const handleProbe = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!probeUrl.trim()) return;
    setProbing(true);
    setProbeResult(null);
    try {
      const res = await probeExternalBridge('', probeUrl.trim());
      if (res.ok) {
        const meta = [
          `HTTP ${res.status}`,
          res.latencyMs ? `${res.latencyMs}ms` : null,
          res.davHeader ? `DAV: ${res.davHeader}` : null,
          res.allowHeader ? `Allow: ${res.allowHeader}` : null,
        ]
          .filter(Boolean)
          .join(' · ');
        setProbeResult({ ok: true, message: meta });
      } else {
        setProbeResult({ ok: false, message: res.error || 'Endpoint probe failed.' });
      }
    } catch {
      setProbeResult({ ok: false, message: 'Bridge probe service unavailable.' });
    } finally {
      setProbing(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-[12.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
            Honest interoperability boundary
          </p>
          <p className="mt-1 text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
            Browsers cannot open raw TCP IMAP/SMTP sockets directly. Rather than storing mail passwords in the
            browser, pair Afno with standards-compliant bridges using `.ics` calendar exchange and your BYO
            domain records.
          </p>
        </div>
      </div>

      <SegmentedControl<BridgeProvider>
        ariaLabel="Select external bridge provider"
        value={provider}
        onChange={setProvider}
        options={BRIDGE_SPECS.map((s) => ({ value: s.id, label: s.label }))}
      />

      <div
        className="nw-card-subtle rounded-[6px] border p-4 space-y-3"
        style={{ borderColor: 'var(--border-hairline)' }}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Server className="h-3.5 w-3.5" strokeWidth={1.5} style={{ color: 'var(--accent)' }} />
            <span className="text-[13px] font-semibold">{spec.label}</span>
          </div>
          <span className="font-mono-tabular text-[11px]" style={{ color: 'var(--text-faint)' }}>
            {spec.protocols}
          </span>
        </div>

        <p className="flex items-center gap-1.5 text-[11.5px]" style={{ color: 'var(--semantic-ok)' }}>
          <ShieldCheck className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} />
          <span>{spec.trustModel}</span>
        </p>

        <p className="text-xs leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
          {spec.summary}
        </p>

        <ol className="list-decimal space-y-1.5 pl-4 text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
          {spec.steps.map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ol>

        <div className="pt-1">
          <div className="mb-1.5 flex items-center justify-between">
            <span className="text-[11px]" style={{ color: 'var(--text-faint)' }}>
              Configuration template
            </span>
            <Button
              variant="secondary"
              size="xs"
              onClick={() => {
                void navigator.clipboard.writeText(spec.configSnippet);
                onNotify(`Copied ${spec.label} bridge checklist.`, 'ok');
              }}
            >
              <Copy className="h-3 w-3" strokeWidth={1.5} />
              Copy Snippet
            </Button>
          </div>
          <pre
            className="font-mono-tabular overflow-x-auto rounded-[6px] border p-3 text-[11px] leading-relaxed"
            style={{
              borderColor: 'var(--border-hairline)',
              backgroundColor: 'var(--bg-canvas)',
              color: 'var(--text-secondary)',
            }}
          >
            {spec.configSnippet}
          </pre>
        </div>

        <form
          onSubmit={(e) => void handleProbe(e)}
          className="space-y-2 border-t pt-3"
          style={{ borderColor: 'var(--border-hairline)' }}
        >
          <p className="text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>
            Verify HTTPS CalDAV / JMAP endpoint (SSRF-protected probe)
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              mono
              value={probeUrl}
              onChange={(e) => setProbeUrl(e.target.value)}
              placeholder="https://mail.yourdomain.com/.well-known/caldav"
              className="h-[32px] min-w-0 w-full text-xs sm:min-w-[200px] sm:flex-1"
            />
            <Button type="submit" variant="secondary" size="xs" disabled={probing || !probeUrl.trim()}>
              {probing ? 'Probing…' : 'Test Bridge'}
            </Button>
          </div>
          {probeResult && (
            <p
              className="font-mono-tabular text-[11px]"
              style={{ color: probeResult.ok ? 'var(--semantic-ok)' : 'var(--semantic-err)' }}
            >
              {probeResult.message}
            </p>
          )}
        </form>

        <p className="flex items-center gap-1.5 text-[11px]" style={{ color: 'var(--text-faint)' }}>
          <ExternalLink className="h-3 w-3 shrink-0" strokeWidth={1.5} />
          <span>Tip: Export your Afno Calendar as `.ics` to include recurring RRULE events in any provider above.</span>
        </p>
      </div>
    </div>
  );
};
