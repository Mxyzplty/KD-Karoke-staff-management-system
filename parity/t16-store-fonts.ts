// SPDX-License-Identifier: AGPL-3.0-only
// T16 W14 (lane A ruling 24 Nov 01:56: neither bundled nor network): Open Sans for the t16 export checks, served from the fixture
// store. The app asks https://fonts.googleapis.com/css2?family=Open+Sans:ital,wght@0,<weight>&display=block (text/font-registry.ts
// googleUrl) and loads each @font-face src that stylesheet lists (text/fonts.ts googleFaces). Weights 400 and 700 are answered with a
// stylesheet naming https://fonts.gstatic.com/t16/<file>, and that URL with <store>/fonts/OpenSans-Regular.ttf / OpenSans-Bold.ttf.
// Every other fonts.googleapis.com / fonts.gstatic.com request is answered 404: nothing reaches the network, and an Open Sans face the
// store lacks fails the export (FONT_DELIVERY_FAILED) instead of drawing a fallback face, which would shift every compared text box.
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { BrowserContext, Page } from '@playwright/test';

export const STORE_FONTS = { '400': 'OpenSans-Regular.ttf', '700': 'OpenSans-Bold.ttf' } as const;
export type StoreWeight = keyof typeof STORE_FONTS;
const WEIGHTS = Object.keys(STORE_FONTS) as StoreWeight[], GSTATIC = 'https://fonts.gstatic.com/t16/', CORS = { 'access-control-allow-origin': '*' };

/** The store's Open Sans files, and those missing (no store: every file is missing). Existence only: the spec's skip check (it draws no
 *  Open Sans). The OT-6 runner hash-checks both files against the fixture manifest instead (t16-ot6-export.ts storeFontFiles). */
export function storeFonts(store: string | undefined): { files: Record<StoreWeight, string>; missing: string[] } {
  const files = Object.fromEntries(WEIGHTS.map(w => [w, store ? path.join(store, 'fonts', STORE_FONTS[w]) : `<no fixture store>/fonts/${STORE_FONTS[w]}`])) as Record<StoreWeight, string>;
  return { files, missing: WEIGHTS.map(w => files[w]).filter(f => !store || !existsSync(f)) };
}

/** Installs the routes on a page (the spec) or a context (the runner); `served` counts the font files fulfilled from the store. */
export async function routeStoreFonts(target: Pick<Page | BrowserContext, 'route'>, files: Record<StoreWeight, string>, served: Record<StoreWeight, number> = { '400': 0, '700': 0 }) {
  await target.route(/^https:\/\/fonts\.(googleapis|gstatic)\.com\//, route => {
    const url = new URL(route.request().url());
    const css = url.hostname === 'fonts.googleapis.com' && url.pathname === '/css2' ? /^Open Sans:ital,wght@0,(400|700)$/.exec(url.searchParams.get('family') ?? '')?.[1] as StoreWeight | undefined : undefined;
    if (css) return route.fulfill({ contentType: 'text/css', headers: CORS, body: `@font-face{font-family:'Open Sans';font-style:normal;font-weight:${css};src:url(${GSTATIC}${STORE_FONTS[css]}) format('truetype');}` });
    const file = WEIGHTS.find(w => url.href === GSTATIC + STORE_FONTS[w]);
    if (file) { served[file]++; return route.fulfill({ path: files[file], contentType: 'font/ttf', headers: CORS }); }
    return route.fulfill({ status: 404, contentType: 'text/plain', headers: CORS, body: 'blocked: the t16 checks serve only Open Sans 400 / 700, from the fixture store' });
  });
  return served;
}
