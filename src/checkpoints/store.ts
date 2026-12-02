import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { CACHE_DIR } from '../utils/dirs';

type Checkpoint = {
    id: string;
    created_at: string;
    description: string;
};

type CheckpointMetadata = {
    path: string;
    checkpoints: Checkpoint[];
};

function normalizedPath(path: string) {
    const absolute = resolve(path);
    return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

function checkpointDirectory(path: string) {
    const key = createHash('sha256').update(normalizedPath(path)).digest('hex');
    return join(CACHE_DIR, 'checkpoints', key);
}

function metadataPath(path: string) {
    return join(checkpointDirectory(path), 'metadata.json');
}

function snapshotPath(path: string, id: string) {
    return join(checkpointDirectory(path), `${id}.snapshot`);
}

// Each checkpoint is published as its own immutable record. Unique filenames and
// atomic publication avoid a shared read-modify-write or a lock that can survive
// a crashed process. metadata.json remains readable for caches from older builds.
async function readMetadata(path: string): Promise<CheckpointMetadata> {
    const directory = checkpointDirectory(path);
    const source = await readFile(metadataPath(path), 'utf8').catch((error) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
    });
    let legacy: CheckpointMetadata = { path: resolve(path), checkpoints: [] };
    if (source) {
        try {
            legacy = JSON.parse(source) as CheckpointMetadata;
            if (!Array.isArray(legacy.checkpoints) || legacy.checkpoints.some(item => !item
                || typeof item.id !== 'string' || typeof item.created_at !== 'string'
                || typeof item.description !== 'string')) throw new Error('invalid checkpoints');
        } catch { throw new Error('invalid checkpoint metadata'); }
    }
    const files = await readdir(directory).catch((error) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
    });
    const records = await Promise.all(files.filter(name => /^[a-z0-9]+-[a-f0-9]{8}\.checkpoint\.json$/.test(name)).map(async name => {
        try {
            const record = JSON.parse(await readFile(join(directory, name), 'utf8')) as Checkpoint;
            if (record.id !== name.slice(0, -'.checkpoint.json'.length)
                || typeof record.created_at !== 'string' || typeof record.description !== 'string') throw new Error('invalid checkpoint');
            return record;
        } catch { throw new Error('invalid checkpoint metadata'); }
    }));
    const checkpoints = [...records, ...legacy.checkpoints];
    checkpoints.sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
    return { path: resolve(path), checkpoints };
}

async function saveCheckpointBytes(path: string, bytes: Buffer, description: string) {
    const id = `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
    const checkpoint = {
        id,
        created_at: new Date().toISOString(),
        description,
    } satisfies Checkpoint;
    const directory = checkpointDirectory(path);
    await mkdir(directory, { recursive: true });
    await writeFile(snapshotPath(path, id), bytes, { flag: 'wx' });

    try {
        // Only the rename publishes the record; readers cannot see partial JSON.
        const temporary = join(directory, `.${id}.${randomUUID()}.tmp`);
        try {
            await writeFile(temporary, `${JSON.stringify(checkpoint)}\n`, { flag: 'wx' });
            await rename(temporary, join(directory, `${id}.checkpoint.json`));
        } finally {
            // A failed cleanup must not invalidate an already published record.
            await rm(temporary, { force: true }).catch(() => undefined);
        }
    } catch (error) {
        await rm(snapshotPath(path, id), { force: true });
        throw error;
    }

    return id;
}

const CHECKPOINT_EXTENSIONS = ['.kicad_sch', '.kicad_pcb'];

function requireCheckpointFile(path: string) {
    const target = resolve(path);
    const extension = extname(target).toLowerCase();
    if (!CHECKPOINT_EXTENSIONS.includes(extension)) {
        throw new Error(`checkpoints support ${CHECKPOINT_EXTENSIONS.join(' and ')} files; got ${extension || 'a file without an extension'}: ${target}`);
    }
    return target;
}

async function requireExistingFile(target: string) {
    const info = await stat(target).catch((error) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`file not found: ${target}`);
        throw error;
    });
    if (!info.isFile()) throw new Error(`file not found: ${target}`);
}

export async function listCheckpoints(path: string, limit = 20, page = 1) {
    const target = resolve(path);
    await requireExistingFile(target);
    const metadata = await readMetadata(target);
    const start = (page - 1) * limit;
    const checkpoints = metadata.checkpoints.slice(start, start + limit).map(({ id, created_at, description }) => ({
        id,
        created_at,
        description,
    }));
    return {
        checkpoints,
        page,
        limit,
        total: metadata.checkpoints.length,
        total_pages: Math.ceil(metadata.checkpoints.length / limit),
    };
}

export async function saveCheckpoint(path: string, description = 'Manual checkpoint') {
    const target = requireCheckpointFile(path);
    const bytes = await readFile(target).catch(() => {
        throw new Error(`path not found: ${target}`);
    });
    const resolvedDescription = description.trim() || 'Manual checkpoint';
    if (resolvedDescription.length > 100) throw new Error('checkpoint description exceeds 100 characters');
    return saveCheckpointBytes(target, bytes, resolvedDescription);
}

export async function restoreCheckpoint(path: string, id: string) {
    const target = resolve(path);
    const metadata = await readMetadata(target);
    if (!metadata.checkpoints.some((checkpoint) => checkpoint.id === id)) {
        throw new Error(`checkpoint not found: ${id}`);
    }

    const [currentBytes, checkpointBytes] = await Promise.all([
        readFile(target).catch(() => {
            throw new Error(`path not found: ${target}`);
        }),
        readFile(snapshotPath(target, id)).catch(() => {
            throw new Error(`checkpoint data not found: ${id}`);
        }),
    ]);
    await saveCheckpointBytes(target, currentBytes, 'Before restore_checkpoint');

    const currentAfterCheckpoint = await readFile(target);
    if (!currentAfterCheckpoint.equals(currentBytes)) throw new Error('file changed during operation');

    const temporary = join(
        dirname(target),
        `.${basename(target)}.${randomUUID()}.restore`,
    );
    try {
        await writeFile(temporary, checkpointBytes, { flag: 'wx' });
        await rename(temporary, target);
    } finally {
        await rm(temporary, { force: true });
    }

    return 'ok';
}
