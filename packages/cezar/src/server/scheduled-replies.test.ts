import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { scheduledReplyReadSchema } from '@open-mercato/cezar-contract';
import { AutomationStore } from '../automations/store.ts';
import { ScheduledReplyStore } from '../automations/scheduled-reply-store.ts';
import { RunStore } from '../runs/store.ts';
import type { RunManager } from '../workflows/run.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import { connectedProviderAuth } from './provider-auth.testkit.ts';
import * as github from './forge/github.ts';
import { createApp } from './server.ts';
import { deliverScheduledReply } from './scheduled-replies.ts';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'cez-scheduled-reply-api-'));
  const dataDir = join(root, '.ai/cezar');
  const store = RunStore.open(dataDir);
  const replies = new ScheduledReplyStore(dataDir, AutomationStore.open(dataDir));
  const acceptScheduledReply = vi.fn(() => ({ ok: true }));
  const manager = { acceptScheduledReply, sendMessage: () => true } as unknown as RunManager;
  const app = createApp({ repoRoot: root, store, manager, version: 'test', providerAuth: connectedProviderAuth() });
  const run = store.createRun({ title: 'Target', workflow: 'test', task: 'Initial prompt', steps: [] });
  store.updateRun(run.id, { status: 'queued' });
  cleanups.push(() => {
    store.flush();
    rmSync(root, { force: true, recursive: true });
  });
  const path = `/api/v1/runs/${run.id}`;
  function request(suffix: string, method = 'GET', body?: unknown) {
    return apiRequest(app, path + suffix, {
      method, ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
  }
  const dueAt = new Date(Date.now() + 60_000).toISOString();
  const schedule = () => request('/scheduled-reply', 'POST', { text: 'Follow up', dueAt });
  const fire = () => {
    const reply = replies.list()[0]!;
    return deliverScheduledReply({
      root, store, manager, replies, id: reply.id, revision: reply.revision,
      now: Date.parse(dueAt), providerError: async () => null,
    });
  };
  return { request, schedule, fire, store, run, acceptScheduledReply };
}

describe('scheduled replies API and delivery', () => {
  it('creates one reply, holds it after a human message, and sends on confirmation', async () => {
    const { request, schedule, fire, run, acceptScheduledReply } = fixture();
    expect((await schedule()).status).toBe(201);
    expect((await schedule()).status).toBe(409);
    const read = scheduledReplyReadSchema.parse(await (await request('/scheduled-reply')).json());
    expect(read.reply).toMatchObject({ status: 'pending', revision: 1 });
    expect((await request('/messages', 'POST', { text: 'New instructions' })).status).toBe(200);
    expect(await fire()).toMatchObject({ status: 'held', revision: 2 });
    expect(acceptScheduledReply).not.toHaveBeenCalled();
    expect((await request('/scheduled-reply/send-now', 'POST', { expectedRevision: 1 })).status).toBe(409);
    expect((await request('/scheduled-reply/send-now', 'POST', { expectedRevision: 2 })).status).toBe(200);
    expect(acceptScheduledReply).toHaveBeenCalledExactlyOnceWith(run.id, 'Follow up', read.reply?.id);
    expect(scheduledReplyReadSchema.parse(await (await request('/scheduled-reply')).json()).reply).toBeNull();
  });

  it('allows internal manager input and holds ambiguous input', async () => {
    let current = fixture();
    await current.schedule();
    current.store.appendEvent(current.run.id, { type: 'task-input.accepted', source: 'internal' });
    expect(await current.fire()).toMatchObject({ status: 'accepted' });

    current = fixture();
    await current.schedule();
    current.store.appendEvent(current.run.id, { type: 'task-input.accepted', source: 'unknown' });
    expect(await current.fire()).toMatchObject({ status: 'held' });
  });

  it('cancels a scheduled resume after one check finds a merged GitHub PR', async () => {
    const lookup = vi.spyOn(github, 'fetchScheduledReplyPrState').mockResolvedValue('MERGED');
    const { request, schedule, fire, store, run, acceptScheduledReply } = fixture();
    await schedule();
    const pr = 'https://github.com/owner/repo/pull/42';
    store.updateRun(run.id, { status: 'review', pullRequestUrl: pr });
    expect(await fire()).toMatchObject({ status: 'cancelled', reason: 'The GitHub pull request was merged' });
    expect(lookup).toHaveBeenCalledExactlyOnceWith(expect.any(String), pr);
    expect(acceptScheduledReply).not.toHaveBeenCalled();
    const read = scheduledReplyReadSchema.parse(await (await request('/scheduled-reply')).json());
    expect(read).toMatchObject({ reply: null, cancellationReason: 'The GitHub pull request was merged' });
  });

  it('checks the explicit subject instead of an unrelated inferred PR', async () => {
    const pr = 'https://github.com/owner/repo/pull/42';
    const lookup = vi.spyOn(github, 'fetchScheduledReplyPrState')
      .mockImplementation(async (_, target) => target === pr ? 'OPEN' : null);
    const { schedule, fire, store, run, acceptScheduledReply } = fixture();
    await schedule();
    store.updateRun(run.id, {
      status: 'review', markerRefs: { pr: 42 }, referencedPullRequestUrl: pr,
      pullRequestUrl: 'https://github.com/owner/other/pull/123',
    });
    expect(await fire()).toMatchObject({ status: 'accepted' });
    expect(lookup).toHaveBeenCalledExactlyOnceWith(expect.any(String), pr);
    expect(acceptScheduledReply).toHaveBeenCalledOnce();
  });

  it('holds a reply for a known PR when GitHub verification is unavailable', async () => {
    vi.stubEnv('CEZ_DRY_RUN', '1');
    const { schedule, fire, store, run, acceptScheduledReply } = fixture();
    await schedule();
    store.updateRun(run.id, { status: 'review', pullRequestUrl: 'https://github.com/owner/repo/pull/42' });
    expect(await fire()).toMatchObject({ status: 'held', reason: 'Could not verify the GitHub pull request state' });
    expect(acceptScheduledReply).not.toHaveBeenCalled();
  });
});
