import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { TEMP_DIR } from './dirs';

/** Responses larger than this are written to a file and replaced by a short reference. */
export const MAX_INLINE_RESPONSE_BYTES = 8 * 1024;

export function textResult(value: unknown, compact = false) {
    return {
        content: [{
            type: 'text' as const,
            text: typeof value === 'string' ? value : JSON.stringify(value, null, compact ? undefined : 2) ?? 'null',
        }],
    };
}

function errorMessage(error: unknown) {
    return error instanceof Error ? error.message : String(error);
}

export function errorResult(error: unknown) {
    console.error(error);

    return {
        isError: true,
        content: [{
            type: 'text' as const,
            text: errorMessage(error),
        }],
    };
}

/** Fields an agent needs to keep even when the payload moves to a file. */
function inlineFields(value: unknown) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const record = value as Record<string, unknown>;
    return typeof record.operation_id === 'string' ? { operation_id: record.operation_id } : {};
}

/** Return a result inline when small, otherwise save the full text and return a reference. */
export async function spillingResult(value: unknown, compact = false) {
    const result = textResult(value, compact);
    const text = result.content[0].text;
    if (Buffer.byteLength(text) <= MAX_INLINE_RESPONSE_BYTES) return result;

    const isText = typeof value === 'string';
    try {
        const directory = join(TEMP_DIR, 'responses');
        const path = join(directory, `${randomUUID()}.${isText ? 'txt' : 'json'}`);
        await mkdir(directory, { recursive: true });
        await writeFile(path, text, { flag: 'wx' });
        return textResult({
            message: 'Response exceeds 8 KiB; full content saved to file.',
            path,
            mime_type: isText ? 'text/plain' : 'application/json',
            bytes: Buffer.byteLength(text),
            ...inlineFields(value),
        }, true);
    } catch (error) {
        console.error(error);
        return {
            ...textResult('Could not save the response to a file. Payload withheld; changes may already have been applied.'),
            isError: true,
        };
    }
}

export async function runTool(operation: () => Promise<unknown>) {
    try {
        return await spillingResult(await operation());
    } catch (error) {
        return errorResult(error);
    }
}

/** Like runCompactTool, but a run that ended with status 'failed' or 'cancelled' is returned with isError: true and its payload kept. */
export async function runOperationTool(operation: () => Promise<unknown>) {
    try {
        const value = await operation();
        const result = await spillingResult(value, true);
        const status = typeof value === 'object' && value !== null ? (value as { status?: unknown }).status : undefined;
        const failed = status === 'failed' || status === 'cancelled';
        return failed ? { ...result, isError: true } : result;
    } catch (error) {
        return errorResult(error);
    }
}

/** Serialize token-sensitive machine reports without indentation. */
export async function runCompactTool(operation: () => Promise<unknown>) {
    try {
        return await spillingResult(await operation(), true);
    } catch (error) {
        return errorResult(error);
    }
}
