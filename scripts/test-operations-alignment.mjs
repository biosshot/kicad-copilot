import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';

// Each bundle compiles real modules; dependencies named in `mocks` are replaced by the given source text.
async function load(entry, mocks) {
    const result = await build({
        stdin: { contents: entry, resolveDir: resolve('.'), loader: 'ts' },
        bundle: true, write: false, platform: 'node', format: 'esm', logLevel: 'silent',
        plugins: [{
            name: 'operation-mocks',
            setup(builder) {
                builder.onResolve({ filter: /.*/ }, args => {
                    if (args.path.startsWith('node:')) return { path: args.path, external: true };
                    if (Object.hasOwn(mocks, args.path)) return { path: args.path, namespace: 'mock' };
                    return undefined;
                });
                builder.onLoad({ filter: /.*/, namespace: 'mock' }, args => ({ contents: mocks[args.path], loader: 'js' }));
            },
        }],
    });
    return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
}

const workDir = await mkdtemp(join(tmpdir(), 'operations-alignment-'));
try {
    // Shared state for every bundle: mocks read it at call time.
    const s = globalThis.__alignment = { assembled: 0, gate: null, error: undefined, response: undefined, output: 'NEW', checkpoints: 0 };
    const dsl = join(workDir, 'layout.js');
    await writeFile(dsl, 'board.rect(10, 10)');

    // ---- 2. apply_operation on PCB layouts ----
    const layout = await load(`
        export { applyPcbLayout, makePcbLayout, waitPcbLayout, listPcbLayoutOperations } from './src/pcb/layout-operation';
    `, {
        '../kicad/pcb-writer': `export const fileHash = async () => 'hash';`,
        'eda-copilot-backend/pcb': `
            const s = globalThis.__alignment;
            export const makePcbLayout = async () => { if (s.error) throw s.error; return s.response; };
            export const disposeBackend = async () => {};`,
        './paths': `export const associatedSchematicPath = async () => 'board.kicad_sch';`,
        './import': `export const importPcbChanges = async () => {};`,
        './layout-input': `export const createPcbLayoutInput = async () => ({});`,
        './layout-cache': `
            export const acquireLayoutLock = async () => async () => {};
            export const clearActiveLayout = async () => {};
            export const readActiveLayout = async () => undefined;
            export const saveDataUrl = async () => undefined;
            export const savePreviewImageFiles = async () => ({});
            export const storeLayout = async () => {};
            export const writeActiveLayout = async () => {};`,
        '../operations/id': `
            import { randomBytes } from 'node:crypto';
            export const createOperationId = kind => kind + ':' + randomBytes(4).toString('hex');`,
        '../utils/mutation-queue': `export const enqueueMutation = fn => fn();`,
        './assemble': `
            const s = globalThis.__alignment;
            export const assemblePcbLayout = async () => { s.assembled++; if (s.gate) await s.gate; };`,
        './dsl-text': `export const looksLikeRoutingDsl = () => false;`,
    });
    const okResponse = { pcb: {}, toolReport: { status: 'ok' }, content: 'ok' };
    const issueResponse = { pcb: {}, toolReport: { status: 'error' }, content: 'layout has issues' };

    // Auto-applied layout: a repeated apply reports already_applied and writes nothing again.
    s.response = okResponse;
    const autoApplied = await layout.makePcbLayout('board.kicad_pcb', dsl, 1000);
    assert.equal(autoApplied.status, 'ok');
    assert.equal(autoApplied.applied, true);
    assert.equal(s.assembled, 1);
    const repeatAuto = await layout.applyPcbLayout(autoApplied.operation_id);
    assert.deepEqual(
        { status: repeatAuto.status, operation_id: repeatAuto.operation_id, applied: repeatAuto.applied, layout_id: repeatAuto.layout_id },
        { status: 'already_applied', operation_id: autoApplied.operation_id, applied: true, layout_id: autoApplied.layout_id },
    );
    assert.equal(s.assembled, 1, 'already_applied must not write the PCB');

    // Stored-but-unwritten layout: first apply writes, later applies report already_applied.
    s.response = issueResponse;
    const stored = await layout.makePcbLayout('board.kicad_pcb', dsl, 1000);
    assert.equal(stored.status, 'failed_with_layout');
    assert.equal(stored.apply_pending, true);
    assert.equal(s.assembled, 1, 'failed_with_layout must not be written before apply_operation');
    const firstApply = await layout.applyPcbLayout(stored.operation_id);
    assert.equal(firstApply.status, 'applied');
    assert.equal(firstApply.applied, true);
    assert.equal(firstApply.layout_id, stored.layout_id);
    assert.equal(s.assembled, 2);
    const secondApply = await layout.applyPcbLayout(stored.operation_id);
    assert.equal(secondApply.status, 'already_applied');
    assert.equal(s.assembled, 2);
    const waited = await layout.waitPcbLayout(stored.operation_id, 1000);
    assert.equal(waited.applied, true, 'wait_operation reports the layout as written after apply');
    assert.equal(waited.apply_pending, undefined);

    // Concurrent applies: the second call joins the write in flight instead of writing again.
    s.response = issueResponse;
    const contested = await layout.makePcbLayout('board.kicad_pcb', dsl, 1000);
    let release;
    s.gate = new Promise(resolve => { release = resolve; });
    const firstCall = layout.applyPcbLayout(contested.operation_id);
    const secondCall = await layout.applyPcbLayout(contested.operation_id);
    assert.deepEqual({ status: secondCall.status, stage: secondCall.stage }, { status: 'running', stage: 'applying' });
    release();
    s.gate = null;
    assert.equal((await firstCall).status, 'applied');
    assert.equal(s.assembled, 3, 'concurrent apply_operation calls must write the PCB once');

    // Nothing was generated (the layout threw): keep the clear error.
    s.error = new Error('solver crashed');
    await assert.rejects(layout.makePcbLayout('board.kicad_pcb', dsl, 1000), /solver crashed/);
    s.error = undefined;
    const failed = layout.listPcbLayoutOperations().at(-1);
    await assert.rejects(layout.applyPcbLayout(failed.operation_id), /nothing to apply/);

    // ---- 2. apply_operation routing by kind ----
    const control = await load(`
        export { applyOperation, cancelOperation, listOperations, waitOperation } from './src/operations/control';
    `, {
        '../analysis/lifecycle-operation': `export const cancelLifecycle = async () => ({}); export const listLifecycleOperations = () => []; export const waitLifecycle = async () => ({});`,
        '../analysis/pcb-operation': `export const cancelPcbAnalysis = () => ({}); export const listPcbAnalysisOperations = () => []; export const waitPcbAnalysis = async () => ({});`,
        '../pcb/layout-operation': `
            export const applyPcbLayout = async id => ({ status: 'applied', operation_id: id, applied: true });
            export const cancelPcbLayout = async () => ({});
            export const listPcbLayoutOperations = () => [];
            export const waitPcbLayout = async () => ({});`,
        '../routing/routing-operation': `export const cancelPcbDsl = () => ({}); export const listPcbDslOperations = async () => []; export const waitPcbDsl = async () => ({});`,
    });
    assert.deepEqual(await control.applyOperation('pcb-layout:0000abcd'), { status: 'applied', operation_id: 'pcb-layout:0000abcd', applied: true });
    for (const id of ['pcb-dsl:0000abcd', 'pcb-analysis:0000abcd', 'lifecycle:0000abcd']) {
        await assert.rejects(control.applyOperation(id), /no prepared result to apply/, id);
    }
    await assert.rejects(control.applyOperation('bogus'), /Invalid operation_id/);
    assert.deepEqual(await control.listOperations(), { operations: [] });

    // ---- 3. cancelled PCB analysis is an error result ----
    const analysis = await load(`
        export { cancelPcbAnalysis, runPcbAnalysis, waitPcbAnalysis } from './src/analysis/pcb-operation';
        export { runOperationTool } from './src/utils/tool-result';
    `, {
        'eda-copilot-backend/analyze': `
            export const renderAnalysisReport = () => ({ images: [], summary: { physicalAccuracy: 'x', calculations: [], checks: [], diagnostics: [] } });
            export const runAnalysisDsl = (_input, options) => new Promise((_resolve, reject) => {
                const abort = () => reject(new Error('aborted'));
                if (options.signal.aborted) abort();
                else options.signal.addEventListener('abort', abort, { once: true });
            });`,
        'sharp': `export default () => ({});`,
        '../operations/id': `
            import { randomBytes } from 'node:crypto';
            export const createOperationId = kind => kind + ':' + randomBytes(4).toString('hex');`,
        '../pcb/board-v2': `export const captureBoardV2 = async () => ({ board: {}, diagnostics: [] });`,
        '../pcb/dsl-text': `export const looksLikeRoutingDsl = () => false;`,
        '../utils/dirs': `export const TEMP_DIR = ${JSON.stringify(workDir)};`,
        './dirs': `export const TEMP_DIR = ${JSON.stringify(workDir)};`,
    });
    const board = join(workDir, 'board.kicad_pcb');
    await writeFile(board, '(kicad_pcb)');
    const started = await analysis.runPcbAnalysis(board, dsl, 10);
    assert.equal(started.status, 'running');
    assert.equal(analysis.cancelPcbAnalysis(started.operation_id).status, 'cancel_requested');
    const cancelled = await analysis.runOperationTool(() => analysis.waitPcbAnalysis(started.operation_id, 2000));
    assert.equal(cancelled.isError, true, 'cancelled analysis must be returned with isError');
    assert.equal(JSON.parse(cancelled.content[0].text).status, 'cancelled');

    // ---- 1, 4: routing checkpoint id and progress ----
    const routing = await load(`
        export { runPcbRouterDsl, waitPcbDsl, listPcbDslOperations } from './src/routing/routing-operation';
    `, {
        'eda-copilot-router': `
            import { mkdir, writeFile } from 'node:fs/promises';
            import { join } from 'node:path';
            const s = globalThis.__alignment;
            export const createHybridBackend = options => { s.krtDirectory = options.krt.artifactsDirectory; return {}; };
            export const run = async () => {
                await mkdir(s.krtDirectory, { recursive: true });
                const lines = Array.from({ length: 30 }, (_, index) => 'router line ' + index);
                await writeFile(join(s.krtDirectory, 'krt-route.stdout.log'), lines.join('\\n') + '\\n');
                if (s.gate) await s.gate;
                return { status: 'completed', operation: 'all', copper: { tracks: [], vias: [], zones: [] }, diagnostics: [], metrics: { elapsedMs: 1 } };
            };`,
        'eda-copilot-router/adapters/kicad': `
            export const importKiCadRoutingBoard = async () => ({ board: {}, context: {}, diagnostics: [] });
            export const applyKiCadRoutingResult = async (_context, _result, candidatePath) => ({ outputPath: candidatePath, diagnostics: [] });`,
        '../checkpoints/store': `
            const s = globalThis.__alignment;
            export const saveCheckpoint = async () => { s.checkpoints = (s.checkpoints ?? 0) + 1; return 'checkpoint-' + s.checkpoints; };`,
        '../kicad/pcb-reader': `
            import { readFile } from 'node:fs/promises';
            export const readPcb = async path => ({ path, source: await readFile(path, 'utf8').catch(() => ''), root: undefined });`,
        '../kicad/pcb-validation': `
            export const inspectPcbCandidate = async () => ({ report: {}, root: globalThis.__alignment.output });
            export const pcbDrcMetrics = () => ({ errorViolations: [] });`,
        '../kicad/pcb-writer': `
            import { writeFile } from 'node:fs/promises';
            import { createHash } from 'node:crypto';
            export const serializePcb = root => root;
            export const atomicWritePcb = async (path, _source, root) => { await writeFile(path, root); };
            export const sourceHash = buffer => createHash('sha256').update(buffer).digest('hex');`,
        '../pcb/paths': `export const requireKicadPcbFile = async () => {};`,
        '../utils/mutation-queue': `export const enqueueMutation = fn => fn();`,
        '../operations/id': `
            import { randomBytes } from 'node:crypto';
            export const createOperationId = kind => kind + ':' + randomBytes(4).toString('hex');`,
        '../utils/dirs': `export const TEMP_DIR = ${JSON.stringify(workDir)};`,
    });
    const routingBoard = join(workDir, 'routing-board.kicad_pcb');
    await writeFile(routingBoard, 'SRC');
    const r = s;

    // Applied result carries the checkpoint created before the write.
    const applied = await routing.runPcbRouterDsl(routingBoard, dsl, 5000);
    assert.equal(applied.status, 'completed');
    assert.equal(applied.applied, true);
    assert.equal(applied.checkpointId, 'checkpoint-1');
    assert.equal(await readFile(routingBoard, 'utf8'), 'NEW');

    // Unchanged board: nothing written, no checkpoint, no checkpointId.
    r.output = 'NEW';
    const unchanged = await routing.runPcbRouterDsl(routingBoard, dsl, 5000);
    assert.equal(unchanged.applied, false);
    assert.equal('checkpointId' in unchanged, false);
    assert.equal(r.checkpoints, 1, 'no checkpoint when nothing was written');

    // Running operation exposes a bounded log tail.
    r.output = 'NEWER';
    let releaseRouting;
    r.gate = new Promise(resolve => { releaseRouting = resolve; });
    const running = await routing.runPcbRouterDsl(routingBoard, dsl, 300);
    assert.equal(running.status, 'running');
    assert.equal(running.progress.log_tail.length, 20);
    assert.equal(running.progress.log_tail.at(-1), 'router line 29');
    assert.ok(Buffer.byteLength(JSON.stringify(running)) < 2048 + 512, 'progress stays bounded');
    const listed = (await routing.listPcbDslOperations()).find(item => item.operation_id === running.operation_id);
    assert.equal(listed.progress.log_tail.at(-1), 'router line 29');
    releaseRouting();
    r.gate = null;
    const done = await routing.waitPcbDsl(running.operation_id, 5000);
    assert.equal(done.status, 'completed');
    assert.equal(done.checkpointId, 'checkpoint-2');

    console.log('Operation alignment tests passed');
} finally {
    await rm(workDir, { recursive: true, force: true });
}
