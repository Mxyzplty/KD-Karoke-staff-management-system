// SPDX-License-Identifier: AGPL-3.0-only
// T27 item 7: G-18's self-test runs in `npm test`. It spawns the standalone check `parity/g18-synthetic.ts` (the base replay,
// the 3 seeded faults, the SSIM floor, the frame names and the mode folders; its main(), l.83-127) and checks exit 0 and the
// summary that main() prints only after every check passed, so a run whose main() never started cannot pass. NOT Xapp parity:
// the stored folder is synthetic and no stored reference is read. No --export, so nothing launches a browser (g08-export.ts
// loads vite and playwright only inside its export function, which main() never calls). The script is spawned with separate
// arguments, as tests/t27-g03.test.ts spawns the parity CLI.
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const TSX = path.resolve('node_modules/tsx/dist/cli.mjs');

describe('G-18 synthetic self-test in npm test (T27 item 7; synthetic, not Xapp parity)', () => {
  it('runs parity/g18-synthetic.ts to exit 0 with every check reported', () => {
    const r = spawnSync(process.execPath, [TSX, 'parity/g18-synthetic.ts'], { encoding: 'utf8', timeout: 120000 });
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ selfCheck: 'g18', replay: 'passed', faultsDetected: 3, ssim: 'one-pixel change detected', frameNames: 'validated', modeFolders: 'validated' });
  }, 120_000);
});
