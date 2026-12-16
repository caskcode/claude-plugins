import type { RECORDS_SCHEMA_VERSION } from './request.ts';

/**
 * The body of one `POST /records` (spec §5.6): what the Collector sends and
 * the ingest web trigger reads. Field names are the wire's, in snake_case.
 * `account_id` and `connection_id` are never in it: the server sets both from
 * the bearer secret (spec §4.1). Types only; the ingest validates each record
 * (spec §7.1) before trusting any of this.
 */

/** The AI coding tools a record can come from (the wire's `tool`). One in this build. */
export const AI_CODING_TOOLS = ['claude-code'] as const;
export type AiCodingTool = (typeof AI_CODING_TOOLS)[number];

/** A main-model response's speed. Advisor records carry none and are priced as standard. */
export const SPEEDS = ['standard', 'fast'] as const;
export type Speed = (typeof SPEEDS)[number];

/** The `collector.name` the plugin sends. */
export const COLLECTOR_NAME = 'token-lens-claude-code';

/**
 * The `collector.version` the plugin sends: its `plugin.json` version, which a
 * test holds this to. A 400 stops sending until the plugin updates past it
 * (spec §5.5).
 */
export const COLLECTOR_VERSION = '0.2.0';

/** One model call (spec §4.1): a main response, or one advisor iteration of it. */
export interface UsageRecordItem {
    /** `claude-code:<message.id>`, or `claude-code:<message.id>/advisor/<i>`. */
    id: string;
    /** ISO 8601, the earliest line of the response. */
    occurred_at: string;
    tool: AiCodingTool;
    /** The transcript's Claude Code `version`. */
    tool_version: string;
    /** The exact model id. */
    model: string;
    /** Null on advisor records. */
    speed: Speed | null;
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_write_5m_tokens: number;
    cache_write_1h_tokens: number;
    web_search_requests: number;
    /** `attributionSkill`: the outermost active skill. */
    skill: string | null;
    session_id: string;
    /** Set for subagent records. */
    agent_id: string | null;
    /** The main session's normalized `origin`, host/owner/name; null outside git or when unresolved. */
    repository: string | null;
    /** The session's `gitBranch`, raw. `HEAD` means no branch. */
    branch: string;
}

/** One use of a skill, by name only (spec §4.2). */
export interface SkillInvocationItem {
    /** `claude-code:<line uuid>`. */
    id: string;
    skill: string;
    /** ISO 8601. */
    occurred_at: string;
    session_id: string;
    agent_id: string | null;
    branch: string;
}

/**
 * A whole `/records` body. All or nothing, with at most `MAX_BATCH_ITEMS`
 * items across both arrays and `MAX_BATCH_BYTES` bytes (`request.ts`).
 */
export interface RecordsBody {
    schema: typeof RECORDS_SCHEMA_VERSION;
    collector: { name: string; version: string };
    usage_records: UsageRecordItem[];
    skill_invocations: SkillInvocationItem[];
}
