// SPDX-License-Identifier: AGPL-3.0-only
// T18 schemas for the 14 tool-group tools (apps/helper/src/schemas/{assets,media,references,reads}.ts), through validate().
// Oracles: agent tool contracts §2 (each tool's parameter table: types, req, enums, "max N"), §3a items 3–4, §3h items 47–53,
// §3i item 57; agent tool results §4 rule 1 (schema first: wrong type, missing required field, enum value not allowed,
// out-of-range number → INVALID_TOOL_INPUT with details.errors[{path, code, message}] before the tab sees the call) and
// rule 2 (getEffectDetails without a name is the handler's "Missing effect name", not a schema refusal). Paths and codes in
// Xapp's stored form ($.items.0.type), as t18a-calls row 6. Rules the contracts give to the handler (one of assetId /
// assetIds, path safety, which reference, times outside the composition) pass the schema here.
// A tool that is not served yet has no compiled schema, so validate() passes everything for it: its refusal rows stay red
// until its group lands (U3 assets, U4 media, U5 references).
import { describe, expect, it } from 'vitest';
import { TOOLS, validate } from '../apps/helper/src/schemas';
import { CHAT_ONLY, SERVED_TOOLS } from '../apps/web/src/agent/protocol';

type Err = { path: string; code: string; message: string };
const invalid = (tool: string, errors: Err[]) => ({
  success: false, code: 'INVALID_TOOL_INPUT', error: `Invalid input for ${tool}`, message: errors.map(e => `${e.path}: ${e.message}`).join('; '), details: { errors },
});
/** Envelope plus each detail's path and code. The Ajv reason text waits on lane R's G5 (U1), so it is not pinned here. */
const shape = (r: any) => r && ({ success: r.success, code: r.code, error: r.error, errors: r.details?.errors?.map((e: Err) => ({ path: e.path, code: e.code })) });
const REQUIRED = (name: string) => `must have required property '${name}'`;
const ENUM = 'must be equal to one of the allowed values';
const req = (path: string, name: string): Err => ({ path, code: 'REQUIRED', message: REQUIRED(name) });
const type = (path: string, t: string): Err => ({ path, code: 'TYPE', message: `must be ${t}` });
const en = (path: string): Err => ({ path, code: 'ENUM', message: ENUM });
const max = (path: string, n: number): Err => ({ path, code: 'MAXIMUM', message: `must be <= ${n}` });
const min = (path: string, n: number): Err => ({ path, code: 'MINIMUM', message: `must be >= ${n}` });
const minItems = (path: string): Err => ({ path, code: 'MINITEMS', message: 'must NOT have fewer than 1 items' });
const extra = (path: string): Err => ({ path, code: 'ADDITIONALPROPERTIES', message: 'must NOT have additional properties' });

// T18 (C8 assertion-only edit): RC 11.5 Q6 (schemas.ts NULL_DETAILS): these tools' details entries carry details: null.
const NULL_DETAILS: string[] = ['context', 'viewItemDetails', 'captureFrame', 'fonts', 'listCaptionTemplates', 'listEffects', 'browsePresets', 'searchProjectAssets', 'searchUserLibrary', 'searchExternalMedia'];
const GROUP_TOOLS = ['addAssetToProject', 'searchProjectAssets', 'searchUserLibrary', 'viewProjectAssets', 'addExternalToProject', 'importFromAllowedDir', 'listAllowedDir',
  'searchExternalMedia', 'viewReferenceFrame', 'viewReferenceVideo', 'captureFrame', 'getEffectDetails', 'listEffects', 'setStatus'];

// [tool, valid inputs (contracts §2 tables), refusals [input, errors]]
const TABLE: [string, Record<string, unknown>[], [unknown, Err[]][]][] = [
  // contracts §2 addAssetToProject; T18 (C8 assertion-only edit): RC 8.1 G5 part 2a (E18): neither assetId nor assetIds is refused at $
  // (the RC 8.2 block below pins it). T18 r2 A1 (C8: the source changed, RC 10.2 A4, research l.2836, exclusive): both given is refused
  // like neither (the RC 8.2 block's E18 both row).
  ['addAssetToProject', [{ assetId: 'a1' }, { assetIds: ['a1', 'a2'] }], [
    [{ assetId: 5 }, [type('$.assetId', 'string')]],
    [{ assetIds: 'a1' }, [type('$.assetIds', 'array')]],
  ]],
  // contracts §2 searchProjectAssets: limit default 20 max 50, page 1-based, assetType enum, booleans; §3h item 48.
  ['searchProjectAssets', [{}, { query: 'a dog running on a beach', assetType: 'video', dateFrom: '2026-01-01', dateTo: '2026-02-01', location: 'Singapore', limit: 50, page: 2, previews: false, showResults: true }], [
    [{ limit: 51 }, [max('$.limit', 50)]],
    [{ page: 0 }, [min('$.page', 1)]],
    [{ assetType: 'document' }, [en('$.assetType')]],
    [{ showResults: 'yes' }, [type('$.showResults', 'boolean')]],
    [{ query: 5 }, [type('$.query', 'string')]],
  ]],
  // contracts §2 searchUserLibrary: the searchProjectAssets filters plus folder, no showResults; §3h item 49.
  ['searchUserLibrary', [{}, { folder: 'Trips/Bali' }, { query: 'sunset over water', assetType: 'image', limit: 50 }], [
    [{ limit: 51 }, [max('$.limit', 50)]],
    [{ folder: 5 }, [type('$.folder', 'string')]],
    [{ showResults: true }, [extra('$.showResults')]],
  ]],
  // contracts §2 viewProjectAssets: sortBy recordedAt | duration, order asc | desc, previews boolean.
  ['viewProjectAssets', [{}, { limit: 10, page: 2, sortBy: 'duration', order: 'desc', previews: false }], [
    [{ sortBy: 'name' }, [en('$.sortBy')]],
    [{ order: 'up' }, [en('$.order')]],
    [{ previews: 'no' }, [type('$.previews', 'boolean')]],
    [{ page: 0 }, [min('$.page', 1)]],
  ]],
  // contracts §2 addExternalToProject: items required; items[].candidateId and items[].type required (§3h item 53).
  ['addExternalToProject', [{ items: [{ candidateId: 'pexels:1', type: 'video', description: 'Waves at dusk.' }] }], [
    [{}, [req('$.items', 'items')]],
    [{ items: [{ candidateId: 'pexels:1' }] }, [req('$.items.0.type', 'type')]],
    [{ items: [{ type: 'video' }] }, [req('$.items.0.candidateId', 'candidateId')]],
    [{ items: [{ candidateId: 'pexels:1', type: 'gif' }] }, [en('$.items.0.type')]],
    [{ items: [{ candidate_id: 'pexels:1', candidateId: 'pexels:1', type: 'video' }] }, [extra('$.items.0.candidate_id')]], // agent spelling only (§3h item 53)
  ]],
  // contracts §2 importFromAllowedDir: paths required, contentType only footage; path safety is the handler's (§3i item 57).
  ['importFromAllowedDir', [{ paths: ['Footage/a.mp4'] }, { paths: ['Footage/a.mp4'], contentType: 'footage' }, { paths: ['../escape.mp4'] }, { paths: [] }], [ // T18 (C8 assertion-only edit): RC 11.5: paths has no minItems
    [{}, [req('$.paths', 'paths')]],
    [{ paths: ['Footage/a.mp4'], contentType: 'reference' }, [en('$.contentType')]],
    [{ paths: [5] }, [type('$.paths.0', 'string')]],
  ]],
  // contracts §2 listAllowedDir: path, filter enum[] (video, image, audio, other), limit number.
  ['listAllowedDir', [{}, { path: 'Footage/2026', filter: ['video', 'other'], limit: 10 }], [
    [{ filter: ['document'] }, [en('$.filter.0')]],
    [{ path: 5 }, [type('$.path', 'string')]],
    [{ limit: '10' }, [type('$.limit', 'number')]],
  ]],
  // contracts §2 searchExternalMedia: query and type required, count default 5 max 10 (§3h item 51).
  ['searchExternalMedia', [{ query: 'city at night', type: 'video' }, { query: 'rain', type: 'audio', count: 10 }], [
    [{}, [req('$.query', 'query'), req('$.type', 'type')]],
    [{ query: 'rain', type: 'gif' }, [en('$.type')]],
    [{ query: 'rain', type: 'audio', count: 11 }, [max('$.count', 10)]],
    [{ query: 'rain', type: 'audio', page: 2 }, [extra('$.page')]], // no paging (§3h item 51)
  ]],
  // contracts §2 viewReferenceFrame: timestamps required, referenceId optional.
  ['viewReferenceFrame', [{ timestamps: [1.5] }, { timestamps: [0, 2], referenceId: 'r1' }], [
    [{}, [req('$.timestamps', 'timestamps')]],
    [{ timestamps: ['1'] }, [type('$.timestamps.0', 'number')]],
    [{ timestamps: [1], referenceId: 5 }, [type('$.referenceId', 'string')]],
  ]],
  // contracts §2 viewReferenceVideo: referenceId, start / end (s), page (omitted = 1).
  ['viewReferenceVideo', [{}, { referenceId: 'r1', start: 2, end: 6 }, { page: 2 }], [
    [{ start: '1' }, [type('$.start', 'number')]],
    [{ referenceId: 5 }, [type('$.referenceId', 'string')]],
    [{ page: 0 }, [min('$.page', 1)]],
  ]],
  // contracts §2 captureFrame: quality standard | high; time range is the handler's. T18 (C8 assertion-only edit): RC 11.5 Q2: no maxItems,
  // six times pass the schema (the handler uses the first 5, RC 10.4 C2).
  ['captureFrame', [{}, { timestamps: [0, 1, 2, 3, 4], quality: 'high' }, { timestamps: [9999] }, { timestamps: [0, 1, 2, 3, 4, 5] }], [
    [{ quality: 'ultra' }, [en('$.quality')]],
    [{ timestamps: ['1'] }, [type('$.timestamps.0', 'number')]],
  ]],
  // contracts §2 getEffectDetails: effectNames / effectName (Y*: one of them, the handler's; results §4 rule 2).
  ['getEffectDetails', [{ effectNames: ['blur'] }, { effectName: 'blur' }, {}], [
    [{ effectName: 5 }, [type('$.effectName', 'string')]],
    [{ effectNames: [] }, [minItems('$.effectNames')]],
    [{ effectNames: [5] }, [type('$.effectNames.0', 'string')]],
  ]],
  // contracts §2 listEffects: itemType enum video, image, text, shape, motionGraphic.
  ['listEffects', [{}, { itemType: 'motionGraphic' }], [
    [{ itemType: 'audio' }, [en('$.itemType')]],
  ]],
  // contracts §2 setStatus: label required, detail string, done boolean.
  ['setStatus', [{ label: 'Cutting the intro' }, { label: 'Done', detail: 'Three cuts', done: true }], [
    [{}, [req('$.label', 'label')]],
    [{ label: '' }, [{ path: '$.label', code: 'MINLENGTH', message: 'must NOT have fewer than 1 characters' }]], // results §2 setStatus: empty label → INVALID_TOOL_INPUT
    [{ label: 'x', done: 'yes' }, [type('$.done', 'boolean')]],
    [{ label: 'x', detail: 5 }, [type('$.detail', 'string')]],
    [{ label: 5 }, [type('$.label', 'string')]],
  ]],
];

describe('t18 schemas: the 14 group tools (contracts §2, results §4 rule 1)', () => {
  it('the table covers exactly the 14 group tools', () => {
    expect(TABLE.map(r => r[0]).sort()).toEqual([...GROUP_TOOLS].sort());
  });

  for (const [tool, valid, refusals] of TABLE) {
    describe(tool, () => {
      it('is served with a schema (TOOLS has it)', () => {
        expect(TOOLS.map(t => t.name)).toContain(tool);
      });
      it('valid calls pass the schema', () => {
        for (const input of valid) expect(validate(tool, input), JSON.stringify(input)).toBeNull();
      });
      for (const [input, errors] of refusals)
        it(`refuses ${JSON.stringify(input)} at ${errors.map(e => e.path).join(', ')}`, () => {
          expect(shape(validate(tool, input))).toEqual(shape(invalid(tool, errors)));
        });
      it('the object is closed: an unknown field is ADDITIONALPROPERTIES on $.<field>', () => {
        const base = valid[0];
        const nul = NULL_DETAILS.includes(tool) ? { details: null } : {}; // T18 (C8 assertion-only edit): RC 11.5 Q6: read-only tools carry details: null on each detail
        expect((validate(tool, { ...base, zz_unknown: 1 }) as any)?.details?.errors).toContainEqual({ ...extra('$.zz_unknown'), ...nul });
      });
    });
  }
});

// contracts §2 editAllCaptionStyles: textAlign left | center | right (l.373, §3c item 12 l.1016), fontStyle normal | italic (l.367);
// no top-level font. The nested `properties` object has no doc line either way, so it is not pinned. editProperties keeps its own enums.
describe('t18 schemas: editAllCaptionStyles top-level style enums (U1, contracts l.367, l.373, §3c item 12)', () => {
  it('textAlign left / center / right and fontStyle normal / italic pass', () => {
    for (const textAlign of ['left', 'center', 'right']) expect(validate('editAllCaptionStyles', { trackId: 'C1', textAlign }), textAlign).toBeNull();
    for (const fontStyle of ['normal', 'italic']) expect(validate('editAllCaptionStyles', { trackId: 'C1', fontStyle }), fontStyle).toBeNull();
  });
  it('textAlign justify is ENUM at $.textAlign', () => {
    expect(shape(validate('editAllCaptionStyles', { trackId: 'C1', textAlign: 'justify' }))).toEqual(shape(invalid('editAllCaptionStyles', [en('$.textAlign')])));
  });
  it('fontStyle oblique is ENUM at $.fontStyle', () => {
    expect(shape(validate('editAllCaptionStyles', { trackId: 'C1', fontStyle: 'oblique' }))).toEqual(shape(invalid('editAllCaptionStyles', [en('$.fontStyle')])));
  });
  it('a top-level font is ADDITIONALPROPERTIES at $.font', () => {
    expect(shape(validate('editAllCaptionStyles', { trackId: 'C1', font: 'Inter' }))).toEqual(shape(invalid('editAllCaptionStyles', [extra('$.font')])));
  });
  it('control: editProperties still accepts textAlign justify and fontStyle oblique', () => {
    expect(validate('editProperties', { itemId: 't1', properties: { textAlign: 'justify', fontStyle: 'oblique' } })).toBeNull();
  });
});

// RC 8.1 G5 / G10 (U1, lane R): combination refusals in Xapp's text. Top message head "$" (8.1 l.146), one detail at the named path.
describe('t18 schemas: RC 8.1 combination refusals (G5, G10)', () => {
  const comb = (tool: string, path: string, message: string, head: string) => ({ ...invalid(tool, [{ path, code: 'INVALID_COMBINATION', message }]), message: `${head}: ${message}` });
  const BOUNDS = { width: 10, height: 10 };
  it('createMask: a shape or points without timelineSeconds is $.timelineSeconds INVALID_COMBINATION (G10, K03)', () => {
    const text = 'timelineSeconds is required for shape and custom-point masks';
    expect(validate('createMask', { itemId: 'v1', shape: 'rectangle', bounds: BOUNDS })).toEqual(comb('createMask', '$.timelineSeconds', text, '$.timelineSeconds'));
    const points = [0, 1, 2].map(i => ({ anchor: { x: i, y: i * i } }));
    expect(validate('createMask', { itemId: 'v1', points })).toEqual(comb('createMask', '$.timelineSeconds', text, '$.timelineSeconds'));
    expect(validate('createMask', { itemId: 'v1', shape: 'rectangle', bounds: BOUNDS, timelineSeconds: 0 })).toBeNull();
  });
  it('addMedia / addLayout / addText: insertAfterItemId with trackId or timelineStart (8.1 l.135, E02 / E12 / E06)', () => {
    const text = 'insertAfterItemId cannot be combined with trackId or timelineStart';
    for (const [tool, base] of [['addMedia', { assetId: 'a' }], ['addLayout', { layoutType: 'grid-2x2' }], ['addText', { textContent: 'Hi', duration: 3 }]] as const) {
      expect(validate(tool, { ...base, insertAfterItemId: 'v1', trackId: 't' }), tool).toEqual(comb(tool, '$.insertAfterItemId', text, '$'));
      expect(validate(tool, { ...base, insertAfterItemId: 'v1', timelineStart: 1 }), tool).toEqual(comb(tool, '$.insertAfterItemId', text, '$'));
    }
  });
  it('addShape: shape and points together (8.1 l.136, E08)', () => {
    const points = [0, 1, 2].map(i => ({ x: i, y: i * i }));
    expect(validate('addShape', { shape: 'star', bounds: { width: 100, height: 100 }, points, trackId: 't' })).toEqual(comb('addShape', '$.shape', 'provide exactly one of shape or points', '$'));
  });
  it('reorderItems: beforeItemId and afterItemId together (8.1 l.142, G12 / G13)', () => {
    expect(validate('reorderItems', { itemIds: ['a'], beforeItemId: 'b', afterItemId: 'c' })).toEqual(comb('reorderItems', '$.beforeItemId', 'provide exactly one of beforeItemId or afterItemId', '$'));
  });
  it('control: moveItem keeps the generic clash text with its own path head', () => {
    expect(validate('moveItem', { itemId: 'v1', beforeItemId: 'a', afterItemId: 'b' })).toEqual(comb('moveItem', '$.beforeItemId', 'cannot be combined with afterItemId', '$.beforeItemId'));
  });
});

// RC 8.1 G5 part 2a (texts l.136–145; inputs and paths from lane R part 2a through lane G, RC 8.2): the "neither" and
// cross-field rules. One INVALID_COMBINATION detail each; the top-message head is the detail path. Full-object compare.
describe('t18 schemas: RC 8.2 part 2a combination rules (E08, E09, E18, F11, G09, G12, L16, L24)', () => {
  const rule = (tool: string, path: string, message: string) => invalid(tool, [{ path, code: 'INVALID_COMBINATION', message }]);
  const ROWS: [string, string, Record<string, unknown>, string, string][] = [
    ['E08', 'addShape', { trackId: 'O1', timelineStart: 0 }, '$', 'provide exactly one of shape or points'],
    ['E09', 'addShape', { shape: 'star', trackId: 'O1', timelineStart: 0, duration: 2 }, '$.bounds', 'bounds is required with a preset shape'],
    ['E18', 'addAssetToProject', {}, '$', 'provide exactly one of assetId or assetIds'],
    // T18 r2 A1: RC 10.2 A4 (research l.2836: exclusive); text and path are E18's (l.2619), the both-given case is not stored (ruling A1).
    ['E18', 'addAssetToProject', { assetId: 'a1', assetIds: ['a2'] }, '$', 'provide exactly one of assetId or assetIds'],
    ['F11', 'manageTrackGroup', { action: 'hide', groupId: 'g' }, '$.value', 'hiding or locking requires value'],
    ['F11', 'manageTrackGroup', { action: 'lock', groupId: 'g' }, '$.value', 'hiding or locking requires value'],
    ['G09', 'moveItem', { itemIds: ['a', 'b'], to: 50 }, '$.to', 'absolute to is only valid for a single item'],
    ['G12', 'reorderItems', { itemIds: ['a'] }, '$', 'provide exactly one of beforeItemId or afterItemId'],
    ['L16', 'addCaptions', { sourceItems: ['v1'] }, '$.trackId', 'trackId is required unless splitBySpeaker is true'],
    ['L24', 'syncAndSwap', { sourceAssetId: 'a', targetItemId: 'v1', trackId: 't', from: 14, to: 10 }, '$.to', 'to must be greater than from'],
    ['L24', 'syncAndSwap', { sourceAssetId: 'a', targetItemId: 'v1', trackId: 't', from: 10, to: 10 }, '$.to', 'to must be greater than from'], // to <= from
  ];
  for (const [id, tool, input, path, message] of ROWS)
    it(`${id} ${tool} ${JSON.stringify(input)} → ${path}: ${message}`, () => { expect(validate(tool, input)).toEqual(rule(tool, path, message)); });
  it('the passing side of each rule', () => {
    for (const [tool, input] of [
      ['addShape', { shape: 'star', bounds: { width: 10, height: 10 }, trackId: 'O1' }], ['addAssetToProject', { assetId: 'a1' }],
      ['manageTrackGroup', { action: 'hide', groupId: 'g', value: true }], ['moveItem', { itemId: 'a', to: 50 }], ['moveItem', { itemIds: ['a'], to: 50 }],
      ['reorderItems', { itemIds: ['a'], afterItemId: 'b' }], ['addCaptions', { splitBySpeaker: true }], ['addCaptions', { trackId: 'C1' }],
      ['syncAndSwap', { sourceAssetId: 'a', targetItemId: 'v1', trackId: 't', from: 10, to: 14 }],
    ] as const) expect(validate(tool, input), `${tool} ${JSON.stringify(input)}`).toBeNull();
  });
});

// T18 r2 A3: results l.1434 (a fractional page / limit is INVALID_TOOL_INPUT, not rounded); ruling A3: count() (schemas/kit.ts) becomes
// integer for every caller. Ajv's type keyword: code TYPE, "must be integer"; 2.5 keeps minimum and maximum satisfied, so it is the one
// entry. details: null on the NULL_DETAILS tools (RC 11.5 Q6). Full-object compare.
describe('t18 schemas: count() fields are integers (results l.1434, ruling A3)', () => {
  const ROWS: [string, Record<string, unknown>, string][] = [
    ['viewProjectAssets', { limit: 2.5 }, '$.limit'], ['viewProjectAssets', { limit: 10, page: 2.5 }, '$.page'],
    ['searchProjectAssets', { limit: 2.5 }, '$.limit'], ['searchProjectAssets', { page: 2.5 }, '$.page'],
    ['searchUserLibrary', { limit: 2.5 }, '$.limit'], ['searchUserLibrary', { page: 2.5 }, '$.page'],
    ['listAllowedDir', { limit: 2.5 }, '$.limit'],
    ['searchExternalMedia', { query: 'rain', type: 'audio', count: 2.5 }, '$.count'],
    ['viewReferenceVideo', { page: 2.5 }, '$.page'],
  ];
  for (const [tool, input, path] of ROWS)
    it(`${tool} ${JSON.stringify(input)} is TYPE "must be integer" at ${path}`, () => {
      const e = type(path, 'integer'), r = invalid(tool, [e]);
      expect(validate(tool, input)).toStrictEqual(NULL_DETAILS.includes(tool) ? { ...r, details: { errors: [{ ...e, details: null }] } } : r);
    });
});

// T18 (C8 assertion-only edit): RC 11.5 Q1 (D05 / D09): a string include is checked against a pattern; the array form still passes. Q6: details: null on
// the read-only tools' entries, no details key elsewhere. Full-object compare.
describe('t18 schemas: RC 11.5 include patterns and details: null (D05, D09, Q6)', () => {
  const pattern = (tool: string, re: string) => {
    const message = `must match pattern "${re}"`;
    return { ...invalid(tool, [{ path: '$.include', code: 'PATTERN', message }]), details: { errors: [{ path: '$.include', code: 'PATTERN', message, details: null }] } };
  };
  const CTX = 'content|transcript|transcript_words|effects|keyframes|masks', VID = 'general|analysis|transcript|keyframes|masks|effects|beats';
  it('D05 context include "thumbnails" is PATTERN at $.include', () => {
    expect(validate('context', { include: 'thumbnails' })).toStrictEqual(pattern('context', `^(?:${CTX})(?:\\s*,\\s*(?:${CTX}))*$`));
  });
  it('D09 viewItemDetails include "content" is PATTERN at $.include', () => {
    expect(validate('viewItemDetails', { itemId: 'v1', include: 'content' })).toStrictEqual(pattern('viewItemDetails', `^(?:${VID})(?:\\s*,\\s*(?:${VID}))*$`));
  });
  it('the array form and a valid string still pass', () => {
    expect(validate('context', { include: ['content', 'masks'] })).toBeNull(); expect(validate('context', { include: 'content, masks' })).toBeNull();
    expect(validate('viewItemDetails', { itemId: 'v1', include: ['beats'] })).toBeNull(); expect(validate('viewItemDetails', { itemId: 'v1', include: 'general,beats' })).toBeNull();
  });
  it('a read-only tool refusal carries details: null; control: setStatus REQUIRED has no details key', () => {
    expect(validate('listEffects', { itemType: 'audio' })).toStrictEqual({ ...invalid('listEffects', [en('$.itemType')]), details: { errors: [{ ...en('$.itemType'), details: null }] } });
    expect(validate('setStatus', {})).toStrictEqual(invalid('setStatus', [req('$.label', 'label')]));
  });
});

describe('t18 schemas: served order and the chat-only pair', () => {
  // The 46 tools served before T18, in TOOL_LIST declaration order (t18a-helper's SERVED constant, before T18's C8 edits).
  const FIRST_46 = ['addCaptions', 'addLayout', 'addMedia', 'addMotionGraphic', 'addShape', 'addText', 'applyPreset', 'applyTransition', 'browsePresets', 'changeTrack', 'cloneItem', 'consolidateTracks', 'context',
    'deleteItems', 'editAllCaptionStyles', 'editLayout', 'editMotionGraphic', 'editProperties', 'fonts', 'getHelpSection', 'listCaptionTemplates', 'manageMarkers', 'manageTrack', 'manageTrackGroup', 'moveItem', 'reorderItems',
    'resizeCanvas', 'searchHelpDocs', 'setTimeRemap', 'slipItem', 'splitItem', 'syncAndSwap', 'transformItem', 'trimItem', 'viewItemDetails', 'writeEffects', 'writeKeyframes', 'writeShapePoints',
    'createMask', 'editMaskProperties', 'removeMask', 'writeMaskPoints', 'viewMaskFrame', 'previewSmartMask', 'trackSmartMask', 'removeBackground'];

  it('the first 46 served tools keep their order; then T23\'s 3; every later one is a group tool', () => {
    const names = TOOLS.map(t => t.name);
    expect(names.slice(0, 46)).toEqual(FIRST_46);
    expect(names.slice(46, 49)).toEqual(['getAgentOverview', 'loadSkill', 'workspace']); // T23 (GUIDE_TOOL_LIST) on master, spread before the T18 groups; served 65 = 46 + 3 T23 + 14 T18 + 2 T16
    for (const name of names.slice(49, 63)) expect(GROUP_TOOLS, name).toContain(name);
  });

  it('TOOLS lists exactly SERVED_TOOLS (no schema without a served name, no served name without a schema)', () => {
    expect(TOOLS.map(t => t.name).sort()).toEqual([...SERVED_TOOLS].sort());
  });

  it('the chat-only pair (getMotionGraphicCode, editMotionGraphicCode) is never served and has no MCP schema (contracts §4)', () => {
    expect([...CHAT_ONLY].sort()).toEqual(['editMotionGraphicCode', 'getMotionGraphicCode']);
    for (const name of CHAT_ONLY) {
      expect(SERVED_TOOLS as readonly string[], name).not.toContain(name);
      expect(TOOLS.map(t => t.name), name).not.toContain(name);
    }
  });
});
