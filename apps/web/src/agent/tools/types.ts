// SPDX-License-Identifier: AGPL-3.0-only
// T18 tool groups: the seam between the dispatcher (agent/executor) and each group module (assets, media, references,
// reads). A group exports `group: ToolGroup`; the executor wires the ledger, the project check and the stale-read gate.
import type { DetailsContext } from '../../analysis/details';
import type { SwapContext } from '../../analysis/multicam';
import type { AnalysisService } from '../../analysis/service';
import type { DryRun } from '../../mg/tools';
import type { ProjectStore } from '../../store/database';
import type { Runtime } from '../../timeline/runtime';
import type { ToolResult } from '../protocol';

export type ReadScope = 'timeline' | 'keyframes' | 'effects' | 'masks';
/** viewItemDetails', syncAndSwap's and the groups' store and analysis service (T19). */
export type AnalysisDeps = Pick<DetailsContext, 'store' | 'service'> & Pick<SwapContext, 'store' | 'service'>
  & { store: Pick<ProjectStore, 'row' | 'putRow' | 'media' | 'rows' | 'library' | 'attach'>; service: Pick<AnalysisService, 'rhythm' | 'syncOffset' | 'search'> };
export type ToolContext = {
  session: string;                         // the MCP session id ('default' when none)
  /** The open project's runtime (executor's watcher.sync()), pinned to the call: undefined when no project is open, or
   *  when another project (or none) was opened after the call started, so an async handler never writes into it. */
  runtime(): Runtime | undefined;
  asAgent<T>(fn: () => T): T;              // run an edit attributed to the agent (watcher.asAgent)
  markRead(scope: ReadScope, itemId?: string): void; // the stale-read gate's markRead for this session
  analysis(): Promise<AnalysisDeps>;       // { store, service }: the project store and the analysis service
  dryRun: DryRun;                          // the motion-graphic sandbox dry run (T08; executor's dryRun option)
  ui(): { selection: string[]; playheadMs: number }; // the user's selection and playhead (executor's ui option)
};
export type Handler = (input: Record<string, unknown>, ctx: ToolContext) => ToolResult | Promise<ToolResult>;
/** One tool group per module: `export const group: ToolGroup`. `noProject`: tools answered with no project open. */
export type ToolGroup = { handlers: Record<string, Handler>; noProject?: ReadonlySet<string> };
