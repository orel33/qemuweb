'use strict';

// Hot cables of one guest system (hubport, runner/network/nic-wiring.js): two hosts and two VDE switches. h1 has
// one card, h2 one card on each switch. While both run, the card of h1 is unplugged and moved between the
// switches, a capture goes on across the changes, a switch process is killed and started again, and a card is
// pointed to a stopped switch. Throughout: no reboot, the same MAC, no pending restart.
// HOT_CABLES_PROFILE names the system (alpine: virtio cards; debian13-legacy: e1000 cards).
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {setTimeout: delay} = require('node:timers/promises');
const {createTestUsers, spawnServer, QemuWebClient} = require('./qemuweb-client');

const root = path.resolve(__dirname, '../..');
const supported = ['alpine', 'debian13-legacy'];
const profile = process.env.HOT_CABLES_PROFILE || '';
const engine = 'qemu';
const timeout = Number(process.env.GUEST_NETWORK_TIMEOUT_MS || 120000);
const CYCLES = 6;
const newId = prefix => `${prefix}-${crypto.randomBytes(4).toString('hex')}`;
// Each switch has its own subnet: h1 holds an address in both, h2 one on each of its cards.
const lanA = {id: newId('s'), name: `hot-a-${process.pid}`, h1: '192.0.2.101', h2: '192.0.2.102'};
const lanB = {id: newId('s'), name: `hot-b-${process.pid}`, h1: '198.51.100.101', h2: '198.51.100.102'};
const h1 = {id: newId('h'), name: 'hot-h1', label: 'h1', interfaces: [lanA.id]};
const h2 = {id: newId('h'), name: 'hot-h2', label: 'h2', interfaces: [lanA.id, lanB.id]};
const created = [];
const results = [];
let child;
let baseUrl;
let client;
let testUsers;
let serverOutput = '';
process.on('exit', () => testUsers?.cleanup());

// Waits for the server, then logs in as the scenario's temporary user.
async function signInTestUser() {
  client = new QemuWebClient(baseUrl);
  await client.waitForServer(30000, child);
  const [user] = testUsers.users;
  await client.signIn(user.login, user.password);
}

function stripAnsi(value) {
  return value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
    .replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

async function waitFor(label, predicate, limit = timeout) {
  const deadline = Date.now() + limit;
  while (Date.now() < deadline) {
    const result = await predicate();
    if (result) return result;
    if (child && child.exitCode !== null) throw new Error(`QemuWeb exited while waiting for ${label}: ${serverOutput.slice(-2500)}`);
    await delay(200);
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

async function freePort() {
  const server = http.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function request(route, method = 'GET', body) {
  const response = await client.fetch(route, {method, body});
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${method} ${route}: ${data.error || response.status}`);
  return data;
}

class GuestConsole {
  constructor(id, label) {
    this.id = id;
    this.label = label;
    this.output = '';
    this.selected = false;
    this.socket = client.socket();
    this.socket.on('connect', () => this.socket.emit('select-node', id, id, reply => {
      if (reply?.error) this.error = reply.error;
      else this.selected = true;
    }));
    this.hostLog = [];
    this.socket.on('log', value => {
      if (value.nodeId === id) this.hostLog.push(value.line);
    });
    this.socket.on('node-snapshot', value => {
      if (value.nodeId !== id) return;
      this.hostLog = [...(value.logs || []), ...this.hostLog];
      this.output += value.serial || '';
    });
    this.socket.on('serial', value => {
      if (value.nodeId === id) this.output += value.data || '';
    });
    this.socket.on('serial-reset', value => {
      if (value.nodeId === id) this.output = value.serial || '';
    });
    this.socket.on('connect_error', error => { this.error = error.message; });
  }

  send(value) {
    if (!this.selected) throw new Error(`${this.label}: serial console not selected: ${this.error || 'unknown error'}`);
    this.socket.emit('input', value);
  }

  async loginRoot() {
    await waitFor(`${this.label} serial selection`, () => this.selected || this.error);
    if (this.error) throw new Error(`${this.label}: ${this.error}`);
    const loginStart = this.output.length;
    let loginSent = false;
    let lastNudge = 0;
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const tail = stripAnsi(this.output).slice(-800);
      if (/Password:\s*$/i.test(tail) || /Password:/i.test(stripAnsi(this.output.slice(loginStart)))) {
        throw new Error(`${this.label}: root login asked for a password.`);
      }
      if (/(?:^|\n)[^\n]*#\s*$/.test(tail)) {
        const identity = await this.execWithRetry('id -u');
        assert.equal(identity.status, 0, `${this.label}: id -u failed: ${identity.output}`);
        assert.match(identity.output, /(?:^|\n)0\s*$/m, `${this.label}: shell is not root.`);
        return;
      }
      if (/login:\s*$/i.test(tail) && !loginSent) {
        this.send('root\r');
        loginSent = true;
      } else if (/login incorrect/i.test(tail)) loginSent = false;
      if (Date.now() - lastNudge > 2500) {
        this.send('\r');
        lastNudge = Date.now();
      }
      await delay(200);
    }
    throw new Error(`${this.label}: no passwordless root shell. Recent serial:\n${stripAnsi(this.output).slice(-2000)}`);
  }

  // OpenWrt's console shell is active before the system has finished booting, and a command typed
  // while it is being activated, or interleaved with late boot output, can be lost: send it again.
  async execWithRetry(command, attempts = 6, limit = 8000) {
    for (let attempt = 1; ; attempt++) {
      try { return await this.exec(command, limit); }
      catch (error) {
        if (!/^Timed out/.test(error.message) || attempt >= attempts) throw error;
        this.send('\r');
      }
    }
  }

  async exec(command, limit = timeout) {
    assert.ok(!/[\r\n]/.test(command), 'Guest command must fit on one serial line.');
    const token = crypto.randomBytes(5).toString('hex');
    const begin = `__GN_BEGIN_${token}__`;
    const end = `__GN_END_${token}_`;
    const line = `printf '\\n${begin}\\n'; (${command}); qweb_rc=$?; printf '\\n${end}%s__\\n' "$qweb_rc"`;
    assert.ok(line.length < 256, `${this.label}: command exceeds the serial line limit.`);
    const start = this.output.length;
    console.log(`[${this.label}] $ ${command}`);
    this.send(`${line}\r`);
    const completion = waitFor(`${this.label} command completion`, () => {
      const output = stripAnsi(this.output.slice(start));
      const from = output.indexOf(`\n${begin}\n`);
      if (from < 0) return null;
      const rest = output.slice(from + begin.length + 2);
      const match = rest.match(new RegExp(`(?:^|\\n)${end}(\\d+)__(?:\\n|$)`));
      return match ? {status: Number(match[1]), output: rest.slice(0, match.index).trim()} : null;
    }, limit);
    const value = await completion.catch(error => {
      throw new Error(`${error.message} Serial output of "${command}":\n${stripAnsi(this.output.slice(start)).slice(-1500)}`);
    });
    if (value.output) for (const line of value.output.split('\n')) console.log(`[${this.label}]   ${line}`);
    console.log(`[${this.label}]   exit ${value.status}`);
    return value;
  }

  close() { this.socket.disconnect(); }
}

async function check(label, action) {
  try {
    await action();
    results.push({label, ok: true});
    console.log(`OK ${label}`);
    return true;
  } catch (error) {
    results.push({label, ok: false, detail: error.message});
    console.error(`FAIL ${label}: ${error.message}`);
    return false;
  }
}

async function success(shell, command) {
  const value = await shell.exec(command);
  assert.equal(value.status, 0, `${shell.label}: ${command}: ${value.output}`);
  return value.output;
}

const nodeState = async id => (await request('/api/nodes')).find(node => node.id === id);

// Sets the switches of the cards of h1 through the route of Host Settings.
async function setCards(interfaces) {
  const data = await request(`/api/nodes/${h1.id}/config`);
  const saved = await request(`/api/nodes/${h1.id}/config`, 'PUT', {name: data.name, systemId: data.systemId, engine: data.engine,
    settings: data.settings, interfaces, guestMedia: data.guestMedia, startupDiskEnabled: data.startupDiskEnabled});
  assert.equal(saved.networkError, undefined, `a cable could not be changed: ${saved.networkError}`);
  return saved;
}

// How many times the guest saw the link of eth0 change.
const carrierChanges = async shell => Number((await success(shell, 'cat /sys/class/net/eth0/carrier_changes')).trim());

// A move from a switch to another must be seen by the guest as a cut: the link goes down, then up.
async function moveSeen(shell, switchId) {
  const before = await carrierChanges(shell);
  await move(switchId);
  await waitFor(`${shell.label} seeing the cable move (down and up)`, async () => await carrierChanges(shell) >= before + 2, 20000);
}

async function move(switchId) {
  const saved = await setCards([switchId]);
  assert.equal(saved.pendingRestart, false, 'a change of switch left a restart pending');
}

// Waits for a first reply: an e1000 link takes a few seconds to come up.
async function reachable(shell, address) {
  await waitFor(`${shell.label} reaching ${address}`, async () => (await shell.exec(`ping -c 1 -W 1 ${address} >/dev/null 2>&1`)).status === 0, 20000);
}

async function unreachable(shell, address) {
  const value = await shell.exec(`ping -c 2 -W 1 ${address} >/dev/null 2>&1`);
  assert.notEqual(value.status, 0, `${shell.label} still reaches ${address}`);
}

async function carrier(shell, expected) {
  await waitFor(`${shell.label} eth0 carrier ${expected}`, async () =>
    (await shell.exec('cat /sys/class/net/eth0/carrier')).output.trim() === String(expected), 20000);
}

// The ICMP echo packets of a PCAP, as "request <destination>" or "reply <source>".
function echoes(pcap) {
  const found = new Set();
  const little = pcap.readUInt32LE(0) === 0xa1b2c3d4;
  for (let at = 24; at + 16 <= pcap.length;) {
    const length = little ? pcap.readUInt32LE(at + 8) : pcap.readUInt32BE(at + 8);
    const frame = pcap.subarray(at + 16, at + 16 + length);
    at += 16 + length;
    if (frame.length < 35 || frame.readUInt16BE(12) !== 0x0800 || frame[23] !== 1) continue;
    const icmp = 14 + (frame[14] & 0x0f) * 4;
    if (frame[icmp] === 8) found.add(`request ${[...frame.subarray(30, 34)].join('.')}`);
    if (frame[icmp] === 0) found.add(`reply ${[...frame.subarray(26, 30)].join('.')}`);
  }
  return found;
}

// The vde_switch process of one of the switches of this test: its random node ID is in its command line.
function switchProcess(switchId) {
  return fs.readdirSync('/proc').filter(name => /^\d+$/.test(name)).map(Number).find(pid => {
    try {
      const args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
      return path.basename(args[0]) === 'vde_switch' && args.some(arg => arg.includes(`/${switchId}/`));
    } catch (_) { return false; }
  });
}

async function crashSwitch(lan) {
  const pid = switchProcess(lan.id);
  assert.ok(pid, `no vde_switch process for ${lan.name}`);
  process.kill(pid, 'SIGKILL');
  await waitFor(`${lan.name} stopped`, async () => (await nodeState(lan.id))?.running === false, 15000);
}

const startSwitch = lan => request(`/api/nodes/${lan.id}/start`, 'POST', {});

// The frames of a PCAP as text: Ethernet addresses, and ARP or ICMP when it is one.
function frames(pcap) {
  const lines = [];
  const little = pcap.readUInt32LE(0) === 0xa1b2c3d4;
  const read = at => (little ? pcap.readUInt32LE(at) : pcap.readUInt32BE(at));
  const mac = bytes => [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join(':');
  const ip = bytes => [...bytes].join('.');
  for (let at = 24; at + 16 <= pcap.length;) {
    const length = read(at + 8);
    const time = `${read(at)}.${String(read(at + 4)).padStart(6, '0')}`;
    const frame = pcap.subarray(at + 16, at + 16 + length);
    at += 16 + length;
    if (frame.length < 14) continue;
    const type = frame.readUInt16BE(12);
    let text = `type 0x${type.toString(16)}`;
    if (type === 0x0806 && frame.length >= 42) text = `ARP ${frame[21] === 1 ? 'who-has' : 'is-at'} sender ${ip(frame.subarray(28, 32))} target ${ip(frame.subarray(38, 42))}`;
    if (type === 0x0800 && frame[23] === 1) text = `ICMP ${frame[14 + (frame[14] & 0x0f) * 4] === 8 ? 'request' : 'reply'} ${ip(frame.subarray(26, 30))} > ${ip(frame.subarray(30, 34))}`;
    if (type !== 0x86dd) lines.push(`${time} ${mac(frame.subarray(6, 12))} > ${mac(frame.subarray(0, 6))} ${text}`);
  }
  return lines;
}

// What is known when h1 does not reach `target`. First the state, unchanged; then the frames at both ends during
// new pings; last, two recovery attempts, which tell where the fault is. Only prints: the check has already failed.
async function diagnose(target, address) {
  const say = text => console.log(`DIAG ${text}`);
  const step = async (label, action) => {
    try { await action(); }
    catch (error) { say(`${label}: ${error.message}`); }
  };
  const [a, b] = [h1.console, h2.console];
  say(`h1 does not reach ${address} on ${target.name} (${target.id})`);
  for (const host of [h1, h2]) await step(`${host.label} state`, async () => {
    const node = await nodeState(host.id);
    say(`${host.label} saved interfaces ${JSON.stringify(node.networkInterfaces)} pendingRestart ${node.pendingRestart}`);
    say(`${host.label} info network:\n${(await request(`/api/nodes/${host.id}/monitor`, 'POST', {command: 'info network'})).output}`);
    say(`${host.label} last host log lines:\n${host.console.hostLog.filter(line => !line.includes('info network')).slice(-40).join('\n')}`);
    for (const command of ['grep . /sys/class/net/eth*/carrier', 'ip -o -4 addr show', 'ip -4 route show', 'ip neigh show', 'ip -s link show']) {
      await host.console.exec(command);
    }
    await host.console.exec('dmesg | grep -i -E "eth[01]|e1000" | tail -n 12');
  });

  await step('captures', async () => {
    const points = [{host: h1, nic: 'eth0'}, {host: h2, nic: 'eth0'}, {host: h2, nic: 'eth1'}];
    for (const point of points) await step(`capture ${point.host.label} ${point.nic}`, async () => {
      point.capture = await request(`/api/nodes/${point.host.id}/captures`, 'POST', {interface: point.nic});
    });
    await a.exec(`ping -c 3 -W 1 ${address}`);
    await delay(1000);
    for (const point of points.filter(item => item.capture)) await step(`capture ${point.host.label} ${point.nic}`, async () => {
      const route = `/api/nodes/${point.host.id}/captures/${point.capture.id}`;
      await request(`${route}/stop`, 'POST', {});
      const response = await client.fetch(`${route}/download`);
      if (response.status !== 200) return say(`${point.host.label} ${point.nic}: no frame captured (${response.status})`);
      say(`${point.host.label} ${point.nic} frames during 3 pings:\n${frames(Buffer.from(await response.arrayBuffer())).slice(-30).join('\n') || '(none)'}`);
    });
  });
  say(`h1 counters after the pings`);
  await step('counters', () => a.exec('ip -s link show eth0; ip neigh show'));
  await step('h2 counters', () => b.exec('ip -s link show; ip neigh show'));

  await step('recovery 1', async () => {
    await a.exec('ip neigh flush all');
    await b.exec('ip neigh flush all');
    say(`recovery 1 (flush the ARP tables): ping exit ${(await a.exec(`ping -c 5 -W 1 ${address}`)).status}`);
  });
  await step('recovery 2', async () => {
    await move(null);
    await delay(5000);
    await move(target.id);
    await delay(5000);
    say(`recovery 2 (unplug, 5 s, plug again, 5 s): ping exit ${(await a.exec(`ping -c 5 -W 1 ${address}`)).status}`);
  });
}

async function scenario() {
  const consoles = [];
  try {
    for (const host of [h1, h2]) {
      await request('/api/hosts', 'POST', {id: host.id, name: host.name, imageId: profile, engine, interfaces: host.interfaces,
        guestMedia: {script: '#!/bin/sh\n', resources: []}, startupDiskEnabled: false});
      created.push(host.id);
      host.console = new GuestConsole(host.id, host.label);
      consoles.push(host.console);
    }
    await Promise.all([h1, h2].map(host => waitFor(`${host.label} socket`, () => host.console.selected || host.console.error)));
    await Promise.all([h1, h2].map(host => request(`/api/nodes/${host.id}/start`, 'POST', {engine, imageId: profile})));
    await Promise.all([h1, h2].map(host => host.console.loginRoot()));
    const [a, b] = [h1.console, h2.console];
    // A cable change makes the kernel print "NIC Link is Down/Up": on the serial console it can cut the line that
    // ends a command, which is then never recognized.
    for (const shell of [a, b]) await shell.exec('dmesg -n 1; killall udhcpc 2>/dev/null; true');
    await success(a, `ip link set eth0 up && ip addr flush dev eth0 && ip addr add ${lanA.h1}/24 dev eth0 && ip addr add ${lanB.h1}/24 dev eth0`);
    await success(b, `ip link set eth0 up && ip addr flush dev eth0 && ip addr add ${lanA.h2}/24 dev eth0`);
    await success(b, `ip link set eth1 up && ip addr flush dev eth1 && ip addr add ${lanB.h2}/24 dev eth1`);

    // h2 has a card on each switch: by default Linux may answer an ARP request on one card for the address of the
    // other, and h1 would then send to the wrong MAC once moved.
    await success(b, 'sysctl -w net.ipv4.conf.all.arp_ignore=1');

    const bootId = (await success(a, 'cat /proc/sys/kernel/random/boot_id')).trim();
    const mac = (await nodeState(h1.id)).networkInterfaces[0].mac;
    const sameMachine = async () => {
      assert.equal((await success(a, 'cat /proc/sys/kernel/random/boot_id')).trim(), bootId, 'h1 rebooted');
      assert.equal((await success(a, 'cat /sys/class/net/eth0/address')).trim(), mac, 'the MAC seen by the guest changed');
      const state = await nodeState(h1.id);
      assert.equal(state.networkInterfaces[0].mac, mac, 'the saved MAC changed');
      assert.equal(state.pendingRestart, false, 'a restart is pending');
    };
    // The addresses typed in the guest must survive a cable change; they are set again so that the next checks run.
    const addressesKept = async () => {
      const output = await success(a, 'ip -o -4 addr show dev eth0');
      const missing = [lanA.h1, lanB.h1].filter(address => !output.includes(`${address}/24`));
      for (const address of missing) await success(a, `ip addr add ${address}/24 dev eth0`);
      assert.deepEqual(missing, [], 'the guest lost addresses');
    };

    await check('boot: switch A reached, switch B not', async () => {
      await sameMachine();
      await reachable(a, lanA.h2);
      await unreachable(a, lanB.h2);
    });

    const base = `/api/nodes/${h1.id}/captures`;
    let capture;
    await check('capture started on eth0', async () => { capture = await request(base, 'POST', {interface: 'eth0'}); });
    await check('ping on A during the capture', () => reachable(a, lanA.h2));

    await check('unplug: no carrier, no reply', async () => {
      await move(null);
      await carrier(a, 0);
      await unreachable(a, lanA.h2);
      await sameMachine();
    });
    await check('addresses kept after unplug', addressesKept);
    await check('plug into B: B reached, A not', async () => {
      await move(lanB.id);
      await carrier(a, 1);
      await reachable(a, lanB.h2);
      await unreachable(a, lanA.h2);
      await sameMachine();
    });
    await check('addresses kept after the move to B', addressesKept);

    await check('the capture went on across the changes (echo on A and on B)', async () => {
      await request(`${base}/${capture.id}/stop`, 'POST', {});
      const response = await client.fetch(`${base}/${capture.id}/download`);
      assert.equal(response.status, 200);
      const found = echoes(Buffer.from(await response.arrayBuffer()));
      for (const lan of [lanA, lanB]) for (const packet of [`request ${lan.h2}`, `reply ${lan.h2}`]) assert.ok(found.has(packet), `missing in the capture: ${packet}`);
    });

    await check(`${CYCLES} moves in a row between A and B`, async () => {
      for (let n = 0; n < CYCLES; n++) {
        const [to, other] = n % 2 === 0 ? [lanA, lanB] : [lanB, lanA];
        console.log(`move ${n + 1}/${CYCLES}: to ${to === lanA ? 'A' : 'B'}`);
        try {
          await moveSeen(a, to.id);
          await reachable(a, to.h2);
        }
        catch (error) {
          await diagnose(to, to.h2);
          throw new Error(`move ${n + 1}/${CYCLES} to ${to === lanA ? 'A' : 'B'}: ${error.message}`);
        }
        await unreachable(a, other.h2);
      }
      await sameMachine();
    });

    await check('switch A killed: no reply, hosts still running', async () => {
      await move(lanA.id);
      await reachable(a, lanA.h2);
      await crashSwitch(lanA);
      await unreachable(a, lanA.h2);
      for (const host of [h1, h2]) assert.equal((await nodeState(host.id)).running, true, `${host.label} stopped with the switch`);
    });
    await check('switch A started again: both hosts reconnected without any change', async () => {
      await startSwitch(lanA);
      await reachable(a, lanA.h2);
      await sameMachine();
    });

    await check('card pointed to the stopped switch B: accepted, unplugged', async () => {
      await crashSwitch(lanB);
      await move(lanB.id);
      await carrier(a, 0);
      await sameMachine();
    });
    await check('switch B started: the waiting cable is plugged', async () => {
      await startSwitch(lanB);
      await carrier(a, 1);
      await reachable(a, lanB.h2);
      await sameMachine();
    });

    await check('another number of cards waits for a restart', async () => {
      assert.equal((await setCards([lanB.id, null])).pendingRestart, true);
      assert.equal((await setCards([lanB.id])).pendingRestart, false);
      await reachable(a, lanB.h2);
    });
  } finally {
    for (const shell of consoles) shell.close();
  }
}

async function run() {
  assert.ok(supported.includes(profile), `Set HOT_CABLES_PROFILE to one of: ${supported.join(', ')}.`);
  fs.accessSync('/dev/kvm', fs.constants.R_OK | fs.constants.W_OK);
  assert.ok(fs.existsSync(path.join(root, 'images', `${profile}.raw`)), `Missing images/${profile}.raw; prepare the image first.`);
  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  testUsers = await createTestUsers([{login: 'integration'}]);
  child = spawnServer({port, usersFile: testUsers.file});
  for (const stream of [child.stdout, child.stderr]) stream.on('data', value => {
    serverOutput = (serverOutput + value.toString()).slice(-15000);
  });
  await signInTestUser();
  await waitFor('QemuWeb server', () => serverOutput.includes('QemuWeb is ready.'), 30000);
  await request('/api/general-settings', 'PUT', {engine});
  for (const lan of [lanA, lanB]) {
    await request('/api/switches', 'POST', {id: lan.id, name: lan.name, autostart: true});
    created.push(lan.id);
  }
  console.log(`\n=== Hot cables: ${profile} (KVM) ===`);
  try { await scenario(); }
  catch (error) {
    results.push({label: 'scenario', ok: false, detail: error.message});
    console.error(`FAIL scenario: ${error.stack || error.message}`);
  }
  console.log('\nHot cables summary:');
  for (const result of results) console.log(`${result.ok ? 'OK  ' : 'FAIL'} ${profile}: ${result.label}${result.detail ? ` — ${result.detail}` : ''}`);
  if (results.some(result => !result.ok)) process.exitCode = 1;
}

async function cleanup() {
  if (!child || child.exitCode !== null) return;
  for (const id of created.reverse()) {
    try { await request(`/api/nodes/${id}`, 'DELETE'); } catch (error) { console.error(`Cleanup ${id}: ${error.message}`); }
  }
  child.kill('SIGTERM');
  await Promise.race([
    new Promise(resolve => child.once('exit', resolve)),
    delay(12000).then(() => { if (child.exitCode === null) child.kill('SIGKILL'); })
  ]);
}

run().catch(error => { console.error(error.stack || error); process.exitCode = 1; }).finally(cleanup);
