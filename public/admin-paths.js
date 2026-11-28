// The "paths on the server" block of the Sessions, Accounts, Runners and Logs tabs of /admin: one line per
// configuration file or directory the server uses for that tab (GET /api/admin/paths, server/admin-paths.js).

function pathLine({label, path, note, missing}) {
  const term = Object.assign(document.createElement('dt'), {textContent: label});
  const value = document.createElement('dd');
  value.append(Object.assign(document.createElement('code'), {textContent: path}));
  const remarks = [missing ? 'not created yet' : '', note || ''].filter(Boolean).join('; ');
  if (remarks) value.append(Object.assign(document.createElement('span'), {className: 'admin-path-note', textContent: remarks}));
  return [term, value];
}

// Returns refresh(): fetches the paths and fills every list; `lists` maps a tab id to its <dl>.
// A failure leaves the lists as they are (the panel's own refresh reports the server's errors).
export function createPathsPanel({api, lists}) {
  return async function refresh() {
    let paths;
    try { paths = await api('/paths'); } catch (_) { return; }
    for (const [tab, list] of Object.entries(lists)) {
      const entries = paths[tab] || [];
      list.replaceChildren(...entries.flatMap(pathLine));
      list.hidden = !entries.length;
    }
  };
}
