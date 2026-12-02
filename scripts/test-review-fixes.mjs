import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

// Bundles the pure modules touched by the review fixes (external packages are resolved at runtime).
await mkdir(resolve('.test-output'), { recursive: true });
const dir = await mkdtemp(resolve('.test-output/review-fixes-'));
try {
    const bundle = join(dir, 'review-fixes.mjs');
    await build({
        stdin: {
            contents: [
                "export { signalNameProblem, globalSignal } from './src/kicad/scoped-signals';",
                "export { collapseDiagnostics, looksLikeRoutingDsl } from './src/pcb/dsl-text';",
                "export { gateLifecycleResult } from './src/analysis/lifecycle-operation';",
                "export { lifecycleSourcesAvailable } from './src/analysis/kicad-happy';",
                "export { applyBoardAssemble } from './src/kicad/board-assemble';",
                "export { parseSExpression, printSExpression } from './src/kicad/sexpr/ast';",
            ].join('\n'),
            resolveDir: resolve('.'),
            loader: 'ts',
        },
        outfile: bundle, bundle: true, packages: 'external', platform: 'node', format: 'esm', logLevel: 'silent',
    });
    const {
        signalNameProblem, globalSignal, collapseDiagnostics, looksLikeRoutingDsl,
        gateLifecycleResult, lifecycleSourcesAvailable, applyBoardAssemble, parseSExpression, printSExpression,
    } = await import(pathToFileURL(bundle).href);

    // signalNameProblem: valid names
    for (const name of ['', 'NC', '+3V3', 'global:+3V3', 'local:sheet:RESET', 'hier_input:adc:AIN', 'Net-(U1-Pad1)',
        '~{RESET}', 'VBUS A/B', 'say "hi"', 'back\\slash', 'nonsense:x']) {
        assert.equal(signalNameProblem(name), undefined, `expected valid: ${JSON.stringify(name)}`);
    }
    // signalNameProblem: invalid names
    for (const name of ['nonsense:::x', 'a:::b', 'bad\nname', 'tab\tname', 'bell\u0007']) {
        assert.notEqual(signalNameProblem(name), undefined, `expected invalid: ${JSON.stringify(name)}`);
    }
    assert.equal(globalSignal('+3V3'), '+3V3');
    assert.equal(globalSignal('NC'), 'global:NC');
    assert.equal(globalSignal('local:a:b'), 'global:local:a:b');

    // collapseDiagnostics: designator-only differences merge, other text is untouched
    const designators = ['R1', 'R2', 'R3', 'U1', 'R9'];
    const collapsed = collapseDiagnostics([
        { code: 'C1', severity: 'warning', message: 'R1 has no courtyard.' },
        { code: 'C1', severity: 'warning', message: 'R2 has no courtyard.' },
        { code: 'C1', severity: 'warning', message: 'R3 has no courtyard.' },
        { code: 'E1', severity: 'error', message: 'U1 pin 3 is unknown.' },
        { code: 'V1', severity: 'info', message: 'R9 value is 10k.' },
    ], designators);
    assert.equal(collapsed.length, 3);
    assert.equal(collapsed[0].message, 'R1 has no courtyard. Also reported for: R2, R3.');
    assert.equal(collapsed[0].severity, 'warning');
    assert.equal(collapsed[1].message, 'U1 pin 3 is unknown.');
    assert.equal(collapsed[2].message, 'R9 value is 10k.');

    const differentValues = collapseDiagnostics([
        { code: 'V1', severity: 'info', message: 'R1 is 10k.' },
        { code: 'V1', severity: 'info', message: 'R2 is 22k.' },
    ], designators);
    assert.equal(differentValues.length, 2, 'messages differing by non-designator text must not merge');

    const noDesignator = collapseDiagnostics([
        { code: 'N', severity: 'info', message: 'Generic note.' },
        { code: 'N', severity: 'info', message: 'Generic note.' },
    ], designators);
    assert.equal(noDesignator.length, 2, 'messages without a known designator stay untouched');
    assert.equal(noDesignator[0].message, 'Generic note.');

    const unknownRef = collapseDiagnostics([
        { code: 'Q', severity: 'warning', message: 'X9 is odd.' },
        { code: 'Q', severity: 'warning', message: 'X9 is odd.' },
    ], designators);
    assert.equal(unknownRef.length, 2, 'refs that are not known designators are not merged');

    // lifecycleSourcesAvailable: only truthy, ok sources count
    assert.equal(lifecycleSourcesAvailable(undefined), false);
    assert.equal(lifecycleSourcesAvailable([]), false);
    assert.equal(lifecycleSourcesAvailable(['']), false);
    assert.equal(lifecycleSourcesAvailable(['lcsc']), true);
    assert.equal(lifecycleSourcesAvailable({}), false);
    assert.equal(lifecycleSourcesAvailable({ lcsc: { ok: false } }), false);
    assert.equal(lifecycleSourcesAvailable({ lcsc: { ok: true } }), true);

    // gateLifecycleResult: no source skips lookups, keeps non-lifecycle findings
    const other = { severity: 'warning', message: 'Rail has no source.' };
    const offline = gateLifecycleResult({
        status: 'pass', summary: 'No actionable Lifecycle findings.', skipped: [],
        findings: [other], lifecycle: { sources_available: [] },
    });
    assert.equal(offline.status, 'warn');
    assert.equal(offline.skipped.length, 1);
    assert.match(offline.skipped[0], /no lifecycle source available/);
    assert.deepEqual(offline.findings, [other]);

    const failing = gateLifecycleResult({
        status: 'fail', summary: 'Lifecycle: 1 error.', skipped: [],
        findings: [other], lifecycle: { sources_available: [null] },
    });
    assert.equal(failing.status, 'fail', 'an existing fail status is not downgraded');
    assert.equal(failing.skipped.length, 1);

    const online = gateLifecycleResult({
        status: 'pass', summary: 'No actionable Lifecycle findings.', skipped: [],
        findings: [], lifecycle: { sources_available: ['lcsc'] },
    });
    assert.equal(online.status, 'pass');
    assert.equal(online.skipped.length, 0);

    const noLifecycle = gateLifecycleResult({ status: 'pass', summary: 'x', skipped: [] });
    assert.equal(noLifecycle.status, 'pass');

    // looksLikeRoutingDsl: only executable calls count
    assert.equal(looksLikeRoutingDsl('drc();'), true);
    assert.equal(looksLikeRoutingDsl('await runAll({ nets: [] });'), true);
    assert.equal(looksLikeRoutingDsl('drc ( x )'), true);
    assert.equal(looksLikeRoutingDsl('// runAll()\nplace("R1");'), false);
    assert.equal(looksLikeRoutingDsl('/* drc( */ place("R1");'), false);
    assert.equal(looksLikeRoutingDsl('const s = "drc(";'), false);
    assert.equal(looksLikeRoutingDsl("const s = 'runAll(';"), false);
    assert.equal(looksLikeRoutingDsl('const s = `drc(`;'), false);
    assert.equal(looksLikeRoutingDsl('const url = "http://x"; drc();'), true);
    assert.equal(looksLikeRoutingDsl('place("R1", { side: "top" });'), false);


    // applyBoardAssemble: re-running a layout replaces generated mounting holes instead of duplicating them
    {
        const board = parseSExpression('(kicad_pcb (version 20240108) (generator "x"))');
        const root = Array.isArray(board) && Array.isArray(board[0]) && board.length === 1 ? board[0] : board;
        const layout = { vias: [{ x: 1, y: 1, diameter: 3, drill: 2.2 }, { x: 9, y: 1, diameter: 3, drill: 2.2 }] };
        for (let run = 0; run < 3; run++) applyBoardAssemble(root, 20240108, layout);
        const references = printSExpression(root).match(/\(property "Reference" "#HOLE_\d+"/g) ?? [];
        assert.deepEqual(references.sort(), ['(property "Reference" "#HOLE_1"', '(property "Reference" "#HOLE_2"'],
            'three layout runs leave exactly one footprint per hole');
        applyBoardAssemble(root, 20240108, { vias: [{ x: 1, y: 1, diameter: 3, drill: 2.2 }] });
        assert.equal((printSExpression(root).match(/#HOLE_/g) ?? []).length, 1, 'removed holes disappear on re-layout');
    }

    console.log('test-review-fixes: all assertions passed');
} finally {
    await rm(dir, { recursive: true, force: true });
}
