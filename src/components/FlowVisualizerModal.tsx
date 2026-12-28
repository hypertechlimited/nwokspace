import React, { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { IconButton, ModalFrame } from './ui/primitives';

interface FlowVisualizerModalProps {
  open: boolean;
  onClose: () => void;
}

interface FlowStep {
  title: string;
  desc: string;
  outcome: 'ok' | 'blocked' | 'info';
  label: string;
}

interface Scenario {
  id: string;
  title: string;
  steps: FlowStep[];
  hackerView: string;
  vaultView: string;
}

const SCENARIOS: Scenario[] = [
  {
    id: 'e2ee',
    title: 'Two Connected Contacts',
    steps: [
      { title: '1. Sender Vault', desc: 'Signs plaintext with ECDSA and seals with ECDH-derived AES-256-GCM key.', outcome: 'ok', label: 'Browser E2EE' },
      { title: '2. Blind Channel', desc: 'Targets anonymous ch_8b4e19c0 instead of handle names.', outcome: 'info', label: 'Zero Metadata' },
      { title: '3. Relay Transit', desc: 'Sees only random channel ID and fixed-bucket ciphertext.', outcome: 'ok', label: 'Blind Relay' },
      { title: '4. Allowlist Check', desc: 'Receiver verifies signature and drops non-connected senders.', outcome: 'ok', label: 'Verified' },
      { title: '5. Primary Inbox', desc: 'Unlocks locally with mutual Safety Code confirmation.', outcome: 'ok', label: 'nostr · E2EE' },
    ],
    hackerView: `{
  "channel": "ch_8b4e19c07f3a21d9",
  "iv": "x9K2pLm8qR1vN4wZ",
  "ciphertext": "[AES-256-GCM padded bytes]",
  "from": "HIDDEN",
  "to": "HIDDEN"
}`,
    vaultView: `{
  "protocol": "nostr · E2EE",
  "from": "kiran.thapa@afno.me",
  "signature": "VERIFIED",
  "safetyCode": "4821 9034 1172 6640 ...",
  "body": "Send 20 sacks tomorrow morning."
}`,
  },
  {
    id: 'smtp',
    title: 'Bank / Gmail Mail',
    steps: [
      { title: '1. External SMTP', desc: 'Bank delivers mail to nkp+bills@afno.me over TLS.', outcome: 'info', label: 'SMTP In' },
      { title: '2. Handle Lookup', desc: 'Strips +bills tag, resolves canonical "nkp" on afno.me.', outcome: 'info', label: 'Tag: +bills' },
      { title: '3. RAM Anti-Spam', desc: 'Checks SPF/DKIM/DMARC and spam score in memory only.', outcome: 'ok', label: 'Checks Pass' },
      { title: '4. Zero-Access Seal', desc: 'Encrypts body immediately to public key and wipes RAM.', outcome: 'ok', label: 'Sealed' },
      { title: '5. Afno Inbox', desc: 'Unlocks locally, labeled +bills, ready for Calendar, Docs, or plugins.', outcome: 'ok', label: 'smtp · Zero-Access' },
    ],
    hackerView: `{
  "envelope_from": "alerts@bank.example",
  "envelope_to": "nkp+bills@afno.me",
  "stored_body": "v1:AES-GCM:[encrypted blob]"
}`,
    vaultView: `{
  "protocol": "smtp · Zero-Access",
  "autoTag": "+bills",
  "body": "Payment received: NPR 14,500."
}`,
  },
  {
    id: 'spam',
    title: 'Killed-Alias Defense',
    steps: [
      { title: '1. Spammer Bot', desc: 'Targets leaked signup alias shop.7x4q@afno.me.', outcome: 'info', label: 'Bulk Mail' },
      { title: '2. Alias Lookup', desc: 'Edge checks SQL handles: is_active = 0 (killed).', outcome: 'blocked', label: 'Disabled' },
      { title: '3. SMTP 550 Drop', desc: 'Rejects before reading message body or writing disk.', outcome: 'blocked', label: '550 Rejected' },
      { title: '4. Outbound Guard', desc: 'Unverified free accounts cannot send bulk SMTP.', outcome: 'ok', label: 'IP Protected' },
      { title: '5. Clean Inbox', desc: 'Zero junk arrives and leak source is identified.', outcome: 'ok', label: '0 Spam' },
    ],
    hackerView: `SMTP 550 5.1.1 <shop.7x4q@afno.me>: Alias disabled by owner.
Bytes written to disk: 0.`,
    vaultView: `Inbox status: Clean.
Disabled alias "shop.7x4q@afno.me" blocked delivery at the edge.`,
  },
  {
    id: 'byod',
    title: 'Custom Domain (BYOD)',
    steps: [
      { title: '1. DNS Verify', desc: 'TXT _afno-verify confirms domain ownership.', outcome: 'info', label: 'TXT Check' },
      { title: '2. Composite Key', desc: "('hello','naumakirana.com') stays separate from 'hello@afno.me'.", outcome: 'ok', label: 'Scoped Admin' },
      { title: '3. Unified Inbox', desc: 'nkp@afno.me and hello@naumakirana.com share one Vault.', outcome: 'ok', label: 'Merged' },
      { title: '4. Branded Shares', desc: 'Encrypted #fragment links work on your domain.', outcome: 'ok', label: 'Auto-HTTPS' },
      { title: '5. Exit Anytime', desc: 'Export data + repoint DNS with zero lock-in.', outcome: 'ok', label: 'Portable' },
    ],
    hackerView: `Host: naumakirana.com
/.well-known/nostr.json?name=hello -> NKP public key
Reserved platform hello@afno.me remains untouched.`,
    vaultView: `Account role: user (Workspace Owner)
Linked: nkp@afno.me + hello@naumakirana.com`,
  },
  {
    id: 'harness',
    title: 'Agent Harness Plugin',
    steps: [
      { title: '1. Plugin Opt-In', desc: 'User enables Afno Harness from the Plugins marketplace.', outcome: 'info', label: 'Disabled Default' },
      { title: '2. Tier 1 Read', desc: 'Audits local Docs, Contacts trust states, and workspace stats.', outcome: 'ok', label: 'Auto' },
      { title: '3. Tier 2 Draft', desc: 'Saves a weekly digest note locally inside Docs.', outcome: 'ok', label: 'Sandbox' },
      { title: '4. Tier 3 Gate', desc: 'Destructive action pauses for explicit human approval.', outcome: 'blocked', label: 'Paused' },
      { title: '5. Audit Ledger', desc: 'Appends outcome permanently to harnessRuns in IndexedDB.', outcome: 'ok', label: 'Audited' },
    ],
    hackerView: `// 100% local execution.
// Cloud servers see zero Docs, zero Contacts, zero prompts.`,
    vaultView: `[Tier 1] Contact Trust Audit -> OK
[Tier 2] Drafted "Digest" Doc -> OK
[Tier 3] Purge Trash -> Waiting for human click`,
  },
];

export const FlowVisualizerModal: React.FC<FlowVisualizerModalProps> = ({ open, onClose }) => {
  const [selectedId, setSelectedId] = useState('e2ee');
  const [activeStep, setActiveStep] = useState(-1);
  const timersRef = useRef<number[]>([]);

  const scenario = SCENARIOS.find((s) => s.id === selectedId) ?? SCENARIOS[0];

  useEffect(() => {
    timersRef.current.forEach((id) => window.clearTimeout(id));
    timersRef.current = [];
    if (!open) return;

    setActiveStep(0);
    scenario.steps.forEach((_, idx) => {
      if (idx === 0) return;
      const t = window.setTimeout(() => setActiveStep(idx), idx * 320);
      timersRef.current.push(t);
    });
    return () => {
      timersRef.current.forEach((id) => window.clearTimeout(id));
      timersRef.current = [];
    };
  }, [open, selectedId, scenario.steps]);

  return (
    <ModalFrame
      open={open}
      onClose={onClose}
      ariaLabel="How Afno works"
      maxWidthClass="max-w-4xl"
    >
      <div className="p-5">
        <div className="flex items-center justify-between gap-2 pb-4">
          <div>
            <h3 className="text-[15px] font-semibold">How Afno works</h3>
            <p className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
              Select a scenario to compare what a server or attacker sees against your local Vault.
            </p>
          </div>
          <IconButton size="xs" onClick={onClose} aria-label="Close visualizer">
            <X className="h-4 w-4" strokeWidth={1.5} />
          </IconButton>
        </div>

        <div className="flex flex-wrap gap-1.5 pb-4">
          {SCENARIOS.map((sc) => {
            const active = sc.id === selectedId;
            return (
              <button
                key={sc.id}
                type="button"
                onClick={() => setSelectedId(sc.id)}
                className="rounded-[6px] border px-2.5 py-1.5 text-[12px] font-medium transition-colors"
                style={{
                  borderColor: active ? 'var(--accent)' : 'var(--border-hairline)',
                  backgroundColor: active ? 'var(--bg-active)' : 'var(--bg-rail)',
                  color: active ? 'var(--text-primary)' : 'var(--text-muted)',
                }}
              >
                {sc.title}
              </button>
            );
          })}
        </div>

        <div className="grid gap-2.5 sm:grid-cols-5">
          {scenario.steps.map((st, idx) => {
            const reached = idx <= activeStep;
            const color =
              st.outcome === 'blocked'
                ? 'var(--semantic-err)'
                : st.outcome === 'ok'
                  ? 'var(--semantic-ok)'
                  : 'var(--accent)';
            return (
              <div
                key={st.title}
                className="rounded-[6px] border p-3 transition-opacity duration-200"
                style={{
                  opacity: reached ? 1 : 0.4,
                  borderColor: idx === activeStep ? color : 'var(--border-hairline)',
                  backgroundColor: 'var(--bg-rail)',
                }}
              >
                <p className="font-mono-tabular text-[10.5px]" style={{ color }}>
                  {st.label}
                </p>
                <p className="mt-1 text-[12px] font-semibold">{st.title}</p>
                <p className="mt-1 text-[11px] leading-snug" style={{ color: 'var(--text-muted)' }}>
                  {st.desc}
                </p>
              </div>
            );
          })}
        </div>

        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <div
            className="rounded-[6px] border p-3.5"
            style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-canvas)' }}
          >
            <p className="text-[11.5px] font-medium" style={{ color: 'var(--semantic-warn)' }}>
              Server / attacker view
            </p>
            <pre className="font-mono-tabular mt-2 whitespace-pre-wrap break-words text-[11px]" style={{ color: 'var(--text-muted)' }}>
              {scenario.hackerView}
            </pre>
          </div>
          <div
            className="rounded-[6px] border p-3.5"
            style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-canvas)' }}
          >
            <p className="text-[11.5px] font-medium" style={{ color: 'var(--semantic-ok)' }}>
              Your Vault view (local)
            </p>
            <pre className="font-mono-tabular mt-2 whitespace-pre-wrap break-words text-[11px]" style={{ color: 'var(--text-primary)' }}>
              {scenario.vaultView}
            </pre>
          </div>
        </div>
      </div>
    </ModalFrame>
  );
};
