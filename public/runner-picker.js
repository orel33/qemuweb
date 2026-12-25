// The "Runner:" select of the header, next to Engine (PRN01, PRN02): Automatic, My runner, Server local
// and Server pool. Like the Engine select it is frozen, with its reason as a tooltip, while a host is
// running or busy (also while observing, under an administrator's control or with the runner offline,
// which is also written next to it). Hidden while there is nothing to choose and nothing wrong. A choice
// that moves a session with nodes is confirmed first: the working disks are lost. The server checks
// every choice (/api/session-runner).
import {jsonRequest, requestJson} from './api.js';
import {canWrite, controllingAdmin, observing} from './observe.js';
import {machines} from './state.js';
import {hostsInUse} from './engine-select.js';
import {confirmAction} from './nodes.js';
import {showStatusError} from './workspace.js';

const REFRESH_MS = 10000;
export const RUNNER_FROZEN_REASON = 'Stop all hosts to change the runner';
const PROBLEMS = {offline: 'offline', 'not ready': 'not ready', paused: 'paused', 'no engine': 'no engine'};

const problemText = state => PROBLEMS[state] || (state.startsWith('full') ? 'full' : state);

// What the header shows from the answer of /api/session-runner: {hidden: true} or
// {hidden: false, value, disabled, reason, title, offline, options: [{value, text, disabled}]}.
// inUse: a host is running or busy; observing: an observed session; controlledBy: the admin controlling
// the owner's session, or null.
export function runnerPickerState(view, {inUse = false, observing: observed = false, controlledBy = null} = {}) {
  if (!view) return {hidden: true};
  const options = Array.isArray(view.options) ? view.options : [];
  const mine = options.find(option => option.mine) || null;
  const local = options.find(option => option.id === 'local') || null;
  const offline = !!view.placed && view.runner?.online === false;
  // With no runner of one's own and at most one shared runner there is nothing to choose.
  if (!mine && options.length <= 1 && view.choice === null && !offline) return {hidden: true};
  const choice = (text, option) => ({value: option.id, text: option.state === 'available' ? text : `${text} (${problemText(option.state)})`,
    disabled: option.state !== 'available'});
  const items = [{value: '', text: 'Automatic', disabled: false}];
  if (mine) items.push(choice('My runner', mine));
  if (local) items.push(choice('Server local', local));
  items.push({value: 'pool', text: 'Server pool', disabled: false});
  const value = view.choice || '';
  // Another shared runner, chosen by an administrator.
  if (!items.some(item => item.value === value)) {
    const chosen = options.find(option => option.id === value);
    items.push(chosen ? choice(chosen.name, chosen) : {value, text: 'Chosen runner (unavailable)', disabled: true});
  }
  let reason = '';
  if (observed) reason = 'The runner of the observed session (read-only)';
  else if (controlledBy) reason = `${controlledBy} controls your session`;
  else if (offline) reason = 'The runner of this session is offline: it cannot be changed until it comes back';
  else if (inUse) reason = RUNNER_FROZEN_REASON;
  const where = view.placed ? `Running on: ${view.runner?.mine ? 'my runner' : `the server (${view.runner?.name})`}` : 'The runner of this session';
  return {hidden: false, value, disabled: !!reason, reason, title: reason || where, offline, options: items};
}

// The confirmation of a move, from the `confirm` of the server's answer.
export function runnerMoveText({runner, mine}) {
  return `Move this session to ${mine ? 'my runner' : `the runner ${runner}`}?\n\nHosts, switches, cables, startup scripts, settings and positions are kept. `
    + 'The working disks of the hosts and the captures are lost: every host starts again from its base image.';
}

const picker = document.getElementById('runner-picker');
const select = document.getElementById('session-runner');
const text = document.getElementById('session-runner-text');
let view = null;
let shown = '';
let pending = null;
// A change is being asked: the select stays disabled until it is answered.
let changing = false;

// Shows the state of the select from the last view and the hosts of the page.
export function updateRunnerPicker() {
  if (!picker || changing) return;
  const state = runnerPickerState(view, {inUse: hostsInUse(machines.values()), observing,
    controlledBy: observing || canWrite() ? null : controllingAdmin()});
  // The select is rebuilt only when it changes, so that an open list is not closed by an update.
  const signature = JSON.stringify(state);
  if (signature === shown) return;
  shown = signature;
  picker.hidden = state.hidden;
  if (state.hidden) return;
  select.replaceChildren(...state.options.map(item => Object.assign(new Option(item.text, item.value), {disabled: item.disabled})));
  select.value = state.value;
  select.disabled = state.disabled;
  for (const element of [select, picker]) element.title = state.title;
  text.hidden = !state.offline;
  text.textContent = state.offline ? 'runner offline' : '';
  text.dataset.offline = String(state.offline);
}

export function refreshRunnerPicker() {
  pending ||= requestJson('/api/session-runner', {cache: 'no-store'}, 'Runner unavailable')
    .then(answer => { view = answer; updateRunnerPicker(); }, error => console.error('Cannot read the runner of the session:', error))
    .finally(() => { pending = null; });
  return pending;
}

// Asks for the choice; a session that would move is asked for a confirmation first. Returns the answer,
// or null when the move is not confirmed.
async function chooseRunner(runner) {
  const put = body => requestJson('/api/session-runner', jsonRequest('PUT', body), 'Cannot change the runner');
  try { return await put({runner}); }
  catch (error) {
    if (!error.body?.confirm) throw error;
    if (!await confirmAction('Change runner', runnerMoveText(error.body.confirm), 'Change runner')) return null;
    return put({runner, discardDisks: true});
  }
}

export function initRunnerPicker() {
  select.addEventListener('change', async () => {
    changing = true;
    select.disabled = true;
    try {
      const answer = await chooseRunner(select.value || null);
      if (answer) view = answer;
      if (answer?.warnings?.length) showStatusError(`These switches could not be started again: ${answer.warnings.join('; ')}`);
    } catch (error) { showStatusError(`Cannot change the runner: ${error.message}`); }
    finally {
      changing = false;
      shown = '';
      updateRunnerPicker();
      refreshRunnerPicker();
    }
  });
  refreshRunnerPicker();
  // A runner that comes, goes or fills up sends no event to the page.
  setInterval(() => { if (!document.hidden) refreshRunnerPicker(); }, REFRESH_MS);
}
