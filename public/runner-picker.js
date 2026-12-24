// The runner of the session, next to the Engine select of the header (PRN01, PRN02): a select while
// the session is empty (Automatic, the server, a shared runner, my runner), else where it runs
// ("Running on: my runner" or "the server") and "runner offline". Hidden while there is nothing to
// choose and nothing wrong. The server checks every choice (/api/session-runner).
import {jsonRequest, requestJson} from './api.js';
import {observing} from './observe.js';
import {showStatusError} from './workspace.js';

const REFRESH_MS = 10000;
const MOVE_HINT = 'To change the runner: save the session (ZIP), Reset it, choose the runner, then load the ZIP.';
const PROBLEMS = {offline: 'offline', 'not ready': 'not ready', paused: 'paused', 'no engine': 'no engine'};

const problemText = state => PROBLEMS[state] || (state.startsWith('full') ? 'full' : state);
const loadText = ({sessions, maxSessions}) => (maxSessions ? `${sessions}/${maxSessions} sessions` : `${sessions} session${sessions === 1 ? '' : 's'}`);

// What the header shows from the answer of /api/session-runner: {hidden}, {mode: 'text', text, title, offline}
// or {mode: 'select', value, options: [{value, text, disabled}], title}. readOnly: an observed session.
export function runnerPickerState(view, {readOnly = false} = {}) {
  if (!view) return {hidden: true};
  const options = Array.isArray(view.options) ? view.options : [];
  const mine = options.find(option => option.mine) || null;
  const shared = options.filter(option => !option.mine);
  // With no runner of one's own and at most one shared runner there is nothing to choose.
  const choosing = !!mine || shared.length > 1 || view.choice !== null;
  if (view.placed) {
    const offline = view.runner?.online === false;
    if (!choosing && !offline) return {hidden: true};
    const where = view.runner?.mine ? 'my runner' : `the server (${view.runner?.name})`;
    return {hidden: false, mode: 'text', text: offline ? `${where}: runner offline` : where, title: MOVE_HINT, offline};
  }
  if (!choosing) return {hidden: true};
  if (readOnly) {
    const chosen = options.find(option => option.id === view.choice);
    const text = view.choice === null ? 'automatic' : view.choice === 'pool' ? 'the server' : chosen?.name || 'unavailable';
    return {hidden: false, mode: 'text', text, title: 'The runner chosen for the observed session', offline: false};
  }
  const items = [{value: '', text: mine ? 'Automatic (my runner first)' : 'Automatic', disabled: false}];
  if (mine) {
    items.push({value: mine.id, text: mine.state === 'available' ? 'My runner' : `My runner (${problemText(mine.state)})`, disabled: mine.state !== 'available'},
      {value: 'pool', text: 'The server', disabled: false});
  }
  for (const option of shared) items.push({value: option.id, text: `${option.name} (${loadText(option)})`, disabled: false});
  const value = view.choice || '';
  if (!items.some(item => item.value === value)) items.push({value, text: 'Chosen runner (unavailable)', disabled: true});
  return {hidden: false, mode: 'select', value, options: items, title: 'The runner of this session, chosen while it is empty'};
}

const picker = document.getElementById('runner-picker');
const select = document.getElementById('session-runner');
const text = document.getElementById('session-runner-text');
let shown = '';
let pending = null;

function show(view) {
  const state = runnerPickerState(view, {readOnly: observing});
  // The select is rebuilt only when it changes, so that an open list is not closed by an update.
  const signature = JSON.stringify(state);
  if (signature === shown) return;
  shown = signature;
  picker.hidden = state.hidden;
  if (state.hidden) return;
  picker.title = state.title;
  select.hidden = state.mode !== 'select';
  text.hidden = state.mode !== 'text';
  if (state.mode === 'text') {
    text.textContent = state.text;
    text.dataset.offline = String(state.offline);
    return;
  }
  select.replaceChildren(...state.options.map(item => Object.assign(new Option(item.text, item.value), {disabled: item.disabled})));
  select.value = state.value;
}

export function refreshRunnerPicker() {
  pending ||= requestJson('/api/session-runner', {cache: 'no-store'}, 'Runner unavailable')
    .then(show, error => console.error('Cannot read the runner of the session:', error))
    .finally(() => { pending = null; });
  return pending;
}

export function initRunnerPicker() {
  select.addEventListener('change', async () => {
    try {
      const runner = select.value || null;
      const view = await requestJson('/api/session-runner', jsonRequest('PUT', {runner}), 'Cannot change the runner');
      shown = '';
      show(view);
    } catch (error) {
      showStatusError(`Cannot change the runner: ${error.message}`);
      shown = '';
      refreshRunnerPicker();
    }
  });
  refreshRunnerPicker();
  // A runner that comes, goes or fills up sends no event to the page.
  setInterval(() => { if (!document.hidden) refreshRunnerPicker(); }, REFRESH_MS);
}
