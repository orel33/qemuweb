// "Server" tab of /admin: every option of the server (GET /api/admin/settings, server/admin-settings.js) with a
// short comment, its value, unit, default and origin, an input for those that may change while the server runs
// (PATCH), the proxy key reload and the files derived from the options. Text is always set with textContent.
// api(path, options) and cell(content) come from admin.js.

const element = (tag, properties = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), properties);
  node.append(...children);
  return node;
};

const note = text => element('span', {className: 'admin-option-note', textContent: text});

// elements: body (options), files (derived files), status and error. Returns refresh({polling}): a poll does
// nothing, so that a value being typed is never overwritten.
export function createServerPanel({api, cell, elements}) {
  const {body, files, status, error} = elements;

  async function act(request, done) {
    error.hidden = true;
    status.textContent = '';
    try {
      const result = await request();
      await refresh();
      status.textContent = done(result);
    } catch (problem) { error.textContent = problem.message; error.hidden = false; }
  }

  function valueContent(option, proxyKeyReload) {
    const unit = option.unit ? [note(option.unit)] : [];
    if (option.editable) {
      const input = element('input', {type: 'text', value: option.input, spellcheck: false, autocomplete: 'off',
        className: option.unit ? 'admin-option-number' : 'admin-option-text', placeholder: option.input === '' ? 'unset' : ''});
      if (option.unit) input.inputMode = 'decimal';
      input.setAttribute('aria-label', `Value of ${option.flag}`);
      const form = element('form', {className: 'admin-actions'}, input, ...unit,
        element('button', {type: 'submit', className: 'admin-tool act-blue', textContent: 'Apply'}));
      form.addEventListener('submit', event => {
        event.preventDefault();
        act(() => api('/settings', {method: 'PATCH', body: {option: option.flag, value: input.value.trim()}}),
          change => `${change.option}: ${change.from} → ${change.to}`);
      });
      return form;
    }
    const content = element('div', {className: 'admin-actions'}, element('code', {textContent: option.value}), ...unit);
    if (option.missing) content.append(note('not created yet'));
    if (proxyKeyReload && option.flag === '--proxy-key-file') {
      const reload = element('button', {type: 'button', className: 'admin-tool act-blue', textContent: 'Reload', title: 'Read the key file again, without a restart'});
      reload.addEventListener('click', () => act(() => api('/settings/proxy-key/reload', {method: 'POST'}),
        result => `Proxy key file read again: ${result.keys === 1 ? 'one key' : 'two keys'}.`));
      content.append(reload);
    }
    return content;
  }

  function render(data) {
    body.replaceChildren(...data.options.map(option => {
      const name = element('code', {textContent: option.metavar ? `${option.flag} ${option.metavar}` : option.flag, title: option.description});
      const summary = cell(option.summary);
      summary.className = 'admin-option-summary';
      summary.title = option.description;
      const origin = element('div', {textContent: option.source});
      if (!option.editable) origin.append(note('restart required'));
      const row = element('tr', {}, cell(name), summary, cell(valueContent(option, data.proxyKeyReload)),
        cell(option.unit ? `${option.defaultValue} ${option.unit}` : option.defaultValue), cell(origin));
      row.dataset.source = option.source;
      return row;
    }));
    files.replaceChildren(...data.files.map(file => {
      const path = element('div', {}, element('code', {textContent: file.path}));
      if (file.missing) path.append(note('not created yet'));
      const summary = cell(file.summary);
      summary.className = 'admin-option-summary';
      return element('tr', {}, cell(file.label), summary, cell(path));
    }));
  }

  async function refresh({polling = false} = {}) {
    if (polling) return;
    try { render(await api('/settings')); }
    catch (problem) { error.textContent = problem.message; error.hidden = false; }
  }

  return refresh;
}
