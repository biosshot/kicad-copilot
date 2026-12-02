import type { PcbSchematicGroups } from 'eda-copilot-backend/pcb';

type CircuitLike = {
    components: ReadonlyArray<{
        designator: string;
        pins: ReadonlyArray<{ pin_number: string | number; signal_name: string }>;
    }>;
};

// Rails connect everything, so they carry no grouping information.
const RAIL = /^(?:[A-Z]?GND[A-Z0-9_]*|VSS[A-Z0-9_]*|VEE|VCC[A-Z0-9_]*|VDD[A-Z0-9_]*|VBUS|VBAT|VIN|VOUT|[+-]\d+(?:V\d*|\.\d+V?|V)[A-Z0-9_]*)$/i;
/** Nets touching more pins than this behave like buses or rails and do not join groups. */
const MAX_GROUP_NET_PINS = 6;

const physical = (designator: string) => designator.replace(/\.\d+$/, '');
const netName = (signal: string) => signal.replace(/^(?:global|local|hier(?:_[a-z_]+)?):(?:[^:]*:)?/i, '');

function isSignalNet(signal: string) {
    const name = netName(signal);
    return Boolean(signal && signal !== 'NC' && signal !== 'global:NC' && !RAIL.test(name));
}

export function schematicGroups(circuit: CircuitLike) {
    const islands = new Map<string, Array<{ designator: string; pin_number: string | number }>>();
    for (const component of circuit.components) for (const pin of component.pins) {
        if (!isSignalNet(pin.signal_name)) continue;
        const pins = islands.get(pin.signal_name) ?? [];
        pins.push({ designator: physical(component.designator), pin_number: pin.pin_number });
        islands.set(pin.signal_name, pins);
    }

    const parent = new Map<string, string>();
    const find = (value: string): string => {
        const next = parent.get(value) ?? value;
        if (next === value) return value;
        const root = find(next);
        parent.set(value, root);
        return root;
    };
    for (const pins of islands.values()) {
        const members = [...new Set(pins.map(pin => pin.designator))];
        if (members.length < 2 || members.length > MAX_GROUP_NET_PINS) continue;
        for (const member of members.slice(1)) parent.set(find(member), find(members[0]));
    }

    const all = [...new Set(circuit.components.map(component => physical(component.designator)))];
    const grouped = new Map<string, string[]>();
    for (const designator of all) {
        const root = find(designator);
        grouped.set(root, [...(grouped.get(root) ?? []), designator]);
    }
    const groups = [...grouped.values()].filter(members => members.length > 1);
    const inGroup = new Set(groups.flat());
    return {
        groups: groups.map(components => ({ components })),
        wire_islands: [...islands].map(([net, pins]) => ({ net, pins })),
        ungrouped: all.filter(designator => !inGroup.has(designator)),
    } satisfies {
        groups: Array<{ components: string[] }>;
        wire_islands: Array<{ net: string; pins: Array<{ designator: string; pin_number: string | number }> }>;
        ungrouped: string[];
    };
}

/** Shape expected by the PCB layout validator. */
export function pcbSchematicGroups(circuit: CircuitLike): PcbSchematicGroups {
    const result = schematicGroups(circuit);
    return {
        groups: result.groups,
        wireIslands: result.wire_islands.map(island => ({ net: island.net, pins: island.pins })),
    };
}

/** Compact, token-friendly form: references and pins are space-separated strings. */
export function compactSchematicGroups(circuit: CircuitLike) {
    const result = schematicGroups(circuit);
    return {
        maybe_blocks: result.groups.map(group => group.components.join(' ')),
        wires: result.wire_islands.map(island => ({
            net: island.net,
            pins: island.pins.map(pin => `${pin.designator}.${pin.pin_number}`).join(' '),
        })),
        ungrouped: result.ungrouped.join(' '),
        notes: [
            'Groups are heuristic: components joined by non-rail nets touching at most 6 components. GND and power rails never join groups.',
            'Use get_schematic for values, pin names and the electrical netlist.',
        ],
    };
}
