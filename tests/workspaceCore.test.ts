import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeFingerprint,
  decryptFileBuffer,
  decryptSnapshot,
  encryptFileBuffer,
  encryptSnapshot,
  generateIdentityKeySuite,
  safeEqual,
  sealSenderEnvelope,
  unsealSenderEnvelope,
} from '../src/core/crypto.ts';
import {
  collectDueReminders,
  expandEventsInRange,
  formatIcsRrule,
  parseIcsRrule,
} from '../src/core/calendarRecurrence.ts';
import { isSafeUrl, sanitizeHtml, stripHtmlToText } from '../src/core/htmlSanitizer.ts';
import {
  DEFAULT_VAULT_ID,
  belongsToVault,
  filterByVault,
  getActiveVaultId,
  setActiveVaultId,
  withVaultScope,
} from '../src/core/vaultScope.ts';
import { computeLineDiff, markdownToHtml } from '../src/modules/docs/docMarkdown.ts';
import type { CalendarEventRecord } from '../src/core/types.ts';

test('crypto: safeEqual constant-time comparison', () => {
  assert.equal(safeEqual('afno-token-123', 'afno-token-123'), true);
  assert.equal(safeEqual('afno-token-123', 'afno-token-124'), false);
  assert.equal(safeEqual('short', 'longer'), false);
});

test('crypto: identity keypair generation, fingerprint, and E2EE envelope seal/open', async () => {
  const alice = await generateIdentityKeySuite();
  const bob = await generateIdentityKeySuite();

  assert.match(alice.fingerprint, /^[0-9A-F]{4}( [0-9A-F]{4}){3}$/);
  assert.equal(await computeFingerprint(alice.signingPublicJwk), alice.fingerprint);
  assert.equal(alice.signingKeyPair.privateKey.extractable, false);

  const sealed = await sealSenderEnvelope({
    threadId: 'thread-1',
    senderHandle: 'alice@afno.me',
    senderFingerprint: alice.fingerprint,
    senderKeySuite: alice.keySuite,
    senderSigningPrivateKey: alice.signingKeyPair.privateKey,
    senderSigningPublicJwk: alice.signingPublicJwk,
    recipientHandle: 'bob@afno.me',
    recipientExchangePublicJwk: bob.exchangePublicJwk,
    recipientKeySuite: bob.keySuite,
    subject: 'Vault Test',
    body: 'End-to-end encrypted body.',
  });

  const opened = await unsealSenderEnvelope(
    sealed.envelope,
    bob.exchangeKeyPair.privateKey,
    bob.keySuite
  );

  assert.equal(opened.signatureVerified, true);
  assert.equal(opened.payload.subject, 'Vault Test');
  assert.equal(opened.payload.body, 'End-to-end encrypted body.');

  // Tamper ciphertext rejection
  const tampered = {
    ...sealed.envelope,
    ciphertextB64: sealed.envelope.ciphertextB64.slice(0, -4) + 'AAAA',
  };
  await assert.rejects(() =>
    unsealSenderEnvelope(tampered, bob.exchangeKeyPair.privateKey, bob.keySuite)
  );
});

test('crypto: Drive file AES-256-GCM AAD enforcement and snapshot encryption', async () => {
  const raw = new TextEncoder().encode('Confidential Afno Drive payload').buffer;
  const enc = await encryptFileBuffer(raw, 'file-1', 'secret.txt');
  const dec = await decryptFileBuffer(enc.ciphertext, enc.ivB64, enc.fileKeyB64, 'file-1', 'secret.txt');
  assert.equal(new TextDecoder().decode(dec), 'Confidential Afno Drive payload');

  // Swapping filename breaks AAD verification
  await assert.rejects(() =>
    decryptFileBuffer(enc.ciphertext, enc.ivB64, enc.fileKeyB64, 'file-1', 'other.txt')
  );

  // Snapshot round-trip using pre-derived 256-bit key material
  const keyBytes = globalThis.crypto.getRandomValues(new Uint8Array(32)).buffer;
  const snap = await encryptSnapshot(
    { handle: 'personal@afno.me', count: 3 },
    'passphrase-unused-when-keyMaterial',
    { contacts: 1, messages: 1, docs: 1, driveNodes: 0, devices: 1 },
    { saltB64: 'c2FsdA==', keyBytes, kdfAlgo: 'pbkdf2' }
  );
  const restored = await decryptSnapshot<{ handle: string; count: number }>(
    snap,
    'passphrase-unused-when-keyMaterial',
    keyBytes
  );
  assert.deepEqual(restored, { handle: 'personal@afno.me', count: 3 });

  const wrongKey = globalThis.crypto.getRandomValues(new Uint8Array(32)).buffer;
  await assert.rejects(() => decryptSnapshot(snap, 'wrong', wrongKey));
});

test('htmlSanitizer: URL allowlist blocks dangerous schemes and sanitizes unsafe markup', () => {
  assert.equal(isSafeUrl('https://afno.me/docs'), true);
  assert.equal(isSafeUrl('http://localhost:3000'), true);
  assert.equal(isSafeUrl('mailto:team@afno.me'), true);
  assert.equal(isSafeUrl('#heading-1'), true);
  assert.equal(isSafeUrl('/vault'), true);
  assert.equal(isSafeUrl('data:image/png;base64,iVBORw0KGgo=', true), true);

  assert.equal(isSafeUrl('javascript:alert(1)'), false);
  assert.equal(isSafeUrl('  java\nscript:alert(1) '), false);
  assert.equal(isSafeUrl('vbscript:msgbox(1)'), false);
  assert.equal(isSafeUrl('data:text/html,<script>alert(1)</script>', true), false);
  assert.equal(isSafeUrl(''), false);

  const sanitized = sanitizeHtml('<img src="x" onerror="alert(1)">');
  assert.equal(sanitized.includes('<img'), false);
  assert.equal(stripHtmlToText('<p>Hello <b>Afno</b></p>'), 'Hello Afno');
});

test('calendarRecurrence: recurring event expansion, RRULE round-trip, and reminder window', () => {
  const weeklyMeeting: CalendarEventRecord = {
    id: 'ev-1',
    title: 'Security Review',
    date: '2026-03-02',
    startTime: '10:00',
    endTime: '10:45',
    allDay: false,
    recurrence: 'weekly',
    recurrenceUntil: '2026-03-23',
    reminderMinutes: 10,
    createdAt: 1,
    updatedAt: 1,
  };

  const expanded = expandEventsInRange([weeklyMeeting], '2026-03-01', '2026-03-31');
  assert.deepEqual(
    expanded.map((x) => x.occurrenceDate),
    ['2026-03-02', '2026-03-09', '2026-03-16', '2026-03-23']
  );
  assert.equal(expanded[0].isRecurringInstance, false);
  assert.equal(expanded[1].isRecurringInstance, true);

  const rrule = formatIcsRrule(weeklyMeeting);
  assert.equal(rrule, 'RRULE:FREQ=WEEKLY;UNTIL=20260323T235959Z');
  assert.deepEqual(parseIcsRrule(rrule!), {
    recurrence: 'weekly',
    recurrenceUntil: '2026-03-23',
  });
  assert.deepEqual(parseIcsRrule('SUMMARY:Single Event'), { recurrence: 'none' });

  // Reminder trigger check: 09:52 local time is 2 min after 09:50 trigger (10m before 10:00)
  const triggerCheckMs = new Date(2026, 2, 9, 9, 52, 0, 0).getTime();
  const due = collectDueReminders([weeklyMeeting], triggerCheckMs);
  assert.equal(due.length, 1);
  assert.equal(due[0].occurrenceDate, '2026-03-09');
});

test('docMarkdown: markdown conversion escapes scripts and computeLineDiff detects edits', () => {
  const md = [
    '# Sprint Plan',
    '',
    '- [x] Isolate vaults',
    '- [ ] Ship release with **encryption** and `SHA-256`',
    '',
    '[Afno](https://afno.me)',
    '',
    '<script>alert(1)</script>',
  ].join('\n');

  const html = markdownToHtml(md);
  assert.match(html, /<h1>Sprint Plan<\/h1>/);
  assert.match(html, /data-checked="true"/);
  assert.match(html, /<strong>encryption<\/strong>/);
  assert.match(html, /<code>SHA-256<\/code>/);
  assert.match(html, /href="https:\/\/afno\.me"/);
  assert.equal(html.includes('<script>'), false);
  assert.equal(html.includes('&lt;script&gt;'), true);

  const diff = computeLineDiff('alpha\nbeta\ngamma', 'alpha\nbeta updated\ngamma\ndelta');
  assert.deepEqual(
    diff.map((d) => [d.kind, d.text]),
    [
      ['same', 'alpha'],
      ['remove', 'beta'],
      ['add', 'beta updated'],
      ['same', 'gamma'],
      ['add', 'delta'],
    ]
  );
});

test('vaultScope: isolates Personal, Work, and legacy primary records cleanly', () => {
  setActiveVaultId(null);
  assert.equal(getActiveVaultId(), DEFAULT_VAULT_ID);

  const records = [
    { id: 'legacy-1' },
    { id: 'personal-1', vaultId: 'primary' },
    { id: 'work-1', vaultId: 'vault-work' },
  ];

  assert.equal(belongsToVault(records[0], 'primary'), true);
  assert.equal(belongsToVault(records[0], 'vault-work'), false);

  setActiveVaultId('vault-work');
  assert.equal(getActiveVaultId(), 'vault-work');
  assert.deepEqual(
    filterByVault(records).map((r) => r.id),
    ['work-1']
  );

  const stamped = withVaultScope<{ id: string; vaultId?: string }>({ id: 'new-work' });
  assert.equal(stamped.vaultId, 'vault-work');

  setActiveVaultId('primary');
  assert.deepEqual(
    filterByVault(records).map((r) => r.id),
    ['legacy-1', 'personal-1']
  );
});
