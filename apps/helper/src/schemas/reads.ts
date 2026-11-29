// SPDX-License-Identifier: AGPL-3.0-only
// T18 reads and the status line (contracts listEffects, getEffectDetails, captureFrame, setStatus; results §2 setStatus, §6 G-02
// captureFrame row). getEffectDetails with no name is the handler's ("Missing effect name", results §4 rule 2); captureFrame
// times outside the composition are the handler's (TIME_OUT_OF_RANGE). captureFrame's quality is refused here; its count is not:
// no stored call sends more than 5 and the declaration has no bound (RC 11.5 Q6), so the handler's silent cut to 5 (RC 10.4 C2) answers it.
import { ids, obj } from './kit';
import type { Tool } from './kit';

export const READ_TOOLS: Tool[] = [
  { name: 'captureFrame', description: 'Rendered editor frames as images, to check the composed result. Each time snaps to the nearest frame; the default is the user\'s playhead. Read-only.',
    inputSchema: obj({ timestamps: { type: 'array', items: { type: 'number' }, description: 'Timeline seconds inside the composition; only the first 5 are captured' },
      quality: { enum: ['standard', 'high'], description: 'high only for fine detail (default standard)' } }) },
  { name: 'getEffectDetails', description: 'The full description of effects: what they do, which item types take them and each parameter\'s schema. Read-only.',
    inputSchema: obj({ effectNames: ids('Effect ids from listEffects'), effectName: { type: 'string', description: 'One effect id' } }) },
  { name: 'listEffects', description: 'Effect ids by category, optionally only those an item type takes. Read-only.',
    inputSchema: obj({ itemType: { enum: ['video', 'image', 'text', 'shape', 'motionGraphic'], description: 'Only effects for this item type' } }) },
  { name: 'setStatus', description: 'Set the one status line above the conversation for work that spans several messages; each call replaces it. Upload and render progress show on their own and take precedence.',
    inputSchema: obj({ label: { type: 'string', minLength: 1, description: 'The line, short' }, detail: { type: 'string', description: 'A quieter second line' },
      done: { type: 'boolean', description: 'The work is finished; the line clears shortly after' } }, ['label']) },
];
