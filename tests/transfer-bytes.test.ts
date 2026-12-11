// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from 'vitest';
import { outputCode, transferBytes } from '../parity/oracle/transfer';

test('transferBytes leaves a Buffer argument unchanged', () => {
  const buf = Buffer.from([128, 128, 128, 255]);            // one RGBA pixel, mid-grey
  const out = transferBytes(buf, 'output');
  expect(Array.from(out)).toEqual([outputCode(128), outputCode(128), outputCode(128), 255]);
  expect(Array.from(buf)).toEqual([128, 128, 128, 255]);    // fails on master
});
