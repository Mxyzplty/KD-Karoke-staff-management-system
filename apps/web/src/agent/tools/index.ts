// SPDX-License-Identifier: AGPL-3.0-only
// The T18 tool groups, merged for the executor: one handler per tool name, and the names answered with no project open.
import { group as assets } from './assets';
import { group as media } from './media';
import { group as reads } from './reads';
import { group as references } from './references';
import type { Handler, ToolGroup } from './types';

const GROUPS: ToolGroup[] = [assets, media, reads, references];

export const GROUP_HANDLERS: ReadonlyMap<string, Handler> = new Map(GROUPS.flatMap(g => Object.entries(g.handlers)));
export const GROUP_NO_PROJECT: ReadonlySet<string> = new Set(GROUPS.flatMap(g => [...(g.noProject ?? [])]));
