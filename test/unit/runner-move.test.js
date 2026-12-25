// Moving a session that has nodes to another runner (PRN01): its configuration is kept, its working disks
// are not, the old copy is deleted, and anything failing leaves it where it was. Real runner services and
// protocol over in-memory streams; no emulator, VDE switch or server is started.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const express = require('express');
const {once} = require('node:events');
const {duplexPair} = require('node:stream');
const {createRunnerService, serveConnection} = require('../../runner');
const {Connection} = require('../../common/runner-protocol');
const {RunnerClient} = require('../../server/runner-client');
const {RunnerRegistry} = require('../../server/runner-registry');
const {SessionManager} = require('../../server/session-manager');
const {createSessionRunnerRouter} = require('../../server/routes/my-runner');
const {createAdminRouter} = require('../../server/routes/admin');
const {root, commands} = require('./runner-pair');

const HOST = 'h-00000001';
const SWITCH = 's-00000001';

const quiet = t => { for (const method of ['log', 'warn', 'error']) t.mock.method(console, method, () => {}); };

// A project root that is the repository's, with base images of its own: `images` are the ones installed.
function projectRoot(directory, images) {
  fs.mkdirSync(path.join(directory, 'images'), {recursive: true});
  for (const name of fs.readdirSync(root)) if (name !== 'images') fs.symlinkSync(path.join(root, name), path.join(directory, name));
  for (const image of images) fs.writeFileSync(path.join(directory, 'images', `${image}.raw`), 'image');
  return directory;
}

async function addRunner(t, dir, registry, id, {ownerLogin = null, images = ['alpine'], registeredAt = 0} = {}) {
  const runtimeRoot = path.join(dir, `runtime-${id}`);
  fs.mkdirSync(runtimeRoot);
  const machine = projectRoot(path.join(dir, `root-${id}`), images);
  const service = createRunnerService({commands, root: machine, runtimeRoot, configPath: path.join(machine, 'config.json')});
  const [controlSide, runnerSide] = duplexPair();
  const client = new RunnerClient(new Connection(controlSide));
  const entry = registry.add({id, client, name: id, ownerLogin, registeredAt});
  const online = once(registry, 'online');
  serveConnection(new Connection(runnerSide), service);
  await online;
  t.after(async () => { await service.shutdown(); client.close(); });
  return {id, entry, client, service, runtimeRoot, directory: sessionId => path.join(runtimeRoot, 'sessions', sessionId)};
}

// Two runners, toto's session on `local` with a switch, a host connected to it with a startup script, a
// setting, a position and a working disk.
async function setup(t, {targetImages = ['alpine']} = {}) {
  quiet(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qw-move-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const registry = new RunnerRegistry();
  const manager = new SessionManager({registry, graceSeconds: 60});
  const local = await addRunner(t, dir, registry, 'local', {registeredAt: 1});
  const far = await addRunner(t, dir, registry, 'r-000000aa', {registeredAt: 2, images: targetImages});
  const workspace = manager.open('toto');
  await manager.setRunnerChoice(workspace, 'local');
  await manager.place(workspace);
  const {runner, session} = workspace;
  await runner.request('switch.create', {id: SWITCH, name: 'sw1', autostart: false});
  await runner.request('host.create', {body: {id: HOST, name: 'web', imageId: 'alpine', settings: {memory: 768},
    interfaces: [SWITCH]}});
  const host = path.join(local.directory(session.id), HOST);
  fs.mkdirSync(path.join(host, 'startup'), {recursive: true});
  fs.writeFileSync(path.join(host, 'startup', 'start.sh'), '#!/bin/sh\necho moved\n');
  fs.writeFileSync(path.join(host, 'disk.qcow2'), 'changes');
  await runner.request('layout.set', {nodeId: HOST, x: 40, y: 50});
  return {dir, registry, manager, local, far, workspace};
}

// Replaces client.request for some commands: `answers[command](args, sessionId, request)`.
function intercept(client, answers) {
  const request = client.request.bind(client);
  client.request = (command, args = {}, sessionId = null) => (Object.hasOwn(answers, command)
    ? answers[command](args, sessionId, () => request(command, args, sessionId)) : request(command, args, sessionId));
}

const confirmation = error => error.status === 409 && !!error.details?.confirm;
const snapshot = async workspace => ({nodes: (await workspace.runner.request('nodes.list')).map(node => [node.id, node.hostname, node.imageId,
  node.settings?.memory, node.networkInterfaces?.map(nic => [nic.switchId, nic.port, nic.mac])]),
  layout: await workspace.runner.request('layout.get')});

// The session is where it was: same runner, binding, files and nodes, nothing on the other runner.
function unmoved({manager, local, far, workspace}) {
  const {session} = workspace;
  assert.equal(session.runnerId, 'local');
  assert.equal(manager.bindings.get(session.id).runnerId, 'local');
  assert.ok(fs.existsSync(path.join(local.directory(session.id), HOST, 'disk.qcow2')));
  assert.equal(fs.existsSync(far.directory(session.id)), false);
  assert.equal(session.archiveBusy, false);
}

test('a move keeps the configuration under the same session ID, recreates the disks and deletes the old copy', async t => {
  const fleet = await setup(t);
  const {manager, local, far, workspace} = fleet;
  const {session} = workspace;
  const before = await snapshot(workspace);
  const moved = [], events = [];
  manager.on('moved', (_workspace, from) => moved.push(from));
  for (const name of ['nodes-changed', 'graphic-layout']) workspace.runner.events.on(name, () => events.push(name));
  await assert.rejects(manager.setRunnerChoice(workspace, 'r-000000aa'), error => confirmation(error)
    && error.details.confirm.runner === 'r-000000aa' && /working disks/.test(error.message));
  unmoved(fleet);
  assert.equal(session.runnerChoice, 'local', 'an unconfirmed choice is not kept');

  assert.deepEqual(await manager.setRunnerChoice(workspace, 'r-000000aa', {discardDisks: true}), {choice: 'r-000000aa', moved: true, warnings: []});
  assert.equal(session.runnerId, 'r-000000aa');
  assert.equal(session.runnerChoice, 'r-000000aa');
  assert.equal(manager.bindings.get(session.id).runnerId, 'r-000000aa');
  assert.equal(manager.available(workspace), true, 'the same handle, on the new runner');
  assert.deepEqual(await snapshot(workspace), before);
  const host = path.join(far.directory(session.id), HOST);
  assert.equal(fs.readFileSync(path.join(host, 'startup', 'start.sh'), 'utf8'), '#!/bin/sh\necho moved\n');
  assert.equal(fs.existsSync(path.join(host, 'disk.qcow2')), false, 'the working disk starts again from the base image');
  assert.equal(fs.existsSync(local.directory(session.id)), false, 'the old copy is deleted');
  assert.equal(JSON.parse(fs.readFileSync(path.join(far.directory(session.id), 'meta.json'), 'utf8')).owner, 'toto');
  assert.deepEqual(moved, ['local']);
  assert.ok(events.includes('nodes-changed') && events.includes('graphic-layout'), 'the pages are told');
});

test('the new runner must have the engine and the image of every host, which are listed', async t => {
  const fleet = await setup(t, {targetImages: []});
  const {manager, far, workspace} = fleet;
  await assert.rejects(manager.setRunnerChoice(workspace, 'r-000000aa', {discardDisks: true}), error => error.status === 409
    && /web: no QEMU image of alpine/.test(error.message) && error.details.hosts.length === 1 && error.details.hosts[0].id === HOST);
  unmoved(fleet);
  far.entry.capabilities.engines = ['vbox'];
  await assert.rejects(manager.setRunnerChoice(workspace, 'r-000000aa', {discardDisks: true}), error => error.status === 409 && /no QEMU/.test(error.message));
  unmoved(fleet);
});

for (const command of ['session.create', 'archive.import']) {
  test(`a failure of ${command} on the new runner leaves the session where it was`, async t => {
    const fleet = await setup(t);
    const {manager, far, workspace} = fleet;
    const before = await snapshot(workspace);
    intercept(far.client, {[command]: () => Promise.reject(new Error('disk full'))});
    await assert.rejects(manager.setRunnerChoice(workspace, 'r-000000aa', {discardDisks: true}),
      error => error.status === 409 && /not moved.*disk full/.test(error.message));
    unmoved(fleet);
    assert.deepEqual(await snapshot(workspace), before);
    assert.equal(far.service.hello().sessions.length, 0, 'no half-made copy');
  });
}

test('an old runner that cannot delete the moved session does at its next hello', async t => {
  const {manager, local, workspace} = await setup(t);
  const {session} = workspace;
  let refuse = true;
  intercept(local.client, {'session.delete': (_args, _id, request) => (refuse ? Promise.reject(Object.assign(new Error('gone'), {status: 503})) : request())});
  await manager.setRunnerChoice(workspace, 'r-000000aa', {discardDisks: true});
  assert.equal(session.runnerId, 'r-000000aa');
  assert.ok(fs.existsSync(local.directory(session.id)));
  refuse = false;
  manager.resync(local.entry, local.service.hello());
  for (let i = 0; i < 100 && fs.existsSync(local.directory(session.id)); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(fs.existsSync(local.directory(session.id)), false);
  assert.equal(session.runnerId, 'r-000000aa');
});

test('a host running or busy freezes the choice; a switch that was running is started again on the new runner', async t => {
  const fleet = await setup(t);
  const {manager, local, far, workspace} = fleet;
  let hostsInUse = true;
  intercept(local.client, {
    'session.settings': async (_args, _id, request) => ({...await request(), hostsInUse}),
    'nodes.list': async (_args, _id, request) => (await request()).map(node => (node.kind === 'switch' ? {...node, running: true} : node))
  });
  const started = [];
  intercept(far.client, {'node.start': args => { started.push(args.nodeId); return Promise.reject(new Error('no VDE')); }});
  for (const choice of ['r-000000aa', 'pool', null]) {
    await assert.rejects(manager.setRunnerChoice(workspace, choice, {discardDisks: true}), error => error.status === 409 && /Stop all hosts/.test(error.message));
  }
  unmoved(fleet);
  hostsInUse = false;
  const result = await manager.setRunnerChoice(workspace, 'r-000000aa', {discardDisks: true});
  assert.deepEqual(started, [SWITCH]);
  assert.deepEqual(result.warnings, ['sw1: no VDE']);
});

test('with its runner offline the configuration cannot be reached: nothing changes', async t => {
  const fleet = await setup(t);
  const {manager, local, far, workspace} = fleet;
  local.client.close();
  await assert.rejects(manager.setRunnerChoice(workspace, 'r-000000aa', {discardDisks: true}),
    error => error.status === 409 && /offline.*configuration/.test(error.message));
  assert.equal(workspace.session.runnerId, 'local');
  assert.equal(fs.existsSync(far.directory(workspace.session.id)), false);
});

test('a session moves only when its runner does not satisfy the choice', async t => {
  const fleet = await setup(t);
  const {dir, registry, manager, workspace} = fleet;
  for (const choice of ['pool', null, 'local']) assert.deepEqual(await manager.setRunnerChoice(workspace, choice), {choice}, String(choice));
  unmoved(fleet);
  await addRunner(t, dir, registry, 'r-000000bb', {ownerLogin: 'toto'});
  await assert.rejects(manager.setRunnerChoice(workspace, null), confirmation, 'Automatic goes to the own runner');
  await manager.setRunnerChoice(workspace, null, {discardDisks: true});
  assert.equal(workspace.session.runnerId, 'r-000000bb');
  await manager.setRunnerChoice(workspace, null);
  assert.equal(workspace.session.runnerId, 'r-000000bb');
  await manager.setRunnerChoice(workspace, 'pool', {discardDisks: true});
  assert.equal(workspace.session.runnerId, 'local', 'the pool leaves the own runner, for the earliest registered one');
});

test('routes: the user and the administrator confirm a move; another user\'s runner stays out of reach', async t => {
  const {dir, registry, manager, workspace} = await setup(t);
  await addRunner(t, dir, registry, 'r-000000cc', {ownerLogin: 'tutu'});
  const userLog = [], audit = [];
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const login = req.get('X-Test-Login') || 'toto';
    req.user = {login, role: login === 'boss' ? 'admin' : 'student'};
    next();
  });
  app.use('/api/session-runner', createSessionRunnerRouter({manager, userLog: {record: (...entry) => userLog.push(entry)}}));
  const auth = {usersFile: '/nonexistent', requireAdmin: (req, res, next) => (req.user.role === 'admin' ? next() : res.status(403).json({error: 'Administrator role required.'}))};
  app.use('/api/admin', createAdminRouter({manager, auth, audit: {record: (...entry) => audit.push(entry)}}));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const put = async (url, body, headers = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${url}`, {method: 'PUT',
      headers: {'Content-Type': 'application/json', ...headers}, body: JSON.stringify(body)});
    return {status: response.status, body: await response.json()};
  };

  assert.equal((await put('/api/session-runner', {runner: 'r-000000cc', discardDisks: true})).status, 404);
  assert.equal((await put('/api/session-runner', {runner: 'local', discardDisks: 'yes'})).status, 400);
  userLog.length = 0;
  const asked = await put('/api/session-runner', {runner: 'r-000000aa'});
  assert.deepEqual([asked.status, asked.body.confirm], [409, {runner: 'r-000000aa', mine: false}]);
  assert.equal(userLog.length, 0, 'a question is not a failed action');
  const done = await put('/api/session-runner', {runner: 'r-000000aa', discardDisks: true});
  assert.deepEqual([done.status, done.body.choice, done.body.warnings], [200, 'r-000000aa', []]);
  assert.equal(workspace.session.runnerId, 'r-000000aa');

  const boss = {'X-Test-Login': 'boss'};
  const url = '/api/admin/sessions/toto/runner';
  assert.equal((await put(url, {runner: 'local'})).status, 403, 'a student');
  assert.equal((await put(url, {runner: 'local'}, boss)).body.confirm.runner, 'local');
  assert.equal(audit.length, 0);
  assert.equal((await put(url, {runner: 'local', discardDisks: true}, boss)).body.moved, true);
  assert.equal(workspace.session.runnerId, 'local');
  assert.deepEqual(audit.map(entry => [entry[0], entry[1], entry[3]]), [['boss', 'set-session-runner', 'ok']]);
});
