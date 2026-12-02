// Net labels around a wide IC must form tidy rows opposite the pins, like the EasyEDA copilot:
// one stub length per symbol side, straight stubs, no label on a pin, text along the stub.
// Usage: node dist-tests/test-label-layout.js [schematic.kicad_sch ...]  (with files: print metrics only)
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { extractCircuit } from '../src/circuit/extract';
import { getPcbSchematic, getSchematic } from '../src/kicad/schematic-reader';
import { getProjectInfo } from '../src/kicad/project-tree';
import { schematicTemplate } from '../src/kicad/schematic-template';
import type { CircuitMod } from '../src/types/circuit';
import { formatLabelMetrics, measureLabelLayout, measureLocalLabelText, SideMetrics } from './label-metrics';

const files = process.argv.slice(2);
if (files.length) {
    for (const file of files) console.log(formatLabelMetrics(file, measureLabelLayout(await readFile(file, 'utf8'))));
    process.exit(0);
}

const sideNames = [
    ['VIN_SENSE', 'EN', 'IO34', 'ADC_CHANNEL_LONG_NAME', 'IO35'],
    ['SPI_MOSI', 'SPI_MISO', 'SPI_SCK', 'CS', 'IO21'],
    ['GND', '3V3', 'RESET_N', 'I2C_SDA', 'I2C_SCL'],
    ['TXD0', 'RXD0', 'IO0', 'IO2', 'local:ROOT:BOOT_SEL'],
];
// Pin angle is the direction the pin extends into the body: left pins 0, right 180, top 270, bottom 90.
const pins = sideNames.flatMap((names, side) => names.map((name, index) => {
    const offset = (2 - index) * 2.54;
    const [x, y, angle] = [[-12.7, offset, 0], [12.7, offset, 180], [offset, 12.7, 270], [offset, -12.7, 90]][side];
    return { number: String(side * 5 + index + 1), name, x, y, angle };
}));
const font = '(effects (font (size 1.27 1.27)))';
const symbol = `(symbol "Test:WideIC" (pin_names (offset 1.016)) (in_bom yes) (on_board yes)
    (property "Reference" "U" (at 0 15.24 0) ${font})
    (property "Value" "WideIC" (at 0 -15.24 0) ${font})
    (symbol "WideIC_0_1" (rectangle (start -10.16 10.16) (end 10.16 -10.16) (stroke (width 0) (type default)) (fill (type none))))
    (symbol "WideIC_1_1" ${pins.map(p => `(pin passive line (at ${p.x} ${p.y} ${p.angle}) (length 2.54) (name "${p.name.replace(/^.*:/, '')}" ${font}) (number "${p.number}" ${font}))`).join(' ')}))`;
const body = `(symbol (lib_id "Test:WideIC") (at 50.8 50.8 0) (unit 1) (in_bom yes) (on_board yes) (dnp no) (uuid "${randomUUID()}")
    (property "Reference" "U0" (at 50.8 35.56 0) ${font})
    (property "Value" "WideIC" (at 50.8 66.04 0) ${font}))`;

const output = resolve('.test-output/label-layout');
await mkdir(output, { recursive: true });
const directory = await mkdtemp(join(output, 'run-'));
const main = join(directory, 'main.kicad_sch'), seed = join(directory, 'seed.kicad_sch');
await writeFile(join(directory, 'main.kicad_pro'), '{}');
await writeFile(main, schematicTemplate({ uuid: randomUUID(), major: 9 }));
await writeFile(seed, schematicTemplate({ uuid: randomUUID(), major: 9 })
    .replace('(lib_symbols)', `(lib_symbols ${symbol})`).replace(/\)\s*$/, `${body})`));

const realFetch = globalThis.fetch;
try {
    await getProjectInfo(join(directory, 'main.kicad_pro'));
    const native = (await getSchematic(seed)).components[0];
    assert.ok(native.part_uuid);
    globalThis.fetch = async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        const match = url.pathname.match(/^\/api\/devices\/([^/]+)$/);
        if (match && decodeURIComponent(match[1]) === native.part_uuid) {
            return Response.json({ success: false, result: null, msg: 'fixture asset is local' });
        }
        return realFetch(input, init);
    };
    const mod: CircuitMod = {
        add_components: [{
            designator: 'U1', part_uuid: native.part_uuid!, value: 'WideIC', block_name: 'IC', search_query: '',
            pins: pins.map(p => ({ pin_number: p.number, name: p.name.replace(/^.*:/, ''), signal_name: p.name })),
        }],
        rm_components: null, add_reused_blocks: [], external_connect: null, external_rm_connect: null,
    };
    await extractCircuit(main, mod);
    const source = await readFile(main, 'utf8');

    // Every pin keeps its net.
    const exported = await getPcbSchematic(main);
    const u1 = exported.components.find(c => c.designator === 'U1')!;
    for (const pin of pins) {
        assert.equal(u1.pins.find(p => String(p.pin_number) === pin.number)?.signal_name.replace(/^local:\w+:/, ''),
            pin.name.replace(/^local:\w+:/, ''), `pin ${pin.number} lost its net`);
    }

    const metrics = measureLabelLayout(source);
    console.log(formatLabelMetrics('WideIC fixture', metrics));
    const sides = Object.values(metrics.symbols.U1?.sides ?? {}) as SideMetrics[];
    assert.ok(sides.length >= 4, 'U1 must have pins on four sides');
    for (const side of sides) {
        assert.ok(side.stubLengths.length <= 1, `labels of one side (global, local, hierarchical alike) must end on one column: ${side.stubLengths.join('/')}`);
        assert.equal(side.bentStubs, 0, 'stubs must be straight');
        assert.equal(side.labelsOnPins, 0, 'no label may sit on a pin');
        assert.equal(side.crossings, 0, 'stubs must not cross without a junction');
        assert.equal(side.rotationMismatch, 0, 'label text must run along its stub');
        assert.equal(side.textOffWire, 0, 'a local label text must lie fully over its own wire');
    }
    // The longest name in a column decides the shared length: 21 characters need 30.48 mm (EasyEDA formula).
    assert.ok(sides.some(side => side.stubLengths[0] >= 30.47), 'stub length must follow the longest label in its column');
    const fixture = measureLocalLabelText(source);
    assert.deepEqual(fixture.offWire, [], 'every local label text must lie over its own wire');
    // Optional: a rebuilt project folder (every sheet) must satisfy the same rule.
    if (process.env.VORTEX_REBUILD_DIR) {
        const failures: string[] = [];
        const { readdir } = await import('node:fs/promises');
        for (const name of (await readdir(process.env.VORTEX_REBUILD_DIR)).filter(file => file.endsWith('.kicad_sch'))) {
            const sheet = measureLocalLabelText(await readFile(join(process.env.VORTEX_REBUILD_DIR, name), 'utf8'));
            console.log(`${name}: ${sheet.total} local labels, ${sheet.offWire.length} not fully over their wire ${sheet.offWire.slice(0, 5).join(' ')}`);
            failures.push(...sheet.offWire.map(item => `${name}: ${item}`));
        }
        assert.deepEqual(failures, [], 'local label text must lie over its own wire on every sheet');
    }
    console.log(`Label layout regression passed: ${directory}`);
} finally { globalThis.fetch = realFetch; }
