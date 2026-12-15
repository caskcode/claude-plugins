/**
 * The Collector's sender (spec §5.1, §5.2, ADR 0003): a Claude Code mod that
 * sends the session's new Usage records and Skill invocations to the
 * TokenLens app on the main agent's `turn.complete`, sweeps every transcript
 * on disk at `session.start`, and hands what is unsent at `session.end` to a
 * detached `sh`. The work itself is in `./collector/`, which
 * `pnpm plugin:build` copies from common/src/collector; this file only
 * adapts Claude Code's `$` to it.
 *
 * Loaded as TypeScript source with relative imports only, never bundled: the
 * engine requires `export function register`.
 */
import type { EngineInterface, On, Timer } from 'claude-code';
import type { CollectorPort, SenderPlace, TriggerOutcome } from './collector/index.ts';
import {
    flushOnEnd,
    reconnectPrompt,
    resolveSessionRepository,
    sendOnTrigger,
    sweepAgain,
    sweepOnStart,
} from './collector/index.ts';

/**
 * `session.end`'s hooks share one short bound (1.5 s): the flush packs for at
 * most this long, and only while this much of the bound is left after it,
 * for its writes, the `sh` and the other plugins' hooks.
 */
const END_PACK_MS = 400;
const END_RESERVE_MS = 800;

/** The wake-ups a 429 or held lines asked for, one per kind of work; per load. */
const wakes: { turn?: Timer; sweep?: Timer } = {};

export function register(on: On): void {
    on('turn.complete', ($, e, next) => {
        // The main agent's turns only: a subagent's file is read with its session's.
        if (e.agentId === undefined) {
            $.session.waitUntil(turn($), { label: 'token-lens: send' });
        }
        return next(e);
    });
    on('session.start', ($, e, next) => {
        // Off the hook, so session start isn't held up; a headless run waits for it at exit.
        $.session.waitUntil(start($), { label: 'token-lens: sweep' });
        return next(e);
    });
    on('session.end', async ($, e, next) => {
        try {
            const packFor = Math.min(END_PACK_MS, next.budget.remainingMs - END_RESERVE_MS);
            const deadline = (await $.clock.now()) + packFor;
            const place = await placeOf($);
            const info = await $.session.info();
            const dir = info.transcriptPath.replace(/\/[^/]*$/, '');
            if (place !== null && dir.startsWith('/') && /^[A-Za-z0-9_-]+$/.test(e.sessionId)) {
                await flushOnEnd(portOf($), {
                    data: place.data,
                    transcriptPath: `${dir}/${e.sessionId}.jsonl`,
                    pluginRoot: $.plugin.root,
                    writer: crypto.randomUUID(),
                    deadline,
                });
            }
        } catch {
            // The cursors haven't moved: the next sweep sends it all.
        }
        return next(e);
    });
}

/** Where the sender works on this machine, or `null` without a plugin data folder. */
async function placeOf($: EngineInterface): Promise<SenderPlace | null> {
    const data = (await $.process.hookEnv()).CLAUDE_PLUGIN_DATA;
    if (data === undefined || !data.startsWith('/')) {
        return null;
    }
    const [sessionId, config, home, info] = await Promise.all([
        $.session.id(),
        $.env.get('CLAUDE_CONFIG_DIR'),
        $.env.get('HOME'),
        $.session.info(),
    ]);
    // Where Claude Code keeps transcripts: the projects folder this session's
    // own transcript is in; where it keeps none there, the folder connect.sh
    // counts, under CLAUDE_CONFIG_DIR or ~/.claude.
    const own = /^(\/.*\/projects)\/[^/]+\/[^/]+\.jsonl$/.exec(info.transcriptPath)?.[1];
    let projectsDir = '';
    if (own !== undefined) {
        projectsDir = own;
    } else if (config !== undefined && config.startsWith('/')) {
        projectsDir = `${config.replace(/\/+$/, '')}/projects`;
    } else if (home !== undefined && home.startsWith('/')) {
        projectsDir = `${home.replace(/\/+$/, '')}/.claude/projects`;
    }
    if (!projectsDir.startsWith('/')) {
        // A session that keeps no transcript here: nothing to send.
        return null;
    }
    return {
        data: data.replace(/\/+$/, ''),
        projectsDir,
        owner: `${sessionId}/${crypto.randomUUID()}`,
    };
}

/** One turn's send, which never throws: what goes wrong waits for the next trigger. */
async function turn($: EngineInterface): Promise<void> {
    try {
        const place = await placeOf($);
        if (place === null) {
            return;
        }
        const [info, cwd] = await Promise.all([$.session.info(), $.session.cwd()]);
        const outcome = await sendOnTrigger(portOf($), {
            ...place,
            transcriptPath: info.transcriptPath,
            cwd,
        });
        await wakeLater($, 'turn', outcome);
    } catch {
        // The cursors haven't moved past anything unsent: the next turn retries.
    }
}

/**
 * The `session.start` work: the session's repository, the reconnect prompt
 * when the Connection is gone, then the sweep. Never throws: the next session start sweeps again.
 */
async function start($: EngineInterface): Promise<void> {
    try {
        const place = await placeOf($);
        if (place === null) {
            return;
        }
        const port = portOf($);
        try {
            // First, so /token-lens:exclude finds it before the first turn.
            const [info, cwd] = await Promise.all([$.session.info(), $.session.cwd()]);
            await resolveSessionRepository(port, place.data, info.transcriptPath, cwd);
        } catch {
            // The first turn resolves it.
        }
        try {
            const prompt = await reconnectPrompt(port, place.data);
            if (prompt !== null) {
                $.ui.log(prompt);
            }
        } catch {
            // No prompt this time; the sweep goes on.
        }
        await wakeLater($, 'sweep', await sweepOnStart(port, place));
    } catch {
        // Nothing moved past anything unsent.
    }
}

/** A sweep a 429's reset or held lines asked for: the sweep alone. */
async function sweepLater($: EngineInterface): Promise<void> {
    try {
        const place = await placeOf($);
        if (place !== null) {
            await wakeLater($, 'sweep', await sweepAgain(portOf($), place));
        }
    } catch {
        // Nothing moved past anything unsent.
    }
}

/**
 * Sets the wake-up `outcome` asks for, replacing any earlier one of the same
 * kind: a turn's send, or the sweep. (`$` goes only to this file's own
 * functions by name, as `claude plugin validate` requires.)
 */
async function wakeLater(
    $: EngineInterface,
    kind: 'turn' | 'sweep',
    outcome: TriggerOutcome,
): Promise<void> {
    if (outcome.retryAt === null) {
        return;
    }
    wakes[kind]?.cancel();
    const delay = Math.max(0, outcome.retryAt - (await $.clock.now()));
    // The timer's `$` is this hook's: timers are how a mod's work outlives
    // its dispatch, and run until the module reloads.
    wakes[kind] = $.clock.after(delay, () => {
        wakes[kind] = undefined;
        if (kind === 'turn') {
            void turn($);
        } else {
            void sweepLater($);
        }
    });
}

/**
 * What `read` answers, or `missing` where the path doesn't exist: `$.fs`
 * rejects with a message ending in `ENOENT` there. Anything else rejects.
 */
async function orMissing<T, M>(read: Promise<T>, missing: M): Promise<T | M> {
    try {
        return await read;
    } catch (error) {
        if (error instanceof Error && /ENOENT$/.test(error.message)) {
            return missing;
        }
        throw error;
    }
}

function base64ToBytes(base64: string): Uint8Array {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

function portOf($: EngineInterface): CollectorPort {
    return {
        now: () => $.clock.now(),
        async readBytes(path, offset, length) {
            const { base64 } = await $.fs.read(path, { as: 'bytes', offset, length });
            return base64ToBytes(base64);
        },
        readText: path => orMissing($.fs.read(path), undefined),
        async stat(path) {
            const stat = await orMissing($.fs.stat(path), undefined);
            return stat && { size: stat.size, mtimeMs: stat.mtimeMs, version: stat.version };
        },
        async list(dir) {
            const entries = await orMissing($.fs.list(dir), []);
            return entries.map(({ name, kind, size, mtimeMs }) => ({ name, kind, size, mtimeMs }));
        },
        remove: path => orMissing($.fs.remove(path), undefined),
        write: (path, text) => $.fs.write(path, text),
        writeIfVersion: (path, text, version) => $.fs.write(path, text, { ifVersion: version }),
        async removeIfVersion(path, version) {
            return (await $.fs.remove(path, { ifVersion: version })).isDeleted;
        },
        rename: (from, to) => $.fs.rename(from, to),
        async fetch(url, request) {
            const { status, headers } = await $.http.fetch(url, {
                method: request.method,
                headers: request.headers,
                body: request.body,
                timeoutMs: request.timeoutMs,
                // The bearer goes to the trigger's URL or nowhere.
                redirect: 'manual',
            });
            return { status, headers };
        },
        async run(argv, options) {
            const { exitCode, stdout } = await $.process.run(argv, {
                cwd: options.cwd,
                timeoutMs: options.timeoutMs,
            });
            return { exitCode, stdout };
        },
        async sha256(text) {
            return new Uint8Array(
                await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)),
            );
        },
    };
}
