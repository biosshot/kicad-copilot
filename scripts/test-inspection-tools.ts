#!/usr/bin/env node

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { schematicGroups, compactSchematicGroups } from '../src/circuit/groups';
import { groupDrcEntries } from '../src/pcb/drc';
import { getPcbStackLayers, inspectComponent, inspectNet } from '../src/pcb/inspect';
import { MAX_INLINE_RESPONSE_BYTES, runTool } from '../src/utils/tool-result';

const pcb = join(process.cwd(), 'tests', 'fixtures', 'cap-chain.kicad_pcb');

async function testSpill() {
    const small = await runTool(async () => ({ ok: true }));
    assert.match(small.content[0].text, /"ok": true/);

    const large = await runTool(async () => ({ operation_id: 'pcb-dsl:deadbeef', rows: 'x'.repeat(MAX_INLINE_RESPONSE_BYTES * 2) }));
    const reference = JSON.parse(large.content[0].text) as { path: string; operation_id: string; bytes: number };
    assert.equal(reference.operation_id, 'pcb-dsl:deadbeef');
    assert.ok(Buffer.byteLength(large.content[0].text) < MAX_INLINE_RESPONSE_BYTES);
    const saved = JSON.parse(await readFile(reference.path, 'utf8')) as { rows: string };
    assert.equal(saved.rows.length, MAX_INLINE_RESPONSE_BYTES * 2);
    assert.equal(reference.bytes, Buffer.byteLength(await readFile(reference.path, 'utf8')));

    const failing = await runTool(async () => { throw new Error('boom'); });
    assert.equal((failing as { isError?: boolean }).isError, true);
    assert.equal(failing.content[0].text, 'boom');
}

function testGroups() {
    const pin = (pin_number: string, signal_name: string) => ({ pin_number, signal_name });
    const circuit = {
        components: [
            { designator: 'U1', pins: [pin('1', 'VIN'), pin('2', 'GND'), pin('3', 'SW')] },
            { designator: 'L1', pins: [pin('1', 'SW'), pin('2', 'global:+3V3')] },
            { designator: 'C1', pins: [pin('1', 'global:+3V3'), pin('2', 'GND')] },
            { designator: 'R1', pins: [pin('1', 'FB'), pin('2', 'NC')] },
            { designator: 'R2', pins: [pin('1', 'FB'), pin('2', 'GND')] },
            { designator: 'U2.1', pins: [pin('1', 'ISOLATED')] },
            { designator: 'U2.2', pins: [pin('2', 'ISOLATED')] },
            { designator: 'J1', pins: [pin('1', 'GND')] },
        ],
    };
    const result = schematicGroups(circuit);
    // Rails (VIN, GND, +3V3) never join groups; SW joins U1 and L1, FB joins R1 and R2.
    const groups = result.groups.map(group => [...group.components].sort().join(' ')).sort();
    assert.deepEqual(groups, ['L1 U1', 'R1 R2']);
    assert.deepEqual(result.ungrouped.sort(), ['C1', 'J1', 'U2']);
    assert.ok(!result.wire_islands.some(island => island.net === 'GND' || island.net === 'global:+3V3'));
    const compact = compactSchematicGroups(circuit);
    assert.ok(compact.wires.some(wire => wire.net === 'SW' && wire.pins === 'U1.3 L1.1'));
}

function testDrcGrouping() {
    const entry = (type: string, severity: string, index: number) => ({
        type, severity, description: `${type} ${index}`, items: [{ description: 'Track', pos: { x: index, y: 1 }, uuid: `u${index}` }],
    });
    const entries = [
        ...Array.from({ length: 10 }, (_, index) => entry('clearance', 'error', index)),
        ...Array.from({ length: 3 }, (_, index) => entry('silk_overlap', 'warning', index)),
        entry('track_dangling', 'warning', 0),
    ];
    const groups = groupDrcEntries(entries, 6);
    assert.equal(groups.length, 3);
    const shown = groups.reduce((sum, group) => sum + group.violations.length, 0);
    assert.equal(shown, 6);
    assert.ok(groups.every(group => group.violations.length >= 1));
    assert.equal(groups.find(group => group.type === 'clearance')!.count, 10);
    assert.equal(groups.find(group => group.type === 'clearance')!.truncated, true);
    assert.equal(groups.find(group => group.type === 'track_dangling')!.truncated, undefined);
}

async function testInspection() {
    const layers = await getPcbStackLayers(pcb);
    assert.ok(layers.copper_layer_count >= 2);
    assert.ok(layers.signal_routing_layers.length >= 1);

    const board = JSON.parse(JSON.stringify(await inspectComponent(pcb, 'C1', 1000))) as {
        component: { designator: string; pads: Array<{ net: string | null }> }; neighbors: unknown[];
    };
    assert.equal(board.component.designator.toUpperCase(), 'C1');
    assert.ok(board.component.pads.length >= 1);
    await assert.rejects(() => inspectComponent(pcb, 'NOPE99'), /component not found/);

    const net = board.component.pads.find(pad => pad.net)?.net;
    if (net) {
        const inspected = await inspectNet(pcb, net);
        assert.equal(inspected.found, true);
        assert.ok(inspected.pads.length >= 1);
    }
    assert.equal((await inspectNet(pcb, 'NO_SUCH_NET')).found, false);
}

await testSpill();
testGroups();
testDrcGrouping();
await testInspection();
console.log('inspection tools ok');
