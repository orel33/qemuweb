// The runner of a session (PRN01): placement with personal runners and a choice, what a user is shown,
// the refusals, and the routes of the user (/api/session-runner) and of the administrator. Fake runners,
// no process.
const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');
const express = require('express');
const {EventEmitter} = require('node:events');
const {RunnerRegistry} = require('../../server/runner-registry');
const {SessionManager} = require('../../server/session-manager');
const {createSessionRunnerRouter} = require('../../server/routes/my-runner');
const {createAdminRouter} = require('../../server/routes/admin');

const quiet = t => { t.mock.method(console, 'warn', () => {}); t.mock.method(console, 'log', () => {}); t.mock.method(console, 'error', () => {}); };

// A fake runner saying hello; `nodes` are the node IDs it reports for every session and `busy` whether a
// host of it is running or busy.
function fakeRunner(registry, id, {ownerLogin = null, registeredAt = 0, paused = false, maxSessions = null, engines = ['qemu'], name = id} = {}) {
  const runner = {nodes: [], busy: false};
  // Like every RunnerClient, it has the map of its session handles, which the next client takes them from.
  const client = Object.assign(new EventEmitter(), {close() { this.emit('close', null); }, release() {}, sessions: new Map(),
    adopt(handle) { handle.client.sessions.delete(handle.sessionId); handle.client = this; this.sessions.set(handle.sessionId, handle); },
    request: async command => (command === 'nodes.ids' ? runner.nodes : command === 'session.settings' ? {engine: 'qemu', hostsInUse: runner.busy} : command === 'session.delete' ? {deleted: true} : {})});
  runner.client = client;
  runner.entry = registry.add({id, client, name, ownerLogin, registeredAt, paused, address: '10.1.2.3'});
  client.emit('hello', {engines, warnings: ['secret warning'], runtimeRoot: '/secret/path', limits: {maxSessions}});
  return runner;
}

function setup(t) {
  quiet(t);
  const registry = new RunnerRegistry();
  const manager = new SessionManager({registry});
  return {registry, manager};
}

const ids = view => view.options.map(option => option.id);

test('automatic placement: the own runner first, then the shared ones; never another user\'s', t => {
  const {registry} = setup(t);
  fakeRunner(registry, 'r-000000aa', {ownerLogin: 'tutu'});
  assert.throws(() => registry.pickRunner('toto'), error => error.status === 503, 'another user\'s runner is no candidate, even alone');
  const shared = fakeRunner(registry, 'local', {registeredAt: 1});
  assert.equal(registry.pickRunner('toto').id, 'local');
  const mine = fakeRunner(registry, 'r-000000bb', {ownerLogin: 'toto', registeredAt: 2});
  assert.equal(registry.pickRunner('toto', id => (id === 'r-000000bb' ? 3 : 0)).id, 'r-000000bb', 'mine first, whatever the loads');
  assert.equal(registry.pickRunner('tutu').id, 'r-000000aa');
  assert.equal(registry.pickRunner('titi').id, 'local');
  assert.equal(registry.pickRunner('toto', () => 0, {choice: 'pool'}).id, 'local', 'the pool leaves mine aside');
  mine.entry.paused = true;
  assert.equal(registry.pickRunner('toto').id, 'local', 'mine paused: the pool');
  mine.entry.paused = false;
  mine.client.close();
  assert.equal(registry.pickRunner('toto').id, 'local', 'mine offline: the pool');
  assert.ok(shared.entry);
});

test('the load compares a runner without a limit with a limited one (RUN04)', t => {
  const {registry} = setup(t);
  fakeRunner(registry, 'r-000000aa', {maxSessions: 10, registeredAt: 1});
  fakeRunner(registry, 'r-000000bb', {registeredAt: 2});
  const counts = {'r-000000aa': 9, 'r-000000bb': 1};
  assert.equal(registry.pickRunner('a', id => counts[id]).id, 'r-000000bb', '1 session is less than 9 of 10');
});

test('a chosen runner is that one or nothing, and only the shared or own ones can be chosen', t => {
  const {registry} = setup(t);
  fakeRunner(registry, 'local');
  const far = fakeRunner(registry, 'r-000000aa', {name: 'salle-1', maxSessions: 1});
  fakeRunner(registry, 'r-000000bb', {ownerLogin: 'tutu'});
  assert.equal(registry.pickRunner('toto', () => 0, {choice: 'r-000000aa'}).id, 'r-000000aa');
  assert.throws(() => registry.pickRunner('toto', () => 1, {choice: 'r-000000aa'}), error => error.status === 503 && /salle-1.*full/.test(error.message));
  far.entry.paused = true;
  assert.throws(() => registry.pickRunner('toto', () => 0, {choice: 'r-000000aa'}), /paused/);
  for (const choice of ['r-000000bb', 'r-000000ff']) {
    assert.throws(() => registry.pickRunner('toto', () => 0, {choice}), error => error.status === 404, choice);
  }
});

test('a user is shown a simplified list: usable shared runners, the local one and their own, nothing else', async t => {
  const {registry, manager} = setup(t);
  fakeRunner(registry, 'local', {paused: true});
  fakeRunner(registry, 'r-000000aa', {paused: true});
  fakeRunner(registry, 'r-000000bb', {ownerLogin: 'tutu'});
  fakeRunner(registry, 'r-000000cc', {ownerLogin: 'toto'}).client.close();
  const view = manager.runnerView(manager.open('toto'));
  assert.deepEqual([view.placed, view.choice, view.runner], [false, null, null]);
  assert.deepEqual(view.options, [{id: 'local', name: 'local', mine: false, sessions: 0, maxSessions: null, state: 'paused'},
    {id: 'r-000000cc', name: 'r-000000cc', mine: true, sessions: 0, maxSessions: null, state: 'offline'}]);
  assert.ok(!/10\.1\.2\.3|secret|tutu/.test(JSON.stringify(view)));
});

test('the choice is applied at placement and kept after a reset; a running host freezes it', async t => {
  const {registry, manager} = setup(t);
  fakeRunner(registry, 'local', {registeredAt: 1});
  const far = fakeRunner(registry, 'r-000000aa', {registeredAt: 2});
  const workspace = manager.open('toto');
  await manager.setRunnerChoice(workspace, 'r-000000aa');
  await manager.place(workspace);
  assert.equal(workspace.session.runnerId, 'r-000000aa');
  far.nodes = ['h-00000001'];
  far.busy = true;
  await assert.rejects(manager.setRunnerChoice(workspace, null), error => error.status === 409 && /Stop all hosts/.test(error.message));
  assert.equal(workspace.session.runnerChoice, 'r-000000aa');
  far.busy = false;
  // Stopped hosts do not freeze it; a shared runner satisfies Automatic, so the session stays.
  await manager.setRunnerChoice(workspace, null);
  assert.equal(workspace.session.runnerId, 'r-000000aa');
  await manager.setRunnerChoice(workspace, 'r-000000aa');
  far.nodes = [];
  await manager.reset(workspace);
  assert.equal(workspace.session.runnerChoice, 'r-000000aa', 'a Load resets first: the choice stays');
  await manager.place(workspace);
  assert.equal(workspace.session.runnerId, 'r-000000aa');
  // A placed session without any node is released and moves.
  await manager.setRunnerChoice(workspace, 'local');
  assert.equal(workspace.session.runnerId, null);
  await manager.place(workspace);
  assert.equal(workspace.session.runnerId, 'local');
});

test('a new session lands on the own runner; an existing one stays where it is', async t => {
  const {registry, manager} = setup(t);
  fakeRunner(registry, 'local');
  const toto = manager.open('toto');
  await manager.place(toto);
  fakeRunner(registry, 'r-000000aa', {ownerLogin: 'toto'});
  await manager.place(toto);
  assert.equal(toto.session.runnerId, 'local', 'an existing session does not move');
  await manager.reset(toto);
  await manager.place(toto);
  assert.equal(toto.session.runnerId, 'r-000000aa');
});

test('a revoked runner is no longer anybody\'s choice', async t => {
  const {registry, manager} = setup(t);
  fakeRunner(registry, 'local');
  const workspace = manager.open('toto');
  await manager.setRunnerChoice(workspace, 'local');
  manager.forgetRunnerChoice('local');
  assert.equal(workspace.session.runnerChoice, null);
});

// The routes, with the caller and the observed session given by headers.
async function serve(t, manager) {
  const events = [], audit = [];
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const login = req.get('X-Test-Login') || 'toto';
    req.user = {login, role: login === 'boss' ? 'admin' : 'student'};
    if (req.get('X-Observe')) req.observed = manager.get(req.get('X-Observe'));
    next();
  });
  app.use('/api/session-runner', createSessionRunnerRouter({manager, userLog: {record: (user, event) => events.push([user, event])}}));
  const auth = {usersFile: '/nonexistent', requireAdmin: (req, res, next) => (req.user.role === 'admin' ? next() : res.status(403).json({error: 'Administrator role required.'}))};
  app.use('/api/admin', createAdminRouter({manager, auth, audit: {record: (...entry) => audit.push(entry)}}));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const call = async (method, url, {body, headers = {}} = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${url}`, {method, headers: {'Content-Type': 'application/json', ...headers},
      body: body === undefined ? undefined : JSON.stringify(body)});
    return {status: response.status, body: await response.json()};
  };
  return {call, events, audit};
}

test('routes: a user chooses for their own session, never another user\'s runner, and not through an observation', async t => {
  const {registry, manager} = setup(t);
  fakeRunner(registry, 'local');
  fakeRunner(registry, 'r-000000bb', {ownerLogin: 'tutu'});
  const {call, events} = await serve(t, manager);
  const shown = await call('GET', '/api/session-runner');
  assert.deepEqual(ids(shown.body), ['local']);
  assert.equal((await call('PUT', '/api/session-runner', {body: {runner: 'local'}})).body.choice, 'local');
  assert.equal((await call('PUT', '/api/session-runner', {body: {runner: 'r-000000bb'}})).status, 404);
  assert.equal((await call('PUT', '/api/session-runner', {body: {runner: 'x'}})).status, 400);
  assert.equal((await call('PUT', '/api/session-runner', {body: {runner: null, login: 'tutu'}})).status, 400);
  assert.equal(manager.get('toto').session.runnerChoice, 'local');
  manager.open('tutu');
  assert.equal((await call('PUT', '/api/session-runner', {body: {runner: null}, headers: {'X-Test-Login': 'boss', 'X-Observe': 'tutu'}})).status, 403);
  assert.deepEqual(events.map(([user, event]) => [user, event]), [['toto', 'session-runner-chosen'], ['toto', 'session-runner-chosen']]);
});

test('routes: the administrator assigns any session without a running host, a personal runner only to its owner; students are refused', async t => {
  const {registry, manager} = setup(t);
  const local = fakeRunner(registry, 'local');
  fakeRunner(registry, 'r-000000bb', {ownerLogin: 'tutu'});
  const boss = {'X-Test-Login': 'boss'};
  const {call, audit} = await serve(t, manager);
  manager.open('toto');
  manager.open('tutu');
  const put = (login, runner, headers = boss) => call('PUT', `/api/admin/sessions/${login}/runner`, {body: {runner}, headers});
  assert.equal((await put('toto', 'local', {})).status, 403, 'a student');
  assert.equal((await put('toto', 'r-000000bb')).status, 404, 'tutu\'s runner is not for toto');
  assert.equal((await put('tutu', 'r-000000bb')).status, 200);
  assert.equal((await put('nobody', 'local')).status, 404);
  assert.deepEqual(ids((await call('GET', '/api/admin/sessions/tutu/runner', {headers: boss})).body), ['local', 'r-000000bb']);
  await manager.place(manager.get('toto'));
  local.nodes = ['h-00000001'];
  local.busy = true;
  const refused = await put('toto', null);
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /Stop all hosts/);
  assert.ok(audit.some(([admin, action, target, result]) => admin === 'boss' && action === 'set-session-runner' && target.login === 'tutu' && result === 'ok'));
});
