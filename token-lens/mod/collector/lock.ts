import type { CollectorPort } from './port.ts';

/**
 * The send lock (spec §5.4): one sender at a time across every session on the
 * machine, so two never post the same cursors' records at once. A `lock` file
 * in the data folder, claimed by compare-and-swap (`writeIfVersion`):
 *
 *     {"v":1,"owner":"<session>/<trigger>","expiresAt":<epoch ms>,"dirty":["<transcript>", ...]}
 *
 * - `owner` names one trigger, not one session, so a second trigger in the
 *   same session marks the lock dirty instead of sending alongside.
 * - `expiresAt` is 60 s ahead, renewed before every request; a holder that
 *   died loses the lock when it passes.
 * - `dirty` is the flag that makes the holder take one more pass, carrying
 *   the main transcripts whose triggers came while it was held
 *   (derived, TL-35): the holder sends those sessions' files too. A sweep
 *   that finds the lock held marks it `SWEEP_MARK` instead (derived, TL-32),
 *   so the holder's next pass is a sweep. No transcript path is relative, so
 *   no mark is mistaken for one, and a sender that predates the mark skips it
 *   as a path naming no session.
 */

export const LOCK_TTL_MS = 60_000;

/** A dirty mark asking the holder for a sweep of every transcript (spec §5.2). */
export const SWEEP_MARK = 'sweep';

/** Bounds every compare-and-swap loop: each miss means another writer moved. */
const MAX_ATTEMPTS = 50;

interface LockFile {
    v: 1;
    owner: string;
    expiresAt: number;
    dirty: string[];
}

export function lockPath(data: string): string {
    return `${data}/lock`;
}

/** The lock's content, or `null` when it is empty, half written or not ours to read. */
function parseLock(text: string | undefined): LockFile | null {
    if (text === undefined) {
        return null;
    }
    try {
        const value: unknown = JSON.parse(text);
        if (
            typeof value === 'object' &&
            value !== null &&
            (value as LockFile).v === 1 &&
            typeof (value as LockFile).owner === 'string' &&
            Number.isFinite((value as LockFile).expiresAt) &&
            Array.isArray((value as LockFile).dirty) &&
            (value as LockFile).dirty.every(item => typeof item === 'string')
        ) {
            return value as LockFile;
        }
    } catch {
        // Half written: read as unreadable.
    }
    return null;
}

function lockText(owner: string, expiresAt: number, dirty: readonly string[]): string {
    return JSON.stringify({ v: 1, owner, expiresAt, dirty });
}

function union(a: readonly string[], b: readonly string[]): string[] {
    return [...new Set([...a, ...b])];
}

/** The lock as it stands: its version for a compare-and-swap, and its content if readable. */
interface LockRead {
    version: number;
    mtimeMs: number;
    /** `null` while it is half written, or when it was left so. */
    lock: LockFile | null;
}

/** The lock, `undefined` when there is none, or `null` when the host gives it no version. */
async function readLock(port: CollectorPort, path: string): Promise<LockRead | undefined | null> {
    const stat = await port.stat(path);
    if (stat === undefined) {
        return undefined;
    }
    if (stat.version === undefined) {
        return null;
    }
    return {
        version: stat.version,
        mtimeMs: stat.mtimeMs,
        lock: parseLock(await port.readText(path)),
    };
}

/** What a trigger got from `claimLock`. */
export type Claim =
    | {
          held: true;
          /** Marks a holder that died or gave up had been asked to send. */
          inherited: string[];
      }
    | {
          held: false;
          /**
           * When to try again, epoch ms: the lock was unreadable, so this
           * trigger's marks aren't on it. Null when they are.
           */
          retryAt: number | null;
      };

/** How soon a trigger that found the lock half written tries again. */
const UNREADABLE_RETRY_MS = 1000;

/**
 * Claims the lock for `owner`, or, while another holds it, adds `marks` (main
 * transcripts, or `SWEEP_MARK`) to its dirty list so the holder sends them. A
 * lock whose holder let it expire, or one left unreadable for longer than its
 * time to live, is taken over.
 */
export async function claimLock(
    port: CollectorPort,
    data: string,
    owner: string,
    marks: readonly string[],
): Promise<Claim> {
    const path = lockPath(data);
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        const now = await port.now();
        const read = await readLock(port, path);
        if (read === null) {
            // No compare-and-swap possible: never send unlocked.
            return { held: false, retryAt: null };
        }
        if (read === undefined) {
            const created = await port.writeIfVersion(
                path,
                lockText(owner, now + LOCK_TTL_MS, []),
                0,
            );
            if (created.isSet) {
                return { held: true, inherited: [] };
            }
            continue;
        }
        const { lock, version } = read;
        if (lock === null && now - read.mtimeMs < LOCK_TTL_MS) {
            // Being written, or left half written by a holder that died:
            // try again shortly, until it settles or expires.
            return { held: false, retryAt: now + UNREADABLE_RETRY_MS };
        }
        if (lock !== null && lock.expiresAt > now) {
            const marked = await port.writeIfVersion(
                path,
                lockText(lock.owner, lock.expiresAt, union(lock.dirty, marks)),
                version,
            );
            if (marked.isSet) {
                return { held: false, retryAt: null };
            }
            continue;
        }
        const taken = await port.writeIfVersion(
            path,
            lockText(owner, now + LOCK_TTL_MS, []),
            version,
        );
        if (taken.isSet) {
            return { held: true, inherited: lock?.dirty ?? [] };
        }
    }
    return { held: false, retryAt: (await port.now()) + UNREADABLE_RETRY_MS };
}

/**
 * Applies `change` to the lock while it is `owner`'s, by compare-and-swap,
 * reading it again after every miss. A half-written read is another
 * writer's mark landing (only conditional writes touch the lock), so it is
 * read again at once. Answers what `change` answered, or `undefined` when
 * the lock is gone or no longer `owner`'s.
 */
async function whileOwned<T>(
    port: CollectorPort,
    data: string,
    owner: string,
    change: (lock: LockFile, version: number, now: number) => Promise<T | undefined>,
): Promise<T | undefined> {
    const path = lockPath(data);
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        const read = await readLock(port, path);
        if (read === undefined || read === null) {
            return undefined;
        }
        if (read.lock === null) {
            continue;
        }
        if (read.lock.owner !== owner) {
            return undefined;
        }
        const done = await change(read.lock, read.version, await port.now());
        if (done !== undefined) {
            return done;
        }
    }
    return undefined;
}

/**
 * Renews the holder's expiry, keeping any dirty marks others added. False
 * when the lock is no longer `owner`'s: the holder then stops sending.
 */
export async function renewLock(
    port: CollectorPort,
    data: string,
    owner: string,
): Promise<boolean> {
    const path = lockPath(data);
    const renewed = await whileOwned(port, data, owner, async (lock, version, now) => {
        const written = await port.writeIfVersion(
            path,
            lockText(owner, now + LOCK_TTL_MS, lock.dirty),
            version,
        );
        return written.isSet ? true : undefined;
    });
    return renewed === true;
}

/**
 * Lets the lock go, unless it was marked dirty while held: then it stays
 * `owner`'s, renewed and cleared, and the transcripts it carried are answered
 * for one more pass. `[]` once released, or when it was no longer `owner`'s.
 */
export async function releaseLock(
    port: CollectorPort,
    data: string,
    owner: string,
): Promise<string[]> {
    const path = lockPath(data);
    const dirty = await whileOwned(port, data, owner, async (lock, version, now) => {
        if (lock.dirty.length > 0) {
            const kept = await port.writeIfVersion(
                path,
                lockText(owner, now + LOCK_TTL_MS, []),
                version,
            );
            return kept.isSet ? lock.dirty : undefined;
        }
        return (await port.removeIfVersion(path, version)) ? [] : undefined;
    });
    return dirty ?? [];
}

/**
 * Gives the lock up unsent: it is left expired, marked with `unsent` and the
 * marks it carried, so the next trigger takes it over at once and sends
 * them. For a holder that failed mid-pass.
 */
export async function abandonLock(
    port: CollectorPort,
    data: string,
    owner: string,
    unsent: readonly string[],
): Promise<void> {
    const path = lockPath(data);
    await whileOwned(port, data, owner, async (lock, version) => {
        const written = await port.writeIfVersion(
            path,
            lockText(owner, 0, union(lock.dirty, unsent)),
            version,
        );
        return written.isSet ? true : undefined;
    });
}
