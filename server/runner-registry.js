'use strict';

// Every runner the control plane knows, each with its own client (server/runner-client.js).
// An entry: {id, name, state, capabilities, runtimeRoot, pid, ownerLogin, paused, registeredAt,
//            address, connectedAt, lostAt, client}
//   state         'starting' until its hello, 'online', then 'lost' once its connection closed
//   capabilities  from hello: engines, kvm, cpus, memoryBytes, images, warnings, limits ({maxSessions})
//   runtimeRoot   the directory the runner announced and pid its process ID: text for the administrator
//                 only, bounded, never opened and never used to decide anything (a hello is untrusted input)
//   paused        drained by an administrator: no new session is placed on it, the running ones continue
//   registeredAt  ordering of the runners for placement ties (the creation time of its record)
//   address       the remote end of the connection (text, bounded), else null
//   ownerLogin    null for a shared runner, else the user of a personal runner: it takes that user's session only
// Nobody is trusted by transport: there is no `trusted` or `local` flag; what a runner may do is
// decided by its record (server/runner-store.js).
// Events: 'online' (entry, hello) on each hello, 'lost' (entry) once the connection closed.
// An entry has the ID of its record ("local" or "r-xxxxxxxx") and, once lost, stays (state 'lost')
// until the runner reconnects: add() then replaces it.
// pickRunner() is the single place where a runner is chosen for a session (when it is placed). Its
// `choice` is what the user or an administrator chose for the session:
//   null      automatic: the user's personal runner when it can take the session, else the shared ones
//   'pool'    the shared runners only
//   <id>      that runner and no other (shared, or the user's own); 503 when it cannot take the session
// Whatever the choice, a personal runner of another user is never a candidate.
const {EventEmitter} = require('events');

const MAX_LIMIT = 1e6;
const MAX_TEXT = 4096;
// The load of a runner without a maxSessions is counted over this nominal capacity, so that it compares
// with the ratio of the limited ones (1 session of 10, not "1" against "9 of 10").
const NOMINAL_SESSIONS = 10;
const POOL = 'pool';

// Text a runner announces for display: printable characters, bounded; else null.
const displayText = value => (typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, '').slice(0, MAX_TEXT) || null : null);

class RunnerRegistry extends EventEmitter {
  constructor() {
    super();
    this.runners = new Map();
  }

  // Registers a runner and its client; a previous entry with the same ID must be lost.
  add({id, client, name = id, paused = false, registeredAt = 0, address = null, ownerLogin = null}) {
    const previous = this.runners.get(id);
    if (previous && previous.state !== 'lost') throw new Error(`Runner ${id} is already registered.`);
    const entry = {id, name, state: 'starting', capabilities: null, runtimeRoot: null, pid: null, ownerLogin, paused, registeredAt, address,
      connectedAt: Date.now(), lostAt: null, client};
    this.runners.set(id, entry);
    client.on('hello', hello => {
      if (entry.state === 'lost') return;
      const {engines, kvm, cpus, memoryBytes, images, warnings, limits, runtimeRoot, pid} = hello;
      entry.runtimeRoot = displayText(runtimeRoot);
      entry.pid = Number.isSafeInteger(pid) && pid > 0 ? pid : null;
      const maxSessions = limits?.maxSessions;
      entry.capabilities = {engines: Array.isArray(engines) ? engines.filter(engine => ['qemu', 'vbox'].includes(engine)) : [],
        kvm: kvm === true, cpus: Number.isSafeInteger(cpus) ? cpus : null,
        memoryBytes: Number.isSafeInteger(memoryBytes) ? memoryBytes : null,
        images: images && typeof images === 'object' && !Array.isArray(images) ? images : {},
        // Text from the runner, shown to the administrator: kept short and bounded.
        warnings: Array.isArray(warnings) ? warnings.filter(item => typeof item === 'string').slice(0, 20).map(item => item.slice(0, 300)) : [],
        limits: {maxSessions: Number.isSafeInteger(maxSessions) && maxSessions > 0 && maxSessions <= MAX_LIMIT ? maxSessions : null}};
      entry.state = 'online';
      this.emit('online', entry, hello);
    });
    client.on('close', () => {
      if (entry.state === 'lost') return;
      entry.state = 'lost';
      entry.lostAt = Date.now();
      this.emit('lost', entry);
    });
    return entry;
  }

  get(id) { return this.runners.get(id) || null; }

  list() { return [...this.runners.values()]; }

  // Forgets a lost runner (an administrator removed it).
  remove(id) {
    const entry = this.runners.get(id);
    if (entry && entry.state === 'lost') this.runners.delete(id);
  }

  // Why a runner cannot take a new session, or null: 'offline', 'not ready', 'paused', 'no engine', 'full (n/max)'.
  problem(entry, sessions = 0) {
    if (entry.state !== 'online') return entry.state === 'lost' ? 'offline' : 'not ready';
    if (entry.paused) return 'paused';
    if (!entry.capabilities.engines.length) return 'no engine';
    const maxSessions = entry.capabilities.limits?.maxSessions ?? null;
    return maxSessions !== null && sessions >= maxSessions ? `full (${sessions}/${maxSessions})` : null;
  }

  // Whether a session of `login` may ever run on this runner (rights only, not its state).
  allows(entry, login) { return entry.ownerLogin === null || entry.ownerLogin === login; }

  // The runner a new session of `login` goes to. `sessionsOf(runnerId)` counts the sessions a
  // runner already holds. Candidates: allowed to the user and the choice, online, not paused, with an
  // engine, under their maxSessions. With no choice, the user's own runner comes first; among the
  // shared ones the least loaded wins (sessions / maxSessions, over NOMINAL_SESSIONS without a limit), a
  // tie goes to the earliest registered. Throws a 503 when there is
  // none; the reasons go to the server log (unless `log` is false: a check, not a placement).
  pickRunner(login, sessionsOf = () => 0, {log = true, choice = null} = {}) {
    if (choice !== null && choice !== POOL) return this.chosenRunner(login, choice, sessionsOf);
    const candidates = [];
    const reasons = [];
    for (const entry of this.runners.values()) {
      // Another user's personal runner is not even mentioned; 'pool' leaves the user's own aside.
      if (!this.allows(entry, login) || (choice === POOL && entry.ownerLogin !== null)) continue;
      const sessions = sessionsOf(entry.id);
      const problem = this.problem(entry, sessions);
      if (problem) reasons.push(`${entry.id}: ${problem}`);
      else candidates.push({entry, own: entry.ownerLogin !== null ? 1 : 0,
        load: sessions / (entry.capabilities.limits?.maxSessions || NOMINAL_SESSIONS)});
    }
    if (!candidates.length) {
      if (log) console.warn(`No runner is available${reasons.length ? ` (${reasons.join('; ')})` : ' (none registered)'}.`);
      const starting = [...this.runners.values()].some(entry => this.allows(entry, login) && entry.state === 'starting');
      throw Object.assign(new Error(starting ? 'The runner is not ready; try again in a moment.' : 'No runner is available.'), {status: 503});
    }
    candidates.sort((a, b) => b.own - a.own || a.load - b.load || a.entry.registeredAt - b.entry.registeredAt);
    return candidates[0].entry;
  }

  // The runner `id` chosen for a session of `login`: 404 when it is not one of theirs (unknown, or another
  // user's personal runner, told alike), 503 when it cannot take the session now.
  chosenRunner(login, id, sessionsOf = () => 0) {
    const entry = this.runners.get(id);
    if (!entry || !this.allows(entry, login)) {
      throw Object.assign(new Error('The chosen runner is not available: choose another one, or Automatic.'), {status: 404});
    }
    const problem = this.problem(entry, sessionsOf(id));
    if (problem) throw Object.assign(new Error(`The runner ${entry.name} cannot take the session (${problem}): choose another one, or Automatic.`), {status: 503});
    return entry;
  }
}

module.exports = {RunnerRegistry, NOMINAL_SESSIONS, POOL};
