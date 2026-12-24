// The pure parts of the runner UI (PRN02): the header picker, the "My runner" dialog and the Runner
// dialog of /admin.
const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const {moduleSource, read, functionSource} = require('./web-ui-source');

// Evaluates top-level functions and constants of a module, without its imports and DOM code.
function load(source, names, prelude = '') {
  const context = {};
  vm.createContext(context);
  vm.runInContext(`${prelude}\n${names.map(name => functionSource(source, name)).join('\n')}\nthis.result = {${names.join(', ')}};`, context);
  return context.result;
}

const picker = moduleSource('runner-picker');
const constants = picker.slice(picker.indexOf('const MOVE_HINT'), picker.indexOf('// What the header shows'));
const {runnerPickerState} = load(picker, ['runnerPickerState'], constants);
const {myRunnerView} = load(moduleSource('my-runner'), ['myRunnerView'], 'const time = iso => iso; const gigabytes = () => "8.0 GB";');
const plain = value => JSON.parse(JSON.stringify(value));

const local = {id: 'local', name: 'local', mine: false, sessions: 1, maxSessions: null, state: 'available'};
const mine = {id: 'r-00000001', name: 'pc', mine: true, sessions: 0, maxSessions: null, state: 'available'};

test('the header shows nothing while there is nothing to choose', () => {
  assert.equal(runnerPickerState({placed: false, choice: null, options: [local]}).hidden, true);
  assert.equal(runnerPickerState({placed: true, choice: null, options: [local], runner: {name: 'local', mine: false, online: true}}).hidden, true);
  const offline = runnerPickerState({placed: true, choice: null, options: [], runner: {name: 'local', mine: false, online: false}});
  assert.deepEqual([offline.hidden, offline.text, offline.offline], [false, 'the server (local): runner offline', true]);
});

test('an empty session: automatic, my runner, the server and the shared runners', () => {
  const state = plain(runnerPickerState({placed: false, choice: null, options: [local, mine]}));
  assert.deepEqual(state.options.map(item => [item.value, item.text, item.disabled]), [['', 'Automatic (my runner first)', false],
    ['r-00000001', 'My runner', false], ['pool', 'The server', false], ['local', 'local (1 session)', false]]);
  const away = runnerPickerState({placed: false, choice: 'r-00000009', options: [local, {...mine, state: 'offline'}]});
  assert.equal(away.options[1].text, 'My runner (offline)');
  assert.equal(away.options[1].disabled, true);
  assert.equal(away.options.at(-1).text, 'Chosen runner (unavailable)');
  assert.equal(away.value, 'r-00000009');
});

test('a session with nodes says where it runs; an observed one is read only', () => {
  const view = {placed: true, choice: null, options: [local, mine], runner: {name: 'pc', mine: true, online: true}};
  assert.equal(runnerPickerState(view).text, 'my runner');
  assert.match(runnerPickerState(view).title, /save the session/);
  assert.equal(runnerPickerState({placed: false, choice: 'pool', options: [local, mine]}, {readOnly: true}).text, 'the server');
});

test('"My runner": no runner, a pending token, a runner online or offline', () => {
  const limits = {perDay: 5, usedToday: 1};
  const none = myRunnerView({available: true, runner: null, token: null, limits});
  assert.deepEqual([none.canCreate, none.canRevoke, none.pending], [true, false, '']);
  const blocked = myRunnerView({available: false, reason: 'no public address', runner: null, token: null, limits});
  assert.deepEqual([blocked.canCreate, blocked.createReason], [false, 'no public address']);
  assert.equal(myRunnerView({available: true, runner: null, token: null, limits: {perDay: 5, usedToday: 5}}).canCreate, false);
  assert.match(myRunnerView({available: true, runner: null, token: {expiresAt: '10:15'}, limits}).pending, /until 10:15/);
  const runner = {name: 'pc', state: 'offline', lastSeen: 'yesterday', sessions: 1, graceLeft: 40, warnings: ['w']};
  const offline = myRunnerView({available: true, runner, token: null, limits}, {when: value => value});
  assert.deepEqual(plain(offline.lines), ['pc: offline since yesterday', 'Your session is kept 40 s while the runner is away.']);
  assert.equal(offline.canRevoke, true);
});

test('the Runner dialog of /admin lists what may be chosen for that session', () => {
  const source = read('admin-sessions.js');
  const {sessionRunnerOptions, sessionRunnerLabel} = load(source, ['sessionRunnerOptions', 'sessionRunnerLabel']);
  const shown = plain(sessionRunnerOptions({choice: null, options: [local, {...mine, state: 'paused'}]}));
  assert.deepEqual(shown.options.map(item => [item.value, !!item.disabled]), [['', false], ['pool', false], ['local', false], ['r-00000001', true]]);
  assert.match(shown.options[3].text, /personal.*paused/);
  assert.equal(sessionRunnerLabel({placed: false, runnerChoice: 'pool'}).text, 'not placed (chosen: shared runners)');
});
