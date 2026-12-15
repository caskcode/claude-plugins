import type { BatchLimits, ItemsSize } from './batch.ts';
import {
    addSizes,
    BATCH_LIMITS,
    fitsLimits,
    halveLimits,
    itemCount,
    NO_ITEMS,
    recordsBody,
} from './batch.ts';
import { credentialEpoch, readCredential } from './credential.ts';
import { cursorPath, cursorText, loadCursor, tidyCursors } from './cursors.ts';
import type { ExclusionWindow } from './exclusions.ts';
import { readExclusions, windowsOf } from './exclusions.ts';
import { replaceFile } from './files.ts';
import { abandonLock, claimLock, LOCK_TTL_MS, releaseLock, renewLock, SWEEP_MARK } from './lock.ts';
import type { ParseState } from './parse-chunk.ts';
import { HOLD_BACK_IDLE_MS } from './parse-chunk.ts';
import type { CollectorPort } from './port.ts';
import type { Answer } from './post.ts';
import { postRoute } from './post.ts';
import type { SkillInvocationItem, UsageRecordItem } from './records.ts';
import { COLLECTOR_VERSION } from './records.ts';
import { repositoryFromTranscripts, resolveSessionRepository } from './repository.ts';
import type { SenderState, UnresolvedSession } from './status.ts';
import {
    isBlocked,
    isStopped,
    loadSenderState,
    saveSenderState,
    statusText,
    utcDay,
    writeStatus,
} from './status.ts';
import type { TranscriptFile } from './transcripts.ts';
import { findTranscripts, MAX_AGE_MS, sessionFiles } from './transcripts.ts';
import type { Unit, WindowFile } from './window.ts';
import { nextWindow } from './window.ts';

/**
 * The Collector's sender (spec §5.2, §5.4 to §5.6, ADR 0003): on the main
 * agent's `turn.complete` it reads the session's transcripts from their
 * cursors with `parseChunk` and posts what is new to `<trigger URL>/records`;
 * a sweep does the same for every transcript on disk. The transcripts and the
 * cursors are the retry queue: a cursor moves only on a 200, so whatever
 * isn't sent is read again at the next trigger or sweep.
 */

/** Where the sender works: the same for a turn and a sweep. */
export interface SenderPlace {
    /** `${CLAUDE_PLUGIN_DATA}`, absolute. */
    data: string;
    /** `<config>/projects`, honouring `CLAUDE_CONFIG_DIR`: every transcript is under it. */
    projectsDir: string;
    /** Names this trigger in the lock: the session id and a token of its own. */
    owner: string;
}

/** One `turn.complete` of the main agent. */
export interface Trigger extends SenderPlace {
    /** The session's main transcript, named for the session; its subagents' files lie beside it. */
    transcriptPath: string;
    /** The directory the session runs in, for its repository. */
    cwd: string;
}

export interface TriggerOutcome {
    /** When to trigger again without a turn (a 429's reset, held lines), epoch ms; null for the next turn. */
    retryAt: number | null;
}

/** A request may take this long; the lock's 60 s outlasts it. */
const REQUEST_TIMEOUT_MS = 30_000;

/** A 429 without a usable `X-Ratelimit-Reset` waits this long. */
const DEFAULT_RATE_LIMIT_WAIT_MS = 60_000;

/** A holder working without requests (a sweep reading, `git`) renews the lock this often. */
const RENEW_EVERY_MS = LOCK_TTL_MS / 4;

/**
 * Runs one trigger: resolves the session's repository, then sends under the
 * lock, or marks the lock dirty for its holder to send. Under a credential
 * whose backfill hasn't run, the holder sweeps instead (spec §5.2).
 */
export async function sendOnTrigger(
    port: CollectorPort,
    trigger: Trigger,
): Promise<TriggerOutcome> {
    // Before the lock, so whichever session holds it can send this one's files.
    if (
        !(await resolveSessionRepository(port, trigger.data, trigger.transcriptPath, trigger.cwd))
    ) {
        return { retryAt: null };
    }
    return sendUnderLock(port, trigger, [trigger.transcriptPath]);
}

/**
 * Claims the lock with `marks` (main transcripts, or `SWEEP_MARK`) and sends
 * them, and whatever triggers mark meanwhile; or, while another holds it,
 * leaves them marked for that holder. Without a credential nothing is sent,
 * and `status.txt` says how to connect.
 */
export async function sendUnderLock(
    port: CollectorPort,
    place: SenderPlace,
    marks: readonly string[],
): Promise<TriggerOutcome> {
    const { data, owner } = place;
    if ((await readCredential(port, data)) === null) {
        await writeNotConnected(port, data, owner);
        return { retryAt: null };
    }
    const claim = await claimLock(port, data, owner, marks);
    if (!claim.held) {
        return { retryAt: claim.retryAt };
    }
    let retryAt: number | null = null;
    let work = workOf([...marks, ...claim.inherited]);
    // One more pass for as long as triggers marked the lock during the last:
    // each mark is a turn that ended meanwhile, so this ends when they stop.
    while (work.sweep || work.transcripts.length > 0) {
        let outcome: PassOutcome;
        try {
            outcome = await sendPass(port, place, work);
        } catch (error) {
            // Left marked with this work, for the next trigger to take over.
            await abandonLock(port, data, owner, marksOf(work)).catch(() => undefined);
            throw error;
        }
        if (outcome.lost) {
            return { retryAt };
        }
        retryAt = earliest(retryAt, outcome.retryAt);
        // Kept for a pass under the new credential, which sweeps: the backfill starts now.
        work = outcome.stale ? work : workOf(await releaseLock(port, data, owner));
    }
    return { retryAt };
}

async function writeNotConnected(port: CollectorPort, data: string, owner: string): Promise<void> {
    const state = await loadSenderState(port, data);
    await writeStatus(port, data, statusText(null, null, state, false, await port.now()), owner);
}

/** What one pass sends: every transcript on disk, or the sessions of some main transcripts. */
interface Work {
    sweep: boolean;
    transcripts: string[];
}

function workOf(marks: readonly string[]): Work {
    return {
        sweep: marks.includes(SWEEP_MARK),
        transcripts: [...new Set(marks.filter(mark => mark !== SWEEP_MARK))],
    };
}

function marksOf(work: Work): string[] {
    return work.sweep ? [SWEEP_MARK, ...work.transcripts] : work.transcripts;
}

function earliest(a: number | null, b: number | null): number | null {
    if (a === null) {
        return b;
    }
    return b === null ? a : Math.min(a, b);
}

/** One transcript file in a pass: where it was acknowledged, and how far it was read. */
interface PassFile extends WindowFile {
    cursorPath: string;
    acked: ParseState;
    read: ParseState;
}

interface Pending {
    file: PassFile;
    unit: Unit;
}

interface PassOutcome {
    retryAt: number | null;
    /** The lock was lost mid-pass: nothing more was written. */
    lost: boolean;
    /**
     * The credential changed during the pass (a reconnect or a disconnect):
     * its status was left unwritten, for a pass under the credential there now.
     */
    stale?: boolean;
}

type BatchResult = 'sent' | 'smaller' | 'stop' | 'lost';

/**
 * Renews the lock when it was last renewed a while ago: for a holder that
 * works long without a request. False once the lock is no longer `owner`'s.
 */
function keepAlive(port: CollectorPort, data: string, owner: string): () => Promise<boolean> {
    let renewedAt = -Infinity;
    return async () => {
        const now = await port.now();
        if (now - renewedAt < RENEW_EVERY_MS) {
            return true;
        }
        renewedAt = now;
        return renewLock(port, data, owner);
    };
}

/**
 * One pass, under the lock: reads the credential anew, so a pass after a
 * reconnect sends under the new one, then the files of `work` (every
 * transcript on disk for a sweep), each from its cursor, packed into batches
 * and posted one at a time, each answer handled by spec §5.5's table.
 */
async function sendPass(port: CollectorPort, place: SenderPlace, work: Work): Promise<PassOutcome> {
    const { data, owner } = place;
    const credential = await readCredential(port, data);
    if (credential === null) {
        // Disconnected meanwhile: what was marked waits for a new credential's sweep.
        await writeNotConnected(port, data, owner);
        return { retryAt: null, lost: false };
    }
    const epoch = await credentialEpoch(port, credential.secret);
    let state = await loadSenderState(port, data);
    if (state.epoch !== epoch) {
        // A new credential: a new Connection, so nothing from the old one stands.
        state = { ...state, epoch, notBefore: null, lastError: null };
    }
    const now = await port.now();
    const alive = keepAlive(port, data, owner);
    // A credential whose sweep hasn't sent everything is swept: the backfill (spec §5.2).
    const sweep = work.sweep || state.sweptEpoch !== epoch;
    let retryAt: number | null = null;
    let held = false;
    let complete = true;

    /**
     * Saves the state and writes the status after the pass over `files`, of
     * the transcripts `found`; `whole` when those were every one on disk.
     */
    const finish = async (
        files: readonly PassFile[],
        found: readonly TranscriptFile[],
        whole: boolean,
    ): Promise<PassOutcome> => {
        // A holder that lost the lock leaves the state to the one that has it.
        if (!(await renewLock(port, data, owner))) {
            return { retryAt, lost: true };
        }
        // A credential replaced meanwhile: this pass's 401 or counts are the
        // old Connection's, so its status isn't written, nor another epoch tidied away.
        const current = await readCredential(port, data);
        const stale = current === null || (await credentialEpoch(port, current.secret)) !== epoch;
        if (sweep && !stale) {
            try {
                await tidyCursors(port, data, epoch, now);
            } catch {
                // What is left is tidied at the next sweep.
            }
            if (complete) {
                state = { ...state, sweptEpoch: epoch };
            }
        }
        state = { ...state, waiting: waitingAfter(state.waiting, files, found, whole) };
        if (held) {
            retryAt = earliest(retryAt, now + HOLD_BACK_IDLE_MS + 1000);
        }
        await saveSenderState(port, data, state, owner);
        if (stale) {
            return { retryAt, lost: false, stale };
        }
        await writeStatus(
            port,
            data,
            statusText(credential, epoch, state, held, await port.now()),
            owner,
        );
        return { retryAt, lost: false };
    };

    const blocked = isBlocked(state, epoch, now);
    const whole = sweep && !blocked;
    let found: TranscriptFile[];
    if (whole) {
        const all = await findTranscripts(port, place.projectsDir, now - MAX_AGE_MS, alive);
        if (all === 'lost') {
            return { retryAt, lost: true };
        }
        found = filesOfBoth(all, await sessionFiles(port, work.transcripts));
    } else {
        found = await sessionFiles(port, work.transcripts);
    }
    // Read once the files' sizes are fixed: a record in them that was
    // written after an exclude meets that exclude's window.
    const exclusions = await readExclusions(port, data);
    const pass = await passFiles(port, data, epoch, found, exclusions, sweep, alive);
    if (pass === 'lost') {
        return { retryAt, lost: true };
    }
    const { files } = pass;
    state = { ...state, unresolved: unresolvedAfter(state.unresolved, pass.unresolved, now) };
    if (blocked) {
        complete = false;
        if (!isStopped(state, epoch)) {
            retryAt = state.notBefore;
        }
        return finish(files, found, whole);
    }
    let limits: BatchLimits = BATCH_LIMITS;

    const postBatch = async (batch: readonly Pending[], size: ItemsSize): Promise<BatchResult> => {
        if (itemCount(size) > 0) {
            if (!(await renewLock(port, data, owner))) {
                return 'lost';
            }
            const usage: UsageRecordItem[] = [];
            const skills: SkillInvocationItem[] = [];
            for (const { unit } of batch) {
                usage.push(...unit.usage);
                skills.push(...unit.skills);
            }
            const answer = await postRoute(
                port,
                credential,
                'records',
                recordsBody(usage, skills),
                REQUEST_TIMEOUT_MS,
            );
            const at = await port.now();
            if (answer.status !== 200) {
                const canHalve = batch.length > 1 || limits.items > 1;
                const refused = afterRefusal(state, answer, at, epoch, canHalve);
                state = refused.state;
                if (refused.smaller) {
                    limits = halveLimits(limits);
                    return 'smaller';
                }
                if (answer.status === 429) {
                    retryAt = earliest(retryAt, state.notBefore);
                }
                return 'stop';
            }
            state = {
                ...state,
                lastSentAt: at,
                day: utcDay(at),
                sentToday: (state.day === utcDay(at) ? state.sentToday : 0) + itemCount(size),
                sentTotal: state.sentTotal + itemCount(size),
                lastError: null,
            };
        }
        // A batch with no records has nothing to lose: its windows held
        // nothing to send, so their cursors move without a request.
        const moved = new Map<PassFile, ParseState>();
        for (const { file, unit } of batch) {
            moved.set(file, unit.state);
        }
        for (const [file, parsed] of moved) {
            file.acked = parsed;
            await replaceFile(port, file.cursorPath, cursorText(file.path, parsed), owner);
        }
        return 'sent';
    };

    for (;;) {
        for (const file of files) {
            file.read = file.acked;
        }
        let batch: Pending[] = [];
        let size: ItemsSize = NO_ITEMS;
        let result: BatchResult = 'sent';
        held = false;
        files: for (const file of files) {
            if (!(await alive())) {
                result = 'lost';
                break;
            }
            for (;;) {
                const room = size;
                const next = await nextWindow(
                    port,
                    file,
                    file.read,
                    unit => fitsLimits(addSizes(room, unit), limits),
                    now,
                );
                if (next.kind === 'end') {
                    held ||= next.held;
                    break;
                }
                // Only a window of one response comes back too big for the
                // room: the batch is as full as it gets, so it goes first.
                if (batch.length > 0 && !fitsLimits(addSizes(size, next.unit.size), limits)) {
                    result = await postBatch(batch, size);
                    if (result !== 'sent') {
                        break files;
                    }
                    batch = [];
                    size = NO_ITEMS;
                }
                batch.push({ file, unit: next.unit });
                size = addSizes(size, next.unit.size);
                file.read = next.unit.state;
            }
        }
        if (result === 'sent' && batch.length > 0) {
            result = await postBatch(batch, size);
        }
        if (result === 'smaller') {
            continue;
        }
        if (result === 'lost') {
            return { retryAt, lost: true };
        }
        if (result === 'stop') {
            complete = false;
        }
        return finish(files, found, whole);
    }
}

/** The files of `a`, then those of `b` not among them. */
function filesOfBoth(a: readonly TranscriptFile[], b: readonly TranscriptFile[]): TranscriptFile[] {
    const paths = new Set(a.map(file => file.path));
    return [...a, ...b.filter(file => !paths.has(file.path))];
}

/**
 * The files with lines past their cursor, each with its cursor, its
 * session's repository and that repository's exclusion windows. A session whose repository isn't stored is left for
 * its own trigger, since a record sent with the wrong repository can't be
 * corrected; a sweep (`resolve`) resolves it from the transcript instead, for
 * sessions the mod never started (spec §5.4).
 */
async function passFiles(
    port: CollectorPort,
    data: string,
    epoch: string,
    found: readonly TranscriptFile[],
    exclusions: readonly ExclusionWindow[],
    resolve: boolean,
    alive: () => Promise<boolean>,
): Promise<{ files: PassFile[]; unresolved: UnresolvedSession[] } | 'lost'> {
    const pending: { found: TranscriptFile; cursorPath: string; acked: ParseState }[] = [];
    for (const file of found) {
        const cursor = await cursorPath(port, data, epoch, file.path);
        const acked = await loadCursor(port, cursor, file.path, file.size);
        if (acked.offset < file.size) {
            pending.push({ found: file, cursorPath: cursor, acked });
        }
    }
    // Each session's files, the main file first: the session's own directory.
    const bySession = new Map<string, TranscriptFile[]>();
    for (const file of found) {
        const ofSession = bySession.get(file.sessionId) ?? [];
        if (file.path === file.main) {
            ofSession.unshift(file);
        } else {
            ofSession.push(file);
        }
        bySession.set(file.sessionId, ofSession);
    }
    const repositories = new Map<string, string | null | undefined>();
    const files: PassFile[] = [];
    const unresolved: UnresolvedSession[] = [];
    const at = await port.now();
    for (const { found: file, cursorPath: cursor, acked } of pending) {
        if (!repositories.has(file.sessionId)) {
            if (!(await alive())) {
                return 'lost';
            }
            const resolution = await repositoryFromTranscripts(
                port,
                data,
                file.sessionId,
                resolve ? (bySession.get(file.sessionId) ?? []).map(other => other.path) : [],
            );
            repositories.set(file.sessionId, resolution?.repository);
            if (resolution?.dir !== undefined && resolution.repository === null) {
                unresolved.push({ session: file.sessionId, dir: resolution.dir, at });
            }
        }
        const repository = repositories.get(file.sessionId);
        if (repository === undefined) {
            continue;
        }
        files.push({
            path: file.path,
            size: file.size,
            repository,
            excluded: windowsOf(exclusions, repository),
            cursorPath: cursor,
            acked,
            read: acked,
        });
    }
    return { files, unresolved };
}

/**
 * The files waiting after a pass: those of `files` with records past their
 * cursor, and, unless the pass found `whole`, every transcript on disk, the
 * files waiting before that the pass didn't look at.
 */
function waitingAfter(
    before: readonly string[],
    files: readonly PassFile[],
    found: readonly TranscriptFile[],
    whole: boolean,
): string[] {
    const looked = new Set(found.map(file => file.path));
    const kept = whole ? [] : before.filter(path => !looked.has(path));
    const unsent = files.filter(file => file.acked.offset < file.size).map(file => file.path);
    return [...new Set([...kept, ...unsent])].sort();
}

/** The unresolved sessions with those a pass just resolved to none, each once, for 30 days. */
function unresolvedAfter(
    before: readonly UnresolvedSession[],
    added: readonly UnresolvedSession[],
    now: number,
): UnresolvedSession[] {
    const bySession = new Map<string, UnresolvedSession>();
    for (const entry of [...before, ...added]) {
        if (entry.at > now - MAX_AGE_MS) {
            bySession.set(entry.session, entry);
        }
    }
    return [...bySession.values()];
}

/**
 * Spec §5.5's table for an answer other than 200: the sender's state after
 * it, and whether to repack smaller and send again now. Every row keeps the
 * cursors where they are.
 */
export function afterRefusal(
    state: SenderState,
    answer: Answer,
    at: number,
    epoch: string,
    canHalve: boolean,
): { state: SenderState; smaller: boolean } {
    const failed = (message: string, changes: Partial<SenderState> = {}) => ({
        state: { ...state, ...changes, lastError: { at, message } },
        smaller: false,
    });
    switch (answer.status) {
        case 413:
            return canHalve
                ? { state, smaller: true }
                : failed(
                      'The app refused one record as too large (413); trying again after the next turn.',
                  );
        case 429:
            return failed('The app asked to slow down (429).', {
                notBefore: rateLimitReset(answer.headers, at),
            });
        case 401:
        case 404:
            return failed(
                `The Connection is gone (${answer.status}): run /token-lens:connect <site> to reconnect.`,
                { stop: { reason: 'reconnect', epoch } },
            );
        case 400:
            return failed('The app refused what this plugin sends (400): update the plugin.', {
                stop: { reason: 'update', version: COLLECTOR_VERSION },
            });
        case 0:
            return failed(
                "The app couldn't be reached (no answer, or it timed out); trying again after the next turn.",
            );
        default:
            // 5xx, a 3xx never followed, anything else: the next trigger sends again.
            return failed(`The app answered ${answer.status}; trying again after the next turn.`);
    }
}

/** `X-Ratelimit-Reset` (epoch seconds, spec §2) as epoch ms; a minute on when it's missing or past. */
function rateLimitReset(headers: Record<string, string>, now: number): number {
    const reset = Number(headers['x-ratelimit-reset']);
    if (Number.isFinite(reset) && reset * 1000 > now) {
        return reset * 1000;
    }
    return now + DEFAULT_RATE_LIMIT_WAIT_MS;
}
