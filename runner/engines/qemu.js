'use strict';

// QEMU engine: multi-arch binary selection, dynamic acceleration (KVM/HVF/TCG), command line, launch.
const fs = require('fs');
const path = require('path');
const {spawn, execFileSync} = require('child_process');
const {shellQuote} = require('../../common/shell-quote');

const accelCache = new Map();

function nativeHostArch() {
  return (process.arch === 'arm64' || process.arch === 'aarch64') ? 'aarch64' : 'x86_64';
}

function detectSupportedQemuAccelerators(binary) {
  if (!binary) return ['tcg'];
  if (accelCache.has(binary)) return accelCache.get(binary);
  let supported = ['tcg'];
  try {
    const output = execFileSync(binary, ['-accel', 'help'], {encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore']});
    const lines = output.split('\n').map(line => line.trim()).filter(Boolean);
    const startIndex = lines.findIndex(line => line.toLowerCase().includes('accelerators supported'));
    const parsed = (startIndex !== -1 ? lines.slice(startIndex + 1) : lines)
      .map(line => line.replace(/^-\s*/, '').trim())
      .filter(Boolean);
    if (parsed.length) supported = parsed;
  } catch (_) {}
  accelCache.set(binary, supported);
  return supported;
}

function createQemu(ctx) {
  const {tempFile, appendLog, publishState, execLogged, removeConsoleSockets} = ctx.runtime;
  const {qemuOverlayArgs} = ctx.disks;

  function qemuBinaryFor(arch = 'x86_64') {
    if (arch === 'aarch64' || arch === 'arm64') {
      if (!ctx.commands.QEMU_SYSTEM_AARCH64) throw new Error('QEMU ARM64 (qemu-system-aarch64) is not installed on this runner.');
      return ctx.commands.QEMU_SYSTEM_AARCH64;
    }
    if (!ctx.commands.QEMU_SYSTEM_X86_64) throw new Error('QEMU x86_64 (qemu-system-x86_64) is not installed on this runner.');
    return ctx.commands.QEMU_SYSTEM_X86_64;
  }

  function detectBestQemuAcceleration(arch = nativeHostArch()) {
    if (process.env.QEMU_ACCEL) return process.env.QEMU_ACCEL;
    let binary;
    try { binary = qemuBinaryFor(arch); } catch (_) { return 'tcg'; }
    const supported = detectSupportedQemuAccelerators(binary);
    if (process.platform === 'linux') {
      try {
        fs.accessSync('/dev/kvm', fs.constants.R_OK | fs.constants.W_OK);
        if (supported.includes('kvm')) return 'kvm';
      } catch (_) {}
    } else if (process.platform === 'darwin') {
      if (supported.includes('hvf')) return 'hvf';
    }
    return 'tcg';
  }

  function qemuEfiFirmware() {
    const envPath = ctx.commands.QEMU_EFI_AARCH64 || process.env.QEMU_EFI_AARCH64;
    if (envPath && fs.existsSync(envPath)) return envPath;
    const candidates = [
      '/opt/homebrew/share/qemu/edk2-aarch64-code.fd',
      '/usr/local/share/qemu/edk2-aarch64-code.fd',
      '/usr/share/qemu-efi-aarch64/QEMU_EFI.fd',
      '/usr/share/AAVMF/AAVMF_CODE.fd',
      '/usr/share/edk2/aarch64/QEMU_EFI.silent.fd',
      '/usr/share/edk2/aarch64/QEMU_EFI.fd'
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
    return null;
  }

  function qemuArgs(node, image, overlay) {
    const settings = node.qemuOptions;
    const extraOptions = [...settings.extraOptions];
    if (node.qemuAcceleration === 'tcg') {
      const cpuIndex = extraOptions.indexOf('-cpu');
      if (cpuIndex !== -1 && extraOptions[cpuIndex + 1] === 'host') {
        extraOptions[cpuIndex + 1] = 'max';
      }
    }
    const isAarch64 = image?.arch === 'aarch64' || image?.arch === 'arm64';
    const biosArg = (isAarch64 && settings.boot !== 'kernel') ? (() => {
      const bios = qemuEfiFirmware();
      return bios ? ['-bios', bios] : [];
    })() : [];
    const common = [
      ...extraOptions, ...biosArg, '-accel', node.qemuAcceleration,
      '-display', settings.display, '-m', String(settings.memory), '-smp', String(settings.smp),
      '-rtc', `base=${settings.rtcBase}`, '-monitor', `unix:${node.monitorPath},server=on,wait=off`,
      '-serial', `unix:${node.socketPath},server=on,wait=off`
    ];
    // The next -serial is COM2, ttyS1 in the guest.
    if (node.launchSettings.serialPorts.length >= 2) common.push('-serial', `unix:${node.socketPath1},server=on,wait=off`);
    // The QEMU guest agent channel (docs/guest-agent.md): only for a system whose image carries the agent. It
    // must be declared at boot (a PCI device cannot be hot-added on q35). The socket is read by
    // runner/guest-agent.js, which sends one fixed read-only command.
    if (image?.guestAgent) {
      common.push('-chardev', `socket,id=qga,path=${node.guestAgentPath},server=on,wait=off`,
        '-device', 'virtio-serial-pci', '-device', 'virtserialport,chardev=qga,name=org.qemu.guest_agent.0');
    }
    let args;
    if (settings.boot === 'kernel' && settings.kernel) {
      const kernelPath = path.resolve(ctx.root, settings.kernel);
      const initrdPath = settings.initrd ? path.resolve(ctx.root, settings.initrd) : null;
      const containerImg = node.launchSettings?.containerImage || settings.containerImage || 'docker.io/library/alpine:3.20';
      const serialConsole = isAarch64 ? 'console=ttyAMA0 console=ttyS0' : 'console=ttyS0';
      const appendCmd = `${serialConsole} b2c.cache_device=/dev/vda,use=existing|free-space b2c.run="-it ${containerImg}"`;
      args = [
        ...common,
        '-kernel', kernelPath,
        ...(initrdPath ? ['-initrd', initrdPath] : []),
        '-append', appendCmd,
        '-drive', `file=${overlay},if=${settings.diskInterface},format=qcow2,media=disk`
      ];
    } else {
      // QEMU PC boot notation: c = first hard disk.
      args = [...common, '-drive', `file=${overlay},if=${settings.diskInterface},format=qcow2,media=disk`, '-boot', `order=${settings.bootDisk}`];
    }
    if (node.guestIsoAttached && node.guestIso) {
      if (isAarch64) args.push('-cdrom', node.guestIso);
      else args.push('-drive', `file=${node.guestIso},if=ide,index=2,media=cdrom,readonly=on,format=raw`);
    }
    // The profile's -nic none disables QEMU's implicit user-network NIC.
    for (const [index, nic] of node.networkInterfaces.entries()) {
      if (nic.switchId === null) {
        args.push('-device', `${settings.networkModel},mac=${nic.mac}`);
        continue;
      }
      if (nic.switchId === 'nat') {
        const id = `nat${index}`;
        args.push('-netdev', `user,id=${id}`, '-device', `${settings.networkModel},netdev=${id},mac=${nic.mac}`);
        continue;
      }
      const sw = ctx.session.nodes.get(nic.switchId);
      const id = `lan${index}`;
      args.push('-netdev', `vde,id=${id},sock=${sw.socketDir},port=${nic.port}`,
        '-device', `${settings.networkModel},netdev=${id},mac=${nic.mac}`);
    }
    return args;
  }

  function qemuAcceleration(engine, arch = nativeHostArch(), checkAvailability = true) {
    if (engine !== 'qemu') throw new Error('Unknown QEMU acceleration mode.');
    const accel = detectBestQemuAcceleration(arch);
    if (!checkAvailability) return accel;
    if (accel === 'kvm') {
      try { fs.accessSync('/dev/kvm', fs.constants.R_OK | fs.constants.W_OK); }
      catch (_) { throw new Error('QEMU/KVM is unavailable: /dev/kvm is missing or not accessible. Enable KVM or select VirtualBox if it is installed.'); }
    }
    return accel;
  }

  function spawnQemu(node, image, reuseDisk = false) {
    const overlay = reuseDisk ? node.runDisk : tempFile(node, 'disk.qcow2');
    if (!overlay || !fs.existsSync(overlay)) {
      if (reuseDisk) throw new Error('The current host disk was not found.');
      execLogged(node, ctx.commands.QEMU_IMG, qemuOverlayArgs(image, overlay), {stdio: 'pipe'});
    }
    image.runFiles = [overlay];
    node.runDisk = overlay;
    // Only this user may connect to the agent socket (the mode of a socket follows the umask).
    if (image?.guestAgent) fs.chmodSync(node.runtimeDir, 0o700);
    const binary = qemuBinaryFor(image?.arch);
    const args = qemuArgs(node, image, overlay);
    appendLog(node, `$ ${[binary, ...args].map(shellQuote).join(' ')}`);
    const child = spawn(binary, args, {stdio: ['ignore', 'pipe', 'pipe']});
    node.machine = child;
    child.stdout.on('data', data => { console.log('qemu:', data.toString().trim()); appendLog(node, data.toString()); });
    child.stderr.on('data', data => { console.log('qemu:', data.toString().trim()); appendLog(node, data.toString()); });
    child.once('error', error => {
      if (node.machine === child) {
        node.machine = null;
        node.activeConfig = null;
        node.everStarted = !!node.runDisk;
        ctx.guestAgent.unwatch(node);
        removeConsoleSockets(node);
        ctx.capture.hostStopped(node, child);
        publishState(node, `QEMU error: ${error.message}`);
      }
    });
    child.once('exit', code => {
      removeConsoleSockets(node);
      if (node.machine === child) { node.machine = null; node.activeConfig = null; ctx.guestAgent.unwatch(node); }
      ctx.capture.hostStopped(node, child);
      if (node.stopping || node.action === 'reboot' || node.action === 'reset' || node.action === 'destroy') return;
      publishState(node, `QEMU stopped (${code})`);
    });
  }

  return {qemuArgs, qemuAcceleration, qemuBinaryFor, detectBestQemuAcceleration, qemuEfiFirmware, spawnQemu};
}

module.exports = {createQemu, nativeHostArch};
