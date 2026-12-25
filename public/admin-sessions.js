// Sessions tab of /admin: the presence of a user and the text of the Runner column (ADM03). A session placed on a runner shows
// the runner's name and ID ("salle-12 (r-1a2b3c4d)"), the local runner "local" (its name is its ID);
// a session without any node is placed on no runner (UXS02): "not placed", with the runner chosen for it
// (PRN01) when there is one: "pool" (the shared runners) or an ID.
export function sessionRunnerLabel({placed, runnerId, runnerName, runnerChoice = null}) {
  if (!placed || !runnerId) {
    if (!runnerChoice) return {text: 'not placed', title: 'No node: the session is placed on no runner'};
    const chosen = runnerChoice === 'pool' ? 'shared runners' : runnerChoice;
    return {text: `not placed (chosen: ${chosen})`, title: `No node: the session will be placed on ${chosen}`};
  }
  const name = runnerName || runnerId;
  return {text: name === runnerId ? runnerId : `${name} (${runnerId})`, title: `Runner ${name}, ID ${runnerId}`};
}

// The mark next to a user: `browsers` counts their connected session pages (main pages, by Socket.IO).
// /admin opens no socket: without such a page, the admin's own row says "this page", never "online".
export function presenceLabel(browsers, own) {
  if (browsers > 0) {
    return {online: true, text: browsers > 1 ? `online ×${browsers}` : 'online', title: `${browsers} session page${browsers === 1 ? '' : 's'} connected`};
  }
  if (own) return {online: false, text: 'this page', title: 'You are on the Admin page; no session page of yours is connected'};
  return {online: false, text: 'offline', title: 'No session page connected; the session keeps running'};
}

// The options of the Runner dialog of a session, from /api/admin/sessions/<login>/runner:
// {value, options: [{value, text}]}. The personal runner is the one of the session's own user.
export function sessionRunnerOptions({choice, options}) {
  const items = [{value: '', text: 'Automatic'}];
  if (options.some(option => option.mine)) items.push({value: 'pool', text: 'Shared runners only'});
  for (const option of options) {
    const owner = option.mine ? ', personal' : '';
    items.push({value: option.id, text: `${option.name} (${option.id}${owner}) · ${option.state === 'available' ? `${option.sessions} session${option.sessions === 1 ? '' : 's'}` : option.state}`,
      disabled: option.state !== 'available'});
  }
  const value = choice || '';
  if (!items.some(item => item.value === value)) items.push({value, text: `${value} (unavailable)`, disabled: true});
  return {value, options: items};
}

// The confirmation of a move of the session of `login`, from the `confirm` of the server's answer.
export function sessionMoveText(login, {runner}) {
  return `Move the session of ${login} to the runner ${runner}? Hosts, switches, cables, startup scripts, settings and positions are kept. `
    + 'The working disks of the hosts and the captures are lost: every host starts again from its base image.';
}
