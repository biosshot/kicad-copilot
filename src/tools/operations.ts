import { McpServer } from '@modelcontextprotocol/sdk/server/mcp';
import * as z from 'zod/v4';
import { applyOperation, cancelOperation, listOperations, waitOperation } from '../operations/control';
import { OPERATION_ID_PATTERN } from '../operations/id';
import { runCompactTool, runOperationTool } from '../utils/tool-result';

const operationId = z.string().regex(
    OPERATION_ID_PATTERN,
    'Expected a prefixed operation ID returned by a long-running tool.',
);

export function registerOperationTools(server: McpServer) {
    server.registerTool(
        'list_operations',
        {
            title: 'List Operations',
            description: 'Discover active and recently completed long-running operations in this MCP process (PCB layout, routing DSL, PCB analysis, lifecycle audit), including IDs lost when an initial wait was cancelled. Returns compact status, stage and target path; running routing runs include progress.log_tail.',
            annotations: { readOnlyHint: true, openWorldHint: false },
            inputSchema: z.object({}),
        },
        async () => runCompactTool(async () => listOperations()),
    );

    server.registerTool(
        'wait_operation',
        {
            title: 'Wait Operation',
            description: 'Wait for a running PCB layout, routing, analysis, or lifecycle audit operation. Running routing runs include progress.log_tail.',
            inputSchema: z.object({
                operation_id: operationId,
                wait_ms: z.number().int().min(1_000).max(55_000).default(30_000)
                    .describe('Wait below the common 60-second MCP request timeout.'),
            }),
        },
        async ({ operation_id, wait_ms }) => runOperationTool(
            () => waitOperation(operation_id, wait_ms),
        ),
    );

    server.registerTool(
        'cancel_operation',
        {
            title: 'Cancel Operation',
            description: 'Cancel a running PCB layout, routing, analysis, or lifecycle audit operation.',
            inputSchema: z.object({ operation_id: operationId }),
        },
        async ({ operation_id }) => runCompactTool(() => cancelOperation(operation_id)),
    );

    server.registerTool(
        'apply_operation',
        {
            title: 'Apply Operation',
            description: 'Write a stored make_pcb_layout result to the PCB. Returns status "applied" when this call wrote it, or status "already_applied" when the layout was already written (automatically or by an earlier call), so a repeated call is safe. Use it for a failed_with_layout result (stored but not written, apply_pending true) once the user accepts it, or to retry when the first application failed (for example the file was locked). Does not run the layout again. Fails if the PCB or schematic changed since the layout was generated. Other operation kinds have no prepared result and return an error.',
            annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
            inputSchema: z.object({ operation_id: operationId }),
        },
        async ({ operation_id }) => runCompactTool(() => applyOperation(operation_id)),
    );
}
