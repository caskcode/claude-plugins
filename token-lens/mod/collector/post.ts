import type { Credential } from './credential.ts';
import type { CollectorPort } from './port.ts';

/**
 * Requests to the ingest web trigger (spec §6.3) with a credential's secret as
 * the bearer, never following a redirect (the port's rule): the secret goes to
 * the trigger's URL or nowhere.
 */

/** An answer to a POST; status 0 when none came. */
export interface Answer {
    status: number;
    headers: Record<string, string>;
}

/**
 * POSTs `body` to a route of the credential's web trigger with its secret as
 * the bearer: `/records`, or `/revoke`. The URL passed the trigger pattern
 * when the credential was read, so the secret goes there or nowhere.
 */
export async function postRoute(
    port: CollectorPort,
    credential: Credential,
    route: 'records' | 'revoke',
    body: string,
    timeoutMs: number,
): Promise<Answer> {
    try {
        // Never a trailing slash: the platform answers one with its own 404,
        // which reads as "the Connection is gone" (spec §6.3).
        return await port.fetch(`${credential.url}/${route}`, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${credential.secret}`,
                'content-type': 'application/json',
            },
            body,
            timeoutMs,
        });
    } catch {
        // The error's text may carry the URL, whose token is the trigger's: never stored.
        return { status: 0, headers: {} };
    }
}
