const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {parseTopology} = require('../../common/topology');
const {CARD_HEIGHT, CARD_WIDTH, buildGraph, stateOf} = require('../../public/topology-graphic');

function nodesFromFixture(file) {
  const topology = parseTopology(fs.readFileSync(file, 'utf8'), ['debian13-cloud']);
  const switches = topology.switches.map(sw => ({id: sw.name, kind: 'switch', hostname: sw.name, running: true}));
  const portBySwitch = new Map();
  const hosts = topology.hosts.map(host => ({
    id: host.name, kind: 'host', hostname: host.name, osHint: host.system, running: false,
    interfaces: host.switches,
    networkInterfaces: host.switches.map(switchId => {
      const port = (portBySwitch.get(switchId) || 0) + 1;
      portBySwitch.set(switchId, port);
      return {switchId, port};
    })
  }));
  return [...switches, ...hosts];
}

test('the LAN and gateway examples produce a node for every host and switch and a distinct curved path for every NIC', () => {
  for (const [file, expectedSwitches, expectedHosts, expectedLinks] of [
    ['topo/lan.topo', 1, 4, 4],
    ['topo/gw.topo', 2, 4, 5]
  ]) {
    const graph = buildGraph(nodesFromFixture(file));
    assert.equal(graph.switches, expectedSwitches);
    assert.equal(graph.hosts, expectedHosts);
    assert.equal(graph.nodes.length, expectedSwitches + expectedHosts);
    assert.equal(graph.links.length, expectedLinks);
    assert.equal(new Set(graph.links.map(link => link.path)).size, expectedLinks);
    assert.ok(graph.links.every(link => link.path.includes(' C ') && link.port > 0));
  }
});

test('parallel interfaces remain separate and disconnected interfaces have no link', () => {
  const graph = buildGraph([
    {id: 's1', kind: 'switch', hostname: 's1'},
    {id: 'h1', kind: 'host', hostname: 'h1', interfaces: ['s1', 's1', null], networkInterfaces: [
      {switchId: 's1', port: 1}, {switchId: 's1', port: 2}, {switchId: null, port: null}
    ]}
  ]);
  assert.equal(graph.links.length, 2);
  assert.deepEqual(graph.links.map(link => link.nicIndex), [0, 1]);
  assert.notEqual(graph.links[0].path, graph.links[1].path);
  assert.notEqual(graph.links[0].x1, graph.links[1].x1);
  assert.notEqual(graph.links[0].x2, graph.links[1].x2);
});

test('moving nodes updates their Bézier endpoints without changing network links', () => {
  const nodes = [
    {id: 's1', kind: 'switch', hostname: 's1'},
    {id: 'h1', kind: 'host', hostname: 'h1', interfaces: ['s1']}
  ];
  const original = buildGraph(nodes);
  const moved = buildGraph(nodes, new Map([['h1', {x: 400, y: 300}], ['s1', {x: 700, y: 220}]]));
  assert.equal(moved.links.length, original.links.length);
  assert.deepEqual(moved.nodes.map(node => node.id), original.nodes.map(node => node.id));
  assert.equal(moved.nodes.find(node => node.id === 'h1').x, 400);
  assert.equal(moved.nodes.find(node => node.id === 's1').y, 220);
  assert.notEqual(moved.links[0].path, original.links[0].path);
});

test('node positions are not clamped: the world has no edge, whatever the zoom', () => {
  const nodes = [{id: 's1', kind: 'switch', hostname: 's1'}, {id: 'h1', kind: 'host', hostname: 'h1', interfaces: ['s1']}];
  const graph = buildGraph(nodes, new Map([['h1', {x: -5000, y: 9000}]]));
  const host = graph.nodes.find(node => node.id === 'h1');
  assert.equal(host.x, -5000);
  assert.equal(host.y, 9000);
});

test('the default placement keeps every card apart on the example topologies, and manual positions win', () => {
  for (const file of ['topo/lan.topo', 'topo/gw.topo', 'topo/dmz.topo']) {
    const nodes = nodesFromFixture(file);
    const graph = buildGraph(nodes);
    for (const [index, a] of graph.nodes.entries()) {
      for (const b of graph.nodes.slice(index + 1)) {
        assert.ok(Math.abs(a.x - b.x) >= CARD_WIDTH || Math.abs(a.y - b.y) >= CARD_HEIGHT, `${file}: ${a.id} overlaps ${b.id}`);
      }
    }
    const moved = buildGraph(nodes, new Map([[nodes[0].id, {x: 1, y: 2}]]));
    assert.deepEqual(moved.nodes.filter(node => node.manual).map(node => [node.x, node.y]), [[1, 2]]);
  }
});

test('empty and changing node states are represented', () => {
  assert.deepEqual(buildGraph([]).nodes, []);
  assert.equal(stateOf({kind: 'host', running: false, hasLaunched: false}), 'new');
  assert.equal(stateOf({kind: 'switch', running: false, hasLaunched: false}), 'stopped', 'a switch keeps nothing: never new');
  assert.equal(stateOf({running: false, hasLaunched: true}), 'stopped');
  assert.equal(stateOf({running: true}), 'running');
  assert.equal(stateOf({running: true, busy: true, operation: 'stopping'}), 'stopping');
  assert.equal(stateOf({running: false, error: 'failed'}), 'error');
});

test('the floating consoles follow the view state: captured, applied without focus, their controls view controls', () => {
  const workspace = fs.readFileSync('public/workspace.js', 'utf8');
  const floating = fs.readFileSync('public/graphic-console.js', 'utf8');
  const graphic = fs.readFileSync('public/graphic-view.js', 'utf8');
  const html = fs.readFileSync('public/index.html', 'utf8');
  const css = fs.readFileSync('public/css/app.css', 'utf8');
  assert.match(workspace, /windows: floatingWindows\(\),/, 'captureView reads the open windows');
  assert.ok(workspace.indexOf('setFloatingWindows(view.windows)') > workspace.indexOf('setGraphicView(view.mode'), 'applied after the mode');
  assert.match(floating, /setPaneView\(item\.pane, shown, \{focus: false\}\)/);
  for (const control of ['floating-console-close', 'floating-console-switch']) assert.match(html, new RegExp(`class="${control} view-control"`), `a follower cannot use ${control}`);
  // CTL02: the Terminals view hides them without closing them, the Graphic view shows them again.
  assert.match(graphic, /hideFloatingConsole\(\);\s*const leaving = store\.graphicVisible && !visible;\s*store\.graphicVisible = visible;/);
  assert.match(graphic, /if \(visible\) \{ renderGraphic\(\); showFloatingConsole\(\); \}/);
  assert.doesNotMatch(graphic, /closeConsoleWindow/, 'changing the mode never closes one');
  // A follower can neither move, resize nor reorder them; the driver publishes throttled, and at the end of a move.
  assert.match(floating, /event\.target\.closest\('button, select'\) \|\| viewDriven\(\) \|\| narrow\.matches\) return;/);
  assert.match(floating, /if \(event\.button !== 0 \|\| viewDriven\(\) \|\| narrow\.matches\) return;/);
  assert.match(floating, /const RESIZE_EDGES = \['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'\];/);
  assert.match(floating, /const raise = !viewDriven\(\) && windows\.at\(-1\) !== item;/);
  assert.match(css, /body\[data-view-driven="true"\] \.floating-resize \{ display: none; \}/);
  assert.match(floating, /const PUBLISH_INTERVAL = 250;/);
  assert.match(floating, /item\.moving = null;\s*frameChanged\(item\);\s*publishNow\(\);/);
  assert.match(floating, /window\.addEventListener\('resize', \(\) => windows\.forEach\(place\)\);/, 'a window resize is not published');
});

test('GRA02: the windows have panes of their own, the Terminals view is left as it is, a console shown twice is buffered once', () => {
  const workspace = fs.readFileSync('public/workspace.js', 'utf8');
  const floating = fs.readFileSync('public/graphic-console.js', 'utf8');
  const terminal = fs.readFileSync('public/terminal.js', 'utf8');
  const css = fs.readFileSync('public/css/app.css', 'utf8');
  assert.match(floating, /const pane = addPane\(/);
  assert.match(floating, /removePane\(item\.pane\);/);
  assert.match(terminal, /pane\.socket\.disconnect\(\);\s*pane\.element\.remove\(\);\s*pane\.terminal\.dispose\(\);/);
  assert.match(floating, /windows\.length >= ViewState\.MAX_WINDOWS/);
  assert.match(workspace, /export function selectMachine\(id\) \{\s*if \(store\.graphicVisible\) \{ selectGraphicNode\(id\); return; \}/);
  assert.match(workspace, /const preferredId = store\.graphicVisible \? terminalSelection\(\) : wantedId;/);
  assert.match(workspace, /const own = terminalPanes\(\);/, 'assigning the Terminals panes leaves the windows alone');
  const socket = fs.readFileSync('public/socket.js', 'utf8');
  assert.match(socket, /if \(keepsConsole\(pane, event\.nodeId\)\) \{\s*if \(channel === 1\) machine\.serial2/);
  assert.match(css, /@media \(max-width: 640px\) \{\s*\.floating-window \{ left: 0 !important; top: 0 !important; width: 100vw !important;/);
  assert.match(css, /\.floating-window:not\(\[data-front="true"\]\) \{ visibility: hidden; \}/);
});

test('a host card has Play/Stop, Console, Settings, Add interface and Plug buttons, which neither drag the card nor open its details', () => {
  const draw = fs.readFileSync('public/topology-graphic.js', 'utf8');
  const view = fs.readFileSync('public/graphic-view.js', 'utf8');
  assert.deepEqual([...draw.matchAll(/\{name: '([\w-]+)', label: '[^']+', kind: '([\w-]+)'/g)].map(match => [match[1], match[2]]),
    [['power', 'write-action'], ['console', 'view-control'], ['settings', 'write-action'], ['add-nic', 'write-action'], ['plug', 'write-action']]);
  assert.match(draw, /const power = machine\.running \? \{label: 'Stop', symbol: 'pane-stop-icon', state: 'stop'\}/);
  assert.match(view, /if \(button\.dataset\.state === 'stop'\) stopActiveMachine\(\);\s*else startActiveMachine\(\);/);
  assert.match(draw, /const SWITCH_ACTIONS = \['power', 'console', 'plug'\];/, 'no settings and no interface to add on a switch');
  assert.match(draw, /group\.append\(nodeActions\(machine, graph/);
  assert.match(draw, /action\.name === 'plug' && !\(isSwitch \? graph\.hosts : graph\.switches\)/);
  assert.match(draw, /\(machine\.interfaces\?\.length \|\| 0\) >= MAX_INTERFACES/);
  assert.match(view, /event\.target\.closest\('\.graphic-tooltip, \.graphic-popover, \.node-action'\)\) return;/);
  assert.match(view, /\} else if \(action === 'console'\) openFloatingConsole\(id\);\s*else if \(action === 'settings'\) openHostSettings\(\);\s*else if \(action === 'add-nic'\) addInterface\(id\);\s*else if \(action === 'plug'\) startConnectFrom\(id\);/);
});

test('GRA04: a cable is pulled from a plug to the target; the host takes its only free interface, else one is picked', () => {
  const edit = fs.readFileSync('public/graphic-edit.js', 'utf8');
  const css = fs.readFileSync('public/css/app.css', 'utf8');
  assert.match(edit, /else if \(free\.length === 1\) connect\(free\[0\]\);/);
  assert.match(edit, /free\.map\(nic => \(\{label: `eth\$\{nic\}`/, 'only free interfaces are offered');
  assert.doesNotMatch(edit, /New interface'/);
  assert.match(edit, /graphicCanvas\.addEventListener\('pointerdown', pressOnCard, true\);/);
  assert.match(edit, /if \(!dragged\) return;/, 'a click leaves the cable out');
  assert.match(edit, /if \(under && under !== source\) handleEditClick\(\{nodeId: under\}\);\s*if \(!picking\) cancelEditMode\(\);/, 'released elsewhere: dropped');
  assert.match(edit, /const lockedReason = host => \(host\.running \|\| host\.busy \?/);
  assert.doesNotMatch(edit, /chooseRestartTiming|\/reboot/, 'no restart to offer: the host is stopped');
  assert.match(edit, /\(from\.kind === 'switch'\) === \(to\.kind === 'switch'\)\) return false;/);
  assert.match(css, /\.graphic-wire \{[^}]*pointer-events: none/);
});

test('a new node goes to a free place of the visible graph, whole, and covers no other card', () => {
  const {freeSpot} = require('../../public/topology-graphic');
  const area = {left: -800, top: -400, right: 800, bottom: 400};
  assert.deepEqual(freeSpot(area, []), {x: 0, y: 0}, 'the center when it is free');
  const others = [{x: 0, y: 0}];
  for (let n = 0; n < 8; n++) {
    const spot = freeSpot(area, others);
    assert.ok(spot.x - CARD_WIDTH / 2 >= area.left && spot.x + CARD_WIDTH / 2 <= area.right && spot.y - CARD_HEIGHT / 2 >= area.top && spot.y + CARD_HEIGHT / 2 <= area.bottom, `card ${n} is visible`);
    assert.ok(others.every(other => Math.abs(other.x - spot.x) >= CARD_WIDTH || Math.abs(other.y - spot.y) >= CARD_HEIGHT), `card ${n} covers none`);
    others.push(spot);
  }
  const small = {left: 0, top: 0, right: 100, bottom: 100};
  assert.deepEqual(freeSpot(small, []), {x: 50, y: 50}, 'a view smaller than a card: its center');
  assert.notDeepEqual(freeSpot(small, [{x: 50, y: 50}]), {x: 50, y: 50}, 'not exactly on another card');
});

test('the cable being pulled is drawn in the style of the links', () => {
  const {cablePath} = require('../../public/topology-graphic');
  assert.match(cablePath('curved', {x: 0, y: 0}, {x: 300, y: 40}), /^M 0 0 C 150 0, 150 40, 300 40$/);
  assert.equal(cablePath('rectilinear', {x: 0, y: 0}, {x: 300, y: 40}), 'M 0 0 H 150 V 40 H 300');
  assert.equal(cablePath('rectilinear', {x: 0, y: 0}, {x: 40, y: -300}), 'M 0 0 V -150 H 40 V -300');
});

test('Stop of a switch is greyed out while a host connected to it runs, as the runner refuses it', () => {
  const {switchStopBlocker} = require('../../public/topology-graphic');
  const host = (hostname, running, interfaces) => ({kind: 'host', hostname, running, interfaces});
  const nodes = [host('h1', true, ['s1']), host('h2', true, [null, 's1']), host('h3', false, ['s1']), host('h4', true, ['s2']), {kind: 'switch', id: 's1', running: true}];
  assert.equal(switchStopBlocker('s1', nodes), 'Stop the connected hosts first', 'no host name in the reason');
  assert.equal(switchStopBlocker('s3', nodes), '');
  assert.equal(switchStopBlocker('s1', [host('h3', false, ['s1'])]), '', 'stopped hosts do not block');
  for (const file of ['public/workspace.js', 'public/nodes.js']) assert.match(fs.readFileSync(file, 'utf8'), /TopologyGraphic\.switchStopBlocker\(machine\.id, machines\.values\(\)\)/, file);
});

test('Host Settings adds an interface with the button and icon of the host cards', () => {
  assert.match(fs.readFileSync('public/index.html', 'utf8'), /<button id="add-nic" class="add-nic-button" type="button" title="Add a network interface"/);
  assert.match(fs.readFileSync('public/host-settings.js', 'utf8'), /addNic\.append\(TopologyGraphic\.actionIcon\('add-nic'\)\);/);
});

test('the page always opens on the Graphic view, whatever view was saved; the rest of the saved view is restored', () => {
  const workspace = fs.readFileSync('public/workspace.js', 'utf8');
  assert.match(workspace, /applyView\(\{\.\.\.view, mode: 'graphic', linkStyle: graphicLinkPreference\(\)\}\);/);
  assert.match(workspace, /if \(!store\.graphicVisible\) setGraphicView\(true\);\s*pageReady\('view'\);\s*publishView\(\);/);
});

test('the cards stay put when a cable, an interface or a node changes: those never placed are pinned first', () => {
  const {buildGraph: build} = require('../../public/topology-graphic');
  const sw = {id: 's1', kind: 'switch', hostname: 's1', interfaces: []};
  const host = (id, link) => ({id, kind: 'host', hostname: id, interfaces: [link]});
  const places = nodes => new Map(build(nodes).nodes.map(node => [node.id, {x: node.x, y: node.y}]));
  const linked = places([sw, host('h1', 's1'), host('h2', 's1'), host('h3', 's1')]);
  const unplugged = [sw, host('h1', null), host('h2', 's1'), host('h3', 's1')];
  assert.notDeepEqual(places(unplugged), linked, 'the automatic layout depends on the links');
  assert.deepEqual(new Map(build(unplugged, linked).nodes.map(node => [node.id, {x: node.x, y: node.y}])), linked, 'pinned, nothing moves');
  const source = file => fs.readFileSync(`public/${file}.js`, 'utf8');
  assert.match(source('graphic-edit'), /keepShownPositions\(\);\s*const saved = await requestJson\(nodeUrl\(hostId, 'config'\)/);
  assert.match(source('host-settings'), /keepShownPositions\(\);\s*const data = await requestJson\(nodeUrl\(draft\.id, 'config'\), jsonRequest\('PUT'/);
  assert.match(source('nodes'), /keepShownPositions\(\);\s*await requestJson\(nodeUrl\(id\), \{method: 'DELETE'\}/);
});

test('while a host runs, a note above the graph says to stop it before changing its network', () => {
  assert.match(fs.readFileSync('public/index.html', 'utf8'), /<p id="graphic-network-note" role="status" hidden><svg [^\n]*<\/svg>Stop a host before changing its network connection\.<\/p>/);
  assert.match(fs.readFileSync('public/graphic-view.js', 'utf8'), /graphicNetworkNote\.hidden = !graph\.nodes\.some\(node => node\.machine\.kind !== 'switch' && node\.machine\.running\);/);
});

test('the page shows its workspaces once, when the saved view and the node positions are both there', () => {
  const view = fs.readFileSync('public/graphic-view.js', 'utf8');
  assert.match(fs.readFileSync('public/index.html', 'utf8'), /<body data-booting>/);
  assert.match(fs.readFileSync('public/css/app.css', 'utf8'), /body\[data-booting\] #console-workspace, body\[data-booting\] #graphic-workspace, body\[data-booting\] #floating-windows \{ visibility: hidden; \}/);
  assert.match(view, /const awaited = new Set\(\['view', 'layout'\]\);/);
  assert.match(view, /finally \{ pageReady\('layout'\); \}/);
  assert.match(view, /fitPending && !awaited\.has\('layout'\)/, 'not framed on the automatic layout');
  assert.match(view, /\}, BOOT_TIMEOUT\);/, 'never left hidden');
  assert.match(fs.readFileSync('public/workspace.js', 'utf8'), /pageReady\('view'\);/);
});

test('floating consoles can be made see-through, a preference of the browser; CPU and RAM sit by the view menu', () => {
  const html = fs.readFileSync('public/index.html', 'utf8');
  const css = fs.readFileSync('public/css/app.css', 'utf8');
  const floating = fs.readFileSync('public/graphic-console.js', 'utf8');
  assert.match(html, /<button class="pane-opacity-button" type="button" aria-pressed="false"/, 'also usable on a driven page: no view-control');
  assert.match(floating, /localStorage\.setItem\(SEE_THROUGH_KEY, String\(seeThrough\)\)/);
  assert.match(floating, /pane\.fontButtons\[1\]\.after\(opacity\);/, 'with the buttons of the console bar');
  assert.match(floating, /layer\.dataset\.seeThrough = String\(seeThrough\);/);
  assert.match(css, /#floating-windows\[data-see-through="true"\] \.floating-window \{ background: #0b0f1499; \}/);
  assert.match(css, /\.pane-metrics \{ flex: none; margin-left: auto;/);
  assert.match(css, /\.pane-metrics:not\(\[hidden\]\) \+ \.pane-view-menu \{ margin-left: 0; \}/);
});
