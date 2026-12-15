/**
 * What the Collector's sender needs from its host (spec §5.1, ADR 0003): the
 * few calls it makes on Claude Code's `$`, narrowed to what it uses. The mod's
 * `register.ts` adapts the real `$` to this; the tests hand it a fake.
 *
 * Every path is absolute. Nothing here throws for a missing file: that is
 * `undefined` or `[]`. Anything else the host refuses rejects.
 */
export interface CollectorPort {
    /** Epoch milliseconds. */
    now(): Promise<number>;
    /** Up to `length` bytes of the file from byte `offset`; fewer where it ends first. */
    readBytes(path: string, offset: number, length: number): Promise<Uint8Array>;
    /** The file's text, or `undefined` when it is missing. */
    readText(path: string): Promise<string | undefined>;
    /** The file's size and its version for `writeIfVersion`, or `undefined` when it is missing. */
    stat(path: string): Promise<PortStat | undefined>;
    /** A directory's entries, each as it stands; `[]` when it is missing. */
    list(dir: string): Promise<PortEntry[]>;
    /** Replaces the file, making its directories. */
    write(path: string, text: string): Promise<void>;
    /**
     * Writes only while the file stands at `version` (0: only while it is
     * missing), atomically against other conditional calls on it in any
     * session. Answers whether it wrote, and the version it stands at now.
     */
    writeIfVersion(path: string, text: string, version: number): Promise<PortWritten>;
    /** Removes a file or an empty directory; nothing when it is missing. */
    remove(path: string): Promise<void>;
    /** Removes the file only while it stands at `version`; whether it did. */
    removeIfVersion(path: string, version: number): Promise<boolean>;
    /** Moves a file over another in one step. */
    rename(from: string, to: string): Promise<void>;
    /**
     * One HTTP request, never following a redirect. Rejects on a network
     * error or a timeout; any status resolves. Header names are lower-cased.
     */
    fetch(url: string, request: PortRequest): Promise<PortResponse>;
    /**
     * Runs a command by its argument vector, no shell. Resolves once it exits;
     * a child it leaves running with its output closed outlives it. Rejects
     * when it can't start or overruns.
     */
    run(argv: readonly string[], options: PortRunOptions): Promise<PortRun>;
    /** SHA-256 of the text's UTF-8. */
    sha256(text: string): Promise<Uint8Array>;
}

export interface PortStat {
    size: number;
    mtimeMs: number;
    /** Absent where the host has none, and then no conditional write can be made. */
    version?: number;
}

export interface PortEntry {
    name: string;
    /** A symbolic link is `other`, whatever it leads to. */
    kind: 'file' | 'dir' | 'other';
    /** A regular file's own; 0 for any other kind. */
    size: number;
    /** A regular file's own; 0 for any other kind. */
    mtimeMs: number;
}

export interface PortRunOptions {
    cwd: string;
    timeoutMs: number;
}

export interface PortWritten {
    isSet: boolean;
    version: number;
}

export interface PortRequest {
    method: 'POST';
    headers: Record<string, string>;
    body: string;
    timeoutMs: number;
}

export interface PortResponse {
    status: number;
    headers: Record<string, string>;
}

export interface PortRun {
    exitCode: number;
    stdout: string;
}
