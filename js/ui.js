// DOM helpers. All text goes in through textContent, never innerHTML, so
// player names can't inject markup.

/**
 * h('div.card#id', {onclick, class, style, ...attrs}, child, [children], 'text')
 */
export function h(tag, props, ...children) {
  const [, name = 'div', rest = ''] = /^([a-z0-9-]*)(.*)$/i.exec(tag);
  const el = document.createElement(name || 'div');
  for (const part of rest.match(/[.#][^.#]+/g) || []) {
    if (part[0] === '.') el.classList.add(part.slice(1));
    else el.id = part.slice(1);
  }
  if (props && (typeof props !== 'object' || props instanceof Node || Array.isArray(props))) {
    children.unshift(props);
    props = null;
  }
  let value;
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'value') value = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'class') el.className += ` ${v}`;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k in el && typeof v !== 'string') el[k] = v;
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  append(el, children);
  if (value !== undefined) el.value = value; // after children so <select> options exist
  return el;
}

function append(el, kids) {
  for (const c of kids) {
    if (c == null || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export function clear(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
  return el;
}

// ---- Toasts ----
export function toast(message, { actions = [], ms = 3500 } = {}) {
  const host = document.getElementById('toast-host');
  const el = h('div.toast', { role: 'status' }, h('span', message),
    actions.map((a) => h('button.toast-btn', { type: 'button', onclick: () => { a.onClick(); close(); } }, a.label)));
  host.append(el);
  const timer = setTimeout(close, ms);
  function close() {
    clearTimeout(timer);
    el.classList.add('out');
    setTimeout(() => el.remove(), 200);
  }
  return close;
}

// ---- Bottom sheets ----
/** Opens a sheet. build(close) returns its content. Resolves with the close value. */
export function sheet(title, build, { wide = false } = {}) {
  return new Promise((resolve) => {
    const host = document.getElementById('sheet-host');
    const close = (value) => {
      backdrop.remove();
      document.body.classList.remove('sheet-open');
      resolve(value);
    };
    const panel = h('div.sheet', { role: 'dialog', 'aria-modal': 'true', 'aria-label': title, class: wide ? 'wide' : '' },
      h('div.sheet-head',
        h('h2', title),
        h('button.sheet-close', { type: 'button', 'aria-label': 'Close', onclick: () => close(undefined) }, '✕ Close')),
      h('div.sheet-body', build(close)));
    const backdrop = h('div.backdrop', { onclick: (e) => { if (e.target === backdrop) close(undefined); } }, panel);
    host.append(backdrop);
    document.body.classList.add('sheet-open');
    const first = panel.querySelector('input, select, textarea');
    if (first && !first.dataset.noautofocus) setTimeout(() => first.focus(), 50);
  });
}

export function confirmSheet(title, message, { ok = 'OK', danger = false } = {}) {
  return sheet(title, (close) => [
    h('p.sheet-msg', message),
    h('div.row.end',
      h('button.btn', { type: 'button', onclick: () => close(false) }, 'Cancel'),
      h('button.btn', { type: 'button', class: danger ? 'danger' : 'primary', onclick: () => close(true) }, ok)),
  ]).then((v) => v === true);
}

// ---- Form bits ----
export function field(label, input, hint) {
  // Only real form controls get a <label>; wrapping buttons (segmented
  // controls) in a label makes taps get re-sent to the first button.
  const isControl = input instanceof HTMLInputElement || input instanceof HTMLSelectElement || input instanceof HTMLTextAreaElement;
  return h(isControl ? 'label.field' : 'div.field', h('span.field-label', label), input, hint ? h('span.hint', hint) : null);
}

/** Segmented buttons. options: [{value, label}] */
export function segmented(options, value, onChange, { name = '' } = {}) {
  const wrap = h('div.seg', { role: 'radiogroup', 'aria-label': name });
  const render = (v) => {
    clear(wrap);
    for (const o of options) {
      wrap.append(h('button', {
        type: 'button', role: 'radio', 'aria-checked': String(o.value === v),
        class: o.value === v ? 'on' : '',
        onclick: () => { render(o.value); onChange(o.value); },
      }, o.label));
    }
  };
  render(value);
  return wrap;
}

export function toggle(label, checked, onChange) {
  const input = h('input', { type: 'checkbox', checked: !!checked, onchange: (e) => onChange(e.target.checked) });
  return h('label.toggle', h('span', label), input, h('span.switch', { 'aria-hidden': 'true' }));
}

export function setHeader({ title, back, actions = [] }) {
  const bar = clear(document.getElementById('appbar'));
  bar.append(
    back ? h('a.icon-btn.back', { href: back, 'aria-label': 'Back' }, '‹') : h('span.spacer-s'),
    h('div.appbar-title', title),
    h('div.appbar-actions', actions),
  );
}
