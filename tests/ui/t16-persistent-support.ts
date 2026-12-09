// SPDX-License-Identifier: AGPL-3.0-only
// Opt-in profile on disk for the T16 heavy rows A18 (t16-budgets-30min.spec.ts) and A19 FX-2-5 (t16-fallbacks.spec.ts), lane A
// rulings 19 Nov 05:05 and 05:09. Playwright's default context is off the record, and Chromium keeps that storage in memory under
// a small quota, so a long OPFS export there ends in STORAGE_QUOTA; a profile on disk gets the disk quota, as a real browser has
// (t21-usage-opfs.spec.ts does the same for one test).
// With CUTFRAME_PERSISTENT_CONTEXT=1 each worker launches chromium.launchPersistentContext over a fresh temp profile, deleted after.
// `browser` is that context's own browser, so newBrowserCDPSession sees its processes (D27); `context` is the persistent context,
// which is that browser's only context; Playwright's own `page` fixture opens each test's page in it, and pages a test opened are
// closed after it. Unset, `test` is @playwright/test's own object, so every other run takes exactly the path it took before.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test as base } from '@playwright/test';

export const test: typeof base = process.env.CUTFRAME_PERSISTENT_CONTEXT !== '1' ? base : base.extend({
  browser: [async ({ playwright, headless, launchOptions }, use, workerInfo) => {
    const { baseURL, viewport } = workerInfo.project.use;
    const profile = mkdtempSync(join(tmpdir(), 'cutframe-t16-profile-'));
    const context = await playwright.chromium.launchPersistentContext(profile, { ...launchOptions, headless, baseURL, viewport });
    try {
      await use(context.browser()!);
    } finally {
      await context.close();
      rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
    }
  }, { scope: 'worker', timeout: 0 }],
  context: async ({ browser }, use) => {
    const context = browser.contexts()[0], before = new Set(context.pages());
    await use(context);
    for (const p of context.pages()) if (!before.has(p)) await p.close();
  },
});
