import { expect, test } from '@playwright/test';

test.describe('Responsive Adaptive Layout & Vault Authenticator E2E', () => {
  test('Mobile 375x667: sticky chrome <=15%, zero horizontal overflow, drawer + single-column nav', async ({
    page,
  }) => {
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
        text.includes('ERR_NAME_NOT_RESOLVED') &&
        !['127.0.0.1', 'localhost'].includes(new URL(msg.location().url || 'http://127.0.0.1').hostname)
      ) {
        return;
      }
      errors.push(text);
    });

    await page.setViewportSize({ width: 375, height: 667 });
    await page.goto('/');

    const openWorkspaceBtn = page.getByRole('button', { name: /Open Workspace/i });
    await expect(openWorkspaceBtn).toBeVisible();
    await openWorkspaceBtn.click();

    // Check sticky header + bottom thumb bar combined height <= 15% of 667px
    const header = page.locator('header').first();
    const bottomNav = page.getByRole('navigation', { name: 'Quick navigation' });
    await expect(header).toBeVisible();
    await expect(bottomNav).toBeVisible();

    const chromeRatio = await page.evaluate(() => {
      const h = document.querySelector('header')?.getBoundingClientRect().height ?? 0;
      const b =
        document
          .querySelector('nav[aria-label="Quick navigation"]')
          ?.getBoundingClientRect().height ?? 0;
      return (h + b) / window.innerHeight;
    });
    expect(chromeRatio).toBeLessThanOrEqual(0.15);

    const assertNoOverflow = async (label: string) => {
      const { scrollWidth, innerWidth } = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      expect(scrollWidth, `Horizontal overflow on mobile ${label}`).toBeLessThanOrEqual(
        innerWidth
      );
    };

    await assertNoOverflow('Home');

    // Open mobile slide-out drawer & close via Escape
    await page.getByRole('button', { name: 'Open navigation menu' }).click();
    const drawer = page.getByRole('dialog', { name: 'Workspace navigation drawer' });
    await expect(drawer).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();

    // Switch through bottom thumb bar tabs (Mail, Wallet, Vault) and assert zero overflow
    for (const label of ['Mail', 'Wallet', 'Vault']) {
      await bottomNav.getByRole('button', { name: label }).click();
      await page.waitForTimeout(200);
      await assertNoOverflow(label);
    }

    // Open Docs via mobile drawer, create a doc, inspect slide transition + inspector drawer + back button
    await page.getByRole('button', { name: 'Open navigation menu' }).click();
    await drawer.getByRole('button', { name: /Docs/i }).first().click();
    await page.waitForTimeout(200);
    await assertNoOverflow('Docs List');

    const newDocBtn = page.getByRole('button', { name: /New/i }).first();
    if (await newDocBtn.isVisible()) {
      await newDocBtn.click();
      await page.waitForTimeout(250);
      await assertNoOverflow('Docs Editor');

      // Toggle Inspector drawer on mobile
      await page.getByRole('button', { name: 'Toggle inspector pane' }).click();
      await page.waitForTimeout(150);
      await assertNoOverflow('Docs Inspector Drawer');
      await page.keyboard.press('Escape');

      const backBtn = page.getByRole('button', { name: /Back to documents/i });
      if (await backBtn.isVisible()) {
        await backBtn.click();
        await page.waitForTimeout(150);
      }
    }

    // Navigate remaining workspace modules via slide-out drawer and assert zero horizontal overflow
    for (const modName of ['Drive', 'Calendar', 'Contacts', 'Boards', 'Sheets', 'Photos', 'Settings']) {
      await page.getByRole('button', { name: 'Open navigation menu' }).click();
      await expect(drawer).toBeVisible();
      await drawer.getByRole('button', { name: new RegExp(`^${modName}`, 'i') }).first().click();
      await page.waitForTimeout(200);
      await assertNoOverflow(modName);
    }

    expect(errors).toEqual([]);
  });

  test('Desktop 1440x900: Authenticator TOTP/HOTP + Home & Wallet Quick Copy flow', async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');

    // Step 1: Claim handle
    await page.getByRole('button', { name: /Create Vault/i }).click();
    await page.locator('input').first().fill('alice_test');
    await page.getByRole('button', { name: /^Continue$/i }).click();

    // Step 2: Confirm 12-word recovery phrase
    await expect(page.getByRole('heading', { name: /Save your 12-word recovery phrase/i })).toBeVisible();
    await page.getByLabel(/I have saved these 12 words safely/i).check();
    await page.getByRole('button', { name: /Set Unlock PIN/i }).click();

    // Step 3: Set PIN
    await expect(page.getByRole('heading', { name: /Set your vault lock PIN/i })).toBeVisible();
    const pinInputs = page.locator('input[type="password"]');
    await pinInputs.nth(0).fill('4242');
    await pinInputs.nth(1).fill('4242');
    await page.getByRole('button', { name: /Create & Unlock Vault/i }).click();

    await expect(page.getByRole('heading', { name: /Welcome back/i })).toBeVisible({ timeout: 20_000 });

    // Open Vault -> Autofill & 2FA -> Authenticator
    await page.getByRole('button', { name: /Vault/i }).first().click();
    await page.getByRole('button', { name: 'Autofill & 2FA' }).click();
    await page.getByRole('button', { name: /Authenticator/i }).click();

    // Add HOTP test vector
    await page.getByRole('button', { name: /Add 2FA Code/i }).first().click();
    const modal = page.getByRole('dialog');
    await modal.getByPlaceholder('e.g. GitHub, Cloudflare, AWS').fill('Hardware Token');
    await modal
      .getByPlaceholder('otpauth://totp/... or JBSWY3DPEHPK3PXP')
      .fill('otpauth://hotp/Hardware%20Token:ops@afno.me?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&counter=0&digits=6');
    await modal.getByRole('button', { name: /Save Encrypted/i }).click();

    // Official RFC 4226 counter=0 code is 755224 -> formatted "755 224"
    await expect(page.getByText('755 224')).toBeVisible();
    await page.getByRole('button', { name: /Next \(\+1\)/i }).click();
    // Counter=1 code is 287082 -> formatted "287 082"
    await expect(page.getByText('287 082')).toBeVisible();

    // Verify Quick Copy strip on Home and Wallet
    const sidebar = page.getByRole('navigation', { name: 'Workspace modules' });
    await sidebar.getByRole('button', { name: /^Home$/i }).click();
    await expect(page.getByRole('region', { name: 'Quick 2FA Authenticator codes' })).toBeVisible();
    await expect(page.getByText('287 082')).toBeVisible();

    await sidebar.getByRole('button', { name: /^Wallet(?:\s+(?:Lab|Beta|Core))?$/i }).click();
    await expect(page.getByRole('region', { name: 'Quick 2FA Authenticator codes' })).toBeVisible();
    await expect(page.getByText('287 082')).toBeVisible();

    // Verify zero horizontal overflow on desktop
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth
    );
    expect(overflow).toBe(false);
    expect(errors).toEqual([]);
  });
});
