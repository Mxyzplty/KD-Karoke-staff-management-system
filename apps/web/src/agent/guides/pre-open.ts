// SPDX-License-Identifier: AGPL-3.0-only
// T23 getAgentOverview's refusal before a project opens, in a module with no Vite import so the G-03 replay (parity/g03.ts, T27
// c001) runs the same function as the tool (lane A, item 86, 18:00). Moved as is from overview.ts.
import type { ToolResult } from '../protocol';

/** Stored message (error codes l.58). */
export const PROJECT_FORBIDDEN = 'Open a project owned by your signed-in account.';

/** No project open: PROJECT_FORBIDDEN (contracts l.75, results §7 and l.1713, error codes l.58; RC 11.1 A1). Undefined once one is. */
export const preOpenRefusal = (projectId: string | null): ToolResult | undefined =>
  projectId ? undefined : { success: false, code: 'PROJECT_FORBIDDEN', error: PROJECT_FORBIDDEN };
