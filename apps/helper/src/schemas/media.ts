// SPDX-License-Identifier: AGPL-3.0-only
// T18 connected-folder and stock tools (contracts listAllowedDir, importFromAllowedDir, searchExternalMedia, addExternalToProject;
// §3h items 51, 53, §3i 57). Path safety (absolute, backslash, . / .. segments) is the handler's path_traversal_blocked (results
// §2 listAllowedDir), so paths are plain strings here.
import { count, obj } from './kit';
import type { Tool } from './kit';

const KINDS = ['video', 'image', 'audio'];

export const MEDIA_TOOLS: Tool[] = [
  { name: 'addExternalToProject', description: 'Import picked stock results from searchExternalMedia into the project at once (no approval step); returns agent ids for addMedia. Media already in the user\'s library: addAssetToProject.',
    inputSchema: obj({ items: { type: 'array', minItems: 1, description: 'The results to import',
      items: obj({ candidateId: { type: 'string', description: 'A candidate id from searchExternalMedia' }, type: { enum: KINDS, description: 'Its media kind' },
        description: { type: 'string', description: 'One sentence on what it shows, stored as its searchable text (useful for stock video)' } }, ['candidateId', 'type']) } }, ['items']) },
  { name: 'importFromAllowedDir', description: 'Import files from the user\'s connected folders as project footage. The originals stay on disk; files are queued for upload and appear in viewProjectAssets when ready.',
    // No minItems: an empty list is the handler's no_paths (RC 10.3 B2).
    inputSchema: obj({ paths: { type: 'array', items: { type: 'string' }, description: '<folder name>/<sub/path> per file, forward slashes, no .. and no absolute paths' },
      contentType: { enum: ['footage'], description: 'Always footage; style references go through the reference library' } }, ['paths']) },
  { name: 'listAllowedDir', description: 'List one level of a connected folder (no path: the connected folders). Not recursive. Agents with their own file access should use that instead. Read-only.',
    inputSchema: obj({ path: { type: 'string', description: '<folder name>[/<sub/path>]; empty = the connected folders' },
      filter: { type: 'array', items: { enum: [...KINDS, 'other'] }, description: 'File kinds shown (default video, image, audio); folders are always shown' },
      limit: count('Entries at most, files and folders together (default 500); truncated says it was hit') }) },
  { name: 'searchExternalMedia', description: 'Search stock libraries (video, photos, sound) for material the library and project lack. Nothing is added; import picks with addExternalToProject. Read-only.',
    inputSchema: obj({ query: { type: 'string', description: 'What to look for' }, type: { enum: KINDS, description: 'Media kind' }, count: count('Number of results (default 5)', 10) }, ['query', 'type']) },
];
