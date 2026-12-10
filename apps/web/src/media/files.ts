// SPDX-License-Identifier: AGPL-3.0-only
// Upload rules (findings part 2 §25) and the allowed-folder path validator (tool contracts §3i item 57).
import { mediaError } from './codes';
import type { Asset } from '../store/model';

const VIDEO = ['.mp4', '.mov', '.avi', '.webm', '.mkv', '.m4v'];
const IMAGE = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.heic', '.svg', '.bmp', '.tiff'];
// §25 says "audio types also accepted" without a list: these are the common audio containers (stated assumption).
const AUDIO = ['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.oga', '.opus', '.flac', '.weba', '.ac3', '.eac3'];
const RAW = ['.cr2', '.cr3', '.nef', '.nrw', '.arw', '.srf', '.sr2', '.dng', '.raf', '.orf', '.rw2', '.pef', '.srw', '.x3f', '.3fr', '.iiq', '.erf', '.kdc', '.mrw', '.raw'];
export const extension = (name: string) => { const i = name.lastIndexOf('.'); return i > 0 ? name.slice(i).toLowerCase() : ''; };
/** Kind by extension, else by MIME type; null when not video/image/audio. */
export function mediaKind(name: string, mimeType = ''): Asset['type'] | null {
  const ext = extension(name);
  if (VIDEO.includes(ext)) return 'video';
  if (IMAGE.includes(ext)) return 'image';
  if (AUDIO.includes(ext)) return 'audio';
  const kind = mimeType.split('/')[0];
  return kind === 'video' || kind === 'image' || kind === 'audio' ? kind : null;
}
export const isAllowedUpload = (name: string) => [...VIDEO, ...IMAGE, ...AUDIO].includes(extension(name));
export const acceptAttribute = [...VIDEO, ...IMAGE, ...AUDIO].join(',');
// Xapp's fallback map, its 18 entries exactly (T33; reference compares §12.3). It is narrower than the upload lists above.
const MIME: Record<string, string> = { '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.avi': 'video/x-msvideo', '.webm': 'video/webm', '.mkv': 'video/x-matroska',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.heic': 'image/heic',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.flac': 'audio/flac' };
/** The allowed-folder kinds by extension (reference compares §10.3): the 18 extensions of the map. */
export const FOLDER_EXT = Object.fromEntries(Object.entries(MIME).map(([ext, type]) => [ext, type.split('/')[0]])) as Record<string, Asset['type']>;
// Ours, for typing content we decode or mount (the probe, a motion graphic's asset URL): the map plus the other accepted extensions.
const CONTENT: Record<string, string> = { ...MIME, '.svg': 'image/svg+xml', '.bmp': 'image/bmp', '.tiff': 'image/tiff',
  '.oga': 'audio/ogg', '.opus': 'audio/ogg', '.weba': 'audio/webm', '.ac3': 'audio/ac3', '.eac3': 'audio/eac3' };
/** The stored MIME type: a blank or application/octet-stream type is filled from Xapp's map; any other given type is kept. */
export const mimeFor = (name: string, given = '') => (given && given !== 'application/octet-stream' ? given : MIME[extension(name)]) || 'application/octet-stream';
/** The same rule over our full table. Never the stored type. */
export const contentType = (name: string, given = '') => (given && given !== 'application/octet-stream' ? given : CONTENT[extension(name)]) || 'application/octet-stream';
/** Refusals raised before any bytes are stored. The 1-byte read proves the picked file is still readable (§13). */
export async function checkUploadable(file: File): Promise<Asset['type']> {
  if (RAW.includes(extension(file.name))) throw mediaError('UNSUPPORTED_RAW');
  const kind = isAllowedUpload(file.name) ? mediaKind(file.name, file.type) : null;
  if (!kind) throw mediaError('UNSUPPORTED_FORMAT');
  if (file.size === 0) throw mediaError('EMPTY_OBJECT');
  try { await file.slice(0, 1).arrayBuffer(); } catch { throw mediaError('SOURCE_FILE_UNREADABLE'); }
  return kind;
}
/** `<base>_<n><ext>` with the smallest free n ≥ 1, extension kept (§25). */
export function renamedName(name: string, taken: Set<string>): string {
  const ext = extension(name), base = ext ? name.slice(0, -ext.length) : name, keep = ext ? name.slice(-ext.length) : '';
  for (let n = 1; ; n++) if (!taken.has(`${base}_${n}${keep}`)) return `${base}_${n}${keep}`;
}
export type ParsedPath = { folder: string; segments: string[] };
export type PathError = { error: 'path_traversal_blocked'; message: string };
/**
 * `<folder-name>/<sub/path>`, checked in Xapp's order (RC 10.3 B1): no leading `/` or `\`, then no `\` at all, then no
 * `.` or `..` segment. No drive or scheme check: `C:/x` is folder "C:" and ends as folder_not_found, since every lookup
 * goes through a granted directory handle. Messages are §11's.
 */
export function parseAllowedPath(path: string): ParsedPath | PathError {
  if (path.startsWith('/') || path.startsWith('\\')) return { error: 'path_traversal_blocked', message: 'Path must be relative to the allowed directory.' };
  if (path.includes('\\')) return { error: 'path_traversal_blocked', message: 'Use forward slashes only.' };
  const parts = path.split('/');
  if (parts.some(p => p === '.' || p === '..')) return { error: 'path_traversal_blocked', message: 'Path cannot contain `..` or `.`.' };
  const clean = parts.filter(Boolean);
  return { folder: clean[0] ?? '', segments: clean.slice(1) };
}
