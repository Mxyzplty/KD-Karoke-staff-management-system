// SPDX-License-Identifier: AGPL-3.0-only
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { EditorAdapter, runScenario, type ParityAdapter, type Scenario } from './runner';
import { MockProvider, NoProvider } from './provider';
import { importReference } from './reference';
import type { Json } from './normalise';
export async function selfCheck(output = 'parity-reports/self-check') {
  // A real adapter contract exercise, explicitly a harness probe, never an editor pass.
  let state: Json = {};
  const adapter: ParityAdapter = {
    name: 'T00-harness-probe',
    async open(p) { state = p; },
    async execute(tool, input) { if (tool !== 'probe.set' || !input || typeof input !== 'object' || Array.isArray(input)) throw Error('Unknown probe command'); state = { ...state as object, ...input }; return { success: true }; },
    async project() { return state; },
    async frame(t) { const n = (state as { value: number }).value; return { width: 2, height: 1, rgba: [n, 0, 0, 1, t / 1000, 0, 0, 1] }; },
    async exportMetadata() { return { kind: 'harness-probe', frameCount: 2, fps: 30 }; }
  };
  const scenario: Scenario = { version: 1, inputMode: 'fixture-free', name: 'harness dispatch and output comparison', project: { value: 0 }, edits: [{ tool: 'probe.set', input: { value: 0.5 } }], sampleTimesMs: [0, 1000], expected: { project: { value: 0.5 }, commandResults: [{ success: true }], frames: [{ width: 2, height: 1, rgba: [0.5, 0, 0, 1, 0, 0, 0, 1] }, { width: 2, height: 1, rgba: [0.5, 0, 0, 1, 1, 0, 0, 1] }], exportMetadata: { kind: 'harness-probe', frameCount: 2, fps: 30 } } };
  const report = await runScenario(scenario, adapter, { noProvider: true, output });
  if (report.status !== 'passed') throw Error(`Harness self-check failed: ${JSON.stringify(report)}`);
  const absent = await runScenario(scenario, new EditorAdapter(), { noProvider: true, output: path.join(output, 'editor-status') });
  if (absent.status !== 'not-implemented') throw Error('Missing editor incorrectly passed');
  const mock = new MockProvider();
  const events = [];
  for await (const event of mock.stream({ messages: [{ role: 'user', content: 'probe' }] })) events.push(event);
  if (!events.some(e => e.type === 'tool') || mock.requests.length !== 1) throw Error('Mock provider failed');
  let noProvider = false;
  try { for await (const _ of new NoProvider().stream({ messages: [] })) {} } catch (e) { noProvider = (e as { code: string }).code === 'NO_PROVIDER'; }
  if (!noProvider) throw Error('No-provider state was not explicit');
  return { selfCheck: 'passed', inputMode: 'fixture-free', editor: 'not-implemented', noProvider: true };
}
async function main() {
  const args = process.argv.slice(2);
  const option = (flag: string) => { const i = args.indexOf(flag); if (i < 0) return undefined; const value = args[i + 1]; if (!value || value.startsWith('--')) throw Error(`Missing value for ${flag}`); return value; };
  if (args.includes('--self-check')) { if (args.includes('--xapp-ref')) throw Error('Self-check never reads stored research references'); console.log(JSON.stringify(await selfCheck(), null, 2)); return; }
  if (args[0] === 'import-reference') {
    // Author-run only (D2): converts a golden-capture directory into the runner's reference layout.
    const [capture, out] = args.slice(1, 3);
    if (!capture || !out || capture.startsWith('--') || out.startsWith('--')) throw Error('Use import-reference <capture-dir> <out-dir> [--calls <ids.json>] [--call-id-field <name>] [--frames <folder> --time-from name-ms|name-s|frame-index|map:<file>] [--fps <n>] [--export <mp4>] [--ffprobe <json>] [--project <normalised.json>]');
    const fps = option('--fps');
    console.log(JSON.stringify(await importReference(capture, out, { calls: option('--calls'), callIdField: option('--call-id-field'), frames: option('--frames'), timeFrom: option('--time-from'), fps: fps === undefined ? undefined : Number(fps), export: option('--export'), ffprobe: option('--ffprobe'), project: option('--project') }), null, 2));
    return;
  }
  if (args.includes('--ot6-fade')) {
    // Author-run only (D2) on the stored OT-6 export (T11 integration round, QE1): Cutframe's fade frames 165–194 against the given file's (parity/ot6-fade.ts).
    const file = option('--ot6-fade');
    if (args.includes('--golden') || args.includes('--xapp-ref')) throw Error('Use --ot6-fade <export file> [--output <dir>] on its own');
    const report = await (await import('./ot6-fade')).runOt6Fade(file!, { output: option('--output') });
    console.log(JSON.stringify(report, null, 2));
    if (report.status !== 'passed') process.exitCode = 1;
    return;
  }
  if (args.includes('--g06-export')) {
    // Research-agent-run only (D2): the stored G-06 timeline scenario through Cutframe's real export (parity/g06-export.ts, T16 W13).
    // tl-ref, not ref-export: the replay is checked edit by edit against the reference's command-results.json (review r3 R3-1).
    const usage = 'Use --g06-export --sequence <timeline scenario.json> --xapp-ref <tl-ref dir> [--output <dir>]';
    const sequence = option('--sequence'), ref = option('--xapp-ref');
    if (!sequence || !ref) throw Error(usage);
    if (args.includes('--golden') || args.includes('--adapter') || args.includes('--no-provider')) throw Error(`${usage} (it always replays on T08's MG adapter with no provider)`);
    const report = await (await import('./g06-export')).runG06Export(sequence, ref, { notScoredFile: option('--not-scored'), output: option('--output') });
    console.log(JSON.stringify({ ...report, rows: `${report.rows.length} rows (report.json, ssim.tsv)` }, null, 2));
    if (report.status !== 'passed') process.exitCode = report.status === 'uncompared' ? 2 : 1;
    return;
  }
  const golden = option('--golden');
  if (golden === 'G-09') {
    // Research-agent-run only (D2): replays the stored G-09 sequence and compares the parity-mode mix with Xapp's export audio (parity/g09.ts, T13).
    const usage = 'Use --golden G-09 --xapp-ref <dir> --calls <calls.json> --media <media.json> --tool-field <name> --input-field <name> [--sections <sections.json>] [--max-lag-ms <n>] [--block-base 0|1] [--output <dir>]';
    const ref = option('--xapp-ref'), calls = option('--calls'), media = option('--media'), sections = option('--sections'), lag = option('--max-lag-ms'), base = option('--block-base');
    if (!ref || !calls || !media) throw Error(usage);
    if (base !== undefined && base !== '0' && base !== '1') throw Error('--block-base must be 0 or 1');
    if (lag !== undefined && !(Number(lag) > 0)) throw Error('--max-lag-ms must be a positive number');
    const report = await (await import('./g09')).runG09(ref, { calls: JSON.parse(await readFile(calls, 'utf8')), media: JSON.parse(await readFile(media, 'utf8')), toolField: option('--tool-field') ?? '', inputField: option('--input-field') ?? '',
      sections: sections === undefined ? undefined : JSON.parse(await readFile(sections, 'utf8')), maxLagMs: lag === undefined ? undefined : Number(lag), blockBase: base === undefined ? undefined : Number(base) as 0 | 1, output: option('--output') });
    console.log(JSON.stringify(report, null, 2));
    if (report.status !== 'passed') process.exitCode = report.status === 'uncompared' ? 2 : 1;
    return;
  }
  if (golden === 'G-18') {
    // Author-run only (D2): replays the stored G-18 caption render-mode capture and, with --export, compares Cutframe's export frames against frames/export/<mode>/ (parity/g18.ts, parity/g18-export.ts, T09).
    const usage = 'Use --golden G-18 --xapp-ref <dir> --calls <calls.json> --assets <assets.json> --plan <plan.json> --tool-field <name> --input-field <name> [--block-base 0|1] [--output <dir>] [--export --modes <m1,m2,…> --frame-name <regex> --frame-time-unit ms|s|frame [--media speech=<file>] [--media action=<file>]]';
    const ref = option('--xapp-ref'), calls = option('--calls'), assets = option('--assets'), plan = option('--plan'), base = option('--block-base'), unit = option('--frame-time-unit');
    if (!ref || !calls || !assets || !plan) throw Error(usage);
    if (base !== undefined && base !== '0' && base !== '1') throw Error('--block-base must be 0 or 1');
    // --export (the authoritative G-18 check, results §12 decision 3): the frame names, their time unit and the <mode> subfolder names are not documented (results §12 names the modes in prose; T00 harness runbook l.50), so each is a flag.
    const doExport = args.includes('--export'), exportFlags = ['--modes', '--frame-name', '--media'].filter(f => args.includes(f));
    if (!doExport && (exportFlags.length || unit !== undefined)) throw Error('--modes, --frame-name, --frame-time-unit and --media are only used with --export');
    let exportCompare: import('./g18-export').G18Export | undefined;
    if (doExport) {
      const modes = option('--modes'), frameName = option('--frame-name');
      if (!modes || !frameName || !unit) throw Error('--export needs --modes <m1,m2,…> (the render-mode subfolder names), --frame-name <regex> (group 1 = the frame time) and --frame-time-unit ms|s|frame: the names of frames/export/<mode>/ and the <mode> subfolders are not documented (results §12 names the modes in prose; T00 harness runbook l.50)');
      const media: Record<string, string> = {};
      args.forEach((a, i) => {
        if (a !== '--media') return;
        const m = /^(speech|action)=(.+)$/.exec(args[i + 1] ?? '');
        if (!m) throw Error('--media takes speech=<file> or action=<file>');
        if (m[1] in media) throw Error(`--media ${m[1]} is given twice`);
        media[m[1]] = m[2];
      });
      const ex = await import('./g18-export');
      exportCompare = ex.compareExport(ref, { modes: modes.split(',').map(s => s.trim()).filter(Boolean), frameName, frameUnit: unit as 'ms' | 's' | 'frame', media });
    }
    const report = await (await import('./g18')).runG18(ref, { calls: JSON.parse(await readFile(calls, 'utf8')), assets: JSON.parse(await readFile(assets, 'utf8')), plan: JSON.parse(await readFile(plan, 'utf8')),
      toolField: option('--tool-field') ?? '', inputField: option('--input-field') ?? '', blockBase: base === undefined ? undefined : Number(base) as 0 | 1, output: option('--output'), export: exportCompare });
    console.log(JSON.stringify(report, null, 2));
    if (report.status !== 'passed') process.exitCode = report.status === 'uncompared' ? 2 : 1;
    return;
  }
  if (golden === 'G-03') {
    // Author-run only (D2): replays the stored G-03 text-animation capture call by call in lane R's run order (parity/g03.ts, T27).
    // --export (T27 slice 3, parity/g03-export.ts): the replayed state is exported and compared with frames/export/ (T05's check and
    // A15's SSIM); it needs --assets (the stored S4 asset id → S4, lane A 13 Dec 06:12 ruling 4). The flags are required as for G-18 (tickets T27 Build 4).
    const usage = 'Use --golden G-03 --xapp-ref <dir> --calls <calls.json> --tool-field <name> --input-field <name> --frame-name <regex> --frame-time-unit frame [--output <dir>] [--export --assets <assets.json> [--media S4=<file>]] (the stored folder: --tool-field tool --input-field input, RC 5.10)';
    const ref = option('--xapp-ref'), calls = option('--calls'), toolField = option('--tool-field'), inputField = option('--input-field'), frameName = option('--frame-name'), unit = option('--frame-time-unit');
    if (!ref || !calls || !toolField || !inputField || !frameName || !unit) throw Error(usage);
    const doExport = args.includes('--export'), assets = option('--assets');
    if (!doExport && args.includes('--media')) throw Error('--media is only used with --export');
    if (!doExport && assets !== undefined) throw Error('--assets is only used with --export (G-03 maps the stored S4 asset id for the export)');
    if (doExport && assets === undefined) throw Error('--export needs --assets <assets.json>: the stored S4 asset id → S4 (as G-18\'s --assets)');
    const media: { S4?: string } = {};
    args.forEach((a, i) => {
      if (a !== '--media') return;
      const m = /^S4=(.+)$/.exec(args[i + 1] ?? '');
      if (!m) throw Error('--media takes S4=<file>');
      if (media.S4 !== undefined) throw Error('--media S4 is given twice');
      media.S4 = m[1];
    });
    const text = await readFile(calls, 'utf8');
    let list: unknown;
    try { list = JSON.parse(text); } catch (e) { throw Error(`--calls is not valid JSON (${calls}): ${(e as Error).message}`); }
    const exportCompare = doExport ? (await import('./g03-export')).compareExport(ref, { frameName, media }) : undefined;
    const report = await (await import('./g03')).runG03(ref, { calls: list, toolField, inputField, frameName, frameTimeUnit: unit, output: option('--output'),
      ...(doExport ? { assets: JSON.parse(await readFile(assets!, 'utf8')), export: exportCompare } : {}) });
    console.log(JSON.stringify(report, null, 2));
    if (report.status !== 'passed') process.exitCode = report.status === 'uncompared' ? 2 : 1;
    return;
  }
  if (golden === 'G-13') {
    // Author-run only (D2): replays the stored G-13 tool suite through the served path (parity/g13.ts, T18). The tab's
    // dispatcher imports Vite-only modules (import.meta.glob, `?url`), so g13.ts is loaded through Vite's module runner.
    const usage = 'Use --golden G-13 --xapp-ref <dir> [--assets <assets.json>] [--parallel <blocks.json>] [--output <dir>] (steps from <dir>/results.jsonl; --assets defaults to the RC 8.1 H3 uploads)';
    const ref = option('--xapp-ref'), assets = option('--assets'), parallel = option('--parallel');
    if (!ref) throw Error(usage);
    const { createServer, createServerModuleRunner } = await import('vite');
    const server = await createServer({ configFile: false, root: path.resolve(import.meta.dirname, '..'), logLevel: 'error', appType: 'custom', server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true } });
    const runner = createServerModuleRunner(server.environments.ssr, { hmr: false });
    try {
      const { runG13 } = await runner.import<typeof import('./g13')>(path.join(import.meta.dirname, 'g13.ts'));
      const report = await runG13(ref, { assets: assets === undefined ? undefined : JSON.parse(await readFile(assets, 'utf8')),
        parallel: parallel === undefined ? undefined : JSON.parse(await readFile(parallel, 'utf8')), output: option('--output') });
      console.log(JSON.stringify(report, null, 2));
      if (report.status !== 'passed') process.exitCode = report.status === 'uncompared' ? 2 : 1;
    } finally { await runner.close(); await server.close(); }
    return;
  }
  if (golden === 'G-04' && args.includes('--export')) {
    // Author-run only (D2): G-04 --export (T27 slice 3, parity/g04-export.ts): the replayed state at x001 is exported and compared
    // with frames/export/ at SSIM >= 0.98. --assets maps the stored S1 and S4 asset ids (lane A 13 Dec 06:12, ruling 4); without
    // --export the G-04 replay stays shapes only (below).
    const usage = 'Use --golden G-04 --xapp-ref <dir> --calls <calls.json> --tool-field <name> --input-field <name> --export --frame-name <regex> --frame-time-unit frame --assets <assets.json> [--media S1=<file>] [--media S4=<file>] [--block-base 0|1] [--output <dir>]';
    const ref = option('--xapp-ref'), calls = option('--calls'), frameName = option('--frame-name'), unit = option('--frame-time-unit'), assets = option('--assets'), base = option('--block-base');
    if (!ref || !calls) throw Error(usage);
    if (!frameName || unit !== 'frame' || !assets) throw Error('--export needs --frame-name <regex> (group 3 = t in seconds, group 4 = f), --frame-time-unit frame and --assets <assets.json> (the stored S1 and S4 asset ids → S1 / S4): the stored G-04 frames are ex-<group>-<name>-t<s>s-f<f>.png, paired by f (tickets T27, "What is stored for G-04")');
    const media: { S1?: string; S4?: string } = {};
    args.forEach((a, i) => {
      if (a !== '--media') return;
      const m = /^(S1|S4)=(.+)$/.exec(args[i + 1] ?? '');
      if (!m) throw Error('--media takes S1=<file> or S4=<file>');
      if (media[m[1] as 'S1' | 'S4'] !== undefined) throw Error(`--media ${m[1]} is given twice`);
      media[m[1] as 'S1' | 'S4'] = m[2];
    });
    if (base !== undefined && base !== '0' && base !== '1') throw Error('--block-base must be 0 or 1');
    const exportCompare = (await import('./g04-export')).compareExport(ref, { frameName, frameTimeUnit: unit, media });
    const report = await (await import('./g04')).runG04(ref, { calls: JSON.parse(await readFile(calls, 'utf8')), assets: JSON.parse(await readFile(assets, 'utf8')), toolField: option('--tool-field') ?? '', inputField: option('--input-field') ?? '',
      blockBase: base === undefined ? undefined : Number(base) as 0 | 1, output: option('--output'), export: exportCompare });
    console.log(JSON.stringify(report, null, 2));
    if (report.status !== 'passed') process.exitCode = report.status === 'uncompared' ? 2 : 1;
    return;
  }
  if (golden !== undefined) {
    // Author-run only (D2): replays the stored G-01 / G-02 / G-04 / G-07 / G-08 sequence through the direct-call harness (parity/g01.ts, parity/g02.ts, parity/g04.ts, parity/g07.ts, parity/g08.ts).
    // G-02 / G-07 --export (T16 W13, parity/golden-export.ts): the stored export's layout is research's fact (RC 5.3 part B, D57), so only the media are flags.
    const usage = 'Use --golden G-01 --xapp-ref <dir> --calls <calls.json> --assets <assets.json> --tool-field <name> --input-field <name> [--block-base 0|1] [--output <dir>], or --golden G-02 with the same options and [--item <xapp-item-id>] [--frames --frame-time-unit ms|s|frame] [--export [--media S1=<file>]], or --golden G-07 with the G-01 options (--assets maps Xapp asset ids to S3a, S3b or S3c) and [--export [--media S3a=<file>] [--media S3b=<file>] [--media S3c=<file>]], or --golden G-04 with the G-01 options but no --assets (T06: shapes only), or --golden G-08 with the G-01 options (--assets maps Xapp asset ids to S1 or S2c) and [--export --frame-name <regex> --frame-time-unit ms|s|frame --windows <spec> [--media S1=<file>] [--media S2c=<file>] [--export-ffprobe <file>]]';
    const ref = option('--xapp-ref'), calls = option('--calls'), assets = option('--assets'), base = option('--block-base'), itemId = option('--item');
    const frames = args.includes('--frames'), unit = option('--frame-time-unit');
    if (!['G-01', 'G-02', 'G-04', 'G-07', 'G-08'].includes(golden) || !ref || !calls || (golden !== 'G-04' && !assets)) throw Error(usage);
    if (golden === 'G-04' && assets !== undefined) throw Error('--assets is not a G-04 option (shapes only)');
    if (base !== undefined && base !== '0' && base !== '1') throw Error('--block-base must be 0 or 1');
    if (golden !== 'G-02' && itemId !== undefined) throw Error('--item is a G-02 option');
    // G-08 --export (T11 integration round, parity/g08-export.ts): the frame names, their time unit and _windows.json are not documented (T00 harness runbook l.50), so each is a flag.
    const doExport = args.includes('--export'), goldenExport = golden === 'G-02' || golden === 'G-07', g08Export = golden === 'G-08' && doExport;
    const exportFlags = ['--frame-name', '--windows', '--media', '--export-ffprobe'].filter(f => args.includes(f)), g08Only = exportFlags.filter(f => f !== '--media');
    if (goldenExport && g08Only.length) throw Error(`${g08Only.join(', ')}: G-08 options (G-02 and G-07 take --export [--media <fixture>=<file>])`);
    if (goldenExport && !doExport && exportFlags.length) throw Error('--media is only used with --export');
    if (golden !== 'G-08' && !goldenExport && (doExport || exportFlags.length)) throw Error('--export and --media are G-02, G-07 and G-08 options; --frame-name, --windows and --export-ffprobe are G-08 options');
    if (golden === 'G-08' && !g08Export && (exportFlags.length || unit !== undefined)) throw Error('--frame-name, --frame-time-unit, --windows, --media and --export-ffprobe are only used with --export');
    if (golden !== 'G-02' && (frames || unit !== undefined && golden !== 'G-08')) throw Error('--item, --frames and --frame-time-unit are G-02 options');
    // T00 harness runbook l.50: the unit of <t> in frames/F1-<t>.jpg is not documented, so it is never assumed.
    if (frames && unit === undefined) throw Error('--frames needs --frame-time-unit ms|s|frame: the unit of <t> in frames/F1-<t>.jpg / F2-<t>.jpg is not documented (T00 harness runbook l.50)');
    if (!frames && unit !== undefined && golden !== 'G-08') throw Error('--frame-time-unit is only used with --frames');
    let exportCompare: import('./g08-export').G08Export | undefined;
    if (g08Export) {
      const frameName = option('--frame-name'), windows = option('--windows');
      if (!frameName || !unit || !windows) throw Error('--export needs --frame-name <regex> (group 1 = the frame time), --frame-time-unit ms|s|frame and --windows start=<field>,length=<field>,label=<field>,unit=ms|s|frame[,list=<key>]: the names of frames/export/ and the schema of _windows.json are not documented (T00 harness runbook l.50)');
      const media: Record<string, string> = {};
      args.forEach((a, i) => {
        if (a !== '--media') return;
        const m = /^(S1|S2c)=(.+)$/.exec(args[i + 1] ?? '');
        if (!m) throw Error('--media takes S1=<file> or S2c=<file>');
        if (m[1] in media) throw Error(`--media ${m[1]} is given twice`);
        media[m[1]] = m[2];
      });
      const ex = await import('./g08-export');
      exportCompare = ex.compareExport(ref, { frameName, frameUnit: unit as 'ms' | 's' | 'frame', windows: ex.parseWindowSpec(windows), media, exportProbe: option('--export-ffprobe') });
    }
    let goldenCompare: import('./golden-export').GoldenExport | undefined;
    if (goldenExport && doExport) {
      const ge = await import('./golden-export'), spec = golden === 'G-02' ? ge.G02 : ge.G07, names = Object.keys(spec.store), media: Record<string, string> = {};
      args.forEach((a, i) => {
        if (a !== '--media') return;
        const m = /^([^=]+)=(.+)$/.exec(args[i + 1] ?? '');
        if (!m || !names.includes(m[1])) throw Error(`--media takes ${names.map(n => `${n}=<file>`).join(' or ')} for ${golden}`);
        if (m[1] in media) throw Error(`--media ${m[1]} is given twice`);
        media[m[1]] = m[2];
      });
      goldenCompare = ge.compareGoldenExport(spec, ref, { media });
    }
    const { compareFrames, FRAME_TIME_UNITS } = frames || unit !== undefined ? await import('./g02-frames') : { compareFrames: undefined, FRAME_TIME_UNITS: [] };
    if (unit !== undefined && !(FRAME_TIME_UNITS as string[]).includes(unit)) throw Error('--frame-time-unit must be ms, s or frame');
    const common = { calls: JSON.parse(await readFile(calls, 'utf8')), assets: assets === undefined ? {} : JSON.parse(await readFile(assets, 'utf8')), toolField: option('--tool-field') ?? '', inputField: option('--input-field') ?? '',
      blockBase: base === undefined ? undefined : Number(base) as 0 | 1, output: option('--output') };
    const report = golden === 'G-01' ? await (await import('./g01')).runG01(ref, common)
      : golden === 'G-04' ? await (await import('./g04')).runG04(ref, common)
      : golden === 'G-07' ? await (await import('./g07')).runG07(ref, { ...common, export: goldenCompare })
      : golden === 'G-08' ? await (await import('./g08')).runG08(ref, { ...common, export: exportCompare })
      : await (await import('./g02')).runG02(ref, { ...common, item: itemId, frames: compareFrames && compareFrames(ref, unit as 'ms' | 's' | 'frame'), export: goldenCompare });
    console.log(JSON.stringify(report, null, 2));
    if (report.status !== 'passed') process.exitCode = report.status === 'uncompared' ? 2 : 1;
    return;
  }
  const sequence = option('--sequence');
  if (!sequence) throw Error('Use --self-check, import-reference <capture-dir> <out-dir> …, --golden G-01|G-02|G-03|G-04|G-07|G-08|G-09|G-13|G-18 …, --ot6-fade <export file> [--output <dir>], --g06-export --sequence <scenario.json> --xapp-ref <dir> …, or --sequence <scenario.json> [--adapter <module.ts>] [--no-provider] [--xapp-ref <explicit-directory>]');
  const scenario = JSON.parse(await readFile(sequence, 'utf8')) as Scenario;
  const module = option('--adapter');
  const adapter: ParityAdapter = module ? (await import(pathToFileURL(path.resolve(module)).href)).createAdapter() : new EditorAdapter();
  const report = await runScenario(scenario, adapter, { noProvider: args.includes('--no-provider'), output: option('--output') ?? 'parity-reports/latest', referenceDir: option('--xapp-ref') });
  console.log(JSON.stringify(report, null, 2));
  if (report.status !== 'passed') process.exitCode = report.status === 'not-implemented' ? 2 : 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(e => { console.error(e.message); process.exitCode = 1; });
