// SPDX-License-Identifier: AGPL-3.0-only
// T16 W8 WebM export path (apps/web/src/export/{webm,settings,pipeline,index}.ts). Author's ruling, 14 Nov 23:16: WebM stays a real
// extra, a documented difference from Xapp: VP9 then AV1 (no VP8), no WebM size or bitrate limit, Opus audio. Oracles:
//   "written-spec oracle" = lane C's three VP9 level points from Xapp's code (1080×1920 @ 20 Mb/s → 41, 3840×2160 @ 20 Mb/s → 50,
//                           720×1280 @ ≤ 12 Mb/s → 31, all 30 fps), findings §7 (a message per fallback, final fallback H.264 in MP4)
//                           and §12 (CONTAINER_CODEC_MISMATCH), typed here as literals
//                           plus the one AV1 table row known so far (RC 5.9, Xapp's code): 1080×1920 @ 20 Mb/s → av01.0.08H.08
//   "D26 (table)"       = a level worked out by hand from the published tables, the step shown in a comment: VP9 from the WebM
//                           project's "VP9 Levels" page (https://www.webmproject.org/vp9/levels/), AV1 from Annex A.3 as in FFmpeg
//                           libavcodec/av1_levels.c (https://ffmpeg.org/doxygen/7.1/av1__levels_8c_source.html)
//   "D26 default"         = a message text or note the code states as its own choice (not from spec); asserted as written
//   "real muxer"          = Mediabunny itself in Node, no mock
// The dialog markup is tests/t16-webm-ui.test.ts.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AudioSampleSource, EncodedAudioPacketSource, EncodedVideoPacketSource, Mp4OutputFormat, Output, BufferTarget, WebMOutputFormat } from 'mediabunny';
import * as webmModule from '../apps/web/src/export/webm';
import {
  WEBM_CODECS, WEBM_NOTE, av1Codec, av1Level, negotiateContainerAudio, negotiateOutput, outputFormat, typedBlob, vp9Codec, vp9Level,
} from '../apps/web/src/export/webm';
import { AUDIO, OPUS, OPUS_MESSAGE } from '../apps/web/src/export/probe';
import { classifyExportError } from '../apps/web/src/export/errors';
import { exportFilename } from '../apps/web/src/export/pipeline';
import * as settingsModule from '../apps/web/src/export/settings';
import { bitrateCap, defaultFilename } from '../apps/web/src/export/settings';

const t = (width: number, height: number, fps: number, bitrate: number) => ({ width, height, fps, bitrate });

describe('T16 W8 vp9Level (written-spec oracle: lane C points; D26 (table): WebM project VP9 levels)', () => {
  // Each limit is [max luma sample rate, max luma picture size, max bitrate, max luma width or height]; the lowest level whose four hold.
  it('lane C points at 30 fps (written-spec oracle): 1080×1920 @ 20 Mb/s → 41, 3840×2160 @ 20 Mb/s → 50, 720×1280 @ 12 and 5 Mb/s → 31', () => {
    expect(vp9Level(t(1080, 1920, 30, 20e6))).toBe(41);
    expect(vp9Level(t(3840, 2160, 30, 20e6))).toBe(50);
    expect(vp9Level(t(720, 1280, 30, 12e6))).toBe(31);
    expect(vp9Level(t(720, 1280, 30, 5e6))).toBe(31);
  });
  it('1920×1080 @ 30 fps @ 20 Mb/s → 41 (D26 (table))', () => {
    // pic 2 073 600, side 1920, rate 62 208 000. L3.1: size 983 040 < pic. L4: size 2 228 224 ok, rate 83 558 400 ok, bitrate 18 Mb/s < 20.
    // L4.1: size ok, rate 160 432 128 ok, 30 Mb/s ≥ 20 → 41.
    expect(vp9Level(t(1920, 1080, 30, 20e6))).toBe(41);
  });
  it('1920×1080 @ 30 fps @ 10 Mb/s → 40 (D26 (table))', () => {
    // As above, but L4 holds: 18 Mb/s ≥ 10, rate 62 208 000 ≤ 83 558 400, size 2 073 600 ≤ 2 228 224.
    expect(vp9Level(t(1920, 1080, 30, 10e6))).toBe(40);
  });
  it('1920×1080 @ 60 fps @ 10 Mb/s → 41 (D26 (table))', () => {
    // rate 124 416 000 > L4's 83 558 400; L4.1: 160 432 128 ≥ 124 416 000, 30 Mb/s ≥ 10, size ok → 41.
    expect(vp9Level(t(1920, 1080, 60, 10e6))).toBe(41);
  });
  it('720×1280 @ 30 fps: bitrate boundary 12 Mb/s → 31, one bit/s more → 40 (D26 (table))', () => {
    // pic 921 600, side 1280, rate 27 648 000. L3: size 552 960 < pic. L3.1: size 983 040, rate 36 864 000, dim 2752 ok; bitrate limit 12 Mb/s.
    // 12 000 000 ≤ 12 Mb/s → 31; 12 000 001 > 12 Mb/s → L4: size 2 228 224 ok, rate 83 558 400 ok, 18 Mb/s ok → 40.
    expect(vp9Level(t(720, 1280, 30, 12_000_000))).toBe(31);
    expect(vp9Level(t(720, 1280, 30, 12_000_001))).toBe(40);
  });
  it('1920×1080 @ 30 fps: bitrate boundary 30 Mb/s → 41, one bit/s more → 50 (D26 (table))', () => {
    // L4.1 holds 30 Mb/s (size, rate, dim ok); 30 000 001 > 30 → L5: size 8 912 896 ok, rate 311 951 360 ≥ 62 208 000, 60 Mb/s ok → 50.
    expect(vp9Level(t(1920, 1080, 30, 30_000_000))).toBe(41);
    expect(vp9Level(t(1920, 1080, 30, 30_000_001))).toBe(50);
  });
  it('small: 256×144 @ 15 fps @ 100 kb/s → 10; at 30 fps the sample rate lifts it to 11 (D26 (table))', () => {
    // pic 36 864 = L1's size limit (≤ holds), side 256 ≤ 512. 15 fps: rate 552 960 ≤ 829 440, 0.2 Mb/s ≥ 0.1 → 10.
    // 30 fps: rate 1 105 920 > 829 440; L1.1: rate 2 764 800 ok, size 73 728 ok, 0.8 Mb/s ok → 11.
    expect(vp9Level(t(256, 144, 15, 100_000))).toBe(10);
    expect(vp9Level(t(256, 144, 30, 100_000))).toBe(11);
  });
  it('large: 7680×4320 @ 30 fps @ 60 Mb/s → 60 (D26 (table))', () => {
    // pic 33 177 600 > 8 912 896 (levels 5.x), so L6: size 35 651 584 ok, side 7680 ≤ 16 832, rate 995 328 000 ≤ 1 176 502 272, 180 Mb/s ok → 60.
    expect(vp9Level(t(7680, 4320, 30, 60e6))).toBe(60);
  });
  it('past the top: a picture of 8192×8192 (67 108 864 > 35 651 584) or a side of 17 000 (> 16 832) → 62 (D26 (table))', () => {
    expect(vp9Level(t(8192, 8192, 30, 1e6))).toBe(62);
    expect(vp9Level(t(17_000, 1000, 30, 1e6))).toBe(62);
  });
  it('vp9Codec is vp09.00.<level>.08 (profile 0, 8 bit)', () => {
    expect(vp9Codec(t(1920, 1080, 30, 20e6))).toBe('vp09.00.41.08');
    expect(vp9Codec(t(3840, 2160, 30, 20e6))).toBe('vp09.00.50.08');
    expect(vp9Codec(t(256, 144, 15, 100_000))).toBe('vp09.00.10.08');
    expect(vp9Codec(t(720, 1280, 30, 5e6))).toBe('vp09.00.31.08');
  });
});

describe('T16 W8 av1Level (D26 (table): AV1 Annex A.3 as in FFmpeg av1_levels.c; the codec string is a D26 default)', () => {
  // Limits per seq_level_idx: [MaxPicSize, MaxHSize, MaxVSize, MaxDisplayRate, MainMbps]; the lowest idx whose five hold.
  it('1920×1080 @ 30 fps @ 20 Mb/s → 9, at 12 Mb/s → 8 (D26 (table))', () => {
    // pic 2 073 600, rate 62 208 000. idx 5: MaxPicSize 1 065 024 < pic. idx 8 (level 4.0): size 2 359 296 ok, 6144 × 3456 ok,
    // rate 70 778 880 ok, MainMbps 12 → ok at 12 Mb/s (8), too low at 20 Mb/s. idx 9 (4.1): rate 141 557 760 ok, MainMbps 20 ≥ 20 → 9.
    expect(av1Level(t(1920, 1080, 30, 20e6))).toBe(9);
    expect(av1Level(t(1920, 1080, 30, 12e6))).toBe(8);
    expect(av1Level(t(1920, 1080, 30, 12_000_001))).toBe(9);
  });
  it('3840×2160 @ 30 fps @ 20 Mb/s → 12; at 60 fps → 13; at 40 Mb/s → 13 (D26 (table))', () => {
    // pic 8 294 400 > 2 359 296 (idx 8, 9). idx 12 (5.0): size 8 912 896 ok, 8192 × 4352 ok, rate 248 832 000 ≤ 267 386 880, MainMbps 30 ≥ 20 → 12.
    // 60 fps: rate 497 664 000 > 267 386 880; idx 13 (5.1): 534 773 760 ok, MainMbps 40 → 13. 40 Mb/s at 30 fps: idx 12 has 30 < 40; idx 13 ok → 13.
    expect(av1Level(t(3840, 2160, 30, 20e6))).toBe(12);
    expect(av1Level(t(3840, 2160, 60, 20e6))).toBe(13);
    expect(av1Level(t(3840, 2160, 30, 40e6))).toBe(13);
  });
  it('640×360 @ 30 fps: 1 Mb/s → 1, boundary 3 Mb/s → 1, one bit/s more → 4 (D26 (table))', () => {
    // pic 230 400, rate 6 912 000. idx 0: size 147 456 < pic. idx 1 (2.1): size 278 784 ok, 2816 × 1584 ok, rate 8 363 520 ok, MainMbps 3.
    // 3 000 000 ≤ 3 Mb/s → 1. 3 000 001 > 3: idx 4 (3.0): size 665 856 ok, rate 19 975 680 ok, MainMbps 6 → 4.
    expect(av1Level(t(640, 360, 30, 1e6))).toBe(1);
    expect(av1Level(t(640, 360, 30, 3_000_000))).toBe(1);
    expect(av1Level(t(640, 360, 30, 3_000_001))).toBe(4);
  });
  it('small: 320×180 @ 30 fps @ 1 Mb/s → 0 (D26 (table))', () => {
    // pic 57 600 ≤ 147 456, 320 ≤ 2048, 180 ≤ 1152, rate 1 728 000 ≤ 4 423 680, MainMbps 1.5 ≥ 1 → idx 0.
    expect(av1Level(t(320, 180, 30, 1e6))).toBe(0);
  });
  it('past the top: an 8192×8192 picture, or 200 Mb/s (> 160) → 19 (D26 (table))', () => {
    // 67 108 864 > 35 651 584 (idx 16–19); 200 Mb/s > MainMbps 160 of idx 18 and 19, so no row holds it and the last row is taken.
    expect(av1Level(t(8192, 8192, 30, 1e6))).toBe(19);
    expect(av1Level(t(640, 360, 30, 200e6))).toBe(19);
  });
  it('av1Codec, the one known table row (written-spec oracle: RC 5.9, Xapp\'s code): 1080×1920 @ 20 Mb/s, 30 fps → av01.0.08H.08', () => {
    expect(av1Codec(t(1080, 1920, 30, 20e6))).toBe('av01.0.08H.08');
  });
  it('av1Codec without a row falls back to av1Level at the Main tier (D26, until RC 5.9 fills the other 23 rows)', () => {
    // 1920×1080 @ 20 Mb/s is not a row (the row is portrait): av1Level = 9 (worked out above) → av01.0.09M.08.
    expect(av1Codec(t(1920, 1080, 30, 20e6))).toBe('av01.0.09M.08');
    // 1080×1920 @ 19 Mb/s is not a row (the row's bitrate is 20 Mb/s): pic 2 073 600, 1080 ≤ 6144, 1920 ≤ 3456, rate 62 208 000;
    // idx 8 has MainMbps 12 < 19; idx 9 (rate 141 557 760, MainMbps 20 ≥ 19) → 9 → av01.0.09M.08.
    expect(av1Level(t(1080, 1920, 30, 19e6))).toBe(9);
    expect(av1Codec(t(1080, 1920, 30, 19e6))).toBe('av01.0.09M.08');
  });
  it('av1Codec is av01.0.<2-digit idx>M.08 where no row applies (Main profile, Main tier, 8 bit; D26 default)', () => {
    expect(av1Codec(t(1920, 1080, 30, 20e6))).toBe('av01.0.09M.08');
    expect(av1Codec(t(3840, 2160, 30, 20e6))).toBe('av01.0.12M.08');
    expect(av1Codec(t(320, 180, 30, 1e6))).toBe('av01.0.00M.08');
    expect(av1Codec(t(8192, 8192, 30, 1e6))).toBe('av01.0.19M.08');
  });
});

describe('T16 W8 removed WebM limits (Author, 14 Nov 23:16: no WebM size or bitrate limit)', () => {
  it('webm.ts no longer exports the size / bitrate clamp or VP8 table', () => {
    for (const name of ['containerTarget', 'webmFits', 'WEBM_LONG_EDGE', 'WEBM_MIN_BITRATE', 'WEBM_MAX_BITRATE', 'VP_CODECS']) expect(name in webmModule, name).toBe(false);
  });
  it('settings.ts no longer exports the WebM-only caps, resolutions or format fitting', () => {
    for (const name of ['WEBM_BITRATE_CAP', 'formatResolutions', 'fitFormat', 'setFormat']) expect(name in settingsModule, name).toBe(false);
  });
  it('WEBM_NOTE is the dialog note (D26 default)', () => {
    expect(WEBM_NOTE).toBe('VP9 / AV1 · Opus audio');
  });
});

describe('T16 W8 negotiateOutput (written-spec oracle: findings §7 fallback order, final fallback H.264 MP4; message texts D26 default)', () => {
  const target = t(1920, 1080, 30, 20_000_000);
  const VP9_1080 = 'vp09.00.41.08', AV1_1080 = 'av01.0.09M.08';
  const stub = (ok: (c: VideoEncoderConfig) => boolean | Promise<boolean>) => {
    const calls: VideoEncoderConfig[] = [];
    return { calls, supported: async (c: VideoEncoderConfig) => { calls.push(c); return ok(c); } };
  };
  const isWebm = (c: VideoEncoderConfig) => c.codec.startsWith('vp') || c.codec.startsWith('av01');
  const VP9_LINE = 'VP9 is not supported by this browser at 1920×1080, 30 fps, 20 Mb/s; trying the next codec.';
  const AV1_LINE = 'AV1 is not supported by this browser at 1920×1080, 30 fps, 20 Mb/s; trying the next codec.';
  const FALLBACK = 'This browser cannot encode WebM video, so the export is H.264 in an MP4 file.';

  it('WEBM_CODECS order: VP9 (packet vp9) then AV1 (packet av1), each with its codec string function', () => {
    expect(WEBM_CODECS.map(c => [c.name, c.packet])).toEqual([['VP9', 'vp9'], ['AV1', 'av1']]);
    expect(WEBM_CODECS.map(c => c.codec(target))).toEqual([VP9_1080, AV1_1080]);
  });
  it('webm picks VP9 when supported: one probe, no message, the real settings in the config, no avc field', async () => {
    const s = stub(() => true), n = await negotiateOutput('webm', target, s.supported);
    expect(n).toMatchObject({ container: 'webm', packet: 'vp9', profile: 'VP9', messages: [] });
    expect(n.config).toMatchObject({ codec: VP9_1080, width: 1920, height: 1080, framerate: 30, bitrate: 20_000_000, bitrateMode: 'variable', latencyMode: 'quality' });
    expect(n.config).not.toHaveProperty('avc');
    expect(s.calls.map(c => c.codec)).toEqual([VP9_1080]);
  });
  it('VP9 refused → AV1 with exactly one message (the VP9 line); probes are [VP9 string, AV1 string]', async () => {
    const s = stub(c => c.codec.startsWith('av01')), n = await negotiateOutput('webm', target, s.supported);
    expect(n).toMatchObject({ container: 'webm', packet: 'av1', profile: 'AV1' });
    expect(n.config).toMatchObject({ codec: AV1_1080, width: 1920, height: 1080, framerate: 30, bitrate: 20_000_000, bitrateMode: 'variable', latencyMode: 'quality' });
    expect(n.config).not.toHaveProperty('avc');
    expect(n.messages).toEqual([VP9_LINE]);
    expect(s.calls.map(c => c.codec)).toEqual([VP9_1080, AV1_1080]);
  });
  it('both refused → H.264 in MP4 with the VP9 line, the AV1 line, then the fallback line', async () => {
    const s = stub(c => !isWebm(c)), n = await negotiateOutput('webm', target, s.supported);
    expect(n).toMatchObject({ container: 'mp4', packet: 'avc', profile: 'High' });
    expect(n.config).toMatchObject({ codec: 'avc1.640028', width: 1920, height: 1080, avc: { format: 'avc' } });
    expect(n.messages).toEqual([VP9_LINE, AV1_LINE, FALLBACK]);
  });
  it('the H.264 fallback keeps negotiateVideo\'s own fallback messages after the WebM ones', async () => {
    const n = await negotiateOutput('webm', target, async c => c.codec.startsWith('avc1.4d') || c.codec.startsWith('avc1.42'));
    expect(n.container).toBe('mp4');
    expect(n.profile).toBe('Main');
    expect(n.messages).toHaveLength(4);
    expect(n.messages.slice(0, 3)).toEqual([VP9_LINE, AV1_LINE, FALLBACK]);
    expect(n.messages[3]).toContain('High');
  });
  it('a probe that rejects counts as refused', async () => {
    const n = await negotiateOutput('webm', target, async c => { if (c.codec.startsWith('av01')) return true; throw new Error('boom'); });
    expect(n.packet).toBe('av1');
    expect(n.messages).toEqual([VP9_LINE]);
  });
  it('a 3840×2160, 30 fps, 40 Mb/s WebM target reaches the VP9 config unchanged, with no message', async () => {
    // VP9 level for it: pic 8 294 400 > 2 228 224 (L4.x); L5: size 8 912 896 ok, rate 248 832 000 ≤ 311 951 360, 60 Mb/s ≥ 40 → 50 (D26 (table)).
    const s = stub(() => true), n = await negotiateOutput('webm', t(3840, 2160, 30, 40e6), s.supported);
    expect(n).toMatchObject({ container: 'webm', packet: 'vp9', messages: [] });
    expect(n.config).toMatchObject({ codec: 'vp09.00.50.08', width: 3840, height: 2160, framerate: 30, bitrate: 40e6 });
    expect(s.calls).toHaveLength(1);
  });
  it('mp4: H.264 straight away, and no WebM codec is ever probed', async () => {
    const s = stub(() => true), n = await negotiateOutput('mp4', target, s.supported);
    expect(n).toMatchObject({ container: 'mp4', packet: 'avc', profile: 'High', messages: [] });
    expect(n.config.codec).toBe('avc1.640028');
    expect(s.calls.map(c => c.codec)).toEqual(['avc1.640028']);
    expect(s.calls.some(isWebm)).toBe(false);
  });
  it('mp4 with H.264 refused at every profile throws; webm with nothing supported probes 2 + 3 times, then throws', async () => {
    await expect(negotiateOutput('mp4', target, async () => false)).rejects.toThrow(/H\.264 cannot be encoded at 1920×1080/);
    const s = stub(() => false);
    await expect(negotiateOutput('webm', target, s.supported)).rejects.toThrow(/H\.264 cannot be encoded/);
    expect(s.calls).toHaveLength(2 + 3);
  });
});

describe('T16 W8 negotiateContainerAudio (written-spec oracle: Opus in WebM; mp4 is probe.ts negotiateAudio)', () => {
  afterEach(() => vi.unstubAllGlobals());
  const never = async () => { throw new Error('probe must not run'); };
  it('webm with Opus: opus, no message, and the AAC probe is not run', async () => {
    expect(await negotiateContainerAudio('webm', never, async () => true)).toEqual({ codec: 'opus', message: null });
  });
  it('webm without Opus but with AAC: aac (the WebM muxer then refuses it, CONTAINER_CODEC_MISMATCH)', async () => {
    expect(await negotiateContainerAudio('webm', async () => true, async () => false)).toEqual({ codec: 'aac', message: null });
  });
  it('webm with neither: null', async () => {
    expect(await negotiateContainerAudio('webm', async () => false, async () => false)).toBeNull();
  });
  it('mp4: AAC first, no message, Opus not probed', async () => {
    expect(await negotiateContainerAudio('mp4', async () => true, never)).toEqual({ codec: 'aac', message: null });
  });
  it('mp4 without AAC: Opus with OPUS_MESSAGE (the injected opus probe is not used for mp4; probe.ts probes AudioEncoder)', async () => {
    vi.stubGlobal('AudioEncoder', { isConfigSupported: async (c: { codec: string }) => ({ supported: c.codec === 'opus', config: c }) });
    expect(await negotiateContainerAudio('mp4', async () => false, never)).toEqual({ codec: 'opus', message: OPUS_MESSAGE });
    vi.stubGlobal('AudioEncoder', { isConfigSupported: async () => ({ supported: false }) });
    expect(await negotiateContainerAudio('mp4', async () => false)).toBeNull();
  });
});

describe('T16 W8 outputFormat with the real Mediabunny muxer (written-spec oracle: §12 CONTAINER_CODEC_MISMATCH)', () => {
  const webm = () => new Output({ format: outputFormat('webm', false), target: new BufferTarget() });
  it('webm is a WebMOutputFormat; mp4 in-memory is an Mp4OutputFormat', () => {
    expect(outputFormat('webm', false)).toBeInstanceOf(WebMOutputFormat);
    expect(outputFormat('mp4', 'in-memory')).toBeInstanceOf(Mp4OutputFormat);
    expect(outputFormat('mp4', false)).toBeInstanceOf(Mp4OutputFormat);
  });
  it('webm refuses an AAC audio track, and errors.ts classifies the error as CONTAINER_CODEC_MISMATCH', () => {
    let err: unknown;
    try { webm().addAudioTrack(new EncodedAudioPacketSource('aac')); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/cannot be contained within/i);
    expect(classifyExportError(err).code).toBe('CONTAINER_CODEC_MISMATCH');
  });
  it('webm accepts VP9 and AV1 video and Opus audio sources', () => {
    for (const c of ['vp9', 'av1'] as const) expect(() => webm().addVideoTrack(new EncodedVideoPacketSource(c), { frameRate: 30 }), c).not.toThrow();
    expect(() => webm().addAudioTrack(new EncodedAudioPacketSource('opus'))).not.toThrow();
  });
  it('webm accepts an Opus AudioSampleSource at the product\'s audio settings: AUDIO and OPUS are 192 kb/s, 2 ch, 48 kHz (written-spec oracle, lane C round spec)', () => {
    // Review r1: the bitrate comes from the product constant (pipeline.ts builds its AudioSampleSource with AUDIO.bitrate), so a change there turns this red.
    for (const c of [AUDIO, OPUS]) expect(c).toMatchObject({ bitrate: 192_000, numberOfChannels: 2, sampleRate: 48_000 });
    expect(() => webm().addAudioTrack(new AudioSampleSource({ codec: 'opus', bitrate: AUDIO.bitrate }))).not.toThrow();
  });
  it('webm refuses H.264 video as well (the negotiation never pairs them)', () => {
    expect(() => webm().addVideoTrack(new EncodedVideoPacketSource('avc'), { frameRate: 30 })).toThrow(/cannot be contained within/i);
  });
});

describe('T16 W8 typedBlob', () => {
  it('a video/mp4 blob in webm becomes video/webm with the same size and bytes length', async () => {
    const b = new Blob([new Uint8Array([1, 2, 3, 4, 5])], { type: 'video/mp4' }), r = typedBlob(b, 'webm');
    expect(r.type).toBe('video/webm');
    expect(r.size).toBe(5);
    expect([...new Uint8Array(await r.arrayBuffer())]).toEqual([1, 2, 3, 4, 5]);
  });
  it('an untyped blob in mp4 becomes video/mp4', () => {
    expect(typedBlob(new Blob([new Uint8Array(3)]), 'mp4').type).toBe('video/mp4');
  });
  it('an already-typed blob is returned as is', () => {
    const m = new Blob([new Uint8Array(3)], { type: 'video/mp4' }), w = new Blob([new Uint8Array(3)], { type: 'video/webm' });
    expect(typedBlob(m, 'mp4')).toBe(m);
    expect(typedBlob(w, 'webm')).toBe(w);
  });
});

describe('T16 W8 file names (provisional: plan OQ8, D57; the extension follows the container)', () => {
  it('empty name and a title: "<title>.webm" for webm, ".mp4" by default', () => {
    expect(exportFilename('', 'My Reel', 'webm')).toBe('My Reel.webm');
    expect(exportFilename('', 'My Reel')).toBe('My Reel.mp4');
    expect(exportFilename(undefined, undefined, 'webm')).toBe('Untitled.webm');
  });
  it('a typed .webm or .mp4 is replaced by the container written, never doubled (review r1 F8, D26)', () => {
    expect(exportFilename('clip.webm', 'T', 'webm')).toBe('clip.webm');
    expect(exportFilename('clip.WEBM', 'T', 'webm')).toBe('clip.webm');
    expect(exportFilename('clip.mp4', 'T', 'webm')).toBe('clip.webm');
    expect(exportFilename('clip.mp4', 'T')).toBe('clip.mp4');
    expect(exportFilename('clip.webm', 'T')).toBe('clip.mp4');
  });
  it('defaultFilename follows settings.format; no format means mp4', () => {
    expect(defaultFilename({ filename: '', format: 'webm' }, 'My Reel')).toBe('My Reel.webm');
    expect(defaultFilename({ filename: '', format: 'mp4' }, 'My Reel')).toBe('My Reel.mp4');
    expect(defaultFilename({ filename: '', format: undefined }, 'My Reel')).toBe('My Reel.mp4');
    expect(defaultFilename({ filename: 'clip.webm', format: 'webm' }, 'My Reel')).toBe('clip.webm');
    expect(defaultFilename({ filename: 'clip.mp4', format: 'webm' }, 'My Reel')).toBe('clip.webm');
  });
});

describe('T16 W8 settings (written-spec oracle: findings l.114 caps; WebM uses the MP4 caps, Author 14 Nov 23:16)', () => {
  it('bitrateCap(resolution) is 480p 8, 720p 15, 1080p 30, original 40, 1440p 40, 4k 50 Mbps, with one argument', () => {
    expect({ '480p': bitrateCap('480p'), '720p': bitrateCap('720p'), '1080p': bitrateCap('1080p'), original: bitrateCap('original'), '1440p': bitrateCap('1440p'), '4k': bitrateCap('4k') })
      .toEqual({ '480p': 8, '720p': 15, '1080p': 30, original: 40, '1440p': 40, '4k': 50 });
    expect(bitrateCap.length).toBe(1);
  });
});

describe('T16 W8 startExport format (written-spec oracle: "webm" takes the WebM path; "mov" stays NOT_IMPLEMENTED as the code states)', () => {
  it('webm starts a job (no throw); mov throws StoreError NOT_IMPLEMENTED synchronously', async () => {
    const pipeline = await vi.importActual<typeof import('../apps/web/src/export/pipeline')>('../apps/web/src/export/pipeline');
    vi.doMock('../apps/web/src/export/pipeline', () => ({ ...pipeline, runExport: vi.fn(() => new Promise(() => undefined)) }));
    vi.resetModules();
    const { startExport, cancelExport } = await import('../apps/web/src/export/index');
    const opts = { doc: { id: 'p1' } } as never;
    const id = startExport({ ...(opts as object), format: 'webm', projectKey: 'k-webm' } as never);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    cancelExport(id);
    const id2 = startExport({ ...(opts as object), format: 'mp4', projectKey: 'k-mp4' } as never);
    expect(id2).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    cancelExport(id2);
    expect(() => startExport({ ...(opts as object), format: 'mov', projectKey: 'k-mov' } as never)).toThrow(expect.objectContaining({ code: 'NOT_IMPLEMENTED' }));
    vi.doUnmock('../apps/web/src/export/pipeline');
    vi.resetModules();
  });
});
