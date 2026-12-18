import { z } from "zod";

const statusDate = z.iso.date();
const id = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const issueRow = z.strictObject({
  reason: z.string().trim().min(1).max(200),
  source: z.string().trim().min(1).max(80),
  validation: z.string().trim().min(1).max(80),
  trend: z.enum(["up", "down", "flat", "unknown"]),
  pages: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
});

export const indexingRecordSchema = issueRow.extend({ latest_status_date: statusDate });
export const indexingIdSchema = z.object({ id });
export const indexingDateSchema = z.object({ date: statusDate });
export const indexingQuerySchema = z.strictObject({
  latest_status_date: statusDate.optional(),
  after_id: id.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export const indexingBatchSchema = z.strictObject({
  rows: z.array(issueRow).min(1).max(50)
    .refine((rows) => new Set(rows.map(({ reason }) => reason)).size === rows.length, {
      message: "Rows must have unique reasons within a snapshot.",
    }),
});

export type IndexingInput = z.infer<typeof indexingRecordSchema>;
export type IndexingQuery = z.infer<typeof indexingQuerySchema>;
