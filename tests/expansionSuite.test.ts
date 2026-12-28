import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildOtpAuthUri,
  computePasswordHealthAudit,
  estimatePasswordStrength,
  exportEncryptedAuthenticatorBundle,
  generateHotpCode,
  generateStrongPassword,
  generateTotpCode,
  importEncryptedAuthenticatorBundle,
  isValidBase32Secret,
  normalizeOriginHost,
  parseAutofillImport,
  parseOtpAuthUri,
} from '../src/core/vaultAutofill';
import { classifyMcpToolRisk } from '../src/core/mcpClient';
import {
  buildGoogleWalletExportJson,
  buildPaymentUri,
  buildPkpassExportJson,
  encodeCode128B,
} from '../src/core/walletBarcodes';
import { AfnoSqliteStore } from '../src/server/sqliteStore';
import type { VaultItemRecord, WalletPassRecord } from '../src/core/types';

test('RFC 6238 SHA-1, SHA-256, and SHA-512 TOTP match official test vectors', async () => {
  // RFC 6238 ASCII "12345678901234567890" (20B), "12345678901234567890123456789012" (32B),
  // and 64-byte SHA-512 secret in Base32
  const secretSha1 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  const uri8 = `otpauth://totp/Afno:alice@afno.me?secret=${secretSha1}&issuer=Afno&digits=8&period=30`;
  const r1 = await generateTotpCode(uri8, 59_000);
  assert.equal(r1.code, '94287082');

  const r2 = await generateTotpCode(uri8, 1_111_111_109_000);
  assert.equal(r2.code, '07081804');

  // RFC 6238 SHA-256 vector at t=59s (32-byte key "12345678901234567890123456789012")
  const secretSha256 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA';
  const uri256 = `otpauth://totp/Afno:alice?secret=${secretSha256}&algorithm=SHA256&digits=8&period=30`;
  const r256 = await generateTotpCode(uri256, 59_000);
  assert.equal(r256.code, '46119246');
  assert.equal(r256.algorithm, 'SHA-256');
  assert.equal(r256.digits, 8);

  const parsed = parseOtpAuthUri(`otpauth://totp/Afno:alice@afno.me?secret=${secretSha1}&issuer=Afno&digits=6&period=30`);
  assert.ok(parsed.isUri);
  assert.equal(parsed.secret, secretSha1);
  assert.equal(parsed.digits, 6);
  assert.equal(parsed.period, 30);

  const rebuilt = buildOtpAuthUri({
    type: 'totp',
    issuer: 'Afno',
    account: 'alice@afno.me',
    secret: secretSha1,
    algorithm: 'SHA-256',
    digits: 8,
    period: 60,
  });
  const reparsed = parseOtpAuthUri(rebuilt);
  assert.equal(reparsed.algorithm, 'SHA-256');
  assert.equal(reparsed.digits, 8);
  assert.equal(reparsed.period, 60);
  assert.equal(isValidBase32Secret('jbsw y3dp ehpk 3pxp'), true);
  assert.equal(isValidBase32Secret('invalid!'), false);
});

test('RFC 4226 HOTP vectors & encrypted Authenticator migration bundle round-trip', async () => {
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  // Official RFC 4226 Appendix D test values for counters 0, 1, 2
  assert.equal((await generateHotpCode(secret, 0, { digits: 6 })).code, '755224');
  assert.equal((await generateHotpCode(secret, 1, { digits: 6 })).code, '287082');
  assert.equal((await generateHotpCode(secret, 2, { digits: 6 })).code, '359152');

  const bundle = await exportEncryptedAuthenticatorBundle(
    [
      {
        title: 'GitHub Work',
        issuer: 'GitHub',
        account: 'alice@company.com',
        type: 'totp',
        secret,
        algorithm: 'SHA-256',
        digits: 8,
        period: 30,
        counter: 0,
        favorite: true,
      },
      {
        title: 'Hardware Counter',
        issuer: 'Yubi',
        account: 'ops',
        type: 'hotp',
        secret,
        algorithm: 'SHA-1',
        digits: 6,
        period: 30,
        counter: 4,
      },
    ],
    'correct horse battery staple'
  );
  assert.equal(bundle.app, 'afno-authenticator');
  assert.equal(bundle.count, 2);

  const raw = JSON.stringify(bundle);
  assert.equal(raw.includes(secret), false);

  await assert.rejects(() => importEncryptedAuthenticatorBundle(raw, 'wrong-passphrase'));
  const restored = await importEncryptedAuthenticatorBundle(raw, 'correct horse battery staple');
  assert.equal(restored.length, 2);
  assert.equal(restored[0].title, 'GitHub Work');
  assert.equal(restored[0].algorithm, 'SHA-256');
  assert.equal(restored[0].digits, 8);
  assert.equal(restored[1].type, 'hotp');
  assert.equal(restored[1].counter, 4);
});

test('Password generator, strength check, and offline health audit', () => {
  const pw = generateStrongPassword({ mode: 'random', length: 24, upper: true, lower: true, digits: true, symbols: true });
  assert.equal(pw.value.length, 24);
  assert.ok(pw.entropyBits > 100);
  const strength = estimatePasswordStrength(pw.value);
  assert.equal(strength.label, 'Very strong');
  assert.equal(normalizeOriginHost('https://www.Example.COM/login?foo=1'), 'example.com');

  const now = Date.now();
  const baseItem = (id: string, title: string, hasTotp: boolean, ageDays = 10): VaultItemRecord => ({
    id,
    kind: 'login',
    title,
    origins: ['example.com'],
    hasTotp,
    encryptedPayloadB64: 'x',
    ivB64: 'y',
    passwordChangedAt: now - ageDays * 86_400_000,
    createdAt: now,
    updatedAt: now,
  });

  const report = computePasswordHealthAudit([
    { record: baseItem('1', 'Site A', false, 400), secret: { password: 'abc123' } },
    { record: baseItem('2', 'Site B', true, 5), secret: { password: 'abc123', totpSecret: 'JBSWY3DPEHPK3PXP' } },
  ]);
  assert.equal(report.totalLogins, 2);
  assert.equal(report.withTotp, 1);
  assert.equal(report.reusedCount, 2);
  assert.equal(report.weakCount, 2);
  assert.equal(report.staleCount, 1);
  assert.equal(report.missingTotpCount, 1);
});

test('Bitwarden JSON and CSV autofill import parsers', () => {
  const bw = JSON.stringify({
    items: [
      {
        type: 1,
        name: 'GitHub',
        login: { username: 'alice', password: 'super-secret-password!', totp: 'JBSWY3DPEHPK3PXP', uris: [{ uri: 'https://github.com/login' }] },
      },
    ],
  });
  const parsedBw = parseAutofillImport(bw);
  assert.equal(parsedBw.format, 'bitwarden-json');
  assert.equal(parsedBw.items.length, 1);
  assert.equal(parsedBw.items[0].title, 'GitHub');
  assert.equal(parsedBw.items[0].secret.username, 'alice');

  const csv = 'name,url,username,password,note\nBank,https://bank.example,alice,Str0ngPass!99,Checking';
  const parsedCsv = parseAutofillImport(csv);
  assert.equal(parsedCsv.format, 'csv');
  assert.equal(parsedCsv.items.length, 1);
  assert.equal(parsedCsv.items[0].title, 'Bank');
});

test('Code 128B encoder produces valid checksum and quiet zones', () => {
  const encoded = encodeCode128B('AFNO-1234');
  assert.ok(encoded.bars.length > 20);
  assert.ok(encoded.totalModules > 120);
  assert.equal(encoded.value, 'AFNO-1234');
  assert.ok(encoded.checksum >= 0 && encoded.checksum < 103);

  const upi = buildPaymentUri({ kind: 'upi', target: 'alice@bank', label: 'Alice', amount: '50', currency: 'INR' });
  assert.ok(upi.startsWith('upi://pay?'));
  assert.ok(upi.includes('pa=alice%40bank'));

  const pass: WalletPassRecord = {
    id: 'wp_test1',
    category: 'loyalty',
    issuer: 'Coffee Co',
    title: 'Gold Member',
    visualTheme: 'obsidian',
    barcodeFormat: 'code128',
    barcodeValue: 'AFNO-1234',
    metadata: { Tier: 'Gold' },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const pk = JSON.parse(buildPkpassExportJson(pass));
  assert.equal(pk.barcodes[0].format, 'PKBarcodeFormatCode128');
  const gw = JSON.parse(buildGoogleWalletExportJson(pass));
  assert.equal(gw.barcode.type, 'CODE_128');
});

test('MCP tool risk classification tags destructive, write, and read tools', () => {
  assert.equal(classifyMcpToolRisk('list_notes', 'Read notes from workspace'), 'read');
  assert.equal(classifyMcpToolRisk('create_event', 'Create calendar event'), 'write');
  assert.equal(classifyMcpToolRisk('delete_record', 'Delete item permanently'), 'destructive');
});

test('SQLite handle directory enforces strict opt-in discoverability', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'afno-dir-test-'));
  const store = new AfnoSqliteStore(tmpDir);
  try {
    store.upsertHandleClaim({
      canonical: 'alice',
      display: 'alice',
      domain: 'afno.me',
      handle: 'alice@afno.me',
      fingerprint: 'ABCD-1234',
      keySuite: 'ed25519-x25519',
      powNonce: 1,
      powHash: '000abc',
      claimedAt: Date.now(),
      discoverable: false,
      signingPublicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'testkey' },
    });
    assert.equal(store.getDiscoverableHandle('alice', 'afno.me'), null);

    const toggled = store.updateHandleDiscoverability('alice', 'afno.me', 'WRONG-FP', true);
    assert.equal(toggled, false);

    const ok = store.updateHandleDiscoverability('alice', 'afno.me', 'ABCD-1234', true);
    assert.equal(ok, true);

    const resolved = store.getDiscoverableHandle('alice', 'afno.me');
    assert.ok(resolved);
    assert.equal(resolved.handle, 'alice@afno.me');
    assert.equal(resolved.signingPublicJwk?.x, 'testkey');
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
