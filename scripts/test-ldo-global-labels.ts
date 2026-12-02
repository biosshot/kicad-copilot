#!/usr/bin/env node
// Regression for issue #1: beautify must route an LDO block whose nets are global labels on pin ends.
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { beautifySchematic } from '../src/circuit/beautify';
import { extractCircuit } from '../src/circuit/extract';
import { createDocument } from '../src/kicad/create-document';
import { getSchematic } from '../src/kicad/schematic-reader';
import type { CircuitMod } from '../src/types/circuit';

const REGULATOR = '8c72fdff8032447e8704660d377171f6'; // Regulator_Linear:AP2112K-3.3
const CAPACITOR = 'e10bc30d72324129a5b7daae4e75f56f'; // Device:C

function part(designator: string, partUuid: string, nets: Record<string, string>, value: string): CircuitMod['add_components'][number] {
    return {
        designator, value, block_name: 'LDO', search_query: value, part_uuid: partUuid,
        pins: Object.entries(nets).map(([pin_number, signal_name]) => ({ pin_number, name: pin_number, signal_name })),
    };
}

async function scenario(root: string, name: string, vin: string, vout: string) {
    const directory = join(root, name);
    await mkdir(directory, { recursive: true });
    await createDocument({ doc_type: 'project', path: join(directory, 'test.kicad_pro') });
    const path = join(directory, 'test.kicad_sch');
    await extractCircuit(path, {
        add_components: [
            part('U1', REGULATOR, { '1': vin, '2': 'GND', '3': vin, '4': 'NC', '5': vout }, 'AP2112K-3.3'),
            part('C1', CAPACITOR, { '1': vin, '2': 'GND' }, '10uF'),
            part('C2', CAPACITOR, { '1': vout, '2': 'GND' }, '10uF'),
            part('C3', CAPACITOR, { '1': vout, '2': 'GND' }, '100nF'),
        ],
        rm_components: null, add_reused_blocks: [], external_connect: null, external_rm_connect: null,
    });
    // The extractor draws rail names as power glyphs; the issue sheet uses plain global labels on the pin ends.
    const source = await readFile(path, 'utf8');
    const glyph = /\t\(symbol \(lib_id "power:VCC"\) \(at ([\d.-]+) ([\d.-]+) \d+\)(?:[^\n]*\n){6}/g;
    const labelled = source.replace(glyph, (_match, x, y) => (
        `\t(global_label "${vout}" (shape bidirectional) (at ${x} ${y} 0) (effects (font (size 1.27 1.27)) (justify left))\n`
        + `\t\t(uuid "${randomUUID()}"))\n`));
    if (labelled === source && vout !== 'P3V3') throw new Error(`${name}: no power glyph converted to a global label`);
    await writeFile(path, labelled);
    await beautifySchematic(path, { LDO: ['U1', 'C1', 'C2', 'C3'] });
    const circuit = await getSchematic(path);
    const expected: Array<[string, string, string]> = [
        ['U1', '1', vin], ['U1', '3', vin], ['C1', '1', vin], ['U1', '5', vout], ['C2', '1', vout], ['C3', '1', vout],
        ['U1', '2', 'GND'], ['C1', '2', 'GND'], ['C2', '2', 'GND'], ['C3', '2', 'GND'],
    ];
    for (const [designator, pin, signal] of expected) {
        const actual = circuit.components.find(c => c.designator === designator)?.pins.find(p => String(p.pin_number) === pin)?.signal_name;
        if (actual !== signal) throw new Error(`${name}: ${designator}.${pin} expected ${signal}, got ${actual || '<empty>'}`);
    }
    console.log(`ok ${name}`);
}

async function main() {
    const output = resolve('.test-output');
    await mkdir(output, { recursive: true });
    const root = await mkdtemp(join(output, 'ldo-global-'));
    let completed = false;
    try {
        await scenario(root, 'ldo-3v3', 'VBUS', '+3V3');
        await scenario(root, 'ldo-vdd-3v3', 'VBUS', 'VDD_3V3');
        await scenario(root, 'ldo-p3v3', 'VBUS', 'P3V3');
        completed = true;
    } finally {
        if (completed && !process.env.KEEP) await rm(root, { recursive: true, force: true });
        else console.error(`failed test artifacts: ${root}`);
    }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
