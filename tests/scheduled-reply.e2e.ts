import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { apiRunSchema, registerProjectResponseSchema, runRecordSchema, scheduledReplyReadSchema } from '@open-mercato/cezar-contract';

test('schedule, edit and cancel a reply, then deliver a due reply to the same task', { timeout: 60_000 }, async ({ app, screen, browser }) => {
  const repo = mkdtempSync(join(tmpdir(), 'cezar-scheduled-reply-e2e-'));
  let projectId: string | undefined;
  let runPath: string | undefined;
  const call = async (path: string, method = 'GET', body?: unknown) => {
    const response = await fetch(new URL(`/api/v1${path}`, app.baseUrl), {
      method, headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
    return response.json();
  };
  try {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, timeout: 10_000 });
    git('init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'README.md'), 'Scheduled reply fixture');
    git('add', 'README.md');
    git('-c', 'user.name=QA', '-c', 'user.email=qa@example.test', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Initialize');
    const { project } = registerProjectResponseSchema.parse(await call('/projects', 'POST', { root: repo }));
    projectId = project.id;
    const { id } = runRecordSchema.parse(await call(`/p/${project.id}/runs`, 'POST', {
      task: 'Summarize this fixture mock:md', workflow: 'quick-task', runner: 'claude',
    }));
    runPath = `/p/${project.id}/runs/${id}`;
    const path = runPath;
    await expect.poll(async () => apiRunSchema.parse(await call(path)).status, { timeout: 20_000 })
      .toMatch(/^(done|review|waiting)$/);
    await app.open(`/p/${project.id}/tasks/${id}/chat`);
    await screen.getByRole('textbox', /Reply to the agent|Continue|Message the agent/).fill('Check the summary later');
    await screen.getByRole('button', /Options/).tap();
    await screen.getByRole('button', 'Send later').tap();
    await screen.getByLabel('Date', { exact: true }).fill('2099-12-20');
    await screen.getByLabel('Time (server time zone)').fill('13:00');
    await screen.getByRole('button', 'Schedule reply').tap();
    await expect(screen.getByText('Check the summary later', { exact: true })).toBeVisible();
    await expect.poll(() => browser.evaluate((runId) =>
      document.querySelector(`[data-slot="current-tasks"] [data-run-id="${runId}"] [data-slot="task-scheduled-reply"]`)
        ?.getAttribute('title'), id)).toMatch(/^Reply at .* UTC$/);
    await app.open(`/p/${project.id}/tasks`);
    await expect.poll(() => browser.evaluate((runId) =>
      document.querySelector(`[data-slot="task-table-row"][data-run-id="${runId}"] [data-slot="task-scheduled-reply"]`)
        ?.getAttribute('title'), id)).toMatch(/^Reply at .* UTC$/);
    await app.open('/tasks');
    await expect.poll(() => browser.evaluate((runId) =>
      document.querySelector(`[data-slot="global-task-row"][data-run-id="${runId}"] [data-slot="task-scheduled-reply"]`)
        ?.getAttribute('title'), id)).toMatch(/^Reply at .* UTC$/);
    await app.open(`/p/${project.id}/tasks/${id}/chat`);

    await screen.getByRole('button', 'Edit', { exact: true }).tap();
    await screen.getByLabel('Scheduled reply text').fill('Revisit the test fixture');
    await screen.getByRole('button', 'Save', { exact: true }).tap();
    await expect(screen.getByText('Revisit the test fixture', { exact: true })).toBeVisible();
    await screen.getByRole('button', 'Cancel', { exact: true }).tap();
    await expect.poll(async () => scheduledReplyReadSchema.parse(await call(`${path}/scheduled-reply`)).reply).toBeNull();

    if (apiRunSchema.parse(await call(path)).status === 'waiting') {
      await call(`${path}/cancel`, 'POST', {});
    }
    await expect.poll(async () => apiRunSchema.parse(await call(path)).status).toMatch(/^(done|review|cancelled)$/);
    const text = 'Now verify this fixture again';
    await call(`${path}/scheduled-reply`, 'POST', { text, dueAt: new Date(Date.now() + 2_000).toISOString() });
    await expect.poll(async () => scheduledReplyReadSchema.parse(await call(`${path}/scheduled-reply`)).reply, { timeout: 15_000 }).toBeNull();
    await expect(screen.getByText(text, { exact: true })).toBeVisible();
    await expect(screen.getByText(/The task as first given/)).toHaveCount(0);
  } finally {
    if (runPath) await call(`${runPath}/cancel`, 'POST', {}).catch(() => undefined);
    if (projectId) await call(`/projects/${projectId}`, 'DELETE').catch(() => undefined);
    rmSync(repo, { recursive: true, force: true });
  }
});
