import assert from 'node:assert/strict';
import test from 'node:test';
import { validateResolvedPerson } from '../src/core/directoryLookup';
import {
  classifyEndpointEgress,
  computeUtf8ByteLength,
  summarizeApprovalSnippet,
} from '../src/core/harnessEngine';

test('classifyEndpointEgress allows loopback and https, blocks remote http and credentials', () => {
  const localHttp = classifyEndpointEgress('http://127.0.0.1:11434/');
  assert.equal(localHttp.ok, true);
  assert.equal(localHttp.egressClass, 'loopback');
  assert.equal(localHttp.normalized, 'http://127.0.0.1:11434');

  const localV6 = classifyEndpointEgress('http://[::1]:11434');
  assert.equal(localV6.ok, true);
  assert.equal(localV6.egressClass, 'loopback');

  const remoteHttps = classifyEndpointEgress('https://llm.example.com');
  assert.equal(remoteHttps.ok, true);
  assert.equal(remoteHttps.egressClass, 'external-https');

  // Blocked cases
  assert.equal(classifyEndpointEgress('http://llm.example.com').ok, false);
  assert.equal(classifyEndpointEgress('https://user:pass@llm.example.com').ok, false);
  assert.equal(classifyEndpointEgress('file:///etc/passwd').ok, false);
  assert.equal(classifyEndpointEgress('javascript:alert(1)').ok, false);
  assert.equal(classifyEndpointEgress('').ok, false);
});

test('computeUtf8ByteLength and summarizeApprovalSnippet handle multibyte text safely', () => {
  assert.equal(computeUtf8ByteLength('hello'), 5);
  assert.equal(computeUtf8ByteLength('café'), 5);
  assert.equal(summarizeApprovalSnippet('  short text  ', 20), 'short text');
  const long = 'a'.repeat(300);
  const clipped = summarizeApprovalSnippet(long, 50);
  assert.equal(clipped.length, 51);
  assert.ok(clipped.endsWith('…'));
});

test('validateResolvedPerson enforces handle binding, valid JWK, fingerprint, and source', () => {
  const validRecord = {
    handle: 'alice@afno.me',
    canonical: 'alice@afno.me',
    domain: 'afno.me',
    fingerprint: 'ABCD1234EFGH5678',
    keySuite: 'ed25519-x25519',
    signingPublicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'abc' },
    source: 'local-directory',
  };
  const ok = validateResolvedPerson('@Alice@afno.me', validRecord);
  assert.equal(ok.ok, true);
  assert.equal(ok.person?.handle, 'alice@afno.me');

  // Handle substitution attack
  const spoofed = validateResolvedPerson('bob@afno.me', validRecord);
  assert.equal(spoofed.ok, false);
  assert.match(spoofed.reason || '', /did not match/i);

  // Missing JWK kty
  assert.equal(
    validateResolvedPerson('alice@afno.me', { ...validRecord, signingPublicJwk: {} }).ok,
    false
  );

  // Short fingerprint
  assert.equal(
    validateResolvedPerson('alice@afno.me', { ...validRecord, fingerprint: 'abc' }).ok,
    false
  );

  // Unknown source
  assert.equal(
    validateResolvedPerson('alice@afno.me', { ...validRecord, source: 'random-relay' }).ok,
    false
  );
});
