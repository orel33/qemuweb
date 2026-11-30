'use strict';

// Cables of a running QEMU host (hubport): the command line, the monitor commands and their order (a link is
// cut before its ports go; a netdev is bound to a hubport only right after its creation), a stopped switch.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createNicWiring} = require('../../runner/network/nic-wiring');
const {createQemu} = require('../../runner/engines/qemu');

const MAC = '02:00:00:00:00:01';

function fixture(t, {reply = () => '', cutMs = 0} = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qw-wire-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  const monitorPath = path.join(directory, 'mon.sock');
  fs.writeFileSync(monitorPath, '');
  const lan = {id: 's-00000001', kind: 'switch', hostname: 'lan', machine: {}, socketDir: '/run/qw/s1/vde'};
  const dmz = {id: 's-00000002', kind: 'switch', hostname: 'dmz', machine: {}, socketDir: '/run/qw/s,2/vde'};
  const plugged = {switchId: lan.id, port: 1, mac: MAC};
  const free = {switchId: null, port: null, mac: '02:00:00:00:00:02'};
  const killed = [];
  const host = {id: 'h-00000001', kind: 'host', engine: 'qemu', monitorPath, machine: {kill: signal => killed.push(signal)},
    networkInterfaces: [plugged, free], activeConfig: {networkInterfaces: [{...plugged}, {...free}]}};
  const sent = [];
  const wiring = createNicWiring({session: {nodes: new Map([lan, dmz, host].map(node => [node.id, node]))},
    runtime: {appendLog() {}, publishState() {}},
    monitor: {sendMonitorCommand: async (_node, command) => { sent.push(command); return reply(command); }}}, {cutMs});
  return {wiring, host, lan, dmz, sent, killed};
}

test('each card is bound to its own hubport and QEMU starts paused; no VDE netdev is on the command line', () => {
  const qemu = createQemu({runtime: {}, disks: {}, session: {nodes: new Map()}, commands: {}});
  const node = {qemuAcceleration: 'kvm', monitorPath: '/m', socketPath: '/s', launchSettings: {serialPorts: ['ttyS0']}, guestIsoAttached: false,
    qemuOptions: {extraOptions: ['-machine', 'q35'], display: 'none', memory: 512, smp: 1, rtcBase: 'utc', diskInterface: 'virtio', bootDisk: 'c', networkModel: 'e1000'},
    networkInterfaces: [{switchId: 's-00000001', port: 1, mac: MAC}, {switchId: null, port: null, mac: '02:00:00:00:00:02'}]};
  const args = qemu.qemuArgs(node, {}, '/d.qcow2');
  assert.deepEqual(args.slice(args.indexOf('-netdev')), [
    '-netdev', 'hubport,id=lan0,hubid=0', '-device', `e1000,id=nic0,netdev=lan0,mac=${MAC}`,
    '-netdev', 'hubport,id=lan1,hubid=1', '-device', 'e1000,id=nic1,netdev=lan1,mac=02:00:00:00:00:02', '-S']);
  assert.ok(!qemu.qemuArgs({...node, networkInterfaces: []}, {}, '/d.qcow2').includes('-S'));
});

test('at boot every cable is set before the guest runs', async t => {
  const {wiring, host, sent} = fixture(t);
  await wiring.boot(host);
  assert.deepEqual(sent, ['netdev_add vde,id=net0,sock=/run/qw/s1/vde,port=1', 'netdev_add hubport,id=link0,hubid=0,netdev=net0',
    'set_link nic0 on', 'set_link nic1 off', 'cont']);
});

test('a failed setup kills the paused process', async t => {
  const {wiring, host, sent, killed} = fixture(t, {reply: command => (command.startsWith('netdev_add vde') ? 'Error: no switch' : '')});
  await wiring.boot(host);
  assert.deepEqual(killed, ['SIGKILL']);
  assert.match(host.wiringError, /network setup failed: Error: no switch/);
  assert.ok(!sent.includes('cont'));
  assert.ok(!sent.some(command => command.includes('hubport')), 'a netdev that was not created is never bound');
});

test('a change of switch cuts the link, removes the old ports and adds the new ones', async t => {
  const {wiring, host, dmz, sent} = fixture(t);
  await wiring.boot(host);
  sent.length = 0;
  host.networkInterfaces = [{switchId: dmz.id, port: 4, mac: MAC}, host.networkInterfaces[1]];
  assert.equal(wiring.changed(host), true);
  await wiring.apply(host);
  assert.deepEqual(sent, ['set_link nic0 off', 'netdev_del link0', 'netdev_del net0',
    'netdev_add vde,id=net0,sock=/run/qw/s,,2/vde,port=4', 'netdev_add hubport,id=link0,hubid=0,netdev=net0', 'set_link nic0 on']);
  assert.deepEqual(host.activeConfig.networkInterfaces, host.networkInterfaces);
  assert.equal(wiring.changed(host), false);
});

test('another number of cards, a stopped host or VirtualBox cannot be applied while running', t => {
  const {wiring, host} = fixture(t);
  assert.equal(wiring.canApply(host), true);
  assert.equal(wiring.canApply({...host, networkInterfaces: [host.networkInterfaces[0]]}), false);
  assert.equal(wiring.canApply({...host, machine: null}), false);
  assert.equal(wiring.canApply({...host, engine: 'vbox'}), false);
});

test('a card towards a stopped switch stays unplugged until the switch starts', async t => {
  const {wiring, host, lan, sent} = fixture(t);
  lan.machine = null;
  await wiring.boot(host);
  assert.deepEqual(sent, ['set_link nic0 off', 'set_link nic1 off', 'cont']);
  sent.length = 0;
  lan.machine = {};
  await wiring.switchStarted(lan);
  assert.deepEqual(sent, ['set_link nic0 off', 'netdev_add vde,id=net0,sock=/run/qw/s1/vde,port=1',
    'netdev_add hubport,id=link0,hubid=0,netdev=net0', 'set_link nic0 on']);
  sent.length = 0;
  await wiring.switchStarted(lan);
  assert.deepEqual(sent.slice(0, 3), ['set_link nic0 off', 'netdev_del link0', 'netdev_del net0'], 'a restarted switch replaces the dead netdev');
});

test('a moved cable stays cut long enough for the guest to see it, also across two requests', async t => {
  const {wiring, host, lan, dmz} = fixture(t, {cutMs: 200});
  await wiring.boot(host);
  const timed = async nic => {
    host.networkInterfaces = [nic, host.networkInterfaces[1]];
    const start = Date.now();
    await wiring.apply(host);
    return Date.now() - start;
  };
  const toDmz = {switchId: dmz.id, port: 4, mac: MAC};
  assert.ok(await timed(toDmz) >= 190, 'a move from a switch to another waits');
  assert.ok(await timed({switchId: null, port: null, mac: MAC}) < 150, 'unplugging does not wait');
  assert.ok(await timed({switchId: lan.id, port: 1, mac: MAC}) >= 150, 'plugging right after the cut waits for the rest of it');
});
