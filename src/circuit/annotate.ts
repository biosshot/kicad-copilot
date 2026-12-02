import { readFile } from 'node:fs/promises';
import { basename, dirname, extname, relative } from 'node:path';
import { saveCheckpoint } from '../checkpoints/store';
import { atom, findChild, parseSExpression } from '../kicad/sexpr/ast';
import { findLists, quoteSExpression } from '../kicad/sexpr/scan';
import { children } from '../kicad/schematic-assets';
import { projectRootSchematic, reachableSchematicFiles } from '../kicad/schematic-reader';
import { applySourceEdits, mutateSchematic, withSchematicChanges, type SourceEdit } from '../kicad/schematic-writer';

export type AnnotateMode = 'preserve' | 'resequence';

type Entry = {
    fileIndex: number;
    path: string;
    reference: string;
    unit: number;
    libId: string;
    x: number;
    y: number;
    symbolStart: number;
    symbolEnd: number;
    symbolText: string;
    nextReference?: string;
};
type Part = { entries: Entry[]; prefix: string; number?: number; assigned?: string };

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function unitCounts(source: string) {
    const counts = new Map<string, number>();
    const library = findLists(source, 'lib_symbols')[0];
    if (!library) return counts;
    for (const symbol of children(parseSExpression(library.text), 'symbol')) {
        const name = atom(symbol[1]) ?? '';
        const units = children(symbol, 'symbol')
            .map(part => Number(/_(\d+)_\d+$/.exec(atom(part[1]) ?? '')?.[1] ?? 0));
        counts.set(name, Math.max(1, ...units));
    }
    return counts;
}

function referenceParts(reference: string) {
    const prefix = reference.replace(/[\d?]+$/, '');
    const digits = /(\d+)$/.exec(reference)?.[1];
    return { prefix, number: digits === undefined ? undefined : Number(digits) };
}

/**
 * Assign designators across every sheet of the project. Prefixes are kept exactly; only the
 * trailing number changes. Units of one multi-unit part share a designator.
 */
export async function annotateDesignators(path: string, mode: AnnotateMode = 'preserve') {
    const extension = extname(path).toLowerCase();
    if (extension !== '.kicad_sch') {
        throw new Error(`annotate_designators expects a .kicad_sch file; got ${extension || 'a file without an extension'}: ${path}`);
    }
    const rootPath = await projectRootSchematic(path);
    const projectName = basename(rootPath, '.kicad_sch');
    const files = await reachableSchematicFiles(rootPath);
    const sources = await Promise.all(files.map(file => readFile(file, 'utf8')));

    const entries: Entry[] = [];
    const unitsByLibId = new Map<string, number>();
    sources.forEach((source, fileIndex) => {
        for (const [name, count] of unitCounts(source)) unitsByLibId.set(name, count);
        for (const range of findLists(source, 'symbol')) {
            const node = parseSExpression(range.text);
            const libId = atom(findChild(node, 'lib_id')?.[1]);
            if (!libId) continue;
            const at = findChild(node, 'at');
            const unit = Number(atom(findChild(node, 'unit')?.[1]) ?? 1);
            for (const project of children(findChild(node, 'instances') ?? [], 'project')) {
                if (atom(project[1]) !== projectName) continue;
                for (const record of children(project, 'path')) {
                    const reference = atom(findChild(record, 'reference')?.[1]) ?? '';
                    if (!reference || reference.startsWith('#')) continue;
                    entries.push({
                        fileIndex, path: atom(record[1]) ?? '', reference,
                        unit: Number(atom(findChild(record, 'unit')?.[1]) ?? unit),
                        libId, x: Number(atom(at?.[1]) ?? 0), y: Number(atom(at?.[2]) ?? 0),
                        symbolStart: range.start, symbolEnd: range.end, symbolText: range.text,
                    });
                }
            }
        }
    });

    entries.sort((a, b) => a.fileIndex - b.fileIndex || a.path.localeCompare(b.path) || a.y - b.y || a.x - b.x);

    const parts: Part[] = [];
    for (const entry of entries) {
        const { prefix, number } = referenceParts(entry.reference);
        const open = parts.find(part => {
            if (part.entries[0].libId !== entry.libId || part.entries[0].path !== entry.path) return false;
            if (part.entries.some(other => other.unit === entry.unit)) return false;
            if (number !== undefined) return part.number === number && part.prefix === prefix;
            return part.number === undefined && part.prefix === prefix
                && part.entries.length < (unitsByLibId.get(entry.libId) ?? 1);
        });
        if (open) open.entries.push(entry);
        else parts.push({ entries: [entry], prefix, number });
    }

    const claimed = new Set<string>();
    if (mode === 'preserve') {
        for (const part of parts) {
            if (part.number === undefined || !part.prefix) continue;
            const reference = `${part.prefix}${part.number}`;
            if (claimed.has(reference)) continue;
            claimed.add(reference);
            part.assigned = reference;
        }
    }
    const counters = new Map<string, number>();
    for (const part of parts) {
        if (part.assigned || !part.prefix) continue;
        let next = counters.get(part.prefix) ?? 1;
        while (claimed.has(`${part.prefix}${next}`)) next += 1;
        counters.set(part.prefix, next + 1);
        part.assigned = `${part.prefix}${next}`;
        claimed.add(part.assigned);
    }

    const changes: Array<{ sheet: string; from: string; to: string }> = [];
    for (const part of parts) {
        if (!part.assigned) continue;
        for (const entry of part.entries) {
            if (entry.reference === part.assigned) continue;
            entry.nextReference = part.assigned;
            changes.push({
                sheet: relative(dirname(rootPath), files[entry.fileIndex]) || basename(files[entry.fileIndex]),
                from: entry.reference, to: part.assigned,
            });
        }
    }
    const summary = { mode, root: rootPath, parts: parts.length, changed: changes.length, changes: changes.slice(0, 200) };
    if (!changes.length) return { ...summary, status: 'unchanged' as const };

    const changedFiles = [...new Set(entries.filter(entry => entry.nextReference).map(entry => entry.fileIndex))];
    await withSchematicChanges(async () => {
        for (const fileIndex of changedFiles) {
            await saveCheckpoint(files[fileIndex], 'Before annotate_designators');
            await mutateSchematic(files[fileIndex], current => {
                if (current !== sources[fileIndex]) throw new Error(`file changed during annotation: ${files[fileIndex]}`);
                const bySymbol = new Map<number, Entry[]>();
                for (const entry of entries) {
                    if (entry.fileIndex !== fileIndex || !entry.nextReference) continue;
                    bySymbol.set(entry.symbolStart, [...(bySymbol.get(entry.symbolStart) ?? []), entry]);
                }
                const edits: SourceEdit[] = [];
                for (const symbolEntries of bySymbol.values()) {
                    let text = symbolEntries[0].symbolText;
                    for (const entry of symbolEntries) {
                        text = text.replace(
                            new RegExp(`(\\(path\\s+${escapeRegex(quoteSExpression(entry.path))}\\s+\\(reference\\s+)"(?:\\\\.|[^"\\\\])*"`),
                            (_match, head: string) => `${head}${quoteSExpression(entry.nextReference!)}`,
                        );
                    }
                    // The Reference field mirrors the first instance for tools that do not read instances.
                    text = text.replace(
                        /(\(property\s+"Reference"\s+)"(?:\\.|[^"\\])*"/,
                        (_match, head: string) => `${head}${quoteSExpression(symbolEntries[0].nextReference!)}`,
                    );
                    edits.push({ start: symbolEntries[0].symbolStart, end: symbolEntries[0].symbolEnd, text });
                }
                return applySourceEdits(current, edits);
            });
        }
    });
    return { ...summary, status: 'ok' as const, next: 'Run import_pcb_changes to carry new designators into the PCB.' };
}
