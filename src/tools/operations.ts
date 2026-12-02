import { McpServer } from '@modelcontextprotocol/sdk/server/mcp';
import * as z from 'zod/v4';
import { applyOperation, cancelOperation, listOperations, waitOperation } from '../operations/control';
import { OPERATION_ID_PATTERN } from '../operations/id';
import { runCompactTool } from '../utils/tool-result';

const operationId = z.string().regex(
    OPERATION_ID_PATTERN,
    'Expected a prefixed operation ID returned by a long-running tool.',
);

export function registerOperationTools(server: McpServer) {
    server.registerTool(
        'list_operations',
        {
            title: 'List Operations',
            description: 'Discover active and recently completed long-running operations in this MCP process (PCB layout, routing DSL, PCB analysis, lifecycle audit), including IDs lost when an initial wait was cancelled. Returns compact status, stage and target path.',
            annotations: { readOnlyHint: true, openWorldHint: false },
            inputSchema: z.object({}),
        },
        async () => runCompactTool(async () => listOperations()),
    );

    server.registerTool(
        'wait_operation',
        {
            title: 'Wait Operation',
            description: 'Wait for a running PCB layout, routing, analysis, or lifecycle audit operation.',
            inputSchema: z.object({
                operation_id: operationId,
                wait_ms: z.number().int().min(1_000).max(55_000).default(30_000)
                    .describe('Wait below the common 60-second MCP request timeout.'),
            }),
        },
        async ({ operation_id, wait_ms }) => runCompactTool(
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
            description: 'Retry writing a prepared make_pcb_layout result to the PCB when the first application failed (for example the file was locked). Does not run the operation again. Fails if the PCB or schematic changed since the layout was generated.',
            annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
            inputSchema: z.object({ operation_id: operationId }),
        },
        async ({ operation_id }) => runCompactTool(() => applyOperation(operation_id)),
    );
}
