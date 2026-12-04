'use strict';

// System catalog helpers: image lookup, launch settings, QEMU options, engine selection.
const fs = require('fs');
const path = require('path');
const {validatePorts} = require('../common/console-id');
const {validateQemuOptions, validateLaunchSettings} = require('../common/launch-settings');
const {readCatalog, selectedProfile, profileSerialPorts} = require('../common/system-config');

function createCatalog(ctx) {
  function requireSessionEngine(engine) {
    if (!ctx.availableEngines.includes(engine)) throw new Error(`${engine === 'vbox' ? 'VirtualBox' : 'QEMU'} is unavailable on this server.`);
    if (engine !== ctx.session.engine) throw new Error(`Engine ${engine} differs from this session's ${ctx.session.engine} engine. Change the Session Engine in the page header first.`);
  }

  function imageById(id) {
    const catalog = readConfig();
    if (!catalog.systems[id] || id === 'default') return null;
    const qemu = selectedProfile(catalog, id, 'qemu');
    const vbox = selectedProfile(catalog, id, 'vbox');
    const active = selectedProfile(catalog, id, ctx.session.engine);
    return {id, label: active.label, startupDiskEnabled: active.startupDiskEnabled, serialPorts: profileSerialPorts(active), guestAgent: active.guestAgent,
      arch: active.arch || 'x86_64', firmware: active.firmware || 'bios', boot: active.boot || 'disk',
      kernel: active.kernel || null, initrd: active.initrd || null, containerImage: active.containerImage || null,
      images: {raw: qemu.image, vdi: vbox.image},
      virtualbox: {osType: 'Linux_64', networkModel: vbox.networkModel === 'virtio' ? 'virtio' : '82540EM',
        firmware: vbox.firmware, diskBus: vbox.diskInterface,
        diskController: 'IntelAhci', cdromBus: vbox.cdromInterface,
        cdromController: 'PIIX4'}};
  }

  // Whether the base image of a system, in the format of the session's engine, is on this machine.
  function imageInstalled(id) {
    const file = selectedProfile(readConfig(), id, ctx.session.engine).image;
    return typeof file === 'string' && fs.existsSync(imagePath(file));
  }

  // A remote runner (ctx.requireImages) refuses a system whose image it does not have: the server
  // offers it only the systems of the runner that holds the session (catalog.systems).
  function requireInstalledImage(image) {
    if (ctx.requireImages && !imageInstalled(image.id)) {
      throw new Error(`System ${image.label || image.id} is not installed on this runner (its image is missing): run bash scripts/prepare.sh --system ${image.id} there.`);
    }
  }

  function allocateName(prefix) {
    const used = new Set([...ctx.session.nodes.values()].map(node => node.hostname).filter(Boolean));
    for (let n = 1; n <= 99; n++) {
      const name = `${prefix}${n}`;
      if (!used.has(name)) return name;
    }
    throw new Error(`All 99 ${prefix === 'h' ? 'host' : 'switch'} names have been used.`);
  }

  function readConfig() {
    return readCatalog(ctx.configPath);
  }

  function qemuOptionsFor(imageId, overrides = {}) {
    const p = selectedProfile(readConfig(), imageId, 'qemu');
    const defaults = {memory: p.memory, cpus: p.cpus, clock: p.clock, serialPorts: profileSerialPorts(p)};
    if (p.containerImage) defaults.containerImage = p.containerImage;
    const settings = validateLaunchSettings({...defaults, ...overrides});
    const extra = Object.fromEntries([0, 2, 4].map(index => [p.extraOptions[index], p.extraOptions[index + 1]]));
    return validateQemuOptions({machine: extra['-machine'], cpuKvm: extra['-cpu'], display: p.mode === 'text' ? 'none' : null,
      diskInterface: p.diskInterface, networkModel: p.networkModel === 'virtio' ? 'virtio-net-pci' : 'e1000',
      bootDisk: 'c', nic: extra['-nic'], extraOptions: [...p.extraOptions],
      boot: p.boot || 'disk', kernel: p.kernel || null, initrd: p.initrd || null, containerImage: settings.containerImage || p.containerImage || null,
      memory: settings.memory, smp: settings.cpus, rtcBase: settings.clock});
  }

  function launchSettingsFor(imageId, overrides = {}) {
    const p = selectedProfile(readConfig(), imageId, ctx.session.engine);
    const defaults = {memory: p.memory, cpus: p.cpus, clock: p.clock, serialPorts: profileSerialPorts(p)};
    if (p.containerImage) defaults.containerImage = p.containerImage;
    return limitSerialPorts(validateLaunchSettings({...defaults, ...overrides}), imageId);
  }

  // Rejects serial ports the system does not expose on the session engine.
  function limitSerialPorts(settings, imageId) {
    if (settings.serialPorts !== undefined) validatePorts(settings.serialPorts, profileSerialPorts(selectedProfile(readConfig(), imageId, ctx.session.engine)));
    return settings;
  }

  function imagePath(file) { return path.resolve(ctx.root, file); }

  return {requireSessionEngine, imageById, imageInstalled, requireInstalledImage, allocateName, readConfig, qemuOptionsFor, launchSettingsFor, limitSerialPorts, imagePath};
}

module.exports = {createCatalog};
