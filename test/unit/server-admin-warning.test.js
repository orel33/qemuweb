// The startup warning when nobody can open /admin (server/startup-checks.js, checkUsers).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {checkUsers} = require('../../server/startup-checks');
const {writeUsers} = require('../../server/auth/users-store');

const student = {login: 'alice', role: 'student'};
const admin = {login: 'root', role: 'admin'};
const disabledAdmin = {...admin, disabled: true};

// What checkUsers prints for a users file holding `users` (no file when null).
function report(t, authMode, users) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qw-adm-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  const settings = {authMode, usersFile: path.join(directory, 'users.json'), logoutUrl: '/bye'};
  if (authMode === 'proxy') {
    settings.proxyKeyFile = path.join(directory, 'proxy-key');
    fs.writeFileSync(settings.proxyKeyFile, `${'k'.repeat(64)}\n`, {mode: 0o600});
  }
  if (users) writeUsers(settings.usersFile, users);
  const log = t.mock.method(console, 'log', () => {});
  try {
    checkUsers(settings);
    return log.mock.calls.map(call => call.arguments.join(' ')).join('\n');
  } finally { log.mock.restore(); }
}

const WARNING = /No administrator account in .*users\.json: nobody can open \/admin\./;

test('password mode: accounts but no enabled admin are reported', t => {
  assert.match(report(t, 'password', [student]), WARNING);
  assert.match(report(t, 'password', [student, disabledAdmin]), WARNING);
  assert.doesNotMatch(report(t, 'password', [student, admin]), WARNING);
});

test('password mode, no account: only the "no user account" warning', t => {
  for (const users of [null, []]) {
    const text = report(t, 'password', users);
    assert.match(text, /No user account in /);
    assert.doesNotMatch(text, WARNING);
  }
});

test('proxy mode: reported too, also with no account', t => {
  const empty = report(t, 'proxy', null);
  assert.match(empty, /every identity from the authenticating front end is a student/);
  assert.match(empty, WARNING);
  assert.match(empty, /--role admin --no-password/);
  assert.match(report(t, 'proxy', [student, disabledAdmin]), WARNING);
  assert.doesNotMatch(report(t, 'proxy', [admin]), WARNING);
});

test('--no-auth: no warning, /admin is open', t => {
  assert.doesNotMatch(report(t, 'off', [student]), WARNING);
  assert.doesNotMatch(report(t, 'off', null), WARNING);
});
