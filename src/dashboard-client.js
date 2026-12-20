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

function syncList(next) {
  if (main.isEqualNode(next)) return;
  const focused = document.activeElement.closest('a')?.href;
  main.replaceChildren(...next.childNodes);
  if (focused) {
    Array.from(main.querySelectorAll('a')).find(link => link.href === focused)?.focus({ preventScroll: true });
  }
}

function syncDetail(next, receipt) {
  const current = main.querySelector('.status-current');
  const incoming = next.querySelector('.status-current');
  if (current.dataset.status !== incoming.dataset.status) {
    main.querySelector('.statuses').replaceWith(next.querySelector('.statuses'));
    feedback('.status-bar', '', '');
  }
  for (const selector of ['.detail-head', '.detail-body', '.detail-foot']) {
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
      const next = page.querySelector('main');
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
