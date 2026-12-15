import type { CollectorPort } from './port.ts';

/**
 * Where Claude Code keeps transcripts (spec §5.2): `<config>/projects/`, the
 * config folder `CLAUDE_CONFIG_DIR` or `~/.claude`. Each project folder holds a
 * session's main transcript as `<session>.jsonl` and its subagents' as
 * `<session>/subagents/*.jsonl`, a folder that may outlive the main file.
 */

/** Transcripts and cursors older than this are left alone, and cursors pruned (spec §5.2, §5.4). */
export const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** One transcript file, and the session it belongs to. */
export interface TranscriptFile {
    path: string;
    /** The session's main transcript, `<project>/<session>.jsonl`, whether or not it exists. */
    main: string;
    sessionId: string;
    size: number;
}

/**
 * A main transcript's directory and session id: Claude Code names the file
 * for the session. The one source of a session's identity here, so its
 * repository is stored and found under the same id.
 */
export function sessionOf(transcript: string): { dir: string; sessionId: string } | null {
    const match = /^(.*)\/([^/]+)\.jsonl$/.exec(transcript);
    return match === null ? null : { dir: match[1] ?? '', sessionId: match[2] ?? '' };
}

/** The `subagents` folder of the session whose main transcript is `main`. */
function subagentsDir(main: string): string {
    return main.replace(/\.jsonl$/, '/subagents');
}

/** The subagents' transcripts of the session whose main transcript is `main`, sorted. */
async function subagentFiles(
    port: CollectorPort,
    main: string,
    sessionId: string,
    since: number,
): Promise<TranscriptFile[]> {
    const dir = subagentsDir(main);
    return (await port.list(dir))
        .filter(
            entry =>
                entry.kind === 'file' && entry.name.endsWith('.jsonl') && entry.mtimeMs >= since,
        )
        .map(entry => ({ path: `${dir}/${entry.name}`, main, sessionId, size: entry.size }))
        .sort((a, b) => (a.path < b.path ? -1 : 1));
}

/**
 * Every file of the sessions named by their main transcripts: the main file,
 * where it exists, and its subagents' files.
 */
export async function sessionFiles(
    port: CollectorPort,
    transcripts: readonly string[],
): Promise<TranscriptFile[]> {
    const files: TranscriptFile[] = [];
    for (const main of transcripts) {
        const session = sessionOf(main);
        if (session === null) {
            continue;
        }
        const stat = await port.stat(main);
        if (stat !== undefined) {
            files.push({ path: main, main, sessionId: session.sessionId, size: stat.size });
        }
        files.push(...(await subagentFiles(port, main, session.sessionId, 0)));
    }
    return files;
}

/**
 * Every transcript under `projectsDir` changed at or after `since`, main
 * files and subagents' files, grouped by session: what a sweep reads.
 * `keepAlive` runs between folders, for a caller that holds the lock.
 */
export async function findTranscripts(
    port: CollectorPort,
    projectsDir: string,
    since: number,
    keepAlive: () => Promise<boolean>,
): Promise<TranscriptFile[] | 'lost'> {
    const files: TranscriptFile[] = [];
    const projects = (await port.list(projectsDir))
        .filter(entry => entry.kind === 'dir')
        .map(entry => `${projectsDir}/${entry.name}`)
        .sort();
    for (const project of projects) {
        if (!(await keepAlive())) {
            return 'lost';
        }
        const entries = await port.list(project);
        const folders = new Set(
            entries.filter(entry => entry.kind === 'dir').map(entry => entry.name),
        );
        const sessions = new Map<string, TranscriptFile | null>();
        for (const entry of entries) {
            if (entry.kind === 'file' && entry.name.endsWith('.jsonl')) {
                const sessionId = entry.name.slice(0, -'.jsonl'.length);
                const main = `${project}/${entry.name}`;
                sessions.set(
                    sessionId,
                    entry.mtimeMs >= since
                        ? { path: main, main, sessionId, size: entry.size }
                        : null,
                );
            } else if (folders.has(entry.name) && !sessions.has(entry.name)) {
                // A session folder, which may hold subagents' files with no main file left.
                sessions.set(entry.name, null);
            }
        }
        for (const sessionId of [...sessions.keys()].sort()) {
            const mainFile = sessions.get(sessionId);
            const main = `${project}/${sessionId}.jsonl`;
            if (mainFile !== null && mainFile !== undefined) {
                files.push(mainFile);
            }
            if (folders.has(sessionId)) {
                files.push(...(await subagentFiles(port, main, sessionId, since)));
            }
        }
    }
    return files;
}

declare const TextDecoder: new (label: string) => { decode(input: Uint8Array): string };

/** How much of a transcript one read takes while looking for its first `cwd`. */
const CWD_READ_BYTES = 4 * 1024 * 1024;

/**
 * The directory a session ran in, from the first line of its transcript
 * that names one (every assistant line does, spec §2): for sessions the mod
 * never started. Read in windows of whole lines; a line longer than one
 * read (a large pasted image) is passed over, since it is no assistant line
 * that matters here. `null` when no complete line names one.
 */
export async function transcriptCwd(port: CollectorPort, path: string): Promise<string | null> {
    const decoder = new TextDecoder('utf-8');
    let offset = 0;
    let skipping = false;
    for (;;) {
        let bytes: Uint8Array;
        try {
            bytes = await port.readBytes(path, offset, CWD_READ_BYTES);
        } catch {
            return null;
        }
        const end = bytes.lastIndexOf(0x0a);
        if (end === -1) {
            if (bytes.length < CWD_READ_BYTES) {
                // The file's end, inside an unfinished line.
                return null;
            }
            // Inside one line longer than a read: pass over it.
            offset += bytes.length;
            skipping = true;
            continue;
        }
        let start = 0;
        if (skipping) {
            start = bytes.indexOf(0x0a) + 1;
            skipping = false;
        }
        for (const text of decoder.decode(bytes.subarray(start, end)).split('\n')) {
            const cwd = cwdOf(text);
            if (cwd !== null) {
                return cwd;
            }
        }
        offset += end + 1;
    }
}

function cwdOf(text: string): string | null {
    try {
        const line = JSON.parse(text) as { cwd?: unknown } | null;
        return typeof line?.cwd === 'string' && line.cwd.startsWith('/') ? line.cwd : null;
    } catch {
        // Not a whole JSON line.
        return null;
    }
}
