// SPDX-License-Identifier: AGPL-3.0-only
// T20 row 32: the most tool calls one chat turn may run. Its own settings row, so a save of the providers row never writes it back.
import type { ProjectStore } from '../store/database';

export const DEFAULT_CAP = 100, MAX_CAP = 1000;
const ID = 'chat-cap';

/** The stored cap; 100 with none. */
export async function readCap(db: Pick<ProjectStore, 'row'>): Promise<number> { return (await db.row<{ cap: number }>('settings', ID))?.cap ?? DEFAULT_CAP; }
/** Stores a whole number from 1 to 1,000. Anything else is refused: false, and the stored cap stays. */
export async function saveCap(db: Pick<ProjectStore, 'putRow'>, cap: number): Promise<boolean> {
  if (!Number.isInteger(cap) || cap < 1 || cap > MAX_CAP) return false;
  await db.putRow('settings', { id: ID, cap });
  return true;
}
