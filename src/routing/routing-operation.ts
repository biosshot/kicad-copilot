import { randomUUID } from 'node:crypto';
import { access, copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { createHybridBackend, run, type RoutingDiagnostic, type RoutingResult } from 'eda-copilot-router';
import { applyKiCadRoutingResult, importKiCadRoutingBoard } from 'eda-copilot-router/adapters/kicad';
import { saveCheckpoint } from '../checkpoints/store';
import { readPcb } from '../kicad/pcb-reader';
import { inspectPcbCandidate, pcbDrcMetrics } from '../kicad/pcb-validation';
import { atomicWritePcb, serializePcb, sourceHash } from '../kicad/pcb-writer';
import { requireKicadPcbFile } from '../pcb/paths';
import { TEMP_DIR } from '../utils/dirs';
import { enqueueMutation } from '../utils/mutation-queue';
import { createOperationId } from '../operations/id';
import { readRoutingProgress } from './routing-progress';

const ROUTER_TIMEOUT_MS = 60 * 60 * 1000;

type PublicPcbDslResult = Readonly<{
    status: RoutingResult['status'];
    operation: RoutingResult['operation'];
    tracks: number;
    vias: number;
    zones: number;
    native_verification: 'passed' | 'failed' | 'not-run';
    /** True when the PCB file was written; false when the board was left unchanged. */
    applied: boolean;
    /** Checkpoint of the PCB taken before the write; present only when applied is true. */
    checkpointId?: string;
    diagnostics: RoutingResult['diagnostics'];
    metrics: RoutingResult['metrics'];
    artifacts_directory: string;
}>;

type PcbDslOperation = {
    id: string;
    path: string;
    status: 'running' | 'completed' | 'failed' | 'cancelled';
    stage: string;
    controller: AbortController;
    artifactsDirectory: string;
    result?: PublicPcbDslResult;
    error?: string;
    done: Promise<void>;
};

const operations = new Map<string, PcbDslOperation>();

function projectPath(boardPath: string, suffix: '.kicad_pro' | '.kicad_dru') {
    return `${boardPath.slice(0, -extname(boardPath).length)}${suffix}`;
}

/** Hash of the files a routing transaction may change (board, project rules, custom DRC rules). */
async function boardFilesHash(boardPath: string) {
    const parts = await Promise.all([boardPath, projectPath(boardPath, '.kicad_pro'), projectPath(boardPath, '.kicad_dru')]
        .map(file => readFile(file).catch(() => Buffer.alloc(0))));
    return sourceHash(Buffer.concat(parts.flatMap(part => [Buffer.from(`${part.length}:`), part])));
}

async function rulesFilesMatch(candidateBoard: string, currentBoard: string) {
    for (const suffix of ['.kicad_pro', '.kicad_dru'] as const) {
        const [next, now] = await Promise.all([candidateBoard, currentBoard].map(board => readFile(projectPath(board, suffix)).catch(() => undefined)));
        if (next !== undefined && (now === undefined || !next.equals(now))) return false;
    }
    return true;
}

async function replaceFile(source: string, target: string) {
    const temporary = `${target}.${randomUUID()}.tmp`;
    await copyFile(source, temporary);
    try {
        await rename(temporary, target);
    } finally {
        await rm(temporary, { force: true });
    }
}

async function replaceFileIfPresent(source: string, target: string) {
    if (!await access(source).then(() => true, () => false)) return false;
    await replaceFile(source, target);
    return true;
}

async function restoreSourceRulesForRoutingOnly(sourceBoard: string, candidateBoard: string) {
    for (const suffix of ['.kicad_pro', '.kicad_dru'] as const) {
        await replaceFileIfPresent(projectPath(sourceBoard, suffix), projectPath(candidateBoard, suffix));
    }
}

function nativeVerificationDiagnostics(report: unknown): RoutingDiagnostic[] {
    const errors = pcbDrcMetrics(report).errorViolations.length;
    return errors ? [{
        code: 'KICAD_NATIVE_DRC_ERRORS',
        severity: 'error',
        message: `KiCad reports ${errors} DRC error violation(s).`,
    }] : [];
}

function artifactsDirectoryFor(operationId: string) {
    return join(TEMP_DIR, 'copilot-router', operationId.replace(':', '-'));
}

async function publicStatus(operation: PcbDslOperation) {
    if (operation.status === 'completed') return operation.result;
    if (operation.status === 'failed' || operation.status === 'cancelled') {
        throw new Error(operation.error || `PCB DSL ${operation.status}`);
    }
    const progress = await readRoutingProgress(join(operation.artifactsDirectory, 'krt'));
    return {
        status: 'running',
        operation_id: operation.id,
        stage: operation.stage,
        ...(progress ? { progress } : {}),
    };
}

async function wait(operation: PcbDslOperation, waitMs: number) {
    if (operation.status !== 'running') return publicStatus(operation);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        await Promise.race([
            operation.done,
            new Promise<void>(done => { timer = setTimeout(done, waitMs); }),
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
    return publicStatus(operation);
}

function trimOperations() {
    const finished = [...operations.values()].filter(operation => operation.status !== 'running');
    while (operations.size > 20 && finished.length) operations.delete(finished.shift()!.id);
}

async function runOperation(operation: PcbDslOperation, dslPath: string) {
    const artifactsDirectory = operation.artifactsDirectory;
    try {
        await mkdir(artifactsDirectory, { recursive: true });
        operation.stage = 'importing';
        const sourceBeforeRouting = await readFile(operation.path, 'utf8');
        const imported = await importKiCadRoutingBoard(operation.path);
        if (!imported.board || !imported.context) throw new Error(imported.diagnostics.map(item => item.message).join('\n'));
        const dsl = await readFile(resolve(dslPath), 'utf8');
        operation.controller.signal.throwIfAborted();

        operation.stage = 'routing';
        const backend = createHybridBackend({
            krt: {
                artifactsDirectory: join(artifactsDirectory, 'krt'),
                keepArtifacts: true,
            },
        });
        const signal = AbortSignal.any([
            operation.controller.signal,
            AbortSignal.timeout(ROUTER_TIMEOUT_MS),
        ]);
        const result = await run({
            board: imported.board,
            dsl,
            backend,
            signal,
        });
        await writeFile(join(artifactsDirectory, 'routing-result.json'), `${JSON.stringify(result, null, 2)}\n`);
        // A timeout may still yield independently validated partial copper.
        operation.controller.signal.throwIfAborted();
        if (result.status === 'error') {
            throw new Error(result.diagnostics.filter(item => item.severity === 'error')
                .map(item => `${item.code}: ${item.message}`).join('\n') || 'PCB router DSL failed.');
        }

        operation.stage = 'verifying';
        const candidatePath = join(artifactsDirectory, 'candidate.kicad_pcb');
        const applied = await applyKiCadRoutingResult(imported.context, result, candidatePath);
        if (!applied.outputPath) throw new Error(applied.diagnostics.map(item => item.message).join('\n'));
        const adapterErrors = applied.diagnostics.slice(result.diagnostics.length).filter(item => item.severity === 'error');
        if (adapterErrors.length) throw new Error(adapterErrors.map(item => `${item.code}: ${item.message}`).join('\n'));
        operation.controller.signal.throwIfAborted();
        const applyRules = result.operation === 'apply-drc' || result.operation === 'all';
        if (!applyRules) {
            await restoreSourceRulesForRoutingOnly(operation.path, applied.outputPath);
        }
        const candidate = await readPcb(applied.outputPath);
        const inspected = await inspectPcbCandidate(
            applied.outputPath,
            candidate.root,
            Boolean(result.copper?.zones.length),
        );
        const verificationDiagnostics = nativeVerificationDiagnostics(inspected.report);
        const nativeVerification = verificationDiagnostics.length ? 'failed' as const : 'passed' as const;
        const diagnostics = [...imported.diagnostics, ...applied.diagnostics, ...verificationDiagnostics];
        operation.controller.signal.throwIfAborted();

        operation.stage = 'applying';
        let committed = false;
        let noChange = false;
        let checkpointId: string | undefined;
        await enqueueMutation(async () => {
            const current = await readPcb(operation.path);
            operation.controller.signal.throwIfAborted();
            if (current.source !== sourceBeforeRouting) {
                throw new Error('PCB changed during routing; refusing to overwrite the newer board.');
            }
            const hashBefore = await boardFilesHash(current.path);
            // A router that falls back to the original copper yields a byte-identical board;
            // keep the file untouched and skip the checkpoint instead of reporting a write.
            const unchanged = serializePcb(inspected.root) === current.source
                && (!applyRules || await rulesFilesMatch(applied.outputPath!, current.path));
            if (!unchanged) {
                checkpointId = await saveCheckpoint(current.path, 'Before run_pcb_router_dsl');
                await atomicWritePcb(current.path, current.source, inspected.root);
                if (applyRules) {
                    await replaceFileIfPresent(projectPath(applied.outputPath!, '.kicad_pro'), projectPath(current.path, '.kicad_pro'));
                    await replaceFileIfPresent(projectPath(applied.outputPath!, '.kicad_dru'), projectPath(current.path, '.kicad_dru'));
                }
            }
            committed = await boardFilesHash(current.path) !== hashBefore;
            noChange = !committed;
            if (!committed) checkpointId = undefined;
        });
        if (noChange) {
            diagnostics.push({
                code: 'PCB_DSL_NO_BOARD_CHANGE',
                severity: 'info',
                message: 'The router result is identical to the current board; the PCB file was not modified (applied: false).',
            });
        }

        operation.result = {
            status: result.status,
            operation: result.operation,
            tracks: result.copper?.tracks.length ?? 0,
            vias: result.copper?.vias.length ?? 0,
            zones: result.copper?.zones.length ?? 0,
            native_verification: nativeVerification,
            applied: committed,
            ...(checkpointId ? { checkpointId } : {}),
            diagnostics,
            metrics: result.metrics,
            artifacts_directory: artifactsDirectory,
        };
        operation.stage = 'completed';
        operation.status = 'completed';
    } catch (error) {
        const cancelled = operation.controller.signal.aborted;
        operation.status = cancelled ? 'cancelled' : 'failed';
        operation.stage = operation.status;
        operation.error = error instanceof Error ? error.message : String(error);
        console.error(error);
    } finally {
        trimOperations();
    }
}

export async function runPcbRouterDsl(
    path: string,
    dslFile: string,
    waitMs = 50_000,
) {
    await requireKicadPcbFile(path);
    const active = [...operations.values()].find(operation => operation.status === 'running');
    if (active) throw new Error(`PCB DSL operation is already running: ${active.id}`);
    const controller = new AbortController();
    let resolveDone!: () => void;
    const done = new Promise<void>(resolvePromise => { resolveDone = resolvePromise; });
    let operationId: string;
    do operationId = createOperationId('pcb-dsl'); while (operations.has(operationId));
    const operation: PcbDslOperation = {
        id: operationId,
        path: resolve(path),
        status: 'running',
        stage: 'starting',
        controller,
        artifactsDirectory: artifactsDirectoryFor(operationId),
        done,
    };
    operations.set(operation.id, operation);
    void runOperation(operation, dslFile).finally(resolveDone);
    return wait(operation, waitMs);
}

export async function listPcbDslOperations() {
    return Promise.all([...operations.values()].map(async operation => {
        const progress = operation.status === 'running'
            ? await readRoutingProgress(join(operation.artifactsDirectory, 'krt'))
            : undefined;
        return {
            operation_id: operation.id,
            kind: 'pcb-dsl' as const,
            status: operation.status,
            stage: operation.stage,
            target: operation.path,
            ...(operation.error ? { error: operation.error } : {}),
            ...(progress ? { progress } : {}),
        };
    }));
}

export async function waitPcbDsl(operationId: string, waitMs = 30_000) {
    const operation = operations.get(operationId);
    if (!operation) throw new Error(`PCB DSL operation not found: ${operationId}`);
    return wait(operation, waitMs);
}

export function cancelPcbDsl(operationId: string) {
    const operation = operations.get(operationId);
    if (!operation) throw new Error(`PCB DSL operation not found: ${operationId}`);
    if (operation.status !== 'running') return { status: operation.status, operation_id: operationId };
    operation.controller.abort();
    return { status: 'cancel_requested' as const, operation_id: operationId };
}

/** Stop in-flight routing before the server releases its transport. */
export async function disposePcbRouting() {
    const active = [...operations.values()].filter(operation => operation.status === 'running');
    for (const operation of active) operation.controller.abort();
    await Promise.all(active.map(operation => operation.done));
}
