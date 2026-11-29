// SPDX-License-Identifier: AGPL-3.0-only
// T18 project-asset and library tools (contracts addAssetToProject, viewProjectAssets, searchProjectAssets, searchUserLibrary;
// §3h items 47–49, 52). "One of assetId / assetIds" is refused in validate() (RC 8.1 G5, E18); ranges are the contracts' "max N".
import { bool, count, ids, obj } from './kit';
import type { Tool } from './kit';

const KINDS = { enum: ['video', 'image', 'audio'], description: 'Only this media kind' };
const search = {
  query: { type: 'string', description: 'One idea in a sentence or two, phrased as what is on screen; leave out names, brands, places and dates' },
  assetType: KINDS, dateFrom: { type: 'string', description: 'Recorded on or after this ISO date' }, dateTo: { type: 'string', description: 'Recorded on or before this ISO date' },
  location: { type: 'string', description: 'A place name; matches assets recorded near it' }, limit: count('Results per page (default 20)', 50), page: count('1-based page; metadata.nextPage says there is more'),
  previews: { type: 'boolean', description: 'A thumbnail per match (default true)' },
};

export const ASSET_TOOLS: Tool[] = [
  { name: 'addAssetToProject', description: 'Link library or template media to the open project without placing it; returns the agent ids (e.g. video_3) the timeline tools take. Place it with addMedia.',
    inputSchema: obj({ assetId: { type: 'string', description: 'An asset id from a library search or viewProjectAssets' }, assetIds: ids('Several asset ids at once') }) },
  { name: 'searchProjectAssets', description: 'Find media in the open project by meaning, recording date, place or any mix. With no query, every asset that passes the filters. Assets not indexed yet are listed under pending. Read-only.',
    inputSchema: obj({ ...search, showResults: { type: 'boolean', description: 'Also show the matches to the user as a pickable strip (default false)' } }) },
  { name: 'searchUserLibrary', description: 'Search the user\'s whole library across projects; works with no project open. With no arguments, the folder tree and the latest uploads. Read-only.',
    inputSchema: obj({ ...search, limit: count('Results per page (default 20); on a bare call the number of recent uploads (default 10)', 50),
      folder: { type: 'string', description: 'A folder path (A/B) or a unique folder name; with no query, lists its assets and subfolders' } }) },
  { name: 'viewProjectAssets', description: 'Browse the project\'s media and the template\'s reusable media: file, kind, length, size, recording date, summary and processing state. Reference videos are not listed (viewReferenceVideo). Read-only.',
    inputSchema: obj({ limit: count('Page size (default: everything)'), page: count('1-based page; pages after 1 need limit'),
      sortBy: { enum: ['recordedAt', 'duration'], description: 'Order key (default recordedAt; missing values last)' }, order: { enum: ['asc', 'desc'], description: 'Default asc' },
      previews: { ...bool, description: 'Representative images (default true); false = metadata only' } }) },
];
