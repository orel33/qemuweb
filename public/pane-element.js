// The HTML of one console pane, a copy of #console-pane-template (index.html) numbered for its pane.
// terminal.js gives it its terminal, menus and socket.

// Returns the elements of a new pane, not yet in the page. `labels`: {view, scroll}, their accessible names.
export function createPaneElement(index, labels) {
  const element = document.getElementById('console-pane-template').content.firstElementChild.cloneNode(true);
  const part = (selector, id) => {
    const found = element.querySelector(selector);
    found.id = `${id}-${index}`;
    return found;
  };
  element.id = `console-pane-${index}`;
  const title = part('.pane-session-title', 'console-session');
  const viewToggle = part('.console-view-toggle', 'console-view');
  viewToggle.setAttribute('aria-label', labels.view);
  const state = part('.console-pane-state', 'console-state');
  const terminalElement = part('.terminal', 'terminal');
  const scroll = part('.terminal-scroll', 'terminal-scroll');
  scroll.setAttribute('aria-label', labels.scroll);
  return {element, title, viewToggle, viewButtons: [...viewToggle.querySelectorAll('[data-view]')], state, terminalElement, scroll};
}
