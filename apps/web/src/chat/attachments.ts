// SPDX-License-Identifier: AGPL-3.0-only
// T20 attachments (row 31): the files of a message, their limit and kinds, and their parts in the request body. The bytes live in a
// `settings` row of their own (`fileKey`); a stored conversation holds only name, type and size.
import type { Protocol } from '../settings/protocols';
import { imagePart } from './images';
import type { ChatMessage } from './provider';

/** `data` is base64, present only on the way to the store and in a request. */
export interface ChatAttachment { id: string; name: string; type: string; size: number; data?: string }
export interface FileRow { id: string; file: ChatAttachment }
/** All files of one message together, in file bytes. */
export const ATTACHMENT_LIMIT = 16 * 1024 * 1024;
export const fileKey = (projectId: string, conversationId: string, id: string) => `chatfile:${projectId}:${conversationId}:${id}`;

const PDF = 'application/pdf', IMAGES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
export const isText = (type: string) => type.startsWith('text/') || type === 'application/json';
/** For a file the system gives no type or a foreign one, as Windows does for CSV, SRT and Markdown. */
const BY_EXTENSION = new Map([
  ['png', 'image/png'], ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'], ['webp', 'image/webp'], ['gif', 'image/gif'], ['pdf', PDF],
  ['txt', 'text/plain'], ['srt', 'text/plain'], ['vtt', 'text/vtt'], ['md', 'text/markdown'], ['csv', 'text/csv'], ['json', 'application/json'],
]);
const typeOf = (file: File) => {
  const type = file.type.split(';')[0].toLowerCase();
  return isText(type) || type === PDF || IMAGES.includes(type) ? type : BY_EXTENSION.get(file.name.split('.').at(-1)!.toLowerCase());
};
function toBase64(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function toText(base64: string) {
  const raw = atob(base64), bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  // Windows programs save text as UTF-16 with a byte order mark.
  return new TextDecoder(bytes[0] === 0xFF && bytes[1] === 0xFE ? 'utf-16le' : bytes[0] === 0xFE && bytes[1] === 0xFF ? 'utf-16be' : 'utf-8').decode(bytes);
}

/** `current` plus every file that may be added, and one sentence per file that may not. */
export async function pickFiles(current: ChatAttachment[], files: File[]): Promise<{ files: ChatAttachment[]; refused: string | null }> {
  const kept = [...current], refused: string[] = [];
  for (const file of files) {
    const { name, size } = file, type = typeOf(file);
    if (!type) { refused.push(`${name} can't be attached: only PNG, JPEG, WebP and GIF pictures, PDF files and text files can.`); continue; }
    if (!size) { refused.push(`${name} is empty.`); continue; }
    if (kept.reduce((n, f) => n + f.size, size) > ATTACHMENT_LIMIT) { refused.push(`${name} wasn't added: the files of one message can be 16 MB together.`); continue; }
    const buffer = await file.arrayBuffer().catch(() => null);
    if (buffer) kept.push({ id: crypto.randomUUID(), name, type, size, data: toBase64(buffer) });
    else refused.push(`${name} couldn't be read.`);
  }
  return { files: kept, refused: refused.length ? refused.join(' ') : null };
}

const textPart = (protocol: Protocol, text: string) => protocol === 'gemini' ? { text } : { type: 'text', text };
function filePart(protocol: Protocol, { name, type, data }: ChatAttachment): unknown {
  if (data === undefined) return textPart(protocol, `[Attached file, not included in this request: ${name} (${type})]`);
  if (isText(type)) return textPart(protocol, `Attached file ${name}:\n${toText(data)}`);
  if (type !== PDF) return imagePart(protocol, { mimeType: type, base64: data });
  if (protocol === 'anthropic') return { type: 'document', source: { type: 'base64', media_type: type, data } };
  if (protocol === 'gemini') return { inlineData: { mimeType: type, data } };
  return { type: 'file', file: { filename: name, file_data: `data:${type};base64,${data}` } };
}
/** A user message's parts: its files, then its text; a blank text beside a file has no part (Anthropic refuses one). */
export const userParts = (protocol: Protocol, message: { text: string; attachments?: ChatAttachment[] }): unknown[] =>
  [...(message.attachments ?? []).map(a => filePart(protocol, a)), ...(message.attachments?.length && !message.text.trim() ? [] : [textPart(protocol, message.text)])];

export const withoutBytes = ({ data: _, ...rest }: ChatAttachment): ChatAttachment => rest;
/** Fills the bytes in for a request. A row that is gone or can't be read leaves the file without them, so it goes out as a note. */
export const withData = (messages: ChatMessage[], read: (id: string) => Promise<ChatAttachment | undefined>): Promise<ChatMessage[]> =>
  Promise.all(messages.map(async m => m.role === 'user' && m.attachments
    ? { ...m, attachments: await Promise.all(m.attachments.map(async a => a.data === undefined ? await read(a.id).catch(() => undefined) ?? a : a)) } : m));
/** The messages with no bytes before index `end`. */
export const withoutData = (messages: ChatMessage[], end: number): ChatMessage[] =>
  messages.map((m, i) => i < end && m.role === 'user' && m.attachments ? { ...m, attachments: m.attachments.map(withoutBytes) } : m);
