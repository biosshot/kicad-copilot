import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

// extract_circuit must be able to flip an already-connected pin to NC and back (no-connect marker).
await mkdir(resolve('.test-output'), { recursive: true });
const dir = await mkdtemp(resolve('.test-output/nc-connect-'));
try {
    const bundle = join(dir, 'bundle.mjs');
    await build({
        stdin: { contents: "export { extractCircuit } from './src/circuit/extract';", resolveDir: resolve('.'), loader: 'ts' },
        outfile: bundle, bundle: true, packages: 'external', platform: 'node', format: 'esm', logLevel: 'silent',
    });
    const { extractCircuit } = await import(pathToFileURL(bundle).href);
    const project = join(dir, 'dcdc');
    await cp(resolve('examples/dcdc-hierarchical'), project, { recursive: true });
    const path = join(project, 'Buck3V.kicad_sch');
    const call = (extra) => extractCircuit(path, {
        add_components: [], add_reused_blocks: [], rm_components: null,
        external_connect: null, external_rm_connect: null, ...extra,
    });
    const countNc = async () => ((await readFile(path, 'utf8')).match(/\(no_connect/g) ?? []).length;
    const before = await countNc();
    // U1.9 is connected to local:Buck3V:SS; mark it NC.
    await call({ external_connect: [{ designator: 'U1', pin_number: '9', signal_name: 'NC' }] });
    assert.equal(await countNc(), before + 1, 'connected pin gained a no-connect marker');
    // And back to a net: the marker must be removed again.
    await call({ external_connect: [{ designator: 'U1', pin_number: '9', signal_name: 'local:Buck3V:SS' }] });
    assert.equal(await countNc(), before, 'no-connect marker removed when the pin is reconnected');
    console.log('test-nc-connect: all assertions passed');
} catch (error) {
    // CI runners have no KiCad installed; this test needs kicad-cli.
    if (!String(error?.message ?? error).includes('kicad-cli not found')) throw error;
    console.log('test-nc-connect: skipped (kicad-cli not found)');
} finally {
    await rm(dir, { recursive: true, force: true });
}
