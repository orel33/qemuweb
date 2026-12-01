// Floating consoles of the Graphic view: one window per node, at most ViewState.MAX_WINDOWS. Each has
// its own console pane (terminal.js addPane: xterm, socket, view menu, actions, read-only for an
// observer without control); the panes of the Terminals view and its layout are not touched.
// The windows are part of the view state (public/view-state.js, windows: node, view and geometry,
// back to front), so a follower shows them where the driver put them. They show whenever the Graphic
// view shows: the Terminals view hides them and coming back shows them again. A geometry is kept as
// fractions of the Graphic view (browsers differ in size) and turned into pixels on each page. Closing,
// moving, resizing, raising and switching are view controls: a page whose view is driven by the other
// side (body[data-view-driven]) cannot use them. A narrow screen shows the front window alone, full
// screen, with a list of the open ones in its bar.
import {machines, store} from './state.js';
import {addPane, fitTerminal, removePane, setPaneView, usablePaneView} from './terminal.js';
import {selectGraphicNode, viewChanged} from './workspace.js';
import {attachPaneSocket} from './socket.js';
import {markDisabledControls} from './observe.js';

const layer = document.getElementById('floating-windows');
const notice = document.getElementById('floating-windows-notice');
const template = document.getElementById('floating-window-template');
const graphicArea = document.getElementById('graphic-workspace');
const narrow = window.matchMedia('(max-width: 640px)');
// Published at most every PUBLISH_INTERVAL ms while a window moves or is resized, and once
// more at the end of a move.
const PUBLISH_INTERVAL = 250;
// The edges and corners a window is resized from.
const RESIZE_EDGES = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'];
// See-through windows: a preference of this browser for all of them, not part of the view state, so a page
// whose view is driven keeps its own.
const SEE_THROUGH_KEY = 'qemuweb.floatingSeeThrough';
let seeThrough = false;
try { seeThrough = localStorage.getItem(SEE_THROUGH_KEY) === 'true'; } catch (_) { /* Opaque. */ }
const windows = [];    // back to front: {node, geometry, element, bar, title, switcher, pane, origin, moving, observer}
let publishTimer = null;
let noticeTimer = null;

const isShown = () => !layer.hidden;
const viewDriven = () => document.body.dataset.viewDriven === 'true';
const windowOf = nodeId => windows.find(item => item.node === nodeId);

// The open windows as the view state holds them.
export const floatingWindows = () => windows.map(item => ({node: item.node, view: item.pane.view, geometry: item.geometry}));
// The console pane of a node's window, or null.
export const consoleWindowPane = nodeId => windowOf(nodeId)?.pane || null;
export const frontWindowNode = () => windows.at(-1)?.node || null;

const viewport = () => ({width: window.innerWidth, height: window.innerHeight});
const windowPixels = item => ({left: item.element.offsetLeft, top: item.element.offsetTop, width: item.element.offsetWidth, height: item.element.offsetHeight});

function setPixels(item, {width, height, left, top}) {
  Object.assign(item.element.style, {width: `${width}px`, height: `${height}px`, left: `${left}px`, top: `${top}px`});
}

// Puts a window at its geometry, inside this viewport. One never placed opens next to the card of its
// node (above it when there is room), which becomes its geometry.
function place(item) {
  if (!isShown()) return;
  const area = graphicArea.getBoundingClientRect();
  if (item.geometry) setPixels(item, ViewState.geometryPixels(item.geometry, area, viewport()));
  else {
    const card = document.querySelector(`.topology-node[data-node-id="${CSS.escape(item.node)}"] .node-card`);
    // Inside the graph, under its heading and tools.
    const canvas = document.getElementById('graphic-canvas').getBoundingClientRect();
    setPixels(item, ViewState.placeByCard(card?.getBoundingClientRect() || null,
      {left: 8, top: canvas.top + 4, right: window.innerWidth - 8, bottom: window.innerHeight - 8},
      {width: Math.min(680, window.innerWidth - 16), height: Math.min(420, Math.round(window.innerHeight * 0.55))}));
    if (!narrow.matches) item.geometry = ViewState.geometryFraction(windowPixels(item), area);
  }
  requestAnimationFrame(() => fitTerminal(item.pane));
}

// The driver moved or resized a window: its geometry relative to the Graphic view, published
// throttled (publishNow ends a move).
function frameChanged(item) {
  item.geometry = ViewState.geometryFraction(windowPixels(item), graphicArea.getBoundingClientRect()) || item.geometry;
  if (publishTimer === null) publishTimer = setTimeout(publishNow, PUBLISH_INTERVAL);
}
function publishNow() {
  clearTimeout(publishTimer);
  publishTimer = null;
  viewChanged();
}

// The stacking order, and which window is in front.
function stack() {
  windows.forEach((item, index) => {
    const front = index === windows.length - 1;
    item.element.style.zIndex = String(30 + index);
    item.element.dataset.front = String(front);
    item.pane.element.dataset.active = String(front);
  });
  refreshSwitchers();
}

// The titles, and the list of open consoles of a narrow screen (rebuilt only when it changes, so that
// an open list stays open).
function refreshSwitchers() {
  const entries = windows.map(item => ({id: item.node, name: machines.get(item.node)?.hostname || item.node}))
    .sort((a, b) => a.name.localeCompare(b.name));
  const signature = JSON.stringify(entries);
  for (const item of windows) {
    const machine = machines.get(item.node);
    if (!machine) continue;
    item.title.textContent = `${machine.hostname} · ${machine.kind === 'switch' ? 'VDE switch' : machine.osHint}`;
    item.element.setAttribute('aria-label', `Console of ${machine.hostname}`);
    if (item.switcher.dataset.signature !== signature) {
      item.switcher.replaceChildren(...entries.map(entry => new Option(entry.name, entry.id)));
      item.switcher.dataset.signature = signature;
    }
    item.switcher.value = item.node;
  }
}

// Brings a window to the front (not on a driven page, which keeps the driver's order) and selects its node.
export function focusConsoleWindow(nodeId) {
  const item = windowOf(nodeId);
  if (!item) return;
  const raise = !viewDriven() && windows.at(-1) !== item;
  if (!raise && store.activeId === nodeId) return;
  if (raise) {
    windows.splice(windows.indexOf(item), 1);
    windows.push(item);
    stack();
  }
  selectGraphicNode(nodeId);
}

function applySeeThrough() {
  layer.dataset.seeThrough = String(seeThrough);
  for (const item of windows) item.element.querySelector('.pane-opacity-button').setAttribute('aria-pressed', String(seeThrough));
}
function toggleSeeThrough() {
  seeThrough = !seeThrough;
  try { localStorage.setItem(SEE_THROUGH_KEY, String(seeThrough)); } catch (_) { /* Not remembered. */ }
  applySeeThrough();
}

function createWindow(nodeId, geometry) {
  const element = template.content.firstElementChild.cloneNode(true);
  const pane = addPane({view: 'Floating console view', scroll: 'Scroll floating console'});
  const item = {node: nodeId, geometry, element, pane, origin: null, moving: null,
    bar: element.querySelector('.floating-console-bar'), title: element.querySelector('.floating-console-title'),
    switcher: element.querySelector('.floating-console-switch')};
  pane.floating = true;
  pane.machineId = nodeId;
  pane.replaying = true;
  pane.element.hidden = false;
  element.append(pane.element);
  layer.append(element);
  windows.push(item);
  attachPaneSocket(pane);
  element.addEventListener('pointerdown', event => {
    // The close button closes a window without bringing it to the front first.
    if (!event.target.closest('.floating-console-close')) focusConsoleWindow(item.node);
  });
  const opacity = element.querySelector('.pane-opacity-button');
  opacity.addEventListener('click', toggleSeeThrough);
  pane.fontButtons[1].after(opacity);
  element.querySelector('.floating-console-close').addEventListener('click', event => {
    event.stopPropagation();
    closeConsoleWindow(item.node, true);
  });
  item.switcher.addEventListener('change', () => {
    const chosen = item.switcher.value;
    item.switcher.value = item.node;
    focusConsoleWindow(chosen);
  });
  attachMove(item);
  attachResize(item);
  applySeeThrough();
  item.observer = new ResizeObserver(() => fitTerminal(pane));
  item.observer.observe(element);
  return item;
}

function attachMove(item) {
  const {bar, element} = item;
  bar.addEventListener('pointerdown', event => {
    if (event.button !== 0 || event.target.closest('button, select') || viewDriven() || narrow.matches) return;
    event.preventDefault();
    item.origin = {x: event.clientX, y: event.clientY, left: element.offsetLeft, top: element.offsetTop};
    item.moving = event.pointerId;
    bar.setPointerCapture(event.pointerId);
  });
  bar.addEventListener('pointermove', event => {
    if (item.moving !== event.pointerId) return;
    const maxLeft = Math.max(0, window.innerWidth - element.offsetWidth);
    const maxTop = Math.max(0, window.innerHeight - 48);
    element.style.left = `${Math.max(0, Math.min(item.origin.left + event.clientX - item.origin.x, maxLeft))}px`;
    element.style.top = `${Math.max(0, Math.min(item.origin.top + event.clientY - item.origin.y, maxTop))}px`;
    frameChanged(item);
  });
  const stop = event => {
    if (item.moving !== event.pointerId) return;
    item.moving = null;
    frameChanged(item);
    publishNow();
  };
  bar.addEventListener('pointerup', stop);
  bar.addEventListener('pointercancel', stop);
}

// The handles of the edges and corners, as around a desktop window. While one is dragged, the size of
// the terminal in columns and rows is shown.
function attachResize(item) {
  const {element} = item;
  const size = document.createElement('div');
  size.className = 'floating-size';
  size.hidden = true;
  element.append(size);
  for (const edge of RESIZE_EDGES) {
    const handle = document.createElement('div');
    handle.className = 'floating-resize';
    handle.dataset.edge = edge;
    handle.setAttribute('aria-hidden', 'true');
    let start = null;
    handle.addEventListener('pointerdown', event => {
      if (event.button !== 0 || viewDriven() || narrow.matches) return;
      event.preventDefault();
      start = {x: event.clientX, y: event.clientY, rect: windowPixels(item)};
      item.moving = event.pointerId;
      handle.setPointerCapture(event.pointerId);
    });
    handle.addEventListener('pointermove', event => {
      if (!start || item.moving !== event.pointerId) return;
      setPixels(item, ViewState.resizeRect(start.rect, edge, event.clientX - start.x, event.clientY - start.y, viewport()));
      fitTerminal(item.pane);
      size.textContent = `${item.pane.terminal.cols} × ${item.pane.terminal.rows}`;
      size.hidden = false;
      frameChanged(item);
    });
    const stop = event => {
      if (!start || item.moving !== event.pointerId) return;
      start = null;
      item.moving = null;
      size.hidden = true;
      frameChanged(item);
      publishNow();
    };
    handle.addEventListener('pointerup', stop);
    handle.addEventListener('pointercancel', stop);
    element.append(handle);
  }
}

function destroyWindow(item) {
  item.observer.disconnect();
  removePane(item.pane);
  item.element.remove();
  windows.splice(windows.indexOf(item), 1);
}

function showNotice(text) {
  notice.textContent = text;
  notice.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { notice.hidden = true; }, 5000);
}

// Opens the console window of a node (the caller selected it), or brings it to the front.
export function openFloatingConsole(nodeId = store.activeId) {
  if (!nodeId || !machines.has(nodeId)) return;
  let item = windowOf(nodeId);
  if (!item) {
    if (windows.length >= ViewState.MAX_WINDOWS) {
      showNotice(`At most ${ViewState.MAX_WINDOWS} consoles can be open. Close one first.`);
      return;
    }
    item = createWindow(nodeId, null);
    stack();
    place(item);
    markDisabledControls();
    selectGraphicNode(nodeId);
  } else focusConsoleWindow(nodeId);
  if (isShown()) requestAnimationFrame(() => { fitTerminal(item.pane); item.pane.terminal.focus(); });
}

export function closeConsoleWindow(nodeId, returnFocus = false) {
  const item = windowOf(nodeId);
  if (!item) return;
  destroyWindow(item);
  stack();
  if (returnFocus) document.querySelector(`.topology-node[data-node-id="${CSS.escape(nodeId)}"]`)?.focus({preventScroll: true});
  viewChanged();
}

// The Graphic view hides (hideFloatingConsole, before) or shows (showFloatingConsole, after it
// is visible): the windows go with it and stay open. The caller publishes the view.
export function hideFloatingConsole() { layer.hidden = true; }
export function showFloatingConsole() {
  if (!store.graphicVisible) return;
  layer.hidden = false;
  windows.forEach(place);
  refreshSwitchers();
}

// A received or restored list (normalized, back to front): opens, closes, orders and places the
// windows, without taking the focus.
export function setFloatingWindows(list) {
  for (const item of [...windows]) if (!list.some(entry => entry.node === item.node)) destroyWindow(item);
  let created = false;
  const ordered = list.filter(entry => machines.has(entry.node)).map(entry => {
    let item = windowOf(entry.node);
    if (!item) { item = createWindow(entry.node, entry.geometry); created = true; }
    else if (item.moving === null) item.geometry = entry.geometry;
    return {item, view: entry.view};
  });
  windows.splice(0, windows.length, ...ordered.map(({item}) => item));
  stack();
  for (const {item, view} of ordered) {
    if (item.moving === null) place(item);
    const shown = usablePaneView(item.pane, view);
    if (item.pane.view !== shown) setPaneView(item.pane, shown, {focus: false});
  }
  if (created) markDisabledControls();
}

// Keeps the titles up to date, and closes the windows of the nodes that are gone.
export function refreshFloatingConsole() {
  const gone = windows.filter(item => !machines.has(item.node));
  gone.forEach(destroyWindow);
  if (gone.length) { stack(); viewChanged(); }
  else refreshSwitchers();
}

export function initFloatingConsole() {
  // This browser window resized (a follower too): the same geometries in the new pixels, not published.
  window.addEventListener('resize', () => windows.forEach(place));
}
