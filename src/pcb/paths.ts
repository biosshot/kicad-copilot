import { access, stat } from 'node:fs/promises';
import { basename, dirname, extname, resolve } from 'node:path';

async function exists(path: string) {
    return access(path).then(() => true, () => false);
}

/** Reject non-PCB paths and missing files before any PCB tool reads or writes the board. */
export async function requireKicadPcbFile(path: string) {
    const target = resolve(path);
    const extension = extname(target).toLowerCase();
    if (extension !== '.kicad_pcb') {
        throw new Error(`expected a .kicad_pcb file; got ${extension || 'a file without an extension'}: ${target}`);
    }
    const info = await stat(target).catch(() => undefined);
    if (!info?.isFile()) throw new Error(`PCB file not found: ${target}`);
    return target;
}

export async function associatedSchematicPath(pcbPathInput: string, override?: string | null) {
    const pcbPath = resolve(pcbPathInput);
    if (extname(pcbPath).toLowerCase() !== '.kicad_pcb') throw new Error('expected .kicad_pcb path');
    if (override) {
        const target = resolve(override);
        if (extname(target).toLowerCase() !== '.kicad_sch') throw new Error('expected .kicad_sch path');
        if (!(await exists(target))) throw new Error(`path not found: ${target}`);
        return target;
    }
    const target = resolve(dirname(pcbPath), `${basename(pcbPath, '.kicad_pcb')}.kicad_sch`);
    if (!(await exists(target))) throw new Error(`associated schematic not found: ${target}`);
    return target;
}
