// SPDX-License-Identifier: AGPL-3.0-only
// T20 row 29: the file "Report a problem" saves on the user's machine. It holds no saved API key and no media bytes.
import { readKeys } from '../media/stock';
import { originOf } from '../settings/protocols';
import { ELEVENLABS, keyId, readProviders, SPEECH_KEY } from '../settings/providers';
import { getSecret } from '../settings/secrets';
import type { ProjectStore } from '../store/database';
import type { ProjectDocument } from '../store/model';
import { lastErrors } from './error-log';
import { conversationKey, type ConversationRow } from './store';

/** Vite's define writes these two in (vite.config.ts). */
declare const __APP_VERSION__: string, __APP_COMMIT__: string;
export const MAX_DESCRIPTION = 5000;

/** Every key saved in this browser, longest first, so a key that holds another one goes whole. A key that cannot be read stops the report. */
async function savedKeys(db: ProjectStore): Promise<string[]> {
  const { connections } = await readProviders(db), stock = await readKeys(db);
  const keys = await Promise.all([...connections.map(c => getSecret(keyId(c.id), originOf(c.baseUrl))), getSecret(SPEECH_KEY, ELEVENLABS.origin)]);
  return [...keys, ...Object.values(stock)].filter(key => !!key).map(key => key!).sort((a, b) => b.length - a.length);
}

// A data URL up to its end (a space, a quote or a bracket), or a long run of base64 text.
const MEDIA = /data:[\w.+-]+\/[^\s"')]+|[\w+/-]{256,}={0,2}/g;
const removed = (media: string) => `[${media.length} characters of media removed]`;
/** A copy with every text cleaned; `base64` is the field of an image block (agent results). A key of fewer than 8 characters stays in
 *  field names: a local server's dummy key such as "a" would break them all. */
function clean(value: unknown, keys: string[], name?: string): unknown {
  if (typeof value === 'string') return name === 'base64' ? removed(value) : keys.reduce((text, key) => text.replaceAll(key, '[key removed]'), value).replace(MEDIA, removed);
  if (Array.isArray(value)) return value.map(item => clean(item, keys));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [clean(key, keys.filter(k => k.length >= 8)), clean(item, keys, key)]));
  return value;
}
/** The text without the start of a saved key at its end (8 characters or more): the 5,000 limit can cut a pasted key. */
function withoutCutKey(text: string, keys: string[]): string {
  for (const key of keys) for (let n = key.length - 1; n >= 8; n--) if (text.endsWith(key.slice(0, n))) return `${text.slice(0, -n)}[key removed]`;
  return text;
}

export interface ReportOptions { db: ProjectStore; projectId: string; conversationId: string; project: ProjectDocument; description: string }
/** The report's JSON text. It reads the conversation's row itself: ChatStore's `load` would mark a running turn as interrupted. */
export async function buildReport({ db, projectId, conversationId, project, description }: ReportOptions): Promise<string> {
  const keys = await savedKeys(db), row = await db.row<ConversationRow>('settings', conversationKey(projectId, conversationId));
  const report = clean({
    createdAt: new Date().toISOString(), app: { version: __APP_VERSION__, commit: __APP_COMMIT__ }, description: description.slice(0, MAX_DESCRIPTION),
    conversation: row?.conversation ?? null, project, errors: lastErrors(),
    environment: {
      path: location.pathname, online: navigator.onLine, visibility: document.visibilityState, language: navigator.language,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, viewport: { width: innerWidth, height: innerHeight },
    },
  }, keys) as { description: string };
  // Only now: a whole key at the end is already gone, so no part of it can match first.
  report.description = withoutCutKey(report.description, keys);
  return JSON.stringify(report, null, 2);
}
