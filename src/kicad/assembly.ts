import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { getSchematicContext } from './schematic-reader';
import { children, nativeAsset, nativeProperty, position, scalar, SchematicAsset, sheetFilePath as resolveSheetFile } from './schematic-assets';
import { placeLocalSymbol } from './local-symbol-writer';
import { parseSignal } from './scoped-signals';

// Canonical net identity: `+3V3` and `global:+3V3` are one net. Empty/NC signals have no net.
function netKey(signal: string | undefined): string | undefined {
    if (!signal) return undefined;
    try {
        const ref = parseSignal(signal);
        if (ref.kind === 'empty' || ref.kind === 'nc') return undefined;
        return `${ref.kind}\u0000${ref.kind === 'global' ? '' : ref.sheet}\u0000${ref.name}`;
    } catch { return signal; }
}
function sameNet(a: string | undefined, b: string | undefined): boolean {
    const left = netKey(a);
    return left !== undefined && left === netKey(b);
}
import { readPage } from './schematic-connectivity';
import { layoutSymbolFields } from './schematic-field-layout';
import { ConvertedComponent, convertComponent } from '../components/converter';
import { getPowerSymbol } from '../components/kicad-library';
import { componentSymbol } from 'eda-copilot-backend/components';
import { projectFootprintId, writeProjectLibraries } from '../components/project-library';
import { CircuitAssembly, ExplainCircuit } from '../types/circuit';
import { DiagnosticReporter } from '../utils/diagnostics';
import {
    atom,
    findChild,
    isSExpressionList,
    listHead,
    parseSExpression,
    printSExpression,
    SExpression,
    token,
} from './sexpr/ast';
import {
    findLists,
    findQuotedProperty,
    findScalarValue,
    quoteSExpression,
    SExpressionRange,
} from './sexpr/scan';
import {
    embeddedLibrarySymbol,
    LibraryPin,
    librarySymbolUnitPinCount,
    LibraryPropertyPosition,
    normalizedComponentSymbol,
} from './symbol';
import { applySourceEdits, mutateSchematic, SourceEdit } from './schematic-writer';
import {
    planWireRemoval,
    pointTouchesWire,
    redundantJunctionRanges,
    wireDirectionsAtPoint,
} from './wire-removal';

const SERVER_UNIT_MM = 0.254;
const GRID_MM = 1.27;
// EasyEDA wire-port stub lengths (0.254 mm units), shortest readable first.
const CONNECTION_LENGTHS_MM = [
    20, 30,
    ...Array.from({ length: 39 }, (_, index) => 40 + index * 20),
    15, 10, 5,
].map((value) => Number((value * SERVER_UNIT_MM).toFixed(4)));
const GROUND_SIGNAL = /^(?:[ADP]?GND|GNDA|GNDD|GNDPWR)(?:$|_)/i;
const SUPPLY_SIGNAL = /^(?:(?:VCC|VDD|VSS|VEE|VIN|VOUT|VBAT)(?:$|[_0-9])|[+-]?\d+(?:\.\d+)?V(?:\d+)?(?:$|_))/i;
// KiCad text at 1.27 mm is about 1.27 mm per character; EasyEDA adds 2.54 mm of padding.
const LABEL_CHAR_MM = 1.27;
const LABEL_PADDING_MM = 2.54;
// Rendered KiCad text at the default size is about 1.2 mm per character; flags add the arrow and margins.
const LOCAL_TEXT_CHAR_MM = 1.2;
const FLAG_EXTRA_MM = 3.35;
const PORT_OFFSET_LENGTHS_MM = Array.from(
    { length: 80 },
    (_, index) => (index + 1) * 10 * SERVER_UNIT_MM,
);
type Point = { x: number; y: number };
// Server layout is authoritative: a sheet placement may translate it, never rotate or scale it.
type Placement = { offset: Point; warning?: string; canon?: { x: Map<number, number>; y: Map<number, number> } };
type CircuitAssemblyComponent = CircuitAssembly['components'][number];
type Rect = { left: number; top: number; right: number; bottom: number };
type RoutedSegment = { start: Point; end: Point; signal?: string };
type EmbeddedSymbol = ReturnType<typeof embeddedLibrarySymbol>;
type ExistingSymbol = {
    range: SExpressionRange;
    reference: string;
    anchor: Point;
    pins: Map<string, Point>;
    pinLabelAngles: Map<string, number>;
    service: boolean;
};
type PlacedComponent = {
    source: CircuitAssemblyComponent;
    anchor: Point;
    pins: Map<string, Point>;
    kind: 'real' | 'port' | 'gnd';
};

function rounded(value: number) {
    return Number(value.toFixed(4));
}

function snapped(value: number) {
    return rounded(Math.round(value / GRID_MM) * GRID_MM);
}

function pointKey(point: Point) {
    return `${rounded(point.x)},${rounded(point.y)}`;
}

function normalizeRotation(value = 0) {
    return ((value % 360) + 360) % 360;
}

function kicadRotation(value = 0) {
    // Server page coordinates and KiCad schematic instances use the same
    // clockwise-on-a-Y-down-page orientation.
    return normalizeRotation(value);
}

function baseDesignator(value: string) {
    return value.trim().replace(/\.\d+$/, '');
}

function targetVersion(source: string) {
    const match = source.match(/\(version\s+(\d+)\)/);
    if (!match) throw new Error('invalid KiCad schematic: version not found');
    return Number(match[1]);
}

function targetUuid(source: string) {
    const uuid = findScalarValue(source, 'uuid');
    if (!uuid) throw new Error('invalid KiCad schematic: root uuid not found');
    return uuid;
}

function atPoint(list: SExpression[] | undefined) {
    if (!list) return undefined;
    const x = Number(atom(list[1]));
    const y = Number(atom(list[2]));
    if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined;
    return { x, y };
}

function transformedLocalPoint(
    point: Pick<LibraryPin, 'x' | 'y'>,
    anchor: Point,
    rotation: number,
    mirror: boolean,
) {
    const radians = rotation * Math.PI / 180;
    const localY = mirror ? -point.y : point.y;
    return {
        x: rounded(anchor.x + point.x * Math.cos(radians) - localY * Math.sin(radians)),
        y: rounded(anchor.y - point.x * Math.sin(radians) - localY * Math.cos(radians)),
    };
}

function transformedPin(pin: LibraryPin, anchor: Point, rotation: number, mirror: boolean) {
    return transformedLocalPoint(pin, anchor, rotation, mirror);
}

function transformedPropertyPosition(
    position: LibraryPropertyPosition,
    anchor: Point,
    rotation: number,
    mirror: boolean,
) {
    return {
        ...transformedLocalPoint(position, anchor, rotation, mirror),
        angle: normalizeRotation(rotation + (mirror ? -position.angle : position.angle)),
    };
}

function transformedPinLabelAngle(pin: LibraryPin, rotation: number, mirror: boolean) {
    return normalizeRotation(rotation + 180 + (mirror ? -pin.angle : pin.angle));
}

function uniquePins(pins: LibraryPin[]) {
    const output = new Map<string, LibraryPin>();
    for (const pin of pins) if (!output.has(pin.number)) output.set(pin.number, pin);
    return output;
}

function embeddedSymbols(source: string) {
    const range = findLists(source, 'lib_symbols')[0];
    if (!range) throw new Error('invalid KiCad schematic: lib_symbols not found');
    const root = parseSExpression(range.text);
    const symbols = new Map<string, SExpression[]>();
    for (const item of root) {
        if (!isSExpressionList(item) || listHead(item) !== 'symbol') continue;
        const name = atom(item[1]);
        if (name) symbols.set(name, item);
    }
    return { range, symbols };
}

function instanceData(range: SExpressionRange, symbols: Map<string, SExpression[]>) {
    const value = parseSExpression(range.text);
    const libId = atom(findChild(value, 'lib_id')?.[1]);
    const reference = findQuotedProperty(range.text, 'Reference');
    const at = findChild(value, 'at');
    const anchor = atPoint(at);
    if (!libId || !reference || !anchor) return undefined;
    const symbol = symbols.get(libId);
    if (!symbol) return undefined;

    const rotation = normalizeRotation(Number(atom(at?.[3]) || 0));
    const native = nativeAsset(symbol, value);
    const pins = new Map<string, Point>();
    const pinLabelAngles = new Map<string, number>();
    for (const pin of uniquePins(native.pins).values()) {
        pins.set(pin.number, transformedPin(pin, anchor, rotation, false));
        pinLabelAngles.set(pin.number, transformedPinLabelAngle(pin, rotation, false));
    }
    return {
        range,
        reference: native.multiUnit ? `${baseDesignator(reference)}.${native.unit}` : baseDesignator(reference),
        anchor,
        pins,
        pinLabelAngles,
        service: reference.startsWith('#PWR') || reference.startsWith('#PORT'),
    } satisfies ExistingSymbol;
}

function existingSymbols(source: string, symbols: Map<string, SExpression[]>) {
    const nativeSymbols = findLists(source, 'symbol')
        .map((range) => instanceData(range, symbols))
        .filter((value): value is ExistingSymbol => Boolean(value));
    const sheets: ExistingSymbol[] = findLists(source, 'sheet').map(range => {
        const sheet = parseSExpression(range.text);
        const pins = children(sheet, 'pin');
        return { range, reference: nativeProperty(sheet, 'Sheetname'), anchor: position(sheet), service: false,
            pins: new Map(pins.map(p => [atom(p[1])!, position(p)])),
            pinLabelAngles: new Map(pins.map(p => [atom(p[1])!, Number(atom(findChild(p, 'at')?.[3]) ?? 0)])) };
    });
    return [...nativeSymbols, ...sheets];
}

function xyPoints(range: SExpressionRange) {
    const value = parseSExpression(range.text);
    const pts = findChild(value, 'pts');
    if (!pts) return [];
    return pts.filter((item): item is SExpression[] => isSExpressionList(item) && listHead(item) === 'xy')
        .map(atPoint)
        .filter((point): point is Point => Boolean(point));
}

function rangeAtPoint(range: SExpressionRange) {
    const value = parseSExpression(range.text);
    return atPoint(findChild(value, 'at'));
}

function pageSize(source: string) {
    const paper = findLists(source, 'paper')[0]?.text || '';
    const name = paper.match(/\(paper\s+"([^"]+)"/)?.[1] || 'A4';
    const custom = paper.match(/\(paper\s+"User"\s+([\d.]+)\s+([\d.]+)/i);
    if (custom) return { x: Number(custom[1]), y: Number(custom[2]) };
    const sizes: Record<string, Point> = {
        A5: { x: 210, y: 148 },
        A4: { x: 297, y: 210 },
        A3: { x: 420, y: 297 },
        A2: { x: 594, y: 420 },
        A1: { x: 841, y: 594 },
        A0: { x: 1189, y: 841 },
        Letter: { x: 279.4, y: 215.9 },
        Legal: { x: 355.6, y: 215.9 },
    };
    const size = sizes[name] || sizes.A4;
    return /\bportrait\b/.test(paper) ? { x: size.y, y: size.x } : size;
}

function serviceComponent(component: CircuitAssemblyComponent) {
    return component.part_uuid === 'GND'
        || component.part_uuid === 'VCC'
        || component.value === 'unknown_shortsym'
        || component.designator.includes('|');
}

export function serverRect(assembly: CircuitAssembly) {
    const rects: Rect[] = [];
    for (const component of assembly.components) {
        const center = component.pos.center || {
            x: component.pos.width / 2,
            y: component.pos.height / 2,
        };
        if (serviceComponent(component)) {
            const x = (component.pos.x + center.x) * SERVER_UNIT_MM;
            const y = (component.pos.y + center.y) * SERVER_UNIT_MM;
            rects.push({ left: x, right: x, top: y, bottom: y });
            continue;
        }
        rects.push({
            left: component.pos.x * SERVER_UNIT_MM,
            right: (component.pos.x + component.pos.width) * SERVER_UNIT_MM,
            top: component.pos.y * SERVER_UNIT_MM,
            bottom: (component.pos.y + component.pos.height) * SERVER_UNIT_MM,
        });
    }
    for (const edge of assembly.edges) {
        for (const section of edge.sections || []) {
            for (const point of [section.startPoint, ...(section.bendPoints || []), section.endPoint]) {
                const x = point.x * SERVER_UNIT_MM;
                const y = point.y * SERVER_UNIT_MM;
                rects.push({ left: x, right: x, top: y, bottom: y });
            }
        }
    }
    for (const block of assembly.assembly_options?.draw_blocks ? assembly.blocks_rect || [] : []) {
        rects.push({
            left: block.x * SERVER_UNIT_MM,
            right: (block.x + block.width) * SERVER_UNIT_MM,
            top: block.y * SERVER_UNIT_MM,
            bottom: (block.y + block.height) * SERVER_UNIT_MM,
        });
    }
    if (!rects.length) return { left: 0, top: 0, right: 10, bottom: 10 };
    return {
        left: Math.min(...rects.map((rect) => rect.left)),
        top: Math.min(...rects.map((rect) => rect.top)),
        right: Math.max(...rects.map((rect) => rect.right)),
        bottom: Math.max(...rects.map((rect) => rect.bottom)),
    };
}

function intersects(left: Rect, right: Rect) {
    return left.left < right.right && left.right > right.left
        && left.top < right.bottom && left.bottom > right.top;
}

function translated(rect: Rect, offset: Point, padding = 0): Rect {
    return {
        left: rect.left + offset.x - padding,
        right: rect.right + offset.x + padding,
        top: rect.top + offset.y - padding,
        bottom: rect.bottom + offset.y + padding,
    };
}

function placementOffset(
    source: string,
    assembly: CircuitAssembly,
    retained: ExistingSymbol[],
    removed: ExistingSymbol[],
    centerOnPage = false,
    paper = pageSize(source),
) {
    const bounds = serverRect(assembly);
    const occupied: Rect[] = retained.map(({ anchor }) => ({
        left: anchor.x - 15,
        right: anchor.x + 15,
        top: anchor.y - 10,
        bottom: anchor.y + 10,
    }));
    for (const range of findLists(source, 'sheet')) {
        if (removed.some(item => item.range?.start === range.start)) continue;
        const value = parseSExpression(range.text);
        const at = atPoint(findChild(value, 'at'));
        const size = atPoint(findChild(value, 'size'));
        if (at && size) occupied.push({
            left: at.x,
            top: at.y,
            right: at.x + size.x,
            bottom: at.y + size.y,
        });
    }

    const target = removed.length && !centerOnPage
        ? {
            x: removed.reduce((sum, item) => sum + item.anchor.x, 0) / removed.length,
            y: removed.reduce((sum, item) => sum + item.anchor.y, 0) / removed.length,
        }
        : { x: paper.x / 2, y: paper.y / 2 };
    const step = GRID_MM;
    const maxRadius = Math.ceil(Math.max(paper.x, paper.y) / step);
    const center = {
        x: (bounds.left + bounds.right) / 2,
        y: (bounds.top + bounds.bottom) / 2,
    };
    const initial = {
        x: snapped(target.x - center.x),
        y: snapped(target.y - center.y),
    };
    let fallback = initial;
    let fallbackScore = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
    const tried = new Set<string>();
    for (let radius = 0; radius <= maxRadius; radius += 1) {
        for (let dx = -radius; dx <= radius; dx += 1) {
            for (let dy = -radius; dy <= radius; dy += 1) {
                if (radius && Math.abs(dx) !== radius && Math.abs(dy) !== radius) continue;
                const offset = {
                    x: snapped(initial.x + dx * step),
                    y: snapped(initial.y + dy * step),
                };
                const key = pointKey(offset);
                if (tried.has(key)) continue;
                tried.add(key);
                const rawCandidate = translated(bounds, offset);
                const overlapCount = occupied.filter((rect) => intersects(rawCandidate, rect)).length;
                const overflow = Math.max(0, -rawCandidate.left)
                    + Math.max(0, -rawCandidate.top)
                    + Math.max(0, rawCandidate.right - paper.x)
                    + Math.max(0, rawCandidate.bottom - paper.y);
                const distance = Math.abs(offset.x - initial.x) + Math.abs(offset.y - initial.y);
                const score = [overlapCount, overflow, distance];
                if (score.some((value, index) => value < fallbackScore[index]
                    && score.slice(0, index).every((item, prefix) => item === fallbackScore[prefix]))) {
                    fallback = offset;
                    fallbackScore = score;
                }
                const candidate = translated(bounds, offset, 5.08);
                if (candidate.left < 0 || candidate.top < 0
                    || candidate.right > paper.x || candidate.bottom > paper.y) continue;
                if (!occupied.some((rect) => intersects(candidate, rect))) return { offset };
            }
        }
    }

    const warning = `no free area on schematic sheet: paper=${paper.x}x${paper.y}, `
        + `assembly=${rounded(bounds.right - bounds.left)}x${rounded(bounds.bottom - bounds.top)}, `
        + `obstacles=${occupied.length}; using best-effort placement at `
        + `${rounded(fallback.x)},${rounded(fallback.y)}`;
    return { offset: fallback, warning };
}

export function emptySheetPlacement(source: string, assembly: CircuitAssembly, target?: Point) {
    const removed = target ? [{ anchor: target } as ExistingSymbol] : [];
    return placementOffset(source, assembly, [], removed);
}

/**
 * Server coordinates that differ by less than a grid cell's tolerance describe one line, but
 * snapping each independently can put them on neighbouring 1.27 mm cells (a visible jog).
 * Merge such values (within 2.5 server units, half a grid cell) into their most common member before snapping.
 */
export function serverCoordinateClusters(assembly: CircuitAssembly) {
    const xs: number[] = [], ys: number[] = [];
    for (const component of assembly.components) {
        const center = component.pos.center || { x: component.pos.width / 2, y: component.pos.height / 2 };
        xs.push(component.pos.x + center.x);
        ys.push(component.pos.y + center.y);
    }
    for (const edge of assembly.edges) {
        for (const section of edge.sections || []) {
            for (const point of [section.startPoint, ...(section.bendPoints || []), section.endPoint]) {
                xs.push(point.x);
                ys.push(point.y);
            }
        }
    }
    const build = (values: number[]) => {
        const counts = new Map<number, number>();
        for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
        const sorted = [...counts.keys()].sort((a, b) => a - b);
        const map = new Map<number, number>();
        let cluster: number[] = [];
        const flush = () => {
            if (!cluster.length) return;
            const representative = [...cluster].sort((a, b) => counts.get(b)! - counts.get(a)! || a - b)[0];
            for (const value of cluster) map.set(value, representative);
            cluster = [];
        };
        for (const value of sorted) {
            if (cluster.length && value - cluster[cluster.length - 1] > 2.5 + 1e-9) flush();
            cluster.push(value);
        }
        flush();
        return map;
    };
    return { x: build(xs), y: build(ys) };
}

function canonicalPoint(point: Point, placement: Placement): Point {
    return {
        x: placement.canon?.x.get(point.x) ?? point.x,
        y: placement.canon?.y.get(point.y) ?? point.y,
    };
}

function serverPoint(point: Point, placement: Placement) {
    const canonical = canonicalPoint(point, placement);
    return {
        x: snapped(placement.offset.x + canonical.x * SERVER_UNIT_MM),
        y: snapped(placement.offset.y + canonical.y * SERVER_UNIT_MM),
    };
}

function componentAnchor(component: CircuitAssemblyComponent, placement: Placement) {
    const center = component.pos.center || {
        x: component.pos.width / 2,
        y: component.pos.height / 2,
    };
    return serverPoint({
        x: component.pos.x + center.x,
        y: component.pos.y + center.y,
    }, placement);
}

/** Backend pin-lead padding (0.254 mm units) for a symbol section with this many pins. */
export function backendPinPadding(pinCount: number) {
    return 10 + (pinCount > 24 ? Math.min(60, 20 + 10 * Math.floor((pinCount - 25) / 16)) : 0);
}

export type AnchorAlignment = {
    anchor: Point;
    padding: number;
    matched: number;
    total: number;
    baselineMatched: number;
    residuals: { pin: string; dx: number; dy: number }[];
};

/**
 * The backend routes to virtual lead endpoints on a box padded by `padding` around the symbol;
 * the real pin is the endpoint moved back inwards by that padding. A converted KiCad symbol has its
 * own origin, so pick the anchor that puts the most KiCad pins exactly on the (grid-snapped) backend
 * pins. Padding comes from the pin-count rule and is refined by whichever candidate fits best.
 */
export function alignSymbolAnchor(options: {
    component: CircuitAssemblyComponent;
    pins: LibraryPin[];
    endpoints: Map<string, Point>;
    rotation: number;
    mirror: boolean;
    placement: Placement;
    pinCount: number;
}): AnchorAlignment | undefined {
    const { component, endpoints, rotation, mirror, placement } = options;
    const box = {
        left: component.pos.x, top: component.pos.y,
        right: component.pos.x + component.pos.width, bottom: component.pos.y + component.pos.height,
    };
    const items = options.pins.flatMap((pin) => {
        const end = endpoints.get(pin.number);
        if (!end) return [];
        const sides = [
            { distance: Math.abs(end.x - box.left), x: -1, y: 0 },
            { distance: Math.abs(end.x - box.right), x: 1, y: 0 },
            { distance: Math.abs(end.y - box.top), x: 0, y: -1 },
            { distance: Math.abs(end.y - box.bottom), x: 0, y: 1 },
        ].sort((a, b) => a.distance - b.distance);
        if (sides[0].distance > 1) return [];
        return [{ pin, end, outward: sides[0], local: transformedLocalPoint(pin, { x: 0, y: 0 }, rotation, mirror) }];
    });
    if (!items.length) return undefined;

    // The real pin is the lead endpoint moved back by the padding, snapped like every other server point.
    const realPin = (item: { end: Point; outward: Point }, padding: number) => {
        const end = canonicalPoint(item.end, placement);
        return serverPoint({ x: end.x - item.outward.x * padding, y: end.y - item.outward.y * padding }, { offset: placement.offset });
    };
    const formula = backendPinPadding(options.pinCount);
    const candidates = [...new Set([formula, ...Array.from({ length: 8 }, (_, index) => (index + 1) * 10)])];
    const center = componentAnchor(component, placement);
    const evaluate = (padding: number) => {
        const deltas = items.map((item) => {
            const real = realPin(item, padding);
            return { item, delta: { x: rounded(real.x - item.local.x), y: rounded(real.y - item.local.y) } };
        });
        const votes = new Map<string, { delta: Point; count: number }>();
        for (const { delta } of deltas) {
            const key = pointKey(delta);
            votes.set(key, { delta, count: (votes.get(key)?.count ?? 0) + 1 });
        }
        // Ties (e.g. left and right pin rows) go to the shift closest to the backend centre.
        const distance = (delta: Point) => Math.abs(delta.x - center.x) + Math.abs(delta.y - center.y);
        const best = [...votes.values()].sort((a, b) => b.count - a.count || distance(a.delta) - distance(b.delta))[0];
        return { padding, deltas, best };
    };
    const results = candidates.map(evaluate)
        .sort((a, b) => b.best.count - a.best.count || Math.abs(a.padding - formula) - Math.abs(b.padding - formula));
    const chosen = results[0];
    const baseline = items.filter(item => {
        const real = realPin(item, formula);
        return pointKey({ x: center.x + item.local.x, y: center.y + item.local.y }) === pointKey(real);
    }).length;
    const anchor = chosen.best.count >= baseline ? chosen.best.delta : center;
    return {
        anchor,
        padding: chosen.padding,
        matched: chosen.deltas.filter(({ delta }) => pointKey(delta) === pointKey(anchor)).length,
        total: items.length,
        baselineMatched: baseline,
        residuals: chosen.deltas.map(({ item, delta }) => ({ pin: item.pin.number, dx: rounded(delta.x - anchor.x), dy: rounded(delta.y - anchor.y) }))
            .filter(residual => residual.dx || residual.dy),
    };
}

/** EDA pin positions (0.254 mm units, y up) by pin number, read from the library symbol's data string. */
export function parseEdaSymbolPins(dataStr: string) {
    const pins = new Map<string, { number?: string; x: number; y: number }>();
    for (const line of dataStr.split('\n')) {
        let record: unknown;
        try { record = JSON.parse(line); } catch { continue; }
        if (!Array.isArray(record)) continue;
        if (record[0] === 'PIN') pins.set(String(record[1]), { x: Number(record[4]), y: Number(record[5]) });
    }
    for (const line of dataStr.split('\n')) {
        let record: unknown;
        try { record = JSON.parse(line); } catch { continue; }
        if (Array.isArray(record) && record[0] === 'ATTR' && record[3] === 'NUMBER') {
            const pin = pins.get(String(record[2]));
            if (pin) pin.number = String(record[4]);
        }
    }
    return new Map([...pins.values()].filter(pin => pin.number !== undefined).map(pin => [pin.number!, { x: pin.x, y: pin.y }] as const));
}

const edaPinCache = new Map<string, Promise<Map<string, Point> | undefined>>();
function edaSymbolPins(partUuid: string) {
    let pending = edaPinCache.get(partUuid);
    if (!pending) {
        pending = componentSymbol(partUuid)
            .then(({ dataStr }) => parseEdaSymbolPins(dataStr))
            .catch(() => undefined);
        edaPinCache.set(partUuid, pending);
    }
    return pending;
}

/**
 * The backend places a symbol with its EDA origin at pos + center. The converted KiCad symbol keeps the
 * EDA pin geometry (KiCad pin = EDA pin x 0.254) apart from a constant origin shift per symbol.
 */
export function symbolOriginShift(pins: LibraryPin[], eda: Map<string, Point>): Point | undefined {
    const votes = new Map<string, { shift: Point; count: number }>();
    let compared = 0;
    for (const pin of pins) {
        const reference = eda.get(pin.number);
        if (!reference) continue;
        compared += 1;
        const shift = { x: rounded(pin.x - reference.x * SERVER_UNIT_MM), y: rounded(pin.y - reference.y * SERVER_UNIT_MM) };
        const key = pointKey(shift);
        votes.set(key, { shift, count: (votes.get(key)?.count ?? 0) + 1 });
    }
    const best = [...votes.values()].sort((a, b) => b.count - a.count)[0];
    return best && best.count * 2 >= compared ? best.shift : undefined;
}

/** Anchor that puts the EDA origin of the converted symbol at the backend's pos + center. */
export function originAnchor(options: {
    component: CircuitAssemblyComponent;
    shift: Point;
    rotation: number;
    mirror: boolean;
    placement: Placement;
}) {
    const center = componentAnchor(options.component, options.placement);
    const offset = transformedLocalPoint(options.shift, { x: 0, y: 0 }, options.rotation, options.mirror);
    return { x: rounded(center.x - offset.x), y: rounded(center.y - offset.y) };
}

export type LeadCheck = {
    residuals: { pin: string; dx: number; dy: number }[];
    insets: Partial<Record<'left' | 'right' | 'top' | 'bottom', number>>;
};

/**
 * Every pin with a backend edge must sit on the line from the edge's virtual endpoint along the pin axis;
 * the gap between them is the lead the backend reserved. Residuals are what the lead cannot explain.
 */
export function checkLeads(options: {
    component: CircuitAssemblyComponent;
    pins: LibraryPin[];
    anchor: Point;
    rotation: number;
    mirror: boolean;
    endpoints: Map<string, Point>;
    placement: Placement;
}): LeadCheck {
    const { component, anchor, rotation, mirror, placement } = options;
    const box = {
        left: component.pos.x, top: component.pos.y,
        right: component.pos.x + component.pos.width, bottom: component.pos.y + component.pos.height,
    };
    const residuals: LeadCheck['residuals'] = [];
    const insets: LeadCheck['insets'] = {};
    for (const pin of options.pins) {
        const end = options.endpoints.get(pin.number);
        if (!end) continue;
        const sides = [
            { name: 'left' as const, distance: Math.abs(end.x - box.left), x: -1, y: 0 },
            { name: 'right' as const, distance: Math.abs(end.x - box.right), x: 1, y: 0 },
            { name: 'top' as const, distance: Math.abs(end.y - box.top), x: 0, y: -1 },
            { name: 'bottom' as const, distance: Math.abs(end.y - box.bottom), x: 0, y: 1 },
        ].sort((a, b) => a.distance - b.distance);
        if (sides[0].distance > 1) continue;
        const side = sides[0];
        const real = transformedPin(pin, anchor, rotation, mirror);
        const virtual = serverPoint(end, placement);
        const diff = { x: virtual.x - real.x, y: virtual.y - real.y };
        const along = diff.x * side.x + diff.y * side.y;
        const cross = { x: diff.x - side.x * along, y: diff.y - side.y * along };
        const missing = along < -0.7 ? along : 0;
        const dx = rounded(cross.x + side.x * missing), dy = rounded(cross.y + side.y * missing);
        // One grid cell of snapping jitter is absorbed when the lead is drawn (see leadedSectionPoints).
        if (Math.abs(dx) > 1.3 || Math.abs(dy) > 1.3) residuals.push({ pin: pin.number, dx, dy });
        insets[side.name] = Math.min(insets[side.name] ?? Infinity, Math.max(along, 0));
    }
    return { residuals, insets };
}

/**
 * Route points of a server section whose end pins are exact: the real pin, a straight lead along the pin
 * axis to the backend's virtual endpoint, then the backend route (what the editor does with its pins).
 */
export function leadedSectionPoints(
    section: CircuitAssembly['edges'][number]['sections'][number],
    start: Point,
    end: Point,
    placement: Placement,
) {
    const route = [section.startPoint, ...(section.bendPoints || []), section.endPoint].map((point) => serverPoint(point, placement));
    // The lead runs along the pin axis: when snapping left the pin one cell beside its endpoint, move the
    // endpoint (and the bend that shares its line) onto the pin's line instead of drawing a jog.
    const align = (pin: Point, list: Point[], index: number, next: number) => {
        const endpoint = list[index];
        const dx = endpoint.x - pin.x, dy = endpoint.y - pin.y;
        const vertical = Math.abs(dx) <= 1.3 && Math.abs(dy) > 1.3, horizontal = Math.abs(dy) <= 1.3 && Math.abs(dx) > 1.3;
        if (!vertical && !horizontal) return;
        const following = list[next];
        const shared = following && (vertical ? nearlyEqual(following.x, endpoint.x) : nearlyEqual(following.y, endpoint.y));
        if (vertical) {
            if (shared) list[next] = { x: pin.x, y: following.y };
            list[index] = { x: pin.x, y: endpoint.y };
        } else {
            if (shared) list[next] = { x: following.x, y: pin.y };
            list[index] = { x: endpoint.x, y: pin.y };
        }
    };
    if (route.length > 1) {
        align(start, route, 0, 1);
        align(end, route, route.length - 1, route.length - 2);
    }
    const points = orthogonalPoints([start, ...route, end]);
    // The virtual endpoint is only a waypoint on the lead: drop vertices that lie between their neighbours.
    return points.filter((point, index) => {
        const before = points[index - 1], after = points[index + 1];
        if (!before || !after) return true;
        const between = (a: number, b: number, c: number) => (a - b) * (c - b) < 0;
        return !((nearlyEqual(before.x, point.x) && nearlyEqual(point.x, after.x) && between(before.y, point.y, after.y))
            || (nearlyEqual(before.y, point.y) && nearlyEqual(point.y, after.y) && between(before.x, point.x, after.x)));
    });
}

function effects(hidden = false) {
    return `${hidden ? '(hide yes) ' : ''}(effects (font (size 1.27 1.27)))`;
}

function property(name: string, value: string, x: number, y: number, hidden = true, angle = 0) {
    return `(property ${quoteSExpression(name)} ${quoteSExpression(value)} (at ${x} ${y} ${normalizeRotation(angle)}) (show_name no) (do_not_autoplace no) ${effects(hidden)})`;
}

function unitNumber(component: CircuitAssemblyComponent) {
    const match = component.sub_part_name?.match(/\.(\d+)$/);
    return match ? Number(match[1]) : 1;
}

function symbolInstance(options: {
    embedded: EmbeddedSymbol;
    component: CircuitAssemblyComponent;
    anchor: Point;
    projectName: string;
    documentUuid: string;
    reference?: string;
    value?: string;
    power?: 'ground' | 'port';
    hideValue?: boolean;
    rotation?: number;
}) {
    const reference = options.reference || baseDesignator(options.component.designator);
    const value = options.value || options.component.value;
    const rotation = kicadRotation(options.rotation ?? options.component.pos.rotate);
    const mirror = options.component.pos.mirror ? '(mirror x)' : '';
    const properties = options.embedded.properties;
    const power = options.power;
    const referenceY = power === 'ground'
        ? options.anchor.y + 6.35
        : options.anchor.y - 6.35;
    const valueY = power === 'ground'
        ? options.anchor.y + 3.556
        : options.anchor.y - 3.556;
    const realReference = transformedPropertyPosition(
        options.embedded.propertyPositions.get('Reference') || { x: 0, y: 5.08, angle: 0 },
        options.anchor,
        rotation,
        Boolean(options.component.pos.mirror),
    );
    const realValue = transformedPropertyPosition(
        options.embedded.propertyPositions.get('Value') || { x: 0, y: -5.08, angle: 0 },
        options.anchor,
        rotation,
        Boolean(options.component.pos.mirror),
    );
    const pins = [...uniquePins(options.embedded.pins).keys()]
        .map((number) => `(pin ${quoteSExpression(number)} (uuid ${quoteSExpression(randomUUID())}))`)
        .join(' ');
    return `(symbol
        (lib_id ${quoteSExpression(options.embedded.id)}) (at ${options.anchor.x} ${options.anchor.y} ${rotation})
        (unit ${unitNumber(options.component)}) ${mirror}
        (exclude_from_sim no) (in_bom yes) (on_board yes) (dnp no)
        (uuid ${quoteSExpression(randomUUID())})
        ${property('Reference', reference, power ? options.anchor.x : realReference.x, power ? referenceY : realReference.y, Boolean(power), power ? 0 : realReference.angle)}
        ${property('Value', value, power ? options.anchor.x : realValue.x, power ? valueY : realValue.y, Boolean(options.hideValue), power ? 0 : realValue.angle)}
        ${property('Footprint', properties.Footprint || '', options.anchor.x, options.anchor.y)}
        ${property('Datasheet', properties.Datasheet || '', options.anchor.x, options.anchor.y)}
        ${property('Description', properties.Description || '', options.anchor.x, options.anchor.y)}
        ${property('MPN', properties.MPN || value, options.anchor.x, options.anchor.y)}
        ${property('LCSC Part', properties['LCSC Part'] || '', options.anchor.x, options.anchor.y)}
        ${property('EasyEDA part_uuid', options.component.part_uuid || '', options.anchor.x, options.anchor.y)}
        ${property('Block Name', options.component.block_name || '', options.anchor.x, options.anchor.y)}
        ${pins}
        (instances (project ${quoteSExpression(options.projectName)}
            (path ${quoteSExpression(`/${options.documentUuid}`)}
                (reference ${quoteSExpression(reference)}) (unit ${unitNumber(options.component)})))))`;
}

function globalLabel(name: string, point: Point, angle = 0) {
    const rotation = canonicalDirectionAngle(angle);
    const justify = rotation === 0 || rotation === 90 ? 'left' : 'right';
    return `(global_label ${quoteSExpression(name)} (shape bidirectional)
        (at ${point.x} ${point.y} ${rotation})
        (effects (font (size 1.27 1.27)) (justify ${justify}))
        (uuid ${quoteSExpression(randomUUID())})
        ${property('Intersheetrefs', '${INTERSHEET_REFS}', point.x, point.y, true)})`;
}

function localLabel(name: string, point: Point, angle = 0) {
    const rotation = canonicalDirectionAngle(angle);
    const justify = rotation === 0 || rotation === 90 ? 'left' : 'right';
    return `(label ${quoteSExpression(name)} (at ${point.x} ${point.y} ${rotation})
        (effects (font (size 1.27 1.27)) (justify ${justify} bottom))
        (uuid ${quoteSExpression(randomUUID())}))`;
}

function wireSegment(start: Point, end: Point) {
    return `(wire (pts (xy ${start.x} ${start.y}) (xy ${end.x} ${end.y}))
        (stroke (width 0) (type default)) (uuid ${quoteSExpression(randomUUID())}))`;
}

function orthogonalPoints(points: Point[]) {
    const output: Point[] = [];
    for (const point of points) {
        const previous = output.at(-1);
        if (!previous) {
            output.push(point);
            continue;
        }
        if (previous.x !== point.x && previous.y !== point.y) {
            const dx = Math.abs(previous.x - point.x);
            const dy = Math.abs(previous.y - point.y);
            output.push(dx < dy
                ? { x: point.x, y: previous.y }
                : { x: previous.x, y: point.y });
        }
        if (pointKey(output.at(-1)!) !== pointKey(point)) output.push(point);
    }
    return output;
}

function nearlyEqual(left: number, right: number) {
    return Math.abs(left - right) < 1e-6;
}

/**
 * Snapping can leave a one-cell hook where the server routes round a bus bar: an overshoot of at
 * most one grid cell (vertical, horizontal, back, horizontal). Replace it by the plain corner.
 */
export function withoutGridHooks(points: Point[]) {
    const output = [...points];
    for (let changed = true; changed;) {
        changed = false;
        for (let index = 0; index + 4 < output.length + 0 && !changed; index += 1) {
            const [p0, p1, p2, p3, p4] = output.slice(index, index + 5);
            for (const vertical of [true, false]) {
                const [a, b] = vertical ? ['x', 'y'] as const : ['y', 'x'] as const;
                if (!(nearlyEqual(p0[a], p1[a]) && nearlyEqual(p1[b], p2[b]) && nearlyEqual(p2[a], p3[a]) && nearlyEqual(p3[b], p4[b]))) continue;
                // p1 overshoots p3 on axis b, back along the first leg's direction.
                const overshoot = p1[b] - p3[b];
                const firstLeg = p1[b] - p0[b];
                if (Math.abs(overshoot) > GRID_MM + 1e-6 || Math.abs(p1[a] - p3[a]) > GRID_MM + 1e-6) continue;
                if (Math.abs(overshoot) < 1e-6 || Math.sign(firstLeg) !== Math.sign(overshoot)) continue;
                const corner = { [a]: p0[a], [b]: p4[b] } as Point;
                output.splice(index + 1, 3, corner);
                changed = true;
                break;
            }
        }
    }
    return output;
}

export function routedSectionPoints(
    section: CircuitAssembly['edges'][number]['sections'][number],
    start: Point,
    end: Point,
    placement: Placement,
) {
    const rawBends = section.bendPoints || [];
    const serverStart = serverPoint(section.startPoint, placement);
    const serverEnd = serverPoint(section.endPoint, placement);
    if (!rawBends.length) {
        if (nearlyEqual(serverStart.x, serverEnd.x)) {
            const serverX = serverStart.x;
            const routeX = nearlyEqual(start.x, end.x)
                ? start.x
                : nearlyEqual(start.x, serverX) || nearlyEqual(end.x, serverX)
                    ? serverX
                    : start.x;
            return orthogonalPoints([
                start,
                { x: routeX, y: start.y },
                { x: routeX, y: end.y },
                end,
            ]);
        }
        if (nearlyEqual(serverStart.y, serverEnd.y)) {
            const serverY = serverStart.y;
            const routeY = nearlyEqual(start.y, end.y)
                ? start.y
                : nearlyEqual(start.y, serverY) || nearlyEqual(end.y, serverY)
                    ? serverY
                    : start.y;
            return orthogonalPoints([
                start,
                { x: start.x, y: routeY },
                { x: end.x, y: routeY },
                end,
            ]);
        }
        return orthogonalPoints([start, end]);
    }

    const bends = rawBends.map((point) => serverPoint(point, placement));
    const firstRaw = bends[0];
    if (nearlyEqual(serverStart.y, firstRaw.y)) bends[0].y = start.y;
    else if (nearlyEqual(serverStart.x, firstRaw.x)) bends[0].x = start.x;

    const lastIndex = rawBends.length - 1;
    const lastRaw = bends[lastIndex];
    if (nearlyEqual(serverEnd.y, lastRaw.y)) bends[lastIndex].y = end.y;
    else if (nearlyEqual(serverEnd.x, lastRaw.x)) bends[lastIndex].x = end.x;

    return orthogonalPoints([start, ...bends, end]);
}

function junction(point: Point) {
    return `(junction (at ${point.x} ${point.y}) (diameter 0) (color 0 0 0 0)
        (uuid ${quoteSExpression(randomUUID())}))`;
}

function pointOnSegment(point: Point, start: Point, end: Point) {
    if (start.x === end.x && point.x === start.x) {
        return point.y >= Math.min(start.y, end.y) && point.y <= Math.max(start.y, end.y);
    }
    if (start.y === end.y && point.y === start.y) {
        return point.x >= Math.min(start.x, end.x) && point.x <= Math.max(start.x, end.x);
    }
    return false;
}

function segmentKey(start: Point, end: Point) {
    const first = pointKey(start);
    const second = pointKey(end);
    return first < second ? `${first}|${second}` : `${second}|${first}`;
}

function perpendicularIntersection(left: RoutedSegment, right: RoutedSegment) {
    const leftVertical = nearlyEqual(left.start.x, left.end.x);
    const rightVertical = nearlyEqual(right.start.x, right.end.x);
    if (leftVertical === rightVertical) return undefined;
    const vertical = leftVertical ? left : right;
    const horizontal = leftVertical ? right : left;
    const point = { x: vertical.start.x, y: horizontal.start.y };
    return pointOnSegment(point, vertical.start, vertical.end)
        && pointOnSegment(point, horizontal.start, horizontal.end)
        ? point
        : undefined;
}

function pointIsSegmentEndpoint(point: Point, segment: RoutedSegment) {
    const key = pointKey(point);
    return key === pointKey(segment.start) || key === pointKey(segment.end);
}

function collinearSegmentsOverlap(left: RoutedSegment, right: RoutedSegment) {
    const leftVertical = nearlyEqual(left.start.x, left.end.x);
    const rightVertical = nearlyEqual(right.start.x, right.end.x);
    if (leftVertical !== rightVertical) return false;
    if (leftVertical) {
        if (!nearlyEqual(left.start.x, right.start.x)) return false;
        return Math.min(Math.max(left.start.y, left.end.y), Math.max(right.start.y, right.end.y))
            > Math.max(Math.min(left.start.y, left.end.y), Math.min(right.start.y, right.end.y));
    }
    if (!nearlyEqual(left.start.y, right.start.y)) return false;
    return Math.min(Math.max(left.start.x, left.end.x), Math.max(right.start.x, right.end.x))
        > Math.max(Math.min(left.start.x, left.end.x), Math.min(right.start.x, right.end.x));
}

function segmentsConflict(left: RoutedSegment, right: RoutedSegment) {
    if (collinearSegmentsOverlap(left, right)) return true;
    const intersection = perpendicularIntersection(left, right);
    return Boolean(intersection
        && (pointIsSegmentEndpoint(intersection!, left) || pointIsSegmentEndpoint(intersection!, right)));
}

function normalizedNetSegments(segments: RoutedSegment[]) {
    const groups = new Map<string, RoutedSegment[]>();
    segments.forEach((segment, index) => {
        const key = segment.signal || `__unknown_${index}`;
        const group = groups.get(key) || [];
        group.push(segment);
        groups.set(key, group);
    });

    const output: RoutedSegment[] = [];
    for (const [signalKey, group] of groups) {
        const nodes = new Map<string, Point>();
        for (const segment of group) {
            nodes.set(pointKey(segment.start), segment.start);
            nodes.set(pointKey(segment.end), segment.end);
        }
        for (let leftIndex = 0; leftIndex < group.length; leftIndex += 1) {
            for (let rightIndex = leftIndex + 1; rightIndex < group.length; rightIndex += 1) {
                const point = perpendicularIntersection(group[leftIndex], group[rightIndex]);
                if (point) nodes.set(pointKey(point), point);
            }
        }

        const deduplicated = new Map<string, RoutedSegment>();
        for (const segment of group) {
            const split = [...nodes.values()]
                .filter((point) => pointOnSegment(point, segment.start, segment.end))
                .sort((left, right) => nearlyEqual(segment.start.x, segment.end.x)
                    ? left.y - right.y
                    : left.x - right.x);
            for (let index = 1; index < split.length; index += 1) {
                const start = split[index - 1];
                const end = split[index];
                if (pointKey(start) === pointKey(end)) continue;
                const signal = signalKey.startsWith('__unknown_') ? undefined : signalKey;
                deduplicated.set(segmentKey(start, end), { start, end, signal });
            }
        }
        output.push(...deduplicated.values());
    }
    return output;
}

function calculatedJunctions(segments: RoutedSegment[]) {
    const degrees = new Map<string, { point: Point; signal: string; segments: Set<string> }>();
    for (const segment of segments) {
        if (!segment.signal) continue;
        for (const point of [segment.start, segment.end]) {
            const key = `${segment.signal}\u0000${pointKey(point)}`;
            const node = degrees.get(key) || { point, signal: segment.signal, segments: new Set<string>() };
            node.segments.add(segmentKey(segment.start, segment.end));
            degrees.set(key, node);
        }
    }
    return [...degrees.values()].filter((node) => node.segments.size >= 3).map((node) => node.point);
}

function noConnect(point: Point) {
    return `(no_connect (at ${point.x} ${point.y}) (uuid ${quoteSExpression(randomUUID())}))`;
}

function pinDirection(pin: Point, owner: Point) {
    const dx = pin.x - owner.x;
    const dy = pin.y - owner.y;
    if (Math.abs(dx) >= Math.abs(dy)) {
        return dx < 0 ? 'left' : 'right';
    }
    return dy < 0 ? 'up' : 'down';
}

function outwardLabelAngle(pin: Point, owner: Point) {
    switch (pinDirection(pin, owner)) {
        case 'left': return 180;
        case 'right': return 0;
        case 'up': return 90;
        case 'down': return 270;
    }
}

/** KiCad direction of the vector from -> to: 0 right, 90 up, 180 left, 270 down (page Y grows downwards). */
function segmentAngle(from: Point, to: Point) {
    const dx = to.x - from.x, dy = to.y - from.y;
    return Math.abs(dx) >= Math.abs(dy) ? (dx >= 0 ? 0 : 180) : (dy < 0 ? 90 : 270);
}

function canonicalDirectionAngle(angle: number) {
    return normalizeRotation(Math.round(normalizeRotation(angle) / 90) * 90);
}

function directionVector(angle: number) {
    switch (canonicalDirectionAngle(angle)) {
        case 0: return { x: 1, y: 0 };
        case 90: return { x: 0, y: -1 };
        case 180: return { x: -1, y: 0 };
        default: return { x: 0, y: 1 };
    }
}

function directionAngles(primary: number, pinCount: number) {
    const normalized = canonicalDirectionAngle(primary);
    if (pinCount >= 3) return [normalized];
    return [normalized, normalizeRotation(normalized + 90), normalizeRotation(normalized - 90)];
}

export function portDirectionAngles() {
    // KiCad sheet Y grows downwards: up, down, right, left.
    return [90, 270, 0, 180];
}

export function portOffsetCandidates(angle: number) {
    const vector = directionVector(angle);
    if (vector.x === 0) return [0];
    return PORT_OFFSET_LENGTHS_MM.flatMap((length) => [-length, length]);
}

/** Shortest stub whose length holds the label text, in 2.54 mm steps (EasyEDA wirePortMinLength). */
export function portStubMinLength(chars: number) {
    const units = Math.ceil((chars * LABEL_CHAR_MM + LABEL_PADDING_MM) / 2.54 - 1e-9) * 10;
    return rounded(Math.max(20, units) * SERVER_UNIT_MM);
}

/** Straight stub lengths to try, in EasyEDA order (wirePortLengths). */
export function portStubLengths(chars: number, preferred?: number) {
    const minimum = portStubMinLength(chars);
    return [...new Set([
        preferred ?? minimum, minimum,
        ...CONNECTION_LENGTHS_MM.filter((length) => length > minimum + 1e-6),
        ...CONNECTION_LENGTHS_MM,
    ].map(rounded))].filter((length) => Number.isFinite(length) && length > 0);
}

function insertionOffset(source: string) {
    const sheetInstances = findLists(source, 'sheet_instances')[0];
    if (sheetInstances) return sheetInstances.start;
    const library = findLists(source, 'lib_symbols')[0];
    const rootEmbeddedFonts = findLists(source, 'embedded_fonts')
        .find((range) => !library || range.start >= library.end);
    if (rootEmbeddedFonts) return rootEmbeddedFonts.start;
    const root = findLists(source, 'kicad_sch')[0];
    if (!root) throw new Error('invalid KiCad schematic');
    return root.end - 1;
}

async function preparedRealAssets(
    assembly: CircuitAssembly,
    input: ExplainCircuit,
    report: DiagnosticReporter,
    localAssets: Map<string, SchematicAsset>,
) {
    const uuids = [...new Set([
        ...assembly.components
            .filter((component) => component.part_uuid
                && component.part_uuid !== 'GND'
                && component.part_uuid !== 'VCC'
                && component.value !== 'unknown_shortsym'
                && !component.designator.includes('|'))
            .map((component) => component.part_uuid!),
        ...input.components.flatMap((component) => component.part_uuid ? [component.part_uuid] : []),
    ])];
    const entries = await Promise.all(uuids.filter(id => !localAssets.has(id)).map(async (partUuid) => {
        try {
            return [partUuid, await convertComponent(partUuid)] as const;
        } catch (error) {
            const designators = [...assembly.components, ...input.components]
                .filter((component) => component.part_uuid === partUuid)
                .map((component) => component.designator);
            report(error, `component conversion failed (${designators.join(', ') || partUuid})`);
            return undefined;
        }
    }));
    return new Map(entries.filter((entry): entry is readonly [string, ConvertedComponent] => Boolean(entry)));
}

function inputSignal(input: ExplainCircuit, designator: string, pinNumber: string | number) {
    return input.components
        .find((component) => baseDesignator(component.designator) === baseDesignator(designator)
            && component.pins.some(pin => String(pin.pin_number) === String(pinNumber)))
        ?.pins.find((pin) => String(pin.pin_number) === String(pinNumber))
        ?.signal_name || '';
}

export async function applyCircuitAssembly(
    path: string,
    assembly: CircuitAssembly,
    input: ExplainCircuit,
    report: DiagnosticReporter = (error, context) => {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[schematic assembly] ${context ? `${context}: ` : ''}${message}`);
    },
    warn: DiagnosticReporter = (warning, context) => {
        const message = warning instanceof Error ? warning.message : String(warning);
        console.error(`[schematic assembly warning] ${context ? `${context}: ` : ''}${message}`);
    },
    context?: Awaited<ReturnType<typeof getSchematicContext>>,
) {
    if (!Array.isArray(assembly.components) || !Array.isArray(assembly.edges)) {
        throw new Error('invalid CircuitAssembly response');
    }

    const localContext = context ?? await getSchematicContext(path);
    const realAssets = await preparedRealAssets(assembly, input, report, localContext.assets);
    const parentInstancePaths: string[] = [];
    const collectPaths = (file: string, instancePath: string, ancestors = new Set<string>()) => {
        if (ancestors.has(file)) throw new Error('cyclic schematic hierarchy');
        if (file === localContext.page.path) parentInstancePaths.push(instancePath);
        const source = localContext.files.get(file);
        if (!source) return;
        for (const sheet of children(parseSExpression(source), 'sheet')) {
            const asset = [...localContext.assets.values()].find(a => a.kind === 'sheet'
                && a.path === resolveSheetFile(file, sheet, localContext.projectDirectory));
            if (asset?.kind === 'sheet') collectPaths(asset.path, `${instancePath}/${scalar(sheet, 'uuid')}`, new Set(ancestors).add(file));
        }
    };
    collectPaths(localContext.rootPath, `/${scalar(parseSExpression(localContext.files.get(localContext.rootPath)!), 'uuid')}`);
    const definitions = new Map<string, EmbeddedSymbol>();
    const namedMarkers: { signal: string; point: Point }[] = [];
    const sheetBodies = new Map<string, Rect>();
    const labelRects: Rect[] = [];
    const powerGlyphRects: Rect[] = [];
    const labelName = (signal: string) => {
        const ref = parseSignal(signal);
        return ref.kind === 'hier' && ref.sheet !== localContext.page.scope ? `${ref.sheet}:${ref.name}` : ref.name;
    };
    // Ground and supply nets are drawn as power symbols; every other net is label text.
    const labelClass = (signal: string): 'ground' | 'supply' | 'text' => {
        const ref = parseSignal(signal);
        if (ref.kind !== 'global') return 'text';
        return GROUND_SIGNAL.test(ref.name) ? 'ground' : SUPPLY_SIGNAL.test(ref.name) ? 'supply' : 'text';
    };
    // Local net names (and aliases of another sheet's ports) are drawn as local labels.
    const isLocalName = (signal: string) => {
        const ref = parseSignal(signal);
        return labelClass(signal) === 'text' && (ref.kind === 'local' || (ref.kind === 'hier' && ref.sheet !== localContext.page.scope));
    };
    // Grounds hang down and supplies point up unless the stub itself arrives from that side.
    const powerSymbolRotation = (kind: 'ground' | 'supply', angle: number) => {
        const stub = canonicalDirectionAngle(angle);
        return (kind === 'ground' && stub === 90) || (kind === 'supply' && stub === 270) ? 180 : 0;
    };
    const labelRect = (signal: string, point: Point, angle: number): Rect => {
        const ref = parseSignal(signal);
        const name = labelName(signal);
        const chars = Array.from(name ?? '').length;
        const kind = labelClass(signal);
        if (kind !== 'text') {
            const width = chars * LABEL_CHAR_MM + 2;
            const below = (kind === 'ground') === (powerSymbolRotation(kind, angle) === 0);
            return below
                ? { left: point.x - width / 2, right: point.x + width / 2, top: point.y + .5, bottom: point.y + 5 }
                : { left: point.x - width / 2, right: point.x + width / 2, top: point.y - 5, bottom: point.y - .5 };
        }
        const vector = directionVector(angle);
        if (ref.kind === 'local' || (ref.kind === 'hier' && ref.sheet !== localContext.page.scope)) {
            const width = chars * LOCAL_TEXT_CHAR_MM;
            // Text sits on the upper side of the baseline in its own frame.
            if (vector.x !== 0) {
                return vector.x < 0
                    ? { left: point.x - width, right: point.x, top: point.y - 1.6, bottom: point.y - .15 }
                    : { left: point.x, right: point.x + width, top: point.y - 1.6, bottom: point.y - .15 };
            }
            return vector.y < 0
                ? { left: point.x - 1.6, right: point.x - .15, top: point.y - width, bottom: point.y }
                : { left: point.x - 1.6, right: point.x - .15, top: point.y, bottom: point.y + width };
        }
        // Global and hierarchical flags: 2.54 mm pitch tall, text plus the arrow and margins long.
        const width = chars * LOCAL_TEXT_CHAR_MM + FLAG_EXTRA_MM;
        const end = { x: point.x + vector.x * width, y: point.y + vector.y * width };
        return { left: Math.min(point.x, end.x) - (vector.x ? 0 : 1.27), right: Math.max(point.x, end.x) + (vector.x ? 0 : 1.27),
            top: Math.min(point.y, end.y) - (vector.y ? 0 : 1.27), bottom: Math.max(point.y, end.y) + (vector.y ? 0 : 1.27) };
    };
    let powerIndex = 0;
    const usedReferences = new Set(localContext.page.source.match(/#PWR\d+/g));
    const namedLabel = async (signal: string, point: Point, angle = 0) => {
        const ref = parseSignal(signal);
        if (ref.kind === 'empty' || ref.kind === 'nc') throw new Error(`invalid label signal: ${signal}`);
        namedMarkers.push({ signal, point });
        labelRects.push(labelRect(signal, point, angle));
        if (labelClass(signal) !== 'text') powerGlyphRects.push(labelRect(signal, point, angle));
        if (ref.kind === 'global') {
            const kind = labelClass(signal);
            const ground = kind === 'ground';
            if (kind === 'text') return globalLabel(ref.name, point, angle);
            const symbolRotation = powerSymbolRotation(kind, angle);
            const flip = symbolRotation === 180 ? -1 : 1;
            const libraryName = ground ? 'GNDREF' : 'VCC';
            const id = `power:${libraryName}`;
            if (!definitions.has(id)) definitions.set(id, embeddedLibrarySymbol(
                await getPowerSymbol(libraryName), 'power', targetVersion(localContext.page.source)));
            let reference: string;
            do { reference = `#PWR${++powerIndex}`; } while (usedReferences.has(reference));
            usedReferences.add(reference);
            const projectName = basename(localContext.rootPath, '.kicad_sch');
            return `(symbol (lib_id ${quoteSExpression(id)}) (at ${point.x} ${point.y} ${symbolRotation}) (unit 1)
                (in_bom no) (on_board yes) (dnp no) (uuid ${quoteSExpression(randomUUID())})
                ${property('Reference', reference, point.x, point.y, true)}
                ${property('Value', ref.name, point.x, point.y + (ground ? 3.81 : -3.556) * flip, false)}
                (pin "1" (uuid ${quoteSExpression(randomUUID())}))
                (instances (project ${quoteSExpression(projectName)} ${parentInstancePaths.map(p =>
                    `(path ${quoteSExpression(p)} (reference ${quoteSExpression(reference)}) (unit 1))`).join(' ')})))`;
        }
        if (ref.kind === 'local') {
            if (ref.sheet !== localContext.page.scope) throw new Error(`local signal belongs to another sheet: ${signal}`);
            return localLabel(ref.name, point, angle);
        }
        if (ref.sheet !== localContext.page.scope) {
            const alias = `${ref.sheet}:${ref.name}`;
            const collision = localContext.page.labels.find(l => l.name === alias);
            if (collision && localContext.page.groupAt(collision.point) !== localContext.page.pinGroup(ref.sheet!, ref.name)) {
                throw new Error(`sheet port label collision: ${alias}`);
            }
            return localLabel(alias, point, angle);
        }
        const existing = localContext.page.labels.find(l => l.kind === 'hier' && l.name === ref.name);
        const shape = existing ? scalar(existing.node, 'shape', 'bidirectional') : 'bidirectional';
        const rotation = canonicalDirectionAngle(angle);
        return `(hierarchical_label ${quoteSExpression(ref.name)} (shape ${shape}) (at ${point.x} ${point.y} ${rotation})
            (effects (font (size 1.27 1.27)) (justify ${rotation === 0 || rotation === 90 ? 'left' : 'right'}))
            (uuid ${quoteSExpression(randomUUID())}))`;
    };

    return mutateSchematic(path, async (source) => {
        const version = targetVersion(source);
        const documentUuid = targetUuid(source);
        const projectName = basename(path, '.kicad_sch');
        const library = embeddedSymbols(source);
        const allExisting = existingSymbols(source, library.symbols);
        const removalDesignators = new Set([
            ...(assembly.rm_components || []),
            ...(assembly.replace_components || []),
        ]);
        if (assembly.replace_components?.length) {
            console.error(`In-place replacement fallback: ${assembly.replace_components.join(', ')}`);
        }
        const isRemoved = (item: ExistingSymbol) => removalDesignators.has(item.reference) || removalDesignators.has(baseDesignator(item.reference));
        const removed = allExisting.filter(isRemoved);
        const retained = allExisting.filter(item => !isRemoved(item));
        for (const designator of removalDesignators) {
            if (!allExisting.some((item) => item.reference === designator || baseDesignator(item.reference) === designator)) {
                report(`component not found: ${designator}`, 'component removal skipped');
            }
        }
        const retainedReal = retained.filter((item) => !item.service);
        const interfacePoints = findLists(source, 'hierarchical_label').map(rangeAtPoint).filter((p): p is Point => Boolean(p));
        const fullPhysicalRebuild = removed.length > 0 && retainedReal.length === 0;
        const edits: SourceEdit[] = removed.map(({ range }) => ({
            start: range.start,
            end: range.end,
            text: '',
        }));
        const inputByDesignator = new Map(input.components.map((component) => [component.designator, component]));
        for (const item of retainedReal) {
            const partUuid = inputByDesignator.get(item.reference)?.part_uuid;
            const asset = partUuid ? realAssets.get(partUuid) : undefined;
            if (!asset) continue;
            const footprint = projectFootprintId(asset);
            if (!footprint) continue;
            const normalized = item.range.text.replace(
                /(\(property\s+"Footprint"\s+)"[^"]*"/,
                `$1${quoteSExpression(footprint)}`,
            );
            if (normalized !== item.range.text) {
                edits.push({ start: item.range.start, end: item.range.end, text: normalized });
            }
        }

        const existingPinPoints = new Map<string, Point>();
        const pinLabelAngles = new Map<string, number>();
        const ownerAnchors = new Map<string, Point>();
        const pinOwners = new Map<string, Point>();
        const ownerPins = new Map<string, Point[]>();
        for (const item of allExisting) {
            ownerAnchors.set(item.reference, item.anchor);
            ownerPins.set(item.reference, [...item.pins.values()]);
            for (const [pin, point] of item.pins) {
                const shape = `${item.reference}_pin_${pin}`;
                existingPinPoints.set(shape, point);
                const baseShape = `${baseDesignator(item.reference)}_pin_${pin}`;
                if (!existingPinPoints.has(baseShape)) existingPinPoints.set(baseShape, point);
                const labelAngle = item.pinLabelAngles.get(pin);
                if (labelAngle !== undefined) pinLabelAngles.set(shape, labelAngle);
                pinOwners.set(shape, item.anchor);
            }
        }
        const disconnectPoints = new Set(removed.flatMap((item) => [...item.pins.values()].map(pointKey)));
        for (const net of assembly.rm_net || []) {
            const signal = inputSignal(input, net.designator, net.pin_number);
            if (signal && signal !== net.net) {
                report(
                    `expected ${net.net}, found ${signal}`,
                    `net removal signal mismatch (${net.designator}.${net.pin_number})`,
                );
            }
            const point = existingPinPoints.get(`${baseDesignator(net.designator)}_pin_${net.pin_number}`);
            if (point) disconnectPoints.add(pointKey(point));
            else report(
                `pin not found: ${baseDesignator(net.designator)}_pin_${net.pin_number}`,
                'net removal skipped',
            );
        }
        const retainedPinPoints = [...interfacePoints, ...retainedReal
            .flatMap((item) => [...item.pins.values()])
            .filter((point) => !disconnectPoints.has(pointKey(point)))];
        const parsedDisconnectPoints = [...disconnectPoints].map((key) => {
            const [x, y] = key.split(',').map(Number);
            return { x, y };
        });
        const wirePlan = planWireRemoval(source, parsedDisconnectPoints, retainedPinPoints);
        if (fullPhysicalRebuild) {
            for (const range of findLists(source, 'wire')) {
                edits.push({ start: range.start, end: range.end, text: '' });
            }
            wirePlan.retained.length = 0;
        } else {
            for (const wire of wirePlan.removed) {
                edits.push({ start: wire.range.start, end: wire.range.end, text: '' });
            }
        }
        const retainedPinKeys = new Set(retainedPinPoints.map(pointKey));
        const touchedByRemoval = (point: Point) => disconnectPoints.has(pointKey(point))
            || wirePlan.removed.some((wire) => pointTouchesWire(point, wire));
        const remainsConnected = (point: Point) => retainedPinKeys.has(pointKey(point))
            || wirePlan.retained.some((wire) => pointTouchesWire(point, wire));

        const removedServices = new Set<ExistingSymbol>();
        for (const item of retained.filter((symbol) => symbol.service)) {
            const connectionPoints = item.pins.size ? [...item.pins.values()] : [item.anchor];
            if (fullPhysicalRebuild
                || (connectionPoints.some(touchedByRemoval) && !connectionPoints.some(remainsConnected))) {
                edits.push({ start: item.range.start, end: item.range.end, text: '' });
                removedServices.add(item);
            }
        }
        for (const head of ['no_connect', 'global_label', 'hierarchical_label', 'label']) {
            for (const range of findLists(source, head)) {
                const point = rangeAtPoint(range);
                // A kept interface label at an old coordinate can short a newly routed
                // net. Move connected labels with the rebuilt circuit; restore aliases below.
                const rebuiltLabel = fullPhysicalRebuild && head !== 'no_connect' && point
                    && localContext.page.pins.some(pin => localContext.page.groupAt(pin.point) === localContext.page.groupAt(point)
                        && removed.some(item => item.reference === pin.designator));
                if (rebuiltLabel) {
                    edits.push({ start: range.start, end: range.end, text: '' });
                    continue;
                }
                if (head === 'hierarchical_label') {
                    if (point && touchedByRemoval(point) && !wirePlan.retained.some(w => pointTouchesWire(point, w))
                        && !retainedReal.some(c => [...c.pins.values()].some(p => pointKey(p) === pointKey(point)))) {
                        edits.push({ start: range.start, end: range.end, text: '' });
                    }
                    continue;
                }
                if (head !== 'no_connect' && point && !touchedByRemoval(point)) continue;
                if (fullPhysicalRebuild
                    || (point && touchedByRemoval(point) && !remainsConnected(point))) {
                    edits.push({ start: range.start, end: range.end, text: '' });
                }
            }
        }
        for (const range of findLists(source, 'junction')) {
            const point = rangeAtPoint(range);
            if (fullPhysicalRebuild
                || (point && touchedByRemoval(point)
                    && wireDirectionsAtPoint(point, wirePlan.retained) < 3)) {
                edits.push({ start: range.start, end: range.end, text: '' });
            }
        }
        for (const head of ['label', 'global_label', 'hierarchical_label']) {
            for (const range of findLists(source, head).filter(r => !edits.some(e => e.start === r.start && e.end === r.end && !e.text))) {
                const node = parseSExpression(range.text);
                const prefix = head === 'global_label' ? 'global:' : `${head === 'label' ? 'local' : 'hier'}:${localContext.page.scope}:`;
                const at = normalizeRotation(Number(atom(findChild(node, 'at')?.[3]) ?? 0));
                // Older local labels were written at 0 with right justification for left-pointing text.
                const right = head === 'label' && /\(justify right bottom\)/.test(range.text) && (at === 0 || at === 90);
                labelRects.push(labelRect(prefix + atom(node[1]), position(node), at + (right ? 180 : 0)));
            }
        }

        let paper = pageSize(source);
        const bounds = serverRect(assembly);
        const needed = { x: bounds.right - bounds.left + 50.8, y: bounds.bottom - bounds.top + 50.8 };
        if (needed.x > paper.x || needed.y > paper.y) {
            const range = findLists(source, 'paper')[0];
            const portrait = /\bportrait\b/.test(range?.text ?? '') ? ' portrait' : '';
            const candidates = ['A4', 'A3', 'A2', 'A1', 'A0'].map(name => `(paper "${name}"${portrait})`);
            const next = candidates.find(text => { const size = pageSize(text); return size.x >= Math.max(paper.x, needed.x) && size.y >= Math.max(paper.y, needed.y); })
                ?? `(paper "User" ${Math.ceil(Math.max(paper.x, needed.x) / 10) * 10} ${Math.ceil(Math.max(paper.y, needed.y) / 10) * 10})`;
            if (!range) throw new Error('schematic paper definition is missing');
            edits.push({ start: range.start, end: range.end, text: next });
            paper = pageSize(next);
            warn(`page enlarged to ${paper.x}x${paper.y} mm to fit the circuit`, 'schematic placement');
        }
        const placement: Placement = placementOffset(
            source,
            assembly,
            retained.filter((item) => !removedServices.has(item)),
            removed,
            fullPhysicalRebuild,
            paper,
        );
        if (placement.warning) warn(placement.warning, 'schematic placement');
        placement.canon = serverCoordinateClusters(assembly);
        const serverShapePoints = new Map<string, Point>();
        const serverShapeEnds = new Map<string, Point>();
        for (const edge of assembly.edges) {
            for (const section of edge.sections || []) {
                if (section.incomingShape) {
                    serverShapePoints.set(section.incomingShape, serverPoint(section.startPoint, placement));
                    serverShapeEnds.set(section.incomingShape, section.startPoint);
                }
                if (section.outgoingShape) {
                    serverShapePoints.set(section.outgoingShape, serverPoint(section.endPoint, placement));
                    serverShapeEnds.set(section.outgoingShape, section.endPoint);
                }
            }
        }

        const nativeDefinitions = new Map<string, SExpression[]>();
        const embeddedAssets = new Map<string, EmbeddedSymbol>();
        const representativeDesignators = new Map<string, string>();
        for (const component of input.components) {
            if (component.part_uuid) representativeDesignators.set(component.part_uuid, component.designator);
        }
        const edgeLabels: { signal: string; point: Point; segments: RoutedSegment[]; port?: boolean }[] = [];
        for (const component of assembly.components) {
            if (component.part_uuid) representativeDesignators.set(component.part_uuid, component.designator);
        }
        for (const [partUuid, asset] of realAssets) {
            try {
                const normalized = normalizedComponentSymbol(
                    asset.symbol,
                    representativeDesignators.get(partUuid) || 'U',
                    'kicad-copilot',
                    `${asset.product_code}_`,
                );
                const embedded = embeddedLibrarySymbol(normalized, 'kicad-copilot', version);
                embeddedAssets.set(partUuid, embedded);
                definitions.set(embedded.id, embedded);
            } catch (error) {
                report(error, `symbol preparation failed (${representativeDesignators.get(partUuid) || partUuid})`);
            }
        }
        const objects: string[] = [];
        const alignments: (AnchorAlignment & { designator: string; exact: boolean; insets: Record<'left' | 'right' | 'top' | 'bottom', number> })[] = [];
        // Pins of symbols anchored from the EDA origin: their server edges get a straight lead to the virtual endpoint.
        const exactShapes = new Set<string>();
        const edaPins = new Map<string, Map<string, Point> | undefined>();
        for (const partUuid of embeddedAssets.keys()) edaPins.set(partUuid, await edaSymbolPins(partUuid));
        const placed: PlacedComponent[] = [];
        const sheetLeads: RoutedSegment[] = [];
        const edgePins = new Map(existingPinPoints);
        const edgeSignals = new Map<string, string>();
        // Net-name ports of the server: the label belongs on the end of the wire, so a short
        // perpendicular dogleg to the port's flag point is dropped (see portTrims).
        const portShapes = new Set<string>();
        const portTrims = new Map<string, Point>();
        // Where the backend put each net port and which way its flag points (used only as a hint for stubs).
        const portPlaces = new Map<string, { point: Point; angle: number }>();
        const portUse = new Map<string, number>();
        // A port's lead may only be dropped where it hangs off a dead end: never at a bend that other
        // edges of the net share (a bus corner), where the lead is the way to the port.
        const vertexEdges = new Map<string, Set<string>>();
        for (const [edgeIndex, edge] of assembly.edges.entries()) for (const section of edge.sections || []) {
            for (const raw of [section.startPoint, ...(section.bendPoints || []), section.endPoint]) {
                const key = pointKey(serverPoint(raw, placement));
                vertexEdges.set(key, (vertexEdges.get(key) ?? new Set()).add(String(edgeIndex)));
            }
        }
        for (const edge of assembly.edges) for (const section of edge.sections || []) {
            for (const shape of [section.incomingShape, section.outgoingShape]) {
                if (shape) portUse.set(shape, (portUse.get(shape) ?? 0) + 1);
            }
        }

        for (const component of input.components) {
            for (const pin of component.pins) {
                const signal = pin.signal_name.trim();
                if (signal) edgeSignals.set(`${baseDesignator(component.designator)}_pin_${pin.pin_number}`, signal);
            }
        }

        for (const component of assembly.components) {
            const objectCount = objects.length;
            try {
                const exact = component.designator;
                const primaryPin = component.pins[0]
                    ? `${exact}_pin_${component.pins[0].pin_number}`
                    : undefined;
                const shortAnchor = primaryPin ? serverShapePoints.get(primaryPin) : undefined;
                let anchor = (component.part_uuid === 'GND'
                    || component.part_uuid === 'VCC'
                    || component.value === 'unknown_shortsym'
                    || component.designator.includes('|'))
                    ? shortAnchor || componentAnchor(component, placement)
                    : componentAnchor(component, placement);
                const rotation = kicadRotation(component.pos.rotate || 0);
                const componentPins = new Map<string, Point>();
                const componentPinLabelAngles = new Map<string, number>();
                let kind: PlacedComponent['kind'];

                const localAsset = component.part_uuid ? localContext.assets.get(component.part_uuid) : undefined;
                if (localAsset) {
                    kind = 'real';
                    const original = removed.find(item => item.reference === exact);
                    const local = placeLocalSymbol(localAsset, component, anchor, path, localContext.rootPath,
                        parentInstancePaths, original ? parseSExpression(original.range.text) : undefined);
                    objects.push(local.text);
                    if (localAsset.kind === 'sheet') {
                        const node = parseSExpression(local.text), at = position(node), size = position(node, 'size');
                        sheetBodies.set(exact, { left: at.x, top: at.y, right: at.x + size.x, bottom: at.y + size.y });
                    }
                    for (const lead of local.leads) sheetLeads.push({ start: lead.start, end: lead.end,
                        signal: component.pins.find(p => String(p.pin_number) === lead.number)?.signal_name });
                    for (const [number, point] of local.pins) componentPins.set(number, point);
                    for (const [number, angle] of local.pinLabelAngles) componentPinLabelAngles.set(number, angle);
                    if (local.library) nativeDefinitions.set(atom(local.library[1])!, local.library);
                } else if (component.part_uuid === 'GND' || component.part_uuid === 'VCC'
                    || component.value === 'unknown_shortsym' || component.designator.includes('|')) {
                    kind = 'port';
                    const signal = component.pins.find(p => p.signal_name)?.signal_name;
                    if (!signal) throw new Error(`port signal missing: ${exact}`);
                    edgeLabels.push({ signal, point: anchor, segments: [], port: true });
                    if (labelClass(signal) === 'text') for (const pin of component.pins) portShapes.add(`${exact}_pin_${pin.pin_number}`);
                    for (const pin of component.pins) componentPins.set(String(pin.pin_number), anchor);
                } else {
                    kind = 'real';
                    if (!component.part_uuid) throw new Error(`part_uuid missing: ${component.designator}`);
                    const converted = realAssets.get(component.part_uuid) as ConvertedComponent | undefined;
                    const embedded = embeddedAssets.get(component.part_uuid);
                    if (!converted || !embedded) throw new Error(`component conversion missing: ${component.designator}`);
                    // The EDA origin of the converted symbol goes to the backend's pos + center; the lead from each
                    // pin to the backend's virtual endpoint is added when the edge is routed.
                    const requested = new Set(component.pins.map((pin) => String(pin.pin_number)));
                    const endpoints = new Map<string, Point>();
                    for (const number of requested) {
                        const end = serverShapeEnds.get(`${exact}_pin_${number}`);
                        if (end) endpoints.set(number, end);
                    }
                    const symbolPins = [...uniquePins(embedded.pins).values()].filter((pin) => requested.has(pin.number));
                    const eda = edaPins.get(component.part_uuid);
                    const shift = eda ? symbolOriginShift([...uniquePins(embedded.pins).values()], eda) : undefined;
                    let alignment: AnchorAlignment | undefined;
                    if (shift) {
                        // Pins off the 5-unit grid can land half a cell from their snapped endpoint: try the
                        // neighbouring cells and keep the anchor with the fewest residuals.
                        const base = originAnchor({ component, shift, rotation, mirror: Boolean(component.pos.mirror), placement });
                        let check = checkLeads({ component, pins: symbolPins, anchor: base, rotation, mirror: Boolean(component.pos.mirror), endpoints, placement });
                        anchor = base;
                        if (check.residuals.length) {
                            for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]]) {
                                const candidate = { x: rounded(base.x + dx * GRID_MM), y: rounded(base.y + dy * GRID_MM) };
                                const trial = checkLeads({ component, pins: symbolPins, anchor: candidate, rotation, mirror: Boolean(component.pos.mirror), endpoints, placement });
                                if (trial.residuals.length < check.residuals.length) { check = trial; anchor = candidate; }
                                if (!check.residuals.length) break;
                            }
                        }
                        const inset = (name: 'left' | 'right' | 'top' | 'bottom') => (check.insets[name] ?? 2.54);
                        alignments.push({
                            designator: exact, anchor, padding: 0, matched: endpoints.size - check.residuals.length, total: endpoints.size,
                            baselineMatched: 0, residuals: check.residuals, exact: true, insets: { left: inset('left'), right: inset('right'), top: inset('top'), bottom: inset('bottom') },
                        });
                        if (!check.residuals.length) for (const number of endpoints.keys()) exactShapes.add(`${exact}_pin_${number}`);
                    } else {
                        // No EDA symbol to compare with: infer the anchor from the backend's endpoints instead.
                        alignment = alignSymbolAnchor({
                            component,
                            pins: symbolPins,
                            endpoints,
                            rotation,
                            mirror: Boolean(component.pos.mirror),
                            placement,
                            pinCount: librarySymbolUnitPinCount(embedded.symbol, unitNumber(component)),
                        });
                        if (alignment) {
                            anchor = alignment.anchor;
                            alignments.push({ designator: exact, ...alignment, exact: false, insets: { left: alignment.padding * SERVER_UNIT_MM, right: alignment.padding * SERVER_UNIT_MM, top: alignment.padding * SERVER_UNIT_MM, bottom: alignment.padding * SERVER_UNIT_MM } });
                        }
                    }
                    const instance = parseSExpression(symbolInstance({
                        embedded,
                        component,
                        anchor,
                        projectName,
                        documentUuid,
                        rotation,
                    }));
                    const original = removed.find(item => item.reference === exact);
                    if (original && inputByDesignator.get(exact)?.part_uuid === component.part_uuid) {
                        const previous = parseSExpression(original.range.text);
                        for (const head of ['uuid', 'instances']) {
                            const saved = findChild(previous, head), current = findChild(instance, head);
                            if (saved && current) instance[instance.indexOf(current)] = saved;
                            else if (saved) instance.push(saved);
                        }
                    }
                    objects.push(printSExpression(instance));
                    const requestedPins = new Set(component.pins.map((pin) => String(pin.pin_number)));
                    for (const pin of uniquePins(embedded.pins).values()) {
                        if (!requestedPins.has(pin.number)) continue;
                        componentPins.set(
                            pin.number,
                            transformedPin(pin, anchor, rotation, Boolean(component.pos.mirror)),
                        );
                        componentPinLabelAngles.set(
                            pin.number,
                            transformedPinLabelAngle(pin, rotation, Boolean(component.pos.mirror)),
                        );
                    }
                }

                const placedComponent = {
                    source: component,
                    anchor,
                    pins: componentPins,
                    kind,
                };
                placed.push(placedComponent);
                const base = baseDesignator(exact);
                ownerAnchors.set(exact, anchor);
                ownerAnchors.set(base, anchor);
                ownerPins.set(exact, [...componentPins.values()]);
                if (!ownerPins.has(base)) ownerPins.set(base, [...componentPins.values()]);
                for (const [pin, point] of componentPins) {
                    const exactShape = `${exact}_pin_${pin}`;
                    const baseShape = `${base}_pin_${pin}`;
                    edgePins.set(exactShape, point);
                    pinOwners.set(exactShape, anchor);
                    const labelAngle = componentPinLabelAngles.get(pin);
                    if (labelAngle !== undefined) pinLabelAngles.set(exactShape, labelAngle);
                    if (!edgePins.has(baseShape)) edgePins.set(baseShape, point);
                    if (!pinOwners.has(baseShape)) pinOwners.set(baseShape, anchor);
                    if (labelAngle !== undefined && !pinLabelAngles.has(baseShape)) {
                        pinLabelAngles.set(baseShape, labelAngle);
                    }
                }
                for (const pin of component.pins) {
                    const signal = pin.signal_name.trim();
                    if (!signal) continue;
                    edgeSignals.set(`${exact}_pin_${pin.pin_number}`, signal);
                    if (!edgeSignals.has(`${base}_pin_${pin.pin_number}`)) {
                        edgeSignals.set(`${base}_pin_${pin.pin_number}`, signal);
                    }
                }
            } catch (error) {
                objects.length = objectCount;
                if (component.part_uuid && localContext.assets.has(component.part_uuid)) throw error;
                report(error, `component skipped (${component.designator})`);
            }
        }

        if (process.env.KICAD_COPILOT_ALIGN_DEBUG) {
            for (const item of alignments) console.error(`[align] ${item.designator} padding=${item.padding} matched=${item.matched}/${item.total} baseline=${item.baselineMatched} residuals=${JSON.stringify(item.residuals)}`);
        }
        // Reference/value text and sheet captions also occupy drawing space.
        const captionRects: Rect[] = [];
        const propertyRects: Rect[] = [];
        const physicalPinPoints = [...placed.filter(c => c.kind === 'real').flatMap(c => [...c.pins.values()]),
            ...retained.filter(c => !c.service).flatMap(c => [...c.pins.values()])];
        // Pin numbers extend outside the symbol body. Keep net text off them too.
        for (const point of physicalPinPoints) {
            captionRects.push({ left: point.x - 1.6, right: point.x + 1.6, top: point.y - 1.6, bottom: point.y + 1.6 });
        }
        for (const text of [...objects, ...retained.filter(c => !removedServices.has(c)).map(c => c.range.text)]) {
            const node = parseSExpression(text);
            for (const p of children(node, 'property')) {
                const fx = findChild(p, 'effects');
                if (!fx || scalar(p, 'hide') === 'yes' || scalar(fx, 'hide') === 'yes' || fx.some(item => atom(item) === 'hide')) continue;
                const font = findChild(fx, 'font'), size = font ? position(font, 'size') : { x: 1.27, y: 1.27 };
                const name = atom(p[2]) ?? '', caption = atom(p[1]) === 'Sheetfile' ? `File: ${name}` : name;
                const rotatedSymbol = listHead(node) === 'symbol' && Math.abs(Number(atom(findChild(node, 'at')?.[3]) ?? 0)) % 180 === 90;
                const vertical = (Math.abs(Number(atom(findChild(p, 'at')?.[3]) ?? 0)) % 180 === 90) !== rotatedSymbol;
                const w = caption.length * size.x * .8, h = size.y * 1.5, at = position(p);
                propertyRects.push({ left: at.x - (vertical ? h : w) / 2, right: at.x + (vertical ? h : w) / 2,
                    top: at.y - (vertical ? w : h) / 2, bottom: at.y + (vertical ? w : h) / 2 });
            }
        }
        captionRects.push(...propertyRects);
        const usedShapes = new Set<string>();
        const generatedSegments: RoutedSegment[] = [...sheetLeads];
        const requestedJunctions: Point[] = [];
        // A symbol whose converted pins mostly miss the backend's pin positions (a different body size)
        // cannot use the server's routes: those pins get named connections instead of misplaced wires.
        const misplacedPins = new Set<string>();
        for (const item of alignments) {
            // Any pin more than one cell off the backend's pin cannot use the server's route for it.
            for (const residual of item.residuals) {
                if (Math.abs(residual.dx) > 2.54 + 1e-6 || Math.abs(residual.dy) > 2.54 + 1e-6) misplacedPins.add(`${item.designator}_pin_${residual.pin}`);
            }
        }
        for (const edge of assembly.edges) {
            if ([...edge.sources, ...edge.targets].some(shape => misplacedPins.has(shape))) continue;
            const edgeSignal = [...edge.sources, ...edge.targets].map(shape => edgeSignals.get(shape)).find(Boolean);
            const segmentStart = generatedSegments.length;
            let edgeApplied = false;
            let edgeLabel: { signal: string; point: Point } | undefined;
            for (const section of edge.sections || []) {
                const serverStart = serverPoint(section.startPoint, placement);
                const serverEnd = serverPoint(section.endPoint, placement);
                const resolvedStart = section.incomingShape
                    ? edgePins.get(section.incomingShape)
                    : undefined;
                const resolvedEnd = section.outgoingShape
                    ? edgePins.get(section.outgoingShape)
                    : undefined;
                if (section.incomingShape && !resolvedStart) {
                    report(`pin not found: ${section.incomingShape}`, `edge ${section.id}`);
                }
                if (section.outgoingShape && !resolvedEnd) {
                    report(`pin not found: ${section.outgoingShape}`, `edge ${section.id}`);
                }
                const start = resolvedStart || serverStart;
                const end = resolvedEnd || serverEnd;

                const sectionSignals = new Set([
                    section.incomingShape ? edgeSignals.get(section.incomingShape) : undefined,
                    section.outgoingShape ? edgeSignals.get(section.outgoingShape) : undefined,
                ].filter((signal): signal is string => Boolean(signal)));
                if (sectionSignals.size > 1) {
                    // EasyEDA still draws the server edge and reports the inconsistent metadata.
                    report(
                        `conflicting edge signals: ${[...sectionSignals].join(', ')}`,
                        `edge ${section.id} uses its first endpoint signal`,
                    );
                }
                const signal = (section.incomingShape && edgeSignals.get(section.incomingShape))
                    || (section.outgoingShape && edgeSignals.get(section.outgoingShape)) || edgeSignal;
                try {
                    // Exact pins keep the backend's route as it is, with a straight lead from each real pin to the
                    // backend's virtual endpoint; anything else is corrected to the real pin as before.
                    const exactEnd = (shape: string | undefined, resolved: Point | undefined, server: Point) =>
                        !shape || !resolved || exactShapes.has(shape) || pointKey(resolved) === pointKey(server);
                    const exactRoute = exactEnd(section.incomingShape, resolvedStart, serverStart) && exactEnd(section.outgoingShape, resolvedEnd, serverEnd);
                    let points = withoutGridHooks(exactRoute
                        ? leadedSectionPoints(section, start, end, placement)
                        : routedSectionPoints(section, start, end, placement));
                    const trimPort = (shape: string | undefined, atStart: boolean) => {
                        if (!shape || !portShapes.has(shape) || portUse.get(shape) !== 1 || points.length < 3) return false;
                        const ordered = atStart ? [...points].reverse() : points;
                        const [a, b, c] = ordered.slice(-3);
                        const horizontalLeg = nearlyEqual(a.y, b.y), verticalLeg = nearlyEqual(a.x, b.x);
                        const turns = (horizontalLeg && nearlyEqual(b.x, c.x)) || (verticalLeg && nearlyEqual(b.y, c.y));
                        if (!turns || pointKey(a) === pointKey(b)) return false;
                        if ((vertexEdges.get(pointKey(b))?.size ?? 0) > 1) return false;
                        const kept = ordered.slice(0, -1);
                        points = atStart ? kept.reverse() : kept;
                        portTrims.set(pointKey(c), b);
                        return true;
                    };
                    for (const [shape, atStart] of [[section.outgoingShape, false], [section.incomingShape, true]] as const) {
                        if (!shape || !portShapes.has(shape) || points.length < 2) continue;
                        const ordered = atStart ? [...points].reverse() : points;
                        const anchor = ordered[ordered.length - 1];
                        portPlaces.set(pointKey(anchor), { point: anchor, angle: segmentAngle(ordered[ordered.length - 2], anchor) });
                    }
                    if (!trimPort(section.outgoingShape, false)) trimPort(section.incomingShape, true);
                    for (let index = 1; index < points.length; index += 1) {
                        const segment = { start: points[index - 1], end: points[index], signal };
                        if (pointKey(segment.start) === pointKey(segment.end)) continue;
                        generatedSegments.push(segment);
                        if (!edgeLabel && signal && signal.toUpperCase() !== 'NC') {
                            edgeLabel = { signal, point: segment.start };
                        }
                    }
                    if (section.incomingShape) usedShapes.add(section.incomingShape);
                    if (section.outgoingShape) usedShapes.add(section.outgoingShape);
                    edgeApplied = true;
                } catch (error) {
                    report(error, `edge ${section.id} skipped`);
                }
            }
            const junctionPoints = (edge as typeof edge & { junctionPoints?: Point[] }).junctionPoints;
            for (const point of edgeApplied ? junctionPoints || [] : []) {
                requestedJunctions.push(serverPoint(point, placement));
            }
            if (edgeApplied && edgeLabel) edgeLabels.push({ ...edgeLabel, segments: generatedSegments.slice(segmentStart) });
        }
        // Correcting server endpoints to retained KiCad pins can route through a
        // different retained net. Use the existing named-connection fallback there.
        const unsafeSignals = new Set<string | undefined>();
        for (const segment of generatedSegments) for (const wire of wirePlan.retained) {
            const existingSignal = localContext.page.groups.get(localContext.page.groupAt(wire.start));
            if (segment.signal && existingSignal === segment.signal) continue;
            if (perpendicularIntersection(segment, wire) || [segment.start, segment.end].some(p => pointTouchesWire(p, wire))
                || [wire.start, wire.end].some(p => pointOnSegment(p, segment.start, segment.end))) unsafeSignals.add(segment.signal);
        }
        // Snapping can make two nets' routes touch, overlap or end on each other: a short. The smaller net
        // loses its server route (its pins get named connections) rather than risk joining the nets.
        const routeSize = new Map<string | undefined, number>();
        for (const segment of generatedSegments) routeSize.set(segment.signal, (routeSize.get(segment.signal) ?? 0) + 1);
        const shorting = generatedSegments.filter(segment => segment.signal && !sheetLeads.includes(segment));
        for (let i = 0; i < shorting.length; i += 1) for (let j = i + 1; j < shorting.length; j += 1) {
            const [left, right] = [shorting[i], shorting[j]];
            if (left.signal === right.signal || unsafeSignals.has(left.signal) || unsafeSignals.has(right.signal)) continue;
            const touches = collinearSegmentsOverlap(left, right)
                || [left.start, left.end].some(point => pointOnSegment(point, right.start, right.end))
                || [right.start, right.end].some(point => pointOnSegment(point, left.start, left.end));
            if (touches) unsafeSignals.add((routeSize.get(left.signal) ?? 0) <= (routeSize.get(right.signal) ?? 0) ? left.signal : right.signal);
        }
        const unsafeMarkerPoints = new Set(namedMarkers.filter(m => unsafeSignals.has(m.signal)).map(m => pointKey(m.point)));
        for (let i = objects.length - 1; i >= 0; i--) {
            const node = parseSExpression(objects[i]);
            if (unsafeMarkerPoints.has(pointKey(position(node))) && (['label', 'global_label', 'hierarchical_label'].includes(listHead(node) ?? '')
                || (listHead(node) === 'symbol' && nativeProperty(node, 'Reference').startsWith('#')))) objects.splice(i, 1);
        }
        const normalizedSegments = normalizedNetSegments(generatedSegments.filter(s => sheetLeads.includes(s) || !unsafeSignals.has(s.signal)));
        for (const segment of normalizedSegments) objects.push(wireSegment(segment.start, segment.end));
        // One name per connected wire group. In particular, do not put a second
        // ground symbol on the component pin when the route already ends in one.
        const routeKey = (signal: string | undefined, point: Point) => `${signal}\u0000${pointKey(point)}`;
        const neighbors = new Map<string, Set<string>>();
        for (const segment of normalizedSegments) {
            const a = routeKey(segment.signal, segment.start), b = routeKey(segment.signal, segment.end);
            if (!neighbors.has(a)) neighbors.set(a, new Set());
            if (!neighbors.has(b)) neighbors.set(b, new Set());
            neighbors.get(a)!.add(b); neighbors.get(b)!.add(a);
        }
        const namedRoutes = new Set<string>();
        const markNamedRoute = ({ signal, point }: { signal: string; point: Point }) => {
            const pending = normalizedSegments.filter(s => s.signal === signal && pointOnSegment(point, s.start, s.end))
                .map(s => routeKey(signal, s.start));
            while (pending.length) {
                const key = pending.pop()!;
                if (namedRoutes.has(key)) continue;
                namedRoutes.add(key);
                pending.push(...neighbors.get(key) ?? []);
            }
        };
        namedMarkers.forEach(markNamedRoute);
        // Labels of server-routed nets. Local labels sit on the wire like the EasyEDA wire-port labels
        // (text over the wire, justified towards the pin); flag labels hang off a free wire end.
        // Labels of one symbol side are aligned on a common column or row.
        const pinInfoAt = (point: Point) => placed.some(c => c.kind === 'real' && [...c.pins.values()].some(pin => pointKey(pin) === pointKey(point)));
        const placesBySignal = new Map<string, { point: Point; angle: number }[]>();
        for (const item of edgeLabels) {
            const place = item.port && isLocalName(item.signal) ? portPlaces.get(pointKey(item.point)) : undefined;
            if (place) placesBySignal.set(item.signal, [...(placesBySignal.get(item.signal) ?? []), place]);
            if (place && process.env.KICAD_COPILOT_PORT_DEBUG) console.error(`[port] ${item.signal} ${place.point.x} ${place.point.y} ${place.angle}`);
        }
        for (const label of edgeLabels) label.point = portTrims.get(pointKey(label.point)) ?? label.point;
        // Routes that start at a pin are labelled for that pin (so one side's labels can share a column).
        const pinLed = (label: (typeof edgeLabels)[number]) => Number(labelClass(label.signal) === 'text' && pinInfoAt(label.point));
        edgeLabels.sort((a, b) => pinLed(b) - pinLed(a));
        // Nets that reach a server port leave the local wire piece.
        const portPoints = [...portTrims.keys(), ...edgeLabels.filter(item => item.segments.length === 0).map(item => pointKey(item.point))]
            .map(key => { const [x, y] = key.split(',').map(Number); return { x, y }; })
            .concat([...portTrims.values()]);
        const insetsByDesignator = new Map(alignments.map(item => [item.designator, item.insets]));
        const bodyRects = placed.filter(c => c.kind === 'real').map(c => {
            const box = sheetBodies.get(c.source.designator) ?? translated({
                left: c.source.pos.x * SERVER_UNIT_MM, right: (c.source.pos.x + c.source.pos.width) * SERVER_UNIT_MM,
                top: c.source.pos.y * SERVER_UNIT_MM, bottom: (c.source.pos.y + c.source.pos.height) * SERVER_UNIT_MM,
            }, placement.offset);
            const inset = insetsByDesignator.get(c.source.designator);
            // Only the symbol body counts: the reserved leads are free routing space.
            return sheetBodies.has(c.source.designator) || !inset ? (sheetBodies.get(c.source.designator) ?? translated(box, { x: 0, y: 0 }, -2.54))
                : { left: box.left + inset.left, right: box.right - inset.right, top: box.top + inset.top, bottom: box.bottom - inset.bottom };
        });
        const bodyOwners = placed.filter(c => c.kind === 'real').map(c => c.source.designator);
        const pinInfo = new Map<string, { designator: string; angle: number }>();
        for (const item of placed) {
            if (item.kind !== 'real') continue;
            for (const [number, point] of item.pins) {
                pinInfo.set(pointKey(point), {
                    designator: item.source.designator,
                    angle: canonicalDirectionAngle(pinLabelAngles.get(`${item.source.designator}_pin_${number}`) ?? outwardLabelAngle(point, item.anchor)),
                });
            }
        }
        type LabelOption = { port?: boolean; point: Point; angle: number; rank: number; cost: number; axis: 'h' | 'v'; coord: number; stub?: RoutedSegment; unique?: string; join?: Point };
        type PendingLabel = { label: (typeof edgeLabels)[number]; segments: RoutedSegment[]; owner: Point; elsewhere: boolean; singlePin: boolean };
        const labelGroups = new Map<string, PendingLabel[]>();
        const claimedRoutes = new Set<string>();
        for (const label of edgeLabels) {
            if (unsafeSignals.has(label.signal)) continue;
            if (namedRoutes.has(routeKey(label.signal, label.point)) || claimedRoutes.has(routeKey(label.signal, label.point))) continue;
            const connected = new Set<string>();
            const pending = [routeKey(label.signal, label.point)];
            while (pending.length) {
                const key = pending.pop()!;
                if (connected.has(key)) continue;
                connected.add(key);
                pending.push(...neighbors.get(key) ?? []);
            }
            connected.forEach(key => claimedRoutes.add(key));
            const segments = normalizedSegments.filter(s => connected.has(routeKey(s.signal, s.start)));
            // A port whose edge was skipped has no wire: it is dropped, and its pin gets one standard stub.
            if (label.port && !segments.some(s => pointOnSegment(label.point, s.start, s.end))) continue;
            // The label is never omitted: it carries the net name, and the net may be used elsewhere
            // (other pins, hierarchy, other sheets) where only the name connects it.
            // The pin that owns the label: the route starts at it, or (for a server port) ends at it.
            let owner = label.point;
            if (labelClass(label.signal) === 'text' && !pinInfo.has(pointKey(owner))) {
                const ends = new Map<string, Point>();
                for (const segment of segments) for (const end of [segment.start, segment.end]) {
                    if (pinInfo.has(pointKey(end))) ends.set(pointKey(end), end);
                }
                if (ends.size === 1) owner = [...ends.values()][0];
            }
            const ref = parseSignal(label.signal);
            const carriers = [...new Map([...edgePins].filter(([shape]) => edgeSignals.get(shape) === label.signal)
                .map(([, point]) => [pointKey(point), point])).values()];
            const onRoute = (point: Point) => segments.some(s => pointOnSegment(point, s.start, s.end));
            // The net appears elsewhere when it is not purely local to this wire group: another pin, a
            // second label of the same name, or a scope that leaves the sheet.
            const elsewhere = !(ref.kind === 'local' && ref.sheet === localContext.page.scope)
                || localContext.page.labels.some(l => l.name === ref.name)
                || carriers.some(point => !onRoute(point))
                || portPoints.some(onRoute);
            const routePins = new Set(segments.flatMap(s => [s.start, s.end]).filter(point => pinInfo.has(pointKey(point))).map(pointKey));
            const singlePin = routePins.size === 1 && !segments.some(s => placed.some(c => c.kind === 'real' && c.source.designator !== (pinInfo.get([...routePins][0])?.designator)
                && [...c.pins.values()].some(pin => pointOnSegment(pin, s.start, s.end))));
            // A net named only here could go unlabelled in principle, but the tool verifies every pin's
            // net name against the request, so it keeps its label (on its own stub).
            const info = labelClass(label.signal) === 'text' ? pinInfo.get(pointKey(owner)) : undefined;
            const key = info ? `${info.designator}\u0000${info.angle}` : `solo\u0000${labelGroups.size}`;
            labelGroups.set(key, [...(labelGroups.get(key) ?? []), { label, segments, owner, elsewhere, singlePin }]);
        }
        // The backend's own port flags of local nets: the label belongs at the port's pin point, facing
        // away from the wire that arrives there.
        const isHorizontal = (s: RoutedSegment) => nearlyEqual(s.start.y, s.end.y);
        const labelOptions = ({ label, segments, owner, elsewhere }: PendingLabel): LabelOption[] => {
            const kind = labelClass(label.signal);
            const ref = parseSignal(label.signal);
            const local = kind === 'text' && (ref.kind === 'local' || (ref.kind === 'hier' && ref.sheet !== localContext.page.scope));
            const degree = new Map<string, number>();
            for (const s of segments) for (const p of [s.start, s.end]) degree.set(pointKey(p), (degree.get(pointKey(p)) ?? 0) + 1);
            const pinKeys = new Set(physicalPinPoints.map(pointKey));
            const free = (end: Point) => degree.get(pointKey(end)) === 1 && !pinKeys.has(pointKey(end));
            const cost = (point: Point, angle: number, host?: RoutedSegment, stubFrom?: Point) => {
                const rect = labelRect(label.signal, point, angle);
                const inner = translated(rect, { x: 0, y: 0 }, -.25);
                // Reference and value texts are placed afterwards around the labels (layoutSymbolFields), so only pin-number
                // boxes count; the box of the label's own pin is where its wire ends, and text over that wire may reach it.
                const ownPinBox = (r: Rect) => owner.x >= r.left - 1e-6 && owner.x <= r.right + 1e-6 && owner.y >= r.top - 1e-6 && owner.y <= r.bottom + 1e-6 && r.right - r.left < 4 && r.bottom - r.top < 4;
                const ownerPart = pinInfo.get(pointKey(owner))?.designator;
                // Text lying over the wire of its own pin may come close to that part's body.
                const bodies = host ? bodyRects.filter((_, index) => bodyOwners[index] !== ownerPart) : bodyRects;
                let total = [...labelRects, ...captionRects.filter(r => !ownPinBox(r) && !propertyRects.includes(r)), ...bodies].filter(r => intersects(inner, r)).length
                    + normalizedSegments.filter(s => s !== host && intersects(rect, {
                        left: Math.min(s.start.x, s.end.x) - .1, right: Math.max(s.start.x, s.end.x) + .1,
                        top: Math.min(s.start.y, s.end.y) - .1, bottom: Math.max(s.start.y, s.end.y) + .1,
                    })).length;
                if (stubFrom) {
                    // The stub from the pin to the label must not cross another net's wire.
                    const stub = { start: stubFrom, end: point };
                    total += normalizedSegments.filter(s => s.signal !== label.signal
                        && (perpendicularIntersection(stub, s) || collinearSegmentsOverlap(stub, s))).length;
                }
                if (host && local) {
                    // Text over the wire must not run past a bend or a pin; past a free end is fine.
                    const horizontalHost = isHorizontal(host);
                    const [from, to] = horizontalHost ? [rect.left, rect.right] : [rect.top, rect.bottom];
                    const lowEnd = (horizontalHost ? host.start.x < host.end.x : host.start.y < host.end.y) ? host.start : host.end;
                    const highEnd = lowEnd === host.start ? host.end : host.start;
                    const [low, high] = horizontalHost ? [lowEnd.x, highEnd.x] : [lowEnd.y, highEnd.y];
                    if (from < low - .05 && !free(lowEnd)) total += 1;
                    if (to > high + .05 && !free(highEnd)) total += 1;
                    // Text facing a free end from an interior anchor would sit over the tail that is trimmed away.
                    const facing = directionVector(angle);
                    const facingEnd = horizontalHost ? (facing.x > 0 ? highEnd : lowEnd) : (facing.y > 0 ? highEnd : lowEnd);
                    if (free(facingEnd) && pointKey(facingEnd) !== pointKey(point)) total += 1;
                }
                return total;
            };
            const options: LabelOption[] = [];
            const add = (point: Point, angle: number, rank: number, host?: RoutedSegment, stubFrom?: Point) => {
                const normalized = canonicalDirectionAngle(angle);
                options.push({
                    point, angle: normalized, rank, cost: cost(point, normalized, host, stubFrom),
                    axis: host && !isHorizontal(host) ? 'v' : 'h',
                    coord: host && !isHorizontal(host) ? point.y : point.x,
                });
            };
            const distance = (point: Point) => Math.abs(point.x - owner.x) + Math.abs(point.y - owner.y);
            if (kind !== 'text') {
                if (!label.port) {
                    // A power net without a backend port: a glyph at a free wire end, else the pins get stubs.
                    for (const segment of segments) for (const [end, otherEnd] of [[segment.start, segment.end], [segment.end, segment.start]] as const) {
                        if (free(end)) add(end, segmentAngle(otherEnd, end), distance(end) / 100);
                    }
                    return options.sort((a, b) => a.cost - b.cost || a.rank - b.rank);
                }
                // Power symbols stay at the server's flag point; the glyph faces away from the wire.
                const incident = segments.find(s => pointKey(s.start) === pointKey(label.point) || pointKey(s.end) === pointKey(label.point));
                const other = incident && (pointKey(incident.start) === pointKey(label.point) ? incident.end : incident.start);
                add(label.point, other ? segmentAngle(other, label.point) : 0, 0);
                return options;
            }
            for (const segment of segments) {
                const length = Math.hypot(segment.end.x - segment.start.x, segment.end.y - segment.start.y);
                if (length < GRID_MM - 1e-6) continue;
                const forward = segmentAngle(segment.start, segment.end);
                const unit = directionVector(forward);
                const atPin = pointKey(segment.start) === pointKey(owner) || pointKey(segment.end) === pointKey(owner);
                const interior = (step: number) => ({
                    x: snapped(segment.start.x + unit.x * step * GRID_MM),
                    y: snapped(segment.start.y + unit.y * step * GRID_MM),
                });
                if (local) {
                    if (atPin) {
                        // EasyEDA wire-port label: anchored at the pin's own stub, at its free end, text running
                        // back along the wire to the pin (a stub too short for the text flips it outwards).
                        const [pinEnd, farEnd] = pointKey(segment.end) === pointKey(owner)
                            ? [segment.end, segment.start] : [segment.start, segment.end];
                        const away = segmentAngle(pinEnd, farEnd);
                        if (free(farEnd)) {
                            add(farEnd, away + 180, 0, segment, pinEnd);
                            add(farEnd, away, 0.5, segment, pinEnd);
                        }
                    }
                    // A net used elsewhere gets its own short stub branching off the wire (junction on the
                    // main wire, label at the stub's free end), never text lying over the wire.
                    const chars = Array.from(labelName(label.signal) ?? '').length;
                    const minimum = portStubMinLength(chars);
                    // The backend's port only gives the place: attach near it, facing its way when that side is free.
                    const places = placesBySignal.get(label.signal) ?? [];
                    const stubRank = (join: Point, side: number, reach: number) => places.length
                        ? Math.min(...places.map(place => Math.hypot(join.x - place.point.x, join.y - place.point.y) / 10
                            + (canonicalDirectionAngle(side) === place.angle ? 0 : 0.05))) + reach / 1000
                        : reach / 100 + distance(join) / 200;
                    for (let step = 1; step * GRID_MM < length - 1e-6; step += 1) {
                        const join = interior(step);
                        if (physicalPinPoints.some(pin => Math.hypot(pin.x - join.x, pin.y - join.y) < 2.54 - 1e-6)) continue;
                        for (const side of [forward + 90, forward + 270]) {
                            const vector = directionVector(side);
                            for (const extra of [0, 2.54, 5.08]) {
                                const reach = minimum + extra;
                                const end = { x: snapped(join.x + vector.x * reach), y: snapped(join.y + vector.y * reach) };
                                const stub = { start: join, end, signal: label.signal };
                                const blocked = normalizedSegments.some(other => other !== segment
                                    && (perpendicularIntersection(stub, other) || collinearSegmentsOverlap(stub, other) || pointOnSegment(end, other.start, other.end)))
                                    || normalizedSegments.some(other => other !== segment && isHorizontal(other) === isHorizontal(stub)
                                        && (isHorizontal(stub) ? Math.abs(other.start.y - stub.start.y) : Math.abs(other.start.x - stub.start.x)) < 2.54 - 1e-6
                                        && collinearSegmentsOverlap(isHorizontal(stub)
                                            ? { start: { x: stub.start.x, y: other.start.y }, end: { x: stub.end.x, y: other.start.y } }
                                            : { start: { x: other.start.x, y: stub.start.y }, end: { x: other.start.x, y: stub.end.y } }, other))
                                    || physicalPinPoints.some(pin => pointOnSegment(pin, join, end))
                                    || bodyRects.some(rect => intersects(rect, { left: Math.min(join.x, end.x), right: Math.max(join.x, end.x), top: Math.min(join.y, end.y), bottom: Math.max(join.y, end.y) }));
                                if (blocked) continue;
                                const angle = canonicalDirectionAngle(segmentAngle(end, join));
                                options.push({
                                    point: end, angle, rank: (elsewhere ? 3 : 8) + stubRank(join, side, reach),
                                    cost: cost(end, angle), axis: isHorizontal(stub) ? 'h' : 'v', coord: 0,
                                    stub, join, unique: `branch${options.length}`,
                                });
                                break;
                            }
                        }
                    }
                    // Collinear stubs: continue a wire beyond one of its ends (a corner, a junction, or the free end
                    // of the pin's own lead, which is lengthened until the text fits over it).
                    for (const [vertex, back] of [[segment.start, segment.end], [segment.end, segment.start]] as const) {
                        if (pinKeys.has(pointKey(vertex))) continue;
                        const isFree = free(vertex);
                        const lead = isFree && atPin;
                        const outwards = segmentAngle(back, vertex);
                        const vector = directionVector(outwards);
                        const needed = lead ? Math.max(0, Math.ceil((chars * LOCAL_TEXT_CHAR_MM + GRID_MM - length) / GRID_MM) * GRID_MM) : minimum;
                        if (lead && needed <= 0) continue;
                        for (const extra of [0, 2.54, 5.08]) {
                            const reach = needed + extra;
                            const end = { x: snapped(vertex.x + vector.x * reach), y: snapped(vertex.y + vector.y * reach) };
                            const stub = { start: vertex, end, signal: label.signal };
                            const crossesAway = (other: RoutedSegment) => {
                                const crossing = perpendicularIntersection(stub, other);
                                return Boolean(crossing) && pointKey(crossing!) !== pointKey(vertex);
                            };
                            const blocked = normalizedSegments.some(other => other !== segment
                                    && (collinearSegmentsOverlap(stub, other) || pointOnSegment(end, other.start, other.end) || crossesAway(other)))
                                || physicalPinPoints.some(pin => pointOnSegment(pin, vertex, end))
                                || bodyRects.some(rect => intersects(rect, { left: Math.min(vertex.x, end.x), right: Math.max(vertex.x, end.x), top: Math.min(vertex.y, end.y), bottom: Math.max(vertex.y, end.y) }));
                            if (blocked) continue;
                            const angle = canonicalDirectionAngle(segmentAngle(end, vertex));
                            options.push({
                                point: end, angle, rank: lead ? 0.3 + reach / 1000 : (elsewhere ? 2.7 : 7.7) + stubRank(vertex, outwards, reach),
                                cost: cost(end, angle, lead ? segment : undefined), axis: isHorizontal(stub) ? 'h' : 'v', coord: 0,
                                stub, join: vertex, unique: `line${options.length}`,
                            });
                            break;
                        }
                    }
                    // A net wired locally and named nowhere else keeps its label on the wire itself (no stub);
                    // otherwise this is only the last resort when no stub fits.
                    for (let step = 1; step * GRID_MM < length - 1e-6; step += 1) {
                        const point = interior(step);
                        for (const angle of [forward, forward + 180]) add(point, angle, (elsewhere ? 100 : 1) + distance(point) / 100, segment);
                    }
                } else {
                    // Flag labels hang off a free wire end, pointing away from the wire.
                    for (const [end, away] of [[segment.start, forward + 180], [segment.end, forward]] as const) {
                        if (free(end)) add(end, away, distance(end) / 100, undefined, atPin ? owner : undefined);
                    }
                    for (let step = 1; step * GRID_MM < length - 1e-6; step += 1) {
                        const point = interior(step);
                        for (const angle of [forward + 90, forward + 270]) add(point, angle, 2 + distance(point) / 100);
                        // Anywhere on a dead-end tail: the wire beyond the flag is dropped, so flags of
                        // one side can share a column whatever the server's flag positions were.
                        for (const [angle, end] of [[forward, segment.end], [forward + 180, segment.start]] as const) {
                            if (free(end) && !atPin) add(point, angle, 1.5 + distance(point) / 100, segment);
                            else if (free(end) && atPin) add(point, angle, 0.2 + distance(point) / 100, segment, owner);
                        }
                    }
                }
            }
            // Keep labels off pin numbers, and off any other net's wire.
            // Close to a pin is allowed (one cell away) but ranked after anchors a clear 2.54 mm off.
            const nearPin = (option: LabelOption) => physicalPinPoints.some(pin => Math.hypot(pin.x - option.point.x, pin.y - option.point.y) < 2.54 - 1e-6);
            const result = options.filter(option => !physicalPinPoints.some(pin => Math.hypot(pin.x - option.point.x, pin.y - option.point.y) < GRID_MM - 1e-6)
                && !normalizedSegments.some(s => s.signal !== label.signal && pointOnSegment(option.point, s.start, s.end)))
                .map(option => nearPin(option) ? { ...option, rank: option.rank + 0.5 } : option);
            return result.sort((a, b) => Number(a.rank >= 100) - Number(b.rank >= 100) || a.cost - b.cost || a.rank - b.rank);
        };
        const sideColumns = new Map<string, { axis: 'h' | 'v'; coord: number }>();
        for (const [groupKey, group] of labelGroups) {
            const members = group.map(item => ({ item, options: labelOptions(item) }));
            let chosen: (LabelOption | undefined)[] | undefined;
            const fromPort = (entry: (typeof members)[number]) => Boolean(entry.options[0]?.port && entry.options[0].cost === 0);
            const aligned = members.filter(entry => !fromPort(entry));
            if (aligned.length > 1 && aligned.every(entry => entry.options.length)) {
                // One column (x) for labels on horizontal stubs, one row (y) for labels on vertical stubs.
                // Labels that sit at the backend's own port are fixed and take no part.
                const keyOf = (option: LabelOption) => option.unique ?? `${option.axis}\u0000${rounded(option.coord)}`;
                const shared = aligned.map(entry => new Map(entry.options.filter(option => option.cost === 0)
                    .reverse().map(option => [keyOf(option), option] as const)));
                const common = [...shared[0].keys()].filter(key => shared.every(map => map.has(key)))
                    .map(key => ({ key, rank: shared.reduce((sum, map) => sum + map.get(key)!.rank, 0) }))
                    .sort((a, b) => a.rank - b.rank)[0];
                if (common) chosen = members.map(entry => {
                    const position = aligned.indexOf(entry);
                    return position < 0 ? undefined : shared[position].get(common.key);
                });
            }
            let stubPlaced = false;
            for (const [index, entry] of members.entries()) {
                // A stub placed earlier in this side may now block this member's precomputed options.
                if (stubPlaced) entry.options = labelOptions(entry.item);
                const option = (stubPlaced ? undefined : chosen?.[index]) ?? entry.options[0];
                if (process.env.KICAD_COPILOT_ALIGN_DEBUG) {
                    console.error(`[label] ${entry.item.label.signal} options=${entry.options.length} best=${option ? `${option.point.x},${option.point.y}@${option.angle} cost=${option.cost}` : 'none'} segs=${entry.item.segments.length}`);
                    if (process.env.KICAD_COPILOT_OPT_DEBUG && entry.item.label.signal.includes(process.env.KICAD_COPILOT_OPT_DEBUG)) console.error(JSON.stringify(entry.options.slice(0, 8).map(o => [o.point.x, o.point.y, o.angle, o.rank, o.cost, Boolean(o.stub)])));
                }
                const { label } = entry.item;
                if ((!option || option.cost > 0) && entry.item.singlePin && labelClass(label.signal) === 'text') {
                    // No clean spot on the server's route to a lone pin: drop it and let the pin get an own
                    // stub from the connection planner, which avoids wires and other labels.
                    for (const segment of entry.item.segments) {
                        const forward = `(xy ${segment.start.x} ${segment.start.y}) (xy ${segment.end.x} ${segment.end.y})`;
                        const backward = `(xy ${segment.end.x} ${segment.end.y}) (xy ${segment.start.x} ${segment.start.y})`;
                        const at = objects.findIndex(text => text.startsWith('(wire') && (text.includes(forward) || text.includes(backward)));
                        if (at >= 0) objects.splice(at, 1);
                        const known = normalizedSegments.indexOf(segment);
                        if (known >= 0) normalizedSegments.splice(known, 1);
                    }
                    continue;
                }
                if (!option) continue;
                if (option.stub) {
                    stubPlaced = true;
                    objects.push(wireSegment(option.stub.start, option.stub.end));
                    normalizedSegments.push(option.stub);
                    const a = routeKey(option.stub.signal, option.stub.start), b = routeKey(option.stub.signal, option.stub.end);
                    neighbors.set(a, (neighbors.get(a) ?? new Set()).add(b));
                    neighbors.set(b, (neighbors.get(b) ?? new Set()).add(a));
                    markNamedRoute({ signal: label.signal, point: option.join! });
                    requestedJunctions.push(option.join!);
                }
                objects.push(await namedLabel(label.signal, option.point, option.angle));
                markNamedRoute({ signal: label.signal, point: option.point });
                if (!groupKey.startsWith('solo') && option.cost === 0 && !option.stub) sideColumns.set(groupKey, { axis: option.axis, coord: option.coord });
            }
        }

        const addedJunctions = new Set<string>();
        for (const point of [...requestedJunctions, ...calculatedJunctions(normalizedSegments)]) {
            if (wireDirectionsAtPoint(point, normalizedSegments) < 3) continue;
            // Never join two different nets: a junction where a foreign wire crosses would short them.
            if (new Set(normalizedSegments.filter(segment => pointOnSegment(point, segment.start, segment.end)).map(segment => netKey(segment.signal))).size > 1) continue;
            const key = pointKey(point);
            if (addedJunctions.has(key)) continue;
            addedJunctions.add(key);
            objects.push(junction(point));
        }

        const routingObstacles: RoutedSegment[] = [
            ...wirePlan.retained.map((wire) => ({ start: wire.start, end: wire.end })),
            ...normalizedSegments,
        ];
        const labelObstacles: (Rect & { owner: string })[] = [
            ...placed.filter(c => c.kind === 'real').map(c => ({ owner: c.source.designator, ...(sheetBodies.get(c.source.designator) ?? translated({
                left: c.source.pos.x * SERVER_UNIT_MM, top: c.source.pos.y * SERVER_UNIT_MM,
                right: (c.source.pos.x + c.source.pos.width) * SERVER_UNIT_MM,
                bottom: (c.source.pos.y + c.source.pos.height) * SERVER_UNIT_MM,
            }, placement.offset)) })),
            ...retained.filter(c => !c.service).map(c => {
                if (listHead(parseSExpression(c.range.text)) === 'sheet') {
                    const sheet = parseSExpression(c.range.text), size = position(sheet, 'size');
                    return { owner: c.reference, left: c.anchor.x, top: c.anchor.y, right: c.anchor.x + size.x, bottom: c.anchor.y + size.y };
                }
                return {
                owner: c.reference,
                left: Math.min(c.anchor.x, ...[...c.pins.values()].map(p => p.x)) - 1.27,
                right: Math.max(c.anchor.x, ...[...c.pins.values()].map(p => p.x)) + 1.27,
                top: Math.min(c.anchor.y, ...[...c.pins.values()].map(p => p.y)) - 1.27,
                bottom: Math.max(c.anchor.y, ...[...c.pins.values()].map(p => p.y)) + 1.27,
                };
            }),
        ].map(rect => ({ ...rect, ...translated(rect, { x: 0, y: 0 }, GRID_MM) }));
        const allPinPoints = [...new Map(
            [...edgePins.values()].map((point) => [pointKey(point), point]),
        ).values()];
        const connectionTerminals: Point[] = [
            ...namedMarkers.map(m => m.point),
            ...['label', 'global_label', 'hierarchical_label', 'junction'].flatMap(head => findLists(source, head)
                .filter(r => !edits.some(e => e.start === r.start && e.end === r.end && !e.text))
                .map(rangeAtPoint).filter((p): p is Point => Boolean(p))),
            ...[...addedJunctions].map(key => { const [x, y] = key.split(',').map(Number); return { x, y }; }),
        ];

        const connectionKeys = new Set<string>();
        const removedNoConnects = new Set<number>(
            edits.filter((edit) => edit.text === '').map((edit) => edit.start),
        );
        const removeNoConnectAt = (point: Point) => {
            for (const range of findLists(source, 'no_connect')) {
                const existing = rangeAtPoint(range);
                if (!existing || pointKey(existing) !== pointKey(point)) continue;
                if (removedNoConnects.has(range.start)) continue;
                edits.push({ start: range.start, end: range.end, text: '' });
                removedNoConnects.add(range.start);
            }
        };
        const pendingConnections: Array<{
            designator: string;
            pinNumber: string | number;
            signal: string;
        }> = [];
        const queueNamedConnection = (
            designator: string,
            pinNumber: string | number,
            signal: string,
        ) => {
            const base = baseDesignator(designator);
            const shape = `${base}_pin_${pinNumber}`;
            const exactShape = `${designator}_pin_${pinNumber}`;
            const resolvedShape = edgePins.has(exactShape) ? exactShape : shape;
            if (!edgePins.has(resolvedShape)) {
                report(`pin not found: ${shape}`, `connection skipped (${designator}.${pinNumber}, ${signal})`);
                return false;
            }
            const key = `${shape}\u0000${signal}`;
            if (connectionKeys.has(key)) return true;
            connectionKeys.add(key);
            pendingConnections.push({ designator, pinNumber, signal });
            return true;
        };
        const resolveConnection = (designator: string, pinNumber: string | number) => {
            const base = baseDesignator(designator);
            const shape = `${base}_pin_${pinNumber}`;
            const exactShape = `${designator}_pin_${pinNumber}`;
            const resolvedShape = edgePins.has(exactShape) ? exactShape : shape;
            const pin = edgePins.get(resolvedShape);
            if (!pin) throw new Error(`pin not found: ${shape}`);
            const owner = pinOwners.get(resolvedShape) || ownerAnchors.get(base) || pin;
            const ownerPinPoints = ownerPins.get(designator) || ownerPins.get(base) || [];
            const primaryAngle = canonicalDirectionAngle(pinLabelAngles.get(resolvedShape) ?? outwardLabelAngle(pin, owner));
            // Pins of one symbol side share a stub length so their labels line up in a column.
            return { pin, owner, ownerPinPoints, primaryAngle, group: `${designator}\u0000${primaryAngle}` };
        };
        const groupStubLengths = new Map<string, number>();
        const rememberGroupLength = (designator: string, pinNumber: string | number, signal: string) => {
            if (labelClass(signal) !== 'text') return;
            try {
                const { group } = resolveConnection(designator, pinNumber);
                const length = portStubMinLength(Array.from(labelName(signal) ?? '').length);
                groupStubLengths.set(group, Math.max(groupStubLengths.get(group) ?? 0, length));
            } catch { /* Placement reports the missing pin. */ }
        };
        type PlannedConnection = { segments: RoutedSegment[]; terminal: Point; terminalAngle: number; label: { point: Point; angle: number } };
        // A local label lies on its own stub: anchored at the free end, text running back along the wire
        // to the pin (EasyEDA wirePortLabel). A stub too short for the text flips it outwards.
        const stubLabel = (signal: string, from: Point, terminal: Point, terminalAngle: number) => {
            const ref = parseSignal(signal);
            const local = labelClass(signal) === 'text'
                && (ref.kind === 'local' || (ref.kind === 'hier' && ref.sheet !== localContext.page.scope));
            const length = Math.hypot(terminal.x - from.x, terminal.y - from.y);
            const chars = Array.from(labelName(signal) ?? '').length;
            if (!local || length < chars * LOCAL_TEXT_CHAR_MM + GRID_MM - 1e-6) return { point: terminal, angle: terminalAngle };
            return { point: terminal, angle: normalizeRotation(segmentAngle(from, terminal) + 180) };
        };
        const forcedLengths = new Map<string, number>();
        const forcedLevels = new Map<string, number[]>();
        // Planning has no side effects: callers pass the obstacles and terminals to respect.
        const planConnection = (
            designator: string,
            pinNumber: string | number,
            signal: string,
            preferReadableLengths: boolean,
            obstacles: RoutedSegment[],
            terminals: Point[],
            boxes: Rect[] = labelRects,
        ): PlannedConnection | undefined => {
            const { pin, owner, ownerPinPoints, primaryAngle, group } = resolveConnection(designator, pinNumber);
            const kind = labelClass(signal);
            const forced = forcedLengths.get(group);
            const preferred = groupStubLengths.get(group);
            const textChars = Array.from(labelName(signal) ?? '').length;
            const straightLengths = !preferReadableLengths ? [...CONNECTION_LENGTHS_MM]
                : kind === 'text' ? portStubLengths(textChars, preferred)
                    : [...new Set([...(preferred ? [preferred] : []), ...CONNECTION_LENGTHS_MM])];
            const angles = directionAngles(primaryAngle, ownerPinPoints.length || 10).filter(angle => {
                if (ownerPinPoints.length >= 3) return true;
                const vector = directionVector(angle);
                // Two-pin parts may turn sideways but never back into the part.
                return vector.x * (owner.x - pin.x) + vector.y * (owner.y - pin.y) <= 1e-6;
            });
            const sheetBody = sheetBodies.get(designator);
            const otherPins = allPinPoints.filter((point) => pointKey(point) !== pointKey(pin));
            const segmentRect = (s: RoutedSegment): Rect => ({ left: Math.min(s.start.x, s.end.x), right: Math.max(s.start.x, s.end.x),
                top: Math.min(s.start.y, s.end.y), bottom: Math.max(s.start.y, s.end.y) });
            // Power glyphs and their stems are never crossed or covered, at any level but the emergency one.
            const glyphAnchors = new Set(namedMarkers.filter(m => labelClass(m.signal) !== 'text').map(m => pointKey(m.point)));
            const stems = obstacles.filter(o => o.signal && !sameNet(o.signal, signal) && labelClass(o.signal) !== 'text'
                && (glyphAnchors.has(pointKey(o.start)) || glyphAnchors.has(pointKey(o.end))));
            // Net of a terminal point: a named marker there, else the single net of the wires through it; unknown blocks.
            const netAt = (point: Point): string | undefined => {
                const key = pointKey(point);
                const marker = namedMarkers.find(m => pointKey(m.point) === key);
                if (marker) return marker.signal;
                const nets = new Map<string | undefined, string>();
                for (const o of obstacles) if (o.signal && pointOnSegment(point, o.start, o.end)) nets.set(netKey(o.signal), o.signal);
                return nets.size === 1 && !nets.has(undefined) ? [...nets.values()][0] : undefined;
            };
            const attempt = (points: Point[], terminalAngle: number, level: number): PlannedConnection | undefined => {
                const strict = level >= 1;
                const terminal = points[points.length - 1];
                if (physicalPinPoints.some(other => Math.hypot(other.x - terminal.x, other.y - terminal.y) < 2.54 - 1e-6)) return undefined;
                if (points.some((point) => point.x < 0 || point.y < 0 || point.x > paper.x || point.y > paper.y)) return undefined;
                const label = stubLabel(signal, points[points.length - 2], terminal, terminalAngle);
                if (strict) {
                    const text = labelRect(signal, label.point, label.angle);
                    if (text.left < 5 || text.top < 5 || text.right > paper.x - 5 || text.bottom > paper.y - 5) return undefined;
                    // A power glyph and its value text must stay clear of wires, and wires of glyphs.
                    if (kind !== 'text' && obstacles.some((obstacle) => intersects(text, segmentRect(obstacle)))) return undefined;
                    // Label text must stay clear of other labels (a small tolerance for the glyph margins).
                    if (kind === 'text' && boxes.some(box => intersects(translated(text, { x: 0, y: 0 }, -.25), box))) return undefined;
                    // Label text must not sit on another net's wire either.
                    if (kind === 'text' && obstacles.some((obstacle) => !sameNet(obstacle.signal, signal) && intersects(text, segmentRect(obstacle)))) return undefined;
                }
                const segments = points.slice(1).flatMap((point, index): RoutedSegment[] => (
                    pointKey(points[index]) === pointKey(point) ? [] : [{ start: points[index], end: point, signal }]
                ));
                if (!segments.length) return undefined;
                if (level > -9) {
                    const text = labelRect(signal, label.point, label.angle);
                    if (powerGlyphRects.some(glyph => intersects(glyph, text) || segments.some(s => intersects(glyph, segmentRect(s))))) return undefined;
                    if (stems.some(stem => intersects(text, segmentRect(stem)) || segments.some(s => perpendicularIntersection(s, stem) || collinearSegmentsOverlap(s, stem)))) return undefined;
                }
                // Collisions only: another pin or terminal on the wire, a foreign net, a body.
                if (otherPins.some((point) => segments.some((segment) => pointOnSegment(point, segment.start, segment.end)))) return undefined;
                // Terminals and junctions of the same net may be run along or through; foreign or unknown ones block.
                if (terminals.some((point) => segments.some((segment) => pointOnSegment(point, segment.start, segment.end))
                    && !sameNet(netAt(point), signal))) return undefined;
                if (obstacles.some((obstacle) => !sameNet(obstacle.signal, signal)
                    && segments.some((segment) => segmentsConflict(segment, obstacle)))) return undefined;
                if (obstacles.some((obstacle) => pointOnSegment(terminal, obstacle.start, obstacle.end) && !sameNet(obstacle.signal, signal))) return undefined;
                if (strict && segments.some(s => powerGlyphRects.some(glyph => intersects(glyph, segmentRect(s))))) return undefined;
                // A clean stub never crosses another net's wire; crossing is a last resort.
                if (level >= 2 && obstacles.some(obstacle => !sameNet(obstacle.signal, signal)
                    && segments.some(segment => perpendicularIntersection(segment, obstacle)))) return undefined;
                if (level >= 0 && segments.some(s => labelObstacles.some(r => r.owner !== designator && intersects(segmentRect(s), r)))) return undefined;
                return { segments, terminal, terminalAngle, label };
            };
            if (forced !== undefined) {
                // The side's column is fixed: only the straight stub of exactly that length qualifies.
                for (const level of forcedLevels.get(group) ?? [2, 1]) for (const angle of angles) {
                    const vector = directionVector(angle);
                    const terminal = { x: snapped(pin.x + vector.x * forced), y: snapped(pin.y + vector.y * forced) };
                    const planned = attempt([pin, terminal], angle, level);
                    if (planned) return planned;
                }
                return undefined;
            }
            // A stub never crosses another net's wire when a clean alternative exists: a clean detour
            // beats a crossing straight stub. Very long stubs are the legacy last resort only.
            for (const [level, detour] of [[2, false], [2, true], [1, false], [1, true], [0, false], [0, true], [-1, false], [-1, true], [-2, false], [-9, false], [-9, true]] as const) {
                if (!detour) for (const angle of angles) {
                    const vector = directionVector(angle);
                    for (const length of straightLengths.filter(value => level <= -2 || value <= 40.64 + 1e-6)) {
                        const terminal = { x: snapped(pin.x + vector.x * length), y: snapped(pin.y + vector.y * length) };
                        const planned = attempt([pin, terminal], angle, level);
                        if (planned) return planned;
                    }
                }
                // Port offset: a second leg beside the stub, only when no straight stub is free.
                if (detour) for (const angle of angles) {
                    const vector = directionVector(angle);
                    for (const length of CONNECTION_LENGTHS_MM) {
                        const elbow = { x: snapped(pin.x + vector.x * length), y: snapped(pin.y + vector.y * length) };
                        const offsets = PORT_OFFSET_LENGTHS_MM.flatMap(step => [-step / 2, step / 2]);
                        if (sheetBody) {
                            // Fan bent leads outside the pin rows before using the gaps between ports.
                            const outside = (offset: number) => vector.x !== 0
                                ? elbow.y + offset < sheetBody.top - GRID_MM || elbow.y + offset > sheetBody.bottom + GRID_MM
                                : elbow.x + offset < sheetBody.left - GRID_MM || elbow.x + offset > sheetBody.right + GRID_MM;
                            offsets.sort((a, b) => Number(outside(b)) - Number(outside(a)));
                        }
                        for (const offset of offsets) {
                            for (const extension of [0, 5.08, 10.16, 20.32]) {
                                const turn = {
                                    x: snapped(elbow.x + (vector.y !== 0 ? offset : 0)),
                                    y: snapped(elbow.y + (vector.x !== 0 ? offset : 0)),
                                };
                                const terminal = { x: snapped(turn.x + vector.x * extension), y: snapped(turn.y + vector.y * extension) };
                                const terminalAngle = extension ? angle
                                    : vector.x !== 0 ? (offset < 0 ? 90 : 270) : (offset < 0 ? 180 : 0);
                                const planned = attempt([pin, elbow, turn, terminal], terminalAngle, level);
                                if (planned) return planned;
                            }
                        }
                    }
                }
            }
            return undefined;
        };
        const commitConnection = async (
            designator: string,
            pinNumber: string | number,
            signal: string,
            planned: PlannedConnection,
        ) => {
            removeNoConnectAt(resolveConnection(designator, pinNumber).pin);
            for (const segment of planned.segments) {
                objects.push(wireSegment(segment.start, segment.end));
                routingObstacles.push(segment);
            }
            connectionTerminals.push(planned.label.point);
            objects.push(await namedLabel(signal, planned.label.point, planned.label.angle));
        };
        const noPath = (designator: string, pinNumber: string | number, signal: string) =>
            new Error(`no free connection path: ${designator}.${pinNumber} (${signal})`);
        const addNamedConnection = async (
            designator: string,
            pinNumber: string | number,
            signal: string,
            _preferLabel: boolean,
        ) => {
            rememberGroupLength(designator, pinNumber, signal);
            const planned = planConnection(designator, pinNumber, signal, true, routingObstacles, connectionTerminals)
                ?? planConnection(designator, pinNumber, signal, false, routingObstacles, connectionTerminals);
            if (!planned) throw noPath(designator, pinNumber, signal);
            await commitConnection(designator, pinNumber, signal, planned);
        };
        const addPendingConnections = async () => {
            for (const connection of pendingConnections) {
                rememberGroupLength(connection.designator, connection.pinNumber, connection.signal);
            }
            // Plan the whole batch first; if any net fails, retry with the plain legacy
            // lengths so one long stub cannot block a neighbour.
            const planBatch = (preferReadableLengths: boolean) => {
                const obstacles = [...routingObstacles];
                const terminals = [...connectionTerminals];
                const boxes = [...labelRects];
                return pendingConnections.map((connection) => {
                    try {
                        const planned = planConnection(connection.designator, connection.pinNumber, connection.signal,
                            preferReadableLengths, obstacles, terminals, boxes);
                        if (planned) {
                            obstacles.push(...planned.segments);
                            terminals.push(planned.terminal);
                            boxes.push(labelRect(connection.signal, planned.label.point, planned.label.angle));
                        }
                        return planned;
                    } catch { return undefined; }
                });
            };
            let readable = true;
            let plans = planBatch(true);
            if (plans.some(planned => !planned)) { readable = false; plans = planBatch(false); }
            // Labels of one symbol side, whatever their kind, end on one column: find the shortest common
            // stub length at which every member of the side still routes (and meets the post-pass column).
            const sides = new Map<string, number[]>();
            pendingConnections.forEach((connection, index) => {
                if (labelClass(connection.signal) !== 'text') return;
                try {
                    const { group } = resolveConnection(connection.designator, connection.pinNumber);
                    sides.set(group, [...(sides.get(group) ?? []), index]);
                } catch { /* reported when the connection is committed */ }
            });
            const stubLength = (plan: PlannedConnection) => Math.hypot(plan.terminal.x - plan.segments[0].start.x, plan.terminal.y - plan.segments[0].start.y);
            for (const [group, indexes] of sides) {
                const { pin } = resolveConnection(pendingConnections[indexes[0]].designator, pendingConnections[indexes[0]].pinNumber);
                const column = sideColumns.get(group);
                if (process.env.KICAD_COPILOT_ALIGN_DEBUG) console.error(`[side] ${JSON.stringify(group)} column=${JSON.stringify(column)} keys=${JSON.stringify([...sideColumns.keys()])}`);
                // A column shorter than the side's longest label text would flip that text off its wire.
                const columnWanted = column ? rounded(Math.abs(column.coord - (column.axis === 'h' ? pin.x : pin.y))) : undefined;
                const columnLength = columnWanted !== undefined && columnWanted >= (groupStubLengths.get(group) ?? 0) - 1e-6 ? columnWanted : undefined;
                const uniform = (list: (PlannedConnection | undefined)[]) => {
                    if (indexes.some(index => !list[index] || list[index]!.segments.length !== 1)) return false;
                    const lengths = new Set(indexes.map(index => rounded(stubLength(list[index]!))));
                    return lengths.size === 1 && (columnLength === undefined || lengths.has(columnLength));
                };
                if (uniform(plans)) continue;
                const chars = Math.max(...indexes.map(index => Array.from(labelName(pendingConnections[index].signal) ?? '').length));
                const candidates = [...new Set([...(columnLength ? [columnLength] : []), ...portStubLengths(chars, groupStubLengths.get(group))])];
                // Prefer a length whose labels stay clear of wires; accept overlaps only when none does.
                let settled = false;
                for (const levels of [[2, 1], [2, 1, 0]]) {
                    forcedLevels.set(group, levels);
                    for (const length of candidates) {
                        forcedLengths.set(group, length);
                        const trial = planBatch(readable);
                        if (process.env.KICAD_COPILOT_ALIGN_DEBUG) console.error(`[column] ${group.replace('\u0000', '/')} length=${length} levels=${levels.join('')} planned=${indexes.filter(index => trial[index]).length}/${indexes.length} column=${columnLength ?? '-'}`);
                        if (indexes.every(index => trial[index]) && trial.filter(Boolean).length >= plans.filter(Boolean).length) { plans = trial; settled = true; break; }
                        forcedLengths.delete(group);
                    }
                    if (settled) break;
                }
            }
            for (const [index, connection] of pendingConnections.entries()) {
                try {
                    const planned = plans[index];
                    if (!planned) throw noPath(connection.designator, connection.pinNumber, connection.signal);
                    await commitConnection(connection.designator, connection.pinNumber, connection.signal, planned);
                } catch (error) {
                    report(
                        error,
                        `connection skipped (${connection.designator}.${connection.pinNumber}, ${connection.signal})`,
                    );
                }
            }
        };

        const retainedCircuit = readPage(applySourceEdits(source, edits), path, localContext.rootPath, localContext.assets).circuit;
        for (const item of assembly.added_net || []) {
            if (item.net.trim().toUpperCase() === 'NC') {
                // The backend drops NC requests for already-connected pins; place the marker here.
                const point = existingPinPoints.get(`${baseDesignator(item.designator)}_pin_${item.pin_number}`);
                if (!point) report(`pin not found: ${baseDesignator(item.designator)}_pin_${item.pin_number}`, 'no-connect skipped');
                else if (inputSignal(input, item.designator, item.pin_number)?.trim().toUpperCase() !== 'NC') objects.push(noConnect(point));
                continue;
            }
            const oldSignal = inputSignal(input, item.designator, item.pin_number);
            // A partial rebuild can remove the shared wire or its label. The
            // original net name alone does not mean the retained pin is still connected.
            if (oldSignal === item.net && inputSignal(retainedCircuit, item.designator, item.pin_number) === item.net) continue;
            if (oldSignal && oldSignal.trim().toUpperCase() !== 'NC' && oldSignal !== item.net
                && !assembly.rm_net?.some(n => n.designator === item.designator && String(n.pin_number) === String(item.pin_number))) {
                report(
                    `pin already connected to ${oldSignal}`,
                    `connection signal mismatch (${item.designator}.${item.pin_number}, ${item.net})`,
                );
            }
            queueNamedConnection(item.designator, item.pin_number, item.net);
        }

        for (const item of placed) {
            if (item.kind !== 'real') continue;
            for (const pin of item.source.pins) {
                const exactShape = `${item.source.designator}_pin_${pin.pin_number}`;
                const baseShape = `${baseDesignator(item.source.designator)}_pin_${pin.pin_number}`;
                const point = item.pins.get(String(pin.pin_number));
                if (!point) {
                    report(`pin not found: ${baseShape}`, `unused pin skipped (${item.source.designator})`);
                    continue;
                }
                if ((usedShapes.has(exactShape) || usedShapes.has(baseShape)) && namedRoutes.has(routeKey(pin.signal_name, point))) continue;
                if (pin.signal_name.trim().toUpperCase() === 'NC') objects.push(noConnect(point));
                else if (pin.signal_name.trim()) {
                    queueNamedConnection(item.source.designator, pin.pin_number, pin.signal_name.trim());
                    markNamedRoute({ signal: pin.signal_name, point });
                }
            }
        }

        await addPendingConnections();

        // Keep native net aliases when their old wire branch was removed. Attach
        // them to a surviving pin, without changing the label's scope or text.
        const markers = new Set<string>();
        for (const object of objects) {
            const node = parseSExpression(object);
            if (['label', 'global_label', 'hierarchical_label'].includes(listHead(node) ?? '')) markers.add(`${listHead(node)}\u0000${atom(node[1])}`);
        }
        for (const head of ['label', 'global_label', 'hierarchical_label']) {
            const ranges = findLists(source, head);
            for (const range of ranges.filter(r => !edits.some(e => e.start === r.start && e.end === r.end && !e.text))) {
                markers.add(`${head}\u0000${atom(parseSExpression(range.text)[1])}`);
            }
            for (const range of ranges.filter(r => edits.some(e => e.start === r.start && e.end === r.end && !e.text))) {
                const node = parseSExpression(range.text);
                const marker = `${head}\u0000${atom(node[1])}`;
                if (markers.has(marker)) continue;
                const group = localContext.page.groupAt(position(node));
                let terminal: Point | undefined;
                let target: { designator: string; number: string } | undefined;
                for (const pin of localContext.page.pins.filter(p => localContext.page.groupAt(p.point) === group)) {
                    const originalSignal = inputSignal(input, pin.designator, pin.number);
                    const replacement = placed.find(p => p.source.designator === pin.designator);
                    if (replacement) {
                        if (replacement.source.pins.find(p => String(p.pin_number) === pin.number)?.signal_name === originalSignal) terminal = replacement.pins.get(pin.number);
                    } else if (!removed.some(item => item.reference === pin.designator)
                        && !assembly.rm_net?.some(n => n.designator === pin.designator && String(n.pin_number) === pin.number)) {
                        terminal = pin.point;
                    }
                    if (terminal) { target = pin; break; }
                }
                if (!terminal) {
                    // Removing the last internal component must not erase a sheet's public port.
                    if (head === 'hierarchical_label') objects.push(range.text);
                    continue;
                }
                const prefix = head === 'global_label' ? 'global:' : `${head === 'label' ? 'local' : 'hier'}:${localContext.page.scope}:`;
                await addNamedConnection(target!.designator, target!.number, prefix + atom(node[1]), true);
                markers.add(marker);
            }
        }

        if (assembly.assembly_options?.draw_blocks) {
            for (const block of assembly.blocks_rect || []) {
                if (block.name.includes('__v_root__')) continue;
                const first = serverPoint({ x: block.x, y: block.y }, placement);
                const second = serverPoint({
                    x: block.x + block.width,
                    y: block.y + block.height,
                }, placement);
                const start = { x: Math.min(first.x, second.x) - GRID_MM, y: Math.min(first.y, second.y) - GRID_MM };
                const end = { x: Math.max(first.x, second.x) + GRID_MM, y: Math.max(first.y, second.y) + GRID_MM };
                objects.push(`(rectangle (start ${start.x} ${start.y}) (end ${end.x} ${end.y})
                    (stroke (width 0) (type default)) (fill (type none))
                    (uuid ${quoteSExpression(randomUUID())}))`);
                objects.push(`(text ${quoteSExpression(`${block.name}: ${block.description}`)}
                    (exclude_from_sim no) (at ${start.x} ${start.y - GRID_MM} 0)
                    ${effects()} (uuid ${quoteSExpression(randomUUID())}))`);
            }
        }

        if (definitions.size || nativeDefinitions.size) {
            const root = parseSExpression(library.range.text);
            for (const [id, definition] of nativeDefinitions) {
                const existing = root.find(item => isSExpressionList(item) && listHead(item) === 'symbol' && atom(item[1]) === id);
                if (existing && printSExpression(existing) !== printSExpression(definition)) throw new Error(`conflicting native symbol definition: ${id}`);
                if (!existing) root.push(definition);
            }
            for (const definition of definitions.values()) {
                const index = root.findIndex((item) => isSExpressionList(item)
                    && listHead(item) === 'symbol'
                    && atom(item[1]) === definition.id);
                if (index < 0) root.push(definition.symbol);
                else root[index] = definition.symbol;
            }
            edits.push({
                start: library.range.start,
                end: library.range.end,
                text: printSExpression(root),
            });
        }
        if (objects.length) {
            const at = insertionOffset(source);
            edits.push({
                start: at,
                end: at,
                text: `${objects.map((item) => `\t${item}`).join('\n')}\n`,
            });
        }

        await writeProjectLibraries(
            localContext.rootPath,
            [...definitions.values()]
                .filter((definition) => definition.id.startsWith('kicad-copilot:'))
                .map((definition) => definition.symbol),
            realAssets.values(),
        );
        let candidate = applySourceEdits(source, edits);
        // Moving a service label can leave its old server lead without a terminal.
        // Trim only newly generated dead branches; retained drawing stays intact.
        const protectedPoints = [
            ...placed.filter(c => c.kind === 'real').flatMap(c => [...c.pins.values()]),
            ...findLists(candidate, 'sheet').flatMap(range => children(parseSExpression(range.text), 'pin').map(pin => position(pin))),
            ...retained.filter(c => !removedServices.has(c)).flatMap(c => [...c.pins.values()]),
            ...namedMarkers.map(m => m.point),
            ...requestedJunctions,
            ...['label', 'global_label', 'hierarchical_label'].flatMap(head => findLists(candidate, head)
                .map(rangeAtPoint).filter((p): p is Point => Boolean(p))),
            ...wirePlan.retained.flatMap(w => [w.start, w.end]),
        ];
        const generatedWires = new Set(objects.filter(text => listHead(parseSExpression(text)) === 'wire')
            .map(text => scalar(parseSExpression(text), 'uuid')));
        let allWires = planWireRemoval(candidate, [], []).retained;
        const splits: SourceEdit[] = [];
        for (const wire of allWires.filter(w => generatedWires.has(scalar(parseSExpression(w.range.text), 'uuid')))) {
            const points = [...new Map([wire.start, wire.end, ...protectedPoints.filter(p => pointTouchesWire(p, wire))]
                .map(p => [pointKey(p), p])).values()].sort((a, b) => Math.abs(a.x - wire.start.x) + Math.abs(a.y - wire.start.y)
                    - Math.abs(b.x - wire.start.x) - Math.abs(b.y - wire.start.y));
            if (points.length <= 2) continue;
            const pieces = points.slice(1).map((p, i) => wireSegment(points[i], p));
            for (const piece of pieces) generatedWires.add(scalar(parseSExpression(piece), 'uuid'));
            splits.push({ start: wire.range.start, end: wire.range.end, text: pieces.join('\n') });
        }
        candidate = applySourceEdits(candidate, splits);
        if (splits.length) allWires = planWireRemoval(candidate, [], []).retained;
        const leaves = allWires.filter(w => generatedWires.has(scalar(parseSExpression(w.range.text), 'uuid')))
            .flatMap(w => [w.start, w.end]).filter(point => !protectedPoints.some(p => pointKey(p) === pointKey(point))
                && !wirePlan.retained.some(w => pointTouchesWire(point, w))
                && wireDirectionsAtPoint(point, allWires) === 1);
        const dead = planWireRemoval(candidate, leaves, protectedPoints).removed
            .filter(w => generatedWires.has(scalar(parseSExpression(w.range.text), 'uuid')));
        candidate = applySourceEdits(candidate, dead.map(w => ({ start: w.range.start, end: w.range.end, text: '' })));
        // A moved interface label used to protect its old lead during removal.
        // Once the new labels exist, trim abandoned leads from the old terminals.
        candidate = applySourceEdits(candidate, redundantJunctionRanges(candidate).map(r => ({ start: r.start, end: r.end, text: '' })));
        const rebuiltPage = readPage(candidate, path, localContext.rootPath, localContext.assets);
        const terminals = [...rebuiltPage.pins.map(p => p.point), ...rebuiltPage.labels.map(l => l.point)];
        const remainingWires = planWireRemoval(candidate, [], []).retained;
        const abandoned = [...parsedDisconnectPoints, ...interfacePoints,
            ...localContext.page.labels.map(l => l.point),
            ...wirePlan.removed.flatMap(w => [w.start, w.end]),
            ...allExisting.filter(c => c.service).flatMap(c => [...c.pins.values()])].filter(p =>
            !terminals.some(t => pointKey(t) === pointKey(p)) && wireDirectionsAtPoint(p, remainingWires) === 1);
        const abandonedWires = planWireRemoval(candidate, abandoned, terminals).removed;
        candidate = applySourceEdits(candidate, abandonedWires.map(w => ({ start: w.range.start, end: w.range.end, text: '' })));
        // Named fallback branches are added after the server's junction pass.
        // Add dots from the final geometry only when all crossing wires already
        // belong to one electrical group; crossing unrelated nets stays isolated.
        const finalPage = readPage(candidate, path, localContext.rootPath, localContext.assets);
        let finalWires = planWireRemoval(candidate, [], []).retained;
        const overlapping = finalWires.filter(w => finalWires.some(other => other !== w
            && finalPage.groupAt(w.start) === finalPage.groupAt(other.start) && collinearSegmentsOverlap(w, other)));
        if (overlapping.length) {
            const segments = normalizedNetSegments(overlapping.map(w => ({ start: w.start, end: w.end, signal: finalPage.groupAt(w.start) })));
            candidate = applySourceEdits(candidate, [
                ...overlapping.map(w => ({ start: w.range.start, end: w.range.end, text: '' })),
                { start: candidate.lastIndexOf(')'), end: candidate.lastIndexOf(')'), text: segments.map(s => wireSegment(s.start, s.end)).join('\n') + '\n' },
            ]);
            finalWires = planWireRemoval(candidate, [], []).retained;
        }
        const finalSegments = finalWires.map(w => ({ start: w.start, end: w.end, signal: finalPage.groupAt(w.start) }));
        const junctionKeys = new Set(findLists(candidate, 'junction').map(rangeAtPoint).filter((p): p is Point => Boolean(p)).map(pointKey));
        const missingJunctions = calculatedJunctions(normalizedNetSegments(finalSegments)).filter(p => !junctionKeys.has(pointKey(p))
            && new Set(finalSegments.filter(s => pointOnSegment(p, s.start, s.end)).map(s => s.signal)).size === 1);
        if (missingJunctions.length) {
            const end = candidate.lastIndexOf(')');
            candidate = applySourceEdits(candidate, [{ start: end, end, text: missingJunctions.map(junction).join('\n') + '\n' }]);
        }
        candidate = layoutSymbolFields(candidate, new Set(placed.filter(c => c.kind === 'real').map(c => c.source.designator)), labelRects, paper);
        return applySourceEdits(candidate, redundantJunctionRanges(candidate).map((range) => ({
            start: range.start,
            end: range.end,
            text: '',
        })));
    });
}
