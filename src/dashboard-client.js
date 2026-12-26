// Reuse the server-rendered views, including their filters, escaping and CSRF checks.
const main = document.querySelector('main');
const connection = document.querySelector('#connection');
const note = document.querySelector('#note');
const url = new URL(location.href);
if (url.searchParams.has('saved')) {
  // A redirect receipt belongs to one navigation only.
  url.searchParams.delete('saved');
  history.replaceState(null, '', url);
  main.querySelector('.banner')?.remove();
}

function feedback(section, state, message) {
  const output = main.querySelector(section + ' .feedback');
  output.dataset.state = state;
  output.textContent = message;
}

// Server views mark report IDs; each poll enhances its copy the same way so unchanged views compare equal.
function enhance(root) {
  for (const mark of root.querySelectorAll('[data-copy-id]')) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'copy-id';
    button.dataset.copyId = mark.dataset.copyId;
    button.title = 'Copy full report ID';
    button.setAttribute('aria-label', 'Copy report ID ' + mark.dataset.copyId);
    button.textContent = mark.textContent;
    mark.removeAttribute('data-copy-id');
    mark.removeAttribute('title');
    mark.replaceChildren(button);
  }
  return root;
}

const toast = document.createElement('div');
toast.id = 'copy-toast';
toast.setAttribute('role', 'status');
document.body.append(toast);
let toastTimer;

function hideToast() {
  clearTimeout(toastTimer);
  delete toast.dataset.state;
  toast.replaceChildren();
}

// Show the receipt beside the ID that was pressed, never on top of it.
function announce(button, state, message, id) {
  clearTimeout(toastTimer);
  toast.replaceChildren(message);
  if (id) {
    const code = document.createElement('span');
    code.className = 'id';
    code.textContent = id;
    toast.append(' ', code);
  }
  const anchor = button.getBoundingClientRect();
  const box = toast.getBoundingClientRect();
  const gap = 6;
  const top = anchor.top - box.height - gap >= gap ? anchor.top - box.height - gap : anchor.bottom + gap;
  const left = Math.min(Math.max(gap, anchor.left + anchor.width / 2 - box.width / 2), innerWidth - box.width - gap);
  toast.style.top = scrollY + top + 'px';
  toast.style.left = scrollX + left + 'px';
  toast.dataset.state = state;
  toastTimer = setTimeout(hideToast, state === 'error' ? 4000 : 1800);
}

// Fallback for browsers that refuse the async clipboard API on this page.
function copyWithSelection(value) {
  const field = document.createElement('textarea');
  field.value = value;
  field.setAttribute('readonly', '');
  field.className = 'sr-only';
  document.body.append(field);
  field.select();
  try {
    return document.execCommand('copy');
  } finally {
    field.remove();
  }
}

async function copyId(button) {
  const id = button.dataset.copyId;
  let copied = false;
  try {
    await navigator.clipboard.writeText(id);
    copied = true;
  } catch {
    try { copied = copyWithSelection(id); } catch {}
  }
  button.focus({ preventScroll: true });
  if (copied) return announce(button, 'copied', 'Copied', id);
  // The detail view shows the full ID: select it so the person can copy it themselves.
  // The list shows only its start, so point to the report instead.
  if (!button.closest('.facts')) return announce(button, 'error', 'Could not copy. Open the report to copy its full ID.');
  const range = document.createRange();
  range.selectNodeContents(button);
  getSelection().removeAllRanges();
  getSelection().addRange(range);
  announce(button, 'error', 'Could not copy automatically. The ID is selected: press Ctrl+C or ⌘C.');
}

// The ID sits beside the report link, never inside it: copying must not open the report.
main.addEventListener('click', event => {
  const button = event.target.closest('button.copy-id');
  if (!button) return;
  event.preventDefault();
  event.stopPropagation();
  copyId(button);
});

function syncList(next) {
  if (main.isEqualNode(next)) return;
  const active = document.activeElement;
  const link = active.closest('a')?.href;
  const copy = active.closest('button.copy-id')?.dataset.copyId;
  // Preserve the form itself, including focus, selection and in-progress IME text.
  const tools = main.querySelector('[name=tool]');
  const updated = next.querySelector('[name=tool]');
  if (!tools.isEqualNode(updated)) {
    const choice = tools.value;
    tools.replaceChildren(...updated.childNodes);
    tools.value = choice;
  }
  for (const id of ['facets', 'results']) {
    const current = document.getElementById(id);
    const incoming = next.querySelector('#' + id);
    if (current.isEqualNode(incoming)) continue;
    for (const selector of ['.chart-days', '.chart-tools']) {
      const old = current.querySelector(selector);
      const fresh = incoming.querySelector(selector);
      if (old && fresh && old.isEqualNode(fresh)) fresh.replaceWith(old);
    }
    current.replaceChildren(...incoming.childNodes);
  }
  const target = link ? Array.from(main.querySelectorAll('a')).find(a => a.href === link)
    : copy ? Array.from(main.querySelectorAll('button.copy-id')).find(b => b.dataset.copyId === copy)
    : null;
  target?.focus({ preventScroll: true });
}

function syncDetail(next, receipt) {
  const current = main.querySelector('.status-current');
  const incoming = next.querySelector('.status-current');
  if (current.dataset.status !== incoming.dataset.status) {
    main.querySelector('.statuses').replaceWith(next.querySelector('.statuses'));
    feedback('.status-bar', '', '');
  }
  for (const selector of ['.adjacent', '.detail-head', '.detail-body', '.detail-foot']) {
    const old = main.querySelector(selector);
    const fresh = next.querySelector(selector);
    if (!old.isEqualNode(fresh)) old.replaceWith(fresh);
  }
  const record = main.querySelector('.resolution');
  const replacement = next.querySelector('.resolution');
  if (!replacement) record?.remove();
  else if (!record) main.querySelector('.detail-foot').before(replacement);
  else if (!record.isEqualNode(replacement)) record.replaceWith(replacement);

  // Keep the input node, selection and IME composition intact during unrelated updates.
  const value = next.querySelector('#note').value;
  const savedNote = receipt?.field === 'note' && value === receipt.value;
  if (savedNote) dirty = false;
  if (savedNote || value !== note.defaultValue) {
    const editor = note.closest('details');
    main.querySelector('.human-note .details').replaceWith(next.querySelector('.human-note .details'));
    main.querySelector('#note-help').replaceWith(next.querySelector('#note-help'));
    editor.querySelector('summary').hidden = !value;
    editor.open = !value || dirty || (!savedNote && editor.open && !!note.defaultValue);
    note.defaultValue = value;
    if (!dirty) {
      note.value = value;
      feedback('.human-note', '', '');
    } else if (!main.querySelector('.human-note .feedback').textContent) {
      feedback('.human-note', 'error', 'The saved note changed. Review it before replacing it with your draft.');
    }
  }
  if (receipt?.field === 'note') {
    if (savedNote) feedback('.human-note', 'saved', value ? 'Note saved.' : 'Note cleared.');
    else feedback('.human-note', 'error', 'Saved, then changed elsewhere. Review the latest note before saving again.');
  } else if (receipt?.field === 'status') {
    if (incoming.dataset.status === receipt.value) {
      feedback('.status-bar', 'saved', 'Status changed to ' + incoming.textContent + '.');
    } else feedback('.status-bar', 'error', 'Saved, then changed elsewhere. Check the current status.');
  }
  // A restarted dashboard has a new process token.
  for (const token of main.querySelectorAll('[name=csrf]')) token.value = next.querySelector('[name=csrf]').value;
}

let revision = '';
let polling;
let saving = false;
let receipt;
let dirty = false;

// A delayed read may acknowledge only the operation that is still current.
function dismissReceipt() {
  if (receipt) feedback(receipt.section, '', '');
  receipt = undefined;
}

async function refresh() {
  if ((document.hidden && !receipt) || saving || polling) return;
  const request = new AbortController();
  polling = request;
  try {
    const response = await fetch(url, {
      headers: { 'Papercuts-Revision': revision },
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(8000)]),
    });
    if (!response.ok) throw new Error();
    if (response.status !== 204) {
      const page = new DOMParser().parseFromString(await response.text(), 'text/html');
      if (request.signal.aborted) return;
      const next = enhance(page.querySelector('main'));
      if (note) syncDetail(next, receipt);
      else syncList(next);
      receipt = undefined;
      revision = response.headers.get('Papercuts-Revision') || '';
    }
    connection.textContent = '';
  } catch {
    if (request.signal.aborted) return;
    connection.textContent = 'Updates paused. Retrying automatically…';
    if (receipt) feedback(receipt.section, 'saving', 'Saved. Waiting for the latest value…');
  } finally {
    if (polling === request) polling = null;
  }
}

async function save(event) {
  event.preventDefault();
  if (saving) return;
  const form = event.target;
  const body = new URLSearchParams(new FormData(form, event.submitter));
  const isNote = body.has('note');
  const section = isNote ? '.human-note' : '.status-bar';
  const field = isNote ? 'note' : 'status';
  dismissReceipt();
  for (const output of main.querySelectorAll('.feedback[data-state=saved]')) output.textContent = '';
  saving = true;
  polling?.abort();
  polling = null;
  const buttons = main.querySelectorAll('button:not(:disabled)');
  for (const button of buttons) button.disabled = true;
  if (isNote) note.readOnly = true;
  feedback(section, 'saving', 'Saving ' + field + '…');
  let failure = 'Could not confirm ' + field + ' save. Check the latest value and try again.';
  try {
    const response = await fetch(form.action, {
      method: 'POST', body, headers: { 'Papercuts-Save': 'inline' },
      redirect: 'error', signal: AbortSignal.timeout(10000),
    });
    if (response.status !== 204) {
      if (response.status === 400 && isNote) failure = 'Note not saved. Use one line of up to 200 characters.';
      else if (!response.ok) failure = (isNote ? 'Note' : 'Status') + ' not saved. Try again.';
      throw new Error();
    }
    revision = '';
    // Compare against the same visible value as the server's sanitized text.
    const value = body.get(field).trim().replace(/[\u202a-\u202e\u2066-\u2069]/g, '�');
    receipt = { field, section, value };
    feedback(section, 'saving', 'Saved. Checking the latest value…');
  } catch {
    feedback(section, 'error', failure);
  } finally {
    saving = false;
    if (receipt) await refresh();
    else refresh();
    for (const button of buttons) button.disabled = false;
    note.readOnly = false;
  }
}

const explorer = main.querySelector('.explorer');
if (explorer) {
  const { from, to } = explorer.elements;
  const constrainDates = () => {
    from.max = to.value;
    to.min = from.value;
  };
  constrainDates();
  explorer.addEventListener('input', constrainDates);
  // Switching facets applies pending search criteria and starts at page one.
  main.addEventListener('click', event => {
    const link = event.target.closest('.filter a, .chart-tools a, .modes a, .ranges a');
    if (!link || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button) return;
    if (!explorer.reportValidity()) return event.preventDefault();
    const target = new URL(link.href);
    for (const key of ['q', 'tool', 'from', 'to', 'sort', 'note']) {
      if ((key === 'from' || key === 'to') && link.closest('.ranges')) continue;
      if (key === 'tool' && link.closest('.chart-tools')) continue;
      const value = explorer.elements.namedItem(key).value.trim();
      if (value) target.searchParams.set(key, value);
      else target.searchParams.delete(key);
    }
    event.preventDefault();
    location.assign(target);
  });
}

// Relative times advance even while the database revision stays unchanged.
setInterval(() => {
  for (const el of main.querySelectorAll('.age')) {
    const m = Math.max(0, Math.floor((Date.now() - Date.parse(el.dataset.created)) / 60000));
    el.textContent = 'Filed ' + (m < 1 ? 'just now' : m < 60 ? m + 'm ago' :
      m < 1440 ? Math.floor(m / 60) + 'h ago' : Math.floor(m / 1440) + 'd ago');
  }
}, 60000);

enhance(main);

if (note) {
  for (const section of ['.status-bar', '.human-note']) {
    const output = document.createElement('div');
    output.className = 'feedback';
    output.setAttribute('role', 'status');
    main.querySelector(section).append(output);
  }
  note.addEventListener('input', () => {
    dirty = true;
    if (receipt?.field === 'note') dismissReceipt();
    feedback('.human-note', '', '');
  });
  note.addEventListener('invalid', () => feedback('.human-note', 'error', 'Note not saved. Use one line of up to 200 characters.'));
  main.addEventListener('submit', save);
}

setInterval(refresh, 1000);
document.addEventListener('visibilitychange', refresh);
window.addEventListener('pageshow', refresh);
