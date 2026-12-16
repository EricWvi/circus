import { mkdir, writeFile } from 'node:fs/promises';
import { capture, outputDir } from './capture.mjs';
import { contextCase, sizeTextCase } from './size-text-cases.mjs';

const rows = [];
const output = `${outputDir}/size-text-probes.json`;
await mkdir(outputDir, { recursive: true });
async function probe(size, multiline = false, define = sizeTextCase) {
  const { fixture } = await capture(define(size, multiline), { persist: false });
  const result = fixture.steps[0].result;
  const text = typeof result.content === 'string' ? result.content : JSON.stringify(result.content);
  const reported = text.match(/File content \(([^)]+)\)/)?.[1];
  if (!result.is_error || !reported) throw Error(`Unexpected result: ${text}`);
  rows.push({ size, structure: multiline ? '100-byte lines' : 'single line', reported, result });
  await writeFile(output, `${JSON.stringify(rows, null, 2)}\n`);
  console.log(`${size} ${multiline ? 'lines' : 'single'}: ${reported}`);
  if (text.includes('Even with allow_large')) return true;
  if (text.includes('To read it anyway')) return false;
  return undefined;
}
// Keep the historical bisection points comparable even when a release
// removes the old 512KB reporting plateau entirely.
const sizes = [400000, 524288, 524289, 600000, 1048576, 2000000, 3200000, 3200001, 4000000, 8000000, 16777216, 33554432, 104857600, 12388608, 10194304, 11291456, 10742880, 10468592, 10605736, 10537164, 10502878, 10485735, 10494306, 10490020, 10487877, 10486806, 10486270, 10486002, 10485868, 10485801, 10485768, 10485751, 10485759, 10485763, 10485761, 10485760];
for (const size of sizes) await probe(size);
for (const size of [10485759, 10485760]) await probe(size, true);

// Hold the request length constant across both file layouts and all sizes.
for (const multiline of [false, true]) {
  let low = 262145;
  let high = 3200000;
  const warning = size => probe(size, multiline, contextCase);
  if (await warning(low) !== false || await warning(high) !== true) {
    console.log('Cannot bracket the context warning. Check the measured wording and context budget.');
    continue;
  }
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    const result = await warning(mid);
    if (result === undefined) throw Error('Unrecognized Read size advice at ' + mid);
    if (result) high = mid;
    else low = mid;
  }
  console.log('First context warning for ' + (multiline ? '100-byte lines' : 'single line') + ': ' + high);
}
