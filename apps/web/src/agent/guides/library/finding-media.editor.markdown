---
topic: finding-media
kind: technical
summary: Finding the right footage: listing and searching project and library assets, reading asset details, processing states and references.
related: timeline
---

# Finding media

## Purpose

How to find the material for an edit: list the project's assets, search them by meaning, date or place, search the user's whole library, and check what each asset holds before you place it. When neither has the material, look in the folders the user connected or in stock libraries.

## When to load

- Before choosing clips for a cut, b-roll or music.
- When the user describes footage ("the shot of the harbour") instead of naming a file.
- When the material is in a folder on the user's disk, or has to come from a stock library.

## Workflow

1. List the project's media with `viewProjectAssets`, search it with `searchProjectAssets {query}`, or search the user's whole library with `searchUserLibrary {query}`. A library or template asset goes into the project with `addAssetToProject`, which returns its `agentId`.
2. When neither the project nor the library has it, look further:
   - Files on the user's disk: find them with `listAllowedDir`, then bring them in with `importFromAllowedDir {paths}`.
   - Stock video, photos or sound: find them with `searchExternalMedia {query, type}`, then bring your picks in with `addExternalToProject {items}`.
3. Before placing a clip, read it with `viewItemDetails {assetId}`: the general view (no `include`), `include: "analysis"`, transcript words with times (`include: "transcript"`), or beats for music (`include: "beats"`).
4. Place it with `addMedia` (see `assembly/timeline`).

## Tools and parameters

- `viewItemDetails {assetId | assetIds | itemId | itemIds, include?}`
  - `include` values: `general` (the default when no other value is given), `analysis`, `transcript`, `keyframes`, `masks`, `effects`, `beats`.
  - Asset reads give source time.
  - Item reads place each word at the item's start plus (source time minus trim start), without the playback rate. On a clip at normal speed these are timeline times; on a sped-up or slowed clip they are not.

- `viewProjectAssets {limit?, page?, sortBy?, order?, previews?}`
  - `sortBy`: `recordedAt` (default) or `duration`; `order`: `asc` (default) or `desc`.
  - Pages after the first need `limit`.
  - Media already in the project carries an `agentId` (`video_1`, `audio_2`, `image_3`): the id timeline tools take.
  - Template media not yet in the project carries an `assetId` instead; `addAssetToProject` gives it an `agentId`.
- `searchProjectAssets {query?, assetType?, dateFrom?, dateTo?, location?, limit?, page?, previews?}`
  - Write `query` as one or two sentences about one visual idea, as it would look on screen. Leave names, brands, places and dates out of it; use `location`, `dateFrom` and `dateTo` for those.
  - With no `query` it returns every asset that matches the filters.
  - More pages are signalled by `metadata.nextPage`.
- `searchUserLibrary {query?, assetType?, dateFrom?, dateTo?, location?, folder?, limit?, page?, previews?}`
  - Works with no project open. A bare call (no arguments) returns the folder tree and recent uploads.
  - `folder` takes a full path (`A/B`) or a unique folder name. An unknown name returns the real folder paths.
  - Results carry `folderPath`.
- `listAllowedDir {path?, filter?, limit?}`
  - Without `path` it returns the folders the user connected. With `path` (`<folder name>/<sub-folder>`) it lists that one level: files in `files`, sub-folders in `directories`. To go deeper, call it again with a path from `directories`.
  - `filter` picks the file kinds: `video`, `image` and `audio` (the default), and `other`. Sub-folders always show; hidden and system entries never do.
  - `truncated: true` means the listing stopped at `limit`. There are no further pages: raise `limit`, or list a sub-folder.
  - If you have your own access to the user's files, use that to look around instead.
- `importFromAllowedDir {paths, contentType?}`
  - Give each path as `listAllowedDir` returned it: the folder name first, forward slashes, no `..`, not absolute. The only `contentType` is `footage`.
  - The originals stay on disk. `imported` lists the queued paths, without ids: read `viewProjectAssets` until the files appear with an `agentId`, then check their processing state.
  - The call succeeds even when it refuses files. Read `failed`: one entry per refused path, with its code.
- `searchExternalMedia {query, type, count?}`
  - `type` is `video`, `image` or `audio`; `count` goes up to 10.
  - It asks the stock services the user has set up a key for. The query leaves the device, so keep names and private details out of it.
  - It adds nothing to the project. Each candidate has a `candidate_id`, a `title`, its width and height, and `duration_ms`. `partial: true` means that a service failed; `providerErrors` names it.
- `addExternalToProject {items}`
  - `items`: `[{candidateId, type, description?}]`. `candidateId` is the `candidate_id` of a search result and `type` its type. `description` is one sentence on what it shows; later searches can match it.
  - It imports at once, with no approval step. Each entry of `added` has an `agent_id`, the id `addMedia` takes. Picks it could not add are in `failed`; when it could add none, the whole call fails with the first pick's code.

## Units and limits

- Search pages hold 20 results by default, and `limit` goes up to 50.
- A bare library search lists the 10 most recent uploads.

## Processing states

An asset that is not fully processed carries `capabilities`, one value per step (`analysis`, `transcript`, `search`):

- `ready`: the data exists.
- `pending`: still being made; check again shortly.
- `never`: it will not exist (a silent clip has no transcript).
- `failed`: that step failed; the asset's other data may be fine.
- `unavailable`: the local models that make it are not installed on this device.

Search can match only indexed assets. Assets still being indexed come back in `pending`, so a short result list does not prove the footage is missing. Say so to the user instead of concluding it is not there.

## References vs footage

- Reference videos are style input only: pacing, framing, look. They never go on the timeline; project assets are the footage. Never mix the two up.
- `viewReferenceVideo` and `viewReferenceFrame` read an attached reference; references are never listed with the project's assets. With nothing attached, `viewReferenceVideo` answers `hasReference: false`.

## Verification

- Before placing, confirm the asset type matches the track you plan to use (audio on an audio track; video and image on a video track).
- For speech, read the transcript to confirm the words are in the clip before you trim to them.
- After placing, check `resolvedTrim` in the `addMedia` result.

## Pitfalls

- **Asset ids and item ids.** `addMedia` `assetId` and `syncAndSwap` `sourceAssetId` take asset ids; `syncAndSwap` `targetItemId` takes a timeline item id. Items on the timeline have their own ids.
- **Removed or template assets.** The code depends on the tool. `addMedia` fails with `VALIDATION_FAILED`, and `data.failures[].code` is `MEDIA_NOT_FOUND`. `viewItemDetails` answers `ITEM_NOT_FOUND`, or `TEMPLATE_ASSET_NOT_IN_PROJECT` for a template asset id: link it with `addAssetToProject` and use the `agentId` it returns. An id the library does not hold is `SOURCE_ASSET_UNAVAILABLE` from `addAssetToProject`; the user may have removed the file, so ask them to add or pick it.
- **No folder to read.** `allowed_dir_not_configured`: the user has connected no folder. `allowed_dir_permission_denied` from a listing, or `folder_permission_denied` in an import's `failed`: the browser may no longer read that folder. You cannot fix either one: ask the user to connect or reconnect the folder in Settings → External Agent.
- **Wrong path.** `folder_not_found`: the first part is not a connected folder. `path_not_found` or `file_not_found`: nothing is there. `path_not_a_directory` or `path_not_a_file`: the path names the other kind. `path_traversal_blocked`: an absolute path, a backslash, or a `.` or `..` part (on import, also a file where the path needs a folder). List the folder again and copy the path from the result.
- **Refused files.** `unsupported_type`: only video, image and audio files can be imported. `file_read_failed`: the file could not be opened. `upload_rejected`: the upload was refused; tell the user.
- **No project open.** You can list folders and search stock without a project. Both import tools need one.
- **Stock search refused.** `STOCK_PROVIDER_NOT_CONFIGURED`: there is no key for that media type; the user can add a free one in Settings → AI and services. `STOCK_SEARCH_FAILED`: none of the services answered.
- **Old stock results.** `CANDIDATE_NOT_FOUND`: a `candidate_id` is lost when the tab reloads, and old ones drop out; search again. `CANDIDATE_TYPE_MISMATCH`: `type` is not the candidate's own type.

| Check | Value | Unit | Meaning |
|---|---|---|---|
| fact:search.defaultLimit | 20 | count | Results per search page when `limit` is omitted |
| fact:search.maxLimit | 50 | count | Largest `limit` a search accepts |
| fact:library.recentDefault | 10 | count | Recent uploads listed by a bare library search |
| schema:searchExternalMedia.count.maximum | 10 | count | Largest `count` of a stock search |
