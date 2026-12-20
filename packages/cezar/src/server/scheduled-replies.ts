import type { ScheduledReply, ScheduledReplySummary } from '@open-mercato/cezar-contract';
import { fireScheduledReply } from '../automations/scheduled-reply-runner.ts';
import { listScheduledReplies, type ScheduledReplyStore } from '../automations/scheduled-reply-store.ts';
import { isGithubHost } from '../github-hosts.ts';
import { isIdleParked, type RunRecord, type RunStore } from '../runs/store.ts';
import { openTaskAsks } from '../runs/task-asks.ts';
import type { RunManager } from '../workflows/run.ts';
import { providerForActiveRun, providerForExistingRun } from './provider-action-gate.ts';
import { fetchScheduledReplyPrState } from './forge/github.ts';

export function scheduledReplyInputMarker(store: RunStore, run: RunRecord): string {
  const events = store.readEvents(run.id);
  const latest = events.reverse().find((event) =>
    event.type === 'ask.closed' || (event.type === 'task-input.accepted' && event.source !== 'internal'));
  return String(latest?.seq ?? 0);
}

function githubPrUrl(value: string | undefined, number?: number): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    const match = /^\/[\w.-]+\/[\w.-]+\/pull\/([1-9]\d*)\/?$/.exec(url.pathname);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port &&
      match && (number === undefined || Number(match[1]) === number) && isGithubHost(url.hostname)) {
      return url.origin + url.pathname;
    }
  } catch { /* An unusable URL cannot bind a GitHub lookup. */ }
  return undefined;
}

function knownPr(run: RunRecord): string | number | undefined {
  const subject = run.markerRefs?.pr;
  if (subject !== undefined) {
    // The explicit task subject wins over a PR link inferred from tool or agent output.
    const referenced = githubPrUrl(run.referencedPullRequestUrl, subject);
    if (referenced) return referenced;
  }
  return githubPrUrl(run.pullRequestUrl) ?? githubPrUrl(run.referencedPullRequestUrl)
    ?? run.prHead?.number ?? run.prNumber;
}

function wouldResume(run: RunRecord): boolean {
  return isIdleParked(run) || ['done', 'failed', 'cancelled', 'review'].includes(run.status);
}

function deliveryBinding(run: RunRecord): string {
  const resumes = wouldResume(run);
  const provider = resumes ? providerForExistingRun(run) : providerForActiveRun(run);
  return JSON.stringify([run.status, resumes, provider, run.currentStepId, run.agentProfile, run.agentProfileIncarnation,
    resumes ? knownPr(run) : undefined]);
}

export async function deliverScheduledReply(options: {
  replies: ScheduledReplyStore;
  store: RunStore;
  manager: RunManager;
  root: string;
  id: string;
  revision: number;
  now: number;
  manual?: boolean;
  confirmNewInput?: boolean;
  providerError: (run: RunRecord, root: string, resumes: boolean) => Promise<string | null>;
}) {
  const { replies, store, manager, root, id, revision, now, manual, providerError } = options;
  return fireScheduledReply({
    store: replies, id, revision, now, ...(manual ? { manual, confirmNewInput: options.confirmNewInput } : {}),
    wasAccepted: (reply) => store.readEvents(reply.runId).some((event) =>
      event.scheduledReplyId === reply.id &&
      (event.type === 'user-message' || event.type === 'scheduled-reply.accepted')),
    prepare: async (reply: ScheduledReply, confirmed) => {
      const initialRun = store.getRun(reply.runId);
      const marker = confirmed && initialRun ? scheduledReplyInputMarker(store, initialRun) : reply.inputMarker;
      const inspect = (): { run: RunRecord } | {
        status: 'cancelled' | 'held'; reason: string;
      } | { status: 'pending'; reason: string; retryAt: string; catchUpFrom?: string } => {
        const run = store.getRun(reply.runId);
        if (!run || run.archived || run.landing?.status === 'landed') {
          return { status: 'cancelled', reason: 'Target task was deleted, archived, or landed' } as const;
        }
        if (openTaskAsks(run.asks).length || run.dispatch?.pendingAsk) {
          return { status: 'held', reason: 'Answer the pending question separately' } as const;
        }
        if (scheduledReplyInputMarker(store, run) !== marker) {
          return { status: 'held', reason: 'The conversation changed after this reply was scheduled' } as const;
        }
        const retryAt = run.usageLimitHolds?.map((hold) => hold.until)
          .filter((until) => Date.parse(until) > now).sort().at(-1);
        if (retryAt) return { status: 'pending', retryAt, catchUpFrom: retryAt, reason: 'Waiting for an account usage limit to reset' } as const;
        return { run } as const;
      };
      const initial = inspect();
      if (!('run' in initial)) return initial;
      const { run } = initial;
      const binding = deliveryBinding(run);
      const pr = wouldResume(run) ? knownPr(run) : undefined;
      if (pr !== undefined) {
        const state = await fetchScheduledReplyPrState(root, pr);
        if (state === 'MERGED') return { status: 'cancelled', reason: 'The GitHub pull request was merged' };
        if (state === null) return { status: 'held', reason: 'Could not verify the GitHub pull request state' };
      }
      const blocked = run.status === 'queued' ? null : await providerError(run, root, wouldResume(run));
      if (blocked) return { status: 'failed', reason: blocked };
      return {
        status: 'ready',
        recheck: () => {
          const latest = inspect();
          if (!('run' in latest)) return latest;
          const current = latest.run;
          if (deliveryBinding(current) !== binding) {
            return { status: 'pending', retryAt: new Date(now + 60_000).toISOString(), reason: 'Task state changed during delivery' };
          }
          return undefined;
        },
        deliver: () => {
          const result = manager.acceptScheduledReply(reply.runId, reply.text, reply.id);
          if (result.ok) return { status: 'accepted' };
          if (result.hold) return { status: 'held', reason: result.error ?? 'The task needs confirmation' };
          if (result.retry) {
            return { status: 'pending', retryAt: new Date(now + 60_000).toISOString(), reason: result.error ?? 'Waiting for a deliverable session' };
          }
          return { status: 'failed', reason: result.error ?? 'Task refused delivery' };
        },
      };
    },
  });
}

export function activeScheduledReply(replies: readonly ScheduledReply[], runId: string): ScheduledReply | undefined {
  return replies.find((reply) => reply.runId === runId && reply.status !== 'accepted' && reply.status !== 'cancelled');
}

export function editableScheduledReply(reply: ScheduledReply): boolean {
  return reply.status !== 'delivering' && reply.status !== 'unknown';
}

export function scheduledReplySummaries(dataDir: string): Map<string, ScheduledReplySummary> {
  const summaries = new Map<string, ScheduledReplySummary>();
  try {
    for (const { runId, dueAt, status } of listScheduledReplies(dataDir)) {
      if (status !== 'accepted' && status !== 'cancelled') summaries.set(runId, { dueAt, status });
    }
  } catch { /* An unreadable reply store must not hide tasks. */ }
  return summaries;
}
