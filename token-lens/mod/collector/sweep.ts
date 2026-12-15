import { credentialEpoch, parseCredential, readCredential } from './credential.ts';
import { FLUSH_STALE_MS, flushDir } from './flush.ts';
import { SWEEP_MARK } from './lock.ts';
import type { CollectorPort } from './port.ts';
import { postRoute } from './post.ts';
import type { SenderPlace, TriggerOutcome } from './send.ts';
import { sendUnderLock } from './send.ts';
import { isStopped, loadSenderState } from './status.ts';

/**
 * The `session.start` sweep (spec §5.2): every transcript under the projects
 * folder changed in the last 30 days, main files and subagents' files, each
 * from its cursor. It catches what no turn sent: sessions that closed or
 * crashed before their send, turns of sessions where mods were off, and,
 * under a new credential, everything on disk, which is the backfill.
 */

export type Sweep = SenderPlace;

/** A `/revoke` may take this long, as connect's own retry does. */
const REVOKE_TIMEOUT_MS = 10_000;

/**
 * Runs off the `session.start` hook, so session start isn't held up: the
 * sweep under the lock, or a mark asking the lock's holder for one, and
 * beside it the chores that need no lock. A chore that fails waits for the
 * next session start; it never holds up or stops the sweep.
 */
export async function sweepOnStart(port: CollectorPort, sweep: Sweep): Promise<TriggerOutcome> {
    const [outcome] = await Promise.all([
        sweepAgain(port, sweep),
        retryRevocations(port, sweep.data).catch(() => undefined),
        removeStaleFlushes(port, sweep.data).catch(() => undefined),
    ]);
    return outcome;
}

/** The sweep alone, for a wake-up the last one asked for (a 429's reset, held lines). */
export async function sweepAgain(port: CollectorPort, sweep: Sweep): Promise<TriggerOutcome> {
    return sendUnderLock(port, sweep, [SWEEP_MARK]);
}

/**
 * Tries again to revoke the secrets a reconnect couldn't revoke, kept in
 * `revoke-later/` by `connect.sh` (spec §5.4, §6.1; E-WKK53NSP). Each goes to
 * its own credential's trigger. One is dropped once it authenticates nothing
 * (200, 401 revoked already, 404 the app gone there) or can never be sent
 * (damaged); any other answer, or none, keeps it for the next session start.
 */
async function retryRevocations(port: CollectorPort, data: string): Promise<void> {
    const dir = `${data}/revoke-later`;
    const kept = (await port.list(dir))
        .filter(entry => entry.kind === 'file')
        .map(entry => entry.name)
        .sort();
    for (const name of kept) {
        const path = `${dir}/${name}`;
        const text = await port.readText(path);
        if (text === undefined) {
            continue;
        }
        const credential = parseCredential(text);
        if (credential !== null) {
            const { status } = await postRoute(port, credential, 'revoke', '{}', REVOKE_TIMEOUT_MS);
            if (status !== 200 && status !== 401 && status !== 404) {
                continue;
            }
        }
        await port.remove(path);
    }
}

/**
 * Deletes what a flush's `sh` left: it removes each file once posted, so one
 * still here long after was left by an `sh` that died. Its records are on
 * disk past their cursors, which this sweep reads.
 */
async function removeStaleFlushes(port: CollectorPort, data: string): Promise<void> {
    const dir = flushDir(data);
    const stale = (await port.now()) - FLUSH_STALE_MS;
    for (const entry of await port.list(dir)) {
        if (entry.kind === 'file' && entry.mtimeMs < stale) {
            await port.remove(`${dir}/${entry.name}`);
        }
    }
}

/**
 * What to tell the developer at `session.start` when a 401, or a 404 from
 * the trigger host, stopped sending under the credential they have (spec
 * §5.5): the Connection is gone, so they reconnect. `null` otherwise, and
 * once a reconnect wrote a new credential or a disconnect removed it.
 */
export async function reconnectPrompt(port: CollectorPort, data: string): Promise<string | null> {
    const credential = await readCredential(port, data);
    if (credential === null) {
        return null;
    }
    const state = await loadSenderState(port, data);
    const epoch = await credentialEpoch(port, credential.secret);
    if (state.stop?.reason !== 'reconnect' || !isStopped(state, epoch)) {
        return null;
    }
    const site = credential.site || '<site>';
    return (
        `TokenLens stopped sending: the Connection to ${credential.site || 'your Jira site'} is gone. ` +
        `Run /token-lens:connect ${site} to reconnect this computer.`
    );
}
