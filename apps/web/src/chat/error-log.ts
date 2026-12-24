// SPDX-License-Identifier: AGPL-3.0-only
// T20 row 29: the last errors shown to the user, in memory only, for "Report a problem". It imports nothing, so ui.tsx can call it.
export interface SeenError { at: string; text: string }
const LIMIT = 20;
let seen: SeenError[] = [];

export const recordError = (text: string): void => { seen = [...seen, { at: new Date().toISOString(), text }].slice(-LIMIT); };
export const lastErrors = (): SeenError[] => seen;
