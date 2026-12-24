// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice 1: running and done labels, merged rows, "Used <tool>" (plan §1 row 7; §3.1; findings part 3 §43.5; gap G1). Our own
// words in the shape of the tracked examples. Slice 1 labels deleteItems, splitItem and moveItem; every other tool gets the §43.5
// fallbacks (§2b C3). A failed call is its own row, never merged.
import type { ToolResult } from '../agent/protocol';

export type ToolStatus = 'running' | 'done' | 'failed';
export interface ToolRow { callId: string; callIds: string[]; tool: string; label: string; count: number; status: ToolStatus }
export interface DoneCall { callId: string; tool: string; input: Record<string, unknown>; result: ToolResult }
const LABELS: Record<string, [running: string, done: string]> = { deleteItems: ['Deleting items', 'Deleted'], splitItem: ['Splitting item', 'Split'], moveItem: ['Moving item', 'Moved'] };
const objects = (input: Record<string, unknown>) => Array.isArray(input.itemIds) ? input.itemIds.length : 1;
const past = (tool: string, count: number, calls = 1) => LABELS[tool] ? `${LABELS[tool][1]} ${count} item${count === 1 ? '' : 's'}` : calls > 1 ? `Used ${tool} (${calls}×)` : `Used ${tool}`;

/** A known tool's label, else the tool name split into words ("manage Track"). */
export function runningLabel(tool: string): string { return LABELS[tool]?.[0] ?? tool.replace(/([a-z0-9])([A-Z])/g, '$1 $2'); }
export function doneLabel(tool: string, input: Record<string, unknown>, _result: ToolResult): string { return past(tool, objects(input)); }
/** Appends a finished call. It merges into the last row when that row is a done row of the same tool and the call succeeded: a
 *  known tool adds its object count, any other tool counts calls ("Used <tool> (N×)"). */
export function addRow(rows: ToolRow[], call: DoneCall): ToolRow[] {
  const last = rows.at(-1), status: ToolStatus = call.result.success ? 'done' : 'failed';
  const count = LABELS[call.tool] ? objects(call.input) : 1;
  if (status === 'done' && last?.status === 'done' && last.tool === call.tool) {
    const merged = last.count + count;
    return [...rows.slice(0, -1), { ...last, callIds: [...last.callIds, call.callId], count: merged, label: past(call.tool, merged, merged) }];
  }
  return [...rows, { callId: call.callId, callIds: [call.callId], tool: call.tool, label: doneLabel(call.tool, call.input, call.result), count, status }];
}
