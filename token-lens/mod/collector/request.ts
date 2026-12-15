/**
 * The limits of one `POST /records` (spec §2, §5.6), shared by the Collector,
 * which packs batches to them, and the ingest web trigger, which refuses
 * anything larger. Constants, so a live measurement that lowers them is a
 * one-line change (spec §17).
 */

/** The `schema` every `/records` body carries. */
export const RECORDS_SCHEMA_VERSION = 1;

/** At most this many items across a body's `usage_records` and `skill_invocations`. */
export const MAX_BATCH_ITEMS = 500;

/** At most this many bytes of body: Forge SQL takes 1 MiB per statement, one multi-row INSERT per POST. */
export const MAX_BATCH_BYTES = 512 * 1024;
