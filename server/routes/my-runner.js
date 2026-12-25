'use strict';

// "My runner" (PRN02): the personal runner of the signed-in user (server/personal-runners.js). Open to
// every account; each route acts on the caller's own login only, never on an observed one, and a write
// through an observation is refused. Every change is written to users.log.
//   GET    /api/my-runner          {available, reason, runner, token, limits}
//   POST   /api/my-runner/token    {token, expiresAt, command}: shown once
//   DELETE /api/my-runner/token    cancels the pending token
//   DELETE /api/my-runner          revokes the runner: disconnected, forgotten, its sessions dropped
const express = require('express');
const {publicOrigin} = require('./admin-runners');
const {readChoice} = require('../runner-choice');

function createMyRunnerRouter({personal, userLog = {record() {}}, trustProxy = false}) {
  const router = express.Router();
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (req.observed && !['GET', 'HEAD'].includes(req.method)) return res.status(403).json({error: 'This is your own runner: leave the observation to change it.'});
    next();
  });
  const origin = req => publicOrigin(req, trustProxy);
  // Answers the result of `run`, and logs the action of the user (never a token).
  const logged = (event, run) => (req, res) => {
    const {login} = req.user;
    try {
      const result = run(req);
      userLog.record(login, event, result.runnerId ? {runnerId: result.runnerId} : undefined, 'ok');
      res.json(result);
    } catch (error) {
      userLog.record(login, event, undefined, error);
      res.status(error.status || 500).json({error: error.message});
    }
  };

  router.get('/', (req, res) => res.json(personal.state(req.user.login, origin(req))));
  router.post('/token', logged('create-runner-token', req => personal.createToken(req.user.login, origin(req))));
  router.delete('/token', logged('cancel-runner-token', req => personal.cancelToken(req.user.login)));
  router.delete('/', logged('revoke-runner', req => personal.revoke(req.user.login)));
  return router;
}

// The runner of the caller's session, or of the observed one (read only; an administrator changes it in
// /admin). Served before the session routes, so that it answers while that runner is offline.
//   GET /api/session-runner                 see SessionManager.runnerView
//   PUT /api/session-runner {runner, discardDisks?}   runner: null (automatic), "pool" or a runner ID. 409 while a
//       host is running or busy; 409 with `hosts` when they cannot run on the new runner; 409 with `confirm`
//       when the session would move and discardDisks is not true (see SessionManager.setRunnerChoice)
function createSessionRunnerRouter({manager, userLog = {record() {}}}) {
  const router = express.Router();
  router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  const workspaceOf = req => req.observed || manager.open(req.user.login);
  router.get('/', (req, res) => {
    try { res.json(manager.runnerView(workspaceOf(req))); }
    catch (error) { res.status(error.status || 409).json({error: error.message}); }
  });
  router.put('/', async (req, res) => {
    if (req.observed) return res.status(403).json({error: 'Change the runner of another user\'s session in Admin, Sessions.'});
    const {login} = req.user;
    const request = readChoice(req.body);
    if (!request) return res.status(400).json({error: 'Give the runner: null, "pool" or a runner ID.'});
    const target = {runner: request.choice || 'automatic'};
    try {
      const workspace = workspaceOf(req);
      const {moved = false, warnings = []} = await manager.setRunnerChoice(workspace, request.choice, request);
      workspace.session.touch();
      userLog.record(login, 'session-runner-chosen', {...target, ...(moved ? {moved} : {})}, 'ok');
      res.json({...manager.runnerView(workspace), warnings});
    } catch (error) {
      // A question to confirm is not a failed action.
      if (!error.details?.confirm) userLog.record(login, 'session-runner-chosen', target, error);
      res.status(error.status || 409).json({error: error.message, ...error.details});
    }
  });
  return router;
}

module.exports = {createMyRunnerRouter, createSessionRunnerRouter};
