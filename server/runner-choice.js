'use strict';

// The body of a runner choice {runner: null | "pool" | "<runner ID>", discardDisks?: boolean}:
// {choice, discardDisks}, or undefined when invalid.
const {RUNNER_ID} = require('./runner-store');
const {POOL} = require('./runner-registry');

function readChoice(body) {
  const runner = body?.runner;
  const {discardDisks = false} = body || {};
  if (Object.keys(body || {}).some(key => !['runner', 'discardDisks'].includes(key)) || typeof discardDisks !== 'boolean') return undefined;
  return runner === null || runner === POOL || (typeof runner === 'string' && RUNNER_ID.test(runner)) ? {choice: runner, discardDisks} : undefined;
}

module.exports = {readChoice};
