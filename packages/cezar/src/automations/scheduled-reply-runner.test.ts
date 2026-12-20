import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ScheduledReply } from '@open-mercato/cezar-contract';
import { fireScheduledReply } from './scheduled-reply-runner.ts';
import { ScheduledReplyStore } from './scheduled-reply-store.ts';
import { AutomationStore } from './store.ts';

const directories: string[] = [];
const now = Date.parse('2026-12-20T13:00:00Z');

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'scheduled-reply-'));
  directories.push(dir);
  const automations = AutomationStore.open(dir);
  const store = new ScheduledReplyStore(dir, automations);
  const reply: ScheduledReply = {
    id: randomUUID(), runId: 'target', revision: 1, inputMarker: '0',
    text: 'Follow up', dueAt: new Date(now).toISOString(), status: 'pending',
  };
  await store.underLease((_, save) => save(reply));
  return { dir, automations, store, id: reply.id, revision: reply.revision, now };
}

afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('scheduled reply delivery', () => {
  it('uses the automation lease and rejects a stale delivery revision', async () => {
    const options = await setup();
    const deliver = vi.fn(() => ({ status: 'accepted' as const }));
    const attempt = {
      ...options, wasAccepted: () => false,
      prepare: async () => ({ status: 'ready' as const, recheck: () => undefined, deliver }),
    };
    expect(await fireScheduledReply({ ...attempt, now: now - 1 })).toMatchObject({ status: 'pending' });
    await options.store.underLease(async () => {
      expect(await fireScheduledReply(attempt)).toBeUndefined();
    });
    expect(await fireScheduledReply(attempt)).toMatchObject({ status: 'accepted', revision: 3 });
    expect(await fireScheduledReply(attempt)).toBeUndefined();
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(options.automations.list()).toEqual([]);
  });

  it.each([true, false])('reconciles an interrupted attempt with acceptance evidence = %s', async (accepted) => {
    const options = await setup();
    const prepare = vi.fn(async () => ({
      status: 'ready' as const, recheck: () => undefined,
      deliver: () => { throw new Error('interrupted'); },
    }));
    const attempt = { ...options, prepare, wasAccepted: () => accepted };
    await expect(fireScheduledReply(attempt)).rejects.toThrow('interrupted');
    const reopened = new ScheduledReplyStore(options.dir, AutomationStore.open(options.dir));
    expect(reopened.list()[0]).toMatchObject({ status: 'delivering', revision: 2 });
    expect(await fireScheduledReply({ ...attempt, store: reopened, revision: 2 })).toMatchObject({
      status: accepted ? 'accepted' : 'unknown',
    });
    expect(prepare).toHaveBeenCalledTimes(1);
  });
});
