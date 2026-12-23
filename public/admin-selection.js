// Selection of sessions in the Sessions tab of /admin (pure rules, no DOM).

// The header box was set to `checked`: select (or deselect) every selectable login in `selected`.
export function applySelectAll(selected, selectableLogins, checked) {
  for (const login of selectableLogins) {
    if (checked) selected.add(login); else selected.delete(login);
  }
}

// The header box is checked when there is at least one selectable session and all of them are selected.
export function allSelected(selected, selectableLogins) {
  return selectableLogins.length > 0 && selectableLogins.every(login => selected.has(login));
}
