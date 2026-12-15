import type { CollectorPort } from './port.ts';
import type { SkillInvocationItem, UsageRecordItem } from './records.ts';

/**
 * Exclusions (spec §5.4, §5.7): the repositories a developer keeps out of
 * what the Collector sends. `/token-lens:exclude` and `/token-lens:include`
 * write the list, `exclusions` in the data folder; the mod only reads it,
 * anew on every pass, so every send applies it: a turn, the sweep, the
 * backfill and the flush. A record of a repository whose `occurred_at` falls
 * inside one of its windows is never sent, though the cursor moves past it,
 * so including the repository again doesn't resend that history, nor does a
 * cursor reset.
 *
 * The list is plain text, one line per window, its fields separated by
 * spaces: the normalized `origin`, as `sessions/<id>/repository` holds it,
 * the excluded-at time, and the included-at time once the window is closed,
 * both UTC to the second (`2026-12-15T10:02:03Z`). `#` starts a comment.
 *
 *     github.com/acme/shop 2026-12-15T10:02:03Z 2026-12-15T11:30:00Z
 *     github.com/acme/billing 2026-12-15T12:00:00Z
 *
 * Read so that it fails closed: a window whose excluded-at can't be read
 * reaches back to the start, one whose included-at can't be read stays open.
 * Fields after the third are ignored.
 */

/** One exclusion window of one repository: from `from`, until just before `until`. */
export interface ExclusionWindow {
    repository: string;
    /** Epoch ms, inclusive. */
    from: number;
    /** Epoch ms, exclusive; `Infinity` while the repository is still excluded. */
    until: number;
}

/**
 * sh writes times to the second, so the moment of an include is up to a
 * second past its included-at: the window runs that second more, rather
 * than send a record from the last of it.
 */
const SECOND_MS = 1000;

export function exclusionsPath(data: string): string {
    return `${data}/exclusions`;
}

/** The windows in the list's text; lines with no repository are skipped. */
export function parseExclusions(text: string): ExclusionWindow[] {
    const windows: ExclusionWindow[] = [];
    for (const raw of text.split('\n')) {
        const [repository, excludedAt, includedAt] = raw.replace(/#.*/, '').trim().split(/\s+/);
        if (repository === undefined || repository === '') {
            continue;
        }
        const from = listTime(excludedAt);
        const until = listTime(includedAt);
        windows.push({
            repository,
            from: Number.isFinite(from) ? from : -Infinity,
            until: Number.isFinite(until) ? until + SECOND_MS : Infinity,
        });
    }
    return windows;
}

/**
 * A list time as epoch ms, NaN unless it is UTC as sh writes it. Held to the
 * one form `lib.sh`'s `exclusion_windows` also accepts, so the hooks and the
 * mod read every line alike; extra fields after the third are ignored by both.
 */
function listTime(text: string | undefined): number {
    return text !== undefined && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,3})?Z$/.test(text)
        ? Date.parse(text)
        : NaN;
}

/** The list's windows; none while there is no list. */
export async function readExclusions(
    port: CollectorPort,
    data: string,
): Promise<ExclusionWindow[]> {
    const text = await port.readText(exclusionsPath(data));
    return text === undefined ? [] : parseExclusions(text);
}

/** The windows of `repository`; none for a session with no repository, which none can reach. */
export function windowsOf(
    windows: readonly ExclusionWindow[],
    repository: string | null,
): ExclusionWindow[] {
    return repository === null ? [] : windows.filter(window => window.repository === repository);
}

/**
 * Whether a record at `occurredAt` (ISO 8601) is inside one of `windows`, all
 * of its session's repository. A time that can't be read is taken as inside
 * when the repository has any window at all.
 */
export function isExcluded(windows: readonly ExclusionWindow[], occurredAt: string): boolean {
    if (windows.length === 0) {
        return false;
    }
    const at = Date.parse(occurredAt);
    if (!Number.isFinite(at)) {
        return true;
    }
    return windows.some(window => window.from <= at && at < window.until);
}

/** The records outside `windows`: what may be sent of one window of a file. */
export function withoutExcluded(
    windows: readonly ExclusionWindow[],
    usage: UsageRecordItem[],
    skills: SkillInvocationItem[],
): { usage: UsageRecordItem[]; skills: SkillInvocationItem[] } {
    if (windows.length === 0) {
        return { usage, skills };
    }
    return {
        usage: usage.filter(record => !isExcluded(windows, record.occurred_at)),
        skills: skills.filter(item => !isExcluded(windows, item.occurred_at)),
    };
}
