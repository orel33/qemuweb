'use strict';

// The boot time of a host, written once per start in its Host Log: from the launch of the VM to the first
// login prompt on its boot console (ttyS0), as "# Boot time: 7.2 s (login prompt)". A system that shows no login
// prompt there (OpenWrt) gets no line. The clock restarts at every start, resume, reboot and reset.
const {plainSerialLine} = require('./guest-hook-filter');

// Enough to hold a prompt split across two reads.
const TAIL_LENGTH = 200;

function startBootClock(node) {
  node.bootClock = {startedAt: performance.now(), tail: '', done: false};
}

// Called with the text of the boot console as the browser gets it. Returns the line written, or null.
function watchBootTime(node, text, appendLog) {
  const clock = node.bootClock;
  if (!clock || clock.done || !text) return null;
  clock.tail = (clock.tail + plainSerialLine(text)).slice(-TAIL_LENGTH);
  if (!/(?:^|[\r\n ])login:[ \t]*$/.test(clock.tail)) return null;
  clock.done = true;
  clock.tail = '';
  const line = `# Boot time: ${((performance.now() - clock.startedAt) / 1000).toFixed(1)} s (login prompt)`;
  appendLog(node, line);
  return line;
}

module.exports = {startBootClock, watchBootTime};
