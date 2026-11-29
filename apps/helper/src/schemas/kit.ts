// SPDX-License-Identifier: AGPL-3.0-only
// Shared schema builders for schemas.ts and its tool-group files (T18). Objects are closed, as in schemas.ts's header.
export type Schema = Record<string, unknown>;
export type Tool = { name: string; description: string; inputSchema: Schema };

export const str = { type: 'string' }, num = { type: 'number' }, bool = { type: 'boolean' };
export const secs = (description: string) => ({ type: 'number', description });
export const ids = (description: string) => ({ type: 'array', items: str, minItems: 1, description });
export const obj = (properties: Record<string, unknown>, required: string[] = []): Schema => ({ type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false });
/** A 1-based page / positive count with an optional cap (contracts "max N"). */
export const count = (description: string, maximum?: number) => ({ type: 'integer', minimum: 1, ...(maximum === undefined ? {} : { maximum }), description });
