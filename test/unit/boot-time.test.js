'use strict';

// The boot time line of the Host Log (runner/console/boot-time.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const {startBootClock, watchBootTime} = require('../../runner/console/boot-time');

function host() {
  const node = {id: 'h1'};
  const lines = [];
  startBootClock(node);
  return {node, lines, watch: text => watchBootTime(node, text, (_, line) => lines.push(line))};
}

test('the first login prompt writes one boot time line, with its duration', () => {
  const {lines, watch} = host();
  assert.equal(watch('[  OK  ] Started getty\r\n'), null);
  const line = watch('Debian GNU/Linux 13 qemuweb ttyS0\r\n\r\nqemuweb login: ');
  assert.match(line, /^# Boot time: \d+\.\d s \(login prompt\)$/);
  assert.deepEqual(lines, [line]);
  assert.equal(watch('\r\nqemuweb login: '), null, 'once per boot');
  assert.equal(lines.length, 1);
});

test('a prompt split across two reads, and one in colour, are found', () => {
  const {lines, watch} = host();
  watch('Alpine Linux\r\nlocalhost lo');
  assert.equal(lines.length, 0);
  watch('gin: ');
  assert.equal(lines.length, 1);
  const other = host();
  other.watch('\x1b[1mqemuweb login:\x1b[0m ');
  assert.equal(other.lines.length, 1);
});

test('text that only contains the word login does not count, and a new clock reports again', () => {
  const {node, lines, watch} = host();
  watch('login: failed, please try again\r\n');
  watch('Last login: Tue Dec  1 10:00:00 on ttyS0\r\n$ ');
  assert.equal(lines.length, 0);
  watch('qemuweb login: ');
  assert.equal(lines.length, 1);
  startBootClock(node);
  watch('qemuweb login: ');
  assert.equal(lines.length, 2, 'a reboot starts a new clock');
});

test('a node without a clock (a switch) writes nothing', () => {
  const lines = [];
  assert.equal(watchBootTime({id: 's1'}, 'login: ', (_, line) => lines.push(line)), null);
  assert.deepEqual(lines, []);
});

test('the serial console and the lifecycle use it', () => {
  const fs = require('node:fs');
  assert.match(fs.readFileSync('runner/console/serial.js', 'utf8'), /if \(channel === 0\) watchBootTime\(node, text, appendLog\);/);
  assert.match(fs.readFileSync('runner/node-lifecycle.js', 'utf8'), /startBootClock\(node\);\n\s+if \(selectedEngine\.startsWith\('qemu'\)\) spawnQemu/);
});
