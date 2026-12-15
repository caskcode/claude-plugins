/**
 * The Collector's shared code (spec §3, §5.3). `pnpm plugin:build` copies this
 * folder into the plugin as it is, so it holds to three rules, checked by
 * `eslint` and `tsconfig.collector.json`: syntax that strips cleanly, imports
 * of sibling files only (named with `.ts`), and no dependencies.
 */
export { parseCredential } from './credential.ts';
export type { Flush } from './flush.ts';
export { flushOnEnd } from './flush.ts';
export { LOCK_TTL_MS } from './lock.ts';
export type { ParseResult, ParseState } from './parse-chunk.ts';
export {
    HOLD_BACK_IDLE_MS,
    isBeforeFloor,
    newParseState,
    parseChunk,
    parseStateOffset,
    RECORDS_FLOOR_VERSION,
} from './parse-chunk.ts';
export type {
    CollectorPort,
    PortEntry,
    PortRequest,
    PortResponse,
    PortRun,
    PortRunOptions,
    PortStat,
    PortWritten,
} from './port.ts';
export type {
    AiCodingTool,
    RecordsBody,
    SkillInvocationItem,
    Speed,
    UsageRecordItem,
} from './records.ts';
export { AI_CODING_TOOLS, COLLECTOR_NAME, COLLECTOR_VERSION, SPEEDS } from './records.ts';
export { normalizeOrigin, resolveSessionRepository } from './repository.ts';
export { MAX_BATCH_BYTES, MAX_BATCH_ITEMS, RECORDS_SCHEMA_VERSION } from './request.ts';
export type { SenderPlace, Trigger, TriggerOutcome } from './send.ts';
export { sendOnTrigger } from './send.ts';
export type { Sweep } from './sweep.ts';
export { reconnectPrompt, sweepAgain, sweepOnStart } from './sweep.ts';
