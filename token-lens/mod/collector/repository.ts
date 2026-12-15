import { replaceFile } from './files.ts';
import type { CollectorPort } from './port.ts';
import { sessionOf, transcriptCwd } from './transcripts.ts';

/**
 * A session's repository (spec §5.4): the normalized `origin` of the main
 * session's `cwd`, as `host/owner/name` with no credentials, resolved once per
 * session and kept in `sessions/<id>/repository` as plain text, for the `sh`
 * hooks to read. An empty file means resolved to null: outside git, no
 * `origin`, or an origin that isn't a hosted repository. The records are sent
 * either way, with `repository` null.
 */

/** The `repository` column's cap (backend `REPOSITORY_MAX`): a longer value would get the record skipped. */
export const REPOSITORY_MAX_LENGTH = 255;

const GIT_TIMEOUT_MS = 10_000;

/** `sessions/<id>/repository` under the data folder. */
export function repositoryPath(data: string, sessionId: string): string {
    return `${data}/sessions/${sessionId}/repository`;
}

/**
 * The session's repository as stored: the normalized origin, `null` when it
 * resolved to none, or `undefined` while it isn't resolved yet.
 */
export async function storedRepository(
    port: CollectorPort,
    data: string,
    sessionId: string,
): Promise<string | null | undefined> {
    const text = await port.readText(repositoryPath(data, sessionId));
    if (text === undefined) {
        return undefined;
    }
    const value = text.trim();
    return value === '' || value.length > REPOSITORY_MAX_LENGTH ? null : value;
}

/**
 * Resolves the session's repository with `git -C <cwd> remote get-url origin`
 * and stores it, unless it is stored already. Answers what is stored.
 */
export async function resolveRepository(
    port: CollectorPort,
    data: string,
    sessionId: string,
    cwd: string,
): Promise<string | null> {
    const stored = await storedRepository(port, data, sessionId);
    if (stored !== undefined) {
        return stored;
    }
    let repository: string | null;
    try {
        const { exitCode, stdout } = await port.run(
            ['git', '-C', cwd, 'remote', 'get-url', 'origin'],
            {
                cwd,
                timeoutMs: GIT_TIMEOUT_MS,
            },
        );
        repository = exitCode === 0 ? normalizeOrigin(stdout.trim()) : null;
    } catch {
        repository = null;
    }
    await replaceFile(
        port,
        repositoryPath(data, sessionId),
        repository === null ? '' : `${repository}\n`,
        sessionId,
    );
    return repository;
}

/**
 * Resolves the repository of the session whose main transcript is
 * `transcriptPath`, from the directory it runs in, unless it is stored
 * already (spec §5.4). The mod runs it at `session.start` too, so
 * `/token-lens:exclude` finds the session's repository before its first
 * turn. False for a path that names no session.
 */
export async function resolveSessionRepository(
    port: CollectorPort,
    data: string,
    transcriptPath: string,
    cwd: string,
): Promise<boolean> {
    const session = sessionOf(transcriptPath);
    if (session === null) {
        return false;
    }
    await resolveRepository(port, data, session.sessionId, cwd);
    return true;
}

/** A session's repository as a sweep finds it. */
export interface Resolution {
    repository: string | null;
    /**
     * The directory it was resolved from just now, by a transcript's `cwd`;
     * absent when it was stored already.
     */
    dir?: string;
}

/**
 * The session's stored repository, or, when none is stored, one resolved
 * from the directory the first of `transcripts` to name one ran in: for
 * sessions the mod never started, which a sweep finds on disk (spec §5.4).
 * Give the main transcript first, the session's own directory. `undefined`
 * while it can't be known: no line names a directory yet, so the session
 * waits rather than be sent with a guessed null.
 */
export async function repositoryFromTranscripts(
    port: CollectorPort,
    data: string,
    sessionId: string,
    transcripts: readonly string[],
): Promise<Resolution | undefined> {
    const stored = await storedRepository(port, data, sessionId);
    if (stored !== undefined) {
        return { repository: stored };
    }
    for (const transcript of transcripts) {
        const dir = await transcriptCwd(port, transcript);
        if (dir !== null) {
            return { repository: await resolveRepository(port, data, sessionId, dir), dir };
        }
    }
    return undefined;
}

/**
 * A git remote URL as `host/owner/name`: host lower-cased, with no scheme,
 * user, password, port, query or `.git`; the path kept whole, so a group's
 * subgroups stay. `null` for a local path, a `file:` URL, anything without
 * at least an owner and a name, or anything over the column's cap.
 *
 *     https://user:token@GitHub.com/marszall87/token-lens.git  github.com/marszall87/token-lens
 *     git@github.com:marszall87/token-lens.git                github.com/marszall87/token-lens
 *     ssh://git@gitlab.com:2222/group/sub/name                 gitlab.com/group/sub/name
 */
export function normalizeOrigin(remote: string): string | null {
    const url = remote.trim();
    if (url === '' || /[\s\\]/.test(url)) {
        return null;
    }
    let host: string;
    let path: string;
    const scheme = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)/i.exec(url);
    if (scheme !== null) {
        const [, protocol = '', authority = '', rest = ''] = scheme;
        if (protocol.toLowerCase() === 'file') {
            return null;
        }
        host = authority.slice(authority.lastIndexOf('@') + 1).replace(/:\d*$/, '');
        path = rest;
    } else {
        // scp-like `[user@]host:path`; a Windows drive (`C:`) is a local path.
        const scp = /^(?:[^@/:]+@)?([^/:]{2,}):(?!\/\/)([^?#]*)$/.exec(url);
        if (scp === null) {
            return null;
        }
        [, host = '', path = ''] = scp;
    }
    host = host.toLowerCase();
    if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(host)) {
        return null;
    }
    const segments = path
        .replace(/\/+$/, '')
        .replace(/\.git$/i, '')
        .split('/')
        .filter(segment => segment !== '');
    if (segments.length < 2 || segments.some(segment => segment === '.' || segment === '..')) {
        return null;
    }
    const normalized = `${host}/${segments.join('/')}`;
    const hasControl = [...normalized].some(char => char < ' ' || char === '\u007f');
    return normalized.length <= REPOSITORY_MAX_LENGTH && !hasControl ? normalized : null;
}
