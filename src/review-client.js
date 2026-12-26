// Saved views are opt-in and kept in this browser. Draft notes stay only in memory.
function showViews() {
  const shelf = main.querySelector('.savedViews');
  if (!shelf) return;
  const hint = main.querySelector('.viewHint');
  const key = 'papercuts.views';
  let views;
  try {
    views = JSON.parse(localStorage.getItem(key) || '[]');
    if (!Array.isArray(views) || views.some(v => typeof v !== 'string' || !v.startsWith('/?'))) return;
  } catch { return; }
  const current = new URL(location.href);
  current.searchParams.delete('page');
  current.searchParams.sort();
  const path = '/' + current.search;
  shelf.hidden = false;
  function update(next) {
    try { localStorage.setItem(key, JSON.stringify(next)); }
    catch { hint.textContent = 'Browser storage unavailable.'; return; }
    showViews();
  }
  const add = shelf.querySelector('.saveView');
  shelf.replaceChildren(add);
  add.disabled = path === '/' || views.includes(path);
  add.onclick = () => update([...views, path]);
  hint.textContent = 'Saved on this browser, including any search text.';
  for (const view of views) {
    const link = document.createElement('a');
    link.href = view;
    link.textContent = [...new URL(link.href).searchParams].filter(([,value]) => value)
      .map(([name,value]) => name + ' · ' + value).join(' / ') || 'All reports';
    if (view === path) link.setAttribute('aria-current','page');
    const remove = document.createElement('button');
    remove.className = 'removeView';
    remove.textContent = '×';
    remove.setAttribute('aria-label','Remove saved view ' + link.textContent);
    remove.onclick = () => update(views.filter(item => item !== view));
    shelf.append(link,remove);
  }
}
let editing = false;
function protectDraft(event) {
  if (!editing && !saving) return;
  event.preventDefault();
  event.returnValue = true;
}

function reviewEditor(body, doc, row) {
  const form = document.createElement('form');
  form.className = 'quickReview';
  form.innerHTML = `<label>Status<select><option value="new">New</option><option value="reviewing">Reviewing</option><option value="resolved">Resolved</option></select></label>
    <label>Human note<input type="text" autocomplete="off" aria-describedby="meter"></label>
    <div id="meter" class="noteMeter"></div>
    <div class="reviewActions"><button class="saveReview">Save</button>
    <button class="advance">Save &amp; next</button><button class="discard" type="button">Reset</button></div>
    <p class="reviewMessage" role="status"></p>`;
  const status = form.querySelector('select');
  const input = form.querySelector('input');
  const output = form.querySelector('.reviewMessage');
  const initial = doc.querySelector('.status-current').dataset.status;
  const original = doc.querySelector('#note').value;
  const timestamp = doc.querySelector('.fact time').dateTime;
  const csrf = doc.querySelector('[name=csrf]').value;
  const href = row.querySelector('.summary a').href;
  status.value = initial;
  input.value = original;
  function update() {
    const size = [...input.value].length;
    input.setAttribute('aria-invalid', String(size > 200));
    editing = input.value !== original || status.value !== initial;
    form.querySelector('.noteMeter').textContent = size + ' / 200 · Omit sensitive data';
    for (const button of form.querySelectorAll('.saveReview,.advance')) button.disabled = !editing || size > 200 || output.dataset.state === 'conflict';
    form.querySelector('.discard').disabled = !editing;
    if (output.dataset.state !== 'conflict') {
      output.dataset.state = size > 200 ? 'error' : 'draft';
      output.textContent = size > 200 ? 'Shorten the note to 200 characters.' : editing ? 'Unsaved changes' : '';
    }
  }
  update();
  form.oninput = update;
  form.querySelector('.discard').onclick = () => {
    editing = false;
    if (output.dataset.state === 'conflict') {
      revision = '';
      refresh();
    } else {
      status.value = initial;
      input.value = original;
      update();
      input.focus();
    }
  };
  form.addEventListener('keydown', event => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing) {
      event.preventDefault();
      const button = form.querySelector('.advance');
      if (!button.disabled) form.requestSubmit(button);
    }
  });
  form.onsubmit = async event => {
    event.preventDefault();
    if (!editing || saving || [...input.value].length > 200) return;
    const advance = event.submitter?.classList.contains('advance');
    const endpoint = new URL(href);
    endpoint.pathname += '/review';
    const payload = new URLSearchParams({csrf, status:status.value, note:input.value,
      updated:timestamp, priorStatus:initial, priorNote:original});
    saving = true;
    polling?.abort();
    polling = null;
    for (const control of form.elements) control.disabled = true;
    output.textContent = 'Saving…';
    try {
      const response = await fetch(endpoint, {method:'POST',body:payload,redirect:'error',signal:AbortSignal.timeout(10000)});
      if (response.status !== 204) {
        output.dataset.state = response.status === 409 ? 'conflict' : 'error';
        output.textContent = response.status === 409
          ? 'This report changed elsewhere. Copy your draft, then reset to load the latest version.'
          : 'Review not saved. Check the note and try again.';
        return;
      }
      editing = false;
      const items = rows();
      const index = items.indexOf(row);
      if (advance) selected = items[index+1]?.querySelector('a').href || items[index-1]?.querySelector('a').href || href;
      revision = '';
      output.textContent = 'Review saved.';
    } catch {
      output.dataset.state = 'error';
      output.textContent = 'Save could not be confirmed. Your draft is still here.';
    } finally {
      saving = false;
      for (const control of form.elements) control.disabled = !editing;
      if (output.dataset.state === 'conflict') {
        form.querySelector('.saveReview').disabled = true;
        form.querySelector('.advance').disabled = true;
      }
    }
    if (!editing) {
      await refresh();
      const receipt = main.querySelector('.reviewReceipt');
      receipt.textContent = 'Saved · ' + row.querySelector('.summary').textContent;
      const next = main.querySelector('.selected');
      if (!next) {
        receipt.tabIndex = -1;
        receipt.focus();
      } else {
        next.scrollIntoView({block:'nearest'});
        panel().querySelector('.closePeek').focus({preventScroll:true});
      }
    }
  };
  body.append(form);
}
