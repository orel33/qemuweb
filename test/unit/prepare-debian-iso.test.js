'use strict';

// The netinst ISO of debian13-legacy: its point release is read from SHA512SUMS or from the source
// directory, never written in the script. The pure functions of scripts/prepare/lib/debian-iso.sh,
// then the --sources step of the real script in a temporary root with a curl stub: no network.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');

const PREPARE = path.join(__dirname, '..', '..', 'scripts', 'prepare');
const LIB = path.join(PREPARE, 'lib', 'debian-iso.sh');
const iso = version => `debian-${version}-amd64-netinst.iso`;
const sha512 = text => crypto.createHash('sha512').update(text).digest('hex');
const line = name => `${sha512(name)}  ${name}\n`; // every fake ISO contains its own name
const OTHERS = line('debian-edu-13.8.0-amd64-netinst.iso') + line('debian-mac-13.8.0-amd64-netinst.iso');

function withDir(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qemuweb-debian-iso-'));
  try { body(dir); } finally { fs.rmSync(dir, {recursive: true, force: true}); }
}

function call(...args) {
  const result = spawnSync('bash', ['-c', 'set -euo pipefail; source "$0"; "$@"', LIB, ...args], {encoding: 'utf8'});
  return {status: result.status, out: result.stdout, err: result.stderr};
}

function fromSums(text) {
  let result;
  withDir(dir => {
    fs.writeFileSync(path.join(dir, 'SHA512SUMS'), text);
    result = call('netinst_from_sums', path.join(dir, 'SHA512SUMS'), '13');
  });
  return result;
}

test('SHA512SUMS names the netinst ISO, not its variants', () => {
  const result = fromSums(OTHERS + line(iso('13.8.0')));
  assert.equal(result.status, 0, result.err);
  assert.equal(result.out, `${iso('13.8.0')}\n`);
});

test('SHA512SUMS without a Debian 13 entry is refused', () => {
  for (const text of [OTHERS, line(iso('14.0.0')), '']) {
    const result = fromSums(text);
    assert.equal(result.status, 1);
    assert.equal(result.out, '');
    assert.match(result.err, /lists no debian-13\.x amd64 netinst ISO/);
  }
});

test('SHA512SUMS with two entries is refused', () => {
  const result = fromSums(line(iso('13.7.0')) + line(iso('13.8.0')));
  assert.equal(result.status, 1);
  assert.equal(result.out, '');
  assert.match(result.err, /lists several .*13\.7\.0.*13\.8\.0/);
});

test('the newest local ISO by version is chosen', () => {
  withDir(dir => {
    assert.equal(call('local_netinst', dir, '13').status, 1);
    for (const name of [iso('13.9.0'), iso('13.10.0'), iso('14.0.0'), 'debian-edu-13.11.0-amd64-netinst.iso']) fs.writeFileSync(path.join(dir, name), name);
    const result = call('local_netinst', dir, '13');
    assert.equal(result.status, 0, result.err);
    assert.equal(result.out, `${iso('13.10.0')}\n`);
    assert.match(result.err, /using the newest, debian-13\.10\.0-/);
  });
});

// --sources of the real script. The curl stub serves $SERVER/<name> and logs the names; SERVER empty: no network.
function withRoot(body) {
  withDir(root => {
    fs.cpSync(PREPARE, path.join(root, 'scripts', 'prepare'), {recursive: true});
    const server = path.join(root, 'server'), bin = path.join(root, 'bin'), source = path.join(root, 'sources', 'debian13-legacy');
    for (const dir of [server, bin, source]) fs.mkdirSync(dir, {recursive: true});
    const log = path.join(root, 'curl.log');
    fs.writeFileSync(path.join(bin, 'curl'), `#!/usr/bin/env bash
while (( $# )); do case "$1" in http*) url="$1" ;; -o) out="$2"; shift ;; esac; shift; done
echo "\${url##*/}" >> '${log}'
[[ -n "$SERVER" ]] && cp "$SERVER/\${url##*/}" "$out"
`, {mode: 0o755});
    const sources = (online = true) => {
      fs.rmSync(log, {force: true});
      const env = {...process.env, PATH: `${bin}:${process.env.PATH}`, SERVER: online ? server : '', http_proxy: '', https_proxy: '', HTTP_PROXY: '', HTTPS_PROXY: ''};
      const result = spawnSync('bash', [path.join(root, 'scripts', 'prepare', 'debian13-legacy.sh'), '--sources'], {encoding: 'utf8', env});
      const fetched = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
      return {status: result.status, err: result.stderr, fetched};
    };
    const write = (dir, name, text = name) => fs.writeFileSync(path.join(dir, name), text);
    body({server, source, sources, write});
  });
}

test('a first download takes the release named by a fresh SHA512SUMS', () => {
  withRoot(({server, source, sources, write}) => {
    write(server, iso('13.8.0'));
    write(server, 'SHA512SUMS', OTHERS + line(iso('13.8.0')));
    write(source, 'SHA512SUMS', line(iso('13.7.0'))); // left by an interrupted earlier run
    const result = sources();
    assert.equal(result.status, 0, result.err);
    assert.deepEqual(result.fetched, ['SHA512SUMS', iso('13.8.0')]);
    assert.equal(fs.readFileSync(path.join(source, iso('13.8.0')), 'utf8'), iso('13.8.0'));
  });
});

test('an ISO already there is used without network', () => {
  withRoot(({source, sources, write}) => {
    write(source, iso('13.7.0'));
    write(source, 'SHA512SUMS', line(iso('13.7.0')));
    const result = sources(false);
    assert.equal(result.status, 0, result.err);
    assert.deepEqual(result.fetched, []);
  });
});

test('a local ISO that SHA512SUMS does not list, or does not match, is refused', () => {
  withRoot(({source, sources, write}) => {
    write(source, iso('13.7.0'));
    write(source, 'SHA512SUMS', line(iso('13.8.0')));
    const unlisted = sources(false);
    assert.equal(unlisted.status, 1);
    assert.match(unlisted.err, /has no entry for debian-13\.7\.0-/);
    write(source, 'SHA512SUMS', line(iso('13.7.0')));
    write(source, iso('13.7.0'), 'damaged');
    assert.notEqual(sources(false).status, 0);
  });
});
