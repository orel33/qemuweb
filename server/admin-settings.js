'use strict';

// The Server tab of /admin (GET and PATCH /api/admin/settings): every option of the server with its value, its
// default and where the value comes from, and the files derived from them. Paths only, never the content of a file.
// An option marked `hot` in server/options.js may change while the server runs: its value is checked as on the
// command line, written to the shared `settings` object (read at each use) and, when a module keeps its own copy,
// handed to apply[key]. A change lasts until the server restarts: the command line stays the only lasting
// configuration.
const fs = require('fs');
const path = require('path');
const {parseValue, shownValue} = require('../common/cli');
const {tokenFilePath} = require('../common/local-token');
const {ADMIN_LOG, USERS_LOG} = require('./audit');

const CHANGED = 'Server tab';

// root: the repository (config.json); spec and settings: the server's command line and its parsed values;
// localRunner: whether it runs with --local-runner.
function createAdminSettings({root, spec, settings, localRunner, apply = {}}) {
  const changed = new Set();

  // --auth and --no-auth set the same value: either one on the command line is its origin.
  const origin = option => {
    if (changed.has(option.flag)) return CHANGED;
    return spec.options.some(other => other.key === option.key && settings.given.has(other.flag)) ? 'command line' : 'default';
  };

  function row(option) {
    const value = settings[option.key];
    return {
      flag: option.flag, metavar: option.metavar, summary: option.summary, description: option.description,
      ...(option.unit ? {unit: option.unit} : {}),
      value: shownValue(option, settings), defaultValue: option.fallback, source: origin(option),
      editable: !!option.hot, ...(option.hot ? {input: value === null ? '' : String(value)} : {}),
      ...(option.kind === 'path' && value !== null ? {missing: !fs.existsSync(value)} : {})
    };
  }

  function files() {
    const entry = (label, file, summary) => ({label, path: path.resolve(file), summary, missing: !fs.existsSync(file)});
    const {runtime, logDir} = settings;
    return [
      entry('Session bindings', path.join(runtime, 'bindings.json'), 'Owner and runner of each placed session; no file while none is placed'),
      ...(localRunner ? [entry('Local runner token', tokenFilePath(runtime), 'Read by the runner of this machine')] : []),
      entry('System catalog', path.join(root, 'config.json'), 'Checked by the server at start; each runner reads its own (--config)'),
      entry('Admin log', path.join(logDir, ADMIN_LOG), 'Administrator actions'),
      entry('Users log', path.join(logDir, USERS_LOG), 'User events')
    ];
  }

  return {
    list: () => ({options: spec.options.map(row), files: files(), proxyKeyReload: settings.authMode === 'proxy'}),
    // {option, from, to}, or an Error with its HTTP status. An empty text unsets an optional option.
    set(flag, text) {
      const option = spec.options.find(item => item.flag === flag);
      if (!option) throw Object.assign(new Error(`Unknown option: ${flag}`), {status: 404});
      if (!option.hot) throw Object.assign(new Error(`${flag} can only be set on the command line: restart the server.`), {status: 409});
      const value = option.optional && text === '' ? null : parseValue(option, text);
      const from = shownValue(option, settings);
      apply[option.key]?.(value);
      settings[option.key] = value;
      changed.add(flag);
      return {option: flag, from, to: shownValue(option, settings)};
    }
  };
}

module.exports = {createAdminSettings};
