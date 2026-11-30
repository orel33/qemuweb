const assert = require('node:assert/strict');
const test = require('node:test');
const {read, moduleSource, uiSource} = require('./web-ui-source');

const html = read('index.html');
const ui = uiSource();
const monitorTerminal = require('../../public/monitor-terminal');

test('QEMU monitor capability excludes engines without an HMP monitor', () => {
  assert.equal(monitorTerminal.isSupported({kind: 'host', engine: 'qemu'}), true);
  assert.equal(monitorTerminal.isSupported({kind: 'host', engine: 'qemu-tcg'}), false);
  assert.equal(monitorTerminal.isSupported({kind: 'host', engine: 'vbox'}), false);
  assert.equal(monitorTerminal.isSupported({kind: 'switch', engine: 'qemu'}), false);
});

test('monitor input handles commands, editing, cancellation, and escape sequences', () => {
  assert.deepEqual(monitorTerminal.consumeInput('', 'info status\r'), {
    input: '', echo: 'info status\r\n', command: 'info status', prompt: false
  });
  assert.deepEqual(monitorTerminal.consumeInput('helx', '\x7fp\r'), {
    input: '', echo: '\b \bp\r\n', command: 'help', prompt: false
  });
  assert.deepEqual(monitorTerminal.consumeInput('info', '\x03'), {
    input: '', echo: '^C\r\n', command: null, prompt: true
  });
  assert.deepEqual(monitorTerminal.consumeInput('help', '\x1b[A'), {
    input: 'help', echo: '', command: null, prompt: false
  });
});

test('each console pane owns an in-place Console/Monitor/Log switch and one xterm area', () => {
  // The panes are copies of one template, numbered by pane-element.js.
  const template = html.match(/<template id="console-pane-template">[\s\S]*?<\/template>/)[0];
  assert.match(template, /<section class="console-pane" data-active="false">[\s\S]*class="console-view-toggle"[\s\S]*class="terminal"/);
  for (const pattern of [/class="console-view-toggle"/g, /data-view="console"/g, /data-view="monitor"/g, /data-view="log"/g, /class="terminal"></g]) {
    assert.equal((html.match(pattern) || []).length, 1, String(pattern));
    assert.equal((template.match(pattern) || []).length, 1, String(pattern));
  }
  assert.doesNotMatch(template.slice(template.indexOf('>') + 1), / id="/, 'no ID inside the template: the factory gives them');
  const factory = moduleSource('pane-element');
  for (const id of ['console-session', 'console-view', 'console-state', 'terminal', 'terminal-scroll']) assert.match(factory, new RegExp(`'${id}'`), id);
  assert.match(factory, /element\.id = `console-pane-\$\{index\}`/);
  assert.match(moduleSource('terminal'), /const TERMINAL_PANES = \['Left', 'Right', 'Lower left', 'Lower right'\];/);
  assert.doesNotMatch(html, /id="monitor-panel"|id="show-monitor"/);
  assert.doesNotMatch(html, /id="show-logs"|id="logs-panel"|id="launch-logs"/);
  assert.match(html, /aria-label="Console" title="Console"/);
  assert.match(html, /aria-label="Monitor" title="Monitor"/);
  assert.match(html, /aria-label="Log" title="Log"/);
  // Both consoles of a host (ttyS0, ttyS1) share the SquareTerminal icon.
  for (const [icon, perPane] of [['SquareTerminal', 2], ['MonitorCog', 1], ['FileText', 1]]) {
    assert.equal((html.match(new RegExp(`data-icon="${icon}"`, 'g')) || []).length, perPane);
  }
});

test('Log is read-only and exposes Monitor only when the selected machine supports QEMU HMP', () => {
  assert.match(ui, /else if \(isConsoleView\(pane\.view\)\) \{[\s\S]*?if \(input\) pane\.socket\.emit\('input', input\)/);
  assert.match(ui, /if \(usablePaneView\(pane, view\) !== view\) return/);
  assert.match(ui, /view === 'monitor'\) return MonitorTerminal\.isSupported\(machine\) && \(!observing \|\| canWrite\(\)\) \? view : 'console'/);
  assert.match(ui, /button\.dataset\.view === 'monitor'\) \{[\s\S]*?button\.hidden = !monitorSupported/);
  assert.match(ui, /pane\.view === 'log'\) renderLogView\(pane\)/);
  assert.match(ui, /SessionLog\.reset\(machine\);\s*refreshLogViews\(machine\)/);
});

test('Log view scroll position updates after xterm finishes each write', () => {
  for (const output of ['SessionLog.terminalText(machine)', 'SessionLog.terminalEntry(line)']) {
    const escaped = output.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(ui, new RegExp(`pane\\.terminal\\.write\\(${escaped}, \\(\\) => \\{\\s*pane\\.terminal\\.scrollToBottom\\(\\);\\s*syncConsoleScroll\\(pane\\);\\s*\\}\\);`));
  }
});

test('index.html keeps only the structure and loads the Web UI as an ES module', () => {
  const inlineScripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)]
    .map(match => match[1])
    .filter(source => source.trim());
  assert.deepEqual(inlineScripts, []);
  assert.doesNotMatch(html, /<style/);
  assert.match(html, /<link rel="stylesheet" href="\/css\/app\.css">/);
  assert.match(html, /<script type="module" src="\/app\.js"><\/script>/);
});
