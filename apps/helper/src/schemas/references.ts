// SPDX-License-Identifier: AGPL-3.0-only
// T18 reference-video tools (contracts viewReferenceVideo, viewReferenceFrame; §3h item 50). Which reference, and times outside
// it, are the handler's (NO_REFERENCE_ATTACHED, REFERENCE_ID_REQUIRED, skipped[]; results §2).
import { count, obj, secs } from './kit';
import type { Tool } from './kit';

const referenceId = { type: 'string', description: 'Which attached reference (not needed when only one is attached)' };

export const REFERENCE_TOOLS: Tool[] = [
  { name: 'viewReferenceFrame', description: 'Frames of an attached reference video at the given times, as images. Style input only, never timeline material. Read-only.',
    inputSchema: obj({ timestamps: { type: 'array', items: { type: 'number' }, minItems: 1, description: 'Reference seconds, e.g. times from viewReferenceVideo' }, referenceId }, ['timestamps']) },
  { name: 'viewReferenceVideo', description: 'Read an attached reference video: summary, sections, timed segments with frames, labelled cuts, transcript and the user\'s notes. start / end close-read a range. With several attached and no referenceId, lists them. Read-only.',
    inputSchema: obj({ referenceId, start: secs('Range start, reference seconds'), end: secs('Range end, reference seconds'), page: count('Segment page (default 1, which also holds the summary and transcript)') }) },
];
