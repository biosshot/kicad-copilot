import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { BoardAssemble } from '../types/board-assemble';
import { fileHash } from '../kicad/pcb-writer';
import { makePcbLayout as generatePcbLayout, disposeBackend, type PcbLayoutProgress } from 'eda-copilot-backend/pcb';
import { associatedSchematicPath } from './paths';
import { importPcbChanges } from './import';
import { createPcbLayoutInput } from './layout-input';
import {
    ActivePcbLayout,
    acquireLayoutLock,
    clearActiveLayout,
    readActiveLayout,
    saveDataUrl,
    savePreviewImageFiles,
    storeLayout,
    writeActiveLayout,
} from './layout-cache';
import { createOperationId } from '../operations/id';
import { enqueueMutation } from '../utils/mutation-queue';
import { assemblePcbLayout } from './assemble';
import { looksLikeRoutingDsl } from './dsl-text';

type LayoutResult = Awaited<ReturnType<typeof finishResponse>>;
type LocalOperation = {
    active: ActivePcbLayout;
    controller: AbortController;
    progress?: PcbLayoutProgress;
    running: boolean;
    done: Promise<void>;
    result?: LayoutResult;
    error?: Error;
    /** Stored layout whose application failed or has not completed; apply_operation retries it. */
    pendingApply?: { layoutId: string; status: 'ok' | 'failed_with_layout' };
    /** True while apply_operation is writing the stored layout. */
    applying?: boolean;
};
const operations = new Map<string, LocalOperation>();
let starting = false;

type MakePcbLayoutResponse = {
    content?: string;
    toolReport?: unknown;
    pcb?: BoardAssemble;
    preview_image_url?: string;
    placement_debug_artifacts?: { items?: Array<{ svg_url?: string; svg?: string }> };
    error?: string;
};

export function pcbLayoutWithoutPlacementResult(
    operationId: string,
    response: MakePcbLayoutResponse | undefined,
) {
    return {
        status: 'error' as const,
        operation_id: operationId,
        message: response?.content || response?.error || 'PCB layout operation completed without result.',
        ...(response?.toolReport !== undefined ? { report: response.toolReport } : {}),
    };
}

function record(value: unknown): Record<string, unknown> | undefined {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? value as Record<string, unknown>
        : undefined;
}

function reportText(value: unknown) {
    if (typeof value === 'string') return value;
    try {
        return JSON.stringify(value);
    } catch {
        return String(value);
    }
}

function truncate(text: string, max: number) {
    return text.length > max ? `${text.slice(0, max)}... [truncated ${text.length - max} chars]` : text;
}

function resultStatus(response: MakePcbLayoutResponse) {
    const status = record(response.toolReport)?.status;
    return status === 'error' ? 'failed_with_layout' as const : 'ok' as const;
}

async function saveDebugArtifact(response: MakePcbLayoutResponse, layoutId: string) {
    const first = response.placement_debug_artifacts?.items?.find((item) => item.svg_url || item.svg);
    return saveDataUrl(first?.svg_url || first?.svg, `${layoutId}-debug`);
}

async function finishResponse(
    active: ActivePcbLayout,
    response: MakePcbLayoutResponse,
    signal: AbortSignal,
    onStored?: (layoutId: string, status: 'ok' | 'failed_with_layout') => void,
) {
    signal.throwIfAborted();
    if (!response.pcb) {
        const failed = pcbLayoutWithoutPlacementResult(active.operation_id, response);
        const report = failed.report === undefined ? '' : ` Solver report: ${truncate(reportText(failed.report), 2000)}`;
        throw new Error(`make_pcb_layout produced no placement: ${failed.message}${report}`);
    }
    const layoutId = randomUUID();
    const [preview, debugPath] = await Promise.all([
        savePreviewImageFiles(response.preview_image_url, layoutId),
        saveDebugArtifact(response, layoutId),
    ]);
    const { previewPath, previewSvgPath } = preview;
    const status = resultStatus(response);
    await storeLayout({
        layout_id: layoutId,
        pcb: response.pcb,
        pcb_path: active.pcb_path,
        schematic_path: active.schematic_path,
        pcb_hash: active.pcb_hash,
        schematic_hash: active.schematic_hash,
        status,
        message: response.content || response.error,
        preview_path: previewPath,
        preview_svg_path: previewSvgPath,
        debug_path: debugPath,
        created_at: Date.now(),
    });
    onStored?.(layoutId, status);
    const content = response.content || response.error;
    // Issue-bearing layouts stay stored only; the PCB is written when apply_operation is called.
    if (status === 'failed_with_layout') {
        return layoutApplied(active, layoutId, status, content, false, previewPath, previewSvgPath, debugPath);
    }
    await enqueueMutation(() => {
        signal.throwIfAborted();
        return assemblePcbLayout(active.pcb_path, layoutId);
    });
    return layoutApplied(active, layoutId, status, content, true, previewPath, previewSvgPath, debugPath);
}

function layoutApplied(
    active: ActivePcbLayout,
    layoutId: string,
    status: 'ok' | 'failed_with_layout',
    content: string | undefined,
    applied: boolean,
    previewPath?: string,
    previewSvgPath?: string,
    debugPath?: string,
) {
    return {
        status,
        applied,
        operation_id: active.operation_id,
        layout_id: layoutId,
        ...(!applied ? { apply_pending: true } : {}),
        ...(status === 'failed_with_layout' && content ? { message: content } : {}),
        ...(previewPath ? { preview_path: previewPath } : {}),
        ...(previewSvgPath ? { preview_svg_path: previewSvgPath } : {}),
        ...(debugPath ? { debug_path: debugPath } : {}),
    };
}

async function wait(operation: LocalOperation, waitMs: number) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        await Promise.race([operation.done, new Promise<void>(resolve => { timer = setTimeout(resolve, Math.max(0, waitMs)); })]);
    } finally {
        if (timer) clearTimeout(timer);
    }
    if (!operation.running && operation.error) throw operation.error;
    if (!operation.running && operation.result) return operation.result;
    return { status: 'running' as const, operation_id: operation.active.operation_id, progress: operation.progress };
}

/** Reject routing DSL files before any PCB mutation: make_pcb_layout only accepts placement DSL. */
async function assertPlacementDsl(file: string) {
    const code = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
        throw new Error(error.code === 'ENOENT' ? `make_pcb_layout DSL file not found: ${file}` : error.message);
    });
    if (looksLikeRoutingDsl(code)) {
        throw new Error(
            `make_pcb_layout expects a placement DSL, but ${file} looks like a routing DSL (drc()/runAll). `
            + 'Use run_pcb_router_dsl for routing files.',
        );
    }
}

export async function makePcbLayout(pcbPath: string, file: string, waitMs = 30_000) {
    if (starting || [...operations.values()].some(operation => operation.running)) {
        throw new Error('make_pcb_layout is already running');
    }
    starting = true;
    let operation: LocalOperation;
    let releaseLock: (() => Promise<void>) | undefined;
    try {
        await assertPlacementDsl(file);
        releaseLock = await acquireLayoutLock();
        const stale = await readActiveLayout();
        if (stale) await clearActiveLayout(stale.operation_id);
        const schematicPath = await associatedSchematicPath(pcbPath);
        await enqueueMutation(() => importPcbChanges(pcbPath, schematicPath));
        const [code, input, pcbHash, schematicHash] = await Promise.all([
            readFile(file, 'utf8'), createPcbLayoutInput(pcbPath, schematicPath, true),
            fileHash(pcbPath), fileHash(schematicPath),
        ]);
        const active: ActivePcbLayout = {
            operation_id: createOperationId('pcb-layout'), pcb_path: pcbPath,
            schematic_path: schematicPath, pcb_hash: pcbHash, schematic_hash: schematicHash,
            started_at: Date.now(), pid: process.pid,
        };
        await writeActiveLayout(active);
        operation = { active, controller: new AbortController(), done: Promise.resolve(), running: true };
        operations.set(active.operation_id, operation);
        const current = operation;
        current.done = (async () => {
            try {
                const response = await generatePcbLayout({ code, ...input }, {
                    signal: current.controller.signal,
                    onProgress: (progress: PcbLayoutProgress) => { current.progress = progress; },
                });
                current.result = await finishResponse(active, response as MakePcbLayoutResponse, current.controller.signal,
                    (layoutId, status) => { current.pendingApply = { layoutId, status }; });
                // A stored layout that was not written (failed_with_layout) stays pending for apply_operation.
                if (current.result.status !== 'failed_with_layout') current.pendingApply = undefined;
            } catch (error) {
                current.error = error instanceof Error ? error : new Error(String(error));
            } finally {
                try { await clearActiveLayout(active.operation_id); }
                catch (error) { current.error ??= error instanceof Error ? error : new Error(String(error)); }
                try { await releaseLock?.(); }
                catch (error) { current.error ??= error instanceof Error ? error : new Error(String(error)); }
                current.running = false;
            }
        })();
    } catch (error) {
        await releaseLock?.();
        throw error;
    } finally {
        starting = false;
    }
    return wait(operation, waitMs);
}

/** Single source of truth for layout status, shared by wait_operation and list_operations. */
function layoutStatus(operation: LocalOperation) {
    if (operation.running) return 'running' as const;
    if (operation.error) return 'failed' as const;
    return operation.result ? operation.result.status : 'failed' as const;
}

export function listPcbLayoutOperations() {
    return [...operations.values()].map(operation => ({
        operation_id: operation.active.operation_id,
        kind: 'pcb-layout' as const,
        status: layoutStatus(operation),
        stage: operation.running ? operation.progress?.stage ?? 'running' : layoutStatus(operation),
        target: operation.active.pcb_path,
        ...(operation.pendingApply ? { apply_pending: true } : {}),
        ...(operation.error ? { error: operation.error.message } : {}),
    }));
}

/** Retry applying a stored layout that was generated but not written to the PCB. */
export async function applyPcbLayout(operationId: string) {
    const operation = operations.get(operationId);
    if (!operation) throw new Error(`PCB layout operation not found or interrupted: ${operationId}`);
    if (operation.running) throw new Error('operation is still running; use wait_operation');
    // A concurrent call joins the write already in flight instead of writing the PCB again.
    if (operation.applying) return { status: 'running' as const, operation_id: operationId, stage: 'applying' };
    const pending = operation.pendingApply;
    if (!pending) {
        const applied = operation.result?.applied === true ? operation.result : undefined;
        if (applied) {
            return {
                status: 'already_applied' as const,
                operation_id: operationId,
                layout_id: applied.layout_id,
                layout_status: applied.status,
                applied: true,
            };
        }
        throw new Error('nothing to apply: no layout was generated for this operation');
    }
    // Clear synchronously before awaiting so a concurrent apply_operation sees nothing pending.
    operation.pendingApply = undefined;
    operation.applying = true;
    try {
        await enqueueMutation(() => assemblePcbLayout(operation.active.pcb_path, pending.layoutId, 'Before apply_operation'));
    } catch (error) {
        operation.pendingApply = pending;
        throw error;
    } finally {
        operation.applying = false;
    }
    operation.error = undefined;
    operation.result = layoutApplied(operation.active, pending.layoutId, pending.status, undefined, true);
    return {
        status: 'applied' as const,
        operation_id: operationId,
        layout_id: pending.layoutId,
        layout_status: pending.status,
        applied: true,
    };
}

export async function waitPcbLayout(operationId: string, waitMs = 30_000) {
    const operation = operations.get(operationId);
    if (!operation) throw new Error(`PCB layout operation not found or interrupted: ${operationId}`);
    return wait(operation, waitMs);
}

export async function cancelPcbLayout(operationId: string) {
    const operation = operations.get(operationId);
    if (!operation) throw new Error(`PCB layout operation not found or interrupted: ${operationId}`);
    if (!operation.running) return { status: layoutStatus(operation), operation_id: operationId };
    operation.controller.abort();
    return { status: 'cancel_requested' as const, operation_id: operationId };
}

export async function disposePcbLayoutBackend() {
    for (const operation of operations.values()) {
        if (operation.running) operation.controller.abort();
    }
    await Promise.all([...operations.values()].map(operation => operation.done));
    await disposeBackend();
}
