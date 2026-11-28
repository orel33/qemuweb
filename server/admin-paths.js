'use strict';

// The configuration files and directories the server uses, per tab of /admin (GET /api/admin/paths):
// absolute paths, as set by the command line (server/options.js). Paths only, never a content.
// {sessions|accounts|runners|logs: [{label, path, note?, missing}]}; `missing` is true while the file or
// directory does not exist, which is checked at each call.
const fs = require('fs');
const path = require('path');
const {tokenFilePath} = require('../common/local-token');
const {ADMIN_LOG, USERS_LOG} = require('./audit');

// root: the repository (config.json); settings: the server's; localRunner: whether it runs with --local-runner.
function adminPaths({root, settings, localRunner}) {
  const entry = (label, file, note) => ({label, path: path.resolve(file), ...(note ? {note} : {}), missing: !fs.existsSync(file)});
  const {runtime, usersFile, runnersFile, logDir, authMode, proxyKeyFile} = settings;
  return {
    sessions: [
      entry('Server runtime directory', runtime),
      entry('Session bindings', path.join(runtime, 'bindings.json'), 'owner and runner of each placed session; no file while none is placed')
    ],
    accounts: [
      entry('Users file', usersFile, authMode === 'off' ? 'no login is asked with --no-auth' : undefined),
      ...(authMode === 'proxy' ? [entry('Proxy key file', proxyKeyFile)] : [])
    ],
    runners: [
      entry('Runners file', runnersFile),
      entry('System catalog', path.join(root, 'config.json'), 'checked by the server at start; each runner reads its own (--config)'),
      ...(localRunner ? [entry('Local runner token file', tokenFilePath(runtime))] : [])
    ],
    logs: [
      entry('Log directory', logDir),
      entry('Admin log', path.join(logDir, ADMIN_LOG)),
      entry('Users log', path.join(logDir, USERS_LOG))
    ]
  };
}

module.exports = {adminPaths};
