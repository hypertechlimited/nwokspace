import crypto from 'node:crypto';
import { expect, test } from '@playwright/test';

const SYNC_TOKEN = process.env.E2E_SYNC_TOKEN || 'afno-e2e-disposable-token-0123456789';

function collectRuntimeErrors(page: import('@playwright/test').Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    if (
      text.includes('@vite/client') ||
      text.includes('ws://127.0.0.1:24678') ||
      text.includes('sha256-/AO8vAagk08SqUGxY96ci/dGyTDsuoetPOJYMn7sc+E=') ||
      text.includes('wss://nostr.') ||
      text.includes('wss://relay.guggero.org/') ||
      text.includes('wss://yabu.me/') ||
      text.includes('wss://relay.nostr.com/')
    ) {
      return;
    }
    if (
      text.includes('ERR_NAME_NOT_RESOLVED') ||
      text.includes('ERR_FAILED')
    ) {
      const locationUrl = msg.location().url;
      if (
        !locationUrl ||
        !['127.0.0.1', 'localhost'].includes(new URL(locationUrl).hostname)
      ) {
        return;
      }
    }
    errors.push(text);
  });
  return errors;
}

test.describe('Phase 1 Golden Path: Morning Brief to Share', () => {
  test('Harness stays gated by default, opts in cleanly, drafts digest, logs audit, and persists across reload', async ({
    page,
  }) => {
    const errors = collectRuntimeErrors(page);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/');

    // Enter workspace (guest preview / quick entry)
    const openBtn = page.getByRole('button', { name: /Open Workspace/i });
    await expect(openBtn).toBeVisible();
    await openBtn.click();

    const sidebar = page.getByRole('navigation', { name: 'Workspace modules' });
    await expect(sidebar).toBeVisible();

    // 1. Harness is NOT in the default sidebar when disabled
    await expect(sidebar.getByRole('button', { name: /^Harness/i })).toHaveCount(0);

    // Home card clearly signals disabled state and routes safely to Settings
    const homeHarnessCard = page.getByRole('button', { name: /Plugins & MCP/i });
    await expect(homeHarnessCard).toBeVisible();
    await expect(homeHarnessCard).toContainText(/Disabled/i);
    await homeHarnessCard.click();
    await expect(page.getByText(/Health Check/i).first()).toBeVisible();

    // Confirm Module Maturity & Verification Status matrix renders in Health Check
    await page.getByRole('button', { name: /Health Check/i }).click();
    await expect(page.getByText(/Module Maturity & Verification Status/i)).toBeVisible();
    await expect(page.getByText(/Core/i).first()).toBeVisible();

    // 2. Open Plugins marketplace and opt in to Afno Harness
    await sidebar.getByRole('button', { name: /^Plugins$/i }).click();
    const pluginsDialog = page.getByRole('dialog');
    await expect(pluginsDialog).toBeVisible();
    await expect(pluginsDialog).toContainText(/Afno Harness/i);

    await pluginsDialog.getByRole('button', { name: /^Enable$/i }).first().click();
    await pluginsDialog.getByRole('button', { name: /^Open$/i }).first().click();

    // Verify Harness now appears in the sidebar
    await expect(sidebar.getByRole('button', { name: /^Harness/i })).toBeVisible();

    // 3. Run Tier 1 Workspace Summary & Tier 2 Draft Workspace Digest
    await expect(page.getByRole('heading', { name: 'Workspace Summary', exact: true })).toBeVisible();
    await page.getByRole('button', { name: /^Run$/i }).first().click();
    await page.waitForTimeout(300);

    // Trigger Draft Workspace Digest (3rd builtin card: index 2)
    const runButtons = page.getByRole('button', { name: /^Run$/i });
    await expect(runButtons.nth(2)).toBeVisible();
    await runButtons.nth(2).click();
    await page.waitForTimeout(400);

    // 4. Verify Tier 3 Human Approval Gate blocks destructive action when denied
    await page.getByRole('button', { name: /^Request$/i }).click();
    const gateDialog = page.getByRole('dialog', { name: /Tier 3 approval required/i });
    await expect(gateDialog).toBeVisible();
    await gateDialog.getByRole('button', { name: /^Deny$/i }).click();
    await expect(gateDialog).toBeHidden();

    // 5. Inspect append-only Audit ledger
    await page.getByRole('button', { name: /Audit & Results/i }).click();
    await expect(page.getByText(/Append-only audit ledger/i)).toBeVisible();
    await expect(page.getByText('Workspace Summary', { exact: true }).last()).toBeVisible();
    await expect(page.getByText('Draft Workspace Digest', { exact: true }).last()).toBeVisible();
    await expect(page.getByText(/Purge All Trash/i).last()).toBeVisible();
    await expect(page.getByText(/Blocked by human approval gate/i).last()).toBeVisible();

    // 6. Navigate back to Home and confirm Harness card updated
    await sidebar.getByRole('button', { name: /^Home$/i }).click();
    await expect(page.getByRole('button', { name: /MCP & Recipes/i })).toBeVisible();

    // 7. Navigate to Docs and verify drafted digest persists across reload
    await sidebar.getByRole('button', { name: /^Docs$/i }).click();
    await expect(page.locator('body')).toContainText(/Digest/i);

    await page.reload();
    const reopenBtn = page.getByRole('button', { name: /Open Workspace/i });
    if (await reopenBtn.isVisible().catch(() => false)) {
      await reopenBtn.click();
    }
    await page.getByRole('navigation', { name: 'Workspace modules' }).getByRole('button', { name: /^Docs$/i }).click();
    await expect(page.locator('body')).toContainText(/Digest/i);

    expect(errors, `Unexpected runtime errors: ${errors.join(' | ')}`).toEqual([]);
  });

  test('Encrypted share link keeps key strictly in URL fragment and enforces auth + revocation', async ({
    browser,
    request,
  }) => {
    const shareId = `e2e-share-${crypto.randomBytes(8).toString('hex')}`;
    const secretFragmentKey = crypto.randomBytes(32).toString('base64url');
    const ivB64 = crypto.randomBytes(12).toString('base64');
    const ciphertextB64 = crypto.randomBytes(48).toString('base64');

    // Unauthenticated share creation must fail closed (401)
    const unauth = await request.post('/v1/shares', {
      data: { id: shareId, resourceKind: 'doc', ivB64, ciphertextB64 },
    });
    expect(unauth.status()).toBe(401);

    // Authenticated creation succeeds
    const created = await request.post('/v1/shares', {
      headers: { Authorization: `Bearer ${SYNC_TOKEN}` },
      data: { id: shareId, resourceKind: 'doc', ivB64, ciphertextB64 },
    });
    expect(created.ok()).toBeTruthy();

    // Open clean browser context and verify the fragment key is NEVER sent in any HTTP request
    const cleanContext = await browser.newContext();
    const cleanPage = await cleanContext.newPage();
    const leakedRequests: string[] = [];
    cleanPage.on('request', (req) => {
      if (req.url().includes(secretFragmentKey) || (req.postData() || '').includes(secretFragmentKey)) {
        leakedRequests.push(req.url());
      }
    });

    await cleanPage.goto(`/#doc=${shareId}&key=${secretFragmentKey}`);
    await expect(cleanPage.locator('body')).toContainText(/Unable to open share link|Share link/i);
    expect(leakedRequests, 'URL fragment decryption key leaked to server request!').toEqual([]);
    await cleanContext.close();

    // Revoke share link and assert subsequent GET returns 410 Gone
    const revoked = await request.post(`/v1/shares/${shareId}/revoke`, {
      headers: { Authorization: `Bearer ${SYNC_TOKEN}` },
    });
    expect(revoked.ok()).toBeTruthy();

    const afterRevoke = await request.get(`/v1/shares/${shareId}`);
    expect(afterRevoke.status()).toBe(410);
  });
});
