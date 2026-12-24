'use strict';

// The body of a runner choice {runner: null | "pool" | "<runner ID>"}: the choice, or undefined when invalid.
const {RUNNER_ID} = require('./runner-store');
const {POOL} = require('./runner-registry');

function readChoice(body) {
  const runner = body?.runner;
  if (Object.keys(body || {}).some(key => key !== 'runner')) return undefined;
  return runner === null || runner === POOL || (typeof runner === 'string' && RUNNER_ID.test(runner)) ? runner : undefined;
}

module.exports = {readChoice};
