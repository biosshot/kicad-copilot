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
    if (!response.pcb) return pcbLayoutWithoutPlacementResult(active.operation_id, response);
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
    await enqueueMutation(() => {
        signal.throwIfAborted();
        return assemblePcbLayout(active.pcb_path, layoutId);
    });
    return layoutApplied(active, layoutId, status, response.content || response.error, previewPath, previewSvgPath, debugPath);
}

function layoutApplied(
    active: ActivePcbLayout,
    layoutId: string,
    status: 'ok' | 'failed_with_layout',
    content: string | undefined,
    previewPath?: string,
    previewSvgPath?: string,
    debugPath?: string,
) {
    return {
        status,
        applied: true,
        operation_id: active.operation_id,
        layout_id: layoutId,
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

export async function makePcbLayout(pcbPath: string, file: string, waitMs = 30_000) {
    if (starting || [...operations.values()].some(operation => operation.running)) {
        throw new Error('make_pcb_layout is already running');
    }
    starting = true;
    let operation: LocalOperation;
    let releaseLock: (() => Promise<void>) | undefined;
    try {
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
                current.pendingApply = undefined;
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

export function listPcbLayoutOperations() {
    return [...operations.values()].map(operation => ({
        operation_id: operation.active.operation_id,
        kind: 'pcb-layout' as const,
        status: operation.running ? 'running' as const : operation.error ? 'failed' as const : 'completed' as const,
        stage: operation.running ? operation.progress?.stage ?? 'running' : operation.error ? 'failed' : 'completed',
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
    const pending = operation.pendingApply;
    if (!pending) throw new Error('nothing to apply: the layout was already applied or none was generated');
    await enqueueMutation(() => assemblePcbLayout(operation.active.pcb_path, pending.layoutId));
    operation.pendingApply = undefined;
    operation.error = undefined;
    operation.result = layoutApplied(operation.active, pending.layoutId, pending.status, undefined);
    return operation.result;
}

export async function waitPcbLayout(operationId: string, waitMs = 30_000) {
    const operation = operations.get(operationId);
    if (!operation) throw new Error(`PCB layout operation not found or interrupted: ${operationId}`);
    return wait(operation, waitMs);
}

export async function cancelPcbLayout(operationId: string) {
    const operation = operations.get(operationId);
    if (!operation) throw new Error(`PCB layout operation not found or interrupted: ${operationId}`);
    if (operation.running) operation.controller.abort();
    return { status: 'cancel_requested' as const, operation_id: operationId };
}

export async function disposePcbLayoutBackend() {
    for (const operation of operations.values()) {
        if (operation.running) operation.controller.abort();
    }
    await Promise.all([...operations.values()].map(operation => operation.done));
    await disposeBackend();
}
