'use strict';

// The cables of a running QEMU host. At launch each card nic<N> is bound for good to the hubport
// lan<N>, alone on the QEMU hub N. Plugging adds, through the monitor, a VDE netdev net<N> and a
// second port link<N> of that hub bound to it; unplugging removes both. The guest keeps its card.
// Two rules of QEMU:
//  - a card alone on its hub must have its link off before it sends anything, else a virtio card
//    stops transmitting for good: QEMU starts paused (-S) while the cables are set, and a cable is
//    cut with set_link before its ports are removed;
//  - a netdev already bound to a hubport must never be given to a second one (QEMU aborts): net<N>
//    is bound only right after netdev_add created it.
const fs = require('fs');

const SOCKET_WAIT_MS = 10000;
// How long a moved cable stays cut. A guest may miss a very short cut (seen with e1000, whose driver looks
// at its link every 2 s) and would keep what it learned on the earlier switch, such as ARP entries.
const CUT_MS = 3000;

function createNicWiring(ctx, {socketWaitMs = SOCKET_WAIT_MS, cutMs = CUT_MS} = {}) {
  const {appendLog, publishState} = ctx.runtime;

  async function command(node, line) {
    appendLog(node, `$ QEMU monitor: ${line}`);
    const reply = await ctx.monitor.sendMonitorCommand(node, line);
    // These commands say nothing when they succeed.
    if (reply) {
      appendLog(node, reply);
      throw new Error(reply);
    }
  }

  // The operations of one host run one at a time, in order.
  function queued(node, operation) {
    const result = (node.wiringQueue || Promise.resolve()).then(operation);
    node.wiringQueue = result.catch(() => {});
    return result;
  }

  // Connects the card to its switch. A stopped switch leaves the link off: switchStarted() plugs it.
  async function plug(node, index, nic) {
    const sw = ctx.session.nodes.get(nic.switchId);
    if (!sw?.machine) {
      await command(node, `set_link nic${index} off`);
      appendLog(node, `# eth${index}: switch ${sw?.hostname || nic.switchId} is stopped; the cable is plugged when it starts`);
      return;
    }
    // The monitor splits its command line on spaces; a comma is doubled for QEMU.
    if (/\s/.test(sw.socketDir)) throw new Error('The runtime directory path contains characters the QEMU monitor cannot take.');
    await command(node, `netdev_add vde,id=net${index},sock=${sw.socketDir.replace(/,/g, ',,')},port=${nic.port}`);
    try { await command(node, `netdev_add hubport,id=link${index},hubid=${index},netdev=net${index}`); }
    catch (error) {
      await command(node, `netdev_del net${index}`).catch(() => {});
      throw error;
    }
    node.cables.add(index);
    await command(node, `set_link nic${index} on`);
  }

  async function unplug(node, index) {
    await command(node, `set_link nic${index} off`);
    node.cutAt.set(index, Date.now());
    if (!node.cables.has(index)) return;
    await command(node, `netdev_del link${index}`);
    await command(node, `netdev_del net${index}`);
    node.cables.delete(index);
  }

  async function waitForMonitor(node, machine) {
    const deadline = Date.now() + socketWaitMs;
    while (!fs.existsSync(node.monitorPath)) {
      if (node.machine !== machine) throw new Error('The host stopped.');
      if (Date.now() > deadline) throw new Error('The QEMU monitor did not appear.');
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }

  // Sets the cables of a QEMU process started paused, then lets the guest run. When it fails the
  // process is killed: a host never runs with unknown cables.
  function boot(node) {
    const machine = node.machine;
    const interfaces = node.networkInterfaces.map(nic => ({...nic}));
    node.cables = new Set();
    // When each card was last cut, by index.
    node.cutAt = new Map();
    node.wiringError = null;
    return queued(node, async () => {
      try {
        await waitForMonitor(node, machine);
        for (const [index, nic] of interfaces.entries()) {
          if (node.machine !== machine) return;
          if (nic.switchId === null) await command(node, `set_link nic${index} off`);
          else await plug(node, index, nic);
        }
        await command(node, 'cont');
      } catch (error) {
        if (node.machine !== machine || node.stopping) return;
        node.wiringError = `QEMU error: network setup failed: ${error.message}`;
        appendLog(node, `# ${node.wiringError}`);
        machine.kill('SIGKILL');
      }
    });
  }

  // Whether the saved interfaces of a running host can be applied without a restart: same cards.
  function canApply(node) {
    return node.kind === 'host' && !!node.machine && !!node.activeConfig && !!node.engine?.startsWith('qemu') &&
      !node.stopping && node.networkInterfaces.length === node.activeConfig.networkInterfaces.length;
  }

  function changed(node) {
    return canApply(node) && node.networkInterfaces.some((nic, index) => nic.switchId !== node.activeConfig.networkInterfaces[index].switchId);
  }

  // Moves the cables of a running host to its saved interfaces. A card that fails stays pending
  // (activeConfig keeps what it had); throws after trying the others.
  function apply(node) {
    const machine = node.machine;
    return queued(node, async () => {
      if (node.machine !== machine || !canApply(node)) return;
      const errors = [];
      const failed = (index, error) => {
        appendLog(node, `# eth${index}: cannot change the cable: ${error.message}`);
        errors.push(`eth${index}: ${error.message}`);
      };
      const connected = (index, nic) => {
        const name = nic.switchId && ctx.session.nodes.get(nic.switchId)?.hostname;
        appendLog(node, `# eth${index} ${name ? `connected to switch ${name}` : 'unplugged'}`);
      };
      // Every changed card is unplugged first, so that they share one wait.
      const toPlug = [];
      for (const [index, nic] of node.networkInterfaces.map(item => ({...item})).entries()) {
        const active = node.activeConfig?.networkInterfaces[index];
        if (node.machine !== machine || !active || active.switchId === nic.switchId) continue;
        try {
          await unplug(node, index);
          node.activeConfig.networkInterfaces[index] = {...active, switchId: null, port: null};
          if (nic.switchId !== null) toPlug.push([index, nic]);
          else {
            node.activeConfig.networkInterfaces[index] = {...nic};
            connected(index, nic);
          }
        } catch (error) { failed(index, error); }
      }
      for (const [index, nic] of toPlug) {
        try {
          const wait = (node.cutAt.get(index) || 0) + cutMs - Date.now();
          if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
          if (node.machine !== machine || !node.activeConfig) return;
          await plug(node, index, nic);
          if (node.activeConfig) node.activeConfig.networkInterfaces[index] = {...nic};
          connected(index, nic);
        } catch (error) { failed(index, error); }
      }
      if (errors.length) throw new Error(errors.join('; '));
    });
  }

  // A switch (re)started: the VDE netdevs that pointed at its earlier process are dead, so every
  // running card wired to it is unplugged and plugged again.
  async function switchStarted(sw) {
    const hosts = [...ctx.session.nodes.values()].filter(node => node.kind === 'host' && node.machine && node.engine?.startsWith('qemu'));
    await Promise.all(hosts.map(node => {
      const machine = node.machine;
      return queued(node, async () => {
        for (const [index, nic] of (node.activeConfig?.networkInterfaces || []).entries()) {
          if (node.machine !== machine || nic.switchId !== sw.id) continue;
          await unplug(node, index);
          await plug(node, index, nic);
          appendLog(node, `# eth${index} reconnected to switch ${sw.hostname}`);
        }
      }).catch(error => {
        appendLog(node, `# Cannot reconnect to switch ${sw.hostname}: ${error.message}`);
        publishState(node);
      });
    }));
  }

  return {boot, canApply, changed, apply, switchStarted};
}

module.exports = {createNicWiring};
