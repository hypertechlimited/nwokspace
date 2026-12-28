import { expect, test } from '@playwright/test';

test('Entry screen renders cleanly and health endpoint reports operational SQLite facts', async ({ page, request }) => {
  const health = await request.get('/v1/health');
  expect(health.ok()).toBeTruthy();
  const body = (await health.json()) as {
    ok: boolean;
    service: string;
    storage: string;
    authRequired: boolean;
    protocolVersion: string;
    capabilities?: Record<string, boolean>;
  };
  expect(body.ok).toBe(true);
  expect(body.service).toBe('afno-sync-server');
  expect(body.storage).toBe('sqlite');
  expect(body.authRequired).toBe(true);
  expect(typeof body.protocolVersion).toBe('string');
  expect(body.capabilities).toBeTruthy();

  await page.goto('/');
  await expect(page.locator('body')).toContainText(/Afno/i);
});

test('Unauthenticated encrypted share link renders calm error without unlocking vault', async ({ page }) => {
  await page.goto('/#doc=nonexistent-share-id&key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
  await expect(page.locator('body')).toContainText(/Unable to open share link|Share link/i);
});
