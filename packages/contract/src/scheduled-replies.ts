import { z } from 'zod';
import { runIdParamSchema } from './events.ts';

const text = z.string().trim().min(1).max(100_000);
const dueAt = z.iso.datetime({ offset: true });
const revision = z.number().int().positive();

export const scheduledReplyCreateSchema = z.strictObject({ text, dueAt });
export const scheduledReplyRevisionSchema = z.strictObject({ expectedRevision: revision });
export const scheduledReplyPatchSchema = scheduledReplyRevisionSchema.extend({
  text: text.optional(),
  dueAt: dueAt.optional(),
}).refine((value) => value.text !== undefined || value.dueAt !== undefined);

export const scheduledReplySchema = scheduledReplyCreateSchema.extend({
  id: z.uuid(),
  runId: z.string().min(1),
  revision,
  inputMarker: z.string(),
  status: z.enum(['pending', 'delivering', 'held', 'unknown', 'missed', 'failed', 'accepted', 'cancelled']),
  reason: z.string().optional(),
  retryAt: dueAt.optional(),
  catchUpFrom: dueAt.optional(),
});
export const scheduledReplySummarySchema = scheduledReplySchema.pick({ dueAt: true, status: true });
export type ScheduledReplySummary = z.infer<typeof scheduledReplySummarySchema>;
export type ScheduledReply = z.infer<typeof scheduledReplySchema>;

export const scheduledReplyDeleteQuerySchema = z.strictObject({
  expectedRevision: z.coerce.number<string>().int().positive(),
});
export const scheduledReplyReadSchema = z.strictObject({
  reply: scheduledReplySchema.nullable(),
  enabled: z.boolean(),
  timeZone: z.string(),
  cancellationReason: z.string().optional(),
});

export const scheduledReplyActionParamSchema = runIdParamSchema.extend({
  action: z.enum(['send-now', 'retry']),
});

export const scheduledReplyActionResponseSchema = z.strictObject({ reply: scheduledReplySchema });
