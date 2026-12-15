import type { CollectorPort } from './port.ts';

/**
 * The credential `/token-lens:connect` writes (spec §5.4, §6.1): plain
 * `name=value` lines, `url`, `secret`, `site` and `label`. The mod reads it on
 * every trigger, so a reconnect or a disconnect takes effect at the next one.
 */
export interface Credential {
    /** The ingest web trigger's URL, never with a trailing slash. */
    url: string;
    /** The bearer secret `S`. */
    secret: string;
    site: string;
    label: string;
}

/**
 * The ingest web trigger's URL, as `plugin/scripts/lib.sh` checks it before
 * sending a secret anywhere: a v2 web trigger by installation id. The secret
 * goes to this pattern or nowhere.
 */
const TRIGGER_URL =
    /^https:\/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webtrigger\.atlassian\.app\/public\/[A-Za-z0-9_-]+$/;

/** A secret as connect makes one: 43 base64url characters, 256 bits. */
const SECRET = /^[A-Za-z0-9_-]{43}$/;

/** How many characters of `H` name a cursor epoch (spec §5.2). */
const EPOCH_LENGTH = 16;

export function credentialPath(data: string): string {
    return `${data}/credential`;
}

/** The credential in the data folder, read anew: `null` when there is none that may be sent. */
export async function readCredential(
    port: CollectorPort,
    data: string,
): Promise<Credential | null> {
    const text = await port.readText(credentialPath(data));
    return text === undefined ? null : parseCredential(text);
}

export function isTriggerUrl(url: string): boolean {
    return TRIGGER_URL.test(url);
}

/**
 * The credential in `text`, or `null` when it holds no URL and secret that
 * may be sent. The first line of each name counts, as `lib.sh`'s
 * `file_value` reads it.
 */
export function parseCredential(text: string): Credential | null {
    const values = new Map<string, string>();
    for (const line of text.split('\n')) {
        const eq = line.indexOf('=');
        if (eq > 0) {
            const name = line.slice(0, eq);
            if (!values.has(name)) {
                values.set(name, line.slice(eq + 1).replace(/\r$/, ''));
            }
        }
    }
    const url = values.get('url') ?? '';
    const secret = values.get('secret') ?? '';
    if (!isTriggerUrl(url) || !SECRET.test(secret)) {
        return null;
    }
    return { url, secret, site: values.get('site') ?? '', label: values.get('label') ?? '' };
}

/**
 * The cursor epoch of a secret: the first 16 characters of
 * `H = base64url(SHA-256(S))`, hashed over the secret's text as connect and
 * the app hash it. A new credential has a new epoch, so no cursors (spec §5.2).
 */
export async function credentialEpoch(port: CollectorPort, secret: string): Promise<string> {
    return base64url(await port.sha256(secret)).slice(0, EPOCH_LENGTH);
}

const BASE64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** Unpadded base64url. */
export function base64url(bytes: Uint8Array): string {
    let out = '';
    for (let i = 0; i < bytes.length; i += 3) {
        const a = bytes[i] ?? 0;
        const b = bytes[i + 1] ?? 0;
        const c = bytes[i + 2] ?? 0;
        const n = (a << 16) | (b << 8) | c;
        const chars = Math.min(4, Math.ceil(((bytes.length - i) * 8) / 6));
        for (let j = 0; j < chars; j++) {
            out += BASE64URL[(n >> (18 - 6 * j)) & 63];
        }
    }
    return out;
}

/** Lower-case hex. */
export function hex(bytes: Uint8Array): string {
    let out = '';
    for (const byte of bytes) {
        out += byte.toString(16).padStart(2, '0');
    }
    return out;
}
