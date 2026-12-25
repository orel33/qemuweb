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
const constants = picker.slice(picker.indexOf('const REFRESH_MS'), picker.indexOf('// What the header shows')).replace(/^export /gm, '');
const {runnerPickerState, runnerMoveText} = load(picker, ['runnerPickerState', 'runnerMoveText'], constants);
const {myRunnerView} = load(moduleSource('my-runner'), ['myRunnerView'], 'const time = iso => iso; const gigabytes = () => "8.0 GB";');
const plain = value => JSON.parse(JSON.stringify(value));

const local = {id: 'local', name: 'local', mine: false, sessions: 1, maxSessions: null, state: 'available'};
const mine = {id: 'r-00000001', name: 'pc', mine: true, sessions: 0, maxSessions: null, state: 'available'};

const items = state => plain(state.options).map(item => [item.value, item.text, item.disabled]);

test('the header shows nothing while there is nothing to choose', () => {
  assert.equal(runnerPickerState({placed: false, choice: null, options: [local]}).hidden, true);
  assert.equal(runnerPickerState({placed: true, choice: null, options: [local], runner: {name: 'local', mine: false, online: true}}).hidden, true);
  assert.equal(runnerPickerState(null).hidden, true);
});

test('Automatic, My runner, Server local and Server pool, each greyed with its state', () => {
  assert.deepEqual(items(runnerPickerState({placed: false, choice: null, options: [local, mine]})), [['', 'Automatic', false],
    ['r-00000001', 'My runner', false], ['local', 'Server local', false], ['pool', 'Server pool', false]]);
  const away = runnerPickerState({placed: false, choice: null, options: [{...local, state: 'full (1/1)'}, {...mine, state: 'offline'}]});
  assert.deepEqual(items(away).slice(1, 3), [['r-00000001', 'My runner (offline)', true], ['local', 'Server local (full)', true]]);
  // Without a local or a personal runner, no entry for them; other shared runners are only in the pool.
  const shared = id => ({id, name: `salle ${id}`, mine: false, sessions: 0, maxSessions: null, state: 'available'});
  assert.deepEqual(items(runnerPickerState({placed: false, choice: null, options: [shared('r-1'), shared('r-2')]})),
    [['', 'Automatic', false], ['pool', 'Server pool', false]]);
});

test('a runner chosen by the administrator is shown', () => {
  const room = {id: 'r-00000002', name: 'salle-1', mine: false, sessions: 0, maxSessions: null, state: 'available'};
  const state = runnerPickerState({placed: false, choice: room.id, options: [local, room]});
  assert.deepEqual([state.value, items(state).at(-1)], [room.id, [room.id, 'salle-1', false]]);
  const gone = runnerPickerState({placed: false, choice: 'r-00000009', options: [local, mine]});
  assert.deepEqual(items(gone).at(-1), ['r-00000009', 'Chosen runner (unavailable)', true]);
});

test('frozen like the Engine select: a running or busy host, an observation, a controlling admin, an offline runner', () => {
  const view = {placed: true, choice: null, options: [local, mine], runner: {name: 'pc', mine: true, online: true}};
  const free = runnerPickerState(view);
  assert.deepEqual([free.disabled, free.reason, free.title, free.offline], [false, '', 'Running on: my runner', false]);
  const busy = runnerPickerState(view, {inUse: true});
  assert.deepEqual([busy.disabled, busy.title], [true, 'Stop all hosts to change the runner']);
  assert.match(runnerPickerState(view, {observing: true}).reason, /observed session/);
  assert.equal(runnerPickerState(view, {controlledBy: 'root'}).reason, 'root controls your session');
  const offline = runnerPickerState({...view, options: [local], runner: {name: 'local', mine: false, online: false}});
  assert.deepEqual([offline.hidden, offline.disabled, offline.offline], [false, true, true]);
  assert.match(offline.reason, /offline/);
});

test('the confirmation of a move says what is kept and what is lost', () => {
  assert.match(runnerMoveText({runner: 'pc', mine: true}), /to my runner\?/);
  assert.match(runnerMoveText({runner: 'local', mine: false}), /to the runner local\?[^]*cables, startup scripts[^]*working disks[^]*are lost/);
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
  const {sessionRunnerOptions, sessionRunnerLabel, sessionMoveText} = load(source, ['sessionRunnerOptions', 'sessionRunnerLabel', 'sessionMoveText']);
  assert.match(sessionMoveText('toto', {runner: 'pc'}), /session of toto to the runner pc\?[^]*are lost/);
  const shown = plain(sessionRunnerOptions({choice: null, options: [local, {...mine, state: 'paused'}]}));
  assert.deepEqual(shown.options.map(item => [item.value, !!item.disabled]), [['', false], ['pool', false], ['local', false], ['r-00000001', true]]);
  assert.match(shown.options[3].text, /personal.*paused/);
  assert.equal(sessionRunnerLabel({placed: false, runnerChoice: 'pool'}).text, 'not placed (chosen: shared runners)');
});
