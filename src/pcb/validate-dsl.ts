import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { validatePcbLayoutIntent } from 'eda-copilot-backend/pcb';
import { pcbSchematicGroups } from '../circuit/groups';
import { associatedSchematicPath } from './paths';
import { createPcbLayoutInput } from './layout-input';
import { collapseDiagnostics } from './dsl-text';

type Diagnostic = { code: string; severity: string; message: string };

const PCB_DSL_EXTENSIONS = ['.js', '.mjs'];

/** Offline check of a PCB layout DSL against the PCB and its schematic. Nothing is placed or written. */
export async function validatePcbDsl(pcbPath: string, file: string) {
    const extension = extname(file).toLowerCase();
    if (!PCB_DSL_EXTENSIONS.includes(extension)) {
        throw new Error(`not a PCB DSL file (expected ${PCB_DSL_EXTENSIONS.join(' or ')}; got ${extension || 'no extension'}): ${file}`);
    }
    const schematicPath = await associatedSchematicPath(pcbPath);
    const [code, input] = await Promise.all([
        readFile(file, 'utf8'),
        createPcbLayoutInput(pcbPath, schematicPath, true),
    ]);
    // The backend's designator-keyed lookups (name heuristics, connector mechanics) need a designator map;
    // createPcbLayoutInput keys footprints by footprint uuid, so components without one are dropped here.
    const dropped: string[] = [];
    const footprints = Object.fromEntries(input.circuit.components.flatMap(component => {
        const spec = component.footprint_uuid ? input.footprints[component.footprint_uuid] : undefined;
        if (!spec) dropped.push(component.designator);
        return spec ? [[component.designator, spec] as const] : [];
    }));
    const raw: Diagnostic[] = validatePcbLayoutIntent({ code, ...input, footprints }, pcbSchematicGroups(input.circuit));
    if (dropped.length) {
        raw.push({
            code: 'PCB_DSL_FOOTPRINT_LOOKUP',
            severity: 'warning',
            message: `No footprint spec for ${dropped.join(', ')}; designator-keyed footprint checks (name heuristics, connector mechanics) cannot see these parts.`,
        });
    }
    // Counts come from the raw diagnostics so collapsing never changes how many issues were found.
    const count = (severity: string) => raw.filter(item => item.severity === severity).length;
    const diagnostics = collapseDiagnostics(raw, input.circuit.components.map(component => component.designator));
    return {
        status: count('error') ? 'errors' as const : count('warning') ? 'warnings' as const : 'ok' as const,
        errors: count('error'), warnings: count('warning'), info: count('info'),
        diagnostics,
    };
}
