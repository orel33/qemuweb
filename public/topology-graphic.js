// Topology overview: layout, link routing and SVG drawing. Positions are in a world coordinate
// system that does not depend on the zoom (the SVG viewport group carries the pan and zoom), so
// there is no frame and no edge: a node can be anywhere. Node positions are browser-local during
// ordinary use; the explicit session archive can carry them to another browser.
(function (root, factory) {
  const icons = typeof module === 'object' && module.exports ? require('./network-node-icons') : root.NetworkNodeIcons;
  const api = factory(icons);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TopologyGraphic = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (NodeIcons) {
  const SVG = 'http://www.w3.org/2000/svg';
  const CARD_WIDTH = 296;
  const CARD_HEIGHT = 112;
  const GAP_X = 56;
  const ROW_GAP = 120;
  const MAX_PER_ROW = 6;
  const SHELF_WIDTH = 2600;
  // The buttons at the top right of a card, left to right (a switch has those of SWITCH_ACTIONS only); graphic-view.js runs them. `kind` is the
  // class that disables them (view-control: opens a window; write-action: changes the host).
  const SWITCH_ACTIONS = ['power', 'console', 'plug'];
  const ACTION_SIZE = 22;
  const ACTION_GAP = 3;
  const MAX_INTERFACES = 4;
  const HOST_ACTIONS = [
    // Play (Resume once started) or Stop, with its icon, according to the host's state (hostActions).
    {name: 'power', label: 'Play', kind: 'write-action'},
    {name: 'console', label: 'Open the console', kind: 'view-control', paths: ['M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z', 'm7 10 3 2.5L7 15', 'M13 15h4']},
    {name: 'settings', label: 'Host Settings', kind: 'write-action', symbol: 'pane-settings-icon'},
    // A network socket and a plus sign.
    {name: 'add-nic', label: 'Add a network interface', kind: 'write-action', paths: ['M2 13h3v-3h6v3h3v8H2z', 'M6 17v1', 'M10 17v1', 'M18 3v9', 'M13.5 7.5h9']},
    {name: 'plug', label: 'Connect to a switch', kind: 'write-action', paths: ['M12 22v-5', 'M9 8V2', 'M15 8V2', 'M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z']}
  ];

  function stateOf(machine) {
    if (machine.error) return 'error';
    if (machine.busy) return machine.operation || 'starting';
    if (machine.running) return 'running';
    // A host without a working disk is new: it starts from its base image. A switch keeps nothing.
    return machine.kind === 'switch' || machine.hasLaunched ? 'stopped' : 'new';
  }

  // ---- Default placement -------------------------------------------------------------------
  // Each connected component is laid out in layers: the BFS levels from its most central node
  // (hosts and switches alternate), ordered by the barycenter of their neighbours to reduce
  // crossings. A level wider than MAX_PER_ROW cards wraps into several rows. Components are
  // packed left to right in shelves.
  function components(ids, adjacency) {
    const seen = new Set();
    const result = [];
    for (const start of ids) {
      if (seen.has(start)) continue;
      const members = [start];
      seen.add(start);
      for (let index = 0; index < members.length; index++) {
        for (const next of adjacency.get(members[index])) if (!seen.has(next)) { seen.add(next); members.push(next); }
      }
      result.push(members);
    }
    return result;
  }

  function levelsFrom(root, adjacency) {
    const depth = new Map([[root, 0]]);
    const queue = [root];
    for (let index = 0; index < queue.length; index++) {
      for (const next of adjacency.get(queue[index])) if (!depth.has(next)) { depth.set(next, depth.get(queue[index]) + 1); queue.push(next); }
    }
    return {depth, order: queue, height: depth.get(queue[queue.length - 1])};
  }

  function layoutComponent(members, adjacency) {
    let best = null;
    for (const candidate of members) {
      const {height} = levelsFrom(candidate, adjacency);
      const degree = adjacency.get(candidate).size;
      if (!best || height < best.height || (height === best.height && degree > best.degree)) best = {id: candidate, height, degree};
    }
    const {depth, order} = levelsFrom(best.id, adjacency);
    const levels = [];
    for (const id of order) (levels[depth.get(id)] ||= []).push(id);
    const index = new Map();
    const reindex = () => levels.forEach(level => level.forEach((id, i) => index.set(id, i / Math.max(1, level.length - 1))));
    reindex();
    const sweep = (level, reference) => {
      const key = id => {
        const refs = [...adjacency.get(id)].filter(other => depth.get(other) === reference);
        return refs.length ? refs.reduce((sum, other) => sum + index.get(other), 0) / refs.length : index.get(id);
      };
      const keys = new Map(level.map(id => [id, key(id)]));
      level.sort((a, b) => keys.get(a) - keys.get(b));
    };
    for (let pass = 0; pass < 4; pass++) {
      for (let i = 1; i < levels.length; i++) { sweep(levels[i], i - 1); reindex(); }
      for (let i = levels.length - 2; i >= 0; i--) { sweep(levels[i], i + 1); reindex(); }
    }
    const positions = new Map();
    let y = 0;
    let width = 0;
    for (const level of levels) {
      const rows = Math.ceil(level.length / MAX_PER_ROW);
      const perRow = Math.ceil(level.length / rows);
      for (let row = 0; row < rows; row++) {
        const items = level.slice(row * perRow, (row + 1) * perRow);
        const rowWidth = items.length * (CARD_WIDTH + GAP_X) - GAP_X;
        width = Math.max(width, rowWidth);
        items.forEach((id, i) => positions.set(id, {x: -rowWidth / 2 + CARD_WIDTH / 2 + i * (CARD_WIDTH + GAP_X), y}));
        y += CARD_HEIGHT + ROW_GAP * (rows > 1 && row < rows - 1 ? 0.35 : 1);
      }
    }
    return {positions, width, height: y - ROW_GAP};
  }

  function autoLayout(machines) {
    const adjacency = new Map(machines.map(machine => [machine.id, new Set()]));
    for (const machine of machines) {
      if (machine.kind === 'switch') continue;
      for (const switchId of machine.interfaces || []) {
        if (!switchId || !adjacency.has(switchId)) continue;
        adjacency.get(machine.id).add(switchId);
        adjacency.get(switchId).add(machine.id);
      }
    }
    const placed = components(machines.map(machine => machine.id), adjacency)
      .map(members => layoutComponent(members, adjacency))
      .sort((a, b) => b.positions.size - a.positions.size);
    const result = new Map();
    let shelfX = 0;
    let shelfY = 0;
    let shelfHeight = 0;
    for (const part of placed) {
      if (shelfX > 0 && shelfX + part.width > SHELF_WIDTH) { shelfX = 0; shelfY += shelfHeight + ROW_GAP; shelfHeight = 0; }
      for (const [id, position] of part.positions) {
        result.set(id, {x: CARD_WIDTH / 2 + 40 + shelfX + part.width / 2 + position.x, y: CARD_HEIGHT / 2 + 40 + shelfY + position.y});
      }
      shelfX += part.width + GAP_X * 2;
      shelfHeight = Math.max(shelfHeight, part.height + CARD_HEIGHT);
    }
    return result;
  }

  // ---- Link routing --------------------------------------------------------------------------
  const NORMALS = {top: [0, -1], bottom: [0, 1], left: [-1, 0], right: [1, 0]};

  // The edge of a card a link leaves by: the one the straight line between the card centers
  // crosses.
  function sidesFor(from, to) {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    if (Math.abs(dy) * CARD_WIDTH >= Math.abs(dx) * CARD_HEIGHT) return dy >= 0 ? ['bottom', 'top'] : ['top', 'bottom'];
    return dx >= 0 ? ['right', 'left'] : ['left', 'right'];
  }

  // Spreads the links of one card edge along it, ordered by where their other end is, so that
  // links leaving the same edge do not cross each other.
  function spreadAttachments(attachments) {
    const groups = new Map();
    for (const item of attachments) {
      const key = `${item.nodeId}:${item.side}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    }
    for (const group of groups.values()) {
      const vertical = group[0].side === 'top' || group[0].side === 'bottom';
      group.sort((a, b) => (vertical ? a.other.x - b.other.x : a.other.y - b.other.y) || a.order - b.order);
      const length = vertical ? CARD_WIDTH : CARD_HEIGHT;
      const step = group.length < 2 ? 0 : Math.min(52, (length - 56) / (group.length - 1));
      group.forEach((item, index) => { item.offset = (index - (group.length - 1) / 2) * step; item.index = index; item.count = group.length; });
    }
  }

  function endpoint(node, side, offset) {
    const half = side === 'top' || side === 'bottom' ? [offset, CARD_HEIGHT / 2 * (side === 'top' ? -1 : 1)] : [CARD_WIDTH / 2 * (side === 'left' ? -1 : 1), offset];
    return {x: node.x + half[0], y: node.y + half[1]};
  }

  // ---- Rectilinear routing -------------------------------------------------------------------
  // A link between two opposite sides drawn with horizontal and vertical segments only. Work is done in
  // a frame where the link leaves `from` towards increasing s (s runs along the leaving axis, v is
  // across it), so that all four side pairs are one case. Each end first leaves its card by a
  // perpendicular stub (STUB px, shrinking to MIN_STUB when the cards are close), then:
  // - aligned ends facing each other: one straight segment;
  // - otherwise a "Z": along the middle run (across the axis), strictly between the two stub ends,
  //   so that it is outside both cards;
  // - cards closer than two minimum stubs, or overlapping along the axis: a detour whose side run
  //   goes around both cards, four bends (when the cards overlap, the last stub is under a card).
  // `spread` staggers the middle run of links that share a card edge: see routeLinks.
  const STUB = 20;
  const MIN_STUB = 14;
  const STAGGER = 6;

  // from and to: {x, y, side, card: {x, y}} (the attachment point, its side, the center of its card).
  // Gives {path, mid}: the SVG path, from `from` to `to`, and the point of its middle run.
  function rectilinearRoute(from, to, spread = 0) {
    const vertical = from.side === 'top' || from.side === 'bottom';
    const dir = (vertical ? NORMALS[from.side][1] : NORMALS[from.side][0]);
    const frame = point => (vertical ? {s: dir * point.y, v: point.x} : {s: dir * point.x, v: point.y});
    const A = frame(from);
    const B = frame(to);
    const out = (s, v) => (vertical ? {x: v, y: dir * s} : {x: dir * s, y: v});
    const gap = B.s - A.s;
    const across = B.v - A.v;
    let points;
    let mid;
    if (gap >= 0 && across === 0) {
      points = [out(A.s, A.v), out(B.s, B.v)];
      mid = out((A.s + B.s) / 2, A.v);
    } else if (gap >= 2 * MIN_STUB) {
      const stub = Math.min(STUB, gap / 2);
      const run = Math.max(A.s + Math.min(MIN_STUB, stub), Math.min(B.s - Math.min(MIN_STUB, stub), A.s + gap / 2 - Math.sign(across) * spread));
      points = [out(A.s, A.v), out(run, A.v), out(run, B.v), out(B.s, B.v)];
      mid = out(run, (A.v + B.v) / 2);
    } else {
      const fromCard = frame(from.card).v;
      const toCard = frame(to.card).v;
      const half = (vertical ? CARD_WIDTH : CARD_HEIGHT) / 2 + STUB;
      const options = [Math.min(fromCard, toCard) - half, Math.max(fromCard, toCard) + half];
      const around = Math.abs(A.v - options[0]) + Math.abs(B.v - options[0]) <= Math.abs(A.v - options[1]) + Math.abs(B.v - options[1]) ? options[0] : options[1];
      const outA = A.s + STUB;
      const outB = B.s - STUB;
      points = [out(A.s, A.v), out(outA, A.v), out(outA, around), out(outB, around), out(outB, B.v), out(B.s, B.v)];
      mid = out((outA + outB) / 2, around);
    }
    const kept = points.filter((point, index) => index === 0 || point.x !== points[index - 1].x || point.y !== points[index - 1].y);
    return {path: kept.map((point, index) => `${index ? 'L' : 'M'} ${point.x} ${point.y}`).join(' '), mid};
  }

  // style: 'curved' (Bézier curves, the default) or 'rectilinear' (rectilinearRoute). In the rectilinear
  // style the middle runs of the links of one card edge would lie on each other, so each end moves its run
  // by STAGGER px per position from the middle of its edge's links (the order given by spreadAttachments):
  // towards the card of its host side for the links that go to the right (or down) of their attachment
  // and the other way for the others, which keeps the fan of a switch's links free of crossings.
  function routeLinks(links, nodes, style = 'curved') {
    const attachments = [];
    for (const link of links) {
      const host = nodes.get(link.hostId);
      const sw = nodes.get(link.switchId);
      [link.hostSide, link.switchSide] = sidesFor(host, sw);
      link.hostEnd = {nodeId: link.hostId, side: link.hostSide, other: sw, order: link.nicIndex * 1000 + (link.port ?? 0), link};
      link.switchEnd = {nodeId: link.switchId, side: link.switchSide, other: host, order: (link.port ?? 1e6) * 1000 + link.nicIndex, link};
      attachments.push(link.hostEnd, link.switchEnd);
    }
    spreadAttachments(attachments);
    for (const link of links) {
      const host = nodes.get(link.hostId);
      const sw = nodes.get(link.switchId);
      const a = endpoint(host, link.hostSide, link.hostEnd.offset);
      const b = endpoint(sw, link.switchSide, link.switchEnd.offset);
      link.x1 = a.x; link.y1 = a.y; link.x2 = b.x; link.y2 = b.y;
      const n1 = NORMALS[link.hostSide];
      const n2 = NORMALS[link.switchSide];
      if (style === 'rectilinear') {
        const place = end => (end.index - (end.count - 1) / 2) * STAGGER;
        const route = rectilinearRoute({...a, side: link.hostSide, card: host}, {...b, side: link.switchSide, card: sw}, place(link.hostEnd) + place(link.switchEnd));
        link.path = route.path;
        link.mid = route.mid;
      } else {
        const reach = Math.max(36, Math.min(150, Math.hypot(b.x - a.x, b.y - a.y) / 2));
        link.path = `M ${a.x} ${a.y} C ${a.x + n1[0] * reach} ${a.y + n1[1] * reach}, ${b.x + n2[0] * reach} ${b.y + n2[1] * reach}, ${b.x} ${b.y}`;
        link.mid = {x: (a.x + b.x) / 2, y: (a.y + b.y) / 2};
      }
      link.hostLabel = labelAt(a, n1);
      link.portLabel = labelAt(b, n2);
      link.addressLabel = addressLabelAt(a, n1, link.hostEnd.index);
      delete link.hostEnd; delete link.switchEnd;
    }
  }

  // Where the label of a link end goes: just outside the card, next to the attachment point.
  function labelAt(point, normal) {
    if (normal[0] !== 0) return {x: point.x + normal[0] * 8, y: point.y - 7, anchor: normal[0] > 0 ? 'start' : 'end'};
    return {x: point.x, y: point.y + (normal[1] < 0 ? -8 : 17), anchor: 'middle'};
  }

  // Where the address of the host end of a link goes: on the other side of the interface label (below it
  // on a left or right edge, farther out on a top or bottom edge), and for the second, fourth... link of a
  // top or bottom edge one row farther, because the links of one edge are only 52 px apart and an address
  // is wider than that.
  function addressLabelAt(point, normal, index = 0) {
    if (normal[0] !== 0) return {x: point.x + normal[0] * 8, y: point.y + 17, anchor: normal[0] > 0 ? 'start' : 'end'};
    const row = (index % 2) * 12;
    return {x: point.x, y: normal[1] < 0 ? point.y - 20 - row : point.y + 29 + row, anchor: 'middle'};
  }

  // ---- Guest addresses -----------------------------------------------------------------------
  // What the guest reports about itself (machine.addresses = {"<nic index>": ["ip/prefix"]}, from the
  // runner: docs/guest-agent.md). Informational only and drawn as text; the runner validated it already,
  // and the same pattern is checked again here. Nothing is shown for a stopped host.
  const ADDRESS = /^[0-9a-f:.]{2,45}\/\d{1,3}$/i;
  function addressesOf(machine, nicIndex) {
    const list = machine.running ? machine.addresses?.[nicIndex] : null;
    return Array.isArray(list) ? list.filter(text => typeof text === 'string' && ADDRESS.test(text)).slice(0, 4) : [];
  }
  // The text under an interface label: the first address, and how many others there are.
  function addressText(list) {
    return list.length ? `${list[0]}${list.length > 1 ? ` +${list.length - 1}` : ''}` : '';
  }

  // ---- Graph ---------------------------------------------------------------------------------
  // options.specs(machine) gives {memory, cpus} of a host (MB, vCPUs) when known; options.linkStyle is
  // 'curved' (default) or 'rectilinear'.
  function buildGraph(inputNodes, positions = new Map(), options = {}) {
    const machines = [...inputNodes];
    const defaults = autoLayout(machines);
    const byId = new Map(machines.map(machine => [machine.id, machine]));
    const nodes = new Map();
    for (const machine of machines) {
      const place = defaults.get(machine.id);
      const stored = positions.get(machine.id);
      const manual = Number.isFinite(stored?.x) && Number.isFinite(stored?.y);
      nodes.set(machine.id, {
        id: machine.id, machine, state: stateOf(machine), manual,
        x: manual ? stored.x : place.x, y: manual ? stored.y : place.y,
        specs: machine.kind === 'switch' ? null : (options.specs?.(machine) || null)
      });
    }
    const links = [];
    for (const machine of machines) {
      if (machine.kind === 'switch') continue;
      (machine.interfaces || []).forEach((switchId, nicIndex) => {
        if (!switchId || byId.get(switchId)?.kind !== 'switch') return;
        const portInfo = machine.networkInterfaces?.[nicIndex];
        links.push({hostId: machine.id, switchId, nicIndex, port: portInfo?.switchId === switchId ? portInfo.port : null});
      });
    }
    routeLinks(links, nodes, options.linkStyle);
    const hosts = machines.filter(machine => machine.kind !== 'switch').length;
    return {nodes: [...nodes.values()], links, hosts, switches: machines.length - hosts};
  }

  // Where to put a new card so that it shows: the free place closest to the center of `area` {left, top,
  // right, bottom} (the visible part of the graph, in world coordinates) where the whole card fits without
  // covering another one (`others`: their centers {x, y}). With no free place, near the center, shifted so
  // as not to hide a card exactly.
  function freeSpot(area, others) {
    const center = {x: (area.left + area.right) / 2, y: (area.top + area.bottom) / 2};
    const step = {x: (CARD_WIDTH + 32) / 2, y: (CARD_HEIGHT + 40) / 2};
    const columns = Math.floor((area.right - area.left) / 2 / step.x);
    const rows = Math.floor((area.bottom - area.top) / 2 / step.y);
    const candidates = [];
    for (let column = -columns; column <= columns; column++) {
      for (let row = -rows; row <= rows; row++) candidates.push({x: center.x + column * step.x, y: center.y + row * step.y});
    }
    const distance = point => Math.hypot(point.x - center.x, point.y - center.y);
    const inside = point => point.x - CARD_WIDTH / 2 >= area.left && point.x + CARD_WIDTH / 2 <= area.right
      && point.y - CARD_HEIGHT / 2 >= area.top && point.y + CARD_HEIGHT / 2 <= area.bottom;
    const free = point => others.every(other => Math.abs(other.x - point.x) >= CARD_WIDTH + 16 || Math.abs(other.y - point.y) >= CARD_HEIGHT + 24);
    const found = candidates.sort((a, b) => distance(a) - distance(b)).find(point => inside(point) && free(point));
    const shift = (others.length % 5) * 24;
    return found || {x: center.x + shift, y: center.y + shift};
  }

  // The path of the cable being pulled from `from` to `to`, in the style of the links: a Bézier curve, or
  // horizontal and vertical segments. It leaves and arrives along the axis where the ends are farthest apart.
  function cablePath(style, from, to) {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const vertical = Math.abs(dy) >= Math.abs(dx);
    if (style === 'rectilinear') {
      const middle = vertical ? from.y + dy / 2 : from.x + dx / 2;
      return vertical ? `M ${from.x} ${from.y} V ${middle} H ${to.x} V ${to.y}` : `M ${from.x} ${from.y} H ${middle} V ${to.y} H ${to.x}`;
    }
    const reach = Math.sign(vertical ? dy : dx) * Math.max(36, Math.min(150, Math.hypot(dx, dy) / 2));
    const [x, y] = vertical ? [0, reach] : [reach, 0];
    return `M ${from.x} ${from.y} C ${from.x + x} ${from.y + y}, ${to.x - x} ${to.y - y}, ${to.x} ${to.y}`;
  }

  // The bounding box of the cards, in world coordinates, or null for an empty graph.
  function boundsOf(graph) {
    if (!graph.nodes.length) return null;
    let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
    for (const node of graph.nodes) {
      minX = Math.min(minX, node.x - CARD_WIDTH / 2); maxX = Math.max(maxX, node.x + CARD_WIDTH / 2);
      minY = Math.min(minY, node.y - CARD_HEIGHT / 2 - 18); maxY = Math.max(maxY, node.y + CARD_HEIGHT / 2 + 18);
    }
    return {minX, minY, maxX, maxY};
  }

  // ---- Drawing -------------------------------------------------------------------------------
  function element(tag, attrs = {}, value) {
    const node = document.createElementNS(SVG, tag);
    for (const [key, attribute] of Object.entries(attrs)) node.setAttribute(key, String(attribute));
    if (value !== undefined) node.textContent = value;
    return node;
  }

  function short(value, limit) {
    const text = String(value || '');
    return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
  }

  function memoryText(megabytes) {
    return megabytes >= 1024 ? `${Math.round(megabytes / 102.4) / 10} GB` : `${megabytes} MB`;
  }

  // The text lines of a node card (and its tooltip): what the machine is, what it has, how it
  // is connected, with the addresses the guest agent reports (addressesOf).
  function describe(node, graph) {
    const machine = node.machine;
    const isSwitch = machine.kind === 'switch';
    const mine = graph.links.filter(link => (isSwitch ? link.switchId : link.hostId) === node.id);
    const nicCount = isSwitch ? mine.length : (machine.interfaces || []).length;
    const byId = id => graph.nodes.find(item => item.id === id)?.machine;
    const specs = [];
    if (node.specs?.memory) specs.push(memoryText(node.specs.memory));
    if (node.specs?.cpus) specs.push(`${node.specs.cpus} CPU${node.specs.cpus > 1 ? 's' : ''}`);
    const interfaces = isSwitch
      ? mine.map(link => `port ${link.port ?? '?'}: ${byId(link.hostId)?.hostname} eth${link.nicIndex}`)
      : (machine.interfaces || []).map((switchId, index) => {
        const sw = byId(switchId);
        const port = machine.networkInterfaces?.[index]?.port;
        const addresses = addressesOf(machine, index);
        const target = switchId === 'nat' ? 'Internet (NAT)' : (sw ? `${sw.hostname}${port == null ? '' : ` port ${port}`}` : 'not connected');
        return `eth${index}: ${target}${addresses.length ? ` · ${addresses.join(' ')}` : ''}`;
      });
    return {
      kind: isSwitch ? 'VDE switch' : (machine.osHint || 'Host'),
      resources: isSwitch ? `${mine.length} port${mine.length === 1 ? '' : 's'} in use` : (specs.join(' · ') || 'Resources unknown'),
      links: isSwitch ? '' : `${mine.length}/${nicCount} NIC${nicCount === 1 ? '' : 's'} linked`,
      interfaces
    };
  }

  function drawNode(node, graph, selectedId, recording) {
    const machine = node.machine;
    const isSwitch = machine.kind === 'switch';
    const iconType = NodeIcons.typeForMachine(machine.kind);
    const iconStyle = NodeIcons.styles[iconType];
    const info = describe(node, graph);
    const group = element('g', {class: `topology-node ${isSwitch ? 'topology-switch' : 'topology-host'}`, transform: `translate(${node.x}, ${node.y})`, tabindex: '0', role: 'button',
      'aria-label': `${machine.hostname}, ${isSwitch ? 'switch' : 'host'}, ${node.state}. Enter opens its console.`, 'aria-pressed': String(node.id === selectedId)});
    group.dataset.nodeId = node.id;
    group.dataset.state = node.state;
    if (node.id === selectedId) group.classList.add('is-selected');
    const left = -CARD_WIDTH / 2;
    const top = -CARD_HEIGHT / 2;
    group.append(element('rect', {x: left, y: top, width: CARD_WIDTH, height: CARD_HEIGHT, rx: 12, class: 'node-card'}));
    group.append(element('circle', {cx: left + 34, cy: top + 28, r: 17, fill: iconStyle.badgeFill}));
    const icon = NodeIcons.create(iconType);
    icon.setAttribute('x', String(left + 22));
    icon.setAttribute('y', String(top + 16));
    icon.setAttribute('aria-hidden', 'true');
    group.append(icon);
    // The name leaves room for the buttons (the whole name is in the hover details).
    group.append(element('text', {x: left + 60, y: top + 34, class: 'node-name'}, short(machine.hostname, isSwitch ? 15 : 10)));
    group.append(nodeActions(machine, graph, -left - 8, top + 10));
    const detail = (y, text, extra = {}) => group.append(element('text', {x: left + 20, y: top + y, class: 'node-detail', ...extra}, text));
    detail(58, short(info.kind, 34));
    detail(76, info.resources);
    group.append(element('circle', {cx: left + 25, cy: top + 94, r: 4.5, class: 'node-dot'}));
    group.append(element('text', {x: left + 36, y: top + 98, class: 'node-status'}, node.state.toUpperCase()));
    if (info.links) group.append(element('text', {x: -left - 14, y: top + 98, class: 'node-detail', 'text-anchor': 'end'}, info.links));
    if (recording?.node(node.id)) {
      group.classList.add('is-recording');
      group.append(recordingMark(-left - 22, top + 48));
    }
    return group;
  }

  // Why a switch cannot be stopped now, or '': as the runner, which refuses while a host connected to it
  // runs. `machines` are the nodes of the session.
  function switchStopBlocker(switchId, machines) {
    const used = [...machines].some(machine => machine.kind !== 'switch' && machine.running && (machine.interfaces || []).includes(switchId));
    return used ? 'Stop the connected hosts first' : '';
  }

  // The icon of a card button, for the same button elsewhere (Host Settings).
  function actionIcon(name) {
    const action = HOST_ACTIONS.find(item => item.name === name);
    const icon = element('svg', {viewBox: '0 0 24 24', class: 'node-action-icon', 'aria-hidden': 'true'});
    if (action.symbol) icon.append(element('use', {href: `#${action.symbol}`}));
    else for (const d of action.paths) icon.append(element('path', {d}));
    return icon;
  }

  function nodeActions(machine, graph, right, y) {
    const isSwitch = machine.kind === 'switch';
    const offered = isSwitch ? HOST_ACTIONS.filter(action => SWITCH_ACTIONS.includes(action.name)) : HOST_ACTIONS;
    const actions = element('g', {class: 'node-actions'});
    const power = machine.running ? {label: 'Stop', symbol: 'pane-stop-icon', state: 'stop'}
      : {label: machine.hasLaunched && machine.kind !== 'switch' ? 'Resume' : 'Play', symbol: 'pane-play-icon', state: 'play'};
    offered.forEach((entry, index) => {
      const action = entry.name === 'power' ? {...entry, ...power}
        : entry.name === 'plug' && isSwitch ? {...entry, label: 'Connect a host'} : entry;
      const x = right - (offered.length - index) * (ACTION_SIZE + ACTION_GAP) + ACTION_GAP;
      // Why the button does nothing now, or ''. The network of a host changes only while it is stopped.
      const networkAction = !isSwitch && (action.name === 'add-nic' || action.name === 'plug');
      const reason = networkAction && (machine.running || machine.busy) ? 'Stop the host to change its network'
        : action.name === 'plug' && !(isSwitch ? graph.hosts : graph.switches) ? `Add a ${isSwitch ? 'host' : 'switch'} first`
        : action.name === 'plug' && !isSwitch && !(machine.interfaces || []).some(switchId => !switchId) ? 'No free interface: add one or unplug a cable'
        : action.name === 'add-nic' && (machine.interfaces?.length || 0) >= MAX_INTERFACES ? `A host has at most ${MAX_INTERFACES} interfaces`
          : action.name === 'power' && machine.busy ? 'Wait for the current action to finish'
            : action.name === 'power' && isSwitch && machine.running ? switchStopBlocker(machine.id, graph.nodes.map(node => node.machine)) : '';
      const label = reason || action.label;
      const button = element('g', {class: `node-action ${action.kind}`, transform: `translate(${x}, ${y})`, tabindex: '0', role: 'button',
        'aria-label': `${label}: ${machine.hostname}`});
      button.dataset.action = action.name;
      if (action.state) button.dataset.state = action.state;
      if (reason) button.dataset.blocked = 'true';
      button.append(element('title', {}, label), element('rect', {width: ACTION_SIZE, height: ACTION_SIZE, rx: 5}));
      // The icon of the state for Play and Stop, else the action's own.
      const icon = action.state ? element('svg', {viewBox: '0 0 24 24', class: 'node-action-icon', 'aria-hidden': 'true'}) : actionIcon(action.name);
      if (action.state) icon.append(element('use', {href: `#${action.symbol}`}));
      for (const [key, value] of Object.entries({x: 3.5, y: 3.5, width: 15, height: 15})) icon.setAttribute(key, String(value));
      button.append(icon);
      actions.append(button);
    });
    return actions;
  }

  // The "recording" sign: a red dot (it pulses unless the user asks for less motion) and REC.
  function recordingMark(x, y) {
    const mark = element('g', {class: 'rec-mark', transform: `translate(${x}, ${y})`});
    mark.append(element('circle', {r: 5, class: 'rec-dot'}), element('text', {x: -9, y: 4, 'text-anchor': 'end', class: 'rec-text'}, 'REC'), element('title', {}, 'Recording a capture'));
    return mark;
  }

  function drawLink(link, graph, selectedLink, recording) {
    const group = element('g', {class: 'topology-link'});
    group.dataset.linkId = `${link.hostId}:${link.nicIndex}`;
    if (selectedLink === group.dataset.linkId) group.classList.add('is-selected');
    group.append(element('path', {d: link.path, class: 'link-hit'}));
    group.append(element('path', {d: link.path, class: 'link-line'}));
    const host = graph.nodes.find(node => node.id === link.hostId).machine;
    const sw = graph.nodes.find(node => node.id === link.switchId).machine;
    const text = (label, content) => element('text', {x: label.x, y: label.y, 'text-anchor': label.anchor, class: 'link-label'}, content);
    group.append(text(link.hostLabel, `eth${link.nicIndex}`), text(link.portLabel, link.port == null ? 'port?' : `#${link.port}`));
    const addresses = addressesOf(host, link.nicIndex);
    if (addresses.length) group.append(element('text', {x: link.addressLabel.x, y: link.addressLabel.y, 'text-anchor': link.addressLabel.anchor, class: 'link-label link-address'}, addressText(addresses)));
    const mac = host.networkInterfaces?.[link.nicIndex]?.mac;
    const details = [`${host.hostname} eth${link.nicIndex} ↔ ${sw.hostname}${link.port == null ? '' : ` port ${link.port}`}`];
    if (addresses.length) details.push(...addresses);
    if (typeof mac === 'string' && /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(mac)) details.push(`MAC ${mac}`);
    group.append(element('title', {}, details.join('\n')));
    if (recording?.link(link.hostId, link.nicIndex)) {
      group.classList.add('is-recording');
      group.append(recordingMark(link.mid.x, link.mid.y));
    }
    return group;
  }

  // Replaces the drawing in `container` (other children, such as the tooltip, stay). view is the
  // {x, y, k} of the viewport: a translation in pixels and the zoom factor.
  function draw(container, nodes, positions, options = {}) {
    const graph = buildGraph(nodes, positions, options);
    for (const old of container.querySelectorAll(':scope > .topology-svg, :scope > .graphic-empty')) old.remove();
    if (!graph.nodes.length) {
      const empty = document.createElement('div');
      empty.className = 'graphic-empty';
      empty.innerHTML = '<img src="/favicon.svg" alt=""><h2>No network yet</h2><p>Add a host or switch, or load a .topo file to see it here.</p>';
      container.prepend(empty);
      return graph;
    }
    const view = options.view || {x: 0, y: 0, k: 1};
    const svg = element('svg', {role: 'group', 'aria-label': `Network topology: ${graph.hosts} hosts, ${graph.switches} switches, ${graph.links.length} connected interfaces`});
    svg.classList.add('topology-svg');
    const viewport = element('g', {class: 'topology-viewport'});
    const links = element('g', {class: 'topology-links'});
    for (const link of graph.links) links.append(drawLink(link, graph, options.selectedLink, options.recording));
    const layer = element('g', {class: 'topology-nodes'});
    for (const node of graph.nodes) layer.append(drawNode(node, graph, options.selectedId, options.recording));
    viewport.append(links, layer);
    svg.append(viewport);
    container.prepend(svg);
    applyView(svg, view);
    return graph;
  }

  // Pans and zooms an already drawn SVG without redrawing it.
  function applyView(svg, view) {
    svg.querySelector('.topology-viewport')?.setAttribute('transform', `translate(${view.x} ${view.y}) scale(${view.k})`);
    svg.dataset.zoom = view.k < 0.6 ? 'far' : 'near';
  }

  return {CARD_WIDTH, CARD_HEIGHT, rectilinearRoute, freeSpot, cablePath, switchStopBlocker, actionIcon, buildGraph, boundsOf, describe, draw, applyView, stateOf, addressesOf, addressText};
});
