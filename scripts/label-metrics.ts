// Net-label layout metrics for a KiCad schematic page (symbols with at least 8 pins).
// Measures what a reviewer sees: stub lengths per symbol side, L/Z stubs, wires crossing
// without a junction, labels sitting on pins, and label rotation versus its stub.

/* eslint-disable @typescript-eslint/no-explicit-any */
type Node = any;
type Pt = [number, number];

export interface SideMetrics {
    pins: number;
    stubLengths: number[];
    bentStubs: number;
    labelsOnPins: number;
    crossings: number;
    wireOverOtherLabel: number;
    withoutLabel: number;
    rotationMismatch: number;
}
export interface PageMetrics {
    wires: number;
    labels: number;
    junctions: number;
    totalCrossings: number;
    symbols: Record<string, { pins: number; sides: Record<string, SideMetrics> }>;
}

function parse(source: string): Node {
    let i = 0;
    const skip = () => { while (/\s/.test(source[i] ?? '')) i++; };
    const read = (): Node => {
        skip();
        if (source[i] === '(') {
            i++;
            const list: Node[] = [];
            for (;;) {
                skip();
                if (source[i] === ')') { i++; return list; }
                list.push(read());
            }
        }
        if (source[i] === '"') {
            let text = '';
            i++;
            while (source[i] !== '"') { if (source[i] === '\\') i++; text += source[i++]; }
            i++;
            return { s: text };
        }
        const start = i;
        while (!/[\s()]/.test(source[i] ?? ' ')) i++;
        return source.slice(start, i);
    };
    return read();
}

const round = (value: number) => Math.round(value * 1000) / 1000;
const str = (node: Node) => (node && node.s !== undefined ? node.s : node);
const all = (node: Node[], head: string) => node.filter((x) => Array.isArray(x) && x[0] === head);
const first = (node: Node[], head: string) => all(node, head)[0];
const same = (a: Pt, b: Pt) => Math.abs(a[0] - b[0]) < 0.01 && Math.abs(a[1] - b[1]) < 0.01;

function textBox(label: { name: string; x: number; y: number; ang: number }) {
    const width = label.name.length + 0.5, height = 1.27;
    const angle = ((label.ang % 360) + 360) % 360;
    if (angle === 0) return [label.x, label.y - height / 2, label.x + width, label.y + height / 2];
    if (angle === 180) return [label.x - width, label.y - height / 2, label.x, label.y + height / 2];
    if (angle === 90) return [label.x - height / 2, label.y - width, label.x + height / 2, label.y];
    return [label.x - height / 2, label.y, label.x + height / 2, label.y + width];
}

function hitsBox(a: Pt, b: Pt, box: number[]) {
    const e = 0.05;
    return Math.max(a[0], b[0]) > box[0] + e && Math.min(a[0], b[0]) < box[2] - e
        && Math.max(a[1], b[1]) > box[1] + e && Math.min(a[1], b[1]) < box[3] - e;
}

function crossing(a: Pt[], b: Pt[]): Pt | undefined {
    const aHorizontal = Math.abs(a[0][1] - a[1][1]) < 0.01, bHorizontal = Math.abs(b[0][1] - b[1][1]) < 0.01;
    if (aHorizontal === bHorizontal) return undefined;
    const h = aHorizontal ? a : b, v = aHorizontal ? b : a;
    const x = v[0][0], y = h[0][1], e = 0.01;
    return x > Math.min(h[0][0], h[1][0]) + e && x < Math.max(h[0][0], h[1][0]) - e
        && y > Math.min(v[0][1], v[1][1]) + e && y < Math.max(v[0][1], v[1][1]) - e ? [x, y] : undefined;
}

export function measureLabelLayout(source: string, minimumPins = 8): PageMetrics {
    const root = parse(source);
    const libs: Record<string, Node> = {};
    for (const symbol of all(first(root, 'lib_symbols') ?? [], 'symbol')) libs[str(symbol[1])] = symbol;
    const wires: Pt[][] = all(root, 'wire').map((w) => all(first(w, 'pts'), 'xy').map((q: Node): Pt => [round(+q[1]), round(+q[2])]));
    const junctions: Pt[] = all(root, 'junction').map((j) => { const at = first(j, 'at'); return [round(+at[1]), round(+at[2])] as Pt; });
    const labels: { kind: string; name: string; x: number; y: number; ang: number }[] = [];
    for (const kind of ['label', 'global_label', 'hierarchical_label']) {
        for (const label of all(root, kind)) {
            const at = first(label, 'at').slice(1).map(Number);
            labels.push({ kind, name: str(label[1]), x: round(at[0]), y: round(at[1]), ang: at[2] });
        }
    }
    const crossings: { i: number; j: number }[] = [];
    for (let i = 0; i < wires.length; i++) {
        for (let j = i + 1; j < wires.length; j++) {
            if (wires[i].length < 2 || wires[j].length < 2) continue;
            const point = crossing(wires[i], wires[j]);
            if (point && !junctions.some((q) => same(q, point))) crossings.push({ i, j });
        }
    }
    const symbols: PageMetrics['symbols'] = {};
    for (const symbol of all(root, 'symbol')) {
        const ref = str(all(symbol, 'property').find((p) => str(p[1]) === 'Reference')?.[2]);
        if (!ref || ref.startsWith('#')) continue;
        const lib = libs[str(first(symbol, 'lib_id')[1])];
        if (!lib) continue;
        const unit = +(first(symbol, 'unit') ?? [0, 1])[1];
        const [sx, sy, rot] = first(symbol, 'at').slice(1).map(Number);
        const mirror = first(symbol, 'mirror')?.[1] ?? null;
        const pins: { x: number; y: number; ang: number }[] = [];
        const unitPins = new Set<string>();
        for (const sub of all(lib, 'symbol')) {
            const match = /_(\d+)_(\d+)$/.exec(str(sub[1]));
            const subUnit = match ? +match[1] : 0;
            for (const pin of all(sub, 'pin')) {
                unitPins.add(str(first(pin, 'number')[1]));
                if (subUnit !== 0 && subUnit !== unit) continue;
                const at = first(pin, 'at').slice(1).map(Number);
                pins.push({ x: at[0], y: at[1], ang: at[2] });
            }
        }
        if (unitPins.size < minimumPins && pins.length < minimumPins) continue;
        const turns = (((rot % 360) + 360) % 360) / 90;
        const rotate = (x: number, y: number): Pt => {
            let X = x, Y = y;
            for (let k = 0; k < turns; k++) [X, Y] = [-Y, X];
            if (mirror === 'x') Y = -Y;
            if (mirror === 'y') X = -X;
            return [X, Y];
        };
        const record = symbols[ref] = symbols[ref] ?? { pins: unitPins.size, sides: {} };
        for (const pin of pins) {
            const [px, py] = rotate(pin.x, pin.y);
            const end: Pt = [round(sx + px), round(sy - py)];
            const [ox, oy] = rotate(Math.round(Math.cos(pin.ang * Math.PI / 180)), Math.round(Math.sin(pin.ang * Math.PI / 180)));
            const out: Pt = [-ox, oy];
            const side = out[0] < 0 ? 'L' : out[0] > 0 ? 'R' : out[1] < 0 ? 'T' : 'B';
            const used = new Set<number>(), path: Pt[] = [end], frontier: Pt[] = [end];
            let length = 0;
            while (frontier.length) {
                const point = frontier.pop()!;
                wires.forEach((wire, index) => {
                    if (used.has(index)) return;
                    const other = same(wire[0], point) ? wire[1] : same(wire[1], point) ? wire[0] : undefined;
                    if (!other) return;
                    used.add(index);
                    length += Math.hypot(other[0] - point[0], other[1] - point[1]);
                    frontier.push(other);
                    path.push(other);
                });
            }
            let label: (typeof labels)[number] | undefined;
            for (const point of [...path].reverse()) {
                label = labels.find((l) => same([l.x, l.y], point));
                if (label) break;
            }
            const data = (record.sides[side] = record.sides[side] ?? {
                pins: 0, stubLengths: [], bentStubs: 0, labelsOnPins: 0, crossings: 0,
                wireOverOtherLabel: 0, withoutLabel: 0, rotationMismatch: 0, textOffWire: 0, wires: new Set<number>(),
            } as SideMetrics & { wires: Set<number> }) as SideMetrics & { wires: Set<number> };
            data.pins++;
            used.forEach((index) => data.wires.add(index));
            if (!label) { data.withoutLabel++; continue; }
            const dx = label.x - end[0], dy = label.y - end[1];
            if (Math.hypot(dx, dy) < 0.01 && used.size === 0) data.labelsOnPins++;
            const stubLength = length;
            if (Math.abs(dx * out[1]) + Math.abs(dy * out[0]) > 0.01) data.bentStubs++;
            else if (used.size) {
                // Global/hierarchical flags run away from the pin (KiCad: 0 right, 90 up, 180 left, 270 down).
                // A local label is anchored at the stub's free end with its text lying on the wire, back to
                // the pin; only a stub too short for the text flips it outwards.
                const expected = out[0] > 0 ? 0 : out[0] < 0 ? 180 : out[1] < 0 ? 90 : 270;
                const angle = ((label.ang % 360) + 360) % 360;
                if (label.kind === 'label') {
                    const fits = length >= label.name.length * 1.2 + 1.27 - 1e-6;
                    if (angle !== (fits ? (expected + 180) % 360 : expected)) data.rotationMismatch++;
                    if (angle === (expected + 180) % 360 && length < label.name.length * 1.2) data.textOffWire++;
                } else if (angle !== expected) data.rotationMismatch++;
            }
            if (!data.stubLengths.includes(round(stubLength))) data.stubLengths.push(round(stubLength));
            const box = textBox(label);
            const over = wires.some((wire, index) => !used.has(index)
                && wire.slice(1).some((point, k) => hitsBox(wire[k], point, box)));
            if (over) data.wireOverOtherLabel++;
        }
    }
    for (const record of Object.values(symbols)) {
        for (const data of Object.values(record.sides) as (SideMetrics & { wires: Set<number> })[]) {
            data.crossings = crossings.filter((c) => data.wires.has(c.i) || data.wires.has(c.j)).length;
            data.stubLengths.sort((a, b) => a - b);
            delete (data as Partial<typeof data>).wires;
        }
    }
    return { wires: wires.length, labels: labels.length, junctions: junctions.length, totalCrossings: crossings.length, symbols };
}

export function formatLabelMetrics(name: string, metrics: PageMetrics) {
    const lines = [`${name}: wires ${metrics.wires}, labels ${metrics.labels}, junctions ${metrics.junctions}, unjunctioned crossings on page ${metrics.totalCrossings}`];
    for (const [ref, record] of Object.entries(metrics.symbols)) {
        lines.push(`  ${ref} (${record.pins} pins)`);
        for (const side of ['L', 'R', 'T', 'B']) {
            const data = record.sides[side];
            if (!data) continue;
            lines.push(`    ${side}: pins ${data.pins}, distinct stub lengths ${data.stubLengths.length} [${data.stubLengths.join('/')}], `
                + `L/Z ${data.bentStubs}, on-pin ${data.labelsOnPins}, crossings ${data.crossings}, `
                + `wire-over-label ${data.wireOverOtherLabel}, no-label ${data.withoutLabel}, rotation-mismatch ${data.rotationMismatch}, text-off-wire ${data.textOffWire}`);
        }
    }
    return lines.join('\n');
}

/** Local labels whose text (1.2 mm per character, running along the label angle) is not fully over wire. */
export function measureLocalLabelText(source: string) {
    const root = parse(source);
    const wires: Pt[][] = all(root, 'wire').map((w) => all(first(w, 'pts'), 'xy').map((q: Node): Pt => [round(+q[1]), round(+q[2])]));
    const offWire: string[] = [];
    let total = 0;
    for (const label of all(root, 'label')) {
        total++;
        const at = first(label, 'at').slice(1).map(Number);
        const angle = ((at[2] % 360) + 360) % 360;
        const direction: Pt = angle === 0 ? [1, 0] : angle === 90 ? [0, -1] : angle === 180 ? [-1, 0] : [0, 1];
        const width = Array.from(String(str(label[1]))).length * 1.2;
        let point: Pt = [round(at[0]), round(at[1])];
        let covered = 0;
        for (let guard = 0; guard < 50 && covered < width - 0.5; guard++) {
            // The wire that runs from the current point onwards in the text direction.
            let best = 0;
            for (const wire of wires) {
                const [a, b] = wire;
                const along = (p: Pt) => (p[0] - point[0]) * direction[0] + (p[1] - point[1]) * direction[1];
                const across = (p: Pt) => Math.abs((p[0] - point[0]) * direction[1] - (p[1] - point[1]) * direction[0]);
                if (across(a) > 0.02 || across(b) > 0.02) continue;
                const [low, high] = [Math.min(along(a), along(b)), Math.max(along(a), along(b))];
                if (low <= 0.02 && high > best) best = high;
            }
            if (best <= 0.02) break;
            covered += best;
            point = [round(point[0] + direction[0] * best), round(point[1] + direction[1] * best)];
        }
        if (covered < width - 0.5) offWire.push(`${str(label[1])}@${at[0]},${at[1]}/${at[2]}`);
    }
    return { total, offWire };
}
