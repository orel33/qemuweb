// Editing in the Graphic view: connect a host interface to a switch, add an interface, remove a link
// (nodes are added with the bottom toolbar and the card buttons). Connecting is pulling a cable from one
// node to the other (a host and a switch, either way): drag from the plug of a card and release on the
// target, or click the plug and click the target. The host's interface is taken at the end: the only free
// one, else the one picked among the free ones. The network of a host changes only while it is stopped. It
// reuses PUT /api/nodes/:nodeId/config of the Host Settings dialog (a host's interfaces are part of its
// configuration; the server assigns the switch port).
import {machines} from './state.js';
import {jsonRequest, nodeUrl, requestJson} from './api.js';
import {canWrite} from './observe.js';
import {openCaptureDialog} from './capture-dialog.js';
import {scheduleSessionSync} from './nodes.js';
import {renderTabs, selectGraphicNode, showStatusError} from './workspace.js';
import {graphicCanvas, graphicGraph, graphicLinkStyle, keepShownPositions, screenPoint, selectedGraphicLink, selectGraphicLink} from './graphic-view.js';

const MAX_INTERFACES = 4;

let source = null;    // the node of the cable being pulled, or null
let pointer = null;   // where the free end of the cable is, in canvas pixels
let aim = null;       // the valid target under it
let pressed = null;   // {x, y, pointerId}: the button pressed on a plug, a cable being dragged if it moves
let picking = false;  // both ends are known, the interface is being chosen
let skipClick = false;
let notice = '';
let noticeTimer = null;
// The pointer moved further than this between press and release was dragging the cable.
const DRAG_SLOP = 6;
const NS = 'http://www.w3.org/2000/svg';

const hint = document.createElement('div');
hint.className = 'graphic-hint';
hint.setAttribute('role', 'status');
hint.hidden = true;
const popover = document.createElement('div');
popover.className = 'graphic-popover';
popover.hidden = true;
// The cable being pulled, drawn over the graph (the graph is redrawn under it).
const wire = document.createElementNS(NS, 'svg');
wire.setAttribute('class', 'graphic-wire');
wire.setAttribute('aria-hidden', 'true');
const wireLine = document.createElementNS(NS, 'path');
const wireEnd = document.createElementNS(NS, 'circle');
wireEnd.setAttribute('r', '5');
wire.append(wireLine, wireEnd);
wire.style.display = 'none';

const nameOf = id => machines.get(id)?.hostname || id;

function dropCable() {
  source = null;
  pointer = null;
  aim = null;
  pressed = null;
  picking = false;
}

// Drops the cable being pulled, if any, and closes the popover.
export function cancelEditMode() {
  dropCable();
  popover.hidden = true;
  refreshEditTools();
}

function hintText() {
  if (!source || picking) return '';
  return `Pull the cable from ${nameOf(source)} to a ${machines.get(source)?.kind === 'switch' ? 'host' : 'switch'} (Esc to cancel).`;
}

// A short message in place of the hint: why a cable was not plugged.
function flash(text) {
  notice = text;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { notice = ''; refreshEditTools(); }, 5000);
  refreshEditTools();
}

const freeInterfaces = machine => (machine.interfaces || []).map((switchId, nic) => (switchId ? null : nic)).filter(nic => nic !== null);

// Whether the cable pulled from the source can end on this node.
function validTarget(nodeId) {
  const from = machines.get(source);
  const to = machines.get(nodeId);
  if (!from || !to || (from.kind === 'switch') === (to.kind === 'switch')) return false;
  return !plugRefusal(from.kind === 'switch' ? to : from);
}

const nodeElement = id => graphicCanvas.querySelector(`.topology-node[data-node-id="${CSS.escape(id)}"]`);

// The cable starts on the plug of its node (on the node itself when the plug is not drawn).
function wireStart() {
  const canvas = graphicCanvas.getBoundingClientRect();
  const plug = nodeElement(source)?.querySelector('.node-action[data-action="plug"]')?.getBoundingClientRect();
  if (plug?.width) return {x: plug.left + plug.width / 2 - canvas.left, y: plug.top + plug.height / 2 - canvas.top};
  const node = graphicGraph?.nodes.find(item => item.id === source);
  return node ? screenPoint(node.x, node.y) : null;
}

function drawCable() {
  for (const element of graphicCanvas.querySelectorAll('.topology-node')) {
    const id = element.dataset.nodeId;
    element.classList.toggle('is-wire-source', id === source);
    element.classList.toggle('is-wire-candidate', !!source && validTarget(id));
    element.classList.toggle('is-wire-target', !!aim && id === aim);
  }
  graphicCanvas.dataset.cable = String(!!source);
  const start = source && pointer && !picking ? wireStart() : null;
  wire.style.display = start ? '' : 'none';
  if (!start) return;
  wireLine.setAttribute('d', TopologyGraphic.cablePath(graphicLinkStyle(), start, pointer));
  wireEnd.setAttribute('cx', pointer.x);
  wireEnd.setAttribute('cy', pointer.y);
  wire.dataset.aimed = String(!!aim);
}

const nodeUnder = event => {
  const element = document.elementFromPoint(event.clientX, event.clientY)?.closest?.('.topology-node');
  return element && graphicCanvas.contains(element) ? element.dataset.nodeId : null;
};

function pullTo(event) {
  const canvas = graphicCanvas.getBoundingClientRect();
  pointer = {x: event.clientX - canvas.left, y: event.clientY - canvas.top};
  const under = nodeUnder(event);
  aim = under && validTarget(under) ? under : null;
  drawCable();
}

function showPopover(kind, wx, wy, title, items) {
  const at = screenPoint(wx, wy);
  const key = `${kind}:${title}:${items.map(item => `${item.label}${item.disabled ? '!' : ''}`).join('|')}`;
  const fresh = popover.dataset.key !== key || popover.hidden;
  popover.dataset.kind = kind;
  popover.dataset.key = key;
  if (fresh) buildPopover(title, items);
  popover.hidden = false;
  const rect = graphicCanvas.getBoundingClientRect();
  popover.style.left = `${Math.max(4, Math.min(at.x, rect.width - popover.offsetWidth - 4))}px`;
  popover.style.top = `${Math.max(4, Math.min(at.y, rect.height - popover.offsetHeight - 4))}px`;
  if (fresh) popover.querySelector('button')?.focus({preventScroll: true});
}

function buildPopover(title, items) {
  popover.replaceChildren();
  const heading = document.createElement('div');
  heading.className = 'popover-title';
  heading.textContent = title;
  popover.append(heading);
  for (const item of items) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = item.label;
    button.className = item.capture ? 'capture-action' : 'write-action';
    button.disabled = !!item.disabled;
    if (item.disabled) button.title = item.disabled;
    button.addEventListener('click', () => { popover.hidden = true; item.run(); });
    popover.append(button);
  }
}

// Why the network of a host cannot change now, or ''. The runner refuses it too.
const lockedReason = host => (host.running || host.busy ? `Stop ${host.hostname} before changing its network.` : '');

// Why a cable cannot go from or to a host, or ''.
const plugRefusal = host => lockedReason(host)
  || (freeInterfaces(host).length ? '' : `${host.hostname} has no free interface: add one or unplug a cable.`);

// Sets interface `nic` of a stopped host to a switch (null: not connected), through the host
// configuration route.
async function setInterface(hostId, nic, switchId) {
  try {
    const data = await requestJson(nodeUrl(hostId, 'config'), {cache: 'no-store'}, 'Cannot load host configuration.');
    const interfaces = [...data.interfaces];
    if (nic > interfaces.length || nic >= MAX_INTERFACES) throw new Error('A host has at most four interfaces.');
    interfaces[nic] = switchId;
    keepShownPositions();
    const saved = await requestJson(nodeUrl(hostId, 'config'), jsonRequest('PUT', {name: data.name, systemId: data.systemId, engine: data.engine,
      settings: data.settings, interfaces, guestMedia: data.guestMedia, startupDiskEnabled: data.startupDiskEnabled}), 'Cannot save host configuration.');
    const machine = machines.get(hostId);
    if (machine) {
      Object.assign(machine, {hostname: saved.name, settings: saved.settings, settingsLoaded: true, interfaces: saved.interfaces,
        networkInterfaces: saved.networkInterfaces, guestMedia: saved.guestMedia, startupDiskEnabled: saved.startupDiskEnabled, pendingRestart: saved.pendingRestart});
    }
    renderTabs();
    scheduleSessionSync();
  } catch (error) {
    showStatusError(error.message);
    scheduleSessionSync();
  }
}

// Both ends are known: the only free interface of the host is plugged, else the user picks one.
function plugHost(host, switchId) {
  const free = freeInterfaces(host);
  const refusal = plugRefusal(host);
  const connect = nic => { cancelEditMode(); setInterface(host.id, nic, switchId); };
  if (refusal) {
    cancelEditMode();
    flash(refusal);
  } else if (free.length === 1) connect(free[0]);
  else {
    const node = graphicGraph?.nodes.find(item => item.id === host.id);
    if (!node) return;
    picking = true;
    aim = null;
    showPopover('pick', node.x + 150, node.y - 50, `${host.hostname} to ${nameOf(switchId)}: which interface?`,
      free.map(nic => ({label: `eth${nic}`, run: () => connect(nic)})));
    refreshEditTools();
  }
}

// The new interface button of a stopped host card: one more card, not connected.
export function addInterface(hostId) {
  const host = machines.get(hostId);
  if (host) return setInterface(hostId, (host.interfaces || []).length, null);
}

// The plug button of a card (also from the keyboard): takes a cable out of that node.
export function startConnectFrom(nodeId) {
  cancelEditMode();
  selectGraphicLink(null);
  source = nodeId;
  refreshEditTools();
}

// Called by the Graphic view for a click on a node (`nodeId`) or on the background. Returns true when
// the cable being pulled used the click.
export function handleEditClick({nodeId}) {
  if (!source) return false;
  // A click on the background drops the cable.
  if (!nodeId) { cancelEditMode(); return true; }
  const machine = machines.get(nodeId);
  if (!machine) return true;
  popover.hidden = true;
  picking = false;
  if (nodeId === source) { refreshEditTools(); return true; }
  const from = machines.get(source);
  if (!from) { cancelEditMode(); return true; }
  if ((from.kind === 'switch') === (machine.kind === 'switch')) { flash('A cable links a host to a switch.'); return true; }
  const [host, switchId] = from.kind === 'switch' ? [machine, source] : [from, nodeId];
  plugHost(host, switchId);
  return true;
}

// A button pressed on a card: on a plug it takes the cable out; with a cable out, a press on a button of a
// valid target plugs it there instead of running the button.
function pressOnCard(event) {
  skipClick = false;
  const node = event.button === 0 && event.target.closest('.topology-node');
  const button = node && event.target.closest('.node-action');
  if (!button) return;
  const id = node.dataset.nodeId;
  const plugging = !!source && !picking && validTarget(id);
  if (!plugging && (button.dataset.action !== 'plug' || button.dataset.blocked || !canWrite())) return;
  event.preventDefault();
  event.stopPropagation();
  skipClick = true;
  if (plugging) { handleEditClick({nodeId: id}); return; }
  selectGraphicNode(id);
  startConnectFrom(id);
  pressed = {x: event.clientX, y: event.clientY, pointerId: event.pointerId};
  pullTo(event);
}

function releaseCable(event) {
  if (!pressed || event.pointerId !== pressed.pointerId) return;
  const dragged = Math.hypot(event.clientX - pressed.x, event.clientY - pressed.y) > DRAG_SLOP;
  pressed = null;
  // A plain click leaves the cable out, following the pointer until the target is clicked.
  if (!dragged) return;
  pullTo(event);
  // Released on a node that cannot take it, the click path says why; elsewhere the cable is dropped.
  const under = aim || nodeUnder(event);
  if (under && under !== source) handleEditClick({nodeId: under});
  if (!picking) cancelEditMode();
}

// Called after each drawing: the hint, the cable and the popover of a selected link.
export function refreshEditTools() {
  hint.textContent = notice || hintText();
  hint.hidden = !hint.textContent;
  drawCable();
  const id = selectedGraphicLink();
  const link = id && graphicGraph?.links.find(item => `${item.hostId}:${item.nicIndex}` === id);
  if (source || !link || !canWrite()) { if (popover.dataset.kind === 'link') popover.hidden = true; return; }
  const portText = link.port == null ? '' : ` port ${link.port}`;
  showPopover('link', link.mid.x, link.mid.y, `${nameOf(link.hostId)} eth${link.nicIndex} ↔ ${nameOf(link.switchId)}${portText}`, [
    {label: 'Capture…', capture: true, run: () => openCaptureDialog(link.hostId, {index: link.nicIndex})},
    {label: 'Remove link', disabled: lockedReason(machines.get(link.hostId)), run: () => { selectGraphicLink(null); setInterface(link.hostId, link.nicIndex, null); }}
  ]);
}

export function initGraphicEdit() {
  graphicCanvas.append(wire, hint, popover);
  graphicCanvas.addEventListener('pointerdown', pressOnCard, true);
  graphicCanvas.addEventListener('click', event => { if (skipClick && event.detail) { skipClick = false; event.stopImmediatePropagation(); } }, true);
  document.addEventListener('pointermove', event => { if (source && !picking) pullTo(event); });
  document.addEventListener('pointerup', releaseCable);
  document.addEventListener('pointercancel', event => { if (pressed?.pointerId === event.pointerId) cancelEditMode(); });
  document.addEventListener('keydown', event => { if (event.key === 'Escape' && source) cancelEditMode(); });
  popover.addEventListener('keydown', event => { if (event.key === 'Escape') { event.stopPropagation(); cancelEditMode(); selectGraphicLink(null); } });
}
