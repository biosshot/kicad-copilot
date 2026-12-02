import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import sharp from 'sharp';
import { componentCacheDirectory } from '../components/cache';
import { convertComponent } from '../components/converter';
import { getSupportedKicadCli } from '../kicad/cli';
import { TEMP_DIR } from '../utils/dirs';
import { runProcessChecked } from '../utils/process';

const DEFAULT_LAYERS = ['F.Cu', 'B.Cu', 'F.SilkS', 'B.SilkS', 'Edge.Cuts'];

async function previewDirectory(prefix: string) {
    const directory = join(TEMP_DIR, 'previews', `${prefix}-${randomUUID().slice(0, 8)}`);
    await mkdir(directory, { recursive: true });
    return directory;
}

async function toPng(svgPath: string, pngPath: string, widthPx: number, background: string) {
    await sharp(await readFile(svgPath), { density: 200 })
        .resize({ width: widthPx, withoutEnlargement: false })
        .flatten({ background })
        .png()
        .toFile(pngPath);
}

/** Render a board with kicad-cli. Drawn from the saved file; zone fills are as last saved. */
export async function previewPcb(path: string, options: { layers?: string[]; width_px?: number } = {}) {
    const target = resolve(path);
    if (extname(target).toLowerCase() !== '.kicad_pcb') throw new Error('Expected a .kicad_pcb file.');
    const layers = options.layers?.length ? options.layers : DEFAULT_LAYERS;
    const cli = await getSupportedKicadCli();
    const directory = await previewDirectory('pcb');
    const svgPath = join(directory, 'board.svg');
    try {
        await runProcessChecked(cli.path, [
            'pcb', 'export', 'svg', '--layers', layers.join(','), '--mode-single',
            '--page-size-mode', '2', '--exclude-drawing-sheet', '--output', svgPath, target,
        ], { timeoutMs: 120_000 });
        const pngPath = join(directory, 'board.png');
        await toPng(svgPath, pngPath, options.width_px ?? 1600, '#ffffff');
        return {
            image_path: pngPath,
            svg_path: svgPath,
            layers,
            notes: ['Rendered by kicad-cli from the saved file. Zone fills are shown as last saved and are not refilled.'],
        };
    } catch (error) {
        await rm(directory, { recursive: true, force: true });
        throw error;
    }
}

/** Render every unit of a library symbol with pin numbers and names. */
export async function previewComponent(input: { part_uuid?: string | null; symbol_library?: string | null; symbol?: string | null }) {
    let library: string;
    let symbol: string;
    if (input.part_uuid) {
        const converted = await convertComponent(input.part_uuid);
        library = join(componentCacheDirectory(input.part_uuid), converted.symbol_file);
        symbol = converted.symbol_name;
    } else if (input.symbol_library && input.symbol) {
        library = resolve(input.symbol_library);
        if (extname(library).toLowerCase() !== '.kicad_sym') throw new Error('Expected a .kicad_sym file.');
        symbol = input.symbol;
    } else {
        throw new Error('Fill part_uuid, or symbol_library together with symbol.');
    }
    await readFile(library).catch(() => { throw new Error(`symbol library not found: ${library}`); });

    const cli = await getSupportedKicadCli();
    const directory = await previewDirectory('sym');
    try {
        await runProcessChecked(cli.path, [
            'sym', 'export', 'svg', '--symbol', symbol, '--include-hidden-pins', '--output', directory, library,
        ], { timeoutMs: 60_000 });
        const svgs = (await readdir(directory)).filter(name => name.toLowerCase().endsWith('.svg')).sort();
        if (!svgs.length) throw new Error(`kicad-cli rendered no SVG for symbol ${symbol}`);
        const images: string[] = [];
        for (const name of svgs) {
            const pngPath = join(directory, name.replace(/\.svg$/i, '.png'));
            await toPng(join(directory, name), pngPath, 900, '#ffffff');
            images.push(pngPath);
        }
        return { symbol, sections: images.length, images };
    } catch (error) {
        await rm(directory, { recursive: true, force: true });
        throw error;
    }
}
