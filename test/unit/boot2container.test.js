'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {readCatalog, validateOverrides} = require('../../common/system-config');
const {validateLaunchSettings} = require('../../common/launch-settings');
const {createQemu} = require('../../runner/engines/qemu');
const {createNics} = require('../../runner/network/nics');

const root = path.resolve(__dirname, '../..');

test('config.json declares valid container system profile with kernel boot', () => {
  const catalog = readCatalog(path.join(root, 'config.json'));
  assert.ok(catalog.systems.container, 'container profile must be defined');
  const qemuProfile = catalog.systems.container.qemu;
  assert.equal(qemuProfile.boot, 'kernel');
  assert.ok(qemuProfile.kernel.includes('linux-'));
  assert.ok(qemuProfile.initrd.includes('initramfs.'));
  if (process.arch === 'arm64' || process.arch === 'aarch64') {
    assert.equal(qemuProfile.arch, 'aarch64');
    assert.ok(qemuProfile.kernel.includes('linux-arm64-qemu'));
    assert.ok(qemuProfile.initrd.includes('initramfs.linux_arm64.cpio.xz'));
    assert.equal(qemuProfile.extraOptions[1], 'virt');
  } else {
    assert.equal(qemuProfile.arch, 'x86_64');
    assert.ok(qemuProfile.kernel.includes('linux-x86_64-qemu'));
    assert.ok(qemuProfile.initrd.includes('initramfs.linux_amd64.cpio.xz'));
    assert.equal(qemuProfile.extraOptions[1], 'q35');
  }
  assert.equal(qemuProfile.containerImage, 'docker.io/library/alpine:3.20');
});

test('system-config and launch-settings validate containerImage overrides', () => {
  const valid = validateOverrides({containerImage: 'docker.io/library/ubuntu:latest'});
  assert.equal(valid.containerImage, 'docker.io/library/ubuntu:latest');

  assert.throws(() => validateOverrides({containerImage: 'invalid image with spaces'}), /Container image must be a valid image reference/);
  assert.throws(() => validateOverrides({containerImage: 'image"with"quotes'}), /Container image must be a valid image reference/);

  const settings = validateLaunchSettings({memory: 1024, cpus: 2, clock: 'utc', serialPorts: ['ttyS0'], containerImage: 'docker.io/library/alpine:3.20'});
  assert.equal(settings.containerImage, 'docker.io/library/alpine:3.20');
});

test('nics and qemuArgs support Internet (NAT) and direct kernel boot without -bios', () => {
  const nics = createNics({
    runtime: {getNode: () => null},
    session: {nodes: new Map()}
  });
  const validated = nics.validateNetworkInterfaces(['nat', null], 'qemu', false);
  assert.deepEqual(validated, ['nat', null]);
  const assigned = nics.assignNetworkInterfaces({id: 'h-01234567'}, validated);
  assert.equal(assigned[0].switchId, 'nat');
  assert.equal(assigned[0].port, null);
  assert.equal(assigned[1].switchId, null);

  const qemu = createQemu({
    root,
    commands: {QEMU_SYSTEM_AARCH64: '/opt/homebrew/bin/qemu-system-aarch64', QEMU_SYSTEM_X86_64: '/opt/homebrew/bin/qemu-system-x86_64'},
    runtime: {tempFile: (_, n) => `/tmp/${n}`, appendLog() {}, publishState() {}, execLogged() {}, removeConsoleSockets() {}},
    disks: {qemuOverlayArgs: () => []},
    session: {nodes: new Map()}
  });
  const args = qemu.qemuArgs({
    qemuAcceleration: 'hvf',
    qemuOptions: {
      boot: 'kernel',
      kernel: 'images/b2c/linux-arm64-qemu',
      initrd: 'images/b2c/initramfs.linux_arm64.cpio.xz',
      containerImage: 'docker.io/library/alpine:3.20',
      extraOptions: ['-machine', 'virt', '-cpu', 'host', '-nic', 'none'],
      display: 'none', memory: 1024, smp: 2, rtcBase: 'utc', diskInterface: 'virtio', bootDisk: 'c', networkModel: 'virtio-net-pci'
    },
    launchSettings: {serialPorts: ['ttyS0'], containerImage: 'docker.io/library/alpine:3.20'},
    monitorPath: '/tmp/mon.sock',
    socketPath: '/tmp/ser.sock',
    networkInterfaces: [assigned[0]]
  }, {arch: 'aarch64', boot: 'kernel', guestAgent: false}, '/tmp/disk.qcow2');

  assert.ok(args.includes('-kernel'));
  assert.ok(args.includes('-initrd'));
  assert.ok(!args.includes('-bios'), 'direct kernel boot must not pass -bios');
  assert.ok(args.includes('user,id=nat0'), 'NAT interface must use QEMU user-mode netdev');
});
