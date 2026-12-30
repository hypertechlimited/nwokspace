import assert from 'node:assert/strict';
import test from 'node:test';
import { isSafeUrl } from '../src/core/htmlSanitizer';
import {
  HARNESS_PLUGIN_ID,
  isPluginEnabled,
  validatePluginManifest,
} from '../src/core/pluginSdk';

test('isSafeUrl blocks javascript, vbscript, whitespace-obfuscated, and non-image data URLs', () => {
  const blocked = [
    '',
    '   ',
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    'java\tscript:alert(1)',
    'java\nscript:alert(1)',
    'vbscript:msgbox(1)',
    'data:text/html,<script>alert(1)</script>',
    'data:application/javascript,alert(1)',
    'file:///etc/passwd',
  ];
  for (const url of blocked) {
    assert.equal(isSafeUrl(url, false), false, `Expected blocked URL: ${JSON.stringify(url)}`);
  }

  const allowed = [
    'https://example.com/doc',
    'http://127.0.0.1:3000/v1/health',
    'mailto:alice@example.com',
    'tel:+15551234567',
    '#section-2',
    '/relative/path',
    './local.md',
  ];
  for (const url of allowed) {
    assert.equal(isSafeUrl(url, false), true, `Expected allowed URL: ${JSON.stringify(url)}`);
  }
});

test('validatePluginManifest rejects malformed, reserved, and unknown-capability manifests', () => {
  assert.equal(validatePluginManifest('not-json').ok, false);
  assert.equal(validatePluginManifest('[]').ok, false);

  // Reserved built-in plugin id
  assert.equal(
    validatePluginManifest(
      JSON.stringify({
        id: HARNESS_PLUGIN_ID,
        name: 'Spoofed Harness',
        version: '1.0.0',
        capabilities: ['docs:read'],
      })
    ).ok,
    false
  );

  // Unknown capability scope
  const badCap = validatePluginManifest(
    JSON.stringify({
      id: 'com.evil.plugin',
      name: 'Evil Plugin',
      version: '1.0.0',
      capabilities: ['fs:root'],
    })
  );
  assert.equal(badCap.ok, false);
  assert.match(badCap.error || '', /Unknown capability scope/i);

  // Non-semver version
  assert.equal(
    validatePluginManifest(
      JSON.stringify({
        id: 'com.example.badver',
        name: 'Bad Version',
        version: 'v1',
        capabilities: [],
      })
    ).ok,
    false
  );

  // Clean declarative manifest passes and defaults to disabled
  const valid = validatePluginManifest(
    JSON.stringify({
      id: 'com.example.clean',
      name: 'Clean Brief',
      version: '1.2.3',
      capabilities: ['docs:read', 'calendar:read', 'docs:read'],
      commands: [{ id: 'clean.run', label: 'Run Clean Brief' }],
    })
  );
  assert.equal(valid.ok, true);
  assert.ok(valid.manifest);
  assert.deepEqual(valid.manifest.capabilities, ['docs:read', 'calendar:read']);
  assert.equal(isPluginEnabled('com.example.clean', undefined), false);
  assert.equal(isPluginEnabled('com.example.clean', []), false);
  assert.equal(isPluginEnabled('com.example.clean', ['com.example.clean']), true);
});
