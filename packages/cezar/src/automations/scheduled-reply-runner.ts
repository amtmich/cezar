import type { ScheduledReply } from '@open-mercato/cezar-contract';
import { SCHEDULE_CATCH_UP_MS } from './schedule-runner.ts';
import type { ScheduledReplyStore } from './scheduled-reply-store.ts';

type Disposition =
  | { status: 'held' | 'failed' | 'cancelled'; reason: string }
  | { status: 'pending'; reason: string; retryAt: string; catchUpFrom?: string };
type PreparedDelivery = Disposition | {
  status: 'ready';
  recheck: () => Disposition | undefined;
  deliver: () => { status: 'accepted' } | Disposition;
};

export function scheduledReplyDueAt(reply: ScheduledReply): number | undefined {
  if (reply.status === 'delivering') return 0;
  if (reply.status === 'pending') return Date.parse(reply.retryAt ?? reply.dueAt);
  return undefined;
}

export async function fireScheduledReply(options: {
  store: ScheduledReplyStore;
  id: string;
  revision: number;
  now: number;
  manual?: boolean;
  confirmNewInput?: boolean;
  wasAccepted: (reply: ScheduledReply) => boolean;
  prepare: (reply: ScheduledReply, manual: boolean) => Promise<PreparedDelivery>;
}): Promise<ScheduledReply | undefined> {
  const { store, id, revision, now, manual = false, wasAccepted, prepare } = options;
  return store.underLease(async (replies, save, valid) => {
    const reply = replies.find((item) => item.id === id);
    if (!reply || reply.revision !== revision) return undefined;
    let nextRevision = reply.revision;
    const update = (result: Pick<ScheduledReply, 'status' | 'reason' | 'retryAt' | 'catchUpFrom'>) => {
      const { reason: _reason, retryAt: _retryAt, ...record } = reply;
      const next = { ...record, ...result, revision: ++nextRevision };
      save(next);
      return next;
    };
    if (reply.status === 'delivering') {
      return wasAccepted(reply) ? update({ status: 'accepted' })
        : update({ status: 'unknown', reason: 'Delivery was interrupted and acceptance could not be verified' });
    }
    if (reply.status === 'accepted' || reply.status === 'cancelled' || reply.status === 'unknown') return reply;
    if (!manual) {
      const due = scheduledReplyDueAt(reply);
      if (due === undefined || due > now) return reply;
      if (now - Date.parse(reply.catchUpFrom ?? reply.dueAt) > SCHEDULE_CATCH_UP_MS) return update({ status: 'missed', reason: 'The delivery window passed' });
    }
    const prepared = await prepare(reply, options.confirmNewInput === true);
    if (prepared.status !== 'ready') return update(prepared);
    const blocked = prepared.recheck();
    if (blocked) return update(blocked);
    update({ status: 'delivering' });
    if (!valid()) throw new Error('Scheduled reply lease was lost before delivery');
    // A thrown error leaves the claim on disk for reconciliation on the next tick.
    return update(prepared.deliver());
  });
}
