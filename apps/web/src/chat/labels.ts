// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice 1: running and done labels, merged rows, "Used <tool>" (plan §1 row 7; §3.1; findings part 3 §43.5; gap G1). The words are in
// label-table.ts; a tool it does not know gets the §43.5 fallbacks (§2b C3). A failed call is its own row, never merged, and its label is
// the running label with "failed" after it.
import type { ToolResult } from '../agent/protocol';
import { LABELS } from './label-table';

export type ToolStatus = 'running' | 'done' | 'failed';
export interface ToolRow { callId: string; callIds: string[]; tool: string; label: string; count: number; status: ToolStatus }
export interface DoneCall { callId: string; tool: string; input: Record<string, unknown>; result: ToolResult }

/** A known tool's label, else the tool name split into words ("manage Track"). */
export function runningLabel(tool: string): string { return LABELS[tool]?.running ?? tool.replace(/([a-z0-9])([A-Z])/g, '$1 $2'); }
export function doneLabel(tool: string, input: Record<string, unknown>, result: ToolResult): string { return LABELS[tool]?.done?.(input, result) ?? `Used ${tool}`; }
/** Appends a finished call. It merges into the last row when that row is a done row of the same tool and the call succeeded: a
 *  countable tool adds up its objects when both labels are counts; else equal labels stay with the number of calls, and different ones become "Used <tool> (N×)". */
export function addRow(rows: ToolRow[], { callId, tool, input, result }: DoneCall): ToolRow[] {
  const last = rows.at(-1), status: ToolStatus = result.success ? 'done' : 'failed', known = LABELS[tool], count = known?.count?.(input, result) ?? 1;
  const label = status === 'done' ? doneLabel(tool, input, result) : `${runningLabel(tool)} failed`;
  if (status === 'done' && last?.status === 'done' && last.tool === tool) {
    const merged = last.count + count, callIds = [...last.callIds, callId], same = last.label.replace(/ \(\d+×\)$/, '') === label;
    const total = known?.total, sum = total && last.label === total(last.count) && label === total(count) ? total(merged) : undefined;
    return [...rows.slice(0, -1), { ...last, callIds, count: merged, label: sum ?? `${same ? label : `Used ${tool}`} (${callIds.length}×)` }];
  }
  return [...rows, { callId, callIds: [callId], tool, label, count, status }];
}
