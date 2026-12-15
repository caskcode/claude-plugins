import type { SkillInvocationItem, Speed, UsageRecordItem } from './records.ts';

/**
 * `parseChunk` (spec §5.3): Claude Code transcript bytes into `/records`
 * items. Pure: no I/O and no clock. The caller passes the bytes from the
 * cursor to the file's current end, the state the last call returned, the
 * session's repository and the time.
 *
 * What it reads (spec §2, Transcripts): `assistant` lines' `message.usage`,
 * `Skill` tool calls, `<command-name>` user lines and the `isMeta` line that
 * loads a skill body. Only names, counts, ids, times and branches leave it;
 * never `cwd`, prompts, responses, tool inputs or skill arguments.
 */

// Every runtime the Collector's code runs on (Claude Code's mod host, Node)
// has TextDecoder; tsconfig.collector.json loads no host types, so name it here.
declare const TextDecoder: new (label: string) => { decode(input: Uint8Array): string };

/** Claude Code's first version whose subagent lines carry final usage (spec §5.1). */
export const RECORDS_FLOOR_VERSION = '2.1.307';

/** How long a file must go unwritten before its lines from older versions are sent (spec §5.3). */
export const HOLD_BACK_IDLE_MS = 10 * 60 * 1000;

/** The text an `isMeta` line opens with when a slash command loaded a skill body. */
const SKILL_BODY_PREFIX = 'Base directory for this skill';

const COMMAND_NAME = /<command-name>\s*\/?([^<\s]+)\s*<\/command-name>/;

const ID_PREFIX = 'claude-code:';

/**
 * One transcript file's parse state. Opaque to callers, who store it as the
 * file's cursor and hand it back unchanged; it is plain JSON.
 */
export interface ParseState {
    readonly v: 1;
    /** Bytes of the file consumed: the cursor. */
    readonly offset: number;
    /** The file is a fork: a `derived-from` line named a session `via: "fork"`. */
    readonly fork: boolean;
    /** The first `queue-operation` line's time, in epoch ms: a fork's lines before it are copies. */
    readonly forkAnchor: number | null;
    /** The response last sent, whose later lines a following chunk must not send again. */
    readonly lastMessageId: string | null;
    /** A `<command-name>` line waiting for the next user line to tell a skill from a built-in. */
    readonly pendingCommand: SkillInvocationItem | null;
}

export interface ParseResult {
    usage: UsageRecordItem[];
    skills: SkillInvocationItem[];
    state: ParseState;
}

/** The state of a file not read yet. */
export function newParseState(): ParseState {
    return {
        v: 1,
        offset: 0,
        fork: false,
        forkAnchor: null,
        lastMessageId: null,
        pendingCommand: null,
    };
}

/** The byte offset the next chunk starts at. */
export function parseStateOffset(state: ParseState): number {
    return state.offset;
}

/**
 * The state past one line of `length` bytes that the caller can't read whole
 * (longer than its host reads at once): skipped as a line that isn't JSON is.
 */
export function skipLine(state: ParseState, length: number): ParseState {
    return { ...state, offset: state.offset + length };
}

/** Whether `value`, read back from disk, is a state `parseChunk` returned. */
export function isParseState(value: unknown): value is ParseState {
    if (!isObject(value)) {
        return false;
    }
    const { v, offset, fork, forkAnchor, lastMessageId, pendingCommand } = value;
    return (
        v === 1 &&
        Number.isSafeInteger(offset) &&
        (offset as number) >= 0 &&
        typeof fork === 'boolean' &&
        (forkAnchor === null || Number.isFinite(forkAnchor)) &&
        (lastMessageId === null || typeof lastMessageId === 'string') &&
        (pendingCommand === null || isInvocation(pendingCommand))
    );
}

function isInvocation(value: unknown): value is SkillInvocationItem {
    return (
        isObject(value) &&
        typeof value.id === 'string' &&
        typeof value.skill === 'string' &&
        typeof value.occurred_at === 'string' &&
        typeof value.session_id === 'string' &&
        (value.agent_id === null || typeof value.agent_id === 'string') &&
        typeof value.branch === 'string'
    );
}

type Json = Record<string, unknown>;

interface CompleteLine {
    /** Byte offset just past the line's newline, relative to the chunk. */
    next: number;
    /** The parsed line, or null when it isn't a JSON object. */
    value: Json | null;
}

/** Where and when a line was written: what a record takes from its line. */
interface LineContext {
    uuid: string | null;
    timestamp: string;
    at: number;
    session_id: string;
    agent_id: string | null;
    branch: string;
}

/** An assistant line that carries a usable response. */
interface ResponseLine {
    context: LineContext;
    messageId: string;
    model: string;
    version: string;
    skill: string | null;
    usage: Json;
}

/** A response's lines so far in this chunk: its earliest and its last. */
interface ResponseLines {
    earliest: LineContext;
    last: ResponseLine;
}

/**
 * Reads the complete lines of `bytes`, which start at `state`'s offset, and
 * returns the records they yield and the state to pass with the next chunk.
 * `now` is epoch ms.
 */
export function parseChunk(
    bytes: Uint8Array,
    state: ParseState,
    session: { repository: string | null },
    now: number,
): ParseResult {
    const lines = completeLines(bytes);
    // Idle is read from the lines themselves, which Claude Code stamps as it
    // writes them, so it holds whatever window of the file the caller reads.
    const idle = now - newestTime(lines) >= HOLD_BACK_IDLE_MS;

    let fork = state.fork;
    let forkAnchor = state.forkAnchor;
    let lastMessageId = state.lastMessageId;
    let pendingCommand = state.pendingCommand;
    const responses = new Map<string, ResponseLines>();
    const skills: SkillInvocationItem[] = [];
    let consumed = 0;

    for (const { next, value: line } of lines) {
        if (line === null) {
            consumed = next;
            continue;
        }
        if (fork && isForkCopy(line, forkAnchor)) {
            // A fork's copied block (spec §5.3): the parent's file sends these.
            consumed = next;
            continue;
        }
        if (!idle && isBeforeFloor(line.version)) {
            // Older subagent lines can carry placeholder usage that a later
            // line of the response corrects: wait for the file to settle,
            // with the cursor before them.
            break;
        }
        consumed = next;

        switch (line.type) {
            case 'derived-from':
                fork ||= namesFork(line.sessions);
                break;
            case 'queue-operation':
                forkAnchor ??= timeOf(line);
                break;
            case 'assistant': {
                const call = skillToolCall(line);
                if (call !== null) {
                    skills.push(call);
                }
                const response = responseLine(line);
                // A response the previous chunk already sent: its later lines
                // repeat the same final usage (2.1.307 and later).
                if (response === null || response.messageId === state.lastMessageId) {
                    break;
                }
                const seen = responses.get(response.messageId);
                if (seen === undefined) {
                    responses.set(response.messageId, {
                        earliest: response.context,
                        last: response,
                    });
                } else {
                    seen.last = response;
                    if (response.context.at < seen.earliest.at) {
                        seen.earliest = response.context;
                    }
                }
                lastMessageId = response.messageId;
                break;
            }
            case 'user': {
                const isMeta = line.isMeta === true;
                if (pendingCommand !== null) {
                    if (isMeta && userText(line).startsWith(SKILL_BODY_PREFIX)) {
                        skills.push(pendingCommand);
                        pendingCommand = null;
                    } else if (!isMeta) {
                        // A built-in such as /clear: no skill body followed.
                        pendingCommand = null;
                    }
                }
                if (!isMeta) {
                    pendingCommand = slashCommand(line) ?? pendingCommand;
                }
                break;
            }
        }
    }

    const usage: UsageRecordItem[] = [];
    for (const response of responses.values()) {
        usage.push(...usageRecords(response, session.repository));
    }

    return {
        usage,
        skills,
        state: {
            v: 1,
            offset: state.offset + consumed,
            fork,
            forkAnchor,
            lastMessageId,
            pendingCommand,
        },
    };
}

/** The complete (newline-ended) lines of `bytes`, split on the newline byte. */
function completeLines(bytes: Uint8Array): CompleteLine[] {
    const decoder = new TextDecoder('utf-8');
    const lines: CompleteLine[] = [];
    let start = 0;
    for (let newline = bytes.indexOf(0x0a); newline !== -1; newline = bytes.indexOf(0x0a, start)) {
        lines.push({
            next: newline + 1,
            value: parseLine(decoder.decode(bytes.subarray(start, newline))),
        });
        start = newline + 1;
    }
    return lines;
}

function parseLine(text: string): Json | null {
    try {
        const value: unknown = JSON.parse(text);
        return isObject(value) ? value : null;
    } catch {
        return null;
    }
}

/** When the newest complete line was written, in epoch ms; -Infinity when none says. */
function newestTime(lines: CompleteLine[]): number {
    let newest = -Infinity;
    for (const { value } of lines) {
        const at = value === null ? null : timeOf(value);
        if (at !== null && at > newest) {
            newest = at;
        }
    }
    return newest;
}

function timeOf(line: Json): number | null {
    if (typeof line.timestamp !== 'string') {
        return null;
    }
    const at = Date.parse(line.timestamp);
    return Number.isFinite(at) ? at : null;
}

/**
 * A line of a fork file that copies its parent's: timestamped before the
 * file's first `queue-operation` line. Before one is seen, as an interactive
 * fork may never write one, a copied response still names the parent's
 * session in `requestSessionId`.
 */
function isForkCopy(line: Json, forkAnchor: number | null): boolean {
    if (line.type === 'queue-operation' || line.type === 'derived-from') {
        return false;
    }
    if (typeof line.requestSessionId === 'string' && line.requestSessionId !== line.sessionId) {
        return true;
    }
    const at = timeOf(line);
    return forkAnchor !== null && at !== null && at < forkAnchor;
}

const FLOOR = versionParts(RECORDS_FLOOR_VERSION) ?? [];

/**
 * True for a Claude Code version older than `RECORDS_FLOOR_VERSION`; false for
 * the floor, a newer one, or none readable. Compared as numbers, so 2.1.1000
 * is newer than 2.1.307.
 */
export function isBeforeFloor(version: unknown): boolean {
    const parts = typeof version === 'string' ? versionParts(version) : null;
    if (parts === null) {
        return false;
    }
    for (const [i, floor] of FLOOR.entries()) {
        const part = parts[i] ?? 0;
        if (part !== floor) {
            return part < floor;
        }
    }
    return false;
}

/** `major.minor.patch` as numbers, so 2.1.1000 sorts after 2.1.307. */
function versionParts(version: string): number[] | null {
    const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
    return match ? match.slice(1, 4).map(Number) : null;
}

function namesFork(sessions: unknown): boolean {
    return Array.isArray(sessions) && sessions.some(s => isObject(s) && s.via === 'fork');
}

/** The fields every record takes from its line, or null when the line lacks one. */
function lineContext(line: Json): LineContext | null {
    const timestamp = line.timestamp;
    const at = typeof timestamp === 'string' ? Date.parse(timestamp) : NaN;
    if (
        typeof timestamp !== 'string' ||
        !Number.isFinite(at) ||
        typeof line.sessionId !== 'string'
    ) {
        return null;
    }
    return {
        uuid: typeof line.uuid === 'string' ? line.uuid : null,
        timestamp,
        at,
        session_id: line.sessionId,
        agent_id: typeof line.agentId === 'string' ? line.agentId : null,
        // `gitBranch` raw; `HEAD`, meaning no branch, outside git (spec §5.7).
        branch:
            typeof line.gitBranch === 'string' && line.gitBranch !== '' ? line.gitBranch : 'HEAD',
    };
}

/** An assistant line that carries a usable response, or null. */
function responseLine(line: Json): ResponseLine | null {
    const message = line.message;
    const context = lineContext(line);
    if (
        context === null ||
        !isObject(message) ||
        typeof message.id !== 'string' ||
        typeof message.model !== 'string' ||
        message.model === '<synthetic>' ||
        line.isApiErrorMessage === true ||
        !isObject(message.usage) ||
        typeof line.version !== 'string'
    ) {
        return null;
    }
    return {
        context,
        messageId: message.id,
        model: message.model,
        version: line.version,
        skill: typeof line.attributionSkill === 'string' ? line.attributionSkill : null,
        usage: message.usage,
    };
}

/** A Skill invocation said on `line`, by name only, with the line's uuid as its id (spec §4.2). */
function invocation(line: Json, skill: string): SkillInvocationItem | null {
    const context = lineContext(line);
    if (context === null || context.uuid === null) {
        return null;
    }
    return {
        id: `${ID_PREFIX}${context.uuid}`,
        skill,
        occurred_at: context.timestamp,
        session_id: context.session_id,
        agent_id: context.agent_id,
        branch: context.branch,
    };
}

/**
 * The `Skill` tool call on an assistant line. Claude Code writes one content
 * block per line, so a line holds at most one, and its uuid names it.
 */
function skillToolCall(line: Json): SkillInvocationItem | null {
    const content = isObject(line.message) ? line.message.content : undefined;
    for (const block of Array.isArray(content) ? content : []) {
        if (isObject(block) && block.type === 'tool_use' && block.name === 'Skill') {
            const skill = isObject(block.input) ? block.input.skill : undefined;
            return typeof skill === 'string' && skill !== '' ? invocation(line, skill) : null;
        }
    }
    return null;
}

/** A user line's `<command-name>`, as an invocation to confirm, or null. */
function slashCommand(line: Json): SkillInvocationItem | null {
    const skill = COMMAND_NAME.exec(userText(line))?.[1];
    return skill === undefined ? null : invocation(line, skill);
}

function userText(line: Json): string {
    const content = isObject(line.message) ? line.message.content : undefined;
    if (typeof content === 'string') {
        return content;
    }
    let text = '';
    for (const block of Array.isArray(content) ? content : []) {
        if (isObject(block) && block.type === 'text' && typeof block.text === 'string') {
            text += block.text;
        }
    }
    return text;
}

/** The response's record, then one per advisor iteration (spec §4.1). */
function usageRecords(
    { earliest, last }: ResponseLines,
    repository: string | null,
): UsageRecordItem[] {
    const { context, usage } = last;
    const shared = {
        occurred_at: earliest.timestamp,
        tool: 'claude-code' as const,
        tool_version: last.version,
        skill: last.skill,
        session_id: context.session_id,
        agent_id: context.agent_id,
        repository,
        branch: context.branch,
    };
    // Indexed as written: an advisor record's id names its place in `iterations`.
    const iterations: unknown[] = Array.isArray(usage.iterations) ? usage.iterations : [];
    const [write5m, write1h] = executorCacheWrites(usage, iterations);

    const records: UsageRecordItem[] = [
        {
            id: `${ID_PREFIX}${last.messageId}`,
            ...shared,
            model: last.model,
            speed: speedOf(usage.speed),
            ...counts(usage),
            cache_write_5m_tokens: write5m,
            cache_write_1h_tokens: write1h,
        },
    ];
    iterations.forEach((iteration, i) => {
        if (
            !isObject(iteration) ||
            iteration.type !== 'advisor_message' ||
            typeof iteration.model !== 'string'
        ) {
            return;
        }
        const [advisor5m, advisor1h] = cacheSplit(iteration) ?? [
            count(iteration.cache_creation_input_tokens),
            0,
        ];
        records.push({
            id: `${ID_PREFIX}${last.messageId}/advisor/${i}`,
            ...shared,
            model: iteration.model,
            speed: null,
            ...counts(iteration),
            cache_write_5m_tokens: advisor5m,
            cache_write_1h_tokens: advisor1h,
        });
    });
    return records;
}

/**
 * The executor's 5m/1h cache-write split: summed over its `type: "message"`
 * iterations, since top-level `cache_creation` may cover only the first of
 * them; top-level when there are none; all 5m when nothing splits it.
 */
function executorCacheWrites(usage: Json, iterations: unknown[]): [number, number] {
    const messages = iterations.filter(
        (iteration): iteration is Json => isObject(iteration) && iteration.type === 'message',
    );
    const total = count(usage.cache_creation_input_tokens);
    if (messages.length === 0) {
        return cacheSplit(usage) ?? [total, 0];
    }
    let write5m = 0;
    let write1h = 0;
    for (const message of messages) {
        const split = cacheSplit(message);
        if (split === null) {
            return [total, 0];
        }
        write5m += split[0];
        write1h += split[1];
    }
    return [write5m, write1h];
}

function cacheSplit(usage: Json): [number, number] | null {
    const split = usage.cache_creation;
    if (!isObject(split)) {
        return null;
    }
    return [count(split.ephemeral_5m_input_tokens), count(split.ephemeral_1h_input_tokens)];
}

function counts(usage: Json) {
    const serverTools = isObject(usage.server_tool_use) ? usage.server_tool_use : {};
    return {
        input_tokens: count(usage.input_tokens),
        output_tokens: count(usage.output_tokens),
        cache_read_tokens: count(usage.cache_read_input_tokens),
        web_search_requests: count(serverTools.web_search_requests),
    };
}

/** The response's speed; lines from before fast mode name none, and ran at standard. */
function speedOf(speed: unknown): Speed {
    return speed === 'fast' ? 'fast' : 'standard';
}

function count(value: unknown): number {
    return Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : 0;
}

function isObject(value: unknown): value is Json {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
