import type { ItemsSize } from './batch.ts';
import { addSizes, BATCH_LIMITS, fitsLimits, itemCount, NO_ITEMS, recordsBody } from './batch.ts';
import { credentialEpoch, readCredential } from './credential.ts';
import { cursorPath, loadCursor } from './cursors.ts';
import { readExclusions, windowsOf } from './exclusions.ts';
import type { ParseState } from './parse-chunk.ts';
import type { CollectorPort } from './port.ts';
import type { SkillInvocationItem, UsageRecordItem } from './records.ts';
import { storedRepository } from './repository.ts';
import { isBlocked, loadSenderState } from './status.ts';
import { sessionFiles, sessionOf } from './transcripts.ts';
import type { WindowFile } from './window.ts';
import { nextWindow } from './window.ts';

/**
 * The `session.end` flush (spec §5.2): the session's unsent records, written
 * to files that a detached `sh` posts after the process exits, since the
 * hooks of `session.end` share 1.5 s. It never moves a cursor, so the next
 * sweep sends them again, a no-op at the app (`INSERT IGNORE`). It takes no
 * lock and writes no state: whatever else runs, the cursors stay the truth.
 */

/** The ending session. */
export interface Flush {
    /** `${CLAUDE_PLUGIN_DATA}`, absolute. */
    data: string;
    /** The session's main transcript; its subagents' files lie beside it. */
    transcriptPath: string;
    /** The plugin's folder: the `sh` is its `scripts/flush.sh`. */
    pluginRoot: string;
    /** Names this flush's files apart from another session's. */
    writer: string;
    /** No packing past this, epoch ms: what is packed by then is handed off. */
    deadline: number;
}

/** At most this many batches: what doesn't fit waits for the next sweep. */
export const MAX_FLUSH_BATCHES = 4;

/** Where the flush's bodies wait for the detached `sh`. */
export function flushDir(data: string): string {
    return `${data}/flush`;
}

/** A flush file older than this was left by an `sh` that died: the sweep deletes it. */
export const FLUSH_STALE_MS = 10 * 60 * 1000;

/**
 * How long starting the `sh` may take: it returns as soon as its loop is in
 * the background (milliseconds, measured on 2.1.346).
 */
const SPAWN_TIMEOUT_MS = 500;

/**
 * Writes the session's unsent records to `flush/` in batches, and starts
 * `scripts/flush.sh` to post them in the background. Answers how many batches
 * it handed off: none without a credential, while sending is stopped or
 * paused, or for a session whose repository isn't resolved (never sent with
 * a guessed null). Records inside an exclusion window are left out.
 */
export async function flushOnEnd(port: CollectorPort, flush: Flush): Promise<number> {
    const { data, deadline } = flush;
    const session = sessionOf(flush.transcriptPath);
    if (session === null) {
        return 0;
    }
    const credential = await readCredential(port, data);
    if (credential === null) {
        return 0;
    }
    const epoch = await credentialEpoch(port, credential.secret);
    const state = await loadSenderState(port, data);
    const now = await port.now();
    if (isBlocked(state, epoch, now)) {
        return 0;
    }
    const repository = await storedRepository(port, data, session.sessionId);
    if (repository === undefined) {
        return 0;
    }

    const batches: string[] = [];
    let usage: UsageRecordItem[] = [];
    let skills: SkillInvocationItem[] = [];
    let size: ItemsSize = NO_ITEMS;
    const close = () => {
        if (itemCount(size) > 0) {
            batches.push(recordsBody(usage, skills));
        }
        usage = [];
        skills = [];
        size = NO_ITEMS;
    };
    const found = await sessionFiles(port, [flush.transcriptPath]);
    // As a pass reads it, once the files' sizes are fixed (spec §5.7).
    const excluded = windowsOf(await readExclusions(port, data), repository);
    files: for (const { path, size: fileSize } of found) {
        const file: WindowFile = { path, size: fileSize, repository, excluded };
        const cursor = await cursorPath(port, data, epoch, path);
        let read: ParseState = await loadCursor(port, cursor, path, fileSize);
        for (;;) {
            if ((await port.now()) >= deadline) {
                break files;
            }
            const room = size;
            const next = await nextWindow(
                port,
                file,
                read,
                unit => fitsLimits(addSizes(room, unit), BATCH_LIMITS),
                now,
            );
            if (next.kind === 'end') {
                break;
            }
            if (!fitsLimits(addSizes(size, next.unit.size), BATCH_LIMITS)) {
                close();
                if (batches.length === MAX_FLUSH_BATCHES) {
                    break files;
                }
            }
            usage.push(...next.unit.usage);
            skills.push(...next.unit.skills);
            size = addSizes(size, next.unit.size);
            read = next.unit.state;
        }
    }
    if (batches.length < MAX_FLUSH_BATCHES) {
        close();
    }
    if (batches.length === 0) {
        return 0;
    }

    const token = flush.writer.replace(/[^A-Za-z0-9_-]/g, '_');
    const paths: string[] = [];
    for (const [n, body] of batches.entries()) {
        const path = `${flushDir(data)}/${session.sessionId}-${token}-${n}.json`;
        await port.write(path, body);
        paths.push(path);
    }
    await port.run(['sh', `${flush.pluginRoot}/scripts/flush.sh`, data, ...paths], {
        cwd: data,
        timeoutMs: SPAWN_TIMEOUT_MS,
    });
    return batches.length;
}
