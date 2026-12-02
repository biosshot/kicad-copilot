import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

await mkdir(resolve('.test-output'), { recursive: true });
const dir = await mkdtemp(resolve('.test-output/import-pad-orientation-'));
try {
  const bundle = join(dir, 'place.mjs');
  await build({ stdin: { contents: `export {placeLibraryFootprint} from './src/kicad/board-assemble'; export {parseSExpression} from './src/kicad/sexpr/ast';`, resolveDir: resolve('.'), loader: 'ts' }, outfile: bundle, bundle: true, platform: 'node', format: 'esm', logLevel: 'silent' });
  const { placeLibraryFootprint, parseSExpression } = await import(pathToFileURL(bundle));
  const lib = `(footprint "T:Q" (layer "F.Cu")
    (pad "1" smd rect (at -6.98 -5.95 90) (size 0.4 0.8) (layers "F.Cu" "F.Paste" "F.Mask"))
    (pad "2" smd rect (at -5.95 -7.03) (size 0.4 0.8) (layers "F.Cu" "F.Paste" "F.Mask")))`;
  const pads = (fp) => fp.filter((x) => Array.isArray(x) && x[0].value === 'pad').map((p) => {
    const at = p.find((x) => Array.isArray(x) && x[0].value === 'at');
    return [at[1].value, at[2].value, at[3]?.value ?? '0'].map(Number);
  });
  // Values below are what KiCad itself wrote for U4 (ESP32-S3-MINI) on B.Cu at 90 deg.
  const bottom = parseSExpression(lib);
  placeLibraryFootprint(bottom, 'B.Cu', 203.2, 88.5, 90);
  assert.deepEqual(pads(bottom), [[-6.98, 5.95, 0], [-5.95, 7.03, 90]]);
  // Top side: absolute angle = local angle + footprint rotation, no mirroring.
  const top = parseSExpression(lib);
  placeLibraryFootprint(top, 'F.Cu', 10, 10, 90);
  assert.deepEqual(pads(top), [[-6.98, -5.95, 180], [-5.95, -7.03, 90]]);
  const flat = parseSExpression(lib);
  placeLibraryFootprint(flat, 'F.Cu', 10, 10, 0);
  assert.deepEqual(pads(flat), [[-6.98, -5.95, 90], [-5.95, -7.03, 0]]);
  console.log('PASS imported footprints keep pad orientation on top and bottom sides');
} finally { await rm(dir, { recursive: true, force: true }); }
