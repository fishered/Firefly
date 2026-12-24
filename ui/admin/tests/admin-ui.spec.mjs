import { test, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';

test('supports sign-in, locale switching, executor lifecycle, and job execution controls', async ({ page }) => {
  const app = await startAdminUiFixture();
  try {
    await signIn(page, app.baseUrl);

    await page.locator('[data-locale="en-US"]').click();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en-US');
    await expect(page.locator('[data-view="jobs"]')).toContainText('Jobs');

    await page.locator('[data-view="tenants"]').click();
    await expect(page.locator('[data-tenant-edit="default"]')).toBeVisible();
    await page.locator('#page-actions .primary').click();
    await page.locator('#tenant-dialog [name="tenantId"]').fill('blue');
    await page.locator('#tenant-dialog [name="weight"]').fill('3');
    await page.locator('#tenant-dialog [name="maxConcurrent"]').fill('2');
    await page.locator('#tenant-dialog [name="maxBacklog"]').fill('10');
    await page.locator('#tenant-dialog button[type="submit"]').click();
    await expect(page.locator('[data-tenant-edit="blue"]')).toBeVisible();
    await page.locator('[data-tenant-edit="blue"]').click();
    await page.locator('#tenant-dialog [data-tenant-preview]').click();
    await expect(page.locator('#tenant-dialog [data-preview-risk="MEDIUM"]')).toBeVisible();
    await page.locator('#tenant-dialog [data-close]').first().click();
    await page.locator('[data-capacity-report]').click();
    await expect(page.locator('[data-capacity-report-panel]')).toContainText('blue');

    await page.locator('[data-view="calendars"]').click();
    await expect(page.locator('#page-title')).toContainText('Calendars');
    await expect(page.locator('#page-actions button')).toContainText('New calendar');
    await page.locator('#page-actions button').click();
    await expect(page.locator('#calendar-dialog')).toBeVisible();
    await page.locator('#calendar-dialog [data-calendar-mode="workday"]').click();
    const calendarDays = page.locator('#calendar-dialog [data-calendar-date]:not(.outside)');
    await calendarDays.nth(3).click();
    await calendarDays.nth(4).click({ modifiers: ['Control'] });
    await expect(page.locator('[data-calendar-selected-count]')).toHaveText('2');
    await page.locator('#calendar-dialog [data-calendar-apply-selection]').click();
    await expect(page.locator('[data-calendar-selected-count]')).toHaveText('0');
    await calendarDays.nth(7).click();
    await calendarDays.nth(9).click({ modifiers: ['Shift'] });
    await expect(page.locator('[data-calendar-selected-count]')).toHaveText('3');
    await page.locator('#calendar-dialog [data-calendar-clear-selection]').click();
    await expect(page.locator('[data-calendar-selected-count]')).toHaveText('0');
    await page.locator('#calendar-dialog button[type="submit"]').click();
    await expect(page.locator('.calendar-summary-card')).toContainText('cn-workday');

    await page.locator('[data-view="executors"]').click();
    await expect(page.locator('tbody').nth(1)).toContainText('2000m CPU');
    await page.locator('#page-actions button').click();
    await expect(page.locator('#executor-dialog')).toBeVisible();
    await page.locator('#executor-dialog [name="name"]').fill('billing-executor');
    await page.locator('#executor-dialog [name="description"]').fill('Billing service executor');
    await page.locator('#executor-dialog button[type="submit"]').click();
    await expect(page.locator('[data-delete-executor="billing-executor"]')).toBeVisible();
    page.once('dialog', dialog => dialog.accept());
    await page.locator('[data-delete-executor="billing-executor"]').click();
    await expect(page.locator('[data-delete-executor="billing-executor"]')).toHaveCount(0);

    await page.locator('[data-view="jobs"]').click();
    await page.locator('#page-actions button').click();
    await expect(page.locator('#job-dialog')).toBeVisible();
    await page.locator('#job-dialog [name="id"]').fill('billing-refresh');
    await page.locator('#job-dialog [name="name"]').fill('Billing refresh');
    await page.locator('#job-dialog [data-wizard-next]').click();
    await page.locator('#job-dialog [name="cron"]').fill('*/10 * * * * *');
    await page.locator('#job-dialog [name="zoneId"]').fill('UTC');
    await page.locator('#job-dialog [data-wizard-next]').click();
    await page.locator('#job-dialog [name="param.firefly.resource.tenantId"]').selectOption('blue');
    await page.locator('#job-dialog .wizard-advanced summary').click();
    await page.locator('#job-dialog [name="param.firefly.resource.priority"]').fill('6');
    await page.locator('#job-dialog [name="param.firefly.resource.cpuMillis"]').fill('250');
    await page.locator('#job-dialog [name="param.firefly.resource.memoryBytes"]').fill('1024');
    await page.locator('#job-dialog [data-wizard-next]').click();
    await expect(page.locator('#job-dialog [data-job-review]')).toContainText('billing-refresh');
    await page.locator('#job-dialog button[type="submit"]').click();
    await expect(page.locator('[data-job-id="billing-refresh"][data-job-operation="trigger"]')).toBeVisible();
    await expect(page.locator('tr', { has: page.locator('[data-job-id="billing-refresh"]') })).toContainText('blue');

    page.once('dialog', dialog => dialog.accept());
    await page.locator('[data-job-id="billing-refresh"][data-job-operation="trigger"]').click();
    await page.locator('[data-job-id="billing-refresh"][data-job-operation="view"]').click();
    await page.locator('[data-execution-detail="exec-billing-refresh"]').click();
    await expect(page.locator('[data-cancel-execution="exec-billing-refresh"]')).toBeVisible();
    await page.locator('[data-cancel-execution="exec-billing-refresh"]').click();
    await page.locator('#cancel-dialog [name="reason"]').fill('e2e cancellation');
    await page.locator('#cancel-dialog button[type="submit"]').click();
    await expect(page.locator('[data-cancel-execution="exec-billing-refresh"]')).toHaveCount(0);

    await page.locator('[data-view="backfills"]').click();
    await expect(page.locator('#page-title')).toContainText('Backfills');
    await page.locator('#page-actions .primary').click();
    await expect(page.locator('#backfill-dialog')).toBeVisible();
    await page.locator('#backfill-dialog [data-backfill-preview-button]').click();
    await expect(page.locator('#backfill-dialog button[type="submit"]')).toBeEnabled();
    await page.locator('#backfill-dialog button[type="submit"]').click();
    await expect(page.locator('[data-backfill-action="pause"]')).toBeVisible();
    await page.locator('[data-backfill-detail]').click();
    await expect(page.locator('#backfill-detail-title')).toContainText('Backfill details');
    await page.locator('[data-close]').last().click();

    await page.locator('[data-view="executions"]').click();
    await page.locator('[data-execution-detail="exec-failed-sample-job"]').click();
    await page.locator('[data-replay-execution="exec-failed-sample-job"]').click();
    await expect(page.locator('#replay-dialog')).toBeVisible();
    await expect(page.locator('#replay-dialog button[type="submit"]')).toContainText('Confirm changes and replay');
    await page.locator('#replay-dialog button[type="submit"]').click();
    await expect(page.locator('#replay-dialog')).toHaveCount(0);
  } finally {
    await app.close();
  }
});

test('returns to sign-in when the UI session expires', async ({ page }) => {
  const app = await startAdminUiFixture({ sessionIdleTimeout: '1s' });
  try {
    await signIn(page, app.baseUrl);
    await expect(page.locator('body')).not.toHaveClass(/auth-required/);
    await page.waitForTimeout(1_250);
    await page.locator('[data-view="jobs"]').click();
    await expect(page.locator('#login-form')).toBeVisible();
  } finally {
    await app.close();
  }
});

test('uses opaque server cursors for execution filters and page navigation', async ({ page }) => {
  const app = await startAdminUiFixture();
  try {
    await signIn(page, app.baseUrl);
    await page.locator('[data-view="executions"]').click();
    await page.locator('#execution-filter-job').fill('page-job');
    await page.locator('[data-execution-filter="apply"]').click();
    await expect(page.locator('[data-execution-detail="page-execution-2"]')).toBeVisible();
    await expect(page.locator('[data-execution-detail="page-execution-1"]')).toHaveCount(0);

    await page.locator('[data-cursor-page="executionPage"][data-page-direction="next"]').click();
    await expect(page.locator('[data-execution-detail="page-execution-1"]')).toBeVisible();
    await expect(page.locator('[data-execution-detail="page-execution-2"]')).toHaveCount(0);

    await page.locator('[data-cursor-page="executionPage"][data-page-direction="prev"]').click();
    await expect(page.locator('[data-execution-detail="page-execution-2"]')).toBeVisible();
  } finally {
    await app.close();
  }
});

test('pages audit and job history cursors and operates failed triggers', async ({ page }) => {
  const app = await startAdminUiFixture();
  try {
    await signIn(page, app.baseUrl);
    await page.locator('[data-view="backfills"]').click();
    await expect(page.getByText('backfill-page-2')).toBeVisible();
    await page.locator('[data-cursor-page="backfillPage"][data-page-direction="next"]').click();
    await expect(page.getByText('backfill-page-1')).toBeVisible();

    await page.locator('[data-view="executions"]').click();
    await expect(page.getByText('dead-page-2')).toBeVisible();
    await page.locator('[data-cursor-page="deadOutboxPage"][data-page-direction="next"]').click();
    await expect(page.getByText('dead-page-1')).toBeVisible();

    await page.locator('[data-view="operations"]').click();
    await expect(page.getByText('audit-page-2')).toBeVisible();
    await page.locator('[data-cursor-page="auditPage"][data-page-direction="next"]').click();
    await expect(page.getByText('audit-page-1')).toBeVisible();
    await expect(page.getByText('audit-page-2')).toHaveCount(0);

    page.once('dialog', dialog => dialog.accept());
    await page.locator('[data-trigger-key="failed-event-1"][data-trigger-failure="acknowledge"]').click();
    await expect(page.locator('[data-trigger-key="failed-event-1"]')).toHaveCount(0);

    await page.locator('[data-view="jobs"]').click();
    await page.locator('[data-job-id="sample-job"][data-job-operation="history"]').click();
    await expect(page.getByText('history-page-2')).toBeVisible();
    await page.locator('[data-cursor-page="jobHistoryPage"][data-page-direction="next"]').click();
    await expect(page.getByText('history-page-1')).toBeVisible();
    await expect(page.getByText('history-page-2')).toHaveCount(0);
  } finally {
    await app.close();
  }
});

test('guides setup, links incidents to diagnosis, and restores execution filters', async ({ page }) => {
  const app = await startAdminUiFixture();
  try {
    await signIn(page, app.baseUrl);
    await page.locator('[data-view="onboarding"]').click();
    await expect(page.locator('.readiness-card')).toHaveCount(7);
    await expect(page.locator('#onboarding-yaml')).toContainText('FIREFLY_INTEGRATION_KEY');
    await page.locator('[data-view="inbox"]').click();
    await expect(page.locator('.incident-card').first().locator('b')).toHaveCount(3);
    await page.locator('[data-inbox-id="exec-failed-sample-job"]').click();
    await expect(page.locator('.execution-timeline li')).toHaveCount(7);
    await expect(page.locator('.execution-timeline li').nth(1)).toHaveClass(/unobserved/);
    await expect(page.locator('.execution-timeline li').nth(4)).toContainText('目标快照');
    await expect(page.locator('.diagnosis-summary')).toContainText('exec-failed-sample-job');
    await expect(page).toHaveURL(/executionId=exec-failed-sample-job/);
    await page.reload();
    await expect(page.locator('.execution-timeline li')).toHaveCount(7);
    await page.locator('[data-close]').first().click();
    await page.locator('#execution-filter-job').fill('sample-job');
    await page.locator('[data-execution-filter="apply"]').click();
    await expect(page).toHaveURL(/jobId=sample-job/);
    await page.reload();
    await expect(page.locator('#execution-filter-job')).toHaveValue('sample-job');
  } finally {
    await app.close();
  }
});

test('shows persisted admission and outbox evidence across a reload', async ({ page }) => {
  const app = await startAdminUiFixture();
  try {
    app.api.state.diagnosticEvents = [
      { type: 'QUOTA_ADMISSION', occurredAt: '2026-07-18T10:00:01Z', source: 'PERSISTED_EVENT',
        outcome: 'ADMITTED', relatedId: 'tenant-blue', message: 'backlog quota admission' },
      { type: 'OUTBOX', occurredAt: '2026-07-18T10:00:02Z', source: 'PERSISTED_EVENT',
        outcome: 'CLAIMED', relatedId: 'exec-failed-sample-job', message: 'attempt 1' }
    ];
    await signIn(page, app.baseUrl);
    await page.locator('[data-view="inbox"]').click();
    await page.locator('[data-inbox-id="exec-failed-sample-job"]').click();
    await expect(page.locator('.execution-timeline li').nth(1)).toHaveClass(/^observed$/);
    await expect(page.locator('.execution-timeline li').nth(2)).toContainText('CLAIMED');
    await page.reload();
    await expect(page.locator('.execution-timeline li').nth(1)).toContainText('ADMITTED');
  } finally {
    await app.close();
  }
});

test('keeps inbox independent of execution filters and reports unavailable sources', async ({ page }) => {
  const app = await startAdminUiFixture();
  try {
    app.api.state.failedTriggerPages = true;
    await signIn(page, app.baseUrl);
    await page.locator('[data-locale="zh-CN"]').click();
    await page.locator('[data-view="executions"]').click();
    await page.locator('#execution-filter-job').fill('page-job');
    await page.locator('[data-execution-filter="apply"]').click();
    await page.locator('[data-view="inbox"]').click();
    await expect(page.locator('[data-inbox-id="exec-failed-sample-job"]')).toBeVisible();
    await expect(page.locator('[data-inbox-more="failedTriggers"]')).toBeVisible();
    await page.locator('[data-inbox-more="failedTriggers"]').click();
    await expect(page.locator('.incident-card', { hasText: 'failed-event-2' })).toBeVisible();
    await expect(page.locator('[data-inbox-more="failedTriggers"]')).toHaveCount(0);
    await expect(page.locator('[data-inbox-more="deadDispatches"]')).toBeVisible();
    await page.locator('[data-inbox-more="deadDispatches"]').click();
    await expect(page.locator('.incident-card', { hasText: 'dead-page-1' })).toBeVisible();
    await expect(page.locator('[data-inbox-more="deadDispatches"]')).toHaveCount(0);

    await page.locator('#refresh-page').click();
    await page.route('**/api/outbox/dead?limit=100&cursor=dead-2', route => route.fulfill({ status: 503, body: 'unavailable' }));
    await page.locator('[data-inbox-more="deadDispatches"]').click();
    await expect(page.locator('[data-inbox-coverage]')).toContainText('派发死信');
    await expect(page.locator('.incident-card', { hasText: 'dead-page-2' })).toBeVisible();

    await page.route('**/api/executions?limit=100', route => route.fulfill({ status: 503, body: 'unavailable' }));
    await page.locator('#refresh-page').click();
    await expect(page.locator('[data-inbox-coverage]')).toContainText('执行记录');
    await expect(page.locator('[data-inbox-coverage]')).toContainText('状态未知');
    await expect(page.getByText('当前没有待处理项')).toHaveCount(0);
    await page.locator('[data-locale="en-US"]').click();
    await expect(page.locator('[data-inbox-coverage]')).toContainText('Unavailable sources');
    await expect(page.locator('[data-inbox-more="deadDispatches"]')).toContainText('Load more Dead dispatches');
  } finally {
    await app.close();
  }
});

test('shows only permitted controls for reader and operator sessions', async ({ page }) => {
  const reader = await startAdminUiFixture();
  try {
    reader.api.state.loginRoles = ['READER'];
    await signIn(page, reader.baseUrl);
    await page.locator('[data-locale="zh-CN"]').click();
    await expect(page.locator('#session-role')).toContainText('只读');
    await page.locator('[data-locale="en-US"]').click();
    await expect(page.locator('#session-role')).toContainText('Reader: view only');
    await expect(page.locator('[data-view="tenants"]')).toBeHidden();
    await page.locator('[data-view="jobs"]').click();
    await expect(page.locator('[data-job-id="sample-job"][data-job-operation="view"]')).toBeVisible();
    await expect(page.locator('[data-job-id="sample-job"][data-job-operation="trigger"]')).toBeHidden();
    await expect(page.locator('#page-actions .primary')).toBeHidden();
  } finally {
    await reader.close();
  }

  const operator = await startAdminUiFixture();
  try {
    operator.api.state.loginRoles = ['OPERATOR'];
    await signIn(page, operator.baseUrl);
    await page.locator('[data-locale="zh-CN"]').click();
    await expect(page.locator('#session-role')).toContainText('操作员');
    await page.locator('[data-view="jobs"]').click();
    await expect(page.locator('[data-job-id="sample-job"][data-job-operation="trigger"]')).toBeVisible();
    await expect(page.locator('[data-job-id="sample-job"][data-job-operation="delete"]')).toBeHidden();
    await expect(page.locator('#page-actions .primary')).toBeHidden();
    await page.locator('[data-view="backfills"]').click();
    await expect(page.locator('#page-actions .primary')).toBeVisible();
  } finally {
    await operator.close();
  }
});

test('reports a missing handler even when a job already exists', async ({ page }) => {
  const app = await startAdminUiFixture();
  try {
    app.api.state.executorInstances[0].handlers = [];
    await signIn(page, app.baseUrl);
    await page.locator('[data-view="onboarding"]').click();
    const handlerCheck = page.locator('.readiness-card', { has: page.locator('h3', { hasText: 'Handler' }) });
    await expect(handlerCheck).toContainText('待处理');
    await expect(handlerCheck).toContainText('检查执行器注册信息');
  } finally {
    await app.close();
  }
});

test('requires a fresh tenant preview and retains edits', async ({ page }) => {
  const app = await startAdminUiFixture();
  try {
    await signIn(page, app.baseUrl);
    await page.locator('[data-view="tenants"]').click();
    await page.locator('[data-tenant-edit="default"]').click();
    const form = page.locator('#tenant-dialog');
    await expect(form.locator('button[type="submit"]')).toBeDisabled();
    await form.locator('[data-tenant-preview]').click();
    await expect(form.locator('button[type="submit"]')).toBeEnabled();
    await form.locator('[name="maxConcurrent"]').fill('9');
    await expect(form.locator('button[type="submit"]')).toBeDisabled();
    await expect(form.locator('[name="maxConcurrent"]')).toHaveValue('9');
  } finally {
    await app.close();
  }
});

test('previews job edits and invalidates the preview after a change', async ({ page }) => {
  const app = await startAdminUiFixture();
  try {
    await signIn(page, app.baseUrl);
    await page.locator('[data-view="jobs"]').click();
    await page.locator('[data-job-id="sample-job"][data-job-operation="edit"]').click();
    const form = page.locator('#job-edit-dialog');
    await expect(form.locator('button[type="submit"]')).toBeDisabled();
    await form.locator('[name="name"]').fill('New name');
    await form.locator('[name="retryMaxAttempts"]').fill('3');
    await form.locator('[data-preview-job-edit]').click();
    await expect(form.locator('[data-job-edit-preview]')).toContainText('New name');
    await expect(form.locator('[data-job-edit-preview]')).toContainText('最大重试次数');
    await expect(form.locator('button[type="submit"]')).toBeEnabled();
    await form.locator('[name="name"]').fill('Another name');
    await expect(form.locator('button[type="submit"]')).toBeDisabled();
  } finally {
    await app.close();
  }
});

test('keeps a job edit open after a version conflict', async ({ browser }) => {
  const app = await startAdminUiFixture();
  const first = await browser.newPage();
  const second = await browser.newPage();
  try {
    await Promise.all([signIn(first, app.baseUrl), signIn(second, app.baseUrl)]);
    for (const page of [first, second]) {
      await page.locator('[data-view="jobs"]').click();
      await page.locator('[data-job-id="sample-job"][data-job-operation="edit"]').click();
    }
    await first.locator('#job-edit-dialog [name="name"]').fill('First change');
    await first.locator('#job-edit-dialog [data-preview-job-edit]').click();
    await first.locator('#job-edit-dialog button[type="submit"]').click();
    await expect(first.locator('#job-edit-dialog')).toHaveCount(0);

    const form = second.locator('#job-edit-dialog');
    await form.locator('[name="name"]').fill('My unsaved change');
    await form.locator('[data-preview-job-edit]').click();
    await form.locator('button[type="submit"]').click();
    await expect(form).toBeVisible();
    await expect(form.locator('[name="name"]')).toHaveValue('My unsaved change');
    await expect(form.locator('[data-job-edit-preview]')).toContainText('当前输入已保留');
    await expect(form.locator('button[type="submit"]')).toBeDisabled();
    await form.locator('[data-preview-job-edit]').click();
    await expect(form.locator('[data-job-edit-preview]')).toContainText('First change → My unsaved change');
    await form.locator('button[type="submit"]').click();
    await expect(form).toHaveCount(0);
    expect(app.api.state.jobs.find(job => job.id === 'sample-job').name).toBe('My unsaved change');
  } finally {
    await Promise.all([first.close(), second.close()]);
    await app.close();
  }
});

test('finds a job from the global search', async ({ page }) => {
  const app = await startAdminUiFixture();
  try {
    await signIn(page, app.baseUrl);
    await page.locator('#global-search').fill('sample-job');
    await expect(page.locator('#global-results [data-search-view="jobs"]')).toBeVisible();
    await page.locator('#global-results [data-search-view="jobs"]').first().click();
    await expect(page).toHaveURL(/view=jobs/);
    await expect(page.locator('[data-view="jobs"]')).toHaveClass(/active/);
  } finally {
    await app.close();
  }
});

async function signIn(page, baseUrl) {
  await page.goto(baseUrl);
  await expect(page.locator('#login-form')).toBeVisible();
  await page.locator('#login-form [name="username"]').fill('admin');
  await page.locator('#login-form [name="password"]').fill('admin');
  await page.locator('#login-form button[type="submit"]').click();
  await expect(page.locator('#login-form')).toHaveCount(0);
}

async function startAdminUiFixture(options = {}) {
  const mockApi = await startMockAdminApi();
  const uiPort = await freePort();
  const uiProcess = spawn(process.execPath, ['server.mjs'], {
    cwd: new URL('..', import.meta.url),
    env: {
      ...process.env,
      FIREFLY_ADMIN_UI_HOST: '127.0.0.1',
      FIREFLY_ADMIN_UI_PORT: String(uiPort),
      FIREFLY_ADMIN_API: mockApi.baseUrl,
      FIREFLY_ADMIN_SESSION_IDLE_TIMEOUT: options.sessionIdleTimeout ?? '10s'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const output = [];
  uiProcess.stdout.on('data', chunk => output.push(chunk.toString()));
  uiProcess.stderr.on('data', chunk => output.push(chunk.toString()));
  await waitForHttp(`http://127.0.0.1:${uiPort}/ui/health`, uiProcess, output);
  return {
    baseUrl: `http://127.0.0.1:${uiPort}/`,
    api: mockApi,
    async close() {
      await closeChild(uiProcess);
      await mockApi.close();
    }
  };
}

async function startMockAdminApi() {
  const state = createMockState();
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      const body = await readJson(request);
      await routeMockRequest(state, request.method ?? 'GET', url, body, response);
    } catch (error) {
      json(response, 500, { error: 'mock_api_error', message: String(error?.message ?? error) });
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    state,
    close: () => new Promise(resolve => server.close(resolve))
  };
}

async function routeMockRequest(state, method, url, body, response) {
  if (method === 'GET' && url.pathname === '/api/auth/config') {
    json(response, 200, { enabled: true });
    return;
  }
  if (method === 'POST' && url.pathname === '/api/auth/login') {
    const valid = body.username === 'admin' && body.password === 'admin';
    json(response, valid ? 200 : 401, valid
      ? { accessToken: 'e2e-admin-token', expiresIn: 600, passwordChangeRequired: false, roles: state.loginRoles ?? ['ADMIN'] }
      : { error: 'invalid_credentials' });
    return;
  }
  if (method === 'GET' && url.pathname === '/api/overview') {
    json(response, 200, overview(state));
    return;
  }
  if (method === 'GET' && url.pathname === '/api/jobs') {
    json(response, 200, { jobs: state.jobs });
    return;
  }
  if (method === 'GET' && url.pathname === '/api/tenants') {
    json(response, 200, state.tenants);
    return;
  }
  const tenantMatch = url.pathname.match(/^\/api\/tenants\/([^/]+)$/);
  if (method === 'PUT' && tenantMatch) {
    const tenantId = decodeURIComponent(tenantMatch[1]);
    const previous = state.tenants.find(item => item.tenantId === tenantId);
    const saved = {
      tenantId,
      enabled: body.enabled !== false,
      weight: Number(body.weight ?? previous?.weight ?? 1),
      maxConcurrent: Number(body.maxConcurrent ?? previous?.maxConcurrent ?? 0),
      maxCpuMillis: Number(body.maxCpuMillis ?? previous?.maxCpuMillis ?? 0),
      maxMemoryBytes: Number(body.maxMemoryBytes ?? previous?.maxMemoryBytes ?? 0),
      maxBacklog: Number(body.maxBacklog ?? previous?.maxBacklog ?? 0),
      maxTriggerRatePerSecond: Number(body.maxTriggerRatePerSecond ?? previous?.maxTriggerRatePerSecond ?? 0),
      version: Number(previous?.version ?? 0) + 1,
      updatedAt: new Date().toISOString(),
      usage: previous?.usage ?? emptyTenantUsage()
    };
    state.tenants = [...state.tenants.filter(item => item.tenantId !== tenantId), saved];
    json(response, previous ? 200 : 201, saved);
    return;
  }
  const tenantPreviewMatch = url.pathname.match(/^\/api\/tenants\/([^/]+)\/quota-preview$/);
  if (method === 'POST' && tenantPreviewMatch) {
    const tenantId = decodeURIComponent(tenantPreviewMatch[1]);
    const tenant = state.tenants.find(item => item.tenantId === tenantId);
    json(response, 200, capacityPreview(tenant, body));
    return;
  }
  if (method === 'GET' && url.pathname === '/api/tenant-capacity') {
    json(response, 200, {items: state.tenants.map(tenant => capacityPreview(tenant, tenant)), nextCursor: ''});
    return;
  }
  const jobHistoryMatch = url.pathname.match(/^\/api\/jobs\/([^/]+)\/history$/);
  if (method === 'GET' && jobHistoryMatch) {
    const jobId = decodeURIComponent(jobHistoryMatch[1]);
    const cursor = url.searchParams.get('cursor');
    json(response, 200, cursor === 'history-2'
      ? { items: [historyRecord('history-page-1', jobId)], nextCursor: null, hasMore: false }
      : { items: [historyRecord('history-page-2', jobId)], nextCursor: 'history-2', hasMore: true });
    return;
  }
  if (method === 'GET' && url.pathname === '/api/calendars') {
    json(response, 200, { calendars: state.calendars });
    return;
  }
  if (method === 'POST' && url.pathname === '/api/calendars') {
    state.calendars.push({
      id: body.id,
      version: Number(body.version ?? 1),
      zoneId: body.zoneId ?? 'Asia/Shanghai',
      workingDays: body.workingDays ?? 'MONDAY,TUESDAY,WEDNESDAY,THURSDAY,FRIDAY',
      holidays: body.holidays ?? '',
      extraWorkingDays: body.extraWorkingDays ?? ''
    });
    json(response, 201, { status: 'created' });
    return;
  }
  if (method === 'POST' && url.pathname === '/api/jobs') {
    state.jobs.push(normalizeJob(body));
    json(response, 201, { status: 'created' });
    return;
  }
  const jobEditMatch = url.pathname.match(/^\/api\/jobs\/([^/]+)$/);
  if (method === 'GET' && jobEditMatch) {
    const jobId = decodeURIComponent(jobEditMatch[1]);
    const job = state.jobs.find(item => item.id === jobId);
    json(response, job ? 200 : 404, job ? { jobs: [job] } : { error: 'job_not_found' });
    return;
  }
  if (method === 'PUT' && jobEditMatch) {
    const jobId = decodeURIComponent(jobEditMatch[1]);
    const current = state.jobs.find(job => job.id === jobId);
    if (!current || Number(current.version) !== Number(body.expectedVersion)) {
      json(response, 409, { error: 'job_version_conflict', message: 'job definition changed since preview' });
      return;
    }
    Object.assign(current, normalizeJob({ ...current, ...body, id: jobId, version: current.version + 1 }));
    json(response, 200, { status: 'updated', id: jobId });
    return;
  }
  const triggerMatch = url.pathname.match(/^\/api\/jobs\/([^/]+)\/trigger$/);
  if (method === 'POST' && triggerMatch) {
    const jobId = decodeURIComponent(triggerMatch[1]);
    state.executions.unshift(runningExecution(jobId));
    json(response, 202, { status: 'triggered' });
    return;
  }
  if (method === 'GET' && url.pathname === '/api/executors') {
    json(response, 200, {
      definitions: state.executorDefinitions,
      instances: state.executorInstances,
      heartbeatTimeoutSeconds: 30,
      serverTime: new Date().toISOString()
    });
    return;
  }
  if (method === 'POST' && url.pathname === '/api/executor-definitions') {
    const protocols = Array.isArray(body.protocols) ? body.protocols : [body.protocols ?? 'TCP'];
    state.executorDefinitions.push({
      name: body.name,
      description: body.description ?? '',
      protocols,
      enabled: true
    });
    json(response, 201, { status: 'created' });
    return;
  }
  const executorMatch = url.pathname.match(/^\/api\/executor-definitions\/([^/]+)$/);
  if (method === 'DELETE' && executorMatch) {
    const name = decodeURIComponent(executorMatch[1]);
    state.executorDefinitions = state.executorDefinitions.filter(item => item.name !== name);
    state.executorInstances = state.executorInstances.filter(item => item.executorName !== name);
    json(response, 200, { status: 'deleted' });
    return;
  }
  if (method === 'GET' && url.pathname === '/api/executions') {
    if (url.searchParams.get('jobId') === 'page-job') {
      const cursor = url.searchParams.get('cursor');
      json(response, 200, cursor === 'page-2'
        ? { executions: [pagedExecution('page-execution-1')], nextCursor: null, hasMore: false }
        : { executions: [pagedExecution('page-execution-2')], nextCursor: 'page-2', hasMore: true });
      return;
    }
    json(response, 200, { executions: state.executions, nextCursor: null, hasMore: false });
    return;
  }
  const timelineMatch = url.pathname.match(/^\/api\/executions\/([^/]+)\/timeline$/);
  if (method === 'GET' && timelineMatch) {
    const executionId = decodeURIComponent(timelineMatch[1]);
    const execution = state.executions.find(item => item.executionId === executionId);
    const event = (type, occurredAt, source, message = '') => ({ type, occurredAt, source, message });
    json(response, 200, { events: execution ? [
      event('SCHEDULED', execution.scheduledFireTime, 'EXECUTION_SNAPSHOT'),
      event('DISPATCHED', execution.dispatchTime, 'EXECUTION_SNAPSHOT'),
      event('EXECUTION_STATUS', execution.endTime ?? execution.startTime, 'EXECUTION_SNAPSHOT'),
      ...(execution.targets?.length ? [event('ACKNOWLEDGED', execution.startTime, 'TARGET_SNAPSHOT'),
        event('TARGET_COMPLETED', execution.endTime, 'TARGET_SNAPSHOT', execution.targets[0].errorMessage)] : []),
      ...(state.diagnosticEvents ?? [])
    ] : [] });
    return;
  }
  const replayPreviewMatch = url.pathname.match(/^\/api\/executions\/([^/]+)\/replay\/preview$/);
  if (method === 'POST' && replayPreviewMatch) {
    const executionId = decodeURIComponent(replayPreviewMatch[1]);
    json(response, 200, {
      sourceExecutionId: executionId,
      sourceRootExecutionId: executionId,
      replayExecutionId: `replay-${executionId}`,
      dryRun: true,
      requiresConfirmation: true,
      failedTargetsOnly: body.failedTargetsOnly !== false,
      differences: ['parameters.mode: old -> new']
    });
    return;
  }
  const replayMatch = url.pathname.match(/^\/api\/executions\/([^/]+)\/replay$/);
  if (method === 'POST' && replayMatch) {
    const executionId = decodeURIComponent(replayMatch[1]);
    json(response, 202, {
      sourceExecutionId: executionId,
      sourceRootExecutionId: executionId,
      replayExecutionId: `replay-${executionId}`,
      dryRun: false,
      requiresConfirmation: true,
      failedTargetsOnly: body.failedTargetsOnly !== false,
      differences: ['parameters.mode: old -> new']
    });
    return;
  }
  const executionDetailMatch = url.pathname.match(/^\/api\/executions\/([^/]+)$/);
  if (method === 'GET' && executionDetailMatch) {
    const executionId = decodeURIComponent(executionDetailMatch[1]);
    json(response, 200, state.executions.find(item => item.executionId === executionId) ?? { executionId });
    return;
  }
  const cancelMatch = url.pathname.match(/^\/api\/executions\/([^/]+)\/cancel$/);
  if (method === 'POST' && cancelMatch) {
    const executionId = decodeURIComponent(cancelMatch[1]);
    state.executions = state.executions.map(item => item.executionId === executionId
      ? { ...item, status: 'CANCELLED', endTime: new Date().toISOString(), lastError: body.reason ?? '' }
      : item);
    json(response, 200, { status: 'cancelled' });
    return;
  }
  if (method === 'GET' && url.pathname === '/api/outbox/dead') {
    const cursor = url.searchParams.get('cursor');
    json(response, 200, cursor === 'dead-2'
      ? { deadDispatches: [pagedDeadDispatch('dead-page-1')], nextCursor: null, hasMore: false }
      : { deadDispatches: [pagedDeadDispatch('dead-page-2')], nextCursor: 'dead-2', hasMore: true });
    return;
  }
  if (method === 'GET' && url.pathname === '/api/backfills') {
    if (state.backfills.length) {
      json(response, 200, { backfills: state.backfills, nextCursor: null, hasMore: false });
    } else {
      const cursor = url.searchParams.get('cursor');
      json(response, 200, cursor === 'backfill-2'
        ? { backfills: [pagedBackfill('backfill-page-1')], nextCursor: null, hasMore: false }
        : { backfills: [pagedBackfill('backfill-page-2')], nextCursor: 'backfill-2', hasMore: true });
    }
    return;
  }
  if (method === 'GET' && url.pathname === '/api/audit') {
    const cursor = url.searchParams.get('cursor');
    json(response, 200, cursor === 'audit-2'
      ? { items: [auditRecord('audit-page-1')], nextCursor: null, hasMore: false }
      : { items: [auditRecord('audit-page-2')], nextCursor: 'audit-2', hasMore: true });
    return;
  }
  if (method === 'GET' && url.pathname === '/api/triggers/failed') {
    const cursor = url.searchParams.get('cursor');
    json(response, 200, state.failedTriggerPages
      ? cursor === 'failed-2'
        ? { failedTriggers: [{ ...state.failedTriggers[0], idempotencyKey: 'failed-event-2' }], nextCursor: null, hasMore: false }
        : { failedTriggers: state.failedTriggers, nextCursor: 'failed-2', hasMore: true }
      : { failedTriggers: state.failedTriggers, nextCursor: null, hasMore: false });
    return;
  }
  const failedTriggerMatch = url.pathname.match(/^\/api\/triggers\/failed\/([^/]+)\/(replay|acknowledge)$/);
  if (method === 'POST' && failedTriggerMatch) {
    const key = decodeURIComponent(failedTriggerMatch[1]);
    state.failedTriggers = state.failedTriggers.filter(item => item.idempotencyKey !== key);
    json(response, 202, failedTriggerMatch[2] === 'replay' ? { accepted: true } : { acknowledged: true });
    return;
  }
  if (method === 'POST' && url.pathname === '/api/backfills/preview') {
    json(response, 200, {
      requestId: body.requestId,
      expanded: 3,
      estimatedDuration: 'PT3S',
      canaryExecutions: body.canaryPercent < 100 ? 1 : 3,
      fireTimes: [1, 2, 3].map(offset => new Date(Date.now() - offset * 60_000).toISOString())
    });
    return;
  }
  if (method === 'POST' && url.pathname === '/api/backfills') {
    state.backfills.unshift({
      ...body,
      rootExecutionId: body.requestId,
      status: 'RUNNING',
      expanded: 3,
      dispatched: 0,
      failed: 0,
      cursor: 0,
      remaining: 3,
      canary: body.canaryPercent < 100,
      canaryExecutions: body.canaryPercent < 100 ? 1 : 3,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
    json(response, 202, state.backfills[0]);
    return;
  }
  const backfillDetailMatch = url.pathname.match(/^\/api\/backfills\/([^/]+)$/);
  if (method === 'GET' && backfillDetailMatch) {
    const requestId = decodeURIComponent(backfillDetailMatch[1]);
    const backfill = state.backfills.find(item => item.requestId === requestId);
    json(response, backfill ? 200 : 404, backfill ? { ...backfill, failures: [] } : { error: 'not_found' });
    return;
  }
  const backfillActionMatch = url.pathname.match(/^\/api\/backfills\/([^/]+)\/(pause|resume|cancel|promote)$/);
  if (method === 'POST' && backfillActionMatch) {
    const requestId = decodeURIComponent(backfillActionMatch[1]);
    const action = backfillActionMatch[2];
    state.backfills = state.backfills.map(item => item.requestId === requestId ? {
      ...item,
      status: action === 'pause' ? 'PAUSED' : action === 'cancel' ? 'CANCELLED' : 'RUNNING',
      canary: action === 'promote' ? false : item.canary,
      updatedAt: new Date().toISOString()
    } : item);
    json(response, 202, state.backfills.find(item => item.requestId === requestId));
    return;
  }
  if (method === 'GET' && url.pathname === '/api/nodes') {
    json(response, 200, { nodes: state.nodes });
    return;
  }
  if (method === 'GET' && url.pathname === '/api/plugins') {
    json(response, 200, { plugins: [] });
    return;
  }
  if (method === 'GET' && url.pathname === '/api/users') {
    json(response, 200, { users: state.users });
    return;
  }
  if (method === 'GET' && url.pathname === '/api/integration-key') {
    json(response, 200, { configured: true, version: 1, updatedAt: new Date().toISOString() });
    return;
  }
  if (method === 'GET' && url.pathname === '/api/schedules/timezones') {
    const query = url.searchParams.get('query') ?? '';
    const timezones = ['UTC', 'Asia/Shanghai', 'America/New_York'].filter(item => item.includes(query) || query === '');
    json(response, 200, { timezones });
    return;
  }
  if (method === 'POST' && url.pathname === '/api/schedules/preview') {
    json(response, 200, {
      cron: body.cron,
      nextFireTimes: [1, 2, 3, 4, 5].map(offset => ({
        instant: new Date(Date.now() + offset * 10_000).toISOString(),
        local: `+${offset * 10}s`
      }))
    });
    return;
  }
  json(response, 404, { error: 'not_found', path: url.pathname });
}

function createMockState() {
  const now = new Date();
  const startedAt = new Date(now.getTime() - 60_000).toISOString();
  return {
    startedAt,
    calendars: [],
    tenants: [{
      tenantId: 'default', enabled: true, weight: 1, maxConcurrent: 0,
      maxCpuMillis: 0, maxMemoryBytes: 0, maxBacklog: 0,
      maxTriggerRatePerSecond: 0, version: 1, updatedAt: startedAt,
      usage: emptyTenantUsage()
    }],
    jobs: [normalizeJob({ id: 'sample-job', name: 'Sample job' })],
    executorDefinitions: [{
      name: 'order-executor',
      description: 'Order service executor',
      protocols: ['TCP'],
      enabled: true
    }],
    executorInstances: [{
      executorName: 'order-executor',
      instanceId: 'order-executor-1',
      serviceName: 'order-service',
      handlers: ['com.firefly.OrderJob#run'],
      gatewayNodeId: 'gateway-1',
      host: '127.0.0.1',
      port: 1883,
      lastHeartbeatAt: now.toISOString(),
      heartbeatAgeSeconds: 1,
      status: 'ONLINE',
      resources: {
        availableCpuMillis: 2000,
        availableMemoryBytes: 536870912,
        activeExecutions: 1,
        tags: ['zone:test']
      }
    }],
    executions: [{
      executionId: 'exec-sample-job',
      jobId: 'sample-job',
      status: 'SUCCEEDED',
      scheduledFireTime: new Date(now.getTime() - 20_000).toISOString(),
      dispatchTime: new Date(now.getTime() - 19_500).toISOString(),
      startTime: new Date(now.getTime() - 19_000).toISOString(),
      endTime: new Date(now.getTime() - 18_000).toISOString()
    }, {
      executionId: 'exec-failed-sample-job',
      rootExecutionId: 'exec-failed-sample-job',
      jobId: 'billing-refresh',
      status: 'FAILED',
      scheduledFireTime: new Date(now.getTime() - 40_000).toISOString(),
      dispatchTime: new Date(now.getTime() - 39_500).toISOString(),
      startTime: new Date(now.getTime() - 39_000).toISOString(),
      endTime: new Date(now.getTime() - 38_000).toISOString(),
      targets: [{ targetExecutionId: 'failed-target-1', status: 'FAILED', errorMessage: 'boom' }]
    }],
    backfills: [],
    failedTriggers: [{
      idempotencyKey: 'failed-event-1',
      jobId: 'sample-job',
      eventType: 'ORDER_CREATED',
      failedAt: startedAt,
      failureReason: 'executor unavailable'
    }],
    nodes: [{
      nodeId: 'scheduler-1',
      roles: ['SCHEDULER', 'GATEWAY'],
      status: 'ONLINE',
      mode: 'CLUSTER',
      shards: [0, 1],
      leaseUntil: new Date(now.getTime() + 30_000).toISOString(),
      fencingToken: '1'
    }],
    users: [{
      username: 'admin',
      roles: ['ADMIN'],
      enabled: true,
      version: 1,
      createdAt: startedAt,
      updatedAt: startedAt
    }]
  };
}

function normalizeJob(job) {
  return {
    id: job.id,
    name: job.name ?? job.id,
    groupName: job.groupName ?? 'default',
    executorName: job.executorName ?? 'order-executor',
    handlerName: job.handlerName ?? 'com.firefly.OrderJob#run',
    businessHandlerName: job.handlerName ?? 'com.firefly.OrderJob#run',
    schedule: job.cron ?? job.schedule ?? '*/5 * * * * *',
    zoneId: job.zoneId ?? 'UTC',
    dispatchMode: job.dispatchMode ?? 'UNICAST',
    routingStrategy: job.routingStrategy ?? 'ROUND_ROBIN',
    completionPolicy: job.completionPolicy ?? 'ALL_SUCCESS',
    retryScope: job.retryScope ?? 'FAILED_TARGETS_ONLY',
    shardCount: Number(job.shardCount ?? 1),
    routingKey: job.routingKey ?? '',
    enabled: true,
    version: Number(job.version ?? 1),
    nextFireTime: new Date(Date.now() + 30_000).toISOString(),
    lastResult: '-',
    tenantId: job['param.firefly.resource.tenantId'] ?? job.tenantId ?? 'default',
    queuePriority: Number(job['param.firefly.resource.priority'] ?? job.queuePriority ?? 0),
    resourceCpuMillis: Number(job['param.firefly.resource.cpuMillis'] ?? job.resourceCpuMillis ?? 0),
    resourceMemoryBytes: Number(job['param.firefly.resource.memoryBytes'] ?? job.resourceMemoryBytes ?? 0)
  };
}

function emptyTenantUsage() {
  return {
    activeExecutions: 0,
    reservedCpuMillis: 0,
    reservedMemoryBytes: 0,
    backlog: 0,
    triggersInWindow: 0,
    triggerWindowStartedAt: new Date(0).toISOString()
  };
}

function capacityPreview(tenant, proposal) {
  const resource = (name, current, peak, proposed, recommended) => ({
    resource: name, current, average: peak * 0.7, peak, proposedLimit: proposed,
    recommendedLimit: recommended, saturationRatio: 0.05, rejections: 0,
    quality: 'COMPLETE', risk: proposed < recommended ? 'MEDIUM' : 'LOW',
    reasons: proposed < recommended ? ['PROPOSED_LIMIT_BELOW_RECOMMENDATION'] : []
  });
  const usage = tenant?.usage ?? emptyTenantUsage();
  const resources = [
    resource('concurrency', usage.activeExecutions, 2, Number(proposal.maxConcurrent ?? tenant.maxConcurrent), 3),
    resource('cpuMillis', usage.reservedCpuMillis, 100, Number(proposal.maxCpuMillis ?? tenant.maxCpuMillis), 120),
    resource('memoryBytes', usage.reservedMemoryBytes, 100, Number(proposal.maxMemoryBytes ?? tenant.maxMemoryBytes), 120),
    resource('backlog', usage.backlog, 8, Number(proposal.maxBacklog ?? tenant.maxBacklog), 10),
    resource('triggerRatePerSecond', usage.triggersInWindow, 4, Number(proposal.maxTriggerRatePerSecond ?? tenant.maxTriggerRatePerSecond), 5)
  ];
  return {tenantId: tenant.tenantId, evaluatedAt: new Date().toISOString(), baseVersion: tenant.version,
    window: {from: new Date(Date.now() - 604800000).toISOString(), to: new Date().toISOString(), coverageRatio: 1},
    overallRisk: resources.some(item => item.risk === 'MEDIUM') ? 'MEDIUM' : 'LOW',
    changes: [], resources, warnings: []};
}

function runningExecution(jobId) {
  return {
    executionId: `exec-${jobId}`,
    jobId,
    status: 'RUNNING',
    scheduledFireTime: new Date().toISOString(),
    dispatchTime: new Date().toISOString(),
    startTime: new Date().toISOString(),
    targets: [{
      targetId: `${jobId}-target-0`,
      status: 'RUNNING',
      attempts: 1
    }]
  };
}

function pagedExecution(executionId) {
  return {
    executionId,
    jobId: 'page-job',
    status: 'SUCCEEDED',
    scheduledFireTime: new Date().toISOString(),
    dispatchTime: new Date().toISOString(),
    startTime: new Date().toISOString(),
    endTime: new Date().toISOString()
  };
}

function auditRecord(auditId) {
  return {
    auditId,
    occurredAt: new Date().toISOString(),
    actor: 'operator',
    role: 'OPERATOR',
    action: 'POST /api/triggers/failed/event/replay',
    resourceType: 'triggers',
    resourceId: 'event',
    outcome: 'SUCCESS',
    detail: 'status=202'
  };
}

function historyRecord(historyId, jobId) {
  return {
    historyId,
    jobId,
    version: 2,
    action: 'UPDATE',
    actor: 'operator',
    occurredAt: new Date().toISOString()
  };
}

function pagedBackfill(requestId) {
  return {
    requestId,
    jobId: 'sample-job',
    fromInclusive: new Date().toISOString(),
    toInclusive: new Date().toISOString(),
    status: 'COMPLETED',
    cursor: 1,
    expanded: 1,
    dispatched: 1,
    failed: 0
  };
}

function pagedDeadDispatch(outboxId) {
  return {
    outboxId,
    jobId: 'sample-job',
    dispatchType: 'REMOTE',
    attempt: 5,
    availableAt: new Date().toISOString(),
    lastError: 'gateway unavailable'
  };
}

function overview(state) {
  const jobsEnabled = state.jobs.filter(job => job.enabled !== false).length;
  return {
    status: 'UP',
    startedAt: state.startedAt,
    jobsTotal: state.jobs.length,
    jobsEnabled,
    jobsDisabled: state.jobs.length - jobsEnabled,
    nodesOnline: state.nodes.length,
    executorsOnline: state.executorInstances.filter(item => item.status === 'ONLINE').length
  };
}

async function readJson(request) {
  if (request.method === 'GET' || request.method === 'HEAD') return {};
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

function json(response, status, body) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  response.end(JSON.stringify(body));
}

async function freePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function waitForHttp(url, process, output) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < 10_000) {
    if (process.exitCode !== null) {
      throw new Error(`Admin UI exited before it became healthy:\n${output.join('')}`);
    }
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  throw new Error(`Timed out waiting for Admin UI:\n${output.join('')}`);
}

async function closeChild(child) {
  if (child.exitCode !== null) return;
  child.kill();
  await Promise.race([
    once(child, 'exit'),
    new Promise(resolve => setTimeout(resolve, 2_000))
  ]);
  if (child.exitCode === null) child.kill('SIGKILL');
}
