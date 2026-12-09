// SPDX-License-Identifier: AGPL-3.0-only
// T16 W10 B: notify(text, { ms }) dismisses its notice after ms (apps/web/src/ui.tsx useNotices.add); without ms a notice stays, as
// for the 46 existing callers. Notifications is rendered to static HTML; zustand's hook is replaced by one that reads the store's current
// state (a server render would show the initial state only). Oracle:
//   "lane A (09:0x)" = ms is optional; a timed notice goes after ms, an untimed one stays; the timer goes with a manual dismiss.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

vi.mock('zustand', async importOriginal => {
  const z = await importOriginal<typeof import('zustand')>();
  return { ...z, create: (init: never) => { const api = z.createStore(init); return Object.assign(() => api.getState(), api); } };
});

import { Notifications, notify } from '../apps/web/src/ui';

const shown = () => renderToStaticMarkup(createElement(Notifications));

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('notify(text, { ms }) (lane A, 09:0x)', () => {
  it('a notice with ms is dismissed after ms, not before', () => {
    notify('timed notice', { ms: 8000 });
    expect(shown()).toContain('timed notice');
    vi.advanceTimersByTime(7999); expect(shown()).toContain('timed notice');
    vi.advanceTimersByTime(1); expect(shown()).not.toContain('timed notice');
  });
  it('a notice without ms stays', () => {
    notify('kept notice');
    vi.advanceTimersByTime(60_000);
    expect(shown()).toContain('kept notice');
    expect(vi.getTimerCount()).toBe(0);
  });
});
