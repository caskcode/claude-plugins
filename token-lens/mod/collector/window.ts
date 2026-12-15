import type { ItemsSize } from './batch.ts';
import { NO_ITEMS, sizeOf } from './batch.ts';
import type { ExclusionWindow } from './exclusions.ts';
import { withoutExcluded } from './exclusions.ts';
import type { ParseState } from './parse-chunk.ts';
import { parseChunk, skipLine } from './parse-chunk.ts';
import type { CollectorPort } from './port.ts';
import type { SkillInvocationItem, UsageRecordItem } from './records.ts';

/**
 * Reading a transcript in byte windows (spec §5.3, §5.9, E-7GV5ASTE): each
 * window is one `parseChunk` call from the file's read state, and yields one
 * unit, the records of that window and the state past it. Units are what
 * batches are packed from, and a file's cursor moves to a unit's state only
 * once the batch holding it got a 200.
 *
 * A window that stops short of the file's end always stops between two
 * responses, never inside one: before 2.1.307 a response's first lines carry
 * placeholder usage that its last line corrects, and the next window would
 * skip that last line as a response already sent.
 */

declare const TextDecoder: new (label: string) => { decode(input: Uint8Array): string };

/** The most `$.fs.read` answers at once. */
export const READ_MAX_BYTES = 4 * 1024 * 1024;

/**
 * A line longer than this is skipped as unreadable. Lines over one read are
 * pieced together from several (a `Write` of a large file is one such
 * response); this only bounds the memory one line may take.
 */
export const LINE_MAX_BYTES = 64 * 1024 * 1024;

const NEWLINE = 0x0a;

/** One window's records and the file's state past it. */
export interface Unit {
    usage: UsageRecordItem[];
    skills: SkillInvocationItem[];
    size: ItemsSize;
    state: ParseState;
}

export type WindowResult =
    | { kind: 'unit'; unit: Unit }
    /** Nothing more to read now: the file's end, a line still being written, or held lines. */
    | { kind: 'end'; held: boolean };

export interface WindowFile {
    path: string;
    /** The file's size when the pass started: later lines wait for the next trigger. */
    size: number;
    repository: string | null;
    /**
     * The exclusion windows of the file's repository (spec §5.7): records
     * inside them are dropped from its units, which still carry the state
     * past them, so the cursor moves on.
     */
    excluded: readonly ExclusionWindow[];
}

/**
 * The next unit of `file` from `state` whose records `fits` the room left in
 * the batch being packed. A window that doesn't fit is cut in half between
 * two responses until it fits or holds only the first response, which is
 * answered whether it fits or not, for the caller to send in a batch of its own.
 */
export async function nextWindow(
    port: CollectorPort,
    file: WindowFile,
    state: ParseState,
    fits: (size: ItemsSize) => boolean,
    now: number,
): Promise<WindowResult> {
    const remaining = file.size - state.offset;
    if (remaining <= 0) {
        return { kind: 'end', held: false };
    }
    const first = await port.readBytes(
        file.path,
        state.offset,
        Math.min(remaining, READ_MAX_BYTES),
    );
    let bytes = first;
    if (first.indexOf(NEWLINE) === -1 && first.length < remaining) {
        const line = await longLine(port, file, state, first);
        if (line === 'unfinished') {
            return { kind: 'end', held: false };
        }
        if (line === 'too-long') {
            const skipped = skipLine(state, await lineLength(port, file, state));
            return {
                kind: 'unit',
                unit: { usage: [], skills: [], size: NO_ITEMS, state: skipped },
            };
        }
        bytes = line;
    }
    const lines = new Lines(bytes);
    const last = lines.ends.at(-1);
    if (last === undefined) {
        // The last line, not finished yet.
        return { kind: 'end', held: false };
    }
    const reachesEnd = state.offset + bytes.length >= file.size;
    const firstResponse = lines.firstResponseEnd();
    let end = reachesEnd ? last : (lines.cutBefore(last) ?? last);
    for (;;) {
        const result = parseChunk(bytes.subarray(0, end), state, file, now);
        if (result.state.offset === state.offset) {
            // Lines there, none consumed: parseChunk holds them back.
            return { kind: 'end', held: true };
        }
        const { usage, skills } = withoutExcluded(file.excluded, result.usage, result.skills);
        const size = sizeOf(usage, skills);
        if (fits(size) || end <= firstResponse) {
            return { kind: 'unit', unit: { usage, skills, size, state: result.state } };
        }
        end = lines.cutBefore(Math.floor(end / 2)) ?? firstResponse;
    }
}

/**
 * A line longer than one read, pieced together from reads up to its newline:
 * the line's bytes with the newline, `unfinished` when the file ends first
 * (still being written), or `too-long` past `LINE_MAX_BYTES`.
 */
async function longLine(
    port: CollectorPort,
    file: WindowFile,
    state: ParseState,
    first: Uint8Array,
): Promise<Uint8Array | 'unfinished' | 'too-long'> {
    const pieces: Uint8Array[] = [first];
    let length = first.length;
    for (let from = state.offset + first.length; from < file.size; ) {
        if (length >= LINE_MAX_BYTES) {
            return 'too-long';
        }
        const piece = await port.readBytes(
            file.path,
            from,
            Math.min(file.size - from, READ_MAX_BYTES),
        );
        if (piece.length === 0) {
            break;
        }
        const newline = piece.indexOf(NEWLINE);
        if (newline !== -1) {
            pieces.push(piece.subarray(0, newline + 1));
            length += newline + 1;
            return concat(pieces, length);
        }
        pieces.push(piece);
        length += piece.length;
        from += piece.length;
    }
    return 'unfinished';
}

/** Bytes from `state` to just past the next newline; the rest of the file when there is none. */
async function lineLength(
    port: CollectorPort,
    file: WindowFile,
    state: ParseState,
): Promise<number> {
    for (let from = state.offset; from < file.size; from += READ_MAX_BYTES) {
        const piece = await port.readBytes(
            file.path,
            from,
            Math.min(file.size - from, READ_MAX_BYTES),
        );
        const newline = piece.indexOf(NEWLINE);
        if (newline !== -1) {
            return from + newline + 1 - state.offset;
        }
    }
    return file.size - state.offset;
}

function concat(pieces: readonly Uint8Array[], length: number): Uint8Array {
    const bytes = new Uint8Array(length);
    let at = 0;
    for (const piece of pieces) {
        bytes.set(piece, at);
        at += piece.length;
    }
    return bytes;
}

/** A window's complete lines, and where it may be cut without splitting a response. */
class Lines {
    /** The offset just past each newline. */
    readonly ends: number[] = [];
    private readonly bytes: Uint8Array;
    private readonly decoder = new TextDecoder('utf-8');
    private readonly ids = new Map<number, string | null>();

    constructor(bytes: Uint8Array) {
        this.bytes = bytes;
        for (let i = bytes.indexOf(NEWLINE); i !== -1; i = bytes.indexOf(NEWLINE, i + 1)) {
            this.ends.push(i + 1);
        }
    }

    /** The latest cut at or before `limit` between two responses, if any. */
    cutBefore(limit: number): number | undefined {
        for (let k = this.ends.length - 2; k >= 0; k--) {
            const end = this.ends[k] ?? 0;
            if (end <= limit && this.isBetweenResponses(k)) {
                return end;
            }
        }
        return undefined;
    }

    /**
     * Where the window's first response ends: the earliest cut between two
     * responses, or, with none, the whole window, which then holds one
     * response (or the start of one longer than a read: a residual no read
     * size avoids).
     */
    firstResponseEnd(): number {
        for (let k = 0; k < this.ends.length - 1; k++) {
            if (this.isBetweenResponses(k)) {
                return this.ends[k] ?? 0;
            }
        }
        return this.ends.at(-1) ?? 0;
    }

    /** Whether the cut after line `k` leaves line `k + 1` in another response, or none. */
    private isBetweenResponses(k: number): boolean {
        const before = this.messageId(k);
        return before === null || before !== this.messageId(k + 1);
    }

    private messageId(k: number): string | null {
        let id = this.ids.get(k);
        if (id === undefined) {
            const start = this.ends[k - 1] ?? 0;
            const end = (this.ends[k] ?? 0) - 1;
            id = assistantMessageId(this.decoder.decode(this.bytes.subarray(start, end)));
            this.ids.set(k, id);
        }
        return id;
    }
}

/** The response id of an assistant line, or null for any other line. */
function assistantMessageId(text: string): string | null {
    try {
        const line = JSON.parse(text) as { type?: unknown; message?: { id?: unknown } } | null;
        return line?.type === 'assistant' && typeof line.message?.id === 'string'
            ? line.message.id
            : null;
    } catch {
        return null;
    }
}
