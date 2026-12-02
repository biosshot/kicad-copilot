// Converted symbols are re-anchored on the backend's real pin positions, so server edges start exactly
// at the KiCad pin (no cross-axis jog, no duplicate parallel wire) and redundant pin names are hidden.
// Usage: node dist-tests/test-symbol-alignment.js
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { extractCircuit } from '../src/circuit/extract';
import { alignSymbolAnchor, backendPinPadding, checkLeads, leadedSectionPoints, originAnchor, parseEdaSymbolPins, serverCoordinateClusters, symbolOriginShift, withoutGridHooks } from '../src/kicad/assembly';
import { getProjectInfo } from '../src/kicad/project-tree';
import { schematicTemplate } from '../src/kicad/schematic-template';
import { atom, parseSExpression, SExpression, token } from '../src/kicad/sexpr/ast';
import { children } from '../src/kicad/schematic-assets';
import { hideRedundantPinNames, normalizedComponentSymbol } from '../src/kicad/symbol';
import type { CircuitAssembly, CircuitMod } from '../src/types/circuit';

type Component = CircuitAssembly['components'][number];

// --- unit: anchor alignment ------------------------------------------------------------------------
{
    assert.equal(backendPinPadding(2), 10);
    assert.equal(backendPinPadding(41), 40);
    // A resistor: backend box is the symbol rect plus 10 units of padding on each side.
    // Real pins sit 40 units apart at x = 20..60 (box 0..80), endpoints on the box edge.
    const component = {
        designator: 'R1', value: '10k', pins: [], block_name: 'b',
        pos: { designator: 'R1', x: 100, y: 200, rotate: 0, width: 80, height: 30, center: { x: 40, y: 15 } },
    } as unknown as Component;
    const placement = { offset: { x: 0, y: 0 } };
    // KiCad symbol origin is at the centre of the body but its pins are 5.08 mm from it (±20 units),
    // i.e. the backend's real pins; a 1.27 mm cross-axis shift in the backend model must be absorbed.
    const pins = [
        { number: '1', name: '1', x: -5.08, y: 0, angle: 0 },
        { number: '2', name: '2', x: 5.08, y: 0, angle: 180 },
    ];
    const endpoints = new Map([['1', { x: 100, y: 200 + 15 + 5 }], ['2', { x: 180, y: 200 + 15 + 5 }]]);
    const aligned = alignSymbolAnchor({ component, pins, endpoints, rotation: 0, mirror: false, placement, pinCount: 2 })!;
    assert.equal(aligned.matched, 2, 'both pins must coincide with the backend pins');
    assert.deepEqual(aligned.residuals, []);
    // Real pin 1 = endpoint moved 10 units (2.54 mm) inwards = x 110 -> 27.94 mm; y = 220 -> 55.88 mm.
    assert.ok(Math.abs(aligned.anchor.y - 55.88) < 0.7, 'cross axis follows the backend pin row, not the box centre');
}

// --- unit: asymmetric padding (the backend reserves a different gap on each side) ----------------------
{
    // U601-like: left gap 140 units, right gap 10, pins +-35 units from the EDA origin.
    const eda = parseEdaSymbolPins([
        '["PIN","a",0,0,-35,5]', '["PIN","b",0,0,-35,-5]', '["PIN","c",0,0,35,5]', '["PIN","d",0,0,35,-5]',
        '["ATTR","x","a","NUMBER","1"]', '["ATTR","y","b","NUMBER","2"]', '["ATTR","z","c","NUMBER","3"]', '["ATTR","w","d","NUMBER","4"]',
    ].join(String.fromCharCode(10)));
    assert.equal(eda.size, 4);
    const pins = ['1', '2', '3', '4'].map((number) => {
        const pin = eda.get(number)!;
        return { number, name: number, x: pin.x * 0.254 + 1.27, y: pin.y * 0.254, angle: pin.x < 0 ? 0 : 180 };
    });
    const shift = symbolOriginShift(pins, eda)!;
    assert.deepEqual(shift, { x: 1.27, y: 0 }, 'a constant origin shift is read from the pin numbers');
    const component = {
        designator: 'U1', value: 'x', pins: [], block_name: 'b',
        pos: { designator: 'U1', x: 100, y: 200, rotate: 0, width: 220, height: 30, center: { x: 175, y: 15 } },
    } as unknown as Component;
    const placement = { offset: { x: 0, y: 0 } };
    const anchor = originAnchor({ component, shift, rotation: 0, mirror: false, placement });
    const endpoints = new Map([['1', { x: 100, y: 210 }], ['2', { x: 100, y: 220 }], ['3', { x: 320, y: 210 }], ['4', { x: 320, y: 220 }]]);
    const check = checkLeads({ component, pins, anchor, rotation: 0, mirror: false, endpoints, placement });
    assert.deepEqual(check.residuals, [], 'every pin lies on the line from its backend endpoint along the pin axis');
    assert.ok(Math.abs((check.insets.left ?? 0) - 35.56) < 0.7 && Math.abs((check.insets.right ?? 0) - 2.54) < 0.7, 'different gaps per side');
    // The lead: real pin, then the virtual endpoint on the same axis, then the backend route.
    const section = { id: 's', startPoint: { x: 100, y: 210 }, endPoint: { x: 320, y: 210 }, bendPoints: [{ x: 90, y: 210 }, { x: 90, y: 150 }, { x: 330, y: 150 }, { x: 330, y: 210 }] };
    const round4 = (value: number) => Number(value.toFixed(4));
    const realLeft = { x: round4(anchor.x + 1.27 - 35 * 0.254), y: round4(anchor.y - 5 * 0.254) }, realRight = { x: round4(anchor.x + 1.27 + 35 * 0.254), y: round4(anchor.y - 5 * 0.254) };
    const route = leadedSectionPoints(section as never, realLeft, realRight, placement);
    assert.ok(Math.abs(route[0].y - route[1].y) < 1e-6 && Math.abs(route[0].x - realLeft.x) < 1e-6, 'first leg runs along the pin axis from the real pin');
    assert.ok(route[1].x < route[0].x, 'the lead reaches out to the backend endpoint');
    assert.ok(Math.abs(route[route.length - 1].x - realRight.x) < 1e-6, 'and ends on the real pin of the far side');
}

// --- unit: grid hooks --------------------------------------------------------------------------
{
    const hooked = withoutGridHooks([
        { x: 344.17, y: 196.85 }, { x: 344.17, y: 193.04 }, { x: 342.9, y: 193.04 },
        { x: 342.9, y: 194.31 }, { x: 341.63, y: 194.31 },
    ]);
    assert.deepEqual(hooked, [{ x: 344.17, y: 196.85 }, { x: 344.17, y: 194.31 }, { x: 341.63, y: 194.31 }]);
    const straight = [{ x: 0, y: 0 }, { x: 0, y: 10 }, { x: 5, y: 10 }, { x: 5, y: 0 }, { x: 10, y: 0 }];
    assert.deepEqual(withoutGridHooks(straight), straight, 'real detours are kept');
}

// --- unit: server coordinate clusters --------------------------------------------------------------
{
    const clusters = serverCoordinateClusters({
        components: [], blocks: [], edges: [{
            id: 'e', sources: [], targets: [], sections: [{
                id: 's', startPoint: { x: 817.1875, y: 140 }, endPoint: { x: 817.6875, y: 150 },
            }],
        }],
    } as unknown as CircuitAssembly);
    assert.equal(clusters.x.get(817.1875), clusters.x.get(817.6875), 'values within 1 unit are one line');
}

// --- unit: pin names -----------------------------------------------------------------------------
{
    const symbol = (names: string[]) => parseSExpression(`(symbol "C" (property "Reference" "C" (at 0 0 0))
        (symbol "C_1_1" ${names.map((name, index) =>
        `(pin passive line (at ${index * 2.54} 0 0) (length 2.54) (name "${name}") (number "${index + 1}"))`).join(' ')}))`);
    const capacitor = symbol(['1', '2']);
    hideRedundantPinNames(capacitor);
    assert.ok(JSON.stringify(capacitor).includes('pin_names'), 'capacitor pin names must be hidden');
    const named = symbol(['VIN', 'GND']);
    hideRedundantPinNames(named);
    assert.ok(!JSON.stringify(named).includes('pin_names'), 'real pin names stay');
    const normalized = normalizedComponentSymbol(symbol(['~', '']), 'C1');
    assert.ok(JSON.stringify(normalized).includes('pin_names'));
    void token;
}

// --- integration ---------------------------------------------------------------------------------
const CAPACITOR = '22864cc2c10349feaaf1b6d9588b40b2';
const RESISTOR = 'fa459f1466df4014badd43e0b80fd058';
const output = resolve('.test-output/symbol-alignment');
await mkdir(output, { recursive: true });
const directory = await mkdtemp(join(output, 'run-'));
const main = join(directory, 'main.kicad_sch');
await writeFile(join(directory, 'main.kicad_pro'), '{}');
await writeFile(main, schematicTemplate({ uuid: randomUUID(), major: 9 }));
await getProjectInfo(join(directory, 'main.kicad_pro'));

const part = (designator: string, partUuid: string, value: string, nets: [string, string], block = 'Power') => ({
    designator, part_uuid: partUuid, value, block_name: block, search_query: value,
    pins: [{ pin_number: '1', name: '1', signal_name: nets[0] }, { pin_number: '2', name: '2', signal_name: nets[1] }],
});
const mod: CircuitMod = {
    add_components: [
        part('C1', CAPACITOR, '22uF', ['+3V3', 'GND']),
        part('C2', CAPACITOR, '22uF', ['+3V3', 'GND']),
        part('R1', RESISTOR, '10k', ['+3V3', 'local:ROOT:SENSE']),
        part('R2', RESISTOR, '10k', ['local:ROOT:SENSE', 'GND']),
        part('R3', RESISTOR, '1k', ['local:ROOT:LONELY_NET', 'GND']),
        part('R4', RESISTOR, '2k', ['local:ROOT:SPLIT', 'GND'], 'Left'),
        part('R5', RESISTOR, '3k', ['local:ROOT:SPLIT', 'GND'], 'Right'),
    ],
    rm_components: null, add_reused_blocks: [], external_connect: null, external_rm_connect: null,
};
// The backend's port of a local net only gives the PLACE: our short stub attaches near it, the wire is
// not stretched out to the port. The assembly reports each port it saw.
const portLines: string[] = [];
const realError = console.error;
process.env.KICAD_COPILOT_PORT_DEBUG = '1';
console.error = (...args: unknown[]) => { const line = args.map(String).join(' '); if (line.startsWith('[port]')) portLines.push(line); else realError(...args); };
try { await extractCircuit(main, mod); } finally { console.error = realError; delete process.env.KICAD_COPILOT_PORT_DEBUG; }
const source = await readFile(main, 'utf8');
const root = parseSExpression(source);

type Node = SExpression[];
const lists = (node: Node, head: string) => children(node, head);
const number = (value: SExpression | undefined) => Number(atom(value));
const text = (value: SExpression | undefined) => String(atom(value));
const libraries = new Map(lists(lists(root, 'lib_symbols')[0], 'symbol').map(item => [text(item[1]), item] as const));
type Pt = { x: number; y: number };
const wires = lists(root, 'wire').map(wire => lists(lists(wire, 'pts')[0], 'xy').map((xy): Pt => ({ x: number(xy[1]), y: number(xy[2]) })));
const same = (a: Pt, b: Pt) => Math.abs(a.x - b.x) < 0.01 && Math.abs(a.y - b.y) < 0.01;

let checkedPins = 0;
for (const symbol of lists(root, 'symbol')) {
    const library = libraries.get(text(lists(symbol, 'lib_id')[0][1]));
    if (!library) continue;
    const at = lists(symbol, 'at')[0].slice(1).map(number);
    const reference = text(lists(symbol, 'property').find(item => text(item[1]) === 'Reference')![2]);
    if (reference.startsWith('#')) continue;
    for (const unit of lists(library, 'symbol')) for (const pin of lists(unit, 'pin')) {
        const [px, py, pangle] = lists(pin, 'at')[0].slice(1).map(number);
        const radians = at[2] * Math.PI / 180;
        const point = { x: at[0] + px * Math.cos(radians) - py * Math.sin(radians), y: at[1] - px * Math.sin(radians) - py * Math.cos(radians) };
        const theta = (pangle + at[2]) * Math.PI / 180;
        const axis = { x: Math.cos(theta), y: -Math.sin(theta) };
        for (const wire of wires.filter(w => same(w[0], point) || same(w[w.length - 1], point))) {
            const other = same(wire[0], point) ? wire[wire.length - 1] : wire[0];
            const cross = Math.abs((other.x - point.x) * axis.y - (other.y - point.y) * axis.x);
            assert.ok(cross < 0.05, `${reference} pin wire leaves the pin sideways (cross-axis ${cross.toFixed(2)} mm)`);
            checkedPins++;
        }
    }
}
assert.ok(checkedPins >= 6, `pins with wires checked: ${checkedPins}`);

// No parallel duplicate wires one cell apart that overlap.
for (let i = 0; i < wires.length; i++) for (let j = i + 1; j < wires.length; j++) {
    const [a, b] = [wires[i], wires[j]];
    const horizontal = (w: Pt[]) => Math.abs(w[0].y - w[w.length - 1].y) < 0.01;
    if (horizontal(a) !== horizontal(b)) continue;
    const [key, along] = horizontal(a) ? (['y', 'x'] as const) : (['x', 'y'] as const);
    const distance = Math.abs(a[0][key] - b[0][key]);
    const overlap = Math.min(Math.max(a[0][along], a[a.length - 1][along]), Math.max(b[0][along], b[b.length - 1][along]))
        - Math.max(Math.min(a[0][along], a[a.length - 1][along]), Math.min(b[0][along], b[b.length - 1][along]));
    assert.ok(!(distance > 0.01 && distance < 1.3 && overlap > 0.5), `parallel duplicate wires ${JSON.stringify(a)} ${JSON.stringify(b)}`);
}

// A label at a straight wire end is parallel to that wire: no perpendicular tick, no vertical text on a horizontal wire.
let checkedLabels = 0;
for (const kind of ['label', 'global_label']) for (const label of lists(root, kind)) {
    const at = lists(label, 'at')[0].slice(1).map(number);
    const point = { x: at[0], y: at[1] };
    const touching = wires.filter(w => same(w[0], point) || same(w[w.length - 1], point));
    const through = wires.filter(w => !touching.includes(w) && Math.min(w[0].x, w[1].x) - 0.01 <= point.x && point.x <= Math.max(w[0].x, w[1].x) + 0.01
        && Math.min(w[0].y, w[1].y) - 0.01 <= point.y && point.y <= Math.max(w[0].y, w[1].y) + 0.01);
    if (touching.length !== 1 || through.length) continue; // junctions and corners are not wire ends
    const wire = touching[0];
    const horizontal = Math.abs(wire[0].y - wire[wire.length - 1].y) < 0.01;
    assert.equal(at[2] % 180 === 0, horizontal, `${text(label[1])}: label at a ${horizontal ? 'horizontal' : 'vertical'} wire end must be parallel to the wire`);
    checkedLabels++;
}
assert.ok(checkedLabels >= 1, 'at least one label sits on a wire end');

// A local label never lies over a wire: it is anchored at the free end of its own stub (a net named
// elsewhere branches off the main wire with a junction), and its text overlaps no foreign wire.
const onWire = (wire: Pt[], point: Pt) => {
    const [a, b] = [wire[0], wire[wire.length - 1]];
    return point.x >= Math.min(a.x, b.x) - 0.01 && point.x <= Math.max(a.x, b.x) + 0.01
        && point.y >= Math.min(a.y, b.y) - 0.01 && point.y <= Math.max(a.y, b.y) + 0.01
        && (Math.abs(a.x - b.x) < 0.01 || Math.abs(a.y - b.y) < 0.01);
};
const junctions = lists(root, 'junction').map(item => ({ x: number(lists(item, 'at')[0][1]), y: number(lists(item, 'at')[0][2]) }));
const occurrences = (name: string) => ['label', 'global_label', 'hierarchical_label'].flatMap(kind => lists(root, kind)).filter(item => text(item[1]) === name).length;
let wiredLocal = 0, branched = 0;
for (const label of lists(root, 'label')) {
    const at = lists(label, 'at')[0].slice(1).map(number);
    const point = { x: at[0], y: at[1] };
    const own = wires.filter(w => onWire(w, point));
    assert.ok(own.length, `${text(label[1])}: label anchor must be on a wire`);
    const atEnd = own.every(w => same(w[0], point) || same(w[w.length - 1], point));
    const name = text(label[1]);
    if (name === 'SENSE') {
        // Wired point to point and named once: the label lies on the wire itself, with no stub or junction.
        assert.equal(occurrences(name), 1);
        assert.ok(junctions.every(j => !same(j, point)), 'SENSE: no junction at the label');
        assert.ok(!atEnd || own.length === 2, 'SENSE: label sits on the wire, not on a stub end');
        wiredLocal++;
    } else {
        // Every other name leaves the local wire (second label, port, lone pin): own stub, label at its free end.
        assert.ok(own.length === 1 && atEnd, `${name}: label must sit at the free end of its own stub`);
        if (name === 'SPLIT') branched++;
    }
    const length = Array.from(text(label[1])).length * 1.2, vector = { x: Math.cos(at[2] * Math.PI / 180), y: -Math.sin(at[2] * Math.PI / 180) };
    const rect = { left: Math.min(point.x, point.x + vector.x * length) - 1.6 * Math.abs(vector.y), right: Math.max(point.x, point.x + vector.x * length) + 0.15,
        top: Math.min(point.y, point.y + vector.y * length) - 1.6 * Math.abs(vector.x), bottom: Math.max(point.y, point.y + vector.y * length) + 0.15 };
    const sameLine = (a: Pt[], b: Pt[]) => (Math.abs(a[0].y - a[a.length - 1].y) < 0.01 && Math.abs(b[0].y - b[b.length - 1].y) < 0.01 && Math.abs(a[0].y - b[0].y) < 0.01)
        || (Math.abs(a[0].x - a[a.length - 1].x) < 0.01 && Math.abs(b[0].x - b[b.length - 1].x) < 0.01 && Math.abs(a[0].x - b[0].x) < 0.01);
    for (const wire of wires.filter(w => !own.includes(w) && !own.some(o => sameLine(o, w)))) {
        const [a, b] = [wire[0], wire[wire.length - 1]];
        const hit = Math.max(a.x, b.x) > rect.left + 0.1 && Math.min(a.x, b.x) < rect.right - 0.1 && Math.max(a.y, b.y) > rect.top + 0.1 && Math.min(a.y, b.y) < rect.bottom - 0.1;
        assert.ok(!hit, `${text(label[1])}: label text overlaps a foreign wire ${JSON.stringify(wire)}`);
    }
}

assert.ok(portLines.length >= 2, 'the split net must come back from the backend as ports');
for (const line of portLines) {
    const [, signal, x, y] = line.split(' ');
    const name = signal.replace(/^local:\w+:/, '');
    // Each occurrence has a short stub (own wire, label at its free end) whose junction lies near the port.
    const stubs = lists(root, 'label').filter(label => text(label[1]) === name).map(label => {
        const point = { x: number(lists(label, 'at')[0][1]), y: number(lists(label, 'at')[0][2]) };
        const own = wires.filter(w => same(w[0], point) || same(w[w.length - 1], point));
        const wire = own.length === 1 ? own[0] : undefined;
        const join = wire && (same(wire[0], point) ? wire[wire.length - 1] : wire[0]);
        return wire && join ? { length: Math.hypot(join.x - point.x, join.y - point.y), distance: Math.hypot(join.x - Number(x), join.y - Number(y)) } : undefined;
    }).filter(Boolean) as { length: number; distance: number }[];
    assert.ok(stubs.length, `${name}: label must sit on its own stub`);
    assert.ok(stubs.every(stub => stub.length <= 20.33), `${name}: the stub must stay short, not stretch out to the port`);
    assert.ok(stubs.some(stub => stub.distance < 60), `${name}: a stub must attach near the backend port ${x},${y}`);
}
assert.equal(wiredLocal, 1, 'the locally wired net has exactly one label');
assert.ok(branched >= 2, 'a net split over blocks labels each place on its own stub');

// Capacitor and resistor pin names only repeat the numbers: they are hidden.
for (const [id, library] of libraries) {
    if (!/C503482|CC0603|RMC|0805X226M/.test(id)) continue;
    assert.ok(JSON.stringify(library).includes('pin_names'), `${id}: redundant pin names must be hidden`);
}
console.log(`Symbol alignment regression passed: ${directory}`);
