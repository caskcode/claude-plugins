import type { RecordsBody, SkillInvocationItem, UsageRecordItem } from './records.ts';
import { COLLECTOR_NAME, COLLECTOR_VERSION } from './records.ts';
import { MAX_BATCH_BYTES, MAX_BATCH_ITEMS, RECORDS_SCHEMA_VERSION } from './request.ts';

/**
 * Packing `/records` bodies to the caps (spec §5.6): at most `items` across
 * both arrays and `bytes` of UTF-8 body. Sizes are counted as the body is
 * serialized, so a body packed to the caps is never over them.
 */

declare const TextEncoder: new () => { encode(input: string): Uint8Array };

const encoder = new TextEncoder();

export interface BatchLimits {
    items: number;
    bytes: number;
}

export const BATCH_LIMITS: BatchLimits = { items: MAX_BATCH_ITEMS, bytes: MAX_BATCH_BYTES };

/** Half the limits after a 413, never below one item. */
export function halveLimits(limits: BatchLimits): BatchLimits {
    return {
        items: Math.max(1, Math.floor(limits.items / 2)),
        bytes: Math.max(1, Math.floor(limits.bytes / 2)),
    };
}

/** What a run of items adds to a body: how many, and their serialized bytes without separators. */
export interface ItemsSize {
    usage: number;
    usageBytes: number;
    skills: number;
    skillBytes: number;
}

export const NO_ITEMS: ItemsSize = { usage: 0, usageBytes: 0, skills: 0, skillBytes: 0 };

export function utf8Length(text: string): number {
    return encoder.encode(text).length;
}

export function sizeOf(
    usage: readonly UsageRecordItem[],
    skills: readonly SkillInvocationItem[],
): ItemsSize {
    let usageBytes = 0;
    for (const item of usage) {
        usageBytes += utf8Length(JSON.stringify(item));
    }
    let skillBytes = 0;
    for (const item of skills) {
        skillBytes += utf8Length(JSON.stringify(item));
    }
    return { usage: usage.length, usageBytes, skills: skills.length, skillBytes };
}

export function addSizes(a: ItemsSize, b: ItemsSize): ItemsSize {
    return {
        usage: a.usage + b.usage,
        usageBytes: a.usageBytes + b.usageBytes,
        skills: a.skills + b.skills,
        skillBytes: a.skillBytes + b.skillBytes,
    };
}

export function itemCount(size: ItemsSize): number {
    return size.usage + size.skills;
}

/** The body with both arrays empty. */
const EMPTY_BODY_BYTES = utf8Length(recordsBody([], []));

/** The serialized body's UTF-8 bytes: the empty body, the items, and a comma between each two in an array. */
export function bodyBytes(size: ItemsSize): number {
    return (
        EMPTY_BODY_BYTES +
        size.usageBytes +
        Math.max(0, size.usage - 1) +
        size.skillBytes +
        Math.max(0, size.skills - 1)
    );
}

export function fitsLimits(size: ItemsSize, limits: BatchLimits): boolean {
    return itemCount(size) <= limits.items && bodyBytes(size) <= limits.bytes;
}

/** The `/records` body (spec §5.6). */
export function recordsBody(
    usage: readonly UsageRecordItem[],
    skills: readonly SkillInvocationItem[],
): string {
    const body: RecordsBody = {
        schema: RECORDS_SCHEMA_VERSION,
        collector: { name: COLLECTOR_NAME, version: COLLECTOR_VERSION },
        usage_records: [...usage],
        skill_invocations: [...skills],
    };
    return JSON.stringify(body);
}
