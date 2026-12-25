// Admin page (/admin, administrators only), one tab at a time (admin-tabs.js): every session with its
// metrics and the actions on sessions (observe, stop all, delete, bulk cleanup), account management,
// the runners (admin-runners.js) and the status of one of them (admin-runner-status.js), the Socket.IO connections and the WebSocket test (admin-connections.js),
// the last entries of admin.log and users.log, and the options of the server (admin-settings.js). Only the visible tab refreshes. Every change goes
// through /api/admin/*, which checks the role and writes logs/admin.log.
import {sessionRunnerLabel, sessionRunnerOptions, sessionMoveText, presenceLabel} from './admin-sessions.js';
import {createRunnersPanel} from './admin-runners.js';
import {createRunnerStatusPanel} from './admin-runner-status.js';
import {createConnectionsPanel} from './admin-connections.js';
import {createAdminTabs} from './admin-tabs.js';
import {createServerPanel} from './admin-settings.js';
import {handleUnauthorized, setIdentityVia} from './session-expiry.js';
import {initAbout} from './about.js';
import {applySelectAll, allSelected} from './admin-selection.js';
import {authNote, createAccountForm, createAccountBody} from './admin-accounts-rules.js';

const $ = id => document.getElementById(id);
const selected = new Set();
let me = null;

async function api(path, options = {}) {
  const init = {cache: 'no-store', ...options};
  if (options.body !== undefined) {
    init.headers = {'Content-Type': 'application/json'};
    init.body = JSON.stringify(options.body);
  }
  const response = await fetch(`/api/admin${path}`, init);
  if (response.status === 401) { handleUnauthorized(); throw new Error('Authentication required.'); }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(body.error || `HTTP ${response.status}`), {body});
  return body;
}

function showError(id, error) {
  const element = $(id);
  element.textContent = error ? error.message || String(error) : '';
  element.hidden = !error;
}

function cell(content) {
  const td = document.createElement('td');
  if (content instanceof Node) td.append(content); else td.textContent = content;
  return td;
}

// Lucide icons of the row actions, inline like the other icons of the UI
// (License: /icons/LICENSE-lucide.txt).
const USER = '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/>';
const ICONS = {
  eye: '<path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"/><circle cx="12" cy="12" r="3"/>',
  power: '<path d="M12 2v10"/><path d="M18.4 6.6a9 9 0 1 1-12.77.04"/>',
  trash2: '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/>',
  keyRound: '<path d="M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z"/><circle cx="16.5" cy="7.5" r=".5" fill="currentColor"/>',
  userX: `${USER}<line x1="17" x2="22" y1="8" y2="13"/><line x1="22" x2="17" y1="8" y2="13"/>`,
  userCheck: `${USER}<polyline points="16 11 18 13 22 9"/>`,
  userMinus: `${USER}<line x1="22" x2="16" y1="11" y2="11"/>`,
  server: '<rect width="20" height="8" x="2" y="2" rx="2"/><rect width="20" height="8" x="2" y="14" rx="2"/><path d="M6 6h.01M6 18h.01"/>'
};
// One colour per action (CSS .act-*), from the palette of the UI's icon buttons.
const ICON_COLOURS = {eye: 'act-blue', power: 'act-amber', trash2: 'act-red', keyRound: 'act-blue', userX: 'act-amber', userCheck: 'act-green', userMinus: 'act-red', server: 'act-blue'};
const iconSvg = name => `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</svg>`;

// A square icon button (or link, for Observe: a middle click opens a new tab) of a table row.
function iconAction(tag, icon, label, title = label) {
  const element = document.createElement(tag);
  element.className = `icon-button ${ICON_COLOURS[icon]}`;
  element.innerHTML = iconSvg(icon);
  element.setAttribute('aria-label', label);
  element.title = title;
  if (tag === 'button') element.type = 'button';
  return element;
}

function iconButton(icon, label, onClick, title = label) {
  const element = iconAction('button', icon, label, title);
  element.addEventListener('click', onClick);
  return element;
}

function age(iso) {
  const seconds = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} h ${Math.floor(seconds % 3600 / 60)} min ago`;
  return `${Math.floor(seconds / 86400)} d ago`;
}

const dateTime = iso => new Date(iso).toLocaleString();
const shortDateTime = iso => new Date(iso).toLocaleString(undefined, {dateStyle: 'short', timeStyle: 'short'});
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : word.endsWith('h') ? 'es' : 's'}`;

// A login with the "(you)" mark of the admin's own row, in both tables.
function loginLabel(login, own) {
  const element = document.createElement('span');
  element.textContent = login;
  if (own) element.append(Object.assign(document.createElement('span'), {className: 'admin-own', textContent: ' (you)'}));
  return element;
}

// Sessions table only: a green dot + "online" when the user has a session page connected (presenceLabel,
// admin-sessions.js). A session lives on the server whether or not its user is connected.
function presence(browsers, own) {
  const {online, text, title} = presenceLabel(browsers, own);
  const element = document.createElement('span');
  element.className = 'presence';
  element.dataset.online = String(online);
  element.textContent = text;
  element.title = title;
  return element;
}

// "active": at least one running node; "idle": none (as in the observation drop-down); "empty": the
// session has no node and is placed on no runner (a user's implicit session, before its first node).
function sessionState(active, runnerOffline = false, placed = true) {
  const element = document.createElement('span');
  element.className = 'session-state';
  element.dataset.state = active ? 'active' : 'idle';
  element.textContent = runnerOffline ? 'runner offline' : active ? 'active' : placed ? 'idle' : 'empty';
  if (!placed) element.title = 'No node: the session is placed on no runner';
  return element;
}

// Resolves true when the admin accepts; lists `items` under the message.
function confirmDialog(title, message, items = [], accept = 'OK') {
  const dialog = $('admin-confirm');
  $('admin-confirm-title').textContent = title;
  $('admin-confirm-message').textContent = message;
  $('admin-confirm-list').replaceChildren(...items.map(item => Object.assign(document.createElement('li'), {textContent: item})));
  $('admin-confirm-accept').textContent = accept;
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise(resolve => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'accept'), {once: true}));
}

async function runAction(errorId, action) {
  showError(errorId, null);
  try { await action(); }
  catch (error) { showError(errorId, error); }
  adminTabs.refreshNow();
}

async function deleteSessions(logins) {
  if (!logins.length) return;
  const ok = await confirmDialog('Delete sessions', 'Every host and switch of these sessions stops and is removed, with its disks. Their users\' browsers reload into a new, empty session.', logins, 'Delete');
  if (!ok) return;
  await runAction('sessions-error', async () => {
    await api('/sessions/delete', {method: 'POST', body: {logins}});
    for (const login of logins) selected.delete(login);
  });
}

function renderSessions(sessions) {
  const body = $('sessions-body');
  for (const login of [...selected]) if (!sessions.some(session => session.login === login)) selected.delete(login);
  body.replaceChildren(...sessions.map(session => {
    const row = document.createElement('tr');
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.disabled = session.own;
    check.dataset.login = session.login;
    check.checked = selected.has(session.login);
    check.setAttribute('aria-label', `Select the session of ${session.login}`);
    check.addEventListener('change', () => { if (check.checked) selected.add(session.login); else selected.delete(session.login); updateSelection(); });
    const user = loginLabel(session.login, session.own);
    user.append(presence(session.browsers, session.own));
    const actions = document.createElement('div');
    actions.className = 'admin-actions';
    // Same buttons on every row: your own session cannot be observed (the button is disabled).
    // Observe has its label, in the header navigation style; a disabled button on your own row
    // keeps the rows aligned.
    const observe = session.own ? iconButton('eye', 'Observe', () => {}, 'This is your own session')
      : iconAction('a', 'eye', 'Observe', 'Observe: read-only view of this session');
    observe.className = 'nav-button act-blue';
    observe.insertAdjacentHTML('beforeend', '<span>Observe</span>');
    if (session.own) observe.disabled = true;
    else observe.href = `/?observe=${encodeURIComponent(session.login)}`;
    actions.append(observe);
    // Disabled while a host runs, like the user's own list, and while the runner is offline.
    const runner = iconButton('server', 'Runner', () => openSessionRunner(session.login),
      session.runnerOffline ? 'Runner: the runner of the session is offline' : session.runningHosts ? 'Runner: stop all hosts to change the runner' : 'Runner: choose the runner of this session');
    runner.disabled = session.runningHosts > 0 || session.runnerOffline;
    actions.append(runner);
    actions.append(
      iconButton('power', 'Stop all', () => runAction('sessions-error', () => api(`/sessions/${encodeURIComponent(session.login)}/stop`, {method: 'POST'})),
        'Stop all: stop every VM and switch; the nodes are kept'),
      iconButton('trash2', 'Delete session', async () => {
        if (!await confirmDialog('Delete session', `Delete the session of ${session.login}? Every host and switch stops and is removed, with its disks.`, [], 'Delete')) return;
        runAction('sessions-error', () => api(`/sessions/${encodeURIComponent(session.login)}`, {method: 'DELETE'}));
      }, 'Delete session: every host and switch is removed, with its disks'));
    const sessionId = Object.assign(document.createElement('code'), {className: 'admin-session-id', textContent: session.sessionId});
    const runnerLabel = sessionRunnerLabel(session);
    const runnerCell = cell(runnerLabel.text);
    runnerCell.title = runnerLabel.title;
    const createdCell = cell(shortDateTime(session.createdAt));
    createdCell.title = dateTime(session.createdAt);
    row.append(cell(check), cell(user), cell(sessionId), cell(sessionState(session.active, session.runnerOffline, session.placed)), runnerCell, createdCell,
      cell(`${plural(session.hosts, 'host')}, ${plural(session.switches, 'switch')}`),
      cell(`${session.runningHosts} / ${session.hosts}`),
      cell(session.reservedRamMb ? `${session.reservedRamMb} MB` : '—'),
      cell(Number.isFinite(session.cpuPercent) ? `${session.cpuPercent.toFixed(1)}%` : '—'),
      cell(age(session.lastActivity)), cell(actions));
    row.cells[row.cells.length - 2].title = dateTime(session.lastActivity);
    return row;
  }));
  updateSelection();
}

let runnerLogin = null;
async function openSessionRunner(login) {
  showError('sessions-error', null);
  try {
    const {value, options} = sessionRunnerOptions(await api(`/sessions/${encodeURIComponent(login)}/runner`));
    runnerLogin = login;
    $('session-runner-title').textContent = `Runner of the session of ${login}`;
    $('session-runner-select').replaceChildren(...options.map(item => Object.assign(new Option(item.text, item.value), {disabled: !!item.disabled})));
    $('session-runner-select').value = value;
    showError('session-runner-error', null);
    $('session-runner-dialog').showModal();
  } catch (error) { showError('sessions-error', error); }
}

function updateSelection() {
  $('delete-selected').disabled = !selected.size;
  $('delete-selected-label').textContent = selected.size ? `Delete selected (${selected.size})` : 'Delete selected';
  $('select-all').checked = allSelected(selected, selectableLogins());
}

function selectableLogins() {
  return [...$('sessions-body').querySelectorAll('input[type=checkbox]:not(:disabled)')].map(box => box.dataset.login);
}

const updateRunnerStatus = createRunnerStatusPanel({api, elements: {select: $('runner-status-select'), summary: $('runner-status-process'),
  message: $('runner-status-empty'), body: $('runner-status-body'), totals: $('runner-status-totals')}});
const refreshRunners = createRunnersPanel({api, cell, confirm: confirmDialog, updateStatus: updateRunnerStatus, elements: {body: $('runners-body'), hint: $('runners-hint'), status: $('runners-updated'),
  pending: $('runners-pending'), lifetime: $('runners-lifetime'), create: $('runners-create-token'), tokenBox: $('runners-token'), error: $('runners-error')}});

const refreshConnections = createConnectionsPanel({api, cell, elements: {body: $('connections-body'), summary: $('connections-summary'), warning: $('connections-warning'),
  status: $('connections-updated'), test: $('connections-test'), result: $('connections-result')}});

let refreshing = false;
async function refreshSessions() {
  if (refreshing) return;
  refreshing = true;
  try {
    renderSessions(await api('/sessions'));
    $('sessions-updated').textContent = `Updated ${new Date().toLocaleTimeString()}`;
  } catch (error) { $('sessions-updated').textContent = `Not updated: ${error.message}`; }
  finally { refreshing = false; }
}

function renderAccounts(users) {
  $('accounts-body').replaceChildren(...users.map(user => {
    const own = me && user.login === me.login;
    const row = document.createElement('tr');
    const role = document.createElement('select');
    role.setAttribute('aria-label', `Role of ${user.login}`);
    for (const value of ['student', 'admin']) role.append(new Option(value, value, false, value === user.role));
    role.disabled = own;
    role.title = own ? 'You cannot change your own role' : '';
    // A role change is confirmed first; cancelling puts the previous role back, without request.
    role.addEventListener('change', async () => {
      const next = role.value;
      role.value = user.role;
      if (!await confirmDialog('Change role', `Change the role of ${user.login} from ${user.role} to ${next}?`, [], 'Change')) return;
      role.value = next;
      runAction('accounts-error', () => api(`/users/${encodeURIComponent(user.login)}`, {method: 'PATCH', body: {role: next}}));
    });
    const actions = document.createElement('div');
    actions.className = 'admin-actions';
    if (user.password) actions.append(iconButton('keyRound', 'Reset password', () => resetPassword(user.login)));
    const toggle = iconButton(user.disabled ? 'userCheck' : 'userX', user.disabled ? 'Enable' : 'Disable', () => runAction('accounts-error',
      () => api(`/users/${encodeURIComponent(user.login)}`, {method: 'PATCH', body: {disabled: !user.disabled}})),
    user.disabled ? 'Enable: allow this account to log in again' : 'Disable: refuse its logins and cookies at once; its session is kept');
    toggle.disabled = own;
    const remove = iconButton('userMinus', 'Remove account', async () => {
      const message = `Remove the account ${user.login}? It can no longer log in, its open pages are logged out at once, and its session, if any, is deleted with every host, switch and disk.`;
      if (!await confirmDialog('Remove account', message, [], 'Remove')) return;
      runAction('accounts-error', () => api(`/users/${encodeURIComponent(user.login)}`, {method: 'DELETE'}));
    }, 'Remove account: remove it from users.json and delete its session');
    remove.disabled = own;
    actions.append(toggle, remove);
    row.append(cell(loginLabel(user.login, own)), cell(role), cell(`${user.disabled ? 'disabled' : 'enabled'}${user.password ? '' : ', no password'}`), cell(actions));
    if (user.disabled) row.dataset.disabled = 'true';
    return row;
  }));
}

// The poll does not redraw the table while the admin is using one of its controls.
async function refreshAccounts({polling = false} = {}) {
  if (polling && $('accounts-body').contains(document.activeElement)) return;
  try { renderAccounts(await api('/users')); }
  catch (error) { showError('accounts-error', error); }
}

// One line per log entry: time, who, what, target, result.
function formatLogEntry(entry) {
  const target = entry.target && typeof entry.target === 'object'
    ? Object.entries(entry.target).map(([key, value]) => `${key}=${Array.isArray(value) ? value.join(',') : value}`).join(' ') : '';
  const time = Number.isFinite(Date.parse(entry.time)) ? new Date(entry.time).toLocaleString() : String(entry.time);
  return [time, entry.admin ?? entry.user ?? '', entry.action ?? entry.event ?? '', target, entry.result ?? ''].join('  ').trimEnd();
}

let logName = 'admin';
// The poll leaves the panel alone while the admin selects text in it or scrolls up.
async function refreshLog({polling = false} = {}) {
  const view = $('log-view');
  const selection = document.getSelection();
  const reading = view.scrollTop + view.clientHeight < view.scrollHeight - 4
    || (selection && !selection.isCollapsed && view.contains(selection.anchorNode));
  if (polling && reading) return;
  const name = logName;
  try {
    const {entries} = await api(`/logs/${name}?lines=200`);
    if (name !== logName) return;
    view.textContent = entries.length ? entries.map(formatLogEntry).join('\n') : `${name === 'admin' ? 'admin.log' : 'users.log'} is empty.`;
    view.scrollTop = view.scrollHeight;
    $('log-status').textContent = `Last ${entries.length} entries`;
  } catch (error) { $('log-status').textContent = `Not updated: ${error.message}`; }
}

// The height of the log view chosen with its grip (CSS resize, bounded by min-height and
// max-height in app.css), remembered in this browser for the next visit. A private window may
// refuse storage: the default height then.
const LOG_HEIGHT_KEY = 'qemuweb.admin-log-height';
const MIN_LOG_HEIGHT = 160;
function restoreLogHeight() {
  const view = $('log-view');
  let height = NaN;
  try { height = Number(localStorage.getItem(LOG_HEIGHT_KEY)); } catch (_) {}
  if (Number.isFinite(height) && height >= MIN_LOG_HEIGHT) view.style.height = `${Math.round(height)}px`;
  // The grip sets an inline height in pixels, which is saved; a resize of the window or a phone
  // width (fixed height, no grip) saves nothing.
  const phone = window.matchMedia('(max-width: 640px)');
  new ResizeObserver(() => {
    const chosen = parseFloat(view.style.height);
    if (phone.matches || !(chosen >= MIN_LOG_HEIGHT)) return;
    try { localStorage.setItem(LOG_HEIGHT_KEY, String(Math.round(chosen))); } catch (_) {}
  }).observe(view);
}

function selectLog(name) {
  logName = name;
  for (const tab of document.querySelectorAll('.admin-log-tabs [data-log]')) tab.setAttribute('aria-selected', String(tab.dataset.log === name));
  $('log-download').href = `/api/admin/logs/${name}/download`;
  $('log-view').textContent = '';
  refreshLog();
}

let passwordLogin = null;
function resetPassword(login) {
  passwordLogin = login;
  $('password-title').textContent = `Reset the password of ${login}`;
  $('reset-password').value = '';
  showError('password-error', null);
  $('password-dialog').showModal();
}

function showAuthNote() {
  const note = authNote(me?.authMode);
  $('accounts-auth').hidden = !note;
  if (!note) return;
  $('accounts-auth-title').textContent = note.title;
  $('accounts-auth-option').textContent = note.option;
  $('accounts-auth-text').textContent = note.text;
}

// A hidden password field is disabled too, so that it is neither required nor sent.
function applyCreateAccountForm() {
  const form = createAccountForm(me?.authMode, $('new-also-password').checked);
  $('new-login-hint').hidden = !form.loginHint;
  $('new-password-choice').hidden = !form.passwordChoice;
  $('new-password-field').hidden = !form.passwordField;
  $('new-password').disabled = !form.passwordField;
  $('new-password').required = form.passwordField;
}

function init() {
  initAbout();
  fetch('/auth/me', {cache: 'no-store'}).then(async response => {
    if (!response.ok) return;
    me = await response.json();
    setIdentityVia(me.via);
    $('account-name').textContent = me.displayName ? `${me.displayName} (${me.login})` : me.login;
    $('auth-off-warning').hidden = me.authMode !== 'off';
    showAuthNote();
    // An identity given by the authenticating front end logs out there (--logout-url); without that URL there is no button.
    $('logout').hidden = me.authMode === 'off' || (me.via === 'proxy' && !me.logoutUrl);
    if (adminTabs.active() === 'accounts') refreshAccounts();
  });
  $('logout').addEventListener('click', async () => {
    try { await fetch('/auth/logout', {method: 'POST'}); } finally { location.assign(me?.via === 'proxy' && me.logoutUrl ? me.logoutUrl : '/login.html'); }
  });
  $('select-all').addEventListener('change', event => {
    // Read the header once: updating a row must not feed back into the value applied to the next ones.
    applySelectAll(selected, selectableLogins(), event.target.checked);
    for (const box of $('sessions-body').querySelectorAll('input[type=checkbox]:not(:disabled)')) box.checked = selected.has(box.dataset.login);
    updateSelection();
  });
  $('delete-selected').addEventListener('click', () => deleteSessions([...selected].sort()));
  $('show-create-account').addEventListener('click', () => {
    $('create-account').reset();
    applyCreateAccountForm();
    showError('create-account-error', null);
    $('create-account-dialog').showModal();
  });
  $('new-also-password').addEventListener('change', applyCreateAccountForm);
  $('create-account-cancel').addEventListener('click', () => $('create-account-dialog').close());
  $('create-account').addEventListener('submit', async event => {
    event.preventDefault();
    const login = $('new-login').value.trim();
    try {
      const body = createAccountBody(me?.authMode, {login, role: $('new-role').value, password: $('new-password').value, alsoPassword: $('new-also-password').checked});
      await api('/users', {method: 'POST', body});
      $('create-account').reset();
      $('create-account-dialog').close();
      await refreshAccounts();
    } catch (error) { showError('create-account-error', error); }
  });
  $('session-runner-cancel').addEventListener('click', () => $('session-runner-dialog').close());
  $('session-runner-form').addEventListener('submit', async event => {
    event.preventDefault();
    try {
      const login = runnerLogin;
      const put = body => api(`/sessions/${encodeURIComponent(login)}/runner`, {method: 'PUT', body});
      const runner = $('session-runner-select').value || null;
      let answer;
      try { answer = await put({runner}); }
      catch (error) {
        if (!error.body?.confirm) throw error;
        if (!await confirmDialog('Change runner', sessionMoveText(login, error.body.confirm), [], 'Change runner')) return;
        answer = await put({runner, discardDisks: true});
      }
      $('session-runner-dialog').close();
      showError('sessions-error', answer.warnings?.length ? new Error(`These switches could not be started again: ${answer.warnings.join('; ')}`) : null);
      adminTabs.refreshNow();
    } catch (error) { showError('session-runner-error', error); }
  });
  $('password-cancel').addEventListener('click', () => $('password-dialog').close());
  $('password-form').addEventListener('submit', async event => {
    event.preventDefault();
    try {
      await api(`/users/${encodeURIComponent(passwordLogin)}/password`, {method: 'POST', body: {password: $('reset-password').value}});
      $('reset-password').value = '';
      $('password-dialog').close();
    } catch (error) { showError('password-error', error); }
  });
  for (const tab of document.querySelectorAll('.admin-log-tabs [data-log]')) tab.addEventListener('click', () => selectLog(tab.dataset.log));
  restoreLogHeight();
}

const refreshServer = createServerPanel({api, cell, elements: {body: $('server-options-body'), files: $('server-files-body'),
  status: $('server-status'), error: $('server-error')}});

// The refresh of each tab's panel; a tab never refreshes while it is hidden (admin-tabs.js).
const adminTabs = createAdminTabs({
  bar: $('admin-tabs'),
  refresh: {sessions: refreshSessions, accounts: options => refreshAccounts(options), runners: refreshRunners, websocket: refreshConnections, logs: options => refreshLog(options),
    server: refreshServer},
  badgeData: {sessions: () => api('/sessions'), accounts: () => api('/users'), runners: () => api('/runners'), websocket: () => api('/connections')},
  isBusy: () => document.querySelector('dialog[open]') !== null
});
init();
