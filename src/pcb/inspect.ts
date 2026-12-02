import type { PointMm } from 'eda-copilot-backend/types';
import { captureBoardV2 } from './board-v2';

const round = (value: number) => Math.round(value * 1000) / 1000;
const pathLength = (points: readonly PointMm[]) => points.slice(1)
    .reduce((sum, point, index) => sum + Math.hypot(point.x - points[index].x, point.y - points[index].y), 0);

function bbox(points: PointMm[]) {
    if (!points.length) return null;
    const xs = points.map(point => point.x);
    const ys = points.map(point => point.y);
    return {
        x: round(Math.min(...xs)), y: round(Math.min(...ys)),
        width: round(Math.max(...xs) - Math.min(...xs)), height: round(Math.max(...ys) - Math.min(...ys)),
    };
}

export async function inspectNet(path: string, net: string) {
    const { board } = await captureBoardV2(path);
    const known = board.nets.some(item => item.name === net);
    const pads = board.pads.filter(pad => pad.net === net);
    const { tracks, vias, zones } = board.copper.fixed;
    const netTracks = tracks.filter(track => track.net === net);
    const netVias = vias.filter(via => via.net === net);
    const netZones = zones.filter(zone => zone.net === net);
    const widths = netTracks.map(track => track.widthMm);
    const lengthByLayer = new Map<string, number>();
    for (const track of netTracks) {
        lengthByLayer.set(track.layer, (lengthByLayer.get(track.layer) ?? 0) + pathLength(track.points));
    }
    const points = [
        ...netTracks.flatMap(track => [...track.points]),
        ...netVias.map(via => via.at),
        ...pads.map(pad => pad.at),
    ];
    return {
        net,
        found: known,
        pads: pads.map(pad => `${pad.component ?? '?'}.${pad.number}`),
        layers: [...new Set([...lengthByLayer.keys(), ...netZones.flatMap(zone => [...zone.layers])])],
        length_mm: round([...lengthByLayer.values()].reduce((sum, value) => sum + value, 0)),
        length_by_layer_mm: Object.fromEntries([...lengthByLayer].map(([layer, value]) => [layer, round(value)])),
        vias: netVias.length,
        width_mm: widths.length ? { min: Math.min(...widths), max: Math.max(...widths) } : null,
        segments: netTracks.length,
        zones: netZones.map(zone => ({ id: zone.id, layers: zone.layers, kind: zone.kind })),
        bbox: bbox(points),
        notes: ['Connectivity is not inferred from geometry; run check_pcb_drc to find unconnected items for this net.'],
    };
}

export async function inspectComponent(path: string, designator: string, radius = 10) {
    const { board } = await captureBoardV2(path);
    const wanted = designator.toUpperCase();
    const component = board.components.find(item => item.designator.toUpperCase() === wanted);
    if (!component) throw new Error(`component not found: ${designator}`);
    const describe = (item: typeof component) => ({
        designator: item.designator, value: item.value, footprint: item.footprintName,
        x_mm: round(item.at.x), y_mm: round(item.at.y), rotation_deg: round(item.rotationDeg), side: item.side,
    });
    const neighbors = board.components
        .filter(item => item !== component)
        .map(item => ({ ...describe(item), distance_mm: round(Math.hypot(item.at.x - component.at.x, item.at.y - component.at.y)) }))
        .filter(item => item.distance_mm <= radius)
        .sort((left, right) => left.distance_mm - right.distance_mm);
    return {
        component: {
            ...describe(component),
            pads: board.pads.filter(pad => pad.component === component.designator).map(pad => ({
                number: pad.number, net: pad.net ?? null, x_mm: round(pad.at.x), y_mm: round(pad.at.y),
            })),
        },
        radius_mm: radius,
        neighbors: neighbors.slice(0, 40),
        ...(neighbors.length > 40 ? { truncated_neighbors: neighbors.length - 40 } : {}),
        notes: ['Distances are between footprint origins, not courtyards.'],
    };
}

export async function getPcbStackLayers(path: string) {
    const { board } = await captureBoardV2(path);
    const signal = board.layers.filter(layer => !layer.disableRouting);
    return {
        copper_layer_count: board.layers.length,
        layers: board.layers.map(layer => ({ name: layer.name, index: layer.index, side: layer.side, routable: !layer.disableRouting })),
        signal_routing_layers: signal.map(layer => layer.name),
        ...(board.stackup ? { stackup: board.stackup } : {}),
    };
}
