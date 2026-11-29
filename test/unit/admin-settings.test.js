'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const express = require('express');
const {createAdminSettings} = require('../../server/admin-settings');
const {serverSpec, parseServerArguments} = require('../../server/options');
const {createAuth} = require('../../server/auth');
const {createAdminRouter} = require('../../server/routes/admin');

const root = path.join(__dirname, '..', '..');
const spec = serverSpec(root);
const KEY = 'a'.repeat(32);
const NEXT_KEY = 'b'.repeat(32);

function setup(t, argv = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qw-settings-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const settings = parseServerArguments(['--runtime', dir, '--users', path.join(dir, 'users.json'), '--logs', path.join(dir, 'logs'), ...argv], {root});
  const graces = [];
  const admin = createAdminSettings({root, spec, settings, localRunner: true, apply: {runnerGrace: seconds => graces.push(seconds)}});
  const row = flag => admin.list().options.find(option => option.flag === flag);
  return {dir, settings, admin, graces, row};
}

test('every option has a very short comment; units where they matter; three options may change', () => {
  for (const option of spec.options) {
    assert.ok(option.summary && option.summary.length <= 60, `${option.flag} has a very short comment`);
  }
  const units = Object.fromEntries(spec.options.filter(option => option.unit).map(option => [option.flag, option.unit]));
  assert.deepEqual(units, {'--session-hours': 'hours', '--runner-grace': 'seconds'});
  assert.deepEqual(spec.options.filter(option => option.hot).map(option => option.flag), ['--session-hours', '--runner-grace', '--logout-url']);
});

test('each option is listed with its value, default and origin', t => {
  const {admin, row} = setup(t, ['--runner-grace', '0', '--no-auth']);
  assert.deepEqual(admin.list().options.map(option => option.flag), spec.options.map(option => option.flag));
  assert.deepEqual([row('--runner-grace').value, row('--runner-grace').defaultValue, row('--runner-grace').source], ['0', '300', 'command line']);
  assert.deepEqual([row('--session-hours').value, row('--session-hours').source, row('--session-hours').editable], ['12', 'default', true]);
  assert.deepEqual([row('--auth').value, row('--auth').source], ['off', 'command line'], '--no-auth sets the value of --auth');
  assert.deepEqual([row('--listen').editable, row('--listen').input], [false, undefined]);
  assert.equal(row('--users').missing, true);
  assert.equal(row('--logout-url').input, '');
});

test('a change is checked like the command line and applies at once', t => {
  const {admin, settings, graces, row} = setup(t);
  assert.deepEqual(admin.set('--runner-grace', '60'), {option: '--runner-grace', from: '300', to: '60'});
  assert.deepEqual([settings.runnerGrace, graces, row('--runner-grace').source], [60, [60], 'Server tab']);
  admin.set('--session-hours', '1.5');
  assert.equal(settings.sessionHours, 1.5);
  for (const [flag, value] of [['--runner-grace', '-1'], ['--runner-grace', '86401'], ['--runner-grace', ''], ['--session-hours', '0'], ['--session-hours', '2161'], ['--logout-url', 'ftp://x']]) {
    assert.throws(() => admin.set(flag, value), /Invalid value/, `${flag} ${value}`);
  }
  assert.deepEqual([settings.runnerGrace, settings.sessionHours, graces], [60, 1.5, [60]], 'a refused value changes nothing');
  admin.set('--logout-url', 'https://qw.example/bye');
  assert.equal(settings.logoutUrl, 'https://qw.example/bye');
  admin.set('--logout-url', '');
  assert.deepEqual([settings.logoutUrl, row('--logout-url').value], [null, 'unset']);
  for (const option of spec.options.filter(item => !item.hot)) {
    assert.throws(() => admin.set(option.flag, '1'), error => error.status === 409, option.flag);
  }
  assert.throws(() => admin.set('--nope', '1'), error => error.status === 404);
});

test('the derived files are listed without any content', t => {
  const {dir, admin} = setup(t);
  fs.writeFileSync(path.join(dir, 'bindings.json'), 'secret-content');
  const {files} = admin.list();
  assert.deepEqual(files.map(file => file.path), [path.join(dir, 'bindings.json'), path.join(dir, 'local-runner.token'),
    path.join(root, 'config.json'), path.join(dir, 'logs', 'admin.log'), path.join(dir, 'logs', 'users.log')]);
  assert.deepEqual([files[0].missing, files[1].missing], [false, true]);
  assert.doesNotMatch(JSON.stringify(admin.list()), /secret-content/);
});

function cookieLifetime(auth) {
  const cookies = [];
  const routes = {};
  auth.register({post: (url, ...handlers) => { routes[url] = handlers.at(-1); }, get() {}});
  return async (login, password) => {
    await routes['/auth/login']({body: {login, password}, secure: false}, {append: (_name, value) => cookies.push(value), set() {}, json() {}, status() { return this; }});
    return Number(/Max-Age=(\d+)/.exec(cookies.at(-1))[1]);
  };
}

test('a new login lifetime applies to the next cookie', async t => {
  const {settings, admin} = setup(t);
  const {createAccount} = require('../../server/auth/users-store');
  await createAccount(settings.usersFile, {login: 'alice', password: 'password-1', role: 'admin'});
  const login = cookieLifetime(createAuth({settings}));
  assert.equal(await login('alice', 'password-1'), 12 * 3600);
  admin.set('--session-hours', '2');
  assert.equal(await login('alice', 'password-1'), 2 * 3600);
});

test('the proxy keys are replaced only when the file holds the key of the request', t => {
  const {dir} = setup(t);
  const file = path.join(dir, 'proxy.key');
  const write = (...keys) => fs.writeFileSync(file, `${keys.join('\n')}\n`, {mode: 0o600});
  write(KEY);
  const settings = parseServerArguments(['--auth', 'proxy', '--proxy-key-file', file, '--users', path.join(dir, 'users.json')], {root});
  const auth = createAuth({settings});
  const accepts = key => {
    const socket = {request: {headers: {'x-proxy-key': key, 'x-remote-user': 'alice'}}, data: {}};
    let refused;
    auth.socketMiddleware(socket, error => { refused = error; });
    return !refused;
  };
  write(NEXT_KEY);
  assert.throws(() => auth.reloadProxyKeys({'x-proxy-key': KEY}), /Keys unchanged/);
  assert.deepEqual([accepts(KEY), accepts(NEXT_KEY)], [true, false]);
  write(KEY, NEXT_KEY);
  assert.deepEqual(auth.reloadProxyKeys({'x-proxy-key': KEY}), {keys: 2});
  assert.deepEqual([accepts(KEY), accepts(NEXT_KEY)], [true, true]);
  assert.throws(() => createAuth({settings: setup(t).settings}).reloadProxyKeys({}), /no proxy key/);
});

test('/api/admin/settings is for admins only; each change is audited with the old and new value', async t => {
  const {settings, admin} = setup(t);
  const auth = createAuth({settings});
  const entries = [];
  const app = express();
  app.use((req, _res, next) => { req.user = {login: 'u', role: req.get('X-Test-Role')}; next(); });
  app.use(express.json());
  app.use('/api/admin', createAdminRouter({manager: {list: () => []}, auth, disconnectUser() {}, browsers: () => 0, connections: () => ({}),
    logDir: settings.logDir, port: 0, serverSettings: admin,
    audit: {record: (_login, action, target, result) => entries.push([action, {...target}, result === 'ok' ? 'ok' : 'error'])}}));
  const server = await new Promise(resolve => { const s = http.createServer(app).listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => server.close());
  const call = async (method, url, role, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/admin${url}`,
      {method, headers: {'X-Test-Role': role, 'Content-Type': 'application/json'}, ...(body ? {body: JSON.stringify(body)} : {})});
    return {status: response.status, body: await response.json()};
  };
  for (const [method, url] of [['GET', '/settings'], ['PATCH', '/settings'], ['POST', '/settings/proxy-key/reload']]) {
    assert.equal((await call(method, url, 'student', method === 'GET' ? undefined : {})).status, 403, `${method} ${url}`);
  }
  assert.equal((await call('GET', '/settings', 'admin')).body.options.length, spec.options.length);
  assert.equal((await call('PATCH', '/settings', 'admin', {option: '--runner-grace', value: 60})).status, 400);
  assert.equal((await call('PATCH', '/settings', 'admin', {option: '--runner-grace', value: '60'})).status, 200);
  assert.equal((await call('PATCH', '/settings', 'admin', {option: '--listen', value: '80'})).status, 409);
  assert.equal((await call('POST', '/settings/proxy-key/reload', 'admin')).status, 409);
  assert.deepEqual(entries, [['set-option', {option: '--runner-grace', to: '60', from: '300'}, 'ok'],
    ['set-option', {option: '--listen', to: '80'}, 'error'], ['reload-proxy-key', {}, 'error']]);
});

test('admin.html has the Server panel and no paths list in the other tabs', () => {
  const html = fs.readFileSync(path.join(root, 'public', 'admin.html'), 'utf8');
  for (const id of ['panel-server', 'server-options-body', 'server-files-body', 'server-status', 'server-error']) assert.match(html, new RegExp(`id="${id}"`), id);
  assert.doesNotMatch(html, /class="admin-paths"/);
});
