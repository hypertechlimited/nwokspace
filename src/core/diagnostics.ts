/**
 * @file diagnostics.ts
 * @description Automated client-side security & cryptographic self-test suite and live
 * WebRTC ICE/STUN/TURN probe for Afno Workspace. Zero secrets are generated into or
 * exported by diagnostic reports.
 */

import {
  bytesToB64,
  computeFingerprint,
  generateIdentityKeySuite,
  hkdfDeriveAesKey,
  sealSenderEnvelope,
  sha256Hex,
  unsealSenderEnvelope,
} from './crypto';
import { db } from './db';
import { sanitizeHtml } from './htmlSanitizer';
import { findPlaintextLeakKeys } from './secureDrafts';
import type { HarnessPrefs } from './types';
import { sha256OffThread } from './workerClient';

export interface CryptoTestResult {
  id: string;
  label: string;
  passed: boolean;
  durationMs: number;
  detail: string;
}

export interface IceProbeReport {
  testedAt: number;
  relayStrategy: string;
  stunConfigured: number;
  turnConfigured: number;
  candidatesFound: number;
  candidateTypes: string[];
  gatherLatencyMs: number;
  status: 'ok' | 'warn' | 'err';
  summary: string;
}

const encoder = new TextEncoder();

export async function runCryptoSelfTests(): Promise<CryptoTestResult[]> {
  const results: CryptoTestResult[] = [];

  // 1. Ephemeral identity suite + signing/key-agreement + fingerprint
  let aliceSuite: Awaited<ReturnType<typeof generateIdentityKeySuite>> | null = null;
  let bobSuite: Awaited<ReturnType<typeof generateIdentityKeySuite>> | null = null;
  {
    const t0 = performance.now();
    try {
      [aliceSuite, bobSuite] = await Promise.all([
        generateIdentityKeySuite(),
        generateIdentityKeySuite(),
      ]);
      const fp = await computeFingerprint(aliceSuite.signingPublicJwk);
      const passed = fp === aliceSuite.fingerprint && fp.length > 0;
      results.push({
        id: 'keypair-gen',
        label: 'Identity Keypair & Fingerprint',
        passed,
        durationMs: Math.round(performance.now() - t0),
        detail: `${aliceSuite.keySuite} · ephemeral non-extractable keys`,
      });
    } catch (err) {
      results.push({
        id: 'keypair-gen',
        label: 'Identity Keypair & Fingerprint',
        passed: false,
        durationMs: Math.round(performance.now() - t0),
        detail: err instanceof Error ? err.message : 'Key generation failed',
      });
    }
  }

  // 2. HKDF-SHA256 + AES-256-GCM round-trip + AAD tamper rejection
  {
    const t0 = performance.now();
    try {
      const shared = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(32)));
      const salt = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(16)));
      const key = await hkdfDeriveAesKey(shared.buffer, salt, 'nw-selftest');
      const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
      const aad = encoder.encode('selftest-aad-v1');
      const badAad = encoder.encode('selftest-aad-tampered');
      const pt = encoder.encode('zero-knowledge-roundtrip');
      const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, pt);
      const dec = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, ct);
      let tamperRejected = false;
      try {
        await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: badAad }, key, ct);
      } catch {
        tamperRejected = true;
      }
      const ok = new TextDecoder().decode(dec) === 'zero-knowledge-roundtrip' && tamperRejected;
      results.push({
        id: 'aes-gcm-aad',
        label: 'AES-256-GCM & AAD Tamper Rejection',
        passed: ok,
        durationMs: Math.round(performance.now() - t0),
        detail: tamperRejected ? 'Round-trip OK · tampered AAD rejected' : 'Tamper check failed',
      });
    } catch (err) {
      results.push({
        id: 'aes-gcm-aad',
        label: 'AES-256-GCM & AAD Tamper Rejection',
        passed: false,
        durationMs: Math.round(performance.now() - t0),
        detail: err instanceof Error ? err.message : 'AES-GCM self-test failed',
      });
    }
  }

  // 3. Sealed-Sender v3 padded envelope + attachments + timer signature verification
  {
    const t0 = performance.now();
    try {
      if (!aliceSuite || !bobSuite) throw new Error('Skipped: keypairs unavailable');
      const sealed = await sealSenderEnvelope({
        senderHandle: '@alice@selftest.local',
        senderFingerprint: aliceSuite.fingerprint,
        senderSigningPrivateKey: aliceSuite.signingKeyPair.privateKey,
        senderSigningPublicJwk: aliceSuite.signingPublicJwk,
        senderKeySuite: aliceSuite.keySuite,
        recipientHandle: '@bob@selftest.local',
        recipientExchangePublicJwk: bobSuite.exchangePublicJwk,
        recipientKeySuite: bobSuite.keySuite,
        threadId: 'selftest',
        subject: 'Self-Test',
        body: 'Verify padded v3 envelope integrity.',
        attachments: [
          {
            nodeId: 'n1',
            name: 'probe.bin',
            size: 128,
            mimeType: 'application/octet-stream',
            kind: 'drive',
          },
        ],
        expiresInSeconds: 300,
      });
      const unsealed = await unsealSenderEnvelope(
        sealed.envelope,
        bobSuite.exchangeKeyPair.privateKey,
        bobSuite.keySuite
      );
      const passed =
        unsealed.signatureVerified &&
        unsealed.payload.attachments?.length === 1 &&
        unsealed.payload.expiresInSeconds === 300 &&
        sealed.envelope.version === 3;
      results.push({
        id: 'sealed-sender-v3',
        label: 'Sealed-Sender v3 (Padded + Signed Meta)',
        passed,
        durationMs: Math.round(performance.now() - t0),
        detail: passed
          ? `Bucket ${sealed.envelope.bucketBytes ?? '?'} B · sig & timer verified`
          : 'Unseal or signature mismatch',
      });
    } catch (err) {
      results.push({
        id: 'sealed-sender-v3',
        label: 'Sealed-Sender v3 (Padded + Signed Meta)',
        passed: false,
        durationMs: Math.round(performance.now() - t0),
        detail: err instanceof Error ? err.message : 'Sealed-sender self-test failed',
      });
    }
  }

  // 4. SHA-256 Web Worker consistency check
  {
    const t0 = performance.now();
    try {
      const sample = encoder.encode('nwokspace-hash-consistency-probe');
      const [mainHash, workerHash] = await Promise.all([
        sha256Hex(sample),
        sha256OffThread(sample.buffer.slice(0)),
      ]);
      const passed = mainHash === workerHash && mainHash.length === 64;
      results.push({
        id: 'sha256-worker',
        label: 'SHA-256 Off-Thread Worker Parity',
        passed,
        durationMs: Math.round(performance.now() - t0),
        detail: passed ? `Parity OK (${mainHash.slice(0, 12)}…)` : 'Worker digest mismatch',
      });
    } catch (err) {
      results.push({
        id: 'sha256-worker',
        label: 'SHA-256 Off-Thread Worker Parity',
        passed: false,
        durationMs: Math.round(performance.now() - t0),
        detail: err instanceof Error ? err.message : 'Worker probe failed',
      });
    }
  }

  // 5. CSPRNG entropy sanity check
  {
    const t0 = performance.now();
    const buf = crypto.getRandomValues(new Uint8Array(32));
    const uniqueBytes = new Set(buf).size;
    const passed = uniqueBytes >= 16;
    results.push({
      id: 'csprng',
      label: 'CSPRNG Entropy Check',
      passed,
      durationMs: Math.round(performance.now() - t0),
      detail: `${uniqueBytes}/32 distinct bytes · ${bytesToB64(buf.slice(0, 4))}`,
    });
  }

  // 6. HTML sanitizer XSS rejection check
  {
    const t0 = performance.now();
    try {
      const payload =
        '<p>safe</p><script>alert(1)</script><img src="x" onerror="alert(1)"><a href="javascript:alert(1)">bad</a><iframe src="https://evil.example"></iframe>';
      const cleaned = sanitizeHtml(payload);
      const passed =
        cleaned.includes('<p>safe</p>') &&
        !/<script/i.test(cleaned) &&
        !/onerror/i.test(cleaned) &&
        !/javascript:/i.test(cleaned) &&
        !/<iframe/i.test(cleaned);
      results.push({
        id: 'html-sanitizer',
        label: 'HTML Sanitizer XSS Rejection',
        passed,
        durationMs: Math.round(performance.now() - t0),
        detail: passed
          ? 'Blocked script, onerror, javascript:, and iframe'
          : 'Sanitizer left unsafe markup',
      });
    } catch (err) {
      results.push({
        id: 'html-sanitizer',
        label: 'HTML Sanitizer XSS Rejection',
        passed: false,
        durationMs: Math.round(performance.now() - t0),
        detail: err instanceof Error ? err.message : 'Sanitizer check failed',
      });
    }
  }

  // 7. Plaintext localStorage draft & doc-index leak scan
  {
    const t0 = performance.now();
    const leaked = findPlaintextLeakKeys();
    const passed = leaked.length === 0;
    results.push({
      id: 'plaintext-storage',
      label: 'Plaintext localStorage Leak Scan',
      passed,
      durationMs: Math.round(performance.now() - t0),
      detail: passed
        ? '0 plaintext draft or doc-index keys found'
        : `Found ${leaked.length} legacy key(s): ${leaked.slice(0, 2).join(', ')}`,
    });
  }

  // 8. Content Security Policy (CSP) enforcement check
  {
    const t0 = performance.now();
    const meta =
      typeof document !== 'undefined'
        ? document.querySelector('meta[http-equiv="Content-Security-Policy"]')
        : null;
    const content = meta?.getAttribute('content') ?? '';
    const hasObjectNone = content.includes("object-src 'none'");
    const scriptDirective = content.match(/script-src\s+([^;]+)/i)?.[1] ?? '';
    const strictScript = scriptDirective.includes("'self'") && !scriptDirective.includes("'unsafe-inline'");
    const passed = Boolean(content) && hasObjectNone && strictScript;
    results.push({
      id: 'csp-meta',
      label: 'Content Security Policy (CSP)',
      passed,
      durationMs: Math.round(performance.now() - t0),
      detail: passed
        ? "Active · strict script-src 'self' · object-src 'none'"
        : content
          ? 'CSP present but missing strict script/object directives'
          : 'No CSP meta tag found in document head',
    });
  }

  // 9. Multi-vault credential isolation check
  {
    const t0 = performance.now();
    try {
      const allVaults = await db.vault.toArray();
      const uniqueIds = new Set(allVaults.map((v) => v.id)).size;
      const uniqueFingerprints = new Set(allVaults.map((v) => v.fingerprint)).size;
      const passed =
        uniqueIds === allVaults.length && uniqueFingerprints === allVaults.length;
      results.push({
        id: 'multi-vault-isolation',
        label: 'Multi-Vault Key Isolation',
        passed,
        durationMs: Math.round(performance.now() - t0),
        detail:
          allVaults.length === 0
            ? 'No local vaults created yet'
            : `${allVaults.length} vault(s) · distinct IDs & fingerprints verified`,
      });
    } catch (err) {
      results.push({
        id: 'multi-vault-isolation',
        label: 'Multi-Vault Key Isolation',
        passed: false,
        durationMs: Math.round(performance.now() - t0),
        detail: err instanceof Error ? err.message : 'Vault check failed',
      });
    }
  }

  // 10. Sync engine secret-key enforcement check
  {
    const t0 = performance.now();
    try {
      const { encryptSyncRecord, decryptSyncRecord } = await import('./syncEngine');
      const weakRejected = await encryptSyncRecord(
        new Uint8Array(8),
        'probe-1',
        'doc',
        { id: 'probe-1' },
        'selftest',
        Date.now()
      )
        .then(() => false)
        .catch(() => true);
      const keyBytes = crypto.getRandomValues(new Uint8Array(32));
      const enc = await encryptSyncRecord(keyBytes, 'probe-1', 'doc', { id: 'probe-1', ok: true }, 'selftest', Date.now());
      const dec = await decryptSyncRecord(keyBytes, enc);
      const passed = weakRejected && (dec.record as { ok?: boolean }).ok === true;
      results.push({
        id: 'sync-key-isolation',
        label: 'Delta Sync Secret Key Enforcement',
        passed,
        durationMs: Math.round(performance.now() - t0),
        detail: passed
          ? 'Rejects weak keys · AES-256-GCM AAD round-trip OK'
          : 'Sync key enforcement check failed',
      });
    } catch (err) {
      results.push({
        id: 'sync-key-isolation',
        label: 'Delta Sync Secret Key Enforcement',
        passed: false,
        durationMs: Math.round(performance.now() - t0),
        detail: err instanceof Error ? err.message : 'Sync self-test failed',
      });
    }
  }

  return results;
}

export async function probeWebRtcIce(prefs: HarnessPrefs): Promise<IceProbeReport> {
  const testedAt = Date.now();
  const stunUrls = ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'];
  const turnUrls = (prefs.turnUrls ?? []).filter((u) => u.trim().length > 0);

  if (typeof RTCPeerConnection === 'undefined') {
    return {
      testedAt,
      relayStrategy: prefs.relayStrategy,
      stunConfigured: stunUrls.length,
      turnConfigured: turnUrls.length,
      candidatesFound: 0,
      candidateTypes: [],
      gatherLatencyMs: 0,
      status: 'err',
      summary: 'RTCPeerConnection is unavailable in this browser.',
    };
  }

  const t0 = performance.now();
  const types = new Set<string>();
  let total = 0;

  try {
    const iceServers: RTCIceServer[] = [
      { urls: stunUrls },
      ...turnUrls.map((u) => ({ urls: u })),
    ];
    const pc = new RTCPeerConnection({ iceServers });
    pc.createDataChannel('nw-probe');

    await new Promise<void>((resolve) => {
      const timeout = window.setTimeout(resolve, 3500);
      pc.onicecandidate = (ev) => {
        if (!ev.candidate) {
          window.clearTimeout(timeout);
          resolve();
          return;
        }
        total += 1;
        const m = ev.candidate.candidate.match(/ typ ([a-z]+)/i);
        if (m?.[1]) types.add(m[1].toLowerCase());
      };
      void pc
        .createOffer()
        .then((offer) => pc.setLocalDescription(offer))
        .catch(() => {
          window.clearTimeout(timeout);
          resolve();
        });
    });
    pc.close();

    const gatherLatencyMs = Math.round(performance.now() - t0);
    const list = Array.from(types).sort();
    const hasSrflx = types.has('srflx') || types.has('relay');
    return {
      testedAt,
      relayStrategy: prefs.relayStrategy,
      stunConfigured: stunUrls.length,
      turnConfigured: turnUrls.length,
      candidatesFound: total,
      candidateTypes: list,
      gatherLatencyMs,
      status: hasSrflx ? 'ok' : total > 0 ? 'warn' : 'err',
      summary: hasSrflx
        ? `Public NAT traversal ready (${list.join(', ')})`
        : total > 0
          ? `Local-only ICE candidates (${list.join(', ')}) — STUN may be blocked`
          : 'No ICE candidates gathered — network or WebRTC blocked',
    };
  } catch (err) {
    return {
      testedAt,
      relayStrategy: prefs.relayStrategy,
      stunConfigured: stunUrls.length,
      turnConfigured: turnUrls.length,
      candidatesFound: 0,
      candidateTypes: [],
      gatherLatencyMs: Math.round(performance.now() - t0),
      status: 'err',
      summary: err instanceof Error ? err.message : 'ICE probe failed',
    };
  }
}
