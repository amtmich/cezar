import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { scheduledReplySchema, type ScheduledReply } from '@open-mercato/cezar-contract';
import { atomicWriteJsonSync } from '../workspace/config.ts';
import { AutomationStore } from './store.ts';

const directoryName = 'scheduled-replies';
const fileName = 'replies.json';

export function listScheduledReplies(dataDir: string): ScheduledReply[] {
  try {
    return fileSchema.parse(JSON.parse(readFileSync(join(dataDir, directoryName, fileName), 'utf8'))).replies;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export function pendingScheduledReplyIds(dataDir: string): Set<string> {
  try {
    return new Set(listScheduledReplies(dataDir)
      .filter((reply) => reply.status !== 'accepted' && reply.status !== 'cancelled')
      .map((reply) => reply.runId));
  } catch {
    return new Set();
  }
}

const fileSchema = z.strictObject({ version: z.literal(1), replies: z.array(scheduledReplySchema) });

export class ScheduledReplyStore {
  private readonly directory: string;
  private readonly filename: string;

  constructor(private readonly dataDir: string, private readonly automationStore?: AutomationStore) {
    this.directory = join(dataDir, directoryName);
    this.filename = join(this.directory, fileName);
  }

  list(): ScheduledReply[] {
    return listScheduledReplies(this.dataDir);
  }

  async cancelForRuns(runIds: readonly string[], reason: string): Promise<void> {
    if (!runIds.length || !existsSync(this.filename)) return;
    const targets = new Set(runIds);
    await this.underLease((replies, save) => {
      for (const reply of replies) {
        if (!targets.has(reply.runId) || ['accepted', 'cancelled', 'delivering'].includes(reply.status)) continue;
        save({ ...reply, status: 'cancelled', reason, revision: reply.revision + 1 });
      }
    });
  }

  async underLease<T>(operation: (
    replies: readonly ScheduledReply[],
    save: (reply: ScheduledReply) => void,
    valid: () => boolean,
  ) => T | Promise<T>): Promise<T | undefined> {
    mkdirSync(this.directory, { recursive: true });
    const lease = (this.automationStore ?? AutomationStore.open(this.dataDir))
      .acquireLease(undefined, join(directoryName, 'delivery.lock'));
    if (!lease) return undefined;
    try {
      let replies = this.list();
      return await operation(replies, (reply) => {
        if (!lease.isValid()) throw new Error('Scheduled reply lease was lost');
        replies = [...replies.filter((item) => item.id !== reply.id), reply];
        atomicWriteJsonSync(this.filename, { version: 1, replies });
      }, () => lease.isValid());
    } finally {
      lease.release();
    }
  }
}
