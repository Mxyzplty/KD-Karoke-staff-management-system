// SPDX-License-Identifier: AGPL-3.0-only
// T27 slice 2, c001: getAgentOverview's refusal before a project opens, moved as is out of overview.ts into a guides module with
// no Vite import (lane A, item 86, 18:00, ruling 1), so the G-03 replay (parity/g03.ts) calls the same function the tool calls.
// Oracle: the stored refusal, isError true: {success:false, code:"PROJECT_FORBIDDEN", error:"Open a project owned by your
// signed-in account."} (reference compares and facts l.3083, [S G-03 c001]). tests/t23-skills.test.ts and t23-wiring.test.ts
// keep pinning the tool's own behaviour.
import { describe, expect, it } from 'vitest';
import { PROJECT_FORBIDDEN, preOpenRefusal } from '../apps/web/src/agent/guides/pre-open';

const REFUSAL = { success: false, code: 'PROJECT_FORBIDDEN', error: 'Open a project owned by your signed-in account.' };

describe('preOpenRefusal (T27 c001; the landed getAgentOverview refusal, moved)', () => {
  it('refuses with PROJECT_FORBIDDEN and the stored text, in the landed key order, when no project is open', () => {
    expect(PROJECT_FORBIDDEN).toBe(REFUSAL.error);
    for (const projectId of [null, '']) expect(JSON.stringify(preOpenRefusal(projectId))).toBe(JSON.stringify(REFUSAL));
  });

  it('returns nothing once a project is open', () => {
    expect(preOpenRefusal('p1')).toBeUndefined();
  });
});
