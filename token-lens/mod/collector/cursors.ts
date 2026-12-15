import { hex } from './credential.ts';
import type { ParseState } from './parse-chunk.ts';
import { isParseState, newParseState } from './parse-chunk.ts';
import type { CollectorPort } from './port.ts';
import { MAX_AGE_MS } from './transcripts.ts';

/**
 * The cursors (spec §5.4): one file per transcript, under its credential's
 * epoch, `cursors/<epoch>/<first 32 hex of SHA-256(path)>.json`, holding
 * `{v: 1, path, state}`. A new credential has a new epoch, so no cursors:
 * everything on disk is unsent under it, which is the backfill (spec §5.2).
 */

function cursorsDir(data: string): string {
    return `${data}/cursors`;
}

export async function cursorPath(
    port: CollectorPort,
    data: string,
    epoch: string,
    transcript: string,
): Promise<string> {
    return `${cursorsDir(data)}/${epoch}/${hex(await port.sha256(transcript)).slice(0, 32)}.json`;
}

/**
 * A file's stored state, validated: a cursor that is missing, damaged, names
 * another file, or points past the file's end (the file was replaced) starts
 * the file over. Resending is harmless: ingest ignores what it has.
 */
export async function loadCursor(
    port: CollectorPort,
    cursor: string,
    path: string,
    size: number,
): Promise<ParseState> {
    const text = await port.readText(cursor);
    if (text === undefined) {
        return newParseState();
    }
    try {
        const value = JSON.parse(text) as { v?: unknown; path?: unknown; state?: unknown } | null;
        if (
            value?.v === 1 &&
            value.path === path &&
            isParseState(value.state) &&
            value.state.offset <= size
        ) {
            return value.state;
        }
    } catch {
        // Damaged: start over.
    }
    return newParseState();
}

export function cursorText(path: string, state: ParseState): string {
    return JSON.stringify({ v: 1, path, state });
}

/**
 * Deletes every other epoch's folder, and this epoch's cursors untouched for
 * 30 days (spec §5.2, §5.4). A sweep leaves transcripts that old alone, so a
 * pruned cursor's file is read again only if it changes, and then from the
 * start: a resend the app ignores. Run by the lock's holder, so no sender is
 * writing cursors meanwhile; one that lost the lock mid-send may write an old
 * epoch's folder again, for the next sweep to delete.
 */
export async function tidyCursors(
    port: CollectorPort,
    data: string,
    epoch: string,
    now: number,
): Promise<void> {
    const root = cursorsDir(data);
    for (const entry of await port.list(root)) {
        const path = `${root}/${entry.name}`;
        if (entry.kind !== 'dir') {
            continue;
        }
        if (entry.name !== epoch) {
            await removeTree(port, path);
            continue;
        }
        for (const cursor of await port.list(path)) {
            if (cursor.kind === 'file' && cursor.mtimeMs < now - MAX_AGE_MS) {
                await port.remove(`${path}/${cursor.name}`);
            }
        }
    }
}

/** Removes a folder and what is in it: `$.fs` removes only files and empty folders. */
async function removeTree(port: CollectorPort, dir: string): Promise<void> {
    for (const entry of await port.list(dir)) {
        const path = `${dir}/${entry.name}`;
        if (entry.kind === 'dir') {
            await removeTree(port, path);
        } else {
            await port.remove(path);
        }
    }
    await port.remove(dir);
}
