import { McpServer } from '@modelcontextprotocol/sdk/server/mcp';
import * as z from 'zod/v4';
import { runPcbAnalysis } from '../../analysis/pcb-operation';
import { exportBoardV2 } from '../../pcb/board-v2';
import { getPcbComponentSizes } from '../../pcb/component-sizes';
import { importPcbChanges } from '../../pcb/import';
import { makePcbLayout } from '../../pcb/layout-operation';
import { runPcbRouterDsl } from '../../routing/routing-operation';
import { checkPcbDrc, getPcbDrcRules } from '../../pcb/drc';
import { getPcbStackLayers, inspectComponent, inspectNet } from '../../pcb/inspect';
import { previewPcb } from '../../pcb/preview';
import { validatePcbDsl } from '../../pcb/validate-dsl';
import { DOCS_DIR } from '../../utils/dirs';
import { enqueueMutation } from '../../utils/mutation-queue';
import { runOperationTool, runTool } from '../../utils/tool-result';
import { join } from 'node:path';

const PCB_DOC_PATH = join(DOCS_DIR, 'pcb-layout', 'instructions.md');
const ANALYSIS_DOC_PATH = join(DOCS_DIR, 'pcb-analysis', 'SKILL.md');

export function registerPcbTools(server: McpServer) {
    server.registerTool('export_pcb_routing_board', {
        title: 'Export PCB Routing Board V2',
        description: 'Export a read-only .kicad_pcb snapshot as JSON with RoutingBoardV2 and capture diagnostics.',
        annotations: { readOnlyHint: true, openWorldHint: false },
        inputSchema: z.object({ path: z.string().min(1).describe('Source .kicad_pcb path.') }),
    }, async ({ path }) => runTool(() => exportBoardV2(path)));

    server.registerTool('run_pcb_analysis', {
        title: 'Run PCB Analysis',
        description: `Run a trusted local analysis DSL against a read-only KiCad Board V2 snapshot. Returns a report or an operation ID for wait_operation. Instructions: ${ANALYSIS_DOC_PATH}`,
        annotations: { readOnlyHint: true, openWorldHint: false },
        inputSchema: z.object({
            path: z.string().min(1).describe('Source .kicad_pcb path.'),
            file: z.string().min(1).describe('Trusted JavaScript analysis DSL file (not a routing DSL).'),
            wait_ms: z.number().int().min(1_000).max(55_000).default(50_000),
        }),
    }, async ({ path, file, wait_ms }) => runOperationTool(() => runPcbAnalysis(path, file, wait_ms)));

    const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
    const pcbPath = z.string().min(1).describe('Target .kicad_pcb path.');

    server.registerTool('get_pcb_stack_layers', {
        title: 'Get PCB Stack Layers',
        description: 'Return the copper layer count, each copper layer with its side and whether routing is allowed, and the signal routing layers of a .kicad_pcb.',
        annotations: readOnly,
        inputSchema: z.object({ path: pcbPath }),
    }, async ({ path }) => runTool(() => getPcbStackLayers(path)));

    server.registerTool('inspect_net', {
        title: 'Inspect PCB Net',
        description: 'Inspect one net of a .kicad_pcb: found, pads (component.pad), layers, routed length in mm (total and per layer), via count, track width min/max, segment count, zones and bbox. Connectivity is not inferred from geometry; use check_pcb_drc for unconnected items.',
        annotations: readOnly,
        inputSchema: z.object({ path: pcbPath, net: z.string().min(1).describe('Net name to inspect, e.g. GND or /SDA.') }),
    }, async ({ path, net }) => runTool(() => inspectNet(path, net)));

    server.registerTool('inspect_component', {
        title: 'Inspect PCB Component',
        description: 'Return a footprint by designator (pose, side, value, footprint, pads with nets) and its nearest neighbouring components within the radius, sorted by distance between footprint origins.',
        annotations: readOnly,
        inputSchema: z.object({
            path: pcbPath,
            designator: z.string().min(1).describe('Component designator, e.g. R1.'),
            radius: z.number().min(0.1).max(100).default(10).describe('Neighbour search radius in millimeters.'),
        }),
    }, async ({ path, designator, radius }) => runTool(() => inspectComponent(path, designator, radius)));

    server.registerTool('get_pcb_drc_rules', {
        title: 'Get PCB DRC Rules',
        description: 'Return the design rules stored in the KiCad project next to the PCB: global limits, net classes (clearance, track width, vias, differential pairs), net class patterns and assignments, and custom .kicad_dru rule names and source.',
        annotations: readOnly,
        inputSchema: z.object({ path: pcbPath }),
    }, async ({ path }) => runTool(() => getPcbDrcRules(path)));

    server.registerTool('check_pcb_drc', {
        title: 'Check PCB DRC',
        description: 'Run native KiCad DRC (kicad-cli pcb drc) on the saved PCB without modifying it. Returns counts, violations and unconnected items grouped by type and severity, with positions in mm. Zones are not refilled, so stale fills can report false results.',
        annotations: readOnly,
        inputSchema: z.object({
            path: pcbPath,
            limit: z.number().int().min(1).max(200).default(24)
                .describe('Maximum violation details returned per category, shared across groups.'),
        }),
    }, async ({ path, limit }) => runTool(() => checkPcbDrc(path, limit)));

    server.registerTool('preview_pcb', {
        title: 'Preview PCB',
        description: 'Render the saved .kicad_pcb to PNG and SVG with kicad-cli and return their paths. Zone fills are shown as last saved.',
        annotations: readOnly,
        inputSchema: z.object({
            path: pcbPath,
            layers: z.array(z.string().min(1)).optional()
                .describe('KiCad layer names, e.g. ["F.Cu","Edge.Cuts"]. Default: both copper layers, silkscreen and Edge.Cuts.'),
            width_px: z.number().int().min(300).max(4000).default(1600),
        }),
    }, async ({ path, layers, width_px }) => runTool(() => previewPcb(path, { layers, width_px })));

    server.registerTool('validate_pcb_dsl', {
        title: 'Validate PCB DSL',
        description: `Validate a JavaScript (.js or .mjs) PCB placement DSL file against the PCB and its associated schematic without placing anything or writing files. Returns error, warning and info diagnostics; a non-DSL file is a tool error. Run import_pcb_changes first if the PCB is not synchronized. PCB instructions: ${PCB_DOC_PATH}`,
        annotations: readOnly,
        inputSchema: z.object({
            path: pcbPath,
            file: z.string().min(1).describe('JavaScript PCB layout DSL file path, as for make_pcb_layout.'),
        }),
    }, async ({ path, file }) => runTool(() => validatePcbDsl(path, file)));

    server.registerTool(
        'import_pcb_changes',
        {
            title: 'Import PCB Changes',
            description: `Synchronize one KiCad PCB from its associated schematic. PCB instructions: ${PCB_DOC_PATH}`,
            inputSchema: z.object({
                path: z.string().min(1).describe('Target .kicad_pcb path.'),
                schematic_path: z.string().min(1).nullable().optional()
                    .describe('Optional root .kicad_sch override.'),
            }),
        },
        async ({ path, schematic_path }) => runTool(
            () => enqueueMutation(() => importPcbChanges(path, schematic_path)),
        ),
    );

    server.registerTool(
        'get_pcb_component_sizes',
        {
            title: 'Get PCB Component Sizes',
            description: `Return server placement footprint sizes and compact board estimate. PCB instructions: ${PCB_DOC_PATH}`,
            inputSchema: z.object({
                path: z.string().min(1).describe('Target .kicad_pcb path.'),
                designators: z.array(z.string()).nullable().optional(),
                include_all: z.boolean().nullable().optional(),
            }),
        },
        async ({ path, designators, include_all }) => runTool(
            () => getPcbComponentSizes(path, designators, include_all),
        ),
    );

    server.registerTool(
        'make_pcb_layout',
        {
            title: 'Make PCB Layout',
            description: `Create a placement and return PNG/SVG preview paths. A successful layout (status ok) is checkpointed and applied to the PCB automatically. A failed_with_layout result is stored but not written (apply_pending true) and needs apply_operation to write it. PCB instructions: ${PCB_DOC_PATH}`,
            inputSchema: z.object({
                path: z.string().min(1).describe('Target .kicad_pcb path.'),
                file: z.string().min(1).describe('JavaScript PCB layout DSL file path.'),
                wait_ms: z.number().int().min(1_000).max(55_000).default(30_000),
            }),
        },
        async ({ path, file, wait_ms }) => runTool(() => makePcbLayout(path, file, wait_ms)),
    );

    // assemble_pcb_layout is intentionally hidden. make_pcb_layout applies every
    // returned PCB immediately while the stored layout remains available internally.

    server.registerTool(
        'run_pcb_router_dsl',
        {
            title: 'Run PCB DSL',
            description: `Apply stackup, DRC, copper-only, or routing intent through eda-copilot-router, verify natively, and commit atomically. Result field applied is true when the PCB file was written; checkpointId then names the checkpoint taken before the write (use it with restore_checkpoint). Running results include progress.log_tail (last router log lines). Default wait_ms 50000. PCB instructions: ${PCB_DOC_PATH}`,
            inputSchema: z.object({
                path: z.string().min(1).describe('Target .kicad_pcb path.'),
                file: z.string().min(1).describe('JavaScript PCB routing DSL file path.'),
                wait_ms: z.number().int().min(1_000).max(55_000).default(50_000)
                    .describe('Initial synchronous wait before returning a pcb-dsl operation_id.'),
            }),
        },
        async (input) => runTool(() => runPcbRouterDsl(
            input.path,
            input.file,
            input.wait_ms,
        )),
    );
}
