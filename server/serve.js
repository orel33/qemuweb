'use strict';

// The web stack of the server: HTTP server, Socket.IO, sessions, runners and routes. Started by
// server/main.js once the command line and the startup checks have passed (these modules, and
// express above all, are only loaded then, so --help and a bad option answer at once).
const http = require('http');
const path = require('path');
const express = require('express');
const {Server: SocketIoServer} = require('socket.io');
const {RunnerRegistry} = require('./runner-registry');
const {startLocalRunner} = require('./local-runner-token');
const {createRemoteGateway} = require('./remote-gateway');
const {createRunnerStore} = require('./runner-store');
const {createRegistrationTokens} = require('./runner-registration');
const {createRegisterRouter} = require('./routes/runner-register');
const {createPersonalRunners} = require('./personal-runners');
const {createMyRunnerRouter, createSessionRunnerRouter} = require('./routes/my-runner');
const {ServerInstance} = require('./server-instance');
const {createSessionBindings} = require('./session-bindings');
const {removeEmptyDefaultRuntime} = require('../common/runtime-dir');
const {SessionManager} = require('./session-manager');
const {attachSockets} = require('./sockets');
const {attachWsTest} = require('./ws-test');
const {createSessionRouter} = require('./routes');
const {createAuth} = require('./auth');
const {ADMIN_LOG, USERS_LOG, createAudit, createUserLog} = require('./audit');
const {createAdminRouter, observationGate, adminPage} = require('./routes/admin');
const {connectHint} = require('./routes/admin-runners');
const {bannerLines} = require('./listen');
const {createAdminSettings} = require('./admin-settings');
const {serverSpec} = require('./options');
const {runnerHost} = require('../common/bind');

function serve({root, settings}) {
  const {runtime, port, bind} = settings;
  const instance = new ServerInstance({runtimeRoot: runtime, port});

  const app = express();
  const server = http.createServer(app);
  const io = new SocketIoServer(server);

  // --logs (default logs/), created by the startup checks: admin.log (administrator actions) and users.log (user events).
  const logDir = settings.logDir;
  const audit = createAudit({file: path.join(logDir, ADMIN_LOG)});
  const userLog = createUserLog({file: path.join(logDir, USERS_LOG)});

  // One session per user, each with its own HTTP router, executed (once placed) by a runner that dials /runner/connect
  // (server/remote-gateway.js): a registered remote runner, or the local one (--local-runner), started by ./scripts/runner.sh.
  const registry = new RunnerRegistry();
  // The server's own record of which session belongs to whom and to which runner (bindings.json):
  // the only source of the owner of a session adopted after a restart.
  const bindings = createSessionBindings(path.join(runtime, 'bindings.json'));
  const manager = new SessionManager({registry, graceSeconds: settings.runnerGrace, bindings});
  // Every runner has a record in runners.json; the one of the local runner (--local-runner) is created here, with its token file.
  const runnerStore = createRunnerStore(settings.runnersFile);
  let localRunner = null;
  try { if (settings.localRunner) localRunner = startLocalRunner({runtime, store: runnerStore, audit, log: console}); }
  catch (error) {
    console.error(`server: Cannot read or create the local runner token file: ${error.message}`);
    process.exit(1);
  }
  // Every runner, the local one included, dials /runner/connect on this HTTP server, with a token.
  const runnerTokens = createRegistrationTokens();
  const remoteGateway = createRemoteGateway({server, registry, store: runnerStore, trustProxy: settings.trustProxy !== null, localRunner});
  // The command that starts the local runner (null without --local-runner), shown while no runner is online.
  const startHint = localRunner ? connectHint({runners: [], port, runtime: settings.given.has('--runtime') ? runtime : null, localRunner: true, host: runnerHost(bind)}) : null;
  const runnerLabel = entry => `Runner ${entry.name} (${entry.id})`;
  registry.on('online', (entry, hello) => {
    const engines = Array.isArray(hello.engines) ? hello.engines.join(', ') : '';
    console.log(`${runnerLabel(entry)} connected${entry.address ? ` from ${entry.address}` : ''} (engines: ${engines || 'none'}).`);
  });
  registry.on('lost', entry => {
    console.log(`${runnerLabel(entry)} disconnected.${registry.list().some(other => other.state === 'online') || !startHint ? '' : ` Start one with ${startHint}.`}`);
    try { runnerStore.change(entry.id, {lastSeenAt: new Date().toISOString()}); } catch (_) { /* Removed meanwhile. */ }
  });
  manager.on('created', (workspace, {restored}) => {
    const {session, runner} = workspace;
    const lifecycle = {begin: () => manager.beginCreation(workspace), place: () => manager.place(workspace), release: () => manager.release(workspace), reset: by => manager.reset(workspace, by)};
    workspace.router = createSessionRouter({session, runner, userLog, audit, examplesDir: settings.examplesDir, lifecycle});
    // A session restored from bindings.json is not a new session: users.log hears of it when its runner takes it over (below), or drops it.
    if (restored) console.log(`Session ${session.id} of ${workspace.owner} restored offline (runner ${session.runnerId}).`);
  });
  // A session is placed on a runner when it first needs one (its first node, a load).
  manager.on('placed', ({session, owner}) => {
    userLog.record(owner, 'session-placed', {sessionId: session.id, runnerId: session.runnerId});
    console.log(`Session ${session.id} of ${owner} placed on runner ${session.runnerId}.`);
  });
  manager.on('moved', ({session, owner}, from) => console.log(`Session ${session.id} of ${owner} moved from runner ${from} to ${session.runnerId}.`));
  manager.on('reset', ({session, owner}, by) => console.log(`Session ${session.id} of ${owner} reset${by === owner ? '' : ` by ${by}`}.`));
  manager.on('adopted', ({session, owner}) => {
    userLog.record(owner, 'session-adopted', {sessionId: session.id});
    console.log(`Session ${session.id} of ${owner} adopted again from runner ${session.runnerId}.`);
  });
  manager.on('removed', (workspace, by, reason) => {
    userLog.record(workspace.owner, 'session-deleted', {sessionId: workspace.session.id, by, ...(reason ? {reason} : {})});
    if (reason) console.log(`Session ${workspace.session.id} of ${workspace.owner} dropped: ${reason}.`);
  });
  const auth = createAuth({settings, userLog});
  // Express trust proxy (e.g. "loopback" behind nginx), so that req.secure follows X-Forwarded-Proto.
  if (settings.trustProxy !== null) app.set('trust proxy', settings.trustProxy);
  io.use(auth.socketMiddleware);
  const sockets = attachSockets(io, manager, {audit, currentUser: auth.currentUser});
  attachWsTest(io, {socketMiddleware: auth.socketMiddleware, currentUser: auth.currentUser});

  app.use(auth.identify);
  auth.register(app);
  // A runner machine registers with a one-time token, not with a login.
  app.use('/api/runner/register', createRegisterRouter({tokens: runnerTokens, store: runnerStore, audit, userLog,
    allowed: login => auth.currentUser(login, settings.authMode === 'proxy' ? 'proxy' : 'password') !== null}));
  app.use(auth.requireUser);
  app.use(express.json({limit: '6mb'}));
  app.use('/vendor', express.static(path.join(root, 'node_modules/@xterm/xterm')));
  app.use('/vendor-addon-fit', express.static(path.join(root, 'node_modules/@xterm/addon-fit')));
  app.use((req, res, next) => {
    if (['/', '/index.html', '/login.html'].includes(req.path)) res.set('Cache-Control', 'no-store');
    next();
  });
  app.get(['/admin', '/admin.html'], adminPage(root));
  // Shared with the runner, which cannot require from public/.
  app.get('/console-id.js', (_req, res) => res.sendFile(path.join(root, 'common', 'console-id.js')));
  app.use(express.static(path.join(root, 'public')));
  // X-Observe (admins: read-only, or everything with the control lock) and the admin API come before anything that could open or
  // change the caller's own session.
  app.use('/api', observationGate(manager, {control: {admin: sockets.controlAdmin, touch: sockets.controlTouch}}));
  // The user's own runner: before the session routes, which answer 503 while the session's runner is offline.
  const personal = createPersonalRunners({manager, store: runnerStore, tokens: runnerTokens});
  app.use('/api/my-runner', createMyRunnerRouter({personal, userLog, trustProxy: settings.trustProxy !== null}));
  app.use('/api/session-runner', createSessionRunnerRouter({manager, userLog}));
  app.use('/api/admin', createAdminRouter({personal, manager, auth, audit, disconnectUser: sockets.disconnectUser, browsers: sockets.browsers, connections: sockets.connections, logDir, port, host: runnerHost(bind), runtime: settings.given.has('--runtime') ? runtime : null, localRunner: localRunner !== null,
    runnerStore, runnerTokens, runnerGrace: () => settings.runnerGrace, trustProxy: settings.trustProxy !== null,
    serverSettings: createAdminSettings({root, spec: serverSpec(root), settings, localRunner: localRunner !== null,
      apply: {runnerGrace: seconds => manager.setGraceSeconds(seconds)}})}));
  // API requests go to the router of the user's own session (implicit: opened at first use, empty
  // and unplaced, without any runner), or of the observed session. Only the owner's requests count as activity.
  app.use((req, res, next) => {
    if (!req.path.startsWith('/api/')) return next();
    if (req.observed) req.workspace = req.observed;
    else {
      try { req.workspace = manager.open(req.user.login); }
      catch (error) { return res.status(409).json({error: error.message}); }
      req.workspace.session.touch();
    }
    // The runner of a kept or restored session is offline (a network cut, a restart): the page stays and recovers.
    if (!manager.available(req.workspace)) {
      return res.status(503).json({error: req.observed ? 'The runner of this session is offline.' : manager.offlineMessage(req.workspace)});
    }
    req.workspace.router(req, res, next);
  });

  server.on('error', error => {
    if (error.code === 'EADDRINUSE') {
      console.error(`server: Port ${port} is already in use. Stop the existing server or choose another port with --listen.`);
      process.exit(1);
      return;
    }
    if (error.code === 'EADDRNOTAVAIL') {
      console.error(`server: Cannot listen on ${bind}: this machine has no such address. Check it with ip addr, or use --bind 0.0.0.0 for every interface.`);
      process.exit(1);
      return;
    }
    console.error('server: Server error:', error);
    process.exitCode = 1;
  });
  // The sessions of bindings.json come back offline, for their users, until their runners connect (the grace period counts from now).
  manager.restore(runnerId => runnerStore.get(runnerId));
  // HTTP opens at once; a runner may connect at any time (session routes answer 503 until then).
  server.listen(port, bind, onListening);

  function onListening() {
    instance.writeRecords();
    console.log('QemuWeb is ready.');
    for (const line of bannerLines({bind, port})) console.log(line);
    console.log('  Stop               Ctrl+C or ./scripts/stop.sh\n');
    console.log(startHint ? `No runner connected. Start one with ${startHint}, or run ./scripts/start.sh for the server and a runner.\n`
      : 'No runner connected. This server has no local runner (--local-runner): register a remote runner in /admin, Runners.\n');
  }

  process.on('exit', () => {
    instance.removeRecords();
    removeEmptyDefaultRuntime(runtime);
  });

  let shuttingDown = false;
  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    const forceExit = setTimeout(() => process.exit(1), 10000);
    remoteGateway.close();
    io.close(() => {
      clearTimeout(forceExit);
      process.exit(0);
    });
  }
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = {serve};
