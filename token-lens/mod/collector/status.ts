import type { Credential } from './credential.ts';
import { replaceFile } from './files.ts';
import type { CollectorPort } from './port.ts';
import { COLLECTOR_VERSION } from './records.ts';

/**
 * The sender's own state, `sender.json` in the data folder, which only the
 * lock's holder writes; and `status.txt`, rendered from it after every
 * trigger, ready for `/token-lens:status` to print as it is (spec §5.4, §5.7).
 */

/** Why sending stopped until the developer acts (spec §5.5). */
export type SenderStop =
    /** 401, or 404 from the trigger host: the Connection is gone. Cleared by a new credential. */
    | { reason: 'reconnect'; epoch: string }
    /** 400: the app can't use this plugin's bodies. Cleared by a plugin update. */
    | { reason: 'update'; version: string };

export interface SenderState {
    v: 1;
    /** The cursor epoch the state was last written under. */
    epoch: string | null;
    /**
     * The epoch whose sweep last sent everything it found (derived, TL-32).
     * Any other epoch, a new credential's, is swept at its next trigger: the
     * backfill after a connect (spec §5.2).
     */
    sweptEpoch: string | null;
    /** After a 429: no request before this time, epoch ms. */
    notBefore: number | null;
    stop: SenderStop | null;
    lastSentAt: number | null;
    /** The UTC day `sentToday` counts, `YYYY-MM-DD`. */
    day: string | null;
    sentToday: number;
    sentTotal: number;
    lastError: { at: number; message: string } | null;
    /**
     * The transcript files with records not sent yet, by path, sorted. A
     * sweep replaces the list, a turn updates its own session's files, so
     * `Waiting` counts every file whichever sent last.
     */
    waiting: string[];
    /**
     * The sessions a sweep resolved to no repository from their transcript's
     * directory, for the last 30 days: sent with `repository` null, so no
     * exclusion reaches them (spec §5.7).
     */
    unresolved: UnresolvedSession[];
}

/** A session sent with no repository because the sweep couldn't resolve one from its directory. */
export interface UnresolvedSession {
    session: string;
    /** The directory its transcript names. */
    dir: string;
    /** When the sweep resolved it, epoch ms. */
    at: number;
}

export function newSenderState(): SenderState {
    return {
        v: 1,
        epoch: null,
        sweptEpoch: null,
        notBefore: null,
        stop: null,
        lastSentAt: null,
        day: null,
        sentToday: 0,
        sentTotal: 0,
        lastError: null,
        waiting: [],
        unresolved: [],
    };
}

export function senderStatePath(data: string): string {
    return `${data}/sender.json`;
}

export function statusPath(data: string): string {
    return `${data}/status.txt`;
}

/** The stored state, or a new one when it is missing or unreadable. */
export async function loadSenderState(port: CollectorPort, data: string): Promise<SenderState> {
    const text = await port.readText(senderStatePath(data));
    if (text === undefined) {
        return newSenderState();
    }
    try {
        const value = JSON.parse(text) as Partial<SenderState> | null;
        if (value?.v !== 1) {
            return newSenderState();
        }
        const fresh = newSenderState();
        return {
            v: 1,
            epoch: typeof value.epoch === 'string' ? value.epoch : fresh.epoch,
            sweptEpoch: typeof value.sweptEpoch === 'string' ? value.sweptEpoch : null,
            notBefore: Number.isFinite(value.notBefore) ? (value.notBefore as number) : null,
            stop: isStop(value.stop) ? value.stop : null,
            lastSentAt: Number.isFinite(value.lastSentAt) ? (value.lastSentAt as number) : null,
            day: typeof value.day === 'string' ? value.day : null,
            sentToday: isCount(value.sentToday) ? value.sentToday : 0,
            sentTotal: isCount(value.sentTotal) ? value.sentTotal : 0,
            lastError:
                typeof value.lastError?.message === 'string' && Number.isFinite(value.lastError.at)
                    ? { at: value.lastError.at, message: value.lastError.message }
                    : null,
            waiting: Array.isArray(value.waiting)
                ? value.waiting.filter(path => typeof path === 'string')
                : [],
            unresolved: Array.isArray(value.unresolved)
                ? value.unresolved.filter(isUnresolvedSession)
                : [],
        };
    } catch {
        return newSenderState();
    }
}

function isStop(value: unknown): value is SenderStop {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    const stop = value as Partial<{ reason: string; epoch: unknown; version: unknown }>;
    return (
        (stop.reason === 'reconnect' && typeof stop.epoch === 'string') ||
        (stop.reason === 'update' && typeof stop.version === 'string')
    );
}

function isUnresolvedSession(value: unknown): value is UnresolvedSession {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    const entry = value as Partial<Record<keyof UnresolvedSession, unknown>>;
    return (
        typeof entry.session === 'string' &&
        typeof entry.dir === 'string' &&
        Number.isFinite(entry.at)
    );
}

function isCount(value: unknown): value is number {
    return Number.isSafeInteger(value) && (value as number) >= 0;
}

/** Whether a stored stop still holds under this credential epoch and plugin version. */
export function isStopped(state: SenderState, epoch: string): boolean {
    const { stop } = state;
    if (stop === null) {
        return false;
    }
    return stop.reason === 'reconnect' ? stop.epoch === epoch : stop.version === COLLECTOR_VERSION;
}

/** Whether nothing may be sent now: stopped (spec §5.5), or paused by a 429 until `notBefore`. */
export function isBlocked(state: SenderState, epoch: string, now: number): boolean {
    return isStopped(state, epoch) || (state.notBefore !== null && now < state.notBefore);
}

/** The UTC day of an epoch-ms time, `YYYY-MM-DD`. */
export function utcDay(at: number): string {
    return new Date(at).toISOString().slice(0, 10);
}

/** `2026-12-15 10:02 UTC`. */
function utcTime(at: number): string {
    return `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** At most this many directories are listed under the unresolved sessions; the rest are counted. */
const UNRESOLVED_DIRS_SHOWN = 10;

/** `status.txt`: what `/token-lens:status` prints. */
export function statusText(
    credential: Credential | null,
    epoch: string | null,
    state: SenderState,
    /** Lines from Claude Code before 2.1.307 wait for their file to settle. */
    held: boolean,
    now: number,
): string {
    const lines: string[] = [];
    if (credential === null) {
        lines.push(
            'TokenLens: not connected. Run /token-lens:connect <site> to connect this computer.',
        );
    } else {
        // The URL passed the trigger pattern: https://<host>/public/<token>.
        const host = credential.url.slice('https://'.length).split('/')[0] ?? '';
        lines.push(
            `TokenLens: connected to ${credential.site || 'a Jira site'} as ${credential.label || 'this computer'}.`,
            `Web trigger: ${host}`,
            `Sending: ${sendingLine(state, epoch, now)}`,
        );
    }
    const sentToday = state.day === utcDay(now) ? state.sentToday : 0;
    lines.push(
        `Last sent: ${state.lastSentAt === null ? 'never' : utcTime(state.lastSentAt)}`,
        // Items the app answered 200 to; it stores each once, so a resend counts here again.
        `Records sent: ${sentToday} today (UTC), ${state.sentTotal} in total (Usage records and Skill invocations the app accepted, a resend counted again)`,
        `Last error: ${state.lastError === null ? 'none' : `${utcTime(state.lastError.at)}: ${state.lastError.message}`}`,
    );
    if (credential !== null) {
        lines.push(`Waiting: ${waitingLine(state.waiting.length, held)}`);
    }
    lines.push(...unresolvedLines(state.unresolved));
    return `${lines.join('\n')}\n`;
}

function sendingLine(state: SenderState, epoch: string | null, now: number): string {
    if (epoch !== null && isStopped(state, epoch)) {
        return state.stop?.reason === 'reconnect'
            ? 'stopped. The Connection is gone: run /token-lens:connect <site> to reconnect.'
            : 'stopped. The app refused what this plugin sends: update the plugin.';
    }
    if (state.notBefore !== null && now < state.notBefore) {
        return `paused until ${utcTime(state.notBefore)}: the app asked to slow down.`;
    }
    return 'on, after every turn.';
}

function waitingLine(files: number, held: boolean): string {
    const parts: string[] = [];
    if (files > 0) {
        parts.push(`unsent records in ${files} transcript file${files === 1 ? '' : 's'}`);
    }
    if (held) {
        parts.push(
            'lines from Claude Code before 2.1.307, sent once their file has been idle for 10 minutes',
        );
    }
    return parts.length === 0 ? 'nothing' : parts.join('; ');
}

/** The unresolved sessions, by directory, most sessions first. */
function unresolvedLines(unresolved: readonly UnresolvedSession[]): string[] {
    // The directory may have moved or gone since, or never been in git.
    const head = "Backfilled sessions sent with no repository, which exclusions can't reach:";
    if (unresolved.length === 0) {
        return [`${head} none`];
    }
    const byDir = new Map<string, number>();
    for (const { dir } of unresolved) {
        byDir.set(dir, (byDir.get(dir) ?? 0) + 1);
    }
    const dirs = [...byDir].sort(([a, m], [b, n]) => n - m || (a < b ? -1 : a > b ? 1 : 0));
    const lines = [
        `${head} ${unresolved.length}`,
        ...dirs
            .slice(0, UNRESOLVED_DIRS_SHOWN)
            .map(([dir, n]) => `  ${dir}${n === 1 ? '' : ` (${n} sessions)`}`),
    ];
    const more = dirs.length - UNRESOLVED_DIRS_SHOWN;
    if (more > 0) {
        lines.push(`  and ${more} more director${more === 1 ? 'y' : 'ies'}`);
    }
    return lines;
}

export async function writeStatus(
    port: CollectorPort,
    data: string,
    text: string,
    writer: string,
): Promise<void> {
    await replaceFile(port, statusPath(data), text, writer);
}

export async function saveSenderState(
    port: CollectorPort,
    data: string,
    state: SenderState,
    writer: string,
): Promise<void> {
    await replaceFile(port, senderStatePath(data), JSON.stringify(state), writer);
}
