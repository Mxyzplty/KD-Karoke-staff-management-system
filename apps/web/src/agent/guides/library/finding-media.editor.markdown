---
topic: finding-media
kind: technical
summary: Finding the right footage: listing and searching project and library assets, reading asset details, processing states and references.
related: timeline
---

# Finding media

## Purpose

How to find the material for an edit: list the project's assets, search them by meaning, date or place, search the user's whole library, and check what each asset holds before you place it.

## When to load

- Before choosing clips for a cut, b-roll or music.
- When the user describes footage ("the shot of the harbour") instead of naming a file.

## Workflow

1. List the project's media with `viewProjectAssets`, search it with `searchProjectAssets {query}`, or search the user's whole library with `searchUserLibrary {query}`. A library or template asset goes into the project with `addAssetToProject`, which returns its `agentId`.
2. Before placing a clip, read it with `viewItemDetails {assetId}`: the general view (no `include`), `include: "analysis"`, transcript words with times (`include: "transcript"`), or beats for music (`include: "beats"`).
3. Place it with `addMedia` (see `assembly/timeline`).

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

| Check | Value | Unit | Meaning |
|---|---|---|---|
| fact:search.defaultLimit | 20 | count | Results per search page when `limit` is omitted |
| fact:search.maxLimit | 50 | count | Largest `limit` a search accepts |
| fact:library.recentDefault | 10 | count | Recent uploads listed by a bare library search |
