// The "My runner" dialog (PRN02), opened by the button next to the account name: the personal runner of
// the signed-in user (state, engines, memory), its registration token (shown once, with the command to
// run on the other machine), and revocation. Everything a runner announces is set with textContent.
import {jsonRequest, requestJson} from './api.js';
import {observing} from './observe.js';
import {confirmAction} from './nodes.js';
import {refreshRunnerPicker} from './runner-picker.js';

const REFRESH_MS = 5000;

const time = iso => new Date(iso).toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'});
const gigabytes = bytes => (Number.isFinite(bytes) ? `${(bytes / 2 ** 30).toFixed(1)} GB` : 'unknown memory');

// What the dialog shows from the answer of /api/my-runner:
// {lines, warnings, canCreate, createReason, pending, canRevoke}.
export function myRunnerView(data, {when = iso => new Date(iso).toLocaleString()} = {}) {
  const {runner, token, limits} = data;
  const lines = [];
  if (!runner) lines.push('You have no runner.');
  else {
    const state = runner.state === 'offline' ? `offline since ${runner.lastSeen ? when(runner.lastSeen) : 'an unknown date'}` : runner.state;
    lines.push(`${runner.name}: ${state}${runner.paused ? ', paused by an administrator (not used)' : ''}`);
    if (runner.state === 'online') {
      const engines = runner.engines.map(engine => (engine === 'vbox' ? 'VirtualBox' : 'QEMU')).join(', ') || 'no engine';
      lines.push(`${engines}${runner.engines.includes('qemu') && !runner.kvm ? ' (no KVM)' : ''} · ${runner.cpus ?? '?'} CPU · ${gigabytes(runner.memoryBytes)}`);
      lines.push(`Systems: ${runner.systems.join(', ') || 'none'}`);
    }
    if (runner.sessions) {
      lines.push(runner.graceLeft === null ? 'Your session is on this runner.' : `Your session is kept ${runner.graceLeft} s while the runner is away.`);
    }
  }
  const createReason = runner ? '' : !data.available ? data.reason : limits.usedToday >= limits.perDay ? `You have created ${limits.perDay} tokens today: try again tomorrow.` : '';
  return {lines, warnings: runner?.warnings || [], canCreate: !runner && !createReason, createReason,
    pending: !runner && token ? `A token is waiting until ${time(token.expiresAt)}. A new one replaces it.` : '', canRevoke: !!runner};
}

const element = id => document.getElementById(id);
const button = element('show-my-runner');
const dialog = element('my-runner-dialog');
let timer = null;

function showError(message) {
  element('my-runner-error').textContent = message;
  element('my-runner-error').hidden = !message;
}

function render(data) {
  const view = myRunnerView(data);
  element('my-runner-state').replaceChildren(...view.lines.map(line => Object.assign(document.createElement('p'), {textContent: line})));
  element('my-runner-warnings').replaceChildren(...view.warnings.map(warning => Object.assign(document.createElement('li'), {textContent: warning})));
  element('my-runner-create').hidden = !!data.runner;
  element('my-runner-create').disabled = !view.canCreate;
  element('my-runner-revoke').hidden = !view.canRevoke;
  element('my-runner-note').textContent = view.createReason || view.pending;
  if (data.runner) element('my-runner-token').hidden = true;
}

async function refresh() {
  try { render(await requestJson('/api/my-runner', {cache: 'no-store'}, 'Your runner is unavailable')); }
  catch (error) { showError(error.message); }
}

async function createToken() {
  showError('');
  try {
    const created = await requestJson('/api/my-runner/token', jsonRequest('POST', {}), 'Cannot create the token');
    element('my-runner-command').textContent = created.command;
    element('my-runner-expiry').textContent = `The token is shown only now and works once, until ${time(created.expiresAt)}.`;
    element('my-runner-token').hidden = false;
  } catch (error) { showError(error.message); }
  await refresh();
}

async function revoke() {
  showError('');
  if (!await confirmAction('Revoke my runner', 'Your runner is disconnected and forgotten. If your session is on it, the session is lost: save it first.', 'Revoke')) return;
  try { await requestJson('/api/my-runner', {method: 'DELETE'}, 'Cannot revoke your runner'); }
  catch (error) { showError(error.message); }
  await refresh();
  refreshRunnerPicker();
}

export function initMyRunner() {
  // Observing: the dialog is one's own, and the page shows another session.
  if (observing) return;
  button.hidden = false;
  button.addEventListener('click', () => {
    showError('');
    element('my-runner-token').hidden = true;
    element('my-runner-command').textContent = '';
    dialog.showModal();
    refresh();
    timer = setInterval(refresh, REFRESH_MS);
  });
  dialog.addEventListener('close', () => {
    clearInterval(timer);
    element('my-runner-command').textContent = '';
    refreshRunnerPicker();
  });
  element('my-runner-close').addEventListener('click', () => dialog.close());
  element('my-runner-create').addEventListener('click', createToken);
  element('my-runner-revoke').addEventListener('click', revoke);
}
