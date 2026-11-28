'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {adminPaths} = require('../../server/admin-paths');
const {defaultSettings} = require('../../server/options');

const root = path.join(__dirname, '..', '..');

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qw-paths-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return {dir, settings: {...defaultSettings(root), runtime: dir, usersFile: path.join(dir, 'users.json'),
    runnersFile: path.join(dir, 'runners.json'), logDir: path.join(dir, 'logs')}};
}

const files = list => list.map(entry => entry.path);

test('each tab lists the files and directories set by the server options', t => {
  const {dir, settings} = setup(t);
  const paths = adminPaths({root, settings, localRunner: true});
  assert.deepEqual(Object.keys(paths), ['sessions', 'accounts', 'runners', 'logs']);
  assert.deepEqual(files(paths.sessions), [dir, path.join(dir, 'bindings.json')]);
  assert.deepEqual(files(paths.accounts), [path.join(dir, 'users.json')]);
  assert.deepEqual(files(paths.runners), [path.join(dir, 'runners.json'), path.join(root, 'config.json'), path.join(dir, 'local-runner.token')]);
  assert.deepEqual(files(paths.logs), [path.join(dir, 'logs'), path.join(dir, 'logs', 'admin.log'), path.join(dir, 'logs', 'users.log')]);
});

test('missing says whether the file exists now; no content is given', t => {
  const {dir, settings} = setup(t);
  const users = () => adminPaths({root, settings, localRunner: false}).accounts[0];
  assert.equal(users().missing, true);
  fs.writeFileSync(path.join(dir, 'users.json'), 'secret-content');
  assert.equal(users().missing, false);
  assert.doesNotMatch(JSON.stringify(adminPaths({root, settings, localRunner: false})), /secret-content/);
});

test('the proxy key file is listed with --auth proxy only, the token file with --local-runner only', t => {
  const {dir, settings} = setup(t);
  const key = path.join(dir, 'proxy.key');
  const proxy = adminPaths({root, settings: {...settings, authMode: 'proxy', proxyKeyFile: key}, localRunner: false});
  assert.deepEqual(files(proxy.accounts), [path.join(dir, 'users.json'), key]);
  assert.equal(proxy.runners.length, 2);
  assert.equal(adminPaths({root, settings: {...settings, proxyKeyFile: key}, localRunner: false}).accounts.length, 1);
});

test('admin.html has a paths list in the Sessions, Accounts, Runners and Logs panels', () => {
  const html = fs.readFileSync(path.join(root, 'public', 'admin.html'), 'utf8');
  for (const tab of ['sessions', 'accounts', 'runners', 'logs']) {
    assert.match(html, new RegExp(`<section id="panel-${tab}"(?:(?!</section>)[\\s\\S])*<dl class="admin-paths" id="paths-${tab}"`), tab);
  }
});
