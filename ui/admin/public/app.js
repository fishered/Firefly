const views = {
  overview: { title: '总览' },
  onboarding: { title: '首次接入' },
  inbox: { title: '待处理中心', action: 'refresh' },
  jobs: { title: '任务管理', action: 'new-job' },
  calendars: { title: '业务日历', action: 'new-calendar' },
  executors: { title: '执行器', action: 'new-executor' },
  executions: { title: '执行记录', action: 'refresh' },
  backfills: { title: '补数管理', action: 'new-backfill' },
  tenants: { title: '租户治理', action: 'new-tenant' },
  operations: { title: '运营审计', action: 'refresh' },
  nodes: { title: '节点与集群', badge: 'Cluster Mode', action: 'refresh' },
  plugins: { title: '插件' },
  settings: { title: '账号与安全', action: 'new-user' }
};

const state = {
  currentView: 'overview',
  config: null,
  session: null,
  overview: null,
  jobs: [],
  calendars: [],
  executions: [],
  deadDispatches: [],
  backfills: [],
  tenants: [],
  tenantCapacityReport: null,
  auditRecords: [],
  failedTriggers: [],
  inboxSnapshot: null,
  jobHistory: [],
  executionPage: { cursors: [null], index: 0, nextCursor: null, hasMore: false, limit: 20, jobId: '', status: '', from: '', to: '' },
  deadOutboxPage: { cursors: [null], index: 0, nextCursor: null, hasMore: false, limit: 20 },
  backfillPage: { cursors: [null], index: 0, nextCursor: null, hasMore: false, limit: 20 },
  auditPage: { cursors: [null], index: 0, nextCursor: null, hasMore: false, limit: 20, actor: '', action: '', resourceType: '', outcome: '', from: '', to: '' },
  jobHistoryPage: { cursors: [null], index: 0, nextCursor: null, hasMore: false, limit: 20, jobId: '', action: '', from: '', to: '' },
  executors: [],
  executorDefinitions: [],
  executorHeartbeatTimeoutSeconds: 30,
  executorServerTime: null,
  nodes: [],
  users: [],
  integrationKey: null,
  plugins: []
};
state.deepExecutionId = '';

const initialUrl = new URL(window.location.href);
const initialView = initialUrl.searchParams.get('view');
if (views[initialView]) state.currentView = initialView;
for (const key of ['jobId', 'status', 'from', 'to']) {
  state.executionPage[key] = initialUrl.searchParams.get(key) ?? '';
}

const viewLoadedAt = new Map();
const pendingRequests = new Map();
const VIEW_CACHE_MS = 5000;

const jobFieldHelp = {
  executorName: ['执行器是承载任务的逻辑服务池，可由一个或多个服务实例共同注册。'],
  handlerName: [
    '执行入口由 Starter 根据“完整类名#方法名”自动注册，普通情况下不需要手工维护。',
    '任务表单只展示自动绑定的入口，不提供手工选择。'
  ],
  dispatchMode: [
    'UNICAST：选择一个在线实例，任务只执行一次。',
    'BROADCAST：每个在线实例各执行一次。',
    'SHARDING：拆成指定数量的逻辑分片，每个分片执行一次。'
  ],
  routingStrategy: [
    'ROUND_ROBIN：按顺序轮换实例。',
    'RANDOM：每次随机选择实例。',
    'CONSISTENT_HASH：相同路由键尽量落到同一实例。'
  ],
  completionPolicy: [
    'ALL_SUCCESS：所有目标成功才算成功。',
    'ANY_SUCCESS：任意一个目标成功即算成功。',
    'QUORUM：超过半数目标成功即算成功。'
  ],
  retryScope: [
    'FAILED_TARGETS_ONLY：只重试失败、超时或缺失的目标。',
    'ALL_TARGETS：包括已成功目标在内全部重跑，业务必须幂等。'
  ],
  shardCount: ['仅 SHARDING 生效。例如分片数为 8，会产生 0～7 共 8 个子执行，并向处理器传入分片索引和总数。'],
  routingKey: ['一致性哈希使用它稳定选择实例；分片模式使用“路由键 + 分片索引”分配各分片。留空时每次执行使用 executionId。']
};

const executorFieldHelp = {
  protocols: [
    'TCP：通过 Netty 长连接注册、心跳和接收任务，是当前远程执行器使用的协议。',
    'HTTP：领域模型已预留，但当前尚未实现完整的任务传输。',
    'EMBEDDED：用于与 Scheduler 同进程运行的处理器，由代码注册，不通过 Admin 页面手动创建。'
  ]
};

document.querySelectorAll('.nav').forEach(button => {
  button.addEventListener('click', () => setView(button.dataset.view));
});
window.addEventListener('popstate', () => {
  const url = new URL(window.location.href);
  for (const key of ['jobId', 'status', 'from', 'to']) state.executionPage[key] = url.searchParams.get(key) ?? '';
  resetCursorPage(state.executionPage);
  setView(views[url.searchParams.get('view')] ? url.searchParams.get('view') : 'overview', false);
});
let searchTimer = null;
document.getElementById('global-search').addEventListener('input', event => {
  clearTimeout(searchTimer);
  const query = event.currentTarget.value.trim();
  searchTimer = setTimeout(() => renderGlobalSearch(query), 200);
});
document.querySelectorAll('[data-logout]').forEach(button => button.addEventListener('click', logout));
document.querySelectorAll('[data-locale]').forEach(button => {
  button.addEventListener('click', () => window.FireflyI18n.setLocale(button.dataset.locale));
});
document.addEventListener('firefly:locale-change', () => {
  const view = state.currentView || 'overview';
  if (!views[view]) {
    state.currentView = 'overview';
  }
  const activeView = state.currentView;
  document.getElementById('page-title').textContent = views[activeView].title;
  renderActions(activeView);
  if (state.session) {
    renderView(activeView);
    updateSessionSummary();
  } else if (document.body.classList.contains('auth-required')) {
    showLogin();
  }
  window.FireflyI18n.localize(document.body);
});

let sessionTimer = null;

bootstrap();

async function bootstrap() {
  await loadUiConfig();
  if (!await restoreSession()) {
    showLogin();
    return;
  }
  await activateConsole();
}

async function restoreSession() {
  try {
    const response = await fetch('/ui/auth/session', { headers: { Accept: 'application/json' } });
    if (!response.ok) return false;
    const session = await response.json();
    if (!session.authenticated) return false;
    state.session = session;
    return true;
  } catch {
    return false;
  }
}

async function activateConsole() {
  document.body.classList.remove('auth-pending', 'auth-required');
  document.body.dataset.accessLevel = accessLevel();
  document.getElementById('modal-root').innerHTML = '';
  document.querySelectorAll('[data-logout]').forEach(button => {
    button.hidden = state.session?.authenticationEnabled === false;
  });
  updateSessionSummary();
  clearInterval(sessionTimer);
  sessionTimer = setInterval(updateSessionSummary, 1000);
  if (state.session?.passwordChangeRequired) {
    showPasswordChange();
    return;
  }
  await setView(state.currentView ?? 'overview');
  const executionId = initialUrl.searchParams.get('executionId');
  if (state.currentView === 'executions' && executionId) await openExecutionDetail(executionId);
}

function showLogin(message = '') {
  state.session = null;
  clearInterval(sessionTimer);
  document.body.classList.remove('auth-pending');
  document.body.classList.add('auth-required');
  const root = document.getElementById('modal-root');
  root.innerHTML = `
    <main class="login-screen">
      <section class="login-panel" aria-labelledby="login-title">
        <div class="login-brand"><img class="brand-logo" src="/firefly-mark.svg" alt=""><strong>Firefly</strong></div>
        <h1 id="login-title">登录管理控制台</h1>
        <form id="login-form">
          <label class="field">用户名<input name="username" value="admin" autocomplete="username" required autofocus></label>
          <label class="field">密码<input type="password" name="password" autocomplete="current-password" required></label>
          <div class="login-error" role="alert">${escapeHtml(message)}</div>
          <button class="btn primary login-submit" type="submit">登录</button>
        </form>
      </section>
    </main>`;
  root.querySelector('#login-form').addEventListener('submit', submitLogin);
}

function showPasswordChange(message = '') {
  clearInterval(sessionTimer);
  document.body.classList.remove('auth-pending', 'auth-required');
  const root = document.getElementById('modal-root');
  root.innerHTML = `
    <main class="login-screen">
      <section class="login-panel" aria-labelledby="password-change-title">
        <div class="login-brand"><img class="brand-logo" src="/firefly-mark.svg" alt=""><strong>Firefly</strong></div>
        <h1 id="password-change-title">修改初始密码</h1>
        <form id="password-change-form">
          <label class="field">当前密码<input type="password" name="currentPassword" autocomplete="current-password" required autofocus></label>
          <label class="field">新密码<input type="password" name="newPassword" autocomplete="new-password" minlength="8" maxlength="256" required></label>
          <label class="field">确认新密码<input type="password" name="confirmPassword" autocomplete="new-password" minlength="8" maxlength="256" required></label>
          <div class="login-error" role="alert">${escapeHtml(message)}</div>
          <button class="btn primary login-submit" type="submit">保存并重新登录</button>
        </form>
      </section>
    </main>`;
  root.querySelector('#password-change-form').addEventListener('submit', submitPasswordChange);
}

async function submitPasswordChange(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = form.querySelector('button[type="submit"]');
  const error = form.querySelector('.login-error');
  const currentPassword = form.elements.currentPassword.value;
  const newPassword = form.elements.newPassword.value;
  const confirmPassword = form.elements.confirmPassword.value;
  error.textContent = '';
  if (newPassword !== confirmPassword) {
    error.textContent = '两次输入的新密码不一致';
    return;
  }
  submit.disabled = true;
  try {
    const response = await fetch('/api/auth/password', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...(state.session?.csrfToken ? { 'X-Firefly-CSRF': state.session.csrfToken } : {})
      },
      body: JSON.stringify({ currentPassword, newPassword })
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(passwordChangeError(body.error, body.message));
    const csrfToken = state.session?.csrfToken;
    await fetch('/ui/auth/logout', {
      method: 'POST',
      headers: csrfToken ? { 'X-Firefly-CSRF': csrfToken } : {}
    }).catch(() => {});
    showLogin('密码已修改，请重新登录');
  } catch (failure) {
    error.textContent = failure.message;
  } finally {
    submit.disabled = false;
  }
}

async function submitLogin(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = form.querySelector('button[type="submit"]');
  const error = form.querySelector('.login-error');
  const credentials = Object.fromEntries(new FormData(form).entries());
  submit.disabled = true;
  error.textContent = '';
  try {
    const response = await fetch('/ui/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(credentials)
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(loginError(body.error));
    state.session = body;
    await activateConsole();
  } catch (failure) {
    error.textContent = failure.message;
  } finally {
    submit.disabled = false;
  }
}

async function logout() {
  const csrfToken = state.session?.csrfToken;
  try {
    await fetch('/ui/auth/logout', {
      method: 'POST',
      headers: csrfToken ? { 'X-Firefly-CSRF': csrfToken } : {}
    });
  } finally {
    showLogin();
  }
}

function loginError(code) {
  return {
    invalid_credentials: '用户名或密码错误',
    too_many_login_attempts: '登录失败次数过多，请稍后重试',
    authentication_service_unavailable: '认证服务暂时不可用',
    credentials_required: '请输入用户名和密码'
  }[code] ?? '登录失败';
}

function passwordChangeError(code, message) {
  return {
    invalid_credentials: '当前密码不正确',
    user_version_conflict: '账号已被更新，请重新登录后再修改',
    csrf_validation_failed: '会话校验失败，请重新登录',
    password_change_required: '请先修改初始密码'
  }[code] ?? message ?? '密码修改失败';
}

function updateSessionSummary() {
  if (!state.session) return;
  updateServerUptime();
  const absolute = new Date(state.session.expiresAt).getTime();
  const idle = new Date(state.session.idleExpiresAt).getTime();
  const remaining = Math.min(absolute, idle) - Date.now();
  if (remaining <= 0) {
    showLogin('会话已过期，请重新登录');
    return;
  }
  document.getElementById('session-subject').textContent = state.session.subject;
  document.getElementById('session-role').textContent = {
    ADMIN: '管理员：可管理账号、租户和配置',
    OPERATOR: '操作员：可执行和编辑；创建及治理需管理员',
    READER: '只读：可查看，不能修改'
  }[accessLevel()];
  document.getElementById('session-expiry').textContent = `会话剩余 ${formatRemaining(remaining)}`;
}

function formatRemaining(milliseconds) {
  const totalSeconds = Math.max(0, Math.ceil(milliseconds / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

async function setView(view, updateUrl = true) {
  if (!views[view]) return;
  if (accessLevel() !== 'ADMIN' && ['tenants', 'settings'].includes(view)) view = 'overview';
  if (view !== 'executions') state.deepExecutionId = '';
  state.currentView = view;
  document.body.dataset.currentView = view;
  if (updateUrl) syncViewUrl();
  document.querySelectorAll('.nav').forEach(button => {
    button.classList.toggle('active', button.dataset.view === view);
  });
  document.getElementById('page-title').textContent = views[view].title;
  const badge = document.getElementById('page-badge');
  badge.textContent = views[view].badge ?? '';
  badge.classList.toggle('hidden', !views[view].badge);
  renderActions(view);
  renderView(view);
  await refreshView(false, false);
  window.FireflyI18n.localize(document.body);
}

function accessLevel() {
  const roles = state.session?.roles ?? [];
  if (roles.includes('ADMIN')) return 'ADMIN';
  if (roles.includes('OPERATOR')) return 'OPERATOR';
  return 'READER';
}

function syncViewUrl() {
  const url = new URL(window.location.href);
  url.searchParams.set('view', state.currentView);
  for (const key of ['jobId', 'status', 'from', 'to']) {
    if (state.currentView === 'executions' && state.executionPage[key]) url.searchParams.set(key, state.executionPage[key]);
    else url.searchParams.delete(key);
  }
  if (state.currentView === 'executions' && state.deepExecutionId) url.searchParams.set('executionId', state.deepExecutionId);
  else url.searchParams.delete('executionId');
  history.replaceState(null, '', url);
}

async function refreshView(notify = true, force = true) {
  await loadViewData(state.currentView, force);
  renderView(state.currentView);
  if (notify) toast(state.currentView === 'inbox' && state.inboxSnapshot?.failedSources.length ? '部分来源读取失败，请检查后重试' : '已刷新');
}

function renderActions(view) {
  const actions = document.getElementById('page-actions');
  if (views[view].action === 'new-job') {
    actions.innerHTML = `<button class="btn primary" type="button"><span>＋</span>新建任务</button>`;
    actions.querySelector('button').addEventListener('click', openJobDialog);
    return;
  }
  if (views[view].action === 'new-calendar') {
    actions.innerHTML = `<button class="btn primary" type="button"><span>＋</span>新建日历</button>`;
    actions.querySelector('button').addEventListener('click', openCalendarDialog);
    return;
  }
  if (views[view].action === 'new-executor') {
    actions.innerHTML = `<button class="btn primary" type="button"><span>+</span>新建执行器</button>`;
    actions.querySelector('button').addEventListener('click', openExecutorDialog);
    return;
  }
  if (views[view].action === 'new-backfill') {
    actions.innerHTML = `<button class="btn primary" type="button"><span>+</span>新建补数</button><button id="refresh-page" class="btn" type="button"><span>⟳</span>刷新</button>`;
    actions.querySelector('.primary').addEventListener('click', openBackfillDialog);
    document.getElementById('refresh-page').addEventListener('click', () => refreshView(true));
    return;
  }
  if (views[view].action === 'new-tenant') {
    actions.innerHTML = `<button class="btn primary" type="button"><span>+</span>新建租户</button><button id="refresh-page" class="btn" type="button"><span>⟳</span>刷新</button>`;
    actions.querySelector('.primary').addEventListener('click', () => openTenantDialog());
    document.getElementById('refresh-page').addEventListener('click', () => refreshView(true));
    return;
  }
  if (views[view].action === 'refresh') {
    actions.innerHTML = `<button id="refresh-page" class="btn" type="button"><span>⟳</span>刷新</button>`;
    document.getElementById('refresh-page').addEventListener('click', () => refreshView(true));
    return;
  }
  if (views[view].action === 'new-user') {
    actions.innerHTML = `<button class="btn primary" type="button"><span>+</span>新建账号</button>`;
    actions.querySelector('button').addEventListener('click', () => openUserDialog());
    return;
  }
  actions.innerHTML = '';
}

async function loadViewData(view, force) {
  const loadedAt = viewLoadedAt.get(view) ?? 0;
  if (!force && Date.now() - loadedAt < VIEW_CACHE_MS) return;
  const loaders = {
    overview: [loadOverview, loadJobs, loadExecutors, loadExecutions, loadNodes],
    onboarding: [loadOverview, loadJobs, loadExecutors, loadExecutions, loadNodes, loadIntegrationKey],
    inbox: [loadInboxData],
    jobs: [loadJobs, loadExecutors, loadCalendars, loadTenants],
    calendars: [loadCalendars],
    executors: [loadExecutors],
    executions: [loadExecutions, loadDeadDispatches],
    backfills: [loadBackfills, loadJobs],
    tenants: [loadTenants],
    operations: [loadAuditRecords, loadFailedTriggers],
    nodes: [loadNodes],
    plugins: [loadPlugins],
    settings: [loadUsers, loadIntegrationKey]
  }[view] ?? [];
  await Promise.allSettled(loaders.map(loader => loader()));
  viewLoadedAt.set(view, Date.now());
}

async function loadInboxData() {
  const sources = [
    ['执行记录', '/api/executions?limit=100', 'executions'],
    ['执行器', '/api/executors', 'instances'],
    ['派发死信', '/api/outbox/dead?limit=100', 'deadDispatches'],
    ['补数', '/api/backfills?limit=100', 'backfills'],
    ['失败事件', '/api/triggers/failed?limit=100', 'failedTriggers'],
    ['节点', '/api/nodes', 'nodes'],
    ['租户', '/api/tenants', 'tenants']
  ];
  const results = await Promise.allSettled(sources.map(([, path]) => api(path)));
  const snapshot = { failedSources: [], limitedSources: [], pages: {} };
  sources.forEach(([label, path, key], index) => {
    const result = results[index];
    if (result.status === 'rejected') {
      snapshot[key] = [];
      snapshot.failedSources.push(label);
      return;
    }
    const data = result.value;
    snapshot[key] = key === 'nodes'
      ? normalizeList(data, key).map(normalizeNode)
      : normalizeList(data, key);
    if (key === 'instances' && !snapshot.instances.length) snapshot.instances = normalizeList(data, 'executors');
    if (data?.hasMore) {
      snapshot.limitedSources.push(label);
      snapshot.pages[key] = { label, path, nextCursor: data.nextCursor ?? null };
    }
  });
  state.inboxSnapshot = snapshot;
}

async function loadMoreInboxSource(key) {
  const snapshot = state.inboxSnapshot;
  const page = snapshot?.pages[key];
  if (!page || page.loading) return;
  if (!page.nextCursor) {
    if (!snapshot.failedSources.includes(page.label)) snapshot.failedSources.push(page.label);
    if (state.currentView === 'inbox') renderView('inbox');
    return;
  }
  page.loading = true;
  try {
    const url = new URL(page.path, window.location.origin);
    url.searchParams.set('cursor', page.nextCursor);
    const data = await api(`${url.pathname}${url.search}`);
    snapshot[key].push(...normalizeList(data, key));
    page.nextCursor = data.nextCursor ?? null;
    if (!data.hasMore) {
      delete snapshot.pages[key];
      snapshot.limitedSources = snapshot.limitedSources.filter(label => label !== page.label);
    }
    snapshot.failedSources = snapshot.failedSources.filter(label => label !== page.label);
  } catch {
    if (!snapshot.failedSources.includes(page.label)) snapshot.failedSources.push(page.label);
    toast(`${page.label}下一页读取失败，请重试`);
  } finally {
    page.loading = false;
    if (state.currentView === 'inbox') renderView('inbox');
  }
}

async function loadUiConfig() {
  try {
    state.config = await request('/ui/config');
  } catch {
    state.config = null;
  }
}

async function loadOverview() {
  try {
    state.overview = await api('/api/overview');
  } catch {
    state.overview = null;
  }
}

async function loadJobs() {
  try {
    const data = await api('/api/jobs');
    const jobs = normalizeList(data, 'jobs');
    state.jobs = jobs.map(normalizeJob);
  } catch {
    state.jobs = [];
  }
}

async function loadCalendars() {
  try { state.calendars = normalizeList(await api('/api/calendars'), 'calendars'); }
  catch { state.calendars = []; }
}

async function loadExecutors() {
  try {
    const data = await api('/api/executors');
    state.executorDefinitions = normalizeList(data, 'definitions');
    state.executors = normalizeList(data, 'instances');
    if (!state.executors.length) state.executors = normalizeList(data, 'executors');
    state.executorHeartbeatTimeoutSeconds = Number(data.heartbeatTimeoutSeconds ?? 30);
    state.executorServerTime = data.serverTime ?? null;
  } catch {
    state.executors = [];
    state.executorDefinitions = [];
  }
}

async function loadExecutions() {
  try {
    const page = state.executionPage;
    const params = new URLSearchParams({ limit: String(page.limit) });
    const cursor = page.cursors[page.index];
    if (cursor) params.set('cursor', cursor);
    if (page.jobId) params.set('jobId', page.jobId);
    if (page.status) params.set('status', page.status);
    if (page.from) params.set('from', new Date(`${page.from}T00:00:00`).toISOString());
    if (page.to) {
      const toExclusive = new Date(`${page.to}T00:00:00`);
      toExclusive.setDate(toExclusive.getDate() + 1);
      params.set('to', toExclusive.toISOString());
    }
    const data = await api(`/api/executions?${params}`);
    state.executions = normalizeList(data, 'executions');
    page.nextCursor = data.nextCursor ?? null;
    page.hasMore = Boolean(data.hasMore);
  } catch {
    state.executions = [];
  }
}

async function loadDeadDispatches() {
  try {
    const page = state.deadOutboxPage;
    const params = new URLSearchParams({ limit: String(page.limit) });
    const cursor = page.cursors[page.index];
    if (cursor) params.set('cursor', cursor);
    const data = await api(`/api/outbox/dead?${params}`);
    state.deadDispatches = normalizeList(data, 'deadDispatches');
    page.nextCursor = data.nextCursor ?? null;
    page.hasMore = Boolean(data.hasMore);
  } catch {
    state.deadDispatches = [];
  }
}

async function loadBackfills() {
  try {
    const page = state.backfillPage;
    const params = new URLSearchParams({ limit: String(page.limit) });
    const cursor = page.cursors[page.index];
    if (cursor) params.set('cursor', cursor);
    const data = await api(`/api/backfills?${params}`);
    state.backfills = normalizeList(data, 'backfills');
    page.nextCursor = data.nextCursor ?? null;
    page.hasMore = Boolean(data.hasMore);
  } catch {
    state.backfills = [];
  }
}

async function loadAuditRecords() {
  try {
    const page = state.auditPage;
    const params = cursorQuery(page);
    for (const key of ['actor', 'action', 'resourceType', 'outcome']) {
      if (page[key]) params.set(key, page[key]);
    }
    appendDateRange(params, page);
    const data = await api(`/api/audit?${params}`);
    state.auditRecords = normalizeList(data, 'items');
    page.nextCursor = data.nextCursor ?? null;
    page.hasMore = Boolean(data.hasMore);
  } catch {
    state.auditRecords = [];
  }
}

async function loadFailedTriggers() {
  try {
    state.failedTriggers = normalizeList(await api('/api/triggers/failed?limit=100'), 'failedTriggers');
  } catch {
    state.failedTriggers = [];
  }
}

async function loadJobHistory() {
  const page = state.jobHistoryPage;
  const params = cursorQuery(page);
  if (page.action) params.set('action', page.action);
  appendDateRange(params, page);
  const data = await api(`/api/jobs/${encodeURIComponent(page.jobId)}/history?${params}`);
  state.jobHistory = normalizeList(data, 'items');
  page.nextCursor = data.nextCursor ?? null;
  page.hasMore = Boolean(data.hasMore);
}

function cursorQuery(page) {
  const params = new URLSearchParams({ limit: String(page.limit) });
  const cursor = page.cursors[page.index];
  if (cursor) params.set('cursor', cursor);
  return params;
}

function appendDateRange(params, page) {
  if (page.from) params.set('from', new Date(`${page.from}T00:00:00`).toISOString());
  if (page.to) {
    const toExclusive = new Date(`${page.to}T00:00:00`);
    toExclusive.setDate(toExclusive.getDate() + 1);
    params.set('to', toExclusive.toISOString());
  }
}

async function loadNodes() {
  try {
    const data = await api('/api/nodes');
    const nodes = normalizeList(data, 'nodes');
    state.nodes = nodes.map(normalizeNode);
  } catch {
    state.nodes = [];
  }
}

async function loadUsers() {
  try {
    const data = await api('/api/users');
    state.users = normalizeList(data, 'users');
  } catch {
    state.users = [];
  }
}

async function loadIntegrationKey() {
  try {
    state.integrationKey = await api('/api/integration-key');
  } catch {
    state.integrationKey = null;
  }
}

async function loadPlugins() {
  try {
    const data = await api('/api/plugins');
    state.plugins = normalizeList(data, 'plugins');
  } catch {
    state.plugins = [];
  }
}

async function loadTenants() {
  try {
    state.tenants = normalizeList(await api('/api/tenants'), 'tenants');
  } catch {
    state.tenants = [];
  }
}

function renderView(view) {
  const root = document.getElementById('view-root');
  if (view === 'overview') root.innerHTML = overviewPage();
  if (view === 'onboarding') root.innerHTML = onboardingPage();
  if (view === 'inbox') root.innerHTML = inboxPage();
  if (view === 'jobs') root.innerHTML = jobsPage();
  if (view === 'calendars') root.innerHTML = calendarsPage();
  if (view === 'executors') root.innerHTML = executorsPage();
  if (view === 'executions') root.innerHTML = executionsPage();
  if (view === 'backfills') root.innerHTML = backfillsPage();
  if (view === 'tenants') root.innerHTML = tenantsPage();
  if (view === 'operations') root.innerHTML = operationsPage();
  if (view === 'nodes') root.innerHTML = nodesPage();
  if (view === 'plugins') root.innerHTML = pluginsPage();
  if (view === 'settings') root.innerHTML = usersPage();
  bindViewActions(view);
}

function tenantsPage() {
  const rows = state.tenants.map(tenant => {
    const usage = tenant.usage ?? {};
    return tableRow([
      code(tenant.tenantId),
      statusText(tenant.enabled ? 'ENABLED' : 'DISABLED', tenant.enabled ? 'success' : 'muted'),
      text(String(tenant.weight ?? 1)),
      tenantUsageCell(usage.activeExecutions, tenant.maxConcurrent),
      tenantUsageCell(usage.reservedCpuMillis, tenant.maxCpuMillis, 'ms'),
      tenantUsageCell(usage.reservedMemoryBytes, tenant.maxMemoryBytes, 'B'),
      tenantUsageCell(usage.backlog, tenant.maxBacklog),
      tenantUsageCell(usage.triggersInWindow, tenant.maxTriggerRatePerSecond, '/s'),
      text(String(tenant.version ?? 0)),
      `<button class="link-button" type="button" data-tenant-edit="${escapeHtml(tenant.tenantId)}">编辑配额</button>`
    ]);
  }).join('');
  const saturated = state.tenants.filter(tenant => tenantSaturated(tenant)).length;
  return `
    <section class="summary-strip">
      ${statCard('租户总数', state.tenants.length, '个', '动态配置即时生效', '◈', 'primary')}
      ${statCard('已启用租户', state.tenants.filter(item => item.enabled).length, '个', '可接受新任务', '●', 'yellow')}
      ${statCard('接近配额', saturated, '个', saturated ? '使用率达到 90%' : '当前容量充足', '▲', 'red', saturated ? 'warning' : 'success')}
    </section>
    <section class="table-card">
      <div class="table-toolbar"><div><strong>租户配额与实时用量</strong><span class="table-count">共 ${state.tenants.length} 条</span></div><div><button class="btn" type="button" data-capacity-report>容量报告</button> <span class="muted">0 表示不限制</span></div></div>
      <div class="table-scroll"><table>
        <thead><tr>${headers(['Tenant ID', 'Status', 'Weight', 'Concurrency', 'CPU', 'Memory', 'Backlog', 'Trigger rate', 'Version', 'Actions'])}</tr></thead>
        <tbody>${rows || emptyRow(10, '暂无租户配置')}</tbody>
      </table></div>
    </section>
    ${capacityReportPanel()}`;
}

function capacityReportPanel() {
  if (!state.tenantCapacityReport) return '';
  const items = normalizeList(state.tenantCapacityReport, 'items');
  const rows = items.map(item => tableRow([
    code(item.tenantId), statusText(item.overallRisk ?? 'UNKNOWN', capacityRiskTone(item.overallRisk)),
    text(`${Math.round(Number(item.window?.coverageRatio ?? 0) * 100)}%`),
    text(String((item.resources ?? []).reduce((sum, resource) => sum + Number(resource.rejections ?? 0), 0))),
    `<button class="link-button" type="button" data-tenant-edit="${escapeHtml(item.tenantId)}">查看并调整</button>`
  ])).join('');
  return `<section class="table-card" data-capacity-report-panel>
    <div class="table-toolbar"><div><strong>容量风险报告</strong><span class="table-count">${items.length} 个租户</span></div>
      <div><button class="btn" type="button" data-capacity-export="json">导出 JSON</button> <button class="btn" type="button" data-capacity-export="csv">导出 CSV</button></div></div>
    <div class="table-scroll"><table><thead><tr>${headers(['Tenant ID', 'Risk', 'Coverage', 'Rejections', 'Actions'])}</tr></thead>
      <tbody>${rows || emptyRow(5, '暂无容量数据')}</tbody></table></div></section>`;
}

function capacityRiskTone(risk) {
  if (risk === 'CRITICAL' || risk === 'HIGH') return 'danger';
  if (risk === 'MEDIUM' || risk === 'UNKNOWN') return 'warning';
  return 'success';
}

function tenantUsageCell(value, limit, suffix = '') {
  const actual = Number(value ?? 0);
  const maximum = Number(limit ?? 0);
  const level = maximum > 0 && actual >= maximum ? 'danger' : maximum > 0 && actual / maximum >= 0.9 ? 'warning' : 'success';
  const format = number => suffix === 'B' ? formatBytes(number) : `${number}${suffix}`;
  return `<span class="${level}">${format(actual)}</span><span class="muted"> / ${maximum > 0 ? format(maximum) : '∞'}</span>`;
}

function formatBytes(value) {
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(1)} GiB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MiB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KiB`;
  return `${value} B`;
}

function tenantSaturated(tenant) {
  const usage = tenant.usage ?? {};
  return [
    [usage.activeExecutions, tenant.maxConcurrent],
    [usage.reservedCpuMillis, tenant.maxCpuMillis],
    [usage.reservedMemoryBytes, tenant.maxMemoryBytes],
    [usage.backlog, tenant.maxBacklog],
    [usage.triggersInWindow, tenant.maxTriggerRatePerSecond]
  ].some(([value, limit]) => Number(limit) > 0 && Number(value ?? 0) / Number(limit) >= 0.9);
}

function openTenantDialog(existing = null) {
  const root = document.getElementById('modal-root');
  const tenant = existing ?? {
    tenantId: '', enabled: true, weight: 1, maxConcurrent: 0, maxCpuMillis: 0,
    maxMemoryBytes: 0, maxBacklog: 0, maxTriggerRatePerSecond: 0, version: 0
  };
  root.innerHTML = `
    <div class="modal-mask" role="dialog" aria-modal="true" aria-labelledby="tenant-dialog-title">
      <form id="tenant-dialog" class="modal">
        <div class="modal-header"><div><h2 id="tenant-dialog-title">${existing ? '编辑租户配额' : '新建租户'}</h2><div class="modal-subtitle">并发、CPU、内存、积压和触发速率由所有 Gateway/Scheduler 共享。</div></div><button class="btn icon" type="button" data-close>×</button></div>
        <div class="form-grid">
          <label class="field">租户 ID<input name="tenantId" required maxlength="128" value="${escapeHtml(tenant.tenantId)}" ${existing ? 'readonly' : ''}></label>
          <label class="field">调度权重<input name="weight" type="number" required min="1" value="${Number(tenant.weight)}"></label>
          <label class="field">最大并发<input name="maxConcurrent" type="number" required min="0" value="${Number(tenant.maxConcurrent)}"></label>
          <label class="field">CPU 配额 (ms)<input name="maxCpuMillis" type="number" required min="0" value="${Number(tenant.maxCpuMillis)}"></label>
          <label class="field">内存配额 (bytes)<input name="maxMemoryBytes" type="number" required min="0" value="${Number(tenant.maxMemoryBytes)}"></label>
          <label class="field">最大积压<input name="maxBacklog" type="number" required min="0" value="${Number(tenant.maxBacklog)}"></label>
          <label class="field">每秒触发上限<input name="maxTriggerRatePerSecond" type="number" required min="0" value="${Number(tenant.maxTriggerRatePerSecond)}"></label>
          <label class="field"><span>准入状态</span><select name="enabled"><option value="true" ${tenant.enabled ? 'selected' : ''}>启用</option><option value="false" ${tenant.enabled ? '' : 'selected'}>禁用</option></select></label>
          ${existing ? '<label class="field">分析窗口<select name="window"><option value="P1D">24 小时</option><option value="P7D" selected>7 天</option><option value="P30D">30 天</option></select></label><label class="field">安全余量 (%)<input name="headroomPercent" type="number" min="5" max="100" value="20"></label>' : ''}
        </div>
        <div data-tenant-preview-result aria-live="polite"></div>
        <div class="modal-footer"><button class="btn" type="button" data-close>取消</button>${existing ? '<button class="btn primary" type="button" data-tenant-preview>预览变更</button>' : ''}<button class="btn" type="submit" ${existing ? 'disabled' : ''}>${existing ? '应用预览' : '创建租户'}</button></div>
      </form>
    </div>`;
  root.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', closeDialog));
  const form = root.querySelector('#tenant-dialog');
  form.addEventListener('submit', event => saveTenant(event, tenant.version ?? 0));
  if (existing) form.addEventListener('input', () => { form.dataset.previewBody = ''; form.querySelector('button[type="submit"]').disabled = true; });
  root.querySelector('[data-tenant-preview]')?.addEventListener('click', () => previewTenant(form, tenant.version ?? 0));
}

function tenantFormBody(form, expectedVersion) {
  const values = Object.fromEntries(new FormData(form).entries());
  return {
    tenantId: values.tenantId.trim(),
    enabled: values.enabled === 'true', weight: Number(values.weight),
    maxConcurrent: Number(values.maxConcurrent), maxCpuMillis: Number(values.maxCpuMillis),
    maxMemoryBytes: Number(values.maxMemoryBytes), maxBacklog: Number(values.maxBacklog),
    maxTriggerRatePerSecond: Number(values.maxTriggerRatePerSecond), expectedVersion: Number(expectedVersion),
    window: values.window || 'P7D', headroomPercent: Number(values.headroomPercent || 20)
  };
}

async function previewTenant(form, expectedVersion) {
  const body = tenantFormBody(form, expectedVersion);
  const tenantId = body.tenantId;
  delete body.tenantId;
  const target = form.querySelector('[data-tenant-preview-result]');
  const button = form.querySelector('[data-tenant-preview]');
  button.disabled = true;
  try {
    const preview = await api(`/api/tenants/${encodeURIComponent(tenantId)}/quota-preview`, {
      method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)
    });
    form.dataset.previewRisk = preview.overallRisk;
    form.dataset.previewBody = JSON.stringify(tenantFormBody(form, expectedVersion));
    form.querySelector('button[type="submit"]').disabled = false;
    target.innerHTML = tenantPreviewPanel(preview);
    target.querySelectorAll('[data-apply-recommendation]').forEach(apply => apply.addEventListener('click', () => {
      const input = form.querySelector(`[name="${apply.dataset.applyRecommendation}"]`);
      if (input) { input.value = apply.dataset.recommendedValue; form.dataset.previewBody = ''; form.querySelector('button[type="submit"]').disabled = true; }
    }));
  } catch (error) {
    toast(error.message);
  } finally {
    button.disabled = false;
  }
}

function tenantPreviewPanel(preview) {
  const rows = (preview.resources ?? []).map(resource => {
    const field = {concurrency: 'maxConcurrent', cpuMillis: 'maxCpuMillis', memoryBytes: 'maxMemoryBytes', backlog: 'maxBacklog', triggerRatePerSecond: 'maxTriggerRatePerSecond'}[resource.resource];
    const recommendation = resource.recommendedLimit == null ? '<span class="muted">无可靠建议</span>' :
      `${text(String(resource.recommendedLimit))} <button class="link-button" type="button" data-apply-recommendation="${field}" data-recommended-value="${resource.recommendedLimit}">采用</button>`;
    return tableRow([text(resource.resource), text(String(resource.current)), text(Number(resource.average ?? 0).toFixed(1)), text(String(resource.peak)), text(String(resource.proposedLimit)), recommendation, statusText(resource.quality, resource.quality === 'COMPLETE' ? 'success' : 'warning'), statusText(resource.risk, capacityRiskTone(resource.risk))]);
  }).join('');
  return `<section class="table-card tenant-preview" data-preview-risk="${escapeHtml(preview.overallRisk)}">
    <div class="table-toolbar"><strong>预览结果 · ${escapeHtml(preview.overallRisk)}</strong><span class="muted">覆盖率 ${Math.round(Number(preview.window?.coverageRatio ?? 0) * 100)}%</span></div>
    <div class="table-scroll"><table><thead><tr>${headers(['Resource', 'Current', 'Average', 'Peak', 'Proposed', 'Recommended', 'Quality', 'Risk'])}</tr></thead><tbody>${rows}</tbody></table></div>
  </section>`;
}

async function saveTenant(event, expectedVersion) {
  event.preventDefault();
  const form = event.currentTarget;
  const body = tenantFormBody(form, expectedVersion);
  if (form.querySelector('[data-tenant-preview]') && form.dataset.previewBody !== JSON.stringify(body)) {
    toast('配置已变化，请重新预览');
    return;
  }
  const tenantId = body.tenantId;
  delete body.tenantId; delete body.window; delete body.headroomPercent;
  if (form.dataset.previewRisk === 'CRITICAL' && !window.confirm('预览结果为 CRITICAL，确认仍要直接保存？')) return;
  const submit = form.querySelector('button[type="submit"]');
  submit.disabled = true;
  try {
    await api(`/api/tenants/${encodeURIComponent(tenantId)}`, {
      method: 'PUT', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)
    });
    closeDialog();
    viewLoadedAt.delete('tenants');
    await loadTenants();
    renderView('tenants');
    toast(`租户配额已保存：${tenantId}`);
  } catch (error) {
    toast(error.message);
  } finally {
    submit.disabled = false;
  }
}

async function loadCapacityReport() {
  state.tenantCapacityReport = await api('/api/tenant-capacity?window=P7D&limit=500');
}

async function exportCapacity(format) {
  try {
    const response = await fetch(`/api/tenant-capacity/export?window=P7D&format=${format}`);
    if (!response.ok) throw new Error(`导出失败 (${response.status})`);
    const blob = await response.blob();
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `firefly-tenant-capacity.${format}`;
    link.click();
    URL.revokeObjectURL(link.href);
  } catch (error) { toast(error.message); }
}

function calendarsPage() {
  const calendars = latestCalendars();
  return `
    <section class="calendar-intro-card">
      <div>
        <span class="calendar-eyebrow">SCHEDULING SEMANTICS</span>
        <h2>让任务跟随业务时间运行</h2>
        <p>每套日历拥有独立时区、每周工作模板和日期例外。任务绑定后，调度器会按该日历判断是否创建执行。</p>
      </div>
      <div class="calendar-legend" aria-label="日历图例">
        <span><i class="calendar-dot working"></i>工作日</span>
        <span><i class="calendar-dot holiday"></i>节假日</span>
        <span><i class="calendar-dot makeup"></i>调休工作日</span>
      </div>
    </section>
    ${calendars.length ? `
      <section class="calendar-card-grid">
        ${calendars.map(calendar => calendarSummaryCard(calendar)).join('')}
      </section>` : `
      <section class="card empty-state calendar-empty-state">
        <div class="empty-calendar-mark" aria-hidden="true"><span>${new Date().getDate()}</span></div>
        <h2>还没有业务日历</h2>
        <p class="muted">创建第一套日历，在月历上直接标记节假日和调休工作日。</p>
        <button class="btn primary" type="button" data-create-calendar>创建业务日历</button>
      </section>`}
  `;
}

function latestCalendars() {
  const byId = new Map();
  for (const calendar of state.calendars) {
    const current = byId.get(calendar.id);
    if (!current || Number(calendar.version) > Number(current.version)) byId.set(calendar.id, calendar);
  }
  return [...byId.values()].sort((left, right) => String(left.id).localeCompare(String(right.id)));
}

function calendarSummaryCard(calendar) {
  const holidays = csvValues(calendar.holidays);
  const makeupDays = csvValues(calendar.extraWorkingDays);
  const workingDays = csvValues(calendar.workingDays);
  return `
    <article class="calendar-summary-card">
      <div class="calendar-card-accent"></div>
      <div class="calendar-card-heading">
        <div><h3>${escapeHtml(calendar.id)}</h3><span class="calendar-version">v${Number(calendar.version ?? 1)}</span></div>
        <button class="icon-button" type="button" data-edit-calendar="${escapeHtml(calendar.id)}" aria-label="编辑业务日历" title="编辑业务日历">&#9998;</button>
      </div>
      <div class="calendar-zone"><span>时区</span><strong>${escapeHtml(calendar.zoneId)}</strong></div>
      <div class="calendar-counts">
        <div><strong>${workingDays.length}</strong><span>每周工作日</span></div>
        <div><strong>${holidays.length}</strong><span>节假日</span></div>
        <div><strong>${makeupDays.length}</strong><span>调休</span></div>
      </div>
      <div class="calendar-next-rule">${nextCalendarException(calendar)}</div>
      <button class="calendar-card-action" type="button" data-edit-calendar="${escapeHtml(calendar.id)}">查看并编辑日历 <span>→</span></button>
    </article>`;
}

function nextCalendarException(calendar) {
  const today = localDateString(new Date());
  const upcoming = [
    ...csvValues(calendar.holidays).map(date => ({ date, label: '节假日', tone: 'holiday' })),
    ...csvValues(calendar.extraWorkingDays).map(date => ({ date, label: '调休工作日', tone: 'makeup' }))
  ].filter(item => item.date >= today).sort((left, right) => left.date.localeCompare(right.date))[0];
  if (!upcoming) return '<span class="muted">暂无未来日期例外</span>';
  return `<span class="calendar-rule-pill ${upcoming.tone}">${upcoming.label}</span><span>${escapeHtml(upcoming.date)}</span>`;
}

function openCalendarDialog(existing = null) {
  const editing = Boolean(existing);
  const calendarState = {
    month: startOfMonth(existingCalendarFocus(existing)),
    mode: 'holiday',
    selectedDates: new Set(),
    selectionAnchor: null,
    selecting: false,
    workingDays: new Set(csvValues(existing?.workingDays || 'MONDAY,TUESDAY,WEDNESDAY,THURSDAY,FRIDAY')),
    holidays: new Set(csvValues(existing?.holidays)),
    extraWorkingDays: new Set(csvValues(existing?.extraWorkingDays))
  };
  const root = document.getElementById('modal-root');
  root.innerHTML = `
    <div class="modal-mask" role="dialog" aria-modal="true" aria-labelledby="calendar-dialog-title">
      <form id="calendar-dialog" class="modal calendar-editor-modal">
        <div class="modal-header calendar-editor-header">
          <div>
            <h2 id="calendar-dialog-title">${editing ? '编辑业务日历' : '新建业务日历'}</h2>
            <div class="modal-subtitle">规则按日期例外 → 每周模板的优先级执行</div>
          </div>
          <button class="btn icon" type="button" data-close aria-label="关闭">×</button>
        </div>
        <div class="calendar-editor-body">
          <aside class="calendar-rule-panel">
            <div class="calendar-fields">
              <label class="field">日历 ID<input name="id" value="${escapeHtml(existing?.id ?? 'cn-workday')}" required pattern="[A-Za-z0-9._-]{1,128}" ${editing ? 'readonly' : ''}></label>
              <input type="hidden" name="version" value="${editing ? Number(existing.version ?? 1) + 1 : 1}">
              <label class="field timezone-field">时区
                <span class="combobox-input">
                  <input name="zoneId" value="${escapeHtml(existing?.zoneId ?? 'Asia/Shanghai')}" list="calendar-timezone-list" required autocomplete="off">
                  <button type="button" data-calendar-timezone-load aria-label="加载时区">⌄</button>
                </span>
                <datalist id="calendar-timezone-list">
                  ${['Asia/Shanghai', 'UTC', 'America/New_York', 'Europe/London', 'Asia/Tokyo'].map(zone => `<option value="${zone}"></option>`).join('')}
                </datalist>
              </label>
            </div>

            <section class="calendar-rule-section">
              <div class="calendar-rule-title"><span class="rule-priority">2</span><div><strong>每周工作模板</strong><small>作为所有日期的默认规则</small></div></div>
              <div class="weekday-picker" role="group" aria-label="每周工作日">
                ${calendarWeekdayButtons(calendarState.workingDays)}
              </div>
            </section>

            <section class="calendar-rule-section date-exception-section">
              <div class="calendar-rule-title"><span class="rule-priority priority-one">1</span><div><strong>日期例外</strong><small>优先覆盖每周工作模板</small></div></div>
              <div class="calendar-mode-tabs" role="radiogroup" aria-label="日期标记类型">
                <button class="active holiday" type="button" data-calendar-mode="holiday"><i></i>节假日</button>
                <button class="workday" type="button" data-calendar-mode="workday"><i></i>工作日</button>
                <button type="button" data-calendar-mode="clear"><i></i>恢复默认</button>
              </div>
              <div class="calendar-range-fields">
                <label>开始日期<input type="date" data-calendar-range-start></label>
                <label>结束日期<input type="date" data-calendar-range-end></label>
              </div>
              <button class="btn calendar-apply-range" type="button" data-calendar-apply-range>应用到日期范围</button>
              <button class="btn calendar-apply-selection" type="button" data-calendar-apply-selection disabled>将类型应用到已选日期</button>
              <button class="calendar-clear-selection" type="button" data-calendar-clear-selection disabled>清空当前选择</button>
              <p class="calendar-rule-hint">点击可多选；按住 Shift 选择连续范围，拖拽也可以快速框选。</p>
            </section>

            <div class="calendar-rule-ladder" aria-label="规则优先级">
              <div><span>1</span><strong>日期例外</strong><small>节假日 / 调休</small></div>
              <i>→</i>
              <div><span>2</span><strong>每周模板</strong><small>周一至周日</small></div>
            </div>
          </aside>

          <section class="calendar-canvas-panel">
            <div class="calendar-canvas-toolbar">
              <button class="icon-button" type="button" data-calendar-month="previous" aria-label="上个月">‹</button>
              <div><strong data-calendar-month-label></strong><span data-calendar-zone-label>${escapeHtml(existing?.zoneId ?? 'Asia/Shanghai')}</span></div>
              <button class="icon-button" type="button" data-calendar-month="next" aria-label="下个月">›</button>
            </div>
            <div class="calendar-week-header">${['一','二','三','四','五','六','日'].map(day => `<span>${day}</span>`).join('')}</div>
            <div class="calendar-month-grid" data-calendar-grid></div>
            <div class="calendar-selection-summary">
              <span><i class="calendar-dot holiday"></i><strong data-calendar-holiday-count>${calendarState.holidays.size}</strong> 个节假日</span>
              <span><i class="calendar-dot makeup"></i><strong data-calendar-makeup-count>${calendarState.extraWorkingDays.size}</strong> 个工作日</span>
              <span class="calendar-selected-count">已选 <strong data-calendar-selected-count>0</strong> 天</span>
              <span class="calendar-click-tip">当前类型：<strong data-calendar-mode-label>节假日</strong></span>
            </div>
          </section>
        </div>
        <input type="hidden" name="workingDays">
        <input type="hidden" name="holidays">
        <input type="hidden" name="extraWorkingDays">
        <div class="modal-footer">
          <span class="calendar-save-note">保存后，任务可在“业务日历”字段中绑定此版本</span>
          <button class="btn" type="button" data-close>取消</button>
          <button class="btn primary" type="submit">${editing ? '保存为新版本' : '保存日历'}</button>
        </div>
      </form>
    </div>`;
  const form = root.querySelector('#calendar-dialog');
  root.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', closeDialog));
  bindCalendarEditor(form, calendarState);
  form.addEventListener('submit', event => saveCalendar(event, calendarState));
}

function calendarWeekdayButtons(selected) {
  const days = [
    ['MONDAY','一'], ['TUESDAY','二'], ['WEDNESDAY','三'], ['THURSDAY','四'],
    ['FRIDAY','五'], ['SATURDAY','六'], ['SUNDAY','日']
  ];
  return days.map(([value, label]) => `<button class="${selected.has(value) ? 'active' : ''}" type="button" data-weekday="${value}" aria-pressed="${selected.has(value)}">${label}</button>`).join('');
}

function bindCalendarEditor(form, calendarState) {
  const zone = form.elements.zoneId;
  let suppressNextClick = false;
  const syncHiddenFields = () => {
    form.elements.workingDays.value = [...calendarState.workingDays].sort().join(',');
    form.elements.holidays.value = [...calendarState.holidays].sort().join(',');
    form.elements.extraWorkingDays.value = [...calendarState.extraWorkingDays].sort().join(',');
    form.querySelector('[data-calendar-holiday-count]').textContent = calendarState.holidays.size;
    form.querySelector('[data-calendar-makeup-count]').textContent = calendarState.extraWorkingDays.size;
    form.querySelector('[data-calendar-selected-count]').textContent = calendarState.selectedDates.size;
    form.querySelector('[data-calendar-apply-selection]').disabled = calendarState.selectedDates.size === 0;
    form.querySelector('[data-calendar-clear-selection]').disabled = calendarState.selectedDates.size === 0;
  };
  const render = () => {
    renderCalendarMonth(form, calendarState);
    syncHiddenFields();
  };
  form.querySelectorAll('[data-weekday]').forEach(button => button.addEventListener('click', () => {
    if (calendarState.workingDays.has(button.dataset.weekday)) calendarState.workingDays.delete(button.dataset.weekday);
    else calendarState.workingDays.add(button.dataset.weekday);
    button.classList.toggle('active', calendarState.workingDays.has(button.dataset.weekday));
    button.setAttribute('aria-pressed', String(calendarState.workingDays.has(button.dataset.weekday)));
    render();
  }));
  form.querySelectorAll('[data-calendar-mode]').forEach(button => button.addEventListener('click', () => {
    calendarState.mode = button.dataset.calendarMode;
    form.querySelectorAll('[data-calendar-mode]').forEach(item => item.classList.toggle('active', item === button));
    form.querySelector('[data-calendar-mode-label]').textContent = { holiday: '节假日', workday: '工作日', makeup: '工作日', clear: '恢复默认' }[calendarState.mode];
  }));
  form.querySelectorAll('[data-calendar-month]').forEach(button => button.addEventListener('click', () => {
    calendarState.month = addCalendarMonths(calendarState.month, button.dataset.calendarMonth === 'next' ? 1 : -1);
    render();
  }));
  form.querySelector('[data-calendar-apply-range]').addEventListener('click', () => {
    const start = form.querySelector('[data-calendar-range-start]').value;
    const end = form.querySelector('[data-calendar-range-end]').value;
    if (!start || !end) { toast('请选择开始日期和结束日期'); return; }
    if (start > end) { toast('结束日期不能早于开始日期'); return; }
    const dates = dateRange(start, end, 732);
    if (!dates) { toast('单次日期范围不能超过 732 天'); return; }
    dates.forEach(date => applyCalendarDate(calendarState, date));
    calendarState.month = startOfMonth(dateFromLocalString(start));
    render();
  });
  form.querySelector('[data-calendar-apply-selection]').addEventListener('click', () => {
    calendarState.selectedDates.forEach(date => applyCalendarDate(calendarState, date));
    calendarState.selectedDates.clear();
    calendarState.selectionAnchor = null;
    render();
  });
  form.querySelector('[data-calendar-clear-selection]').addEventListener('click', () => {
    calendarState.selectedDates.clear();
    calendarState.selectionAnchor = null;
    render();
  });
  form.querySelector('[data-calendar-timezone-load]').addEventListener('click', () => loadCalendarTimezones(form));
  zone.addEventListener('change', () => { form.querySelector('[data-calendar-zone-label]').textContent = zone.value; });
  form.addEventListener('pointerdown', event => {
    const day = event.target.closest('[data-calendar-date]');
    if (!day) return;
    event.preventDefault();
    suppressNextClick = true;
    calendarState.selecting = true;
    const date = day.dataset.calendarDate;
    const anchor = calendarState.selectionAnchor;
    if (event.shiftKey && anchor) {
      const range = dateRangeBetween(anchor, date, 3660);
      if (!range) { toast('单次选择范围不能超过 10 年'); return; }
      range.forEach(item => calendarState.selectedDates.add(item));
    } else {
      calendarState.selectionAnchor = date;
      if (!event.ctrlKey && !event.metaKey) calendarState.selectedDates.clear();
      calendarState.selectedDates.add(date);
    }
    render();
  });
  form.addEventListener('pointerover', event => {
    if (!calendarState.selecting) return;
    const day = event.target.closest('[data-calendar-date]');
    if (!day || !calendarState.selectionAnchor) return;
    const range = dateRangeBetween(calendarState.selectionAnchor, day.dataset.calendarDate, 3660);
    if (!range) return;
    let changed = false;
    range.forEach(item => {
      if (!calendarState.selectedDates.has(item)) {
        calendarState.selectedDates.add(item);
        changed = true;
      }
    });
    // Do not replace the grid DOM when hovering an already selected cell. A
    // pointerdown/click sequence must keep its original target actionable.
    if (changed) render();
  });
  const stopSelecting = () => { calendarState.selecting = false; };
  form.addEventListener('pointerup', stopSelecting);
  form.addEventListener('pointercancel', stopSelecting);
  form.addEventListener('pointerleave', stopSelecting);
  form.addEventListener('click', event => {
    const day = event.target.closest('[data-calendar-date]');
    if (!day) return;
    if (suppressNextClick) { suppressNextClick = false; return; }
    const date = day.dataset.calendarDate;
    if (event.shiftKey && calendarState.selectionAnchor) {
      const range = dateRangeBetween(calendarState.selectionAnchor, date, 3660);
      if (range) range.forEach(item => calendarState.selectedDates.add(item));
    } else if (calendarState.selectedDates.has(date)) calendarState.selectedDates.delete(date);
    else calendarState.selectedDates.add(date);
    calendarState.selectionAnchor = date;
    render();
  });
  render();
}

function renderCalendarMonth(form, calendarState) {
  const year = calendarState.month.getUTCFullYear();
  const month = calendarState.month.getUTCMonth();
  form.querySelector('[data-calendar-month-label]').textContent = `${year} 年 ${month + 1} 月`;
  const firstWeekday = (calendarState.month.getUTCDay() + 6) % 7;
  const monthDays = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const previousDays = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const cells = [];
  for (let index = 0; index < 42; index += 1) {
    const dayOffset = index - firstWeekday + 1;
    let cellYear = year;
    let cellMonth = month;
    let day = dayOffset;
    let outside = false;
    if (dayOffset < 1) { cellMonth -= 1; day = previousDays + dayOffset; outside = true; }
    if (dayOffset > monthDays) { cellMonth += 1; day = dayOffset - monthDays; outside = true; }
    const date = new Date(Date.UTC(cellYear, cellMonth, day));
    const value = localDateString(date);
    const weekday = ['SUNDAY','MONDAY','TUESDAY','WEDNESDAY','THURSDAY','FRIDAY','SATURDAY'][date.getUTCDay()];
    const exception = calendarState.holidays.has(value) ? 'holiday' : (calendarState.extraWorkingDays.has(value) ? 'makeup' : '');
    const working = exception === 'makeup' || (!exception && calendarState.workingDays.has(weekday));
    const today = value === localDateString(new Date());
    const selected = calendarState.selectedDates.has(value);
    cells.push(`<button type="button" class="calendar-day ${outside ? 'outside' : ''} ${exception} ${working ? 'working' : 'rest'} ${today ? 'today' : ''} ${selected ? 'selected' : ''}" data-calendar-date="${value}" aria-pressed="${selected}" aria-label="${value}${exception === 'holiday' ? ' 节假日' : exception === 'makeup' ? ' 工作日' : working ? ' 工作日' : ' 休息日'}"><span>${date.getUTCDate()}</span>${exception ? `<i>${exception === 'holiday' ? '休' : '班'}</i>` : ''}${selected ? '<b>✓</b>' : ''}</button>`);
  }
  form.querySelector('[data-calendar-grid]').innerHTML = cells.join('');
}

function applyCalendarDate(calendarState, date) {
  calendarState.holidays.delete(date);
  calendarState.extraWorkingDays.delete(date);
  if (calendarState.mode === 'holiday') calendarState.holidays.add(date);
  if (calendarState.mode === 'makeup' || calendarState.mode === 'workday') calendarState.extraWorkingDays.add(date);
}

async function loadCalendarTimezones(form) {
  try {
    const data = await api('/api/schedules/timezones?query=');
    const values = normalizeList(data, 'timezones');
    const list = form.querySelector('#calendar-timezone-list');
    list.innerHTML = values.map(value => `<option value="${escapeHtml(value)}"></option>`).join('');
    form.elements.zoneId.focus();
    try { form.elements.zoneId.showPicker?.(); } catch { /* native picker may be unavailable */ }
  } catch (error) { toast(scheduleApiError(error)); }
}

async function saveCalendar(event, calendarState) {
  event.preventDefault();
  const form = event.currentTarget;
  if (!calendarState.workingDays.size) { toast('请至少选择一个每周工作日'); return; }
  const body = Object.fromEntries(new FormData(form));
  const submit = form.querySelector('button[type="submit"]');
  submit.disabled = true;
  try {
    await api('/api/calendars', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(body) });
    closeDialog();
    await refreshView(false);
    toast(`日历已保存：${body.id}（v${body.version}）`);
  } catch (error) { toast(error.message); }
  finally { submit.disabled = false; }
}

function existingCalendarFocus(calendar) {
  const date = [...csvValues(calendar?.holidays), ...csvValues(calendar?.extraWorkingDays)].sort()[0];
  return date ? dateFromLocalString(date) : new Date();
}

function csvValues(value) {
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  return String(value ?? '').split(',').map(item => item.trim()).filter(Boolean);
}

function startOfMonth(date) { return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)); }
function addCalendarMonths(date, amount) { return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + amount, 1)); }
function dateFromLocalString(value) { const [year, month, day] = value.split('-').map(Number); return new Date(Date.UTC(year, month - 1, day)); }
function localDateString(date) { return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`; }
function dateRange(start, end, limit) {
  const values = [];
  const cursor = dateFromLocalString(start);
  const last = dateFromLocalString(end);
  while (cursor <= last) {
    values.push(localDateString(cursor));
    if (values.length > limit) return null;
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return values;
}

function dateRangeBetween(start, end, limit = 3660) {
  const values = [];
  const cursor = dateFromLocalString(start);
  const last = dateFromLocalString(end);
  const direction = cursor <= last ? 1 : -1;
  while (true) {
    values.push(localDateString(cursor));
    if (values.length > limit) return null;
    if (localDateString(cursor) === localDateString(last)) return values;
    cursor.setUTCDate(cursor.getUTCDate() + direction);
  }
}

function onboardingPage() {
  const nodeRoles = state.nodes.flatMap(node => roleList(node.roles));
  const checks = [
    ['数据库与 API', state.overview?.status === 'UP', '控制台可读取调度状态，说明 API 与存储可用。', '检查服务日志和数据库连接。', 'overview'],
    ['Gateway', nodeRoles.includes('GATEWAY'), '至少一个 Gateway 节点已注册。', '检查 firefly.node.roles 和 Gateway 端口。', 'nodes'],
    ['认证', Boolean(state.session?.authenticated || state.session?.authenticationEnabled === false), '管理会话可用。', '检查登录和权限配置。', 'settings'],
    ['Integration Key', Boolean(state.integrationKey?.configured), '远程服务需要该凭据注册。', '在账号与安全中生成密钥。', 'settings'],
    ['Executor', onlineExecutorInstances().length > 0, '至少一个远程执行实例在线。', '启动业务服务并检查 Gateway 地址。', 'executors'],
    ['Handler', onlineExecutorInstances().some(instance => Array.isArray(instance.handlers)
      && instance.handlers.some(handler => String(handler).trim())), '在线执行器已报告可调用的 Handler。', '给 Spring Bean 方法添加 @FireflyJob，并检查执行器注册信息。', 'executors'],
    ['首个成功任务', state.executions.some(item => item.status === 'SUCCEEDED'), '已有一次成功执行。', '创建任务并立即触发，然后检查执行记录。', 'executions']
  ];
  const ready = checks.filter(item => item[1]).length;
  const yaml = `firefly:\n  executor:\n    name: my-service\n    instance-id: \${HOSTNAME:my-service-local}\n    gateway-addresses:\n      - localhost:9700\n    integration-key: \${FIREFLY_INTEGRATION_KEY}\n    job-registration:\n      enabled: true\n      admin-url: \${FIREFLY_ADMIN_URL:http://127.0.0.1:9710}`;
  return `<section class="journey-hero"><span class="eyebrow">接入 · 创建 · 运行</span><h2>让第一个远程任务成功执行</h2><p>环境就绪 ${ready} / ${checks.length} 项。按顺序处理未完成项，最后从执行记录确认结果。</p></section>
    <section class="readiness-list">${checks.map(([title, ok, impact, advice, view], index) => `<article class="readiness-card ${ok ? 'ready' : ''}"><span class="readiness-number">${index + 1}</span><div><h3>${title} <span>${ok ? '已就绪' : '待处理'}</span></h3><p>${impact}</p>${ok ? '' : `<small>建议：${advice}</small>`}</div><button class="btn" type="button" data-onboarding-view="${view}">查看</button></article>`).join('')}</section>
    <section class="table-card onboarding-config"><div class="table-toolbar"><strong>Spring Boot 接入配置</strong><button class="btn" type="button" data-copy-onboarding>复制配置</button></div><p class="muted">将服务名、Gateway 地址及 Admin API 地址改为实际值。密钥通过环境变量注入。</p><pre id="onboarding-yaml">${escapeHtml(yaml)}</pre><p><a href="https://github.com/fishered/Firefly/blob/master/docs/integration.md" target="_blank" rel="noopener noreferrer">查看接入文档</a></p></section>`;
}

function inboxItems() {
  const snapshot = state.inboxSnapshot ?? {};
  const items = [];
  const add = (kind, reason, impact, advice, object, view, id = '') => items.push({ kind, reason, impact, advice, object, view, id });
  (snapshot.executions ?? []).filter(item => isFailureStatus(item.status)).forEach(item => add('执行失败', `执行状态：${item.status}`, '任务未按预期完成', '查看诊断时间线，修复后重放', item.executionId, 'executions', item.executionId));
  (snapshot.instances ?? []).filter(item => item.status !== 'ONLINE').forEach(item => add('执行器离线', `实例状态：${item.status}`, '该实例无法接收新任务', '检查连接、进程和心跳', item.instanceId ?? item.executorName ?? item.name, 'executors'));
  (snapshot.deadDispatches ?? []).forEach(item => add('派发死信', item.lastError || '派发重试已耗尽', '任务尚未送达执行器', '检查 Gateway 与执行器后重新入队', item.outboxId, 'executions'));
  (snapshot.failedTriggers ?? []).forEach(item => add('事件失败', item.failureReason || '事件触发失败', '事件任务未执行', '核对事件后重放或确认', item.idempotencyKey, 'operations'));
  (snapshot.backfills ?? []).filter(item => Number(item.failed ?? 0) > 0 || item.status === 'FAILED').forEach(item => add('补数异常', `${item.failed ?? 0} 个失败触发点`, '补数范围可能不完整', '查看失败明细并决定是否继续', item.requestId, 'backfills'));
  (snapshot.tenants ?? []).filter(tenantSaturated).forEach(item => add('租户容量风险', '资源用量已接近配额', '后续任务可能被准入拒绝', '查看容量报告并预览配额调整', item.tenantId, 'tenants'));
  (snapshot.nodes ?? []).filter(item => item.status && item.status !== 'ONLINE' && item.status !== 'ACTIVE').forEach(item => add('节点异常', `节点状态：${item.status}`, '集群容量或调度可用性下降', '查看节点与集群', item.nodeId, 'nodes'));
  return items;
}

function inboxPage() {
  const items = inboxItems();
  const snapshot = state.inboxSnapshot ?? { failedSources: [], limitedSources: [] };
  const coverage = [
    snapshot.failedSources.length ? `读取失败：${snapshot.failedSources.join('、')}。这些来源的状态未知，请刷新重试。` : '',
    snapshot.limitedSources.length ? `仍有下一页：${snapshot.limitedSources.join('、')}。可继续加载以检查更早记录。` : '',
  ].filter(Boolean);
  return `<section class="journey-hero"><span class="eyebrow">运行 · 诊断 · 调整</span><h2>待处理中心</h2><p>已读取的数据中有 ${items.length} 项需要关注。每项提供原因、影响、建议和关联对象。</p></section>
    ${coverage.length ? `<section class="table-card" data-inbox-coverage role="status">${coverage.map(message => `<p>${escapeHtml(message)}</p>`).join('')}</section>` : ''}
    ${Object.entries(snapshot.pages ?? {}).map(([key, page]) => `<button class="btn" type="button" data-inbox-more="${escapeHtml(key)}" ${page.loading ? 'disabled' : ''}>加载更多${escapeHtml(page.label)}（已读取 ${snapshot[key]?.length ?? 0} 条）</button>`).join(' ')}
    <section class="readiness-list">${items.length ? items.map(item => `<article class="readiness-card incident-card"><span class="incident-mark">!</span><div><h3>${escapeHtml(item.kind)}</h3><p><b>原因</b> ${escapeHtml(item.reason)}</p><p><b>影响</b> ${escapeHtml(item.impact)}</p><p><b>建议</b> ${escapeHtml(item.advice)}</p><small>关联对象：${escapeHtml(item.object ?? '-')}</small></div><button class="btn" type="button" data-inbox-view="${escapeHtml(item.view)}" data-inbox-id="${escapeHtml(item.id)}">处理</button></article>`).join('') : `<section class="table-card empty-state">${snapshot.failedSources.length ? '已读取来源中没有待处理项；部分来源状态未知' : '已读取范围内没有待处理项'}</section>`}</section>`;
}

async function renderGlobalSearch(query) {
  document.getElementById('global-results')?.remove();
  if (!query) return;
  await Promise.allSettled([loadJobs(), loadExecutions(), loadExecutors(), loadTenants()]);
  if (document.getElementById('global-search').value.trim() !== query) return;
  const matches = [
    ...state.jobs.map(item => ({ type: '任务', id: item.id, label: item.name ?? item.id, view: 'jobs' })),
    ...state.executions.map(item => ({ type: '执行', id: item.executionId, label: item.jobId, view: 'executions' })),
    ...state.executorDefinitions.map(item => ({ type: '执行器', id: item.name, label: item.description ?? item.name, view: 'executors' })),
    ...state.tenants.map(item => ({ type: '租户', id: item.tenantId, label: item.tenantId, view: 'tenants' }))
  ].filter(item => `${item.id} ${item.label}`.toLowerCase().includes(query.toLowerCase())).slice(0, 12);
  if (query.length >= 6 && !matches.some(item => item.type === '执行' && item.id === query)) {
    try {
      const detail = await api(`/api/executions/${encodeURIComponent(query)}`);
      if (detail?.execution?.executionId || detail?.executionId) matches.unshift({ type: '执行', id: query, label: detail.execution?.jobId ?? detail.jobId ?? query, view: 'executions' });
    } catch { /* Exact execution lookup is optional when the ID is not found. */ }
  }
  const result = document.createElement('div');
  result.id = 'global-results';
  result.className = 'global-results';
  result.innerHTML = matches.length ? matches.map(item => `<button type="button" data-search-view="${item.view}" data-search-id="${escapeHtml(item.id)}"><span>${item.type}</span><strong>${escapeHtml(item.id)}</strong><small>${escapeHtml(item.label)}</small></button>`).join('') : '<p>没有匹配的对象</p>';
  document.querySelector('.topbar-actions').append(result);
  result.querySelectorAll('[data-search-view]').forEach(button => button.addEventListener('click', async () => {
    const { searchView, searchId } = button.dataset;
    document.getElementById('global-search').value = '';
    result.remove();
    if (searchView === 'executions') {
      await setView('executions');
      await openExecutionDetail(searchId);
    } else await setView(searchView);
  }));
}

function overviewPage() {
  const overview = state.overview ?? {};
  const jobsTotal = Number(overview.jobsTotal ?? state.jobs.length);
  const jobsEnabled = Number(overview.jobsEnabled ?? state.jobs.filter(job => job.enabled !== false).length);
  const jobsDisabled = Number(overview.jobsDisabled ?? Math.max(0, jobsTotal - jobsEnabled));
  const nodesOnline = Number(overview.nodesOnline ?? onlineNodes().length);
  const executorsOnline = Number(overview.executorsOnline ?? onlineExecutorInstances().length);
  const executorsTotal = state.executors.length;
  const executorsOffline = Math.max(0, executorsTotal - executorsOnline);
  const dueSoon = jobsDueWithin(60 * 1000).length;
  const recentFailures = recentFailureCount(24 * 60 * 60 * 1000);
  const executionSummary = summarizeExecutions(state.executions);
  const primaryNode = state.nodes[0] ?? {};
  const schedulerStatus = overview.status === 'UP'
    ? '<span class="success"><span class="dot"></span>运行正常</span>'
    : '-';
  return `
    <section class="card system-card">
      <h2 class="section-title">系统信息</h2>
      <div class="divider"></div>
      <div class="system-grid">
        ${metaBlock('调度模式', primaryNode.mode ? tag(primaryNode.mode) : '-')}
        ${metaBlock('当前节点角色', renderRoleTags(primaryNode.roles))}
        ${metaBlock('调度器状态', schedulerStatus)}
        ${metaBlock('系统运行时间', `<span id="server-uptime">${formatUptime(overview.startedAt)}</span>`)}
      </div>
    </section>

    <section class="stats-grid">
      ${statCard('在线执行器', executorsOnline, executorsTotal ? `/ ${executorsTotal}` : '', executorsOffline ? `${executorsOffline} 个离线记录` : '全部在线', '▤', 'primary', executorsOffline ? 'warning' : 'success')}
      ${statCard('启用任务数', jobsEnabled, `/ ${jobsTotal}`, `${jobsDisabled} 个任务已禁用`, '●', 'yellow', jobsDisabled ? 'warning' : 'success')}
      ${statCard('未来1分钟待触发', dueSoon, '个任务', dueSoon ? '等待调度' : '暂无待触发', '◔', 'gray')}
      ${statCard('最近失败数', recentFailures, '次/24h', recentFailures ? '需要关注' : '暂无失败', '▲', 'red', recentFailures ? 'danger' : 'success')}
    </section>

    <section class="grid-2">
      <article class="chart-card">
        <h2 class="chart-title">▰ 执行趋势</h2>
        <div class="divider"></div>
        <div class="line-chart">${lineChart(state.executions)}</div>
      </article>
      <article class="chart-card">
        <h2 class="chart-title">◔ 执行状态分布</h2>
        <div class="divider"></div>
        <div class="donut-wrap">${statusDonut(executionSummary.statusCounts)}</div>
      </article>
    </section>

    <section class="grid-2">
      <article class="chart-card">
        <h2 class="chart-title">◉ 核心运行指标</h2>
        <div class="divider"></div>
        <div class="metrics-list">
          ${metricRow('平均调度延迟', executionSummary.averageDispatchDelay)}
          ${metricRow('最近1小时触发任务数', String(executionsWithin(60 * 60 * 1000).length))}
          ${metricRow('最近1小时失败任务数', String(recentFailureCount(60 * 60 * 1000)))}
          ${metricRow('任务成功率', executionSummary.successRate)}
          ${metricRow('平均执行时长', executionSummary.averageDuration)}
        </div>
      </article>
      <article class="chart-card">
        <h2 class="chart-title">✣ 已加载插件</h2>
        <div class="divider"></div>
        <div class="metrics-list">
          ${state.plugins.length
            ? state.plugins.map(plugin => pluginRow(plugin.id, plugin.status === 'ACTIVE')).join('')
            : metricRow('暂无插件数据', '-')}
        </div>
      </article>
    </section>
  `;
}

function executorsPage() {
  const executors = state.executors;
  const online = executors.filter(item => item.status === 'ONLINE');
  const offline = executors.filter(item => item.status !== 'ONLINE');
  const averageHeartbeatAge = online.length
    ? Math.round(online.reduce((sum, item) => sum + Number(item.heartbeatAgeSeconds ?? 0), 0) / online.length)
    : 0;
  const definitions = state.executorDefinitions ?? [];
  const reportingResources = online.filter(item => item.resources).length;
  return `
    <section class="summary-strip">
      ${statCard('逻辑执行器', definitions.length, '个', '已注册定义', '▤', 'primary')}
      ${statCard('在线实例', online.length, '个', `${offline.length} 个离线记录`, '●', 'yellow', offline.length ? 'warning' : 'success')}
      ${statCard('平均心跳年龄', averageHeartbeatAge, 's', `离线阈值 ${state.executorHeartbeatTimeoutSeconds}s`, '◔', 'gray')}
      ${statCard('资源快照', reportingResources, '个', `${Math.max(0, online.length - reportingResources)} 个在线实例未上报`, '▦', 'red', reportingResources === online.length ? 'success' : 'warning')}
    </section>
    <section class="table-card">
      <div class="table-title">执行器定义</div>
      <div class="table-scroll">
        <table>
          <thead><tr>${headers(['执行器名称', '说明', '协议', '可用处理器', '状态', '已绑定实例', '操作'])}</tr></thead>
          <tbody>${definitions.map(definition => {
            const bound = executors.filter(item => item.executorName === definition.name);
            const onlineCount = bound.filter(item => item.status === 'ONLINE').length;
            const offlineCount = bound.length - onlineCount;
            return tableRow([
              code(definition.name),
              text(definition.description || '-'),
              text(Array.isArray(definition.protocols) ? definition.protocols.join(', ') : definition.protocols || '-'),
              text(handlerNamesForExecutor(definition.name).join(', ') || '-'),
              statusText(definition.enabled === false ? 'DISABLED' : 'ENABLED', definition.enabled === false ? 'muted' : 'success'),
              `<button class="link-button" type="button" data-executor-instances="${escapeHtml(definition.name)}">${onlineCount} 在线${offlineCount ? ` / ${offlineCount} 离线` : ''}</button>`,
              `<div class="job-actions">
                <button class="link-button" type="button" data-executor-instances="${escapeHtml(definition.name)}">查看实例</button>
                ${definition.enabled === false ? '' : `<button class="link-button danger" type="button" data-isolate-executor="${escapeHtml(definition.name)}">隔离</button>`}
                <button class="icon-button danger" type="button" title="删除执行器定义" aria-label="删除执行器定义" data-delete-executor="${escapeHtml(definition.name)}">&#10005;</button>
              </div>`
            ]);
          }).join('') || emptyRow(7, '暂无执行器定义')}</tbody>
        </table>
      </div>
    </section>
    <section class="table-card">
      <div class="table-title">执行器实例</div>
      <div class="table-scroll">
        <table>
          <thead><tr>${headers(['执行器','实例','服务','处理器','资源','Gateway','地址','心跳年龄','状态','操作'])}</tr></thead>
          <tbody>${executors.map(item => tableRow([
            text(item.executorName),
            code(item.instanceId),
            text(item.serviceName),
            text((item.handlers ?? []).join(', ') || '-'),
            text(executorResourceSummary(item.resources)),
            text(item.gatewayNodeId || '-'),
            text(`${item.host ?? '-'}:${item.port ?? '-'}`),
            text(`${Number(item.heartbeatAgeSeconds ?? 0)}s`),
            statusText(item.status ?? 'OFFLINE', item.status === 'ONLINE' ? 'success' : 'muted'),
            `<button class="link-button" type="button" data-executor-instance-detail="${escapeHtml(item.instanceId)}" data-executor-name="${escapeHtml(item.executorName)}">查看</button>`
          ])).join('') || emptyRow(10, '暂无执行器实例')}</tbody>
        </table>
      </div>
    </section>
  `;
}

function openExecutorInstancesDialog(executorName) {
  const instances = state.executors.filter(item => item.executorName === executorName);
  const rows = instances.map(item => tableRow([
    code(item.instanceId),
    text(item.serviceName),
    text(item.gatewayNodeId || '-'),
    text(`${item.host ?? '-'}:${item.port ?? '-'}`),
    text(formatDate(item.lastHeartbeatAt)),
    text(`${Number(item.heartbeatAgeSeconds ?? 0)}s`),
    statusText(item.status ?? 'OFFLINE', item.status === 'ONLINE' ? 'success' : 'muted'),
    `<button class="link-button" type="button" data-executor-instance-detail="${escapeHtml(item.instanceId)}" data-executor-name="${escapeHtml(item.executorName)}">详情</button>`
  ])).join('');
  const root = document.getElementById('modal-root');
  root.innerHTML = `
    <div class="modal-mask" role="dialog" aria-modal="true" aria-labelledby="executor-instances-title">
      <section class="modal executor-instances-modal">
        <div class="modal-header">
          <div><h2 id="executor-instances-title">已绑定实例</h2><div class="modal-subtitle code">${escapeHtml(executorName)}</div></div>
          <button class="btn icon" type="button" data-close aria-label="关闭">×</button>
        </div>
        <div class="modal-body execution-body">
          <div class="table-scroll target-table"><table>
            <thead><tr>${headers(['实例','服务','Gateway','地址','最后心跳','心跳年龄','状态','操作'])}</tr></thead>
            <tbody>${rows || emptyRow(8, '当前没有实例记录')}</tbody>
          </table></div>
        </div>
        <div class="modal-footer"><button class="btn" type="button" data-close>关闭</button></div>
      </section>
    </div>`;
  root.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', closeDialog));
  bindExecutorInstanceDetailActions(root);
}

function executorResourceSummary(resources) {
  if (!resources) return '未上报';
  const cpu = Number(resources.availableCpuMillis ?? 0);
  const memoryMb = Math.round(Number(resources.availableMemoryBytes ?? 0) / 1024 / 1024);
  const active = Number(resources.activeExecutions ?? 0);
  return `${cpu}m CPU · ${memoryMb} MiB · active=${active}`;
}

function openExecutorInstanceDetail(executorName, instanceId) {
  const instance = state.executors.find(item =>
    item.executorName === executorName && item.instanceId === instanceId
  );
  if (!instance) {
    toast('实例记录不存在或已经清理');
    return;
  }
  const metadata = Object.entries(instance.metadata ?? {})
    .map(([key, value]) => `${key}=${value}`)
    .join(', ') || '-';
  const root = document.getElementById('modal-root');
  root.innerHTML = `
    <div class="modal-mask" role="dialog" aria-modal="true" aria-labelledby="executor-instance-title">
      <section class="modal executor-instance-modal">
        <div class="modal-header">
          <div><h2 id="executor-instance-title">执行器实例详情</h2><div class="modal-subtitle code">${escapeHtml(instance.instanceId)}</div></div>
          <button class="btn icon" type="button" data-close aria-label="关闭">×</button>
        </div>
        <div class="modal-body execution-body">
          <div class="detail-grid executor-detail-grid">
            ${detailItem('执行器', instance.executorName)}
            ${detailItem('状态', statusText(instance.status ?? 'OFFLINE', instance.status === 'ONLINE' ? 'success' : 'muted'), true)}
            ${detailItem('服务', instance.serviceName)}
            ${detailItem('实例 ID', instance.instanceId)}
            ${detailItem('会话 ID', instance.sessionId)}
            ${detailItem('Gateway 节点', instance.gatewayNodeId)}
            ${detailItem('远端地址', `${instance.host ?? '-'}:${instance.port ?? '-'}`)}
            ${detailItem('协议', instance.protocol)}
            ${detailItem('注册时间', formatDate(instance.registeredAt))}
            ${detailItem('最后心跳', formatDate(instance.lastHeartbeatAt))}
            ${detailItem('心跳年龄', `${Number(instance.heartbeatAgeSeconds ?? 0)}s`)}
            ${detailItem('离线阈值', `${state.executorHeartbeatTimeoutSeconds}s`)}
            ${detailItem('可用资源', executorResourceSummary(instance.resources))}
            ${detailItem('资源标签', (instance.resources?.tags ?? []).join(', ') || '-')}
            ${detailItem('元数据', metadata)}
          </div>
        </div>
        <div class="modal-footer"><button class="btn" type="button" data-close>关闭</button></div>
      </section>
    </div>`;
  root.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', closeDialog));
}

function bindExecutorInstanceDetailActions(root = document) {
  root.querySelectorAll('[data-executor-instance-detail]').forEach(button => {
    button.addEventListener('click', () => openExecutorInstanceDetail(
      button.dataset.executorName, button.dataset.executorInstanceDetail
    ));
  });
}

function executionsPage() {
  const summary = summarizeExecutions(state.executions);
  const rows = state.executions.map(item => tableRow([
    code(item.executionId),
    code(item.jobId),
    text(formatDate(item.scheduledFireTime)),
    text(formatDate(item.dispatchTime)),
    text(formatDate(item.startTime)),
    text(formatDate(item.endTime)),
    text(item.duration ?? '-'),
    text(item.executorInstance ?? '-'),
    executionTag(item.status ?? 'SCHEDULED'),
    `<button class="link-button" type="button" data-execution-detail="${escapeHtml(item.executionId)}">查看</button>`
  ])).join('');
  const deadRows = state.deadDispatches.map(item => tableRow([
    code(item.outboxId),
    code(item.jobId),
    text(item.dispatchType),
    text(item.attempt),
    text(formatDate(item.availableAt)),
    text(item.lastError || '-'),
    `<button class="link-button danger" type="button" data-outbox-requeue="${escapeHtml(item.outboxId)}">重新入队</button>`
  ])).join('');
  return `
    <section class="toolbar">
      <label class="field">任务ID <input id="execution-filter-job" placeholder="输入任务ID" value="${escapeHtml(state.executionPage.jobId)}"></label>
      <label class="field">执行器名称 <select><option>全部执行器</option></select></label>
      <label class="field">执行状态 <select id="execution-filter-status"><option value="">全部状态</option>${['DISPATCHING','DISPATCHED','RUNNING','SUCCEEDED','FAILED','TIMEOUT','PARTIAL','CANCELLED'].map(value => `<option value="${value}" ${state.executionPage.status === value ? 'selected' : ''}>${value}</option>`).join('')}</select></label>
      <label class="field">时间范围 <span class="inline-field"><input id="execution-filter-from" type="date" value="${escapeHtml(state.executionPage.from)}"><span>~</span><input id="execution-filter-to" type="date" value="${escapeHtml(state.executionPage.to)}"></span></label>
      <button class="btn primary" type="button" data-execution-filter="apply">🔍 查询</button>
      <button class="btn" type="button" data-execution-filter="reset">◆ 重置</button>
    </section>
    <section class="stats-grid">
      ${statCard('总执行数', state.executions.length, '', '', '▤', 'primary')}
      ${statCard('成功执行', summary.statusCounts.SUCCEEDED ?? 0, '', '', '●', 'primary', 'success')}
      ${statCard('失败执行', summary.failureCount, '', '', '×', 'red', summary.failureCount ? 'danger' : 'success')}
      ${statCard('运行中', summary.runningCount, '', '', '◌', 'gray')}
    </section>
    <section class="table-card">
      <div class="table-scroll">
        <table>
          <thead><tr>${headers(['执行ID','任务ID','调度时间','分发时间','开始时间','结束时间','耗时','执行器实例','状态','操作'])}</tr></thead>
          <tbody>${rows || emptyRow(10, '暂无执行记录')}</tbody>
        </table>
      </div>
      ${cursorFooter('executionPage', state.executions.length)}
    </section>
    <section class="table-card">
      <div class="table-title">派发死信 <span class="count-badge">${state.deadDispatches.length}</span></div>
      <div class="table-scroll">
        <table class="compact-table">
          <thead><tr>${headers(['Outbox ID','任务ID','类型','尝试次数','可用时间','最后错误','操作'])}</tr></thead>
          <tbody>${deadRows || emptyRow(7, '当前没有派发死信')}</tbody>
        </table>
      </div>
      ${cursorFooter('deadOutboxPage', state.deadDispatches.length)}
    </section>
  `;
}

function backfillsPage() {
  const rows = state.backfills.map(item => {
    const expanded = Number(item.expanded ?? 0);
    const cursor = Number(item.cursor ?? 0);
    const percent = expanded ? Math.min(100, Math.round(cursor * 100 / expanded)) : 0;
    return tableRow([
      code(item.requestId),
      code(item.jobId),
      text(`${formatDate(item.fromInclusive)} ~ ${formatDate(item.toInclusive)}`),
      executionTag(item.status ?? 'PENDING'),
      text(`${cursor} / ${expanded} (${percent}%)`),
      text(item.dispatched ?? 0),
      text(item.failed ?? 0),
      text(item.canary ? `Canary ${item.canaryExecutions ?? 0}` : '-'),
      backfillActions(item)
    ]);
  }).join('');
  const running = state.backfills.filter(item => ['PENDING', 'RUNNING', 'PAUSED'].includes(item.status)).length;
  const failures = state.backfills.reduce((sum, item) => sum + Number(item.failed ?? 0), 0);
  return `
    <section class="stats-grid">
      ${statCard('补数操作', state.backfills.length, '', '', '↺', 'primary')}
      ${statCard('执行中', running, '', '', '◌', 'gray')}
      ${statCard('已派发', state.backfills.reduce((sum, item) => sum + Number(item.dispatched ?? 0), 0), '', '', '▶', 'primary')}
      ${statCard('失败数', failures, '', '', '×', 'red', failures ? 'danger' : 'success')}
    </section>
    <section class="table-card">
      <div class="table-title">可恢复补数 <span class="count-badge">${state.backfills.length}</span></div>
      <div class="table-scroll"><table>
        <thead><tr>${headers(['请求 ID','任务 ID','时间范围','状态','进度','已派发','失败数','Canary','操作'])}</tr></thead>
        <tbody>${rows || emptyRow(9, '暂无补数操作')}</tbody>
      </table></div>
      ${cursorFooter('backfillPage', state.backfills.length)}
    </section>`;
}

function operationsPage() {
  const auditRows = state.auditRecords.map(item => tableRow([
    code(item.auditId),
    text(formatDate(item.occurredAt)),
    text(item.actor || '-'),
    text(item.role || '-'),
    code(item.action),
    text(item.resourceType || '-'),
    code(item.resourceId || '-'),
    executionTag(item.outcome || 'UNKNOWN'),
    text(item.detail || '-')
  ])).join('');
  const failedRows = state.failedTriggers.map(item => tableRow([
    code(item.idempotencyKey),
    code(item.jobId),
    text(item.eventType),
    text(formatDate(item.failedAt)),
    text(item.failureReason || '-'),
    `<div class="job-actions">
      <button class="link-button" type="button" data-trigger-failure="replay" data-trigger-key="${escapeHtml(item.idempotencyKey)}">重放</button>
      <button class="link-button danger" type="button" data-trigger-failure="acknowledge" data-trigger-key="${escapeHtml(item.idempotencyKey)}">确认</button>
    </div>`
  ])).join('');
  const page = state.auditPage;
  return `
    <section class="toolbar">
      <label class="field">操作者 <input id="audit-filter-actor" value="${escapeHtml(page.actor)}" placeholder="actor"></label>
      <label class="field">动作 <input id="audit-filter-action" value="${escapeHtml(page.action)}" placeholder="action"></label>
      <label class="field">资源类型 <input id="audit-filter-resource" value="${escapeHtml(page.resourceType)}" placeholder="resourceType"></label>
      <label class="field">结果 <select id="audit-filter-outcome"><option value="">全部结果</option>${['SUCCESS','FAILURE'].map(value => `<option value="${value}" ${page.outcome === value ? 'selected' : ''}>${value}</option>`).join('')}</select></label>
      <label class="field">时间范围 <span class="inline-field"><input id="audit-filter-from" type="date" value="${escapeHtml(page.from)}"><span>~</span><input id="audit-filter-to" type="date" value="${escapeHtml(page.to)}"></span></label>
      <button class="btn primary" type="button" data-audit-filter="apply">查询</button>
      <button class="btn" type="button" data-audit-filter="reset">重置</button>
    </section>
    <section class="table-card">
      <div class="table-title">失败事件 <span class="count-badge">${state.failedTriggers.length}</span></div>
      <div class="table-scroll"><table class="compact-table">
        <thead><tr>${headers(['幂等键','任务 ID','事件类型','失败时间','失败原因','操作'])}</tr></thead>
        <tbody>${failedRows || emptyRow(6, '当前没有失败事件')}</tbody>
      </table></div>
    </section>
    <section class="table-card">
      <div class="table-title">审计日志 <span class="count-badge">${state.auditRecords.length}</span></div>
      <div class="table-scroll"><table class="compact-table">
        <thead><tr>${headers(['Audit ID','时间','操作者','角色','动作','资源类型','资源 ID','结果','详情'])}</tr></thead>
        <tbody>${auditRows || emptyRow(9, '暂无审计记录')}</tbody>
      </table></div>
      ${cursorFooter('auditPage', state.auditRecords.length)}
    </section>`;
}

function cursorFooter(key, itemCount) {
  const page = state[key];
  return `<div class="table-footer"><span>第 ${page.index + 1} 页，本页 ${itemCount} 条</span>
    <div class="pagination">
      <button class="page-btn" type="button" data-cursor-page="${key}" data-page-direction="prev" ${page.index === 0 ? 'disabled' : ''}>‹</button>
      <span class="page-btn active">${page.index + 1}</span>
      <button class="page-btn" type="button" data-cursor-page="${key}" data-page-direction="next" ${page.hasMore ? '' : 'disabled'}>›</button>
    </div></div>`;
}

async function turnCursorPage(key, direction) {
  const page = state[key];
  if (direction === 'next' && page.hasMore && page.nextCursor) {
    page.cursors = page.cursors.slice(0, page.index + 1);
    page.cursors.push(page.nextCursor);
    page.index += 1;
  } else if (direction === 'prev' && page.index > 0) {
    page.index -= 1;
  } else return;
  if (key === 'executionPage') await loadExecutions();
  if (key === 'deadOutboxPage') await loadDeadDispatches();
  if (key === 'backfillPage') await loadBackfills();
  if (key === 'auditPage') await loadAuditRecords();
  if (key === 'jobHistoryPage') {
    await loadJobHistory();
    renderJobHistoryDialog();
    return;
  }
  renderView(state.currentView);
}

function resetCursorPage(page) {
  page.cursors = [null];
  page.index = 0;
  page.nextCursor = null;
  page.hasMore = false;
}

function backfillActions(item) {
  const id = escapeHtml(item.requestId);
  const actions = [];
  actions.push(`<button class="link-button" type="button" data-backfill-detail="${id}">详情</button>`);
  if (['PENDING', 'RUNNING'].includes(item.status)) actions.push(`<button class="link-button" type="button" data-backfill-action="pause" data-backfill-id="${id}">暂停</button>`);
  if (item.status === 'PAUSED') actions.push(`<button class="link-button" type="button" data-backfill-action="resume" data-backfill-id="${id}">继续</button>`);
  if (item.canary && ['PENDING', 'RUNNING', 'PAUSED'].includes(item.status)) actions.push(`<button class="link-button" type="button" data-backfill-action="promote" data-backfill-id="${id}">全量执行</button>`);
  if (!['COMPLETED', 'CANCELLED'].includes(item.status)) actions.push(`<button class="link-button danger" type="button" data-backfill-action="cancel" data-backfill-id="${id}">取消</button>`);
  return actions.join(' ') || '-';
}

async function openBackfillDetail(requestId) {
  try {
    const detail = await api(`/api/backfills/${encodeURIComponent(requestId)}`);
    const failures = detail.failures ?? [];
    const rows = failures.map(item => tableRow([
      text(item.ordinal), text(formatDate(item.fireTime)), code(item.executionId), text(item.error || '-')
    ])).join('');
    const root = document.getElementById('modal-root');
    root.innerHTML = `
      <div class="modal-mask" role="dialog" aria-modal="true" aria-labelledby="backfill-detail-title">
        <section class="modal">
          <div class="modal-header"><div><h2 id="backfill-detail-title">补数详情</h2><div class="modal-subtitle code">${escapeHtml(detail.requestId)}</div></div><button class="btn icon" type="button" data-close>×</button></div>
          <div class="modal-body execution-body">
            <div class="detail-grid">
              ${detailItem('任务', detail.jobId)}
              ${detailItem('状态', executionTag(detail.status), true)}
              ${detailItem('进度', `${Number(detail.cursor ?? 0)} / ${Number(detail.expanded ?? 0)}`)}
              ${detailItem('失败数', String(Number(detail.failed ?? 0)))}
              ${detailItem('创建时间', formatDate(detail.createdAt))}
              ${detailItem('更新时间', formatDate(detail.updatedAt))}
            </div>
            <div class="table-scroll target-table"><table>
              <thead><tr>${headers(['序号','触发时间','Execution ID','失败原因'])}</tr></thead>
              <tbody>${rows || emptyRow(4, '当前没有失败触发点')}</tbody>
            </table></div>
          </div>
          <div class="modal-footer"><button class="btn" type="button" data-close>关闭</button></div>
        </section>
      </div>`;
    root.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', closeDialog));
  } catch (error) { toast(error.message); }
}

function openBackfillDialog() {
  const now = new Date();
  const oneHourAgo = new Date(now.getTime() - 60 * 60 * 1000);
  const requestId = `backfill-${Date.now()}`;
  const root = document.getElementById('modal-root');
  root.innerHTML = `
    <div class="modal-mask" role="dialog" aria-modal="true" aria-labelledby="backfill-dialog-title">
      <form id="backfill-dialog" class="modal">
        <div class="modal-header"><div><h2 id="backfill-dialog-title">新建补数</h2><div class="modal-subtitle">预览触发点后再提交，任务定义会在提交时固定。</div></div><button class="btn icon" type="button" data-close>×</button></div>
        <div class="modal-body">
          <input type="hidden" name="requestId" value="${requestId}">
          <label class="field">任务 ID<select name="jobId" required>${state.jobs.map(job => `<option value="${escapeHtml(job.id)}">${escapeHtml(job.name ?? job.id)} (${escapeHtml(job.id)})</option>`).join('')}</select></label>
          <div class="form-grid">
            <label class="field">开始时间<input type="datetime-local" name="fromInclusive" value="${dateTimeLocalValue(oneHourAgo)}" required></label>
            <label class="field">结束时间<input type="datetime-local" name="toInclusive" value="${dateTimeLocalValue(now)}" required></label>
            <label class="field">最大执行数<input type="number" name="maxExecutions" value="10000" min="1" required></label>
            <label class="field">批次大小<input type="number" name="batchSize" value="100" min="1" required></label>
            <label class="field">每秒限速<input type="number" name="rateLimitPerSecond" value="0" min="0" required></label>
            <label class="field">Canary 比例 (%)<input type="number" name="canaryPercent" value="100" min="1" max="100" required></label>
          </div>
          <section class="operation-warning" data-backfill-preview>请先预览本次补数。</section>
        </div>
        <div class="modal-footer"><button class="btn" type="button" data-close>取消</button><button class="btn" type="button" data-backfill-preview-button>预览</button><button class="btn primary" type="submit" disabled>开始补数</button></div>
      </form>
    </div>`;
  const form = root.querySelector('#backfill-dialog');
  root.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', closeDialog));
  form.querySelector('[data-backfill-preview-button]').addEventListener('click', () => previewBackfill(form));
  form.addEventListener('input', () => { form.querySelector('button[type="submit"]').disabled = true; });
  form.addEventListener('submit', startBackfill);
}

function backfillRequestBody(form) {
  const body = Object.fromEntries(new FormData(form).entries());
  body.fromInclusive = new Date(body.fromInclusive).toISOString();
  body.toInclusive = new Date(body.toInclusive).toISOString();
  for (const field of ['maxExecutions', 'batchSize', 'rateLimitPerSecond', 'canaryPercent']) body[field] = Number(body[field]);
  return body;
}

async function previewBackfill(form) {
  if (!form.reportValidity()) return;
  try {
    const preview = await api('/api/backfills/preview', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(backfillRequestBody(form)) });
    form.querySelector('[data-backfill-preview]').innerHTML = `<strong>${preview.expanded} 个触发点</strong><br>预计时长 ${escapeHtml(preview.estimatedDuration)} · Canary ${preview.canaryExecutions}<br><span class="muted">${preview.fireTimes.slice(0, 3).map(formatDate).join(' · ') || '无可执行触发点'}</span>`;
    form.querySelector('button[type="submit"]').disabled = preview.expanded === 0;
  } catch (error) { toast(error.message); }
}

async function startBackfill(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = form.querySelector('button[type="submit"]');
  submit.disabled = true;
  try {
    await api('/api/backfills', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(backfillRequestBody(form)) });
    closeDialog();
    await refreshView(false);
    toast('补数操作已创建');
  } catch (error) { toast(error.message); submit.disabled = false; }
}

async function operateBackfill(requestId, action) {
  try {
    await api(`/api/backfills/${encodeURIComponent(requestId)}/${action}`, { method: 'POST' });
    await refreshView(false);
    toast('补数操作已更新');
  } catch (error) { toast(error.message); }
}

function dateTimeLocalValue(date) {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

async function openExecutionDetail(executionId) {
  try {
    const encodedId = encodeURIComponent(executionId);
    const [detail, timeline] = await Promise.all([
      api(`/api/executions/${encodedId}`),
      api(`/api/executions/${encodedId}/timeline`)
    ]);
    state.deepExecutionId = executionId;
    syncViewUrl();
    const execution = detail.execution ?? detail;
    const targets = normalizeList(detail, 'targets');
    const relatedAttempts = state.executions
      .filter(item => item.rootExecutionId && item.rootExecutionId === execution.rootExecutionId)
      .sort((left, right) => Number(left.runAttempt ?? 0) - Number(right.runAttempt ?? 0));
    const targetRows = targets.map(target => tableRow([
      code(target.targetExecutionId),
      text(target.instanceId || '-'),
      text(target.gatewayNodeId || '-'),
      text(target.shardIndex ?? '-'),
      executionTag(target.status),
      text(formatDate(target.acknowledgedAt)),
      text(formatDate(target.completedAt)),
      text(target.errorMessage || '-')
    ])).join('');
    const root = document.getElementById('modal-root');
    root.innerHTML = `
      <div class="modal-mask" role="dialog" aria-modal="true" aria-labelledby="execution-dialog-title">
        <section class="modal execution-modal">
          <div class="modal-header">
            <div><h2 id="execution-dialog-title">执行详情</h2><div class="modal-subtitle code">${escapeHtml(execution.executionId)}</div></div>
            <button class="btn icon" type="button" data-close>×</button>
          </div>
          <div class="modal-body execution-body">
            <div class="detail-grid">
              ${detailItem('任务', execution.jobId)}
              ${detailItem('状态', executionTag(execution.status), true)}
              ${detailItem('分发模式', execution.dispatchMode)}
              ${detailItem('完成策略', execution.completionPolicy)}
              ${detailItem('计划时间', formatDate(execution.scheduledFireTime))}
              ${detailItem('超时截止', formatDate(execution.timeoutAt))}
            </div>
            ${executionTimeline(execution, targets, normalizeList(timeline, 'events'))}
            <div class="attempt-track">
              ${(relatedAttempts.length ? relatedAttempts : [execution]).map(item => `
                <div class="attempt-node ${item.executionId === execution.executionId ? 'active' : ''}">
                  <span>Attempt ${Number(item.runAttempt ?? 0) + 1}</span>${executionTag(item.status)}
                </div>`).join('')}
            </div>
            <div class="detail-section-title">目标执行</div>
            <div class="table-scroll target-table"><table>
              <thead><tr>${headers(['目标ID','实例','Gateway','分片','状态','ACK','完成','错误'])}</tr></thead>
              <tbody>${targetRows || emptyRow(8, '尚未生成目标')}</tbody>
            </table></div>
          </div>
          <div class="modal-footer">
            <button class="btn" type="button" data-close>关闭</button>
            <button class="btn" type="button" data-diagnostic-export>下载脱敏诊断包</button>
            ${isReplayableExecution(execution.status) ? `<button class="btn primary" type="button" data-replay-execution="${escapeHtml(execution.executionId)}">重放执行</button>` : ''}
            ${isActiveExecution(execution.status) ? `<button class="btn danger-button" type="button" data-cancel-execution="${escapeHtml(execution.executionId)}">终止执行</button>` : ''}
          </div>
        </section>
      </div>`;
    root.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', closeDialog));
    root.querySelector('[data-cancel-execution]')?.addEventListener('click', () => openCancelDialog(execution.executionId));
    root.querySelector('[data-replay-execution]')?.addEventListener('click', () => openReplayDialog(execution.executionId));
    root.querySelector('[data-diagnostic-export]')?.addEventListener('click', () => exportExecutionDiagnostics(execution.executionId));
  } catch (error) {
    toast(error.message);
  }
}

async function exportExecutionDiagnostics(executionId) {
  try {
    const bundle = await api(`/api/executions/${encodeURIComponent(executionId)}/diagnostics`);
    const url = URL.createObjectURL(new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `firefly-diagnostics-${bundle.executionRef}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) { toast(error.message); }
}

function executionTimeline(execution, targets, events) {
  const observed = type => events.find(event => event.type === type);
  const admissions = events.filter(event => event.type === 'QUOTA_ADMISSION');
  const outboxEvents = events.filter(event => event.type === 'OUTBOX');
  const dispatched = observed('DISPATCHED');
  const acknowledged = observed('ACKNOWLEDGED');
  const completed = observed('TARGET_COMPLETED');
  const status = observed('EXECUTION_STATUS');
  const source = event => event?.source === 'PERSISTED_EVENT' ? '持久化事件' : event?.source === 'TARGET_SNAPSHOT' ? '目标快照' : '执行快照';
  const eventStages = (label, values, missing) => values.length
    ? values.map(event => [label, event.occurredAt, `${event.outcome || '-'} · ${event.message || '-'} · ${source(event)}${event.relatedId ? ` · ${event.relatedId}` : ''}`])
    : [[label, null, missing]];
  const stages = [
    ['触发', observed('SCHEDULED')?.occurredAt, '调度触发点 · 执行快照'],
    ...eventStages('配额准入', admissions, '未观测到配额准入事件；请结合租户治理检查限额'),
    ...eventStages('Outbox', outboxEvents, '未观测到 Outbox 事件；请查看派发死信'),
    ['Gateway', dispatched?.occurredAt, dispatched ? `派发已接受 · ${source(dispatched)}` : '尚无派发记录'],
    ['ACK', acknowledged?.occurredAt, acknowledged ? `执行器已确认 · ${source(acknowledged)}` : '未收到执行器确认'],
    ['执行', completed?.occurredAt ?? status?.occurredAt, completed ? `目标已完成 · ${source(completed)}` : status ? `当前状态 ${status.status ?? '-'} · ${source(status)}` : '等待执行结果'],
    ['重试/重放', Number(execution.runAttempt ?? 0) > 0 ? execution.createdAt : null, Number(execution.runAttempt ?? 0) > 0 ? `第 ${Number(execution.runAttempt) + 1} 次尝试` : '尚未重试']
  ];
  const latestOutbox = outboxEvents.at(-1);
  const latestAdmission = admissions.at(-1);
  const failedEvent = latestOutbox?.outcome === 'DEAD' ? latestOutbox
    : latestAdmission && !['ADMITTED', 'IDEMPOTENT_REPLAY'].includes(latestAdmission.outcome) ? latestAdmission : null;
  const failed = isFailureStatus(execution.status) || targets.some(target => isFailureStatus(target.status)) || Boolean(failedEvent);
  const error = targets.find(target => target.errorMessage)?.errorMessage ?? failedEvent?.message ?? (completed?.message || execution.errorMessage || execution.lastError);
  const reason = failed ? (error || `执行状态为 ${execution.status}，目标未全部成功`) : '当前未发现失败';
  const advice = failed ? (failedEvent?.type === 'QUOTA_ADMISSION' ? '检查租户配额与积压量后重试' : acknowledged ? '检查目标错误，修复后预览并重放' : '检查 Gateway、执行器在线状态和派发死信') : '继续观察执行结果';
  const impact = failedEvent?.type === 'QUOTA_ADMISSION' ? '本次执行未通过配额准入'
    : failedEvent?.type === 'OUTBOX' ? '任务尚未可靠送达执行器'
    : failed ? '本次执行未成功完成' : '暂无失败影响';
  return `<section class="diagnosis-panel"><h3>执行诊断时间线</h3><ol class="execution-timeline">${stages.map(([label, at, note]) => `<li class="${at ? 'observed' : 'unobserved'}"><strong>${label}</strong><time>${at ? escapeHtml(formatDate(at)) : '暂无观测数据'}</time><small>${escapeHtml(note)}</small></li>`).join('')}</ol>
    <div class="diagnosis-summary"><p><b>原因</b> ${escapeHtml(reason)}</p><p><b>影响</b> ${impact}</p><p><b>建议操作</b> ${advice}</p><p><b>关联对象</b> ${escapeHtml(execution.jobId)} · ${escapeHtml(execution.executionId)}${failedEvent?.relatedId ? ` · ${escapeHtml(failedEvent.relatedId)}` : ''}</p></div></section>`;
}

function isReplayableExecution(status) {
  return ['FAILED', 'TIMEOUT', 'MISFIRED', 'CANCELLED'].includes(status);
}

async function openReplayDialog(executionId) {
  const root = document.getElementById('modal-root');
  try {
    const plan = await replayPreview(executionId, true);
    root.innerHTML = `
      <div class="modal-mask" role="dialog" aria-modal="true" aria-labelledby="replay-dialog-title">
        <form id="replay-dialog" class="modal compact-modal">
          <div class="modal-header"><div><h2 id="replay-dialog-title">重放执行</h2><div class="modal-subtitle code">${escapeHtml(executionId)}</div></div><button class="btn icon" type="button" data-close>×</button></div>
          <div class="modal-body">
            <label class="checkbox-field"><input type="checkbox" name="failedTargetsOnly" checked> 仅重放失败目标</label>
            <section class="operation-warning" data-replay-plan>${replayPlanMarkup(plan)}</section>
          </div>
          <div class="modal-footer"><button class="btn" type="button" data-close>取消</button><button class="btn primary" type="submit">${plan.requiresConfirmation ? '确认变更并重放' : '开始重放'}</button></div>
        </form>
      </div>`;
    const form = root.querySelector('#replay-dialog');
    root.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', closeDialog));
    form.elements.failedTargetsOnly.addEventListener('change', async () => {
      try {
        const next = await replayPreview(executionId, form.elements.failedTargetsOnly.checked);
        form.querySelector('[data-replay-plan]').innerHTML = replayPlanMarkup(next);
        form.querySelector('button[type="submit"]').textContent = next.requiresConfirmation ? '确认变更并重放' : '开始重放';
      } catch (error) { toast(error.message); }
    });
    form.addEventListener('submit', event => submitReplay(event, executionId));
  } catch (error) { toast(error.message); }
}

async function replayPreview(executionId, failedTargetsOnly) {
  return api(`/api/executions/${encodeURIComponent(executionId)}/replay/preview`, {
    method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ failedTargetsOnly })
  });
}

function replayPlanMarkup(plan) {
  const differences = normalizeList(plan, 'differences');
  return `<strong>${plan.failedTargetsOnly ? '只重放失败目标' : '重放所有目标'}</strong><br>
    ${plan.requiresConfirmation ? '任务定义已变更，提交前必须确认。' : '任务定义未变更。'}
    ${differences.length ? `<ul>${differences.map(value => `<li>${escapeHtml(value)}</li>`).join('')}</ul>` : ''}`;
}

async function submitReplay(event, executionId) {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = form.querySelector('button[type="submit"]');
  submit.disabled = true;
  try {
    const plan = await api(`/api/executions/${encodeURIComponent(executionId)}/replay`, {
      method: 'POST', headers: {'Content-Type':'application/json'},
      body: JSON.stringify({ failedTargetsOnly: form.elements.failedTargetsOnly.checked, confirmed: true })
    });
    closeDialog();
    viewLoadedAt.delete('executions');
    await loadExecutions();
    renderView('executions');
    toast(`重放已提交：${plan.replayExecutionId}`);
  } catch (error) { toast(error.message); submit.disabled = false; }
}

function openCancelDialog(executionId) {
  const root = document.getElementById('modal-root');
  root.innerHTML = `
    <div class="modal-mask" role="dialog" aria-modal="true" aria-labelledby="cancel-dialog-title">
      <form id="cancel-dialog" class="modal compact-modal">
        <div class="modal-header"><h2 id="cancel-dialog-title">终止执行</h2><button class="btn icon" type="button" data-close>×</button></div>
        <div class="modal-body">
          <div class="operation-warning">终止会停止后续重投，并向仍在线的 Executor 发送协作式取消请求。</div>
          ${dialogField('原因', 'reason', 'operator requested cancellation', true)}
        </div>
        <div class="modal-footer"><button class="btn" type="button" data-close>返回</button><button class="btn danger-button" type="submit">确认终止</button></div>
      </form>
    </div>`;
  root.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', closeDialog));
  root.querySelector('form').addEventListener('submit', event => cancelExecution(event, executionId));
}

async function cancelExecution(event, executionId) {
  event.preventDefault();
  const reason = new FormData(event.currentTarget).get('reason');
  try {
    await api(`/api/executions/${encodeURIComponent(executionId)}/cancel`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reason })
    });
    closeDialog();
    await refreshView(false);
    toast(`执行已终止：${executionId}`);
  } catch (error) { toast(error.message); }
}

async function requeueOutbox(outboxId) {
  const record = state.deadDispatches.find(item => item.outboxId === outboxId);
  if (!record) { toast('死信记录已变化，请刷新后重试'); return; }
  const preview = `重新入队预览\n\n任务：${record.jobId || '-'}\n执行：${record.executionId || '-'}\n当前状态：${record.status || 'DEAD'}\n已尝试：${record.attempt ?? '-'} 次\n影响：将再次尝试派发此执行。`;
  if (!window.confirm(preview)) return;
  try {
    await api(`/api/outbox/${encodeURIComponent(outboxId)}/requeue`, { method: 'POST' });
    await refreshView(false);
    toast(`死信已重新入队：${outboxId}`);
  } catch (error) { toast(error.message); }
}

async function isolateExecutor(executorName) {
  const definition = state.executorDefinitions.find(item => item.name === executorName);
  if (!definition) { toast('执行器定义已变化，请刷新后重试'); return; }
  if (!window.confirm(`隔离预览\n\n执行器：${executorName}\n影响：禁用定义并断开当前在线实例，新任务将无法派发。`)) return;
  try {
    await api(`/api/executor-definitions/${encodeURIComponent(executorName)}/isolate`, { method: 'POST' });
    await refreshView(false);
    toast(`执行器已隔离：${executorName}`);
  } catch (error) { toast(error.message); }
}

async function deleteExecutor(executorName) {
  const warning = `确认删除执行器定义“${executorName}”？\n\n仍有任务、任务组或在线实例时会拒绝删除。若服务端允许自动创建，业务服务重新注册后可能再次创建同名定义。`;
  if (!window.confirm(warning)) return;
  try {
    await api(`/api/executor-definitions/${encodeURIComponent(executorName)}`, { method: 'DELETE' });
    await refreshView(false);
    toast(`执行器已删除：${executorName}`);
  } catch (error) {
    toast(error.message);
  }
}

async function operateFailedTrigger(idempotencyKey, action) {
  const label = action === 'replay' ? '重放' : '确认';
  if (!window.confirm(`确认${label}失败事件“${idempotencyKey}”？`)) return;
  try {
    await api(`/api/triggers/failed/${encodeURIComponent(idempotencyKey)}/${action}`, { method: 'POST' });
    toast(`失败事件已${label}：${idempotencyKey}`);
    await Promise.all([loadFailedTriggers(), loadAuditRecords()]);
    renderView('operations');
  } catch (error) {
    toast(error.message);
  }
}

async function updateNode(nodeId, operation) {
  const node = state.nodes.find(item => item.nodeId === nodeId);
  if (!node) { toast('节点状态已变化，请刷新后重试'); return; }
  if (!window.confirm(`节点操作预览\n\n节点：${nodeId}\n当前状态：${node.status || '-'}\n操作：${operation === 'drain' ? '排空' : '下线'}\n影响：停止领取新工作，并等待或移交当前工作。`)) return;
  try {
    await api(`/api/nodes/${encodeURIComponent(nodeId)}/${operation}`, { method: 'POST' });
    await refreshView(false);
    toast(`节点操作已提交：${nodeId}`);
    if (operation === 'drain') void pollNodeDrain(nodeId);
  } catch (error) { toast(error.message); }
}

async function pollNodeDrain(nodeId) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 2000));
    try {
      const status = await api(`/api/nodes/${encodeURIComponent(nodeId)}/drain-status`);
      await loadNodes();
      if (state.currentView === 'nodes') renderView('nodes');
      if (status.status === 'OFFLINE') {
        toast(`节点排空完成：${nodeId}`);
        return;
      }
    } catch (error) {
      return;
    }
  }
}

function isActiveExecution(status) {
  return ['DISPATCHING', 'DISPATCHED', 'RUNNING'].includes(status);
}

function detailItem(label, value, html = false) {
  return `<div class="detail-item"><span>${escapeHtml(label)}</span><strong>${html ? value : escapeHtml(value ?? '-')}</strong></div>`;
}

function emptyRow(columns, label) {
  return `<tr><td class="empty-cell" colspan="${columns}">${escapeHtml(label)}</td></tr>`;
}

function nodesPage() {
  const nodeTotal = state.nodes.length;
  const onlineCount = onlineNodes().length;
  const shardTotal = totalNodeShards();
  const health = nodeTotal ? `${Math.round((onlineCount / nodeTotal) * 100)}%` : '-';
  return `
    <section class="summary-strip">
      ${statCard('集群模式', nodeTotal ? 'Cluster' : '-', '', '', '▤', 'primary')}
      ${statCard('在线节点', `${onlineCount} / ${nodeTotal}`, '', '', '●', 'primary', onlineCount === nodeTotal ? 'success' : 'warning')}
      ${statCard('总分片数', shardTotal, '', '', '▦', 'gray')}
      ${statCard('调度健康度', health, '', '', '❤', 'primary', onlineCount === nodeTotal ? 'success' : 'warning')}
    </section>
    <section class="table-card">
      <div class="table-title">节点列表</div>
      <div class="table-scroll">
        <table>
          <thead><tr>${headers(['节点ID','角色','模式','最后心跳','所属分片','租约到期','隔离令牌','状态','操作'])}</tr></thead>
          <tbody>${state.nodes.map(node => tableRow([
            text(node.nodeId),
            renderRoleTags(node.roles),
            text(node.mode ?? '-'),
            text(formatDate(node.lastHeartbeatAt)),
            (node.shards ?? []).map(shard => `<span class="shard-tag">${escapeHtml(shard)}</span>`).join(' ') || '-',
            text(node.leaseUntil ? formatDate(node.leaseUntil) : '-'),
            text(node.fencingToken ?? '-'),
            statusText(node.status ?? '-', node.status === 'DRAINING' ? 'warning' : 'success'),
            `<button class="link-button" type="button" data-node-operation="drain" data-node-id="${escapeHtml(node.nodeId)}">排空</button> <button class="link-button danger" type="button" data-node-operation="offline" data-node-id="${escapeHtml(node.nodeId)}">下线</button>`
          ])).join('')}</tbody>
        </table>
      </div>
    </section>
    <section class="chart-card">
      <h2 class="chart-title">分片分布</h2>
      <div class="node-donut-wrap">${nodeDonut()}</div>
    </section>
  `;
}

function placeholderPage(text) {
  return `<section class="table-card placeholder">${escapeHtml(text)}</section>`;
}

function metaBlock(label, value) {
  return `<div><div class="meta-label">${escapeHtml(label)}</div><div>${value}</div></div>`;
}

function statCard(label, value, suffix, note, icon, iconTone = 'primary', noteTone = 'success') {
  return `
    <article class="card">
      <div class="card-label">${escapeHtml(label)}</div>
      <div class="card-value">${escapeHtml(value)}${suffix ? `<small>${escapeHtml(suffix)}</small>` : ''}</div>
      ${note ? `<div class="card-note ${noteTone}"><span class="dot"></span>${escapeHtml(note)}</div>` : ''}
      <div class="card-icon ${iconTone}">${escapeHtml(icon)}</div>
    </article>
  `;
}

function metricRow(label, value) {
  return `<div class="metric-row"><span>${escapeHtml(label)}</span><strong>${value}</strong></div>`;
}

function pluginRow(name, enabled) {
  return `<div class="plugin-row"><span class="plugin-name"><span class="muted">♜</span>${escapeHtml(name)}</span><span class="${enabled ? 'success' : 'muted'}"><span class="dot"></span>${enabled ? 'enabled' : 'disabled'}</span></div>`;
}

function pluginsPage() {
  const active = state.plugins.filter(plugin => plugin.status === 'ACTIVE').length;
  const external = state.plugins.filter(plugin => plugin.source === 'EXTERNAL').length;
  const rows = state.plugins.map(plugin => tableRow([
    `<div class="plugin-identity"><span class="plugin-glyph">✣</span><div><strong>${escapeHtml(plugin.displayName || plugin.id)}</strong><small>${escapeHtml(plugin.description || plugin.id)}</small></div></div>`,
    code(plugin.id),
    code(plugin.version || 'development'),
    statusText(plugin.source || 'CLASSPATH', plugin.source === 'EXTERNAL' ? 'warning' : 'muted'),
    `<span class="implementation-name" title="${escapeHtml(plugin.implementationClass || '')}">${escapeHtml(plugin.implementationClass || '-')}</span>`,
    statusText(plugin.status || 'LOADED', plugin.status === 'ACTIVE' ? 'success' : 'muted')
  ])).join('');
  return `
    <section class="summary-strip plugin-summary">
      ${statCard('已加载插件', state.plugins.length, '个', '当前节点运行时', '✣', 'primary')}
      ${statCard('运行中', active, '个', '生命周期已启动', '●', 'yellow', active === state.plugins.length ? 'success' : 'warning')}
      ${statCard('外部插件', external, '个', '从插件目录发现', '↗', 'gray', 'muted')}
    </section>
    <section class="table-card plugin-registry">
      <div class="table-toolbar"><div><strong>插件注册表</strong><span class="table-count">共 ${state.plugins.length} 条</span></div><span class="muted">插件随节点启动和停止</span></div>
      <div class="table-scroll"><table>
        <thead><tr>${headers(['插件', '插件 ID', '版本', '来源', '实现类', '状态'])}</tr></thead>
        <tbody>${rows || emptyRow(6, '当前节点没有加载插件')}</tbody>
      </table></div>
    </section>`;
}

function headers(items) {
  return items.map(item => `<th>${escapeHtml(item)}</th>`).join('');
}

function tableRow(values) {
  return `<tr>${values.map(value => `<td>${value}</td>`).join('')}</tr>`;
}

function tableFooter(label, last) {
  const lastPage = Math.max(1, Number(last) || 1);
  const pages = Array.from({ length: Math.min(3, lastPage) }, (_, index) => index + 1)
    .map(page => `<span class="page-btn ${page === 1 ? 'active' : ''}">${page}</span>`)
    .join('');
  return `
    <div class="table-footer">
      <span>${escapeHtml(label)}</span>
      <div class="pagination">
        <span class="page-btn">‹</span>${pages}${lastPage > 3 ? `<span>...</span><span class="page-btn">${escapeHtml(lastPage)}</span>` : ''}<span class="page-btn">›</span>
      </div>
    </div>
  `;
}

function tag(label, tone = '') {
  return `<span class="tag ${tone}">${escapeHtml(label)}</span>`;
}

function code(value) {
  return `<span class="code">${escapeHtml(value)}</span>`;
}

function text(value) {
  return escapeHtml(value ?? '');
}

function statusText(label, tone) {
  return `<span class="${tone}"><span class="dot"></span>${escapeHtml(statusLabel(label))}</span>`;
}

function executionTag(status) {
  const tone = { SUCCEEDED: 'ok', SCHEDULED: 'run', DISPATCHING: 'run', DISPATCHED: 'run', DISABLED: 'mis', FAILED: 'bad', RUNNING: 'run', MISFIRED: 'mis', TIMEOUT: 'timeout', CANCELLED: 'cancelled' }[status] ?? 'ok';
  return `<span class="status-tag ${tone}">${escapeHtml(statusLabel(status))}</span>`;
}

function statusLabel(value) {
  const labels = { SUCCEEDED: '成功', SCHEDULED: '已计划', DISPATCHING: '派发中', DISPATCHED: '已派发', RUNNING: '运行中', FAILED: '失败', TIMEOUT: '超时', PARTIAL: '部分成功', CANCELLED: '已取消', MISFIRED: '错过触发', ENABLED: '启用', DISABLED: '禁用', PENDING: '待处理', PAUSED: '已暂停', COMPLETED: '已完成', ONLINE: '在线', OFFLINE: '离线' };
  return window.FireflyI18n.locale() === 'zh-CN' && labels[value] ? `${labels[value]} (${value})` : value;
}

function openJobDialog() {
  const executorName = defaultExecutorName();
  const handlers = handlerNamesForExecutor(executorName);
  const root = document.getElementById('modal-root');
  root.innerHTML = `
    <div class="modal-mask" role="dialog" aria-modal="true" aria-labelledby="job-dialog-title">
      <form id="job-dialog" class="modal">
        <div class="modal-header">
          <h2 id="job-dialog-title">新建任务</h2>
          <button class="btn icon" type="button" data-close>×</button>
        </div>
        <div class="modal-body">
          <div class="wizard-progress" aria-label="任务创建步骤">1 执行目标 <span>→</span> 2 调度规则 <span>→</span> 3 资源策略 <span>→</span> 4 预览确认</div>
          <section class="wizard-step" data-wizard-step="0">
          ${dialogField('任务 ID', 'id', 'remote-example-job', true)}
          ${dialogField('任务名称', 'name', 'remote-example-job', false)}
          ${executorSelect(executorName)}
          ${handlerSelect(executorName, handlers.length === 1 ? handlers[0] : '')}
          </section>
          <section class="wizard-step" data-wizard-step="1" hidden>
          ${calendarSelect('')}
          ${scheduleEditorFields('*/5 * * * * *', 'Asia/Shanghai')}
          </section>
          <section class="wizard-step" data-wizard-step="2" hidden>
          ${tenantSelect('default')}
          <details class="wizard-advanced"><summary>高级分发与资源策略</summary>
          ${dialogSelect('分发模式', 'dispatchMode', ['UNICAST', 'BROADCAST', 'SHARDING'], jobFieldHelp.dispatchMode)}
          ${dialogSelect('路由策略', 'routingStrategy', ['ROUND_ROBIN', 'RANDOM', 'CONSISTENT_HASH'], jobFieldHelp.routingStrategy)}
          ${dialogSelect('完成策略', 'completionPolicy', ['ALL_SUCCESS', 'ANY_SUCCESS', 'QUORUM'], jobFieldHelp.completionPolicy)}
          ${dialogSelect('重试范围', 'retryScope', ['FAILED_TARGETS_ONLY', 'ALL_TARGETS'], jobFieldHelp.retryScope)}
          ${dialogField('分片数', 'shardCount', '1', true, 'number', jobFieldHelp.shardCount, 'min="1" max="4096"')}
          ${dialogField('路由键', 'routingKey', '', false, 'text', jobFieldHelp.routingKey)}
          ${dialogField('排队优先级 (0-9)', 'param.firefly.resource.priority', '0', true, 'number', null, 'min="0" max="9"')}
          ${dialogField('CPU 需求 (ms)', 'param.firefly.resource.cpuMillis', '0', true, 'number', null, 'min="0"')}
          ${dialogField('内存需求 (bytes)', 'param.firefly.resource.memoryBytes', '0', true, 'number', null, 'min="0"')}
          </details></section>
          <section class="wizard-step" data-wizard-step="3" hidden><div data-job-review class="job-review"></div></section>
        </div>
        <div class="modal-footer">
          <button class="btn" type="button" data-close>取消</button>
          <button class="btn" type="button" data-wizard-prev hidden>上一步</button>
          <button class="btn primary" type="button" data-wizard-next>下一步</button>
          <button class="btn primary" type="submit" hidden>创建任务</button>
        </div>
      </form>
    </div>
  `;
  root.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', closeDialog));
  const form = root.querySelector('#job-dialog');
  bindJobDestinationFields(form);
  bindJobPolicyFields(form);
  bindCalendarBinding(form);
  bindScheduleEditor(form);
  bindJobWizard(form);
  form.addEventListener('submit', createJob);
}

function bindJobWizard(form) {
  let step = 0;
  const panels = [...form.querySelectorAll('[data-wizard-step]')];
  panels.forEach(panel => panel.querySelectorAll('[required]').forEach(field => { field.dataset.wizardRequired = 'true'; }));
  const prev = form.querySelector('[data-wizard-prev]');
  const next = form.querySelector('[data-wizard-next]');
  const submit = form.querySelector('button[type="submit"]');
  const show = () => {
    panels.forEach((panel, index) => {
      panel.hidden = index !== step;
      panel.querySelectorAll('[data-wizard-required]').forEach(field => { field.required = index === step; });
    });
    prev.hidden = step === 0;
    next.hidden = step === panels.length - 1;
    submit.hidden = step !== panels.length - 1;
    form.querySelector('.wizard-progress').dataset.step = String(step + 1);
    if (step === 3) {
      const body = jobFormBody(form);
      form.querySelector('[data-job-review]').innerHTML = `<h3>确认任务配置</h3><dl>
        <dt>执行目标</dt><dd>${escapeHtml(body.executorName ?? '-')} · ${escapeHtml(body.businessHandlerName ?? body.handlerName ?? '-')}</dd>
        <dt>任务</dt><dd>${escapeHtml(body.id)} · ${escapeHtml(body.name || body.id)}</dd>
        <dt>调度</dt><dd>${escapeHtml(body.cron ?? '-')} · ${escapeHtml(body.zoneId ?? '-')}</dd>
        <dt>租户</dt><dd>${escapeHtml(body['param.firefly.resource.tenantId'] ?? 'default')}</dd>
      </dl><p>确认后将创建任务。网络失败时表单会保留。</p>`;
    }
  };
  next.addEventListener('click', () => {
    const fields = [...panels[step].querySelectorAll('input, select')].filter(field => !field.disabled && !field.checkValidity());
    if (fields.length) { fields[0].reportValidity(); return; }
    step = Math.min(3, step + 1); show();
  });
  prev.addEventListener('click', () => { step = Math.max(0, step - 1); show(); });
  show();
}

function openExecutorDialog() {
  const root = document.getElementById('modal-root');
  root.innerHTML = `
    <div class="modal-mask" role="dialog" aria-modal="true" aria-labelledby="executor-dialog-title">
      <form id="executor-dialog" class="modal">
        <div class="modal-header"><h2 id="executor-dialog-title">新建执行器</h2><button class="btn icon" type="button" data-close>×</button></div>
        <div class="modal-body">
          ${dialogField('执行器名称', 'name', 'order-executor', true)}
          ${dialogField('说明', 'description', '订单服务执行器', false)}
          ${executorProtocolSelect()}
        </div>
        <div class="modal-footer"><button class="btn" type="button" data-close>取消</button><button class="btn primary" type="submit">创建执行器</button></div>
      </form>
    </div>
  `;
  root.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', closeDialog));
  root.querySelector('#executor-dialog').addEventListener('submit', createExecutor);
}

function dialogField(label, name, value, required, type = 'text', help = null, attributes = '') {
  return `<label class="field" data-field="${escapeHtml(name)}">${fieldLabel(label, help)}<input type="${escapeHtml(type)}" name="${escapeHtml(name)}" value="${escapeHtml(value)}" ${required ? 'required' : ''} ${attributes}></label>`;
}

function dialogSelect(label, name, options, help = null) {
  return `<label class="field" data-field="${escapeHtml(name)}">${fieldLabel(label, help)}<select name="${escapeHtml(name)}">${options.map(option => `<option value="${escapeHtml(option)}">${escapeHtml(option)}</option>`).join('')}</select></label>`;
}

function calendarSelect(value = '') {
  const options = [`<option value="">不使用业务日历</option>`, ...latestCalendars().map(c => `<option value="${escapeHtml(c.id)}" ${c.id === value ? 'selected' : ''}>${escapeHtml(c.id)}（v${c.version}）</option>`)].join('');
  const selected = latestCalendars().find(calendar => calendar.id === value);
  return `<label class="field calendar-binding-field" data-field="calendarId">${fieldLabel('业务日历', ['任务会按绑定日历的时区和日期例外判断是否触发。'])}<select name="calendarId">${options}</select><span class="calendar-binding-preview" data-calendar-binding-preview>${calendarBindingSummary(selected)}</span></label>`;
}

function tenantSelect(value = 'default') {
  const ids = [...new Set(['default', ...state.tenants.map(tenant => tenant.tenantId)])].sort();
  return `<label class="field" data-field="tenantId">租户<select name="param.firefly.resource.tenantId">${ids.map(id => `<option value="${escapeHtml(id)}" ${id === value ? 'selected' : ''}>${escapeHtml(id)}</option>`).join('')}</select></label>`;
}

function calendarBindingSummary(calendar) {
  if (!calendar) return '不绑定日历：按 Cron 原计划执行';
  return `${calendar.zoneId} · ${csvValues(calendar.holidays).length} 个节假日 · ${csvValues(calendar.extraWorkingDays).length} 个调休`;
}

function bindCalendarBinding(form) {
  const select = form.elements.calendarId;
  const preview = form.querySelector('[data-calendar-binding-preview]');
  if (!select || !preview) return;
  const update = () => preview.textContent = calendarBindingSummary(latestCalendars().find(calendar => calendar.id === select.value));
  select.addEventListener('change', update);
  update();
}

function executorProtocolSelect() {
  const options = [
    { value: 'TCP', label: 'TCP（Netty，当前支持）', disabled: false },
    { value: 'HTTP', label: 'HTTP（尚未实现）', disabled: true },
    { value: 'EMBEDDED', label: 'EMBEDDED（由进程内注册）', disabled: true }
  ];
  return `<label class="field" data-field="protocols">${fieldLabel('协议', executorFieldHelp.protocols)}<select name="protocols" required>${options.map(option => `<option value="${escapeHtml(option.value)}" ${option.disabled ? 'disabled' : ''}>${escapeHtml(option.label)}</option>`).join('')}</select></label>`;
}

function fieldLabel(label, help) {
  const tooltip = help?.length
    ? `<span class="help-tooltip" tabindex="0" aria-label="${escapeHtml(label)}说明">?<span class="help-tooltip-content" role="tooltip">${help.map(line => `<span>${escapeHtml(line)}</span>`).join('')}</span></span>`
    : '';
  return `<span class="field-label">${escapeHtml(label)}${tooltip}</span>`;
}

function defaultExecutorName() {
  return state.executorDefinitions.find(definition => definition.enabled !== false)?.name ?? '';
}

function handlerNamesForExecutor(executorName) {
  if (!executorName) return [];
  const instances = state.executors.filter(instance => instance.executorName === executorName);
  const online = instances.filter(instance => instance.status === 'ONLINE');
  const candidates = online.length ? online : instances;
  if (!candidates.length) return [];
  const sets = candidates.map(instance => new Set(instance.handlers ?? []));
  return [...sets[0]].filter(handler => sets.every(set => set.has(handler))).sort();
}

function executorSelect(value = '') {
  const definitions = state.executorDefinitions.filter(definition => definition.enabled !== false);
  const options = definitions.map(definition =>
    `<option value="${escapeHtml(definition.name)}" ${definition.name === value ? 'selected' : ''}>${escapeHtml(definition.name)}</option>`
  ).join('');
  return `<label class="field" data-field="executorName">${fieldLabel('执行器', jobFieldHelp.executorName)}<select name="executorName" required>${options || '<option value="">暂无可用执行器</option>'}</select></label>`;
}

function handlerSelect(executorName, value = '') {
  const handlers = handlerNamesForExecutor(executorName);
  const selected = value || handlers[0] || '';
  const display = selected || '执行器尚未上报可用入口';
  return `<label class="field" data-field="handlerName">${fieldLabel('执行入口', jobFieldHelp.handlerName)}<span class="readonly-field" data-handler-display>${escapeHtml(display)}</span><input type="hidden" name="handlerName" value="${escapeHtml(selected)}"></label>`;
}

function bindJobDestinationFields(form) {
  const executor = form.elements.executorName;
  const handler = form.elements.handlerName;
  const display = form.querySelector('[data-handler-display]');
  executor?.addEventListener('change', () => {
    const handlers = handlerNamesForExecutor(executor.value);
    handler.value = handlers[0] || '';
    display.textContent = handler.value || '执行器尚未上报可用入口';
  });
}

function bindJobPolicyFields(form) {
  const dispatch = form.elements.dispatchMode;
  const routing = form.elements.routingStrategy;
  const completion = form.elements.completionPolicy;
  const shardCount = form.elements.shardCount;
  const routingKey = form.elements.routingKey;
  const sync = () => {
    const sharding = dispatch.value === 'SHARDING';
    const targeted = dispatch.value !== 'BROADCAST';
    const keyed = sharding || routing.value === 'CONSISTENT_HASH';
    shardCount.disabled = !sharding;
    if (!sharding) shardCount.value = '1';
    routing.disabled = !targeted;
    completion.disabled = dispatch.value === 'UNICAST';
    if (completion.disabled) completion.value = 'ALL_SUCCESS';
    routingKey.disabled = !keyed;
    form.querySelector('[data-field="shardCount"]')?.classList.toggle('context-muted', !sharding);
    form.querySelector('[data-field="routingStrategy"]')?.classList.toggle('context-muted', !targeted);
    form.querySelector('[data-field="completionPolicy"]')?.classList.toggle('context-muted', dispatch.value === 'UNICAST');
    form.querySelector('[data-field="routingKey"]')?.classList.toggle('context-muted', !keyed);
  };
  dispatch.addEventListener('change', sync);
  routing.addEventListener('change', sync);
  sync();
}

function scheduleEditorFields(cron, zoneId) {
  return `
    <label class="field schedule-cron-field">Cron 表达式
      <span class="field-input-action">
        <input name="cron" value="${escapeHtml(cron)}" required autocomplete="off">
        <button class="btn field-action" type="button" data-cron-builder-toggle aria-expanded="false">选择</button>
      </span>
    </label>
    <label class="field timezone-field">时区
      <span class="combobox-input">
        <input name="zoneId" value="${escapeHtml(zoneId)}" required autocomplete="off" role="combobox" aria-autocomplete="list" aria-expanded="false">
        <button type="button" data-timezone-toggle title="展开时区" aria-label="展开时区" tabindex="-1">⌄</button>
      </span>
      <div class="timezone-options" role="listbox"></div>
    </label>
    <div class="cron-builder" hidden>
      <div class="cron-builder-header"><strong>调度规则</strong><button type="button" class="icon-button" data-cron-builder-close title="收起" aria-label="收起">×</button></div>
      <div class="cron-mode-tabs" role="tablist" aria-label="Cron 调度方式">
        ${[
          ['seconds', '每 N 秒'], ['minutes', '每 N 分钟'], ['hourly', '每小时'],
          ['daily', '每天'], ['weekly', '每周'], ['monthly', '每月'], ['custom', '自定义']
        ].map(([mode, label]) => `<button type="button" role="tab" data-cron-mode="${mode}">${label}</button>`).join('')}
      </div>
      <div class="cron-builder-controls"></div>
      <div class="cron-generated"><span>生成结果</span><code data-cron-generated></code></div>
    </div>
    <div class="schedule-preview" aria-live="polite"><span class="muted">正在解析计划...</span></div>`;
}

function bindScheduleEditor(form) {
  const cron = form.querySelector('[name="cron"]');
  const zone = form.querySelector('[name="zoneId"]');
  const options = form.querySelector('.timezone-options');
  const timezoneToggle = form.querySelector('[data-timezone-toggle]');
  const cronBuilder = form.querySelector('.cron-builder');
  const cronBuilderToggle = form.querySelector('[data-cron-builder-toggle]');
  let previewTimer;
  let zoneTimer;
  let zoneRequest = 0;
  let zoneValues = [];
  let activeZoneIndex = -1;

  const preview = () => {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(() => refreshSchedulePreview(form), 220);
  };
  const closeTimezoneOptions = () => {
    options.classList.remove('open');
    zone.setAttribute('aria-expanded', 'false');
    activeZoneIndex = -1;
  };
  const selectZone = value => {
    zone.value = value;
    zone.setCustomValidity('');
    delete form.dataset.timezoneValidated;
    closeTimezoneOptions();
    preview();
  };
  const renderZones = () => {
    options.innerHTML = zoneValues.map((value, index) => `<button type="button" role="option" aria-selected="${index === activeZoneIndex}" class="${index === activeZoneIndex ? 'active' : ''}" data-timezone-value="${escapeHtml(value)}">${escapeHtml(value)}</button>`).join('');
    options.classList.toggle('open', zoneValues.length > 0);
    zone.setAttribute('aria-expanded', options.classList.contains('open') ? 'true' : 'false');
    options.querySelectorAll('[data-timezone-value]').forEach(button => button.addEventListener('mousedown', event => {
      event.preventDefault();
      selectZone(button.dataset.timezoneValue);
    }));
    options.querySelector('.active')?.scrollIntoView({ block: 'nearest' });
  };
  const searchZones = (query = zone.value.trim()) => {
    clearTimeout(zoneTimer);
    zone.setCustomValidity('');
    const requestId = ++zoneRequest;
    zoneValues = [];
    activeZoneIndex = -1;
    options.innerHTML = '<div class="combobox-loading">正在匹配时区...</div>';
    options.classList.add('open');
    zone.setAttribute('aria-expanded', 'true');
    zoneTimer = setTimeout(async () => {
      try {
        const data = await api(`/api/schedules/timezones?query=${encodeURIComponent(query)}`);
        if (requestId !== zoneRequest) return;
        zoneValues = normalizeList(data, 'timezones').slice(0, 12);
        activeZoneIndex = -1;
        renderZones();
      } catch (error) {
        if (requestId !== zoneRequest) return;
        zoneValues = [];
        options.innerHTML = `<div class="combobox-error">${escapeHtml(scheduleApiError(error))}</div>`;
        options.classList.add('open');
        zone.setAttribute('aria-expanded', 'true');
      }
    }, 160);
  };

  cron.addEventListener('input', preview);
  cronBuilderToggle.addEventListener('click', () => {
    const opening = cronBuilder.hidden;
    cronBuilder.hidden = !opening;
    cronBuilderToggle.setAttribute('aria-expanded', String(opening));
    if (opening) renderCronBuilder(form, inferCronMode(cron.value), preview);
  });
  form.querySelector('[data-cron-builder-close]').addEventListener('click', () => {
    cronBuilder.hidden = true;
    cronBuilderToggle.setAttribute('aria-expanded', 'false');
  });
  form.querySelectorAll('[data-cron-mode]').forEach(button => button.addEventListener('click', () => {
    renderCronBuilder(form, button.dataset.cronMode, preview);
  }));
  zone.addEventListener('input', () => {
    delete form.dataset.timezoneValidated;
    searchZones(zone.value.trim());
    preview();
  });
  zone.addEventListener('focus', () => searchZones(zone.value.trim()));
  timezoneToggle.addEventListener('click', () => {
    if (options.classList.contains('open')) closeTimezoneOptions();
    else { zone.focus(); searchZones(''); }
  });
  zone.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      closeTimezoneOptions();
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key)) return;
    if (!options.classList.contains('open')) {
      if (event.key !== 'Enter') searchZones(zone.value.trim());
      return;
    }
    event.preventDefault();
    if (event.key === 'ArrowDown') activeZoneIndex = Math.min(zoneValues.length - 1, activeZoneIndex + 1);
    if (event.key === 'ArrowUp') activeZoneIndex = Math.max(0, activeZoneIndex < 0 ? 0 : activeZoneIndex - 1);
    if (event.key === 'Enter' && activeZoneIndex >= 0) {
      selectZone(zoneValues[activeZoneIndex]);
      return;
    }
    renderZones();
  });
  zone.addEventListener('blur', () => setTimeout(closeTimezoneOptions, 120));
  form.addEventListener('submit', async event => {
    if (form.dataset.timezoneValidated === zone.value) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    try {
      const data = await api(`/api/schedules/timezones?query=${encodeURIComponent(zone.value.trim())}`);
      if (!normalizeList(data, 'timezones').includes(zone.value.trim())) {
        zone.setCustomValidity('请选择有效时区');
        zone.reportValidity();
        return;
      }
      zone.setCustomValidity('');
      form.dataset.timezoneValidated = zone.value;
      form.requestSubmit();
    } catch (error) {
      toast(scheduleApiError(error));
    }
  }, true);
  refreshSchedulePreview(form);
}

function inferCronMode(expression) {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 6) return 'custom';
  if (/^\*\/\d+$/.test(fields[0]) && fields.slice(1).every(field => field === '*')) return 'seconds';
  if (fields[0] === '0' && /^\*\/\d+$/.test(fields[1]) && fields.slice(2).every(field => field === '*')) return 'minutes';
  if (/^\d+$/.test(fields[0]) && /^\d+$/.test(fields[1]) && fields.slice(2).every(field => field === '*')) return 'hourly';
  if (fields.slice(0, 3).every(field => /^\d+$/.test(field)) && fields[3] === '*' && fields[4] === '*') {
    return fields[5] === '*' ? 'daily' : 'weekly';
  }
  if (fields.slice(0, 4).every(field => /^\d+$/.test(field)) && fields[4] === '*' && fields[5] === '*') return 'monthly';
  return 'custom';
}

function renderCronBuilder(form, mode, preview) {
  const cron = form.querySelector('[name="cron"]');
  const controls = form.querySelector('.cron-builder-controls');
  form.querySelectorAll('[data-cron-mode]').forEach(button => {
    const active = button.dataset.cronMode === mode;
    button.classList.toggle('active', active);
    button.setAttribute('aria-selected', String(active));
  });
  controls.innerHTML = cronBuilderControls(mode, cron.value);
  const apply = () => {
    cron.value = cronExpressionFromBuilder(mode, controls, cron.value);
    form.querySelector('[data-cron-generated]').textContent = cron.value;
    preview();
  };
  controls.querySelectorAll('input, select').forEach(control => control.addEventListener('input', apply));
  apply();
}

function cronBuilderControls(mode, expression) {
  const fields = expression.trim().split(/\s+/);
  const secondsStep = fields[0]?.match(/^\*\/(\d+)$/)?.[1] ?? '5';
  const minutesStep = fields[1]?.match(/^\*\/(\d+)$/)?.[1] ?? '5';
  const second = /^\d+$/.test(fields[0] ?? '') ? fields[0] : '0';
  const minute = /^\d+$/.test(fields[1] ?? '') ? fields[1] : '0';
  const hour = /^\d+$/.test(fields[2] ?? '') ? fields[2] : '0';
  const time = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}`;
  if (mode === 'seconds') return cronNumberControl('间隔秒数', 'step', secondsStep, 1, 59);
  if (mode === 'minutes') return cronNumberControl('间隔分钟', 'step', minutesStep, 1, 59);
  if (mode === 'hourly') return `${cronNumberControl('第几分钟', 'minute', minute, 0, 59)}${cronNumberControl('秒', 'second', second, 0, 59)}`;
  if (mode === 'daily') return cronTimeControl(time);
  if (mode === 'weekly') return `${cronSelectControl('星期', 'weekday', ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'], fields[5] === '*' ? 'MON' : fields[5])}${cronTimeControl(time)}`;
  if (mode === 'monthly') return `${cronNumberControl('日期', 'day', /^\d+$/.test(fields[3] ?? '') ? fields[3] : '1', 1, 31)}${cronTimeControl(time)}`;
  const values = fields.length === 6 ? fields : ['0', '*', '*', '*', '*', '*'];
  return ['秒', '分', '时', '日', '月', '星期'].map((label, index) => `<label>${label}<input name="field${index}" value="${escapeHtml(values[index])}" required></label>`).join('');
}

function cronNumberControl(label, name, value, min, max) {
  return `<label>${label}<input type="number" name="${name}" value="${escapeHtml(value)}" min="${min}" max="${max}" required></label>`;
}

function cronTimeControl(value) {
  return `<label>执行时间<input type="time" name="time" value="${escapeHtml(value)}" step="1" required></label>`;
}

function cronSelectControl(label, name, values, selected) {
  return `<label>${label}<select name="${name}">${values.map(value => `<option value="${value}" ${value === selected ? 'selected' : ''}>${value}</option>`).join('')}</select></label>`;
}

function cronExpressionFromBuilder(mode, controls, fallback) {
  const value = name => controls.querySelector(`[name="${name}"]`)?.value ?? '';
  const time = () => {
    const [hour = '0', minute = '0', second = '0'] = value('time').split(':');
    return { hour: Number(hour), minute: Number(minute), second: Number(second) };
  };
  if (mode === 'seconds') return `*/${value('step') || 1} * * * * *`;
  if (mode === 'minutes') return `0 */${value('step') || 1} * * * *`;
  if (mode === 'hourly') return `${value('second') || 0} ${value('minute') || 0} * * * *`;
  if (mode === 'daily') { const at = time(); return `${at.second} ${at.minute} ${at.hour} * * *`; }
  if (mode === 'weekly') { const at = time(); return `${at.second} ${at.minute} ${at.hour} * * ${value('weekday')}`; }
  if (mode === 'monthly') { const at = time(); return `${at.second} ${at.minute} ${at.hour} ${value('day') || 1} * *`; }
  const fields = Array.from({ length: 6 }, (_, index) => value(`field${index}`));
  return fields.every(Boolean) ? fields.join(' ') : fallback;
}

async function refreshSchedulePreview(form) {
  const preview = form.querySelector('.schedule-preview');
  const cron = form.querySelector('[name="cron"]');
  const zone = form.querySelector('[name="zoneId"]');
  if (!cron.value.trim() || !zone.value.trim()) return;
  const requestId = Number(form.dataset.schedulePreviewRequest ?? 0) + 1;
  form.dataset.schedulePreviewRequest = String(requestId);
  try {
    const data = await api('/api/schedules/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cron: cron.value.trim(), zoneId: zone.value.trim(), count: 5 })
    });
    if (form.dataset.schedulePreviewRequest !== String(requestId)) return;
    cron.setCustomValidity('');
    preview.classList.remove('invalid');
    preview.dataset.cron = data.cron;
    preview.innerHTML = `<strong>未来 5 次触发</strong><ol>${normalizeList(data, 'nextFireTimes').map(item => `<li><time datetime="${escapeHtml(item.instant)}">${escapeHtml(item.local)}</time></li>`).join('')}</ol>`;
  } catch (error) {
    if (form.dataset.schedulePreviewRequest !== String(requestId)) return;
    const message = scheduleApiError(error);
    cron.setCustomValidity(message);
    preview.classList.add('invalid');
    delete preview.dataset.cron;
    preview.innerHTML = `<strong>${error.message === 'admin_ui_is_external' ? '服务版本不匹配' : 'Cron 无效'}</strong><span>${escapeHtml(message)}</span>`;
  }
}

function scheduleApiError(error) {
  return error.message === 'admin_ui_is_external'
    ? '当前 Admin API 仍是旧版本，请重启 Firefly 主服务后再试。'
    : error.message;
}

function closeDialog() {
  document.getElementById('modal-root').innerHTML = '';
  if (state.deepExecutionId) { state.deepExecutionId = ''; syncViewUrl(); }
}

async function createJob(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = form.querySelector('button[type="submit"]');
  const body = jobFormBody(form);
  body.name = body.name || body.id;
  submit.disabled = true;
  try {
    await api('/api/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    closeDialog();
    await refreshView(false);
    toast(`任务已创建：${body.id}`);
  } catch (error) {
    toast(error.message);
  } finally {
    submit.disabled = false;
  }
}

function jobFormBody(form) {
  const body = Object.fromEntries(new FormData(form).entries());
  ['routingStrategy', 'completionPolicy', 'shardCount', 'routingKey'].forEach(name => {
    const field = form.elements[name];
    if (field) body[name] = field.value;
  });
  return body;
}

async function createExecutor(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = form.querySelector('button[type="submit"]');
  submit.disabled = true;
  try {
    const body = Object.fromEntries(new FormData(form).entries());
    await api('/api/executor-definitions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    closeDialog();
    await refreshView(false);
    toast(`执行器已创建：${body.name}`);
  } catch (error) {
    toast(error.message);
  } finally {
    submit.disabled = false;
  }
}

function onlineExecutorInstances() {
  return state.executors.filter(instance => String(instance.status ?? '').toUpperCase() === 'ONLINE');
}

function onlineNodes() {
  return state.nodes.filter(node => ['ONLINE', '在线'].includes(String(node.status ?? '').toUpperCase())
    || String(node.status ?? '') === '在线');
}

function totalNodeShards() {
  return new Set(state.nodes.flatMap(node => node.shards ?? [])).size;
}

function jobsDueWithin(milliseconds) {
  const now = Date.now();
  const limit = now + milliseconds;
  return state.jobs.filter(job => {
    const next = timestamp(job.nextFireTime);
    return job.enabled !== false && next !== null && next >= now && next <= limit;
  });
}

function executionsWithin(milliseconds) {
  const since = Date.now() - milliseconds;
  return state.executions.filter(item => {
    const occurredAt = executionTimestamp(item);
    return occurredAt !== null && occurredAt >= since;
  });
}

function recentFailureCount(milliseconds) {
  return executionsWithin(milliseconds).filter(item => isFailureStatus(item.status)).length;
}

function summarizeExecutions(executions) {
  const statusCounts = executions.reduce((counts, item) => {
    const status = String(item.status ?? 'UNKNOWN').toUpperCase();
    counts[status] = (counts[status] ?? 0) + 1;
    return counts;
  }, {});
  const terminal = executions.filter(item => ['SUCCEEDED', 'FAILED', 'TIMEOUT', 'CANCELLED'].includes(String(item.status ?? '').toUpperCase()));
  const succeeded = statusCounts.SUCCEEDED ?? 0;
  const successRate = terminal.length
    ? `<span class="${succeeded === terminal.length ? 'success' : ''}">${Math.round((succeeded / terminal.length) * 1000) / 10}%</span>`
    : '-';
  return {
    statusCounts,
    failureCount: executions.filter(item => isFailureStatus(item.status)).length,
    runningCount: executions.filter(item => isActiveExecution(String(item.status ?? '').toUpperCase())).length,
    successRate,
    averageDispatchDelay: averageDuration(executions, item => {
      const scheduled = timestamp(item.scheduledFireTime);
      const dispatched = timestamp(item.dispatchTime);
      return scheduled !== null && dispatched !== null ? Math.max(0, dispatched - scheduled) : null;
    }),
    averageDuration: averageDuration(executions, item => {
      const start = timestamp(item.startTime ?? item.dispatchTime);
      const end = timestamp(item.endTime ?? item.completedAt);
      return start !== null && end !== null ? Math.max(0, end - start) : null;
    })
  };
}

function isFailureStatus(status) {
  return ['FAILED', 'TIMEOUT'].includes(String(status ?? '').toUpperCase());
}

function averageDuration(items, value) {
  const durations = items.map(value).filter(duration => Number.isFinite(duration));
  if (!durations.length) return '-';
  return formatDurationMs(Math.round(durations.reduce((sum, duration) => sum + duration, 0) / durations.length));
}

function formatDurationMs(milliseconds) {
  if (milliseconds < 1000) return `${milliseconds}ms`;
  const seconds = milliseconds / 1000;
  if (seconds < 60) return `${Math.round(seconds * 10) / 10}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${Math.round(seconds % 60)}s`;
}

function formatUptime(startedAt) {
  const started = timestamp(startedAt);
  if (started === null) return '-';
  const totalMinutes = Math.max(0, Math.floor((Date.now() - started) / 60000));
  if (totalMinutes < 1) return '<1分钟';
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  const parts = [];
  if (days) parts.push(`${days}天`);
  if (hours) parts.push(`${hours}小时`);
  if (minutes) parts.push(`${minutes}分钟`);
  return parts.join(' ');
}

function updateServerUptime() {
  const element = document.getElementById('server-uptime');
  if (element) element.textContent = formatUptime(state.overview?.startedAt);
}

function executionTimestamp(item) {
  return timestamp(item.endTime) ?? timestamp(item.completedAt) ?? timestamp(item.dispatchTime)
    ?? timestamp(item.scheduledFireTime) ?? timestamp(item.createdAt);
}

function timestamp(value) {
  if (!value || value === '-') return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function lineChart(executions) {
  const now = Date.now();
  const buckets = Array.from({ length: 7 }, (_, index) => {
    const start = now - (6 - index) * 60 * 60 * 1000;
    return {
      label: new Date(start).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      count: 0
    };
  });
  for (const execution of executions) {
    const occurredAt = executionTimestamp(execution);
    if (occurredAt === null || occurredAt < now - 6 * 60 * 60 * 1000 || occurredAt > now) continue;
    const index = Math.min(6, Math.max(0, Math.floor((occurredAt - (now - 6 * 60 * 60 * 1000)) / (60 * 60 * 1000))));
    buckets[index].count += 1;
  }
  const max = Math.max(1, ...buckets.map(bucket => bucket.count));
  const points = buckets.map((bucket, index) => {
    const x = 90 + index * 97;
    const y = 155 - (bucket.count / max) * 115;
    return `${x},${y}`;
  }).join(' ');
  return `
    <svg viewBox="0 0 720 190" role="img" aria-label="执行趋势">
      ${[35,65,95,125,155].map(y => `<line x1="42" y1="${y}" x2="690" y2="${y}" stroke="#e2e8f0"/>`).join('')}
      <polyline points="${points}" fill="none" stroke="#0f766e" stroke-width="2"/>
      <line x1="42" y1="155" x2="690" y2="155" stroke="#cbd5e1"/>
      ${buckets.map((bucket, index) => `<text x="${90 + index * 97}" y="176" fill="#cbd5e1" font-size="13" text-anchor="middle">${bucket.label}</text>`).join('')}
      ${[0, .25, .5, .75, 1].map((ratio, index) => `<text x="34" y="${158 - index * 30}" fill="#64748b" font-size="12" text-anchor="end">${Math.round(max * ratio)}</text>`).join('')}
    </svg>
  `;
}

function statusDonut(statusCounts) {
  const statuses = [
    ['SUCCEEDED', '#16a34a'],
    ['RUNNING', '#2563eb'],
    ['FAILED', '#dc2626'],
    ['TIMEOUT', '#d97706'],
    ['MISFIRED', '#475569']
  ];
  const total = statuses.reduce((sum, [status]) => sum + Number(statusCounts[status] ?? 0), 0);
  const circumference = 326.7;
  let offset = 0;
  const segments = total ? statuses.map(([status, color]) => {
    const length = (Number(statusCounts[status] ?? 0) / total) * circumference;
    const segment = `<circle cx="190" cy="96" r="52" fill="none" stroke="${color}" stroke-width="24" stroke-dasharray="${length} ${circumference - length}" stroke-dashoffset="${-offset}" transform="rotate(-90 190 96)"/>`;
    offset += length;
    return segment;
  }).join('') : '<circle cx="190" cy="96" r="52" fill="none" stroke="#e2e8f0" stroke-width="24"/>';
  return `
    <svg viewBox="0 0 560 190" role="img" aria-label="执行状态分布">
      ${segments}
      ${statuses.map(([status, color], index) => legend(330, 52 + index * 26, color, `${status} ${Number(statusCounts[status] ?? 0)}`)).join('')}
    </svg>
  `;
}

function nodeDonut() {
  const colors = ['#0f766e', '#3b82f6', '#f59e0b', '#dc2626', '#7c3aed', '#0891b2'];
  const nodes = state.nodes
    .map(node => ({
      nodeId: node.nodeId ?? '-',
      shardCount: (node.shards ?? []).length
    }))
    .filter(node => node.shardCount > 0);
  const visibleNodes = nodes.slice(0, 5);
  const otherShardCount = nodes.slice(5).reduce((sum, node) => sum + node.shardCount, 0);
  const chartNodes = otherShardCount
    ? [...visibleNodes, { nodeId: '其他节点', shardCount: otherShardCount }]
    : visibleNodes;
  const total = chartNodes.reduce((sum, node) => sum + node.shardCount, 0);
  if (!total) {
    return `
      <svg viewBox="0 0 700 250" role="img" aria-label="分片分布">
        <circle cx="350" cy="118" r="72" fill="none" stroke="#e2e8f0" stroke-width="34"/>
        <text x="350" y="112" fill="#334155" font-size="18" text-anchor="middle">暂无分片数据</text>
        <text x="350" y="138" fill="#64748b" font-size="13" text-anchor="middle">等待节点上报</text>
      </svg>
    `;
  }
  const circumference = 452.39;
  let offset = 0;
  const segments = chartNodes.map((node, index) => {
    const length = (node.shardCount / total) * circumference;
    const segment = `<circle cx="350" cy="118" r="72" fill="none" stroke="${colors[index % colors.length]}" stroke-width="34" stroke-dasharray="${length} ${circumference - length}" stroke-dashoffset="${-offset}" transform="rotate(-90 350 118)"/>`;
    offset += length;
    return segment;
  }).join('');
  return `
    <svg viewBox="0 0 700 250" role="img" aria-label="分片分布">
      ${segments}
      <text x="350" y="112" fill="#334155" font-size="20" font-weight="700" text-anchor="middle">${total}</text>
      <text x="350" y="138" fill="#64748b" font-size="13" text-anchor="middle">总分片</text>
      ${chartNodes.map((node, index) => legend(
        470,
        62 + index * 28,
        colors[index % colors.length],
        `${node.nodeId} ${node.shardCount} 个分片`
      )).join('')}
    </svg>
  `;
}

function legend(x, y, color, label) {
  return `<rect x="${x}" y="${y - 10}" width="22" height="12" rx="3" fill="${color}"/><text x="${x + 30}" y="${y}" fill="#334155" font-size="13">${escapeHtml(label)}</text>`;
}

async function api(path, options) {
  return request(path, options);
}

async function request(path, options) {
  const requestOptions = { ...(options ?? {}) };
  const method = (requestOptions.method ?? 'GET').toUpperCase();
  const headers = new Headers(requestOptions.headers ?? {});
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && state.session?.csrfToken) {
    headers.set('X-Firefly-CSRF', state.session.csrfToken);
  }
  requestOptions.headers = headers;
  const requestKey = method === 'GET' ? `${method}:${path}` : '';
  if (requestKey && pendingRequests.has(requestKey)) return pendingRequests.get(requestKey);
  const operation = performRequest(path, requestOptions, method);
  if (requestKey) pendingRequests.set(requestKey, operation);
  try {
    return await operation;
  } finally {
    if (requestKey) pendingRequests.delete(requestKey);
  }
}

async function performRequest(path, requestOptions, method) {
  const response = await fetch(path, requestOptions);
  updateSessionFromResponse(response);
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { error: 'invalid_json', message: text };
  }
  if (!response.ok) {
    if (response.status === 401 && path.startsWith('/api/')) {
      showLogin('会话已过期，请重新登录');
    }
    if (response.status === 403 && data?.error === 'password_change_required') {
      state.session = { ...state.session, passwordChangeRequired: true };
      showPasswordChange('请先修改初始密码');
    }
    const errorMessages = {
      job_version_conflict: '任务已在预览后发生变化；当前输入已保留，请重新打开任务核对最新配置',
      executor_not_found: '执行器定义不存在或已被删除',
      executor_has_jobs: `该执行器仍被 ${Number(data?.jobCount ?? 0)} 个任务引用，请先迁移或删除任务`,
      executor_has_job_groups: `该执行器仍被 ${Number(data?.jobGroupCount ?? 0)} 个任务组引用，请先调整任务组`,
      executor_has_online_instances: `该执行器仍有 ${Number(data?.onlineInstances ?? 0)} 个在线实例，请先隔离或停止实例`
    };
    const message = errorMessages[data?.error] ?? data?.message ?? data?.error ?? `HTTP ${response.status}`;
    const error = new Error(message);
    error.code = data?.error;
    throw error;
  }
  return data;
}

function updateSessionFromResponse(response) {
  if (!state.session) return;
  const expiresAt = response.headers.get('X-Firefly-Session-Expires-At');
  const idleExpiresAt = response.headers.get('X-Firefly-Session-Idle-Expires-At');
  if (expiresAt) state.session.expiresAt = expiresAt;
  if (idleExpiresAt) state.session.idleExpiresAt = idleExpiresAt;
  updateSessionSummary();
}

function normalizeList(data, key) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.[key])) return data[key];
  return [];
}

function normalizeJob(job) {
  return {
    ...job,
    businessHandlerName: job.businessHandlerName ?? job.handlerName,
    groupName: job.groupName ?? job.groupId ?? 'default',
    lastResult: job.lastResult ?? '-'
  };
}

function normalizeNode(node) {
  return {
    ...node,
    nodeId: node.nodeId ?? node.id,
    mode: node.mode ?? '-',
    shards: node.shards ?? [],
    leaseUntil: node.leaseUntil ?? '-',
    fencingToken: node.fencingToken ?? '-'
  };
}

function normalizeRoles(roles) {
  const values = roleList(roles);
  return values.length ? values.join(', ') : '-';
}

function renderRoleTags(roles) {
  const values = roleList(roles);
  return values.length
    ? values.map(role => tag(role, role === 'SCHEDULER' ? 'primary' : '')).join(' ')
    : '-';
}

function roleList(roles) {
  if (Array.isArray(roles)) return roles.map(String).filter(Boolean);
  return String(roles ?? '').replace(/^\[|\]$/g, '').split(',')
    .map(role => role.trim()).filter(Boolean);
}

function formatDate(value) {
  if (!value || value === '-') return '-';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const pad = number => String(number).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function toast(message) {
  const element = document.getElementById('toast');
  element.textContent = window.FireflyI18n.translate(message);
  element.classList.add('show');
  clearTimeout(element.hideTimer);
  element.hideTimer = setTimeout(() => element.classList.remove('show'), 2600);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[char]));
}

// Job operations are kept in one render path so every action has a real API
// contract and the table never falls back to placeholder glyphs.
function jobsPage() {
  const jobs = state.jobs;
  const executorOptions = [...new Set(jobs.map(job => job.executorName).filter(Boolean))];
  const rows = jobs.map(job => tableRow([
    code(job.id),
    text(job.name ?? job.id),
    text(job.groupName ?? job.groupId ?? 'default'),
    code(job.schedule ?? '-'),
    text(job.zoneId ?? 'UTC'),
    text(formatDate(job.nextFireTime)),
    text(job.executorName ?? '-'),
    code(job.tenantId ?? 'default'),
    text(String(job.queuePriority ?? 0)),
    text(job.dispatchMode ?? 'UNICAST'),
    statusText(job.enabled === false ? 'DISABLED' : 'ENABLED', job.enabled === false ? 'muted' : 'success'),
    statusText(job.lastResult ?? '-', job.lastResult === 'FAILED' ? 'danger' : 'success'),
    jobActions(job)
  ])).join('');
  return `
    <section class="toolbar jobs-toolbar">
      <label class="inline-field">任务名称 <input id="job-filter-text" placeholder="搜索任务名称"></label>
      <label class="inline-field">执行器 <select id="job-filter-executor"><option value="">全部执行器</option>${executorOptions.map(value => `<option value="${escapeHtml(value)}">${escapeHtml(value)}</option>`).join('')}</select></label>
      <label class="inline-field">状态 <select id="job-filter-status"><option value="">全部状态</option><option value="enabled">启用</option><option value="disabled">暂停</option></select></label>
      <button class="btn" type="button" data-job-filter="apply">查询</button>
      <button class="btn" type="button" data-job-filter="reset">重置</button>
    </section>
    <section class="table-card">
      <div class="table-toolbar">
        <div><strong>任务列表</strong><span class="table-count">共 ${jobs.length} 条</span></div>
        <span class="muted">操作将立即生效</span>
      </div>
      <div class="table-scroll">
        <table class="jobs-table">
          <thead><tr>${headers(['任务 ID', '名称', '分组', '调度规则', '时区', '下次触发', '执行器', '租户', '优先级', '分发模式', '状态', '最近结果', '操作'])}</tr></thead>
          <tbody>${rows || emptyRow(13, '暂无任务')}</tbody>
        </table>
      </div>
    </section>
  `;
}

function jobActions(job) {
  const id = escapeHtml(job.id);
  const toggleLabel = job.enabled === false ? 'Enable job' : 'Pause job';
  const toggleIcon = job.enabled === false ? '&#9654;' : '&#10074;&#10074;';
  return `<div class="job-actions">
    <button class="icon-button primary" type="button" title="立即触发" aria-label="立即触发" data-job-operation="trigger" data-job-id="${id}">&#9654;</button>
    <button class="icon-button" type="button" title="${toggleLabel}" aria-label="${toggleLabel}" data-job-operation="toggle" data-job-id="${id}">${toggleIcon}</button>
    <button class="icon-button" type="button" title="编辑任务" aria-label="编辑任务" data-job-operation="edit" data-job-id="${id}">&#9998;</button>
    <button class="icon-button" type="button" title="查看执行记录" aria-label="查看执行记录" data-job-operation="view" data-job-id="${id}">&#128065;</button>
    <button class="icon-button" type="button" title="变更历史" aria-label="变更历史" data-job-operation="history" data-job-id="${id}">&#8801;</button>
    <button class="icon-button danger" type="button" title="删除任务" aria-label="删除任务" data-job-operation="delete" data-job-id="${id}">&#10005;</button>
  </div>`;
}

function bindViewActions(view) {
  document.querySelectorAll('[data-cursor-page]').forEach(button => {
    button.addEventListener('click', () => turnCursorPage(
      button.dataset.cursorPage, button.dataset.pageDirection
    ));
  });
  if (view === 'jobs') {
    document.querySelectorAll('[data-job-operation]').forEach(button => {
      button.addEventListener('click', () => operateJob(button.dataset.jobId, button.dataset.jobOperation));
    });
    document.querySelector('[data-job-filter="apply"]')?.addEventListener('click', filterJobs);
    document.querySelector('[data-job-filter="reset"]')?.addEventListener('click', () => {
      document.getElementById('job-filter-text').value = '';
      document.getElementById('job-filter-executor').value = '';
      document.getElementById('job-filter-status').value = '';
      renderView('jobs');
    });
  }
  if (view === 'calendars') {
    document.querySelector('[data-create-calendar]')?.addEventListener('click', () => openCalendarDialog());
    document.querySelectorAll('[data-edit-calendar]').forEach(button => {
      button.addEventListener('click', () => {
        const calendar = latestCalendars().find(item => item.id === button.dataset.editCalendar);
        if (calendar) openCalendarDialog(calendar);
      });
    });
  }
  if (view === 'executions') {
    document.querySelector('[data-execution-filter="apply"]')?.addEventListener('click', async () => {
      const page = state.executionPage;
      page.jobId = document.getElementById('execution-filter-job').value.trim();
      page.status = document.getElementById('execution-filter-status').value;
      page.from = document.getElementById('execution-filter-from').value;
      page.to = document.getElementById('execution-filter-to').value;
      syncViewUrl();
      resetCursorPage(page);
      await loadExecutions();
      renderView('executions');
    });
    document.querySelector('[data-execution-filter="reset"]')?.addEventListener('click', async () => {
      Object.assign(state.executionPage, { jobId: '', status: '', from: '', to: '' });
      syncViewUrl();
      resetCursorPage(state.executionPage);
      await loadExecutions();
      renderView('executions');
    });
    document.querySelectorAll('[data-execution-detail]').forEach(button => {
      button.addEventListener('click', () => openExecutionDetail(button.dataset.executionDetail));
    });
    document.querySelectorAll('[data-outbox-requeue]').forEach(button => {
      button.addEventListener('click', () => requeueOutbox(button.dataset.outboxRequeue));
    });
  }
  if (view === 'onboarding') {
    document.querySelectorAll('[data-onboarding-view]').forEach(button => button.addEventListener('click', () => setView(button.dataset.onboardingView)));
    document.querySelector('[data-copy-onboarding]')?.addEventListener('click', async () => {
      await navigator.clipboard.writeText(document.getElementById('onboarding-yaml').textContent);
      toast('配置已复制');
    });
  }
  if (view === 'inbox') {
    document.querySelectorAll('[data-inbox-more]').forEach(button => button.addEventListener('click', () => loadMoreInboxSource(button.dataset.inboxMore)));
    document.querySelectorAll('[data-inbox-view]').forEach(button => button.addEventListener('click', async () => {
      await setView(button.dataset.inboxView);
      if (button.dataset.inboxId && button.dataset.inboxView === 'executions') await openExecutionDetail(button.dataset.inboxId);
    }));
  }
  if (view === 'backfills') {
    document.querySelectorAll('[data-backfill-detail]').forEach(button => {
      button.addEventListener('click', () => openBackfillDetail(button.dataset.backfillDetail));
    });
    document.querySelectorAll('[data-backfill-action]').forEach(button => {
      button.addEventListener('click', () => operateBackfill(button.dataset.backfillId, button.dataset.backfillAction));
    });
  }
  if (view === 'tenants') {
    document.querySelectorAll('[data-tenant-edit]').forEach(button => {
      button.addEventListener('click', () => openTenantDialog(
        state.tenants.find(tenant => tenant.tenantId === button.dataset.tenantEdit)
      ));
    });
    document.querySelector('[data-capacity-report]')?.addEventListener('click', async () => {
      await loadCapacityReport(); renderView('tenants');
    });
    document.querySelectorAll('[data-capacity-export]').forEach(button =>
      button.addEventListener('click', () => exportCapacity(button.dataset.capacityExport)));
  }
  if (view === 'operations') {
    document.querySelector('[data-audit-filter="apply"]')?.addEventListener('click', async () => {
      const page = state.auditPage;
      page.actor = document.getElementById('audit-filter-actor').value.trim();
      page.action = document.getElementById('audit-filter-action').value.trim();
      page.resourceType = document.getElementById('audit-filter-resource').value.trim();
      page.outcome = document.getElementById('audit-filter-outcome').value;
      page.from = document.getElementById('audit-filter-from').value;
      page.to = document.getElementById('audit-filter-to').value;
      resetCursorPage(page);
      await loadAuditRecords();
      renderView('operations');
    });
    document.querySelector('[data-audit-filter="reset"]')?.addEventListener('click', async () => {
      Object.assign(state.auditPage, { actor: '', action: '', resourceType: '', outcome: '', from: '', to: '' });
      resetCursorPage(state.auditPage);
      await loadAuditRecords();
      renderView('operations');
    });
    document.querySelectorAll('[data-trigger-failure]').forEach(button => {
      button.addEventListener('click', () => operateFailedTrigger(
        button.dataset.triggerKey, button.dataset.triggerFailure
      ));
    });
  }
  if (view === 'executors') {
    document.querySelectorAll('[data-isolate-executor]').forEach(button => {
      button.addEventListener('click', () => isolateExecutor(button.dataset.isolateExecutor));
    });
    document.querySelectorAll('[data-delete-executor]').forEach(button => {
      button.addEventListener('click', () => deleteExecutor(button.dataset.deleteExecutor));
    });
    document.querySelectorAll('[data-executor-instances]').forEach(button => {
      button.addEventListener('click', () => openExecutorInstancesDialog(button.dataset.executorInstances));
    });
    bindExecutorInstanceDetailActions();
  }
  if (view === 'nodes') {
    document.querySelectorAll('[data-node-operation]').forEach(button => {
      button.addEventListener('click', () => updateNode(button.dataset.nodeId, button.dataset.nodeOperation));
    });
  }
  if (view === 'settings') {
    document.querySelector('[data-rotate-integration-key]')?.addEventListener('click', rotateIntegrationKey);
    document.querySelectorAll('[data-user-edit]').forEach(button => {
      button.addEventListener('click', () => openUserDialog(
        state.users.find(user => user.username === button.dataset.userEdit)
      ));
    });
    document.querySelectorAll('[data-user-delete]').forEach(button => {
      button.addEventListener('click', () => deleteUser(button.dataset.userDelete));
    });
  }
}

function usersPage() {
  const rows = state.users.map(user => {
    const current = user.username === state.session?.subject;
    return tableRow([
      code(user.username),
      text(normalizeRoles(user.roles)),
      statusText(user.enabled ? 'ENABLED' : 'DISABLED', user.enabled ? 'success' : 'muted'),
      text(String(user.version)),
      text(formatDate(user.createdAt)),
      text(formatDate(user.updatedAt)),
      `<div class="job-actions">
        <button class="icon-button" type="button" title="编辑账号" aria-label="编辑账号" data-user-edit="${escapeHtml(user.username)}">&#9998;</button>
        <button class="icon-button danger" type="button" title="删除账号" aria-label="删除账号" data-user-delete="${escapeHtml(user.username)}" ${current ? 'disabled' : ''}>&#10005;</button>
      </div>`
    ]);
  }).join('');
  return `
    <section class="table-card integration-key-panel">
      <div class="table-toolbar">
        <div><strong>Integration Key</strong><span class="table-count">服务集成凭据</span></div>
        <button class="btn primary" type="button" data-rotate-integration-key>${state.integrationKey?.configured ? '轮换密钥' : '生成密钥'}</button>
      </div>
      <div class="key-status-grid">
        <div><span class="muted">状态</span><strong>${state.integrationKey?.configured ? '已配置' : '未配置'}</strong></div>
        <div><span class="muted">版本</span><strong>${state.integrationKey?.version ?? '-'}</strong></div>
        <div><span class="muted">更新时间</span><strong>${formatDate(state.integrationKey?.updatedAt)}</strong></div>
      </div>
      <p class="muted key-note">用于 Executor 注册和启动任务同步。服务端仅保存摘要，密钥明文只在生成时展示一次。</p>
    </section>
    <section class="summary-strip">
      ${statCard('管理账号', state.users.length, '个', '持久化账号', '▤', 'primary')}
      ${statCard('启用账号', state.users.filter(user => user.enabled).length, '个', '可登录控制台', '●', 'yellow', 'success')}
      ${statCard('管理员', state.users.filter(user => user.enabled && user.roles?.includes('ADMIN')).length, '个', '启用中的 ADMIN', '◆', 'gray')}
    </section>
    <section class="table-card">
      <div class="table-toolbar"><div><strong>Admin 用户</strong><span class="table-count">共 ${state.users.length} 条</span></div><span class="muted">密码摘要不会通过 API 返回</span></div>
      <div class="table-scroll"><table>
        <thead><tr>${headers(['用户名', '角色', '状态', '版本', '创建时间', '更新时间', '操作'])}</tr></thead>
        <tbody>${rows || emptyRow(7, '暂无账号或当前用户没有 ADMIN 权限')}</tbody>
      </table></div>
    </section>`;
}

async function rotateIntegrationKey() {
  const action = state.integrationKey?.configured ? '轮换' : '生成';
  if (!window.confirm(`${action} Integration Key？现有服务需要更新配置后重新连接。`)) return;
  try {
    const result = await api('/api/integration-key', { method: 'POST' });
    state.integrationKey = { configured: true, version: result.version, updatedAt: result.updatedAt };
    renderView('settings');
    showIntegrationKey(result.integrationKey);
  } catch (error) {
    toast(error.message);
  }
}

function showIntegrationKey(value) {
  const root = document.getElementById('modal-root');
  root.innerHTML = `
    <div class="modal-mask" role="dialog" aria-modal="true" aria-labelledby="integration-key-title">
      <section class="modal compact-modal">
        <div class="modal-header"><h2 id="integration-key-title">Integration Key</h2><button class="btn icon" type="button" data-close aria-label="关闭">×</button></div>
        <div class="modal-body">
          <p>请立即配置到集成服务。关闭后无法再次查看，只能重新轮换。</p>
          <div class="generated-key"><code>${escapeHtml(value)}</code><button class="icon-button" type="button" data-copy-key title="复制密钥" aria-label="复制密钥">&#10697;</button></div>
        </div>
        <div class="modal-footer"><button class="btn primary" type="button" data-close>我已保存</button></div>
      </section>
    </div>`;
  root.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', closeDialog));
  root.querySelector('[data-copy-key]').addEventListener('click', async () => {
    await navigator.clipboard.writeText(value);
    toast('Integration Key 已复制');
  });
}

function openUserDialog(user = null) {
  const editing = Boolean(user);
  const roles = new Set(user?.roles ?? ['READER']);
  const current = user?.username === state.session?.subject;
  const root = document.getElementById('modal-root');
  root.innerHTML = `
    <div class="modal-mask" role="dialog" aria-modal="true" aria-labelledby="user-dialog-title">
      <section class="modal compact-modal">
        <div class="modal-header"><h2 id="user-dialog-title">${editing ? '编辑账号' : '新建账号'}</h2><button class="btn icon" type="button" data-close aria-label="关闭">×</button></div>
        <form id="user-form">
          <div class="modal-body">
            <label class="field">用户名<input name="username" value="${escapeHtml(user?.username ?? '')}" ${editing ? 'readonly' : 'required'} pattern="[A-Za-z0-9._@-]{1,128}" autocomplete="off"></label>
            <label class="field">${editing ? '新密码（留空则不修改）' : '密码'}<input type="password" name="password" ${editing ? '' : 'required'} minlength="8" maxlength="256" autocomplete="new-password"></label>
            <fieldset class="role-field"><legend>角色</legend>
              ${['READER', 'OPERATOR', 'ADMIN'].map(role => `<label><input type="checkbox" name="roles" value="${role}" ${roles.has(role) ? 'checked' : ''}> ${role}</label>`).join('')}
            </fieldset>
            <label class="toggle-field"><input type="checkbox" name="enabled" ${user?.enabled !== false ? 'checked' : ''} ${current ? 'disabled' : ''}><span>允许登录</span></label>
            ${editing ? `<input type="hidden" name="version" value="${Number(user.version)}">` : ''}
          </div>
          <div class="modal-footer"><button class="btn" type="button" data-close>取消</button><button class="btn primary" type="submit">保存</button></div>
        </form>
      </section>
    </div>`;
  root.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', closeDialog));
  root.querySelector('#user-form').addEventListener('submit', event => saveUser(event, user));
}

async function saveUser(event, existing) {
  event.preventDefault();
  const form = event.currentTarget;
  const roles = [...form.querySelectorAll('input[name="roles"]:checked')].map(input => input.value);
  if (!roles.length) {
    toast('请至少选择一个角色');
    return;
  }
  const body = {
    username: form.elements.username.value.trim(),
    password: form.elements.password.value,
    roles: roles.join(','),
    enabled: form.elements.enabled?.checked ?? existing?.enabled ?? true
  };
  if (existing) body.version = Number(form.elements.version.value);
  if (existing && !body.password) delete body.password;
  try {
    await api(existing ? `/api/users/${encodeURIComponent(existing.username)}` : '/api/users', {
      method: existing ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    closeDialog();
    await refreshView(false);
    toast(existing ? `账号已更新：${existing.username}` : `账号已创建：${body.username}`);
  } catch (error) {
    toast(error.message);
  }
}

async function deleteUser(username) {
  const user = state.users.find(item => item.username === username);
  if (!user || !window.confirm(`确认删除账号“${username}”？`)) return;
  try {
    await api(`/api/users/${encodeURIComponent(username)}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: Number(user.version) })
    });
    await refreshView(false);
    toast(`账号已删除：${username}`);
  } catch (error) {
    toast(error.message);
  }
}

function filterJobs() {
  const query = document.getElementById('job-filter-text').value.trim().toLowerCase();
  const executor = document.getElementById('job-filter-executor').value;
  const status = document.getElementById('job-filter-status').value;
  const filtered = state.jobs.filter(job => {
    const haystack = [job.id, job.name, job.executorName, job.businessHandlerName, job.handlerName].join(' ').toLowerCase();
    return (!query || haystack.includes(query))
      && (!executor || job.executorName === executor)
      && (!status || (status === 'enabled' ? job.enabled !== false : job.enabled === false));
  });
  const original = state.jobs;
  state.jobs = filtered;
  renderView('jobs');
  state.jobs = original;
}

async function operateJob(jobId, operation) {
  const job = state.jobs.find(item => item.id === jobId);
  if (!job) return;
  if (operation === 'view') {
    state.executionPage.jobId = jobId;
    resetCursorPage(state.executionPage);
    await setView('executions');
    return;
  }
  if (operation === 'history') {
    await openJobHistoryDialog(jobId);
    return;
  }
  if (operation === 'edit') {
    openJobEditDialog(job);
    return;
  }
  if (operation === 'delete' && !window.confirm(`确认删除任务“${jobId}”？`)) return;
  if (operation === 'trigger' && !window.confirm(`确认立即触发任务“${jobId}”？`)) return;
  try {
    if (operation === 'trigger') {
      await api(`/api/jobs/${encodeURIComponent(jobId)}/trigger`, { method: 'POST' });
      toast(`任务已触发：${jobId}`);
    } else if (operation === 'toggle') {
      const enabled = job.enabled === false;
      await api(`/api/jobs/${encodeURIComponent(jobId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled })
      });
      toast(enabled ? `任务已启用：${jobId}` : `任务已暂停：${jobId}`);
    } else if (operation === 'delete') {
      await api(`/api/jobs/${encodeURIComponent(jobId)}`, { method: 'DELETE' });
      toast(`任务已删除：${jobId}`);
    }
    await refreshView(false);
  } catch (error) {
    toast(error.message);
  }
}

async function openJobHistoryDialog(jobId) {
  Object.assign(state.jobHistoryPage, { jobId, action: '', from: '', to: '' });
  resetCursorPage(state.jobHistoryPage);
  try {
    await loadJobHistory();
    renderJobHistoryDialog();
  } catch (error) {
    toast(error.message);
  }
}

function renderJobHistoryDialog() {
  const page = state.jobHistoryPage;
  const rows = state.jobHistory.map(item => tableRow([
    text(formatDate(item.occurredAt)),
    code(item.action),
    text(item.actor || '-'),
    text(item.version),
    code(item.historyId)
  ])).join('');
  const root = document.getElementById('modal-root');
  root.innerHTML = `
    <div class="modal-mask" role="dialog" aria-modal="true" aria-labelledby="job-history-title">
      <section class="modal wide-modal">
        <div class="modal-header"><div><h2 id="job-history-title">任务变更历史</h2><div class="modal-subtitle code">${escapeHtml(page.jobId)}</div></div><button class="btn icon" type="button" data-close>×</button></div>
        <div class="modal-body">
          <section class="toolbar">
            <label class="field">动作 <input id="history-filter-action" value="${escapeHtml(page.action)}" placeholder="CREATE / UPDATE"></label>
            <label class="field">时间范围 <span class="inline-field"><input id="history-filter-from" type="date" value="${escapeHtml(page.from)}"><span>~</span><input id="history-filter-to" type="date" value="${escapeHtml(page.to)}"></span></label>
            <button class="btn primary" type="button" data-history-filter="apply">查询</button>
            <button class="btn" type="button" data-history-filter="reset">重置</button>
          </section>
          <div class="table-scroll"><table class="compact-table">
            <thead><tr>${headers(['时间','动作','操作者','版本','History ID'])}</tr></thead>
            <tbody>${rows || emptyRow(5, '暂无变更历史')}</tbody>
          </table></div>
          ${cursorFooter('jobHistoryPage', state.jobHistory.length)}
        </div>
        <div class="modal-footer"><button class="btn" type="button" data-close>关闭</button></div>
      </section>
    </div>`;
  root.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', closeDialog));
  root.querySelectorAll('[data-cursor-page="jobHistoryPage"]').forEach(button => {
    button.addEventListener('click', () => turnCursorPage('jobHistoryPage', button.dataset.pageDirection));
  });
  root.querySelector('[data-history-filter="apply"]')?.addEventListener('click', async () => {
    page.action = root.querySelector('#history-filter-action').value.trim();
    page.from = root.querySelector('#history-filter-from').value;
    page.to = root.querySelector('#history-filter-to').value;
    resetCursorPage(page);
    await loadJobHistory();
    renderJobHistoryDialog();
  });
  root.querySelector('[data-history-filter="reset"]')?.addEventListener('click', async () => {
    Object.assign(page, { action: '', from: '', to: '' });
    resetCursorPage(page);
    await loadJobHistory();
    renderJobHistoryDialog();
  });
}

function openJobEditDialog(job) {
  const root = document.getElementById('modal-root');
  root.innerHTML = `
    <div class="modal-mask" role="dialog" aria-modal="true" aria-labelledby="job-edit-title">
      <form id="job-edit-dialog" class="modal">
        <div class="modal-header"><h2 id="job-edit-title">编辑任务</h2><button class="btn icon" type="button" data-close aria-label="关闭">&#10005;</button></div>
        <div class="modal-body">
          ${dialogField('任务 ID', 'id', job.id, true)}
          ${dialogField('任务名称', 'name', job.name ?? job.id, true)}
          ${executorSelect(job.executorName ?? '')}
          ${handlerSelect(job.executorName ?? '', job.businessHandlerName ?? job.handlerName ?? '')}
          ${scheduleEditorFields(job.schedule ?? '*/5 * * * * *', job.zoneId ?? 'UTC')}
          ${dialogSelect('分发模式', 'dispatchMode', ['UNICAST', 'BROADCAST', 'SHARDING'], jobFieldHelp.dispatchMode)}
          ${dialogSelect('路由策略', 'routingStrategy', ['ROUND_ROBIN', 'RANDOM', 'CONSISTENT_HASH'], jobFieldHelp.routingStrategy)}
          ${dialogSelect('完成策略', 'completionPolicy', ['ALL_SUCCESS', 'ANY_SUCCESS', 'QUORUM'], jobFieldHelp.completionPolicy)}
          ${dialogSelect('重试范围', 'retryScope', ['FAILED_TARGETS_ONLY', 'ALL_TARGETS'], jobFieldHelp.retryScope)}
          ${dialogField('分片数量', 'shardCount', job.shardCount ?? '1', true, 'number', jobFieldHelp.shardCount, 'min="1" max="4096"')}
          ${dialogField('路由键', 'routingKey', job.routingKey ?? '', false, 'text', jobFieldHelp.routingKey)}
          ${calendarSelect(job.calendarId ?? '')}
          ${tenantSelect(job.tenantId ?? 'default')}
          ${dialogField('排队优先级 (0-9)', 'param.firefly.resource.priority', job.queuePriority ?? '0', true, 'number', null, 'min="0" max="9"')}
          ${dialogField('CPU 需求 (ms)', 'param.firefly.resource.cpuMillis', job.resourceCpuMillis ?? '0', true, 'number', null, 'min="0"')}
          ${dialogField('内存需求 (bytes)', 'param.firefly.resource.memoryBytes', job.resourceMemoryBytes ?? '0', true, 'number', null, 'min="0"')}
          ${dialogField('最大重试次数', 'retryMaxAttempts', job.retryMaxAttempts ?? '1', true, 'number')}
          ${dialogSelect('状态', 'enabled', ['true', 'false'])}
          <section class="job-edit-preview" data-job-edit-preview aria-live="polite">请先预览本次修改。</section>
        </div>
        <div class="modal-footer"><button class="btn" type="button" data-close>取消</button><button class="btn" type="button" data-preview-job-edit>预览修改</button><button class="btn primary" type="submit" disabled>应用修改</button></div>
      </form>
    </div>`;
  root.querySelector('[name="enabled"]').value = job.enabled === false ? 'false' : 'true';
  const selectedValues = {
    dispatchMode: job.dispatchMode ?? 'UNICAST',
    routingStrategy: job.routingStrategy ?? 'ROUND_ROBIN',
    completionPolicy: job.completionPolicy ?? 'ALL_SUCCESS',
    retryScope: job.retryScope ?? 'FAILED_TARGETS_ONLY'
  };
  Object.entries(selectedValues).forEach(([name, value]) => {
    const field = root.querySelector(`[name="${name}"]`);
    if (field) field.value = value;
  });
  root.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', closeDialog));
  const form = root.querySelector('#job-edit-dialog');
  bindJobDestinationFields(form);
  bindJobPolicyFields(form);
  bindCalendarBinding(form);
  bindScheduleEditor(form);
  form.dataset.originalJob = JSON.stringify(job);
  form.addEventListener('input', () => { form.dataset.previewBody = ''; form.querySelector('button[type="submit"]').disabled = true; });
  form.querySelector('[data-preview-job-edit]').addEventListener('click', () =>
    previewJobEdit(form, JSON.parse(form.dataset.originalJob)));
  form.addEventListener('submit', submitJobEdit);
}

async function previewJobEdit(form, job) {
  if (!form.reportValidity()) return;
  const body = jobFormBody(form);
  const changes = [
    ['名称', job.name, body.name], ['执行器', job.executorName, body.executorName],
    ['Handler', job.businessHandlerName ?? job.handlerName, body.handlerName],
    ['Cron', job.schedule, body.cron], ['时区', job.zoneId, body.zoneId],
    ['分发模式', job.dispatchMode ?? 'UNICAST', body.dispatchMode],
    ['路由策略', job.routingStrategy ?? 'ROUND_ROBIN', body.routingStrategy],
    ['完成策略', job.completionPolicy ?? 'ALL_SUCCESS', body.completionPolicy],
    ['重试范围', job.retryScope ?? 'FAILED_TARGETS_ONLY', body.retryScope],
    ['分片数量', job.shardCount ?? 1, body.shardCount],
    ['路由键', job.routingKey ?? '', body.routingKey],
    ['日历', job.calendarId ?? '', body.calendarId],
    ['租户', job.tenantId ?? 'default', body['param.firefly.resource.tenantId']],
    ['排队优先级', job.queuePriority ?? 0, body['param.firefly.resource.priority']],
    ['CPU 需求', job.resourceCpuMillis ?? 0, body['param.firefly.resource.cpuMillis']],
    ['内存需求', job.resourceMemoryBytes ?? 0, body['param.firefly.resource.memoryBytes']],
    ['最大重试次数', job.retryMaxAttempts ?? 1, body.retryMaxAttempts],
    ['状态', String(job.enabled !== false), body.enabled]
  ].filter(([, before, after]) => String(before ?? '') !== String(after ?? ''));
  const panel = form.querySelector('[data-job-edit-preview]');
  panel.innerHTML = `<strong>${changes.length} 项修改</strong>${changes.length ? `<ul>${changes.map(([label, before, after]) => `<li>${escapeHtml(label)}：${escapeHtml(before ?? '-')} → ${escapeHtml(after ?? '-')}</li>`).join('')}</ul>` : '<p>当前表单与任务定义一致。</p>'}<p>应用时会原子检查任务版本。</p>`;
  form.dataset.previewBody = JSON.stringify(body);
  form.querySelector('button[type="submit"]').disabled = false;
}

async function submitJobEdit(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const body = jobFormBody(form);
  if (form.dataset.previewBody !== JSON.stringify(body)) { toast('配置已变化，请重新预览'); return; }
  const jobId = body.id;
  delete body.id;
  body.expectedVersion = Number(JSON.parse(form.dataset.originalJob).version);
  if (!Number.isSafeInteger(body.expectedVersion) || body.expectedVersion < 1) {
    toast('无法确认任务版本，请刷新任务列表后重新预览');
    return;
  }
  const submit = form.querySelector('button[type="submit"]');
  submit.disabled = true;
  try {
    await api(`/api/jobs/${encodeURIComponent(jobId)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    closeDialog();
    await refreshView(false);
    toast(`任务已更新：${jobId}`);
  } catch (error) {
    if (error.code === 'job_version_conflict') {
      try {
        const latest = normalizeList(await api(`/api/jobs/${encodeURIComponent(jobId)}`), 'jobs')[0];
        if (latest) {
          form.dataset.originalJob = JSON.stringify(normalizeJob(latest));
          form.dataset.previewBody = '';
          form.querySelector('[data-job-edit-preview]').innerHTML = '<strong>任务版本已变化</strong><p>当前输入已保留。请核对最新差异并重新预览。</p>';
          toast('任务版本已更新，当前输入已保留；请重新预览');
          return;
        }
      } catch { /* Keep the form intact if refreshing the job also fails. */ }
    }
    toast(error.message);
  } finally {
    submit.disabled = !form.dataset.previewBody;
  }
}
