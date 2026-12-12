---
topic: export
kind: technical
summary: Exporting the edit to an MP4 or WebM file in the user's tab with exportProject and getExportStatus; settings, results and failures
related: audio
---

## Purpose

Export the finished edit to a video file. The render runs inside the user's browser tab, not on a server, and the file it writes is the product the user keeps.

## When to load

- The user asks to export, render, download or share the finished video.
- You need to know the output format, size or length before promising anything.

## Availability today

- Export works in this build, for agents and for the user. `exportProject` starts an export of the open project in this tab and returns a `renderId` at once; `getExportStatus` polls it.
- The editor's Export button opens the export dialog. An agent's export runs like the user's: the top bar shows "Exporting N %" with Cancel. It opens no save dialog and no success window.
- Every finished export is listed in Library → Exports.
- So promise a file only once `getExportStatus` reports `completed`.

## Workflow

1. Finish and verify the edit with the timeline tools.
2. Call `exportProject` with a `filename` and every setting the user asked for.
3. If you called `exportProject` over Streamable HTTP MCP, watch for a `notifications/message` with the same `renderId` on that session when the export completes or fails, then check `getExportStatus`. If you cannot receive the notice or none arrives, poll `getExportStatus` with the `renderId` a few seconds apart until `status` is `completed` or `failed`.
4. On `completed`, tell the user the file is ready and listed in Library → Exports. On `failed`, read `error` (Pitfalls).

## Tools and parameters

- `exportProject`: `filename` (no extension; `.mp4` or `.webm` is added), `format` (`mp4` or `webm`), `resolution`. It returns at once with `success`, `renderId`, `status: "started"`, `message`, and `warning` only when the tab is hidden at the call. Always pass a `filename`.
- A setting the call leaves out takes its value from the last export started in this page load, by the Export button or by an agent; with none, `original`, `mp4` and a generated `export_<ms>` name. The project title is never the name. The bitrate and the time range always come from that last export, else the default in the table and the whole timeline; a range that no longer fits the timeline is dropped. So pass every setting the user asked for.
- `getExportStatus`: `renderId`. A known `renderId` always gives `success: true` and the same fields, `null` until known: `status` (`rendering`, `completed` or `failed`), `downloadUrl` (once completed), `error` (once failed), `fileSizeBytes`, `durationSeconds`, `resolution` (the requested preset while rendering, the size such as `1920x1080` once completed), `startedAt` and `completedAt`. Once a newer export of the same project completes and the older file is released, the older job still reports `completed` with `downloadUrl: null`. Poll a few seconds apart.
- `error` is text, with no code: the failure's own message, cut short when long, or `Export cancelled` when the user cancelled it. Read the cause from that text (Pitfalls).
- With no project open, `exportProject` answers `PROJECT_UNAVAILABLE`; `getExportStatus` needs no open project.
- A finished job lives only in the tab's memory. After a reload or a closed tab its `renderId` reads as not found (`NOT_FOUND`); start a new export.

## Units and limits

These describe the export as built.

- **Container and codecs:** MP4 (the default when no export has started in this page load) with H.264 video. Audio is AAC-LC at the sample rate, channel count and bitrate in the table; if the browser has no AAC-LC encoder, Opus at the same sample rate and channels, with a message.
- **Frame rate:** the timeline's fps, constant. A key frame comes at the interval in the table, with no B-frames.
- **Length:** the frame count is ceil((duration − lead-in) × fps), where the lead-in is the earliest start of an item on a visible track (zero when that item starts at the timeline's start). The file can run up to one frame past the timeline's end.
- **Empty lead-in:** if the first item on a visible track starts after the timeline's start, the empty part before it is not exported. Items on hidden tracks do not count. To keep a lead-in, start an item on a visible track at the very start of the timeline.
- **Resolution:** `original` keeps the canvas, with an odd side rounded to an even number. The other choices set the long edge (table); the short edge is scaled and rounded to even. Larger than the canvas is an upscale.
- **Bitrate:** the last export's bitrate in this page load, else the default in the table, lowered to the chosen resolution's cap when above it; variable bitrate, so actual rates vary with the content.
- **Copy exception:** for MP4, when the timeline is one whole, unedited H.264/AAC clip at the canvas size and fps (no trim, move, speed, keyframes, effects, masks or styling, full volume), its packets are copied, not encoded. The file then keeps the source's bitrate, key frames and audio, and the audio does not pass the limiter.
- **Format:** `format: "webm"` writes WebM with VP9 video, else AV1, and uses Opus at the table's audio settings when an audio stream is needed. If the browser encodes neither video codec, the file is H.264 in MP4 instead. `getExportStatus` does not say which container it wrote. If WebM needs audio and the browser can encode AAC-LC but has no Opus encoder, the muxer rejects the audio. If `error` says the audio cannot be contained within WebM, export as MP4.
- **One at a time:** a new export of the same project stops the running one, which then fails; its `error` says it was superseded by a newer export.
- **Audio stream:** written when a visible track holds a video or audio item, silent if nothing sounds; otherwise none. Encoded mixes pass the output limiter described in the audio guide.
- **Media:** a clip still uploading fails the export, with an `error` that starts `SYNCING_ASSETS:` and names the clips; a clip still being analysed does not.

## Verification

- Before the export: confirm the edit with `context` and the user's preview.
- When the job reports `completed`, check that `durationSeconds` and `resolution` are what you expect. If `downloadUrl` is still available, ask the user to open the file and check the first and last seconds, text, captions and sound.

## Pitfalls

- Never claim a video was exported before `getExportStatus` reports `completed`.
- The tab must stay open and in front: a background tab renders slower, and the browser may take a decoder back, which fails the export. `exportProject` adds a `warning` when the tab is hidden at the call.
- `Export cancelled` means the user stopped it; do not restart without asking.
- Fix-and-retry failures, by the start of `error`: `MISSING_LOCAL_FILES:` or `Reconnect or re-add the media` (re-add the media it names), `SYNCING_ASSETS:` (wait, then export again), `The disk is full` (lower the resolution or free space). A missing font or a browser out of memory fails it too: change the font, or lower the `resolution`.
- Treat `Audio mix failed: The disk is full` the same as `The disk is full`. If `error` contains `Writing the export failed`, check that the destination is writable and has free space before retrying.
- A browser limit: when `error` says H.264 "cannot be encoded at" a width and height, there is no H.264 encoder at that size. Retry once at a lower `resolution`; if it fails again, tell the user and stop.
- Lowering the resolution does not change the audio. If `error` says neither AAC-LC nor Opus is supported, tell the user that this browser cannot encode the sound and stop. For `Audio mix failed` errors other than the write failures above, tell the user the sound could not be mixed and stop. Cutframe counts those as its own bug.
- Any other failure, such as a source clip Cutframe could not read: report the `error` to the user and do not loop.

| Check | Value | Unit | Meaning |
|---|---|---|---|
| fact:export.agentResolutions | ["original", "720p", "1080p", "1440p", "4k"] | none | resolution values `exportProject` accepts |
| fact:export.longEdge720p | 1280 | px | Long edge for 720p |
| fact:export.longEdge1080p | 1920 | px | Long edge for 1080p |
| fact:export.longEdge1440p | 2560 | px | Long edge for 1440p |
| fact:export.longEdge4k | 3840 | px | Long edge for 4k |
| fact:export.keyframeIntervalS | 5 | s | Time between key frames |
| fact:export.videoBitrateMbps | 20 | Mbps | Default video bitrate target |
| fact:export.audioSampleRateHz | 48000 | Hz | Audio sample rate |
| fact:export.audioChannels | 2 | count | Audio channels (stereo) |
| fact:export.audioBitrateKbps | 192 | kbps | Audio bitrate (AAC-LC) |
