import { readFile } from 'node:fs/promises';
import { validatePcbLayoutIntent } from 'eda-copilot-backend/pcb';
import { pcbSchematicGroups } from '../circuit/groups';
import { associatedSchematicPath } from './paths';
import { createPcbLayoutInput } from './layout-input';

/** Offline check of a PCB layout DSL against the PCB and its schematic. Nothing is placed or written. */
export async function validatePcbDsl(pcbPath: string, file: string) {
    const schematicPath = await associatedSchematicPath(pcbPath);
    const [code, input] = await Promise.all([
        readFile(file, 'utf8'),
        createPcbLayoutInput(pcbPath, schematicPath, true),
    ]);
    const diagnostics = validatePcbLayoutIntent({ code, ...input }, pcbSchematicGroups(input.circuit));
    const count = (severity: string) => diagnostics.filter(item => item.severity === severity).length;
    return {
        status: count('error') ? 'errors' as const : count('warning') ? 'warnings' as const : 'ok' as const,
        errors: count('error'), warnings: count('warning'), info: count('info'),
        diagnostics,
    };
}
