'use strict';

// Personal runners (PRN01): what a signed-in user may do with a runner of their own, without an
// administrator. One runner per user; its registration token is valid 15 minutes, single use, at most
// one pending per user (a new one replaces it) and at most DAILY_TOKENS creations per day (counted in
// runners.json). The runner gets the owner's login and accepts only that user's session
// (server/runner-registry.js pickRunner). Nothing here checks what such a runner sends: until SEC03
// personal runners are for trusted users.
//   state(login, origin)      what "My runner" shows: {available, reason, runner, token, limits}
//   createToken(login, origin)  {token, expiresAt, command}: shown once
//   cancelToken(login)        drops the pending token
//   revoke(login)             forgets the runner of the user (disconnected, its sessions dropped)
//   removeAccount(login)      revoke + cancel, when the account is removed
const {summarize, disconnectRevoked, registerCommand} = require('./routes/admin-runners');
const {isLoopbackHostname} = require('../common/bind');

const DAILY_TOKENS = 5;
const TOKEN_MINUTES = 15;
const status = (code, message) => Object.assign(new Error(message), {status: code});

// Why another machine cannot register through `origin` (the address the user reaches the server with), or null.
function unreachableReason(origin) {
  let hostname;
  try { hostname = new URL(origin).hostname; } catch (_) { return 'This server has no address that a runner can use: ask the administrator.'; }
  return isLoopbackHostname(hostname)
    ? `You reach this server through ${hostname}, an address of your own machine that another runner cannot use: the server has no public address for runners (ask the administrator).`
    : null;
}

function createPersonalRunners({manager, store, tokens}) {
  const pendingOf = login => tokens.pending().find(token => token.ownerLogin === login) || null;

  function state(login, origin) {
    const record = store.ownedBy(login);
    const reason = unreachableReason(origin);
    let runner = null;
    if (record) {
      const summary = summarize({entry: manager.registry.get(record.id), record, sessions: manager.sessionsOf(record.id), graceLeft: manager.graceLeft(record.id)});
      // Not the directory, PID or address: the owner knows their machine.
      const {directory: _directory, pid: _pid, address: _address, owner: _owner, ...shown} = summary;
      runner = shown;
    }
    const pending = pendingOf(login);
    return {available: !reason, reason, runner,
      token: pending ? {createdAt: pending.createdAt, expiresAt: pending.expiresAt} : null,
      limits: {perDay: DAILY_TOKENS, usedToday: store.creationsToday(login), lifetimeMinutes: TOKEN_MINUTES}};
  }

  function createToken(login, origin) {
    const reason = unreachableReason(origin);
    if (reason) throw status(409, reason);
    if (store.ownedBy(login)) throw status(409, 'You already have a personal runner: revoke it first.');
    if (store.creationsToday(login) >= DAILY_TOKENS) throw status(429, `You have created ${DAILY_TOKENS} registration tokens today: try again tomorrow, or ask an administrator.`);
    tokens.cancelOwned(login);
    const created = tokens.create({minutes: TOKEN_MINUTES, by: login, ownerLogin: login});
    store.countCreation(login);
    return {token: created.token, expiresAt: created.expiresAt, command: registerCommand(origin, created.token)};
  }

  function cancelToken(login) {
    if (!tokens.cancelOwned(login)) throw status(404, 'No pending registration token.');
    return {cancelled: true};
  }

  // Returns the ID of the runner forgotten, or null.
  function forget(login) {
    const record = store.ownedBy(login);
    if (!record) return null;
    store.remove(record.id);
    disconnectRevoked(manager, record.id);
    return record.id;
  }

  function revoke(login) {
    const runnerId = forget(login);
    if (!runnerId) throw status(404, 'You have no personal runner.');
    return {revoked: true, runnerId};
  }

  function removeAccount(login) {
    tokens.cancelOwned(login);
    return forget(login);
  }

  return {state, createToken, cancelToken, revoke, removeAccount};
}

module.exports = {createPersonalRunners, unreachableReason, DAILY_TOKENS, TOKEN_MINUTES};
