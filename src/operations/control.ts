import { cancelLifecycle, listLifecycleOperations, waitLifecycle } from '../analysis/lifecycle-operation';
import { cancelPcbAnalysis, listPcbAnalysisOperations, waitPcbAnalysis } from '../analysis/pcb-operation';
import { applyPcbLayout, cancelPcbLayout, listPcbLayoutOperations, waitPcbLayout } from '../pcb/layout-operation';
import { cancelPcbDsl, listPcbDslOperations, waitPcbDsl } from '../routing/routing-operation';
import { resolve } from 'node:path';
import { parseOperationId } from './id';

export async function waitOperation(operationId: string, waitMs = 30_000) {
    const { kind } = parseOperationId(operationId);
    if (kind === 'pcb-layout') return waitPcbLayout(operationId, waitMs);
    if (kind === 'pcb-dsl') return waitPcbDsl(operationId, waitMs);
    if (kind === 'pcb-analysis') return waitPcbAnalysis(operationId, waitMs);
    return waitLifecycle(operationId, waitMs);
}

export async function cancelOperation(operationId: string) {
    const { kind } = parseOperationId(operationId);
    if (kind === 'pcb-layout') return cancelPcbLayout(operationId);
    if (kind === 'pcb-dsl') return cancelPcbDsl(operationId);
    if (kind === 'pcb-analysis') return cancelPcbAnalysis(operationId);
    return cancelLifecycle(operationId);
}

/** Operations known to this MCP process, including IDs lost when an initial wait was cancelled. */
export async function listOperations() {
    // Targets come from raw input paths and resolved paths alike; report one native style.
    return {
        operations: [
            ...listPcbLayoutOperations(),
            ...await listPcbDslOperations(),
            ...listPcbAnalysisOperations(),
            ...listLifecycleOperations(),
        ].map(operation => ('target' in operation && operation.target
            ? { ...operation, target: resolve(operation.target) }
            : operation)),
    };
}

/** Retry applying a prepared result. Only PCB layouts keep a result that can be applied later. */
export async function applyOperation(operationId: string) {
    const { kind } = parseOperationId(operationId);
    if (kind === 'pcb-layout') return applyPcbLayout(operationId);
    throw new Error(`${kind} operations have no prepared result to apply; run the tool again.`);
}
