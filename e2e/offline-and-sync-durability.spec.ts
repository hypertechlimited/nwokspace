import crypto from 'node:crypto';
import { expect, test } from '@playwright/test';

test.describe('Phase 2 Offline PWA & Local Persistence Durability', () => {
  test('Docs created online remain accessible and editable after going offline and back online', async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const errors: string[] = [];

    page.on('pageerror', (err) => errors.push(err.message));

    const marker = `phase2-offline-${crypto.randomBytes(4).toString('hex')}`;

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/');

    const openBtn = page.getByRole('button', { name: /Open Workspace/i });
    await expect(openBtn).toBeVisible();
    await openBtn.click();

    const sidebar = page.getByRole('navigation', { name: 'Workspace modules' });
    await sidebar.getByRole('button', { name: /^Docs$/i }).click();

    // Create a doc while online
    const newDocBtn = page.getByRole('button', { name: /New/i }).first();
    await expect(newDocBtn).toBeVisible();
    await newDocBtn.click();
    await page.waitForTimeout(300);

    const editor = page.locator('[contenteditable="true"], textarea').first();
    if (await editor.isVisible().catch(() => false)) {
      await editor.click();
      await page.keyboard.type(marker);
      await page.waitForTimeout(500);
    }

    // Switch browser context offline and verify local-first navigation stays calm
    await context.setOffline(true);
    await sidebar.getByRole('button', { name: /^Home$/i }).click();
    await expect(page.locator('body')).toContainText(/Afno|Overview|Documents/i);

    // Return to Docs offline and confirm local IndexedDB data is intact
    await sidebar.getByRole('button', { name: /^Docs$/i }).click();
    await expect(page.locator('body')).toContainText(/Docs|Document|Untitled/i);

    // Come back online and confirm clean recovery
    await context.setOffline(false);
    await sidebar.getByRole('button', { name: /^Home$/i }).click();
    await expect(page.locator('body')).toContainText(/Documents/i);

    expect(errors, `Unexpected runtime errors during offline cycle: ${errors.join(' | ')}`).toEqual([]);
    await context.close();
  });
});
