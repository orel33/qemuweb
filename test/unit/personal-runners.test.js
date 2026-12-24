// Personal runners (PRN01): "My runner" routes and rights, the registration with an owner, the limits
// and the stored daily counter, and the schema of runners.json.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const express = require('express');
const {EventEmitter} = require('node:events');
const {RunnerRegistry} = require('../../server/runner-registry');
const {createRunnerStore, parseRunners} = require('../../server/runner-store');
const {createRegistrationTokens} = require('../../server/runner-registration');
const {createPersonalRunners, unreachableReason, DAILY_TOKENS} = require('../../server/personal-runners');
const {createMyRunnerRouter} = require('../../server/routes/my-runner');
const {createRegisterRouter} = require('../../server/routes/runner-register');

const PUBLIC = {'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'qemuweb.example.org'};
const fakeClient = () => Object.assign(new EventEmitter(), {close() { this.emit('close', null); }});

function fakeManager(registry) {
  const dropped = [], forgotten = [];
  return {registry, dropped, forgotten, sessionsOf: () => 0, graceLeft: () => null,
    dropRunnerSessions(id, reason) { dropped.push([id, reason]); return 0; },
    forgetRunnerChoice(id) { forgotten.push(id); }};
}

// The routes as serve.js mounts them; the caller is given by the X-Test-Login header.
async function setup(t, {now = () => new Date('2026-12-24T10:00:00Z'), allowed} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qw-mine-'));
  const file = path.join(dir, 'runners.json');
  const registry = new RunnerRegistry();
  const store = createRunnerStore(file, {now});
  const tokens = createRegistrationTokens();
  const manager = fakeManager(registry);
  const personal = createPersonalRunners({manager, store, tokens});
  const events = [];
  const userLog = {record: (user, event, target, result) => events.push({user, event, target, result: result instanceof Error ? 'error' : result})};
  const admin = [];
  const app = express();
  app.set('trust proxy', true);
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = {login: req.get('X-Test-Login') || 'toto', role: 'student'};
    if (req.get('X-Observe')) req.observed = {};
    next();
  });
  app.use('/api/runner/register', createRegisterRouter({tokens, store, userLog, allowed, audit: {record: (...entry) => admin.push(entry)}}));
  app.use('/api/my-runner', createMyRunnerRouter({personal, userLog, trustProxy: true}));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); server.closeAllConnections(); fs.rmSync(dir, {recursive: true, force: true}); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, url, {body, login = 'toto', headers = PUBLIC} = {}) => {
    const response = await fetch(base + url, {method, headers: {'Content-Type': 'application/json', 'X-Test-Login': login, ...headers}, body: body === undefined ? undefined : JSON.stringify(body)});
    return {status: response.status, body: await response.json()};
  };
  // A user creates a token and a machine registers with it.
  const register = async (login, name = `${login}-pc`) => {
    const created = await call('POST', '/api/my-runner/token', {login});
    assert.equal(created.status, 200, created.body.error);
    return call('POST', '/api/runner/register', {body: {token: created.body.token, name}});
  };
  return {file, registry, store, tokens, manager, personal, events, admin, call, register};
}

test('a user creates a token, shown once with its command, and the registered runner is theirs', async t => {
  const {call, store, events, admin, registry} = await setup(t);
  const empty = (await call('GET', '/api/my-runner')).body;
  assert.deepEqual([empty.available, empty.runner, empty.token, empty.limits], [true, null, null, {perDay: DAILY_TOKENS, usedToday: 0, lifetimeMinutes: 15}]);
  const created = await call('POST', '/api/my-runner/token');
  assert.equal(created.status, 200);
  assert.equal(created.body.command, `./scripts/runner.sh register --url https://qemuweb.example.org --token ${created.body.token}`);
  const pending = (await call('GET', '/api/my-runner')).body;
  assert.ok(pending.token.expiresAt && !JSON.stringify(pending).includes(created.body.token), 'the secret is not shown again');
  const registered = await call('POST', '/api/runner/register', {body: {token: created.body.token, name: 'pc'}});
  assert.equal(registered.status, 200);
  assert.equal(store.get(registered.body.runnerId).ownerLogin, 'toto');
  assert.equal(store.ownedBy('toto').id, registered.body.runnerId);
  assert.equal(admin.length, 0, 'a personal registration is a user event');
  assert.deepEqual(events.map(item => [item.user, item.event]), [['toto', 'create-runner-token'], ['toto', 'register-runner']]);
  assert.ok(!JSON.stringify(events).includes(created.body.token) && !JSON.stringify(events).includes(registered.body.authToken));
  const client = fakeClient();
  registry.add({id: registered.body.runnerId, client, name: 'pc', ownerLogin: 'toto', address: '10.0.0.7'});
  client.emit('hello', {engines: ['qemu'], runtimeRoot: '/tmp/x', pid: 3});
  const mine = (await call('GET', '/api/my-runner')).body.runner;
  assert.deepEqual([mine.state, mine.engines, mine.name], ['online', ['qemu'], 'pc']);
  for (const key of ['address', 'directory', 'pid', 'owner']) assert.ok(!(key in mine), key);
});

test('each user sees, cancels and revokes only their own runner', async t => {
  const {call, register, store, manager, registry} = await setup(t);
  const toto = (await register('toto')).body.runnerId;
  const client = fakeClient();
  registry.add({id: toto, client, name: 'pc', ownerLogin: 'toto'});
  assert.equal((await call('GET', '/api/my-runner', {login: 'tutu'})).body.runner, null);
  assert.equal((await call('DELETE', '/api/my-runner', {login: 'tutu'})).status, 404);
  assert.equal((await call('DELETE', '/api/my-runner/token', {login: 'tutu'})).status, 404);
  assert.ok(store.get(toto));
  assert.equal((await call('DELETE', '/api/my-runner')).status, 200);
  assert.equal(store.get(toto), null, 'forgotten');
  assert.equal(registry.get(toto), null, 'disconnected');
  assert.deepEqual(manager.dropped, [[toto, 'runner lost']]);
  assert.deepEqual(manager.forgotten, [toto]);
});

test('one runner per user, one pending token per user, and a token never crosses accounts', async t => {
  const {call, register, store, tokens} = await setup(t);
  const first = (await call('POST', '/api/my-runner/token')).body.token;
  const second = (await call('POST', '/api/my-runner/token')).body.token;
  assert.equal(tokens.pending().length, 1, 'a new token replaces the pending one');
  assert.equal((await call('POST', '/api/runner/register', {body: {token: first}})).status, 403);
  // Whoever presents it, the runner belongs to the account that created the token.
  const done = await call('POST', '/api/runner/register', {login: 'tutu', body: {token: second}});
  assert.equal(store.get(done.body.runnerId).ownerLogin, 'toto');
  assert.equal((await call('POST', '/api/my-runner/token')).status, 409, 'already has a runner');
  assert.equal((await register('tutu')).status, 200, 'another user has their own');
  // A token made before the runner existed does not add a second one.
  const late = tokens.create({minutes: 15, by: 'toto', ownerLogin: 'toto'});
  assert.equal((await call('POST', '/api/runner/register', {body: {token: late.token}})).status, 409);
});

test('the registration is refused once the account is no longer allowed', async t => {
  const {call, store} = await setup(t, {allowed: login => login !== 'toto'});
  const {token} = (await call('POST', '/api/my-runner/token')).body;
  assert.equal((await call('POST', '/api/runner/register', {body: {token}})).status, 403);
  assert.equal(store.count(), 0);
});

test('the daily limit is stored: a restart does not reset it, a new day does', async t => {
  let day = '2026-12-24';
  const now = () => new Date(`${day}T10:00:00Z`);
  const {call, file} = await setup(t, {now});
  for (let index = 0; index < DAILY_TOKENS; index++) assert.equal((await call('POST', '/api/my-runner/token')).status, 200);
  assert.equal((await call('POST', '/api/my-runner/token')).status, 429);
  assert.equal((await call('POST', '/api/my-runner/token', {login: 'tutu'})).status, 200, 'counted per user');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).personalTokenCreations.toto, {day, count: DAILY_TOKENS});
  assert.equal(createRunnerStore(file, {now}).creationsToday('toto'), DAILY_TOKENS);
  day = '2026-12-25';
  assert.equal((await call('POST', '/api/my-runner/token')).status, 200);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).personalTokenCreations), ['toto'], 'past days are dropped');
});

test('no token without an address another machine can use, and no write through an observation', async t => {
  const {call} = await setup(t);
  const local = (await call('GET', '/api/my-runner', {headers: {}})).body;
  assert.equal(local.available, false);
  assert.match(local.reason, /127\.0\.0\.1/);
  assert.equal((await call('POST', '/api/my-runner/token', {headers: {}})).status, 409);
  assert.equal((await call('POST', '/api/my-runner/token', {headers: {...PUBLIC, 'X-Observe': 'tutu'}})).status, 403);
  assert.equal(unreachableReason('https://qemuweb.example.org'), null);
  for (const origin of ['http://localhost:3002', 'http://[::1]:3002', '<server URL>']) assert.ok(unreachableReason(origin), origin);
});

test('removing an account forgets its runner and its pending token', async t => {
  const {call, register, store, tokens, personal} = await setup(t);
  const {runnerId} = (await register('toto')).body;
  await call('POST', '/api/my-runner/token', {login: 'tutu'});
  assert.equal(personal.removeAccount('toto'), runnerId);
  assert.equal(personal.removeAccount('tutu'), null);
  assert.deepEqual([store.count(), tokens.pending().length], [0, 0]);
});

test('runners.json: ownerLogin and personalTokenCreations are validated', () => {
  const hash = 'a'.repeat(64);
  const file = extra => JSON.stringify({schemaVersion: 3, runners: [{id: 'r-00000001', name: 'a', tokenHash: hash, ...extra}]});
  assert.equal(parseRunners(file({ownerLogin: 'toto'}))[0].ownerLogin, 'toto');
  assert.throws(() => parseRunners(file({ownerLogin: 'no spaces'})), /invalid ownerLogin/);
  assert.throws(() => parseRunners('{"schemaVersion":3,"runners":[{"id":"local","name":"local","ownerLogin":"toto"}]}'), /invalid ownerLogin/);
  assert.throws(() => parseRunners('{"schemaVersion":3,"runners":[],"personalTokenCreations":{"toto":{"day":"x","count":1}}}'), /personalTokenCreations/);
});

test('removing an account from /admin removes its runner first, so an offline one does not block the removal', async t => {
  const {registry, store, tokens, manager, personal} = await setup(t);
  const {createAdminRouter} = require('../../server/routes/admin');
  const users = path.join(path.dirname(store.file), 'users.json');
  await require('../../server/auth/users-store').createAccount(users, {login: 'toto', password: 'a-password', role: 'student'});
  const {record} = store.add({name: 'pc', ownerLogin: 'toto'});
  const sessions = new Set(['toto']);
  Object.assign(manager, {get: login => (sessions.has(login) ? {} : null), remove: async login => sessions.delete(login),
    dropRunnerSessions: () => { sessions.delete('toto'); return 1; }});
  const audit = [];
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = {login: 'boss', role: 'admin'}; next(); });
  app.use('/api/admin', createAdminRouter({manager: Object.assign(manager, {registry}), personal, disconnectUser: () => {},
    auth: {usersFile: users, requireAdmin: (_req, _res, next) => next()}, audit: {record: (...entry) => audit.push(entry)}, runnerStore: store, runnerTokens: tokens}));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/users/toto`, {method: 'DELETE'});
  assert.deepEqual(await response.json(), {login: 'toto', removed: true, sessionDeleted: true});
  assert.equal(store.get(record.id), null);
  assert.equal(audit[0][2].runnerId, record.id);
});
