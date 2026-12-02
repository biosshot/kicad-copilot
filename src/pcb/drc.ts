import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { getSupportedKicadCli } from '../kicad/cli';
import { runProcessChecked } from '../utils/process';
import { TEMP_DIR } from '../utils/dirs';
import { findPcbProjectPath } from './project-path';

type DrcItem = { description?: string; pos?: { x?: number; y?: number }; uuid?: string };
type DrcEntry = { type?: string; description?: string; severity?: string; items?: DrcItem[] };
type DrcReport = {
    violations?: DrcEntry[];
    unconnected_items?: DrcEntry[];
    schematic_parity?: DrcEntry[];
};

function assertPcb(path: string) {
    const target = resolve(path);
    if (extname(target).toLowerCase() !== '.kicad_pcb') throw new Error('Expected a .kicad_pcb file.');
    return target;
}

const item = (value: DrcItem) => ({
    ...(value.description ? { description: value.description } : {}),
    ...(value.pos && Number.isFinite(value.pos.x) && Number.isFinite(value.pos.y)
        ? { x_mm: Number(value.pos.x), y_mm: Number(value.pos.y) } : {}),
    ...(value.uuid ? { uuid: value.uuid } : {}),
});

/** Share one detail budget across groups, with at least one item per nonempty group. */
export function groupDrcEntries(entries: DrcEntry[], limit: number) {
    const groups = new Map<string, DrcEntry[]>();
    for (const entry of entries) {
        const key = `${entry.severity ?? 'unknown'}:${entry.type ?? 'unknown'}`;
        groups.set(key, [...(groups.get(key) ?? []), entry]);
    }
    const ordered = [...groups.entries()];
    let remaining = Math.max(0, limit - ordered.length);
    return ordered.map(([, members]) => {
        const extra = Math.min(remaining, members.length - 1);
        remaining -= extra;
        const shown = members.slice(0, 1 + extra);
        return {
            type: members[0].type ?? 'unknown',
            severity: members[0].severity ?? 'unknown',
            count: members.length,
            ...(shown.length < members.length ? { truncated: true } : {}),
            violations: shown.map(entry => ({
                ...(entry.description ? { message: entry.description } : {}),
                items: (entry.items ?? []).map(item),
            })),
        };
    });
}

export async function checkPcbDrc(path: string, limit = 24) {
    const target = assertPcb(path);
    const cli = await getSupportedKicadCli();
    await mkdir(TEMP_DIR, { recursive: true });
    const directory = await mkdtemp(join(TEMP_DIR, 'drc-'));
    const output = join(directory, 'report.json');
    try {
        // No --save-board and no --refill-zones: the user's board is never modified.
        await runProcessChecked(cli.path, [
            'pcb', 'drc', '--severity-all', '--units', 'mm', '--format', 'json', '--output', output, target,
        ], { timeoutMs: 120_000 });
        const report = JSON.parse(await readFile(output, 'utf8')) as DrcReport;
        const violations = report.violations ?? [];
        const count = (severity: string) => violations.filter(entry => entry.severity === severity).length;
        const unconnected = report.unconnected_items ?? [];
        const parity = report.schematic_parity ?? [];
        return {
            status: violations.length || unconnected.length ? 'violations' as const : 'clean' as const,
            kicad_version: cli.version,
            counts: {
                errors: count('error'), warnings: count('warning'), exclusions: count('exclusion'),
                unconnected: unconnected.length, schematic_parity: parity.length,
            },
            violations: groupDrcEntries(violations, limit),
            unconnected: groupDrcEntries(unconnected, limit),
            ...(parity.length ? { schematic_parity: groupDrcEntries(parity, limit) } : {}),
            notes: ['Zones are not refilled; stale zone fills may report false clearance or connectivity results.'],
        };
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

type NetClass = Record<string, unknown> & { name?: string };
const pick = (value: Record<string, unknown> | undefined, keys: string[]) => Object.fromEntries(
    keys.flatMap(key => value && value[key] !== undefined && value[key] !== null ? [[key, value[key]]] : []),
);

export async function getPcbDrcRules(path: string) {
    const target = assertPcb(path);
    const projectPath = await findPcbProjectPath(target);
    if (!projectPath) throw new Error('No .kicad_pro found next to the PCB; KiCad defaults apply.');
    const project = JSON.parse(await readFile(projectPath, 'utf8')) as {
        board?: { design_settings?: { rules?: Record<string, unknown>; defaults?: Record<string, unknown> } };
        net_settings?: {
            classes?: NetClass[];
            netclass_patterns?: Array<{ netclass?: string; pattern?: string }>;
            netclass_assignments?: Record<string, unknown> | null;
        };
    };
    const settings = project.board?.design_settings;
    const classes = (project.net_settings?.classes ?? []).map(netClass => pick(netClass, [
        'name', 'clearance', 'track_width', 'via_diameter', 'via_drill',
        'diff_pair_width', 'diff_pair_gap', 'diff_pair_via_gap', 'microvia_diameter', 'microvia_drill',
    ]));
    const customPath = projectPath.replace(/\.kicad_pro$/i, '.kicad_dru');
    const custom = await readFile(customPath, 'utf8').catch(() => undefined);
    const customRules = custom ? [...custom.matchAll(/\(rule\s+(?:"((?:\\.|[^"\\])*)"|([^\s()]+))/g)]
        .map(match => match[1] ?? match[2]) : [];
    return {
        project: projectPath,
        units: 'mm',
        global_limits: pick(settings?.rules, [
            'min_clearance', 'min_track_width', 'min_via_diameter', 'min_through_hole_diameter',
            'min_via_annular_width', 'min_hole_clearance', 'min_hole_to_hole', 'min_copper_edge_clearance',
            'min_microvia_diameter', 'min_microvia_drill', 'min_silk_clearance', 'min_text_height',
            'min_text_thickness', 'min_resolved_spokes', 'min_connection_width',
        ]),
        default_sizes: pick(settings?.defaults, ['pads', 'vias', 'track_widths', 'via_dimensions', 'diff_pair_dimensions']),
        net_classes: classes,
        net_class_patterns: (project.net_settings?.netclass_patterns ?? []).map(entry => pick(entry, ['netclass', 'pattern'])),
        net_class_assignments: project.net_settings?.netclass_assignments ?? {},
        custom_rules: custom === undefined ? { file: null } : {
            file: customPath, names: customRules, source: custom.length <= 6000 ? custom : `${custom.slice(0, 6000)}\n... (truncated)`,
        },
    };
}
