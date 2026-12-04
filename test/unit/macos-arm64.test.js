'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {readCatalog} = require('../../common/system-config');
const {availableEngines} = require('../../runner/preflight');
const {createQemu} = require('../../runner/engines/qemu');

const root = path.resolve(__dirname, '../..');

test('config.json declares valid ARM64 profiles with EFI firmware and virt machine', () => {
  const catalog = readCatalog(path.join(root, 'config.json'));

  for (const [id, expectedImage] of [
    ['debian13-cloud-arm64', 'images/debian13-cloud-arm64.raw'],
    ['alpine-arm64', 'images/alpine-arm64.raw']
  ]) {
    assert.ok(catalog.systems[id], `${id} profile must be defined`);
    const qemu = catalog.systems[id].qemu;
    assert.equal(qemu.arch, 'aarch64');
    assert.equal(qemu.firmware, 'efi');
    assert.equal(qemu.extraOptions[1], 'virt');
    assert.equal(qemu.image, expectedImage);
  }
});

test('availableEngines enables qemu when qemu-img and either x86_64 or aarch64 emulator exist', () => {
  assert.deepEqual(availableEngines({QEMU_IMG: '/usr/bin/qemu-img', QEMU_SYSTEM_AARCH64: '/opt/homebrew/bin/qemu-system-aarch64'}), ['qemu']);
  assert.deepEqual(availableEngines({QEMU_IMG: '/usr/bin/qemu-img', QEMU_SYSTEM_X86_64: '/usr/bin/qemu-system-x86_64'}), ['qemu']);
  assert.deepEqual(availableEngines({QEMU_IMG: '/usr/bin/qemu-img'}), []);
  assert.deepEqual(availableEngines({VBOXMANAGE: '/usr/bin/VBoxManage'}), ['vbox']);
});

test('qemuArgs adapts -cpu host to max under TCG and uses -cdrom on ARM64 virt', () => {
  const qemu = createQemu({
    commands: {QEMU_SYSTEM_AARCH64: '/opt/homebrew/bin/qemu-system-aarch64', QEMU_SYSTEM_X86_64: '/opt/homebrew/bin/qemu-system-x86_64'},
    runtime: {tempFile: (_, n) => `/tmp/${n}`, appendLog() {}, publishState() {}, execLogged() {}, removeConsoleSockets() {}},
    disks: {qemuOverlayArgs: () => []},
    session: {nodes: new Map()}
  });

  const tcgArgs = qemu.qemuArgs({
    qemuAcceleration: 'tcg',
    qemuOptions: {extraOptions: ['-machine', 'q35', '-cpu', 'host', '-nic', 'none'], display: 'none', memory: 512, smp: 1, rtcBase: 'utc', diskInterface: 'virtio', bootDisk: 'c', networkModel: 'virtio-net-pci'},
    launchSettings: {serialPorts: ['ttyS0']},
    monitorPath: '/tmp/mon.sock',
    socketPath: '/tmp/ser.sock',
    networkInterfaces: []
  }, {arch: 'x86_64', guestAgent: false}, '/tmp/disk.qcow2');
  assert.equal(tcgArgs[tcgArgs.indexOf('-cpu') + 1], 'max');

  const armArgs = qemu.qemuArgs({
    qemuAcceleration: 'hvf',
    qemuOptions: {extraOptions: ['-machine', 'virt', '-cpu', 'host', '-nic', 'none'], display: 'none', memory: 512, smp: 1, rtcBase: 'utc', diskInterface: 'virtio', bootDisk: 'c', networkModel: 'virtio-net-pci'},
    launchSettings: {serialPorts: ['ttyS0']},
    monitorPath: '/tmp/mon.sock',
    socketPath: '/tmp/ser.sock',
    guestIsoAttached: true,
    guestIso: '/tmp/startup.iso',
    networkInterfaces: []
  }, {arch: 'aarch64', guestAgent: false}, '/tmp/disk.qcow2');
  assert.equal(armArgs[armArgs.indexOf('-cpu') + 1], 'host');
  assert.equal(armArgs[armArgs.indexOf('-cdrom') + 1], '/tmp/startup.iso');
});
