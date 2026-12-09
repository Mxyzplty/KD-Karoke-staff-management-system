// SPDX-License-Identifier: AGPL-3.0-only
// Shared by the T16 UI specs: the top bar's Cancel opens a confirm (export-job.tsx CANCEL_CONFIRM; lane A ruling 14 Nov), and a spec
// that means to end the job presses "Cancel export" in it. WRITTEN, NOT RUN.
import type { Page } from '@playwright/test';

export const confirmOf = (page: Page) => page.getByRole('dialog', { name: 'Cancel the export?' });
/** Presses "Cancel export" in the open confirm. */
export async function confirmCancel(page: Page) { await confirmOf(page).getByRole('button', { name: 'Cancel export', exact: true }).click(); }
