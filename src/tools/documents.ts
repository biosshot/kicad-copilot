import { McpServer } from '@modelcontextprotocol/sdk/server/mcp';
import * as z from 'zod/v4';
import { createDocument } from '../kicad/create-document';
import { getProjectInfo } from '../kicad/project-tree';
import { getSchematic } from '../kicad/schematic-reader';
import { annotateDesignators } from '../circuit/annotate';
import { compactSchematicGroups } from '../circuit/groups';
import { previewComponent } from '../pcb/preview';
import { SKILL_DOC_PATH } from '../utils/dirs';
import { enqueueMutation } from '../utils/mutation-queue';
import { runTool } from '../utils/tool-result';

export function registerDocumentTools(server: McpServer) {
    server.registerTool(
        'get_schematic',
        {
            title: 'Get KiCad Schematic',
            description: `Get exactly one KiCad .kicad_sch file as a compact component and net list. For circuit workflow docs, read the local docs folder: ${SKILL_DOC_PATH}`,
            inputSchema: z.object({
                path: z.string().min(1).describe('Target .kicad_sch file path.'),
            }),
        },
        async ({ path }) => runTool(() => getSchematic(path)),
    );

    server.registerTool(
        'create_doc',
        {
            title: 'Create KiCad Document',
            description: `Create a KiCad project, schematic, hierarchical page, or empty PCB without overwriting files. Agent instructions: ${SKILL_DOC_PATH}`,
            inputSchema: z.object({
                doc: z.discriminatedUnion('doc_type', [
                    z.object({
                        doc_type: z.literal('project'),
                        path: z.string().min(1).describe('Destination .kicad_pro path.'),
                    }),
                    z.object({
                        doc_type: z.literal('schematic'),
                        path: z.string().min(1).describe('Destination .kicad_sch path.'),
                    }),
                    z.object({
                        doc_type: z.literal('schematic_page'),
                        path: z.string().min(1).describe('Destination child .kicad_sch path.'),
                        parent_path: z.string().min(1).describe('Existing parent .kicad_sch path.'),
                    }),
                    z.object({
                        doc_type: z.literal('pcb'),
                        path: z.string().min(1).describe('Destination .kicad_pcb path.'),
                    }),
                ]),
            }),
        },
        async ({ doc }) => runTool(() => enqueueMutation(() => createDocument(doc))),
    );

    server.registerTool(
        'get_project_info',
        {
            title: 'Get KiCad Project Info',
            description: `Build KiCad project and hierarchical schematic trees from a file or directory path. Agent instructions: ${SKILL_DOC_PATH}`,
            inputSchema: z.object({
                path: z.string().min(1).describe('Path to a KiCad file or directory.'),
            }),
        },
        async ({ path }) => runTool(() => getProjectInfo(path)),
    );

    server.registerTool(
        'get_schematic_groups',
        {
            title: 'Get Schematic Groups',
            description: 'Return heuristic component groups and non-rail wire islands for one .kicad_sch page. maybe_blocks and wires[].pins are space-separated references; groups may omit singleton or ambiguous components. Ground and power rails never join groups. Use get_schematic for values, pin names and the electrical netlist.',
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
            inputSchema: z.object({ path: z.string().min(1).describe('Target .kicad_sch file path.') }),
        },
        async ({ path }) => runTool(async () => compactSchematicGroups(await getSchematic(path))),
    );

    server.registerTool(
        'annotate_designators',
        {
            title: 'Annotate Schematic Designators',
            description: 'Annotate component designators across every sheet of the KiCad project that contains the given schematic. Prefixes are preserved exactly; only trailing numbers are assigned, and units of one multi-unit part share a designator. Saves a checkpoint of each changed sheet. Run import_pcb_changes afterwards to carry new designators into the PCB.',
            annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
            inputSchema: z.object({
                path: z.string().min(1).describe('Any .kicad_sch of the project; the whole hierarchy is annotated.'),
                mode: z.enum(['preserve', 'resequence']).default('preserve').describe(
                    'preserve changes only duplicate or unnumbered designators; resequence recalculates every trailing number in sheet and position order.',
                ),
            }),
        },
        async ({ path, mode }) => runTool(() => enqueueMutation(() => annotateDesignators(path, mode))),
    );

    server.registerTool(
        'preview_component',
        {
            title: 'Preview Component Symbol',
            description: 'Render every unit of a library symbol with pin numbers and names to PNG files and return their paths. Pass part_uuid from component_search, or symbol_library (.kicad_sym) with symbol.',
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
            inputSchema: z.object({
                part_uuid: z.string().nullable().optional(),
                symbol_library: z.string().nullable().optional().describe('Path to a .kicad_sym file.'),
                symbol: z.string().nullable().optional().describe('Symbol name inside symbol_library.'),
            }),
        },
        async (input) => runTool(() => previewComponent(input)),
    );
}
