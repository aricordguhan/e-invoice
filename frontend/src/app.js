'use strict';

// ---- helpers ----------------------------------------------------------------
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
// ---- theme: Light | Dark | System (default) ----------------------------------
// Key "edoc.theme" holds "light", "dark" or "system". The old key "edoc-theme" is read as a fallback.
// "system" removes data-theme, so the CSS media query follows the OS and updates live.
// The saved choice is applied early by the inline script in index.html.
const THEME_KEY = 'edoc.theme';
const savedTheme = () => {
  try {
    const t = localStorage.getItem(THEME_KEY) || localStorage.getItem('edoc-theme');
    return t === 'light' || t === 'dark' ? t : 'system';
  } catch { return 'system'; }
};
function applyTheme(mode) {
  if (mode === 'light' || mode === 'dark') document.documentElement.setAttribute('data-theme', mode);
  else document.documentElement.removeAttribute('data-theme');
  $$('[data-theme-set]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.themeSet === mode)));
}
function setTheme(mode) {
  try { localStorage.setItem(THEME_KEY, mode); } catch { /* storage blocked: applies until reload */ }
  applyTheme(mode);
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-theme-set]');
  if (b) setTheme(b.dataset.themeSet);
});
applyTheme(savedTheme());

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const money = (n, cur = '') => `${Number(n || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}${cur ? ` ${esc(cur)}` : ''}`;
const dt = (iso) => (iso ? new Date(iso).toLocaleString() : '');
const optMoney = (n) => (n === null || n === undefined ? '—' : money(n));
const hasVatCat = (doc) => doc.lines.some((l) => l.vatCategory);
const pill = (s) => `<span class="pill ${esc(s)}">${esc(LABEL[s] || s)}</span>`;

const STATUSES = ['VALIDATION_FAILED', 'READY', 'QUEUED', 'SUBMITTED', 'ACCEPTED', 'REJECTED', 'ERROR', 'CANCELLED', 'DISCARDED'];
const LABEL = {
  VALIDATION_FAILED: 'Validation failed', READY: 'Ready', QUEUED: 'Queued', SUBMITTED: 'Awaiting authority',
  ACCEPTED: 'Accepted', REJECTED: 'Rejected', ERROR: 'Transmission error', CANCELLED: 'Cancelled', DISCARDED: 'Discarded',
};
const DOC_TYPE = { INV: 'Invoice', CRN: 'Credit note', DBN: 'Debit note' };

async function api(path, { method = 'GET', body, raw } = {}) {
  const res = await fetch(path, {
    method,
    headers: { 'X-Requested-With': 'edoc-ui', ...(body !== undefined && { 'Content-Type': 'application/json' }) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401 && path !== '/api/login') { showLogin(); throw new Error('Session expired'); }
  if (raw) return res;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

let toastTimer;
function toast(msg, isErr = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = `toast${isErr ? ' err' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), isErr ? 6000 : 3000);
}

const state = { user: null, view: 'dashboard', packs: [], sources: [], timer: null };
const can = (role) => ({ viewer: 1, operator: 2, admin: 3 })[state.user?.role] >= ({ viewer: 1, operator: 2, admin: 3 })[role];

// ---- auth & shell -----------------------------------------------------------
function showLogin() {
  $('#shell').classList.add('hidden');
  $('#login').classList.remove('hidden');
  closeDrawer();
}

$('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  try {
    state.user = await api('/api/login', { method: 'POST', body: { username: f.get('username'), password: f.get('password') } });
    $('#loginError').textContent = '';
    start();
  } catch (err) {
    $('#loginError').textContent = err.message;
  }
});

$('#logout').addEventListener('click', async () => {
  await api('/api/logout', { method: 'POST' }).catch(() => {});
  state.user = null;
  showLogin();
});

$('#nav').addEventListener('click', (e) => {
  const a = e.target.closest('a[data-view]');
  if (a) location.hash = a.dataset.view;
});
window.addEventListener('hashchange', () => route());

async function start() {
  $('#login').classList.add('hidden');
  $('#shell').classList.remove('hidden');
  $('#whoami').textContent = state.user.username;
  $('#userRoleBadge').textContent = state.user.role;
  $$('#nav a[data-role]').forEach((a) => a.classList.toggle('hidden', !can(a.dataset.role)));
  const [c, s] = await Promise.all([api('/api/countries'), api('/api/source-systems')]);
  state.packs = c.packs;
  state.common = c.common;
  state.sources = s;
  route();
}

function route() {
  clearInterval(state.timer);
  const requested = (location.hash.slice(1).split('?')[0] || 'dashboard');
  // Hidden sidebar entries still resolve safely for old links:
  // "companies" opens the dashboard, "erp" opens the Users administration page.
  const view = requested === 'companies' ? 'dashboard' : requested === 'erp' ? 'users' : requested;
  state.view = VIEWS[view] ? view : 'dashboard';
  if (view !== requested) history.replaceState(null, '', `#${state.view}`);
  $$('#nav a').forEach((a) => a.classList.toggle('active', a.dataset.view === state.view));
  VIEWS[state.view]().catch((e) => toast(e.message, true));
}

// ---- dashboard --------------------------------------------------------------
async function viewDashboard() {
  const d = await api('/api/dashboard');
  freshMain();
  // Metric cards. Status names come from backend/src/service.js (STATUSES).
  const n = (k) => Number(d.byStatus[k] || 0);
  const total = Object.values(d.byStatus).reduce((a, x) => a + Number(x || 0), 0);
  const decided = n('ACCEPTED') + n('REJECTED');
  const acceptedRate = decided ? `${((n('ACCEPTED') / decided) * 100).toFixed(1)}%` : '—';
  // TODO: VAT TOTAL (AED) is "—". /api/dashboard only has accepted tax per country (mixed currencies),
  // so no AED sum can be made from it. Needs a per-document tax sum in AED from the backend.
  const vatTotal = null;
  const aed = new Intl.NumberFormat('en-AE', { style: 'currency', currency: 'AED' });
  const fmtAed = (v) => (v == null ? '—' : aed.format(v));
  const cards = [
    { label: 'DOCUMENTS', value: total.toLocaleString('en-AE'), tone: '' },
    { label: 'READY', value: n('READY').toLocaleString('en-AE'), tone: '', s: 'READY' },
    // QUEUED = handed to the transmitter, not yet answered: counted with SUBMITTED.
    { label: 'SUBMITTED', value: (n('SUBMITTED') + n('QUEUED')).toLocaleString('en-AE'), tone: '', s: 'SUBMITTED' },
    { label: 'ACCEPTED', value: n('ACCEPTED').toLocaleString('en-AE'), tone: 'ok', s: 'ACCEPTED' },
    { label: 'REJECTED', value: n('REJECTED').toLocaleString('en-AE'), tone: 'bad', s: 'REJECTED' },
    // ERROR (transmission) + VALIDATION_FAILED.
    { label: 'NEEDS ATTENTION', value: (n('ERROR') + n('VALIDATION_FAILED')).toLocaleString('en-AE'), tone: 'warn' },
    { label: 'ACCEPTED RATE', value: acceptedRate, tone: '' },
    { label: 'VAT TOTAL (AED)', value: fmtAed(vatTotal), tone: '' },
  ];

  // Period panel: this month, how many documents are processed, and the share per outcome.
  // TODO: the counts are all-time. /api/dashboard has no date filter, so the bar is not limited to the current month.
  const periodName = new Date().toLocaleString('en-US', { month: 'long', year: 'numeric' });
  const periodSegs = [
    { label: 'Accepted', count: n('ACCEPTED'), cls: 'ok' },
    { label: 'Submitted', count: n('SUBMITTED') + n('QUEUED'), cls: 'prog' },
    { label: 'Ready', count: n('READY'), cls: 'ready' },
    { label: 'Rejected', count: n('REJECTED'), cls: 'bad' },
    { label: 'Needs attention', count: n('ERROR') + n('VALIDATION_FAILED'), cls: 'warn' },
  ];
  const inPeriod = periodSegs.reduce((a, s) => a + s.count, 0);
  const processed = n('ACCEPTED') + n('REJECTED'); // documents with an authority verdict
  const periodPanel = `
    <div class="card period">
      <div class="period-head"><h2>Period · ${esc(periodName)}</h2>
        <span class="muted">${processed.toLocaleString('en-AE')} of ${inPeriod.toLocaleString('en-AE')} documents processed</span></div>
      <div class="period-bar${inPeriod ? '' : ' empty'}" role="img" aria-label="${esc(periodSegs.map((s) => `${s.label} ${s.count}`).join(', '))}">
        ${inPeriod ? periodSegs.filter((s) => s.count).map((s) => `<span class="seg-${s.cls}" style="width:${((s.count / inPeriod) * 100).toFixed(2)}%" title="${esc(s.label)}: ${s.count}"></span>`).join('') : ''}
      </div>
      ${inPeriod
        ? `<ul class="period-legend">${periodSegs.map((s) => `<li><span class="dot seg-${s.cls}"></span>${esc(s.label)} <strong>${s.count.toLocaleString('en-AE')}</strong></li>`).join('')}</ul>`
        : '<p class="muted">No documents in this period</p>'}
    </div>`;
  const days = d.daily;
  const max = Math.max(1, ...days.map((x) => x.ingested));
  const chart = days.length
    ? `<svg viewBox="0 0 500 150" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Documents ingested and accepted per day">
        <line x1="25" y1="110" x2="480" y2="110" stroke="var(--border)" stroke-width="1" />
        ${days.map((x, i) => {
          const bw = 450 / days.length;
          const xPos = 30 + i * bw;
          const inH = Math.min(100, (x.ingested / max) * 100);
          const acH = Math.min(100, (x.accepted / max) * 100);
          return `<rect class="in" x="${xPos + bw * 0.05}" width="${bw * 0.4}" y="${110 - inH}" height="${inH}"><title>${esc(x.day)}: ${x.ingested} ingested</title></rect>
            <rect class="ac" x="${xPos + bw * 0.5}" width="${bw * 0.4}" y="${110 - acH}" height="${acH}"><title>${esc(x.day)}: ${x.accepted} accepted</title></rect>
            <text x="${xPos + bw / 2}" y="128" text-anchor="middle">${esc(x.day.slice(5))}</text>`;
        }).join('')}
      </svg>`
    : '<p class="muted">No documents yet.</p>';

  $('#main').innerHTML = `
    <div class="page-head"><div><h1>Compliance overview</h1><p class="muted">External documents from all source systems and countries</p></div>
      <a class="btn primary" href="#cockpit">Open cockpit</a></div>
    <div class="metrics" id="dashboardTiles">
      ${cards.map((c) => `<div class="metric${c.tone ? ` ${c.tone}` : ''}"${c.s ? ` data-s="${c.s}"` : ''}>
        <div class="metric-label">${esc(c.label)}</div><div class="metric-value">${esc(c.value)}</div></div>`).join('')}
    </div>
    <div id="pushTile"></div>
    ${periodPanel}
    <div class="grid cols-2">
      <div class="card chart"><h2>Created per period</h2><p class="muted">Light bars: ingested. Dark bars: accepted.</p>${chart}</div>
      <div class="card"><h2>By source system</h2>
        <div class="table-wrap"><table><thead><tr><th>Source</th><th class="num">Total</th><th class="num">Accepted</th><th class="num">Failed</th></tr></thead><tbody>
        ${d.bySource.map((s) => `<tr class="clickable" data-source="${esc(s.source_system)}"><td>${esc(s.source_system)}</td><td class="num">${s.total}</td><td class="num">${s.accepted}</td><td class="num">${s.failed}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">No data</td></tr>'}
        </tbody></table></div></div>
      <div class="card"><h2>Most frequent validation errors</h2>
        <div class="table-wrap"><table><thead><tr><th>Rule</th><th class="num">Documents</th></tr></thead><tbody>
        ${d.topErrors.map((e) => `<tr><td class="mono">${esc(e.code)}</td><td class="num">${e.n}</td></tr>`).join('') || '<tr><td colspan="2" class="muted">No open validation errors</td></tr>'}
        </tbody></table></div></div>
      <div class="card" style="grid-column:1/-1"><h2>Recent batches</h2>
        <div class="table-wrap"><table><thead><tr><th>Batch</th><th>Source</th><th>File</th><th>Format</th><th class="num">Documents</th><th class="num">Valid</th><th class="num">Failed</th><th>By</th><th>At</th></tr></thead><tbody>
        ${d.recentBatches.map((b) => `<tr class="clickable" data-batch="${esc(b.id)}"><td class="mono">${esc(b.id)}</td><td>${esc(b.source_system)}</td><td>${esc(b.file_name || '')}</td><td>${esc(b.format)}</td><td class="num">${b.total}</td><td class="num">${b.accepted}</td><td class="num">${b.failed}</td><td>${esc(b.actor)}</td><td>${dt(b.created_at)}</td></tr>`).join('') || '<tr><td colspan="9" class="muted">No batches</td></tr>'}
        </tbody></table></div></div>
    </div>`;
  $('#dashboardTiles').addEventListener('click', (e) => {
    const card = e.target.closest('.metric');
    if (!card) return;
    const s = card.dataset.s;
    location.hash = s ? `cockpit?status=${s}` : 'cockpit';
  });
  $('#main').addEventListener('click', (e) => {
    const tr = e.target.closest('tr.clickable');
    if (!tr) return;
    const f = tr.dataset.country ? `country=${tr.dataset.country}` : tr.dataset.source ? `sourceSystem=${tr.dataset.source}` : `batchId=${tr.dataset.batch}`;
    location.hash = `cockpit?${f}`;
  });
  renderUnmatchedPushes().catch(() => {});
  renderPushTile().catch(() => {});
  state.timer = setInterval(() => state.view === 'dashboard' && viewDashboard(), 15000);
}

// Dashboard / SAP DRC card: pushes that matched no document.
async function renderUnmatchedPushes() {
  const unmatched = await api('/api/drc/unmatched');
  if (!['dashboard', 'drc'].includes(state.view) || !$('#main')) return;
  $('#main').insertAdjacentHTML('beforeend', `
    <div class="card" id="unmatchedPushes"><h3>Unmatched SAP DRC pushes</h3>
      ${unmatched.length
        ? `<div class="table-wrap"><table><thead><tr><th>Received</th><th>Kind</th><th>Document</th><th>Ticket</th><th></th></tr></thead><tbody>
           ${unmatched.map((p) => `<tr><td>${esc(dt(p.receivedAt) || p.receivedAt)}</td><td>${esc(p.kindLabel)}</td><td class="mono">${esc(p.documentId || '')}</td>
             <td class="mono">${esc((p.documentName || '').slice(0, 12))}</td>
             <td><button class="btn sm" data-view="${esc(p.view)}" data-title="${esc(p.kindLabel)}">View</button></td></tr>`).join('')}
           </tbody></table></div>`
        : '<p class="muted">Every SAP DRC push matched one of our documents.</p>'}
    </div>`);
  $$('[data-view]', $('#unmatchedPushes')).forEach((b) => b.addEventListener('click', () => openFrameModal(b.dataset.view, b.dataset.title)));
}

// Incoming documents page: invoices other companies sent to us through SAP Peppol.
async function renderIncoming() {
  const incoming = await api('/api/incoming');
  if (state.view !== 'incoming' || !$('#incomingBody')) return;
  $('#incomingBody').innerHTML = incoming.length
    ? `<div class="table-wrap"><table><thead><tr><th>Received</th><th>Invoice</th><th>Seller</th><th class="num">Gross</th><th>Linked</th><th></th></tr></thead><tbody>
       ${incoming.map((i) => `<tr><td>${esc(dt(i.received_at) || i.received_at)}</td><td class="mono">${esc(i.doc_number || '')}</td><td>${esc(i.seller_name || '')}</td>
         <td class="num">${money(i.gross_amount, i.currency)}</td><td>${i.linked_document_id ? 'our document' : '—'}</td>
         <td style="white-space: nowrap"><a class="btn sm" href="${esc(i.invoice)}" target="_blank" rel="noopener">Invoice (HTML)</a>
           <button class="btn sm" data-incoming-messages="${esc(i.id)}" aria-expanded="false"${i.buyer_messages ? '' : ' disabled title="No buyer-side receipts or FTA responses yet"'}>Messages (${Number(i.buyer_messages || 0)})</button></td></tr>
         <tr class="hidden" data-incoming-detail="${esc(i.id)}"><td colspan="6" class="wrap"><div class="muted">Loading…</div></td></tr>`).join('')}
       </tbody></table></div>`
    : '<p class="muted">No incoming documents yet.</p>';
}

// Buyer-side pushes (TDD receipt from C5, FTA response to the buyer's TDD) kept with one incoming
// document, listed like the Attachments tab of our own documents.
async function toggleIncomingMessages(button) {
  const id = button.dataset.incomingMessages;
  const row = $$('[data-incoming-detail]').find((r) => r.dataset.incomingDetail === id);
  if (!row) return;
  const open = row.classList.toggle('hidden') === false;
  button.setAttribute('aria-expanded', String(open));
  if (!open) return;
  const cell = row.firstElementChild;
  try {
    const items = await api(`/api/incoming/${encodeURIComponent(id)}/attachments`);
    cell.innerHTML = items.length
      ? `<div class="table-wrap"><table><thead><tr><th>Received</th><th>Message</th><th>Sender</th><th class="num">Size</th><th>Action</th><th>Document type</th><th></th></tr></thead><tbody>
         ${items.map((m) => `<tr><td>${esc(dt(m.receivedAt) || m.receivedAt)}</td><td>${esc(m.label)}</td><td class="mono">${esc(m.sender || '')}</td>
           <td class="num">${m.size ? `${(m.size / 1024).toFixed(1)} KB` : ''}</td><td class="mono">${esc(m.action || '')}</td><td class="mono">${esc(m.documentType || '')}</td>
           <td style="white-space: nowrap"><button class="btn sm" data-view="${esc(m.view)}" data-title="${esc(m.label)}">View</button>
             <a class="btn sm" href="${esc(m.download)}">Download</a></td></tr>`).join('')}
         </tbody></table></div>`
      : '<p class="muted">No buyer-side receipts or FTA responses for this invoice yet.</p>';
    $$('[data-view]', cell).forEach((b) => b.addEventListener('click', () => openFrameModal(b.dataset.view, b.dataset.title)));
  } catch (e) {
    cell.innerHTML = `<p class="sev-error">${esc(e.message)}</p>`;
  }
}

// A pushed XML (pretty-printed by the server) in a modal frame.
function openFrameModal(url, title) {
  closeFrameModal();
  const wrap = document.createElement('div');
  wrap.id = 'frameModal';
  wrap.className = 'modal-wrap';
  wrap.innerHTML = `<div class="modal" role="dialog" aria-label="${esc(title)}">
      <div class="modal-head"><strong>${esc(title)}</strong><button class="btn ghost" id="frameClose" aria-label="Close">✕</button></div>
      <iframe src="${esc(url)}" title="${esc(title)}"></iframe></div>`;
  document.body.appendChild(wrap);
  wrap.querySelector('#frameClose').addEventListener('click', closeFrameModal);
  wrap.addEventListener('click', (e) => { if (e.target === wrap) closeFrameModal(); });
}
function closeFrameModal() {
  document.getElementById('frameModal')?.remove();
}

const packName = (code) => {
  const p = state.packs.find((x) => x.code === code);
  return p ? `${p.name} (${code})` : code;
};

// ---- cockpit ----------------------------------------------------------------
const cockpit = { filters: {}, selected: new Set(), rows: [], offset: 0, limit: 50 };

async function viewCockpit() {
  freshMain();
  const qs = new URLSearchParams(location.hash.split('?')[1] || '');
  cockpit.filters = Object.fromEntries(qs);
  cockpit.selected.clear();
  cockpit.offset = 0;
  const opt = (list, val) => list.map(([v, l]) => `<option value="${esc(v)}"${v === val ? ' selected' : ''}>${esc(l)}</option>`).join('');
  const f = cockpit.filters;
  $('#main').innerHTML = `
    <div class="page-head"><div><h1>eDocument Cockpit</h1><p class="muted">Monitor, correct and transmit electronic documents</p></div>
      <label style="flex-direction:row;display:flex;gap:6px;align-items:center"><input type="checkbox" id="autoRefresh" checked> Auto-refresh</label></div>
    <div class="tiles" id="statusTiles"></div>
    <form class="filters" id="filters">
      <label>Search<input type="search" name="search" placeholder="Doc no., partner, tax ID, IRN…" value="${esc(f.search || '')}"></label>
      <label>Country<select name="country"><option value="">All</option>${opt(state.packs.map((p) => [p.code, `${p.name} (${p.code})`]), f.country)}</select></label>
      <label>Source system<select name="sourceSystem"><option value="">All</option>${opt(state.sources.map((s) => [s.id, s.id]), f.sourceSystem)}</select></label>
      <label>Type<select name="docType"><option value="">All</option>${opt(Object.entries(DOC_TYPE), f.docType)}</select></label>
      <label>Company code<input name="companyCode" size="6" value="${esc(f.companyCode || '')}"></label>
      <label>Issued from<input type="date" name="from" value="${esc(f.from || '')}"></label>
      <label>to<input type="date" name="to" value="${esc(f.to || '')}"></label>
      <input type="hidden" name="status" value="${esc(f.status || '')}">
      <input type="hidden" name="batchId" value="${esc(f.batchId || '')}">
      <button class="btn primary" type="submit">Go</button>
      <button class="btn ghost" type="button" id="clearFilters">Clear</button>
    </form>
    ${f.batchId ? `<p class="muted">Showing batch <span class="mono">${esc(f.batchId)}</span></p>` : ''}
    <div class="toolbar">
      ${can('operator') ? `
      <button class="btn primary" data-bulk="submit">Submit</button>
      <button class="btn" data-bulk="revalidate">Revalidate</button>
      <button class="btn" data-bulk="apply-fixes">Apply suggested fixes</button>
      <button class="btn" data-bulk="refresh">Check status</button>
      <button class="btn" data-bulk="cancel">Cancel at authority</button>
      <button class="btn danger" data-bulk="discard">Discard</button>` : ''}
      <span class="muted" id="selCount"></span>
      <span class="spacer"></span>
      <button class="btn" id="exportCsv">Export CSV</button>
    </div>
    <div class="table-wrap"><table>
      <thead><tr><th><input type="checkbox" id="selAll" aria-label="Select all"></th><th>Status</th><th>Country</th><th>Type</th><th>Document no.</th><th>Issue date</th>
        <th>Buyer</th><th>Buyer tax ID</th><th class="num">Net</th><th class="num">Tax</th><th class="num">Gross</th><th>Source</th><th>Issues</th><th>Authority ref.</th><th>Updated</th></tr></thead>
      <tbody id="docRows"></tbody>
    </table></div>
    <div class="toolbar" style="margin-top:8px"><span class="muted" id="pageInfo"></span><span class="spacer"></span>
      <button class="btn sm" id="prevPage">Previous</button><button class="btn sm" id="nextPage">Next</button></div>`;

  $('#filters').addEventListener('submit', (e) => {
    e.preventDefault();
    const params = new URLSearchParams([...new FormData(e.target)].filter(([, v]) => v));
    location.hash = `cockpit?${params}`;
  });
  $('#clearFilters').addEventListener('click', () => { location.hash = 'cockpit'; });
  $('#statusTiles').addEventListener('click', (e) => {
    const t = e.target.closest('.tile');
    if (!t) return;
    const params = new URLSearchParams(location.hash.split('?')[1] || '');
    if (params.get('status') === t.dataset.s || !t.dataset.s) params.delete('status'); else params.set('status', t.dataset.s);
    location.hash = `cockpit?${params}`;
  });
  $('#selAll').addEventListener('change', (e) => {
    cockpit.rows.forEach((r) => (e.target.checked ? cockpit.selected.add(r.id) : cockpit.selected.delete(r.id)));
    renderRows();
  });
  $('#docRows').addEventListener('click', (e) => {
    if (e.target.matches('input[type=checkbox]')) {
      const id = e.target.dataset.id;
      e.target.checked ? cockpit.selected.add(id) : cockpit.selected.delete(id);
      updateSelCount();
      return;
    }
    const tr = e.target.closest('tr[data-id]');
    if (tr) openDocument(tr.dataset.id);
  });
  $$('[data-bulk]').forEach((b) => b.addEventListener('click', () => bulk(b.dataset.bulk)));
  $('#exportCsv').addEventListener('click', () => {
    location.href = `/api/documents/export.csv?${new URLSearchParams(cockpit.filters)}`;
  });
  $('#prevPage').addEventListener('click', () => { cockpit.offset = Math.max(0, cockpit.offset - cockpit.limit); loadRows(); });
  $('#nextPage').addEventListener('click', () => { cockpit.offset += cockpit.limit; loadRows(); });

  await loadRows();
  state.timer = setInterval(() => {
    if (state.view === 'cockpit' && $('#autoRefresh')?.checked && $('#drawer').classList.contains('hidden')) loadRows();
  }, 4000);
}

async function loadRows() {
  const q = new URLSearchParams({ ...cockpit.filters, limit: cockpit.limit, offset: cockpit.offset });
  const data = await api(`/api/documents?${q}`);
  cockpit.rows = data.rows;
  cockpit.total = data.total;
  const all = Object.values(data.statusCounts).reduce((a, b) => a + b, 0);
  $('#statusTiles').innerHTML = `<button class="tile${cockpit.filters.status ? '' : ' active'}"><div class="n">${all}</div><div class="l">All</div></button>`
    + STATUSES.map((s) => `<button class="tile${cockpit.filters.status === s ? ' active' : ''}" data-s="${s}"><div class="n">${data.statusCounts[s]}</div><div class="l">${LABEL[s]}</div></button>`).join('');
  renderRows();
  $('#pageInfo').textContent = data.total ? `${cockpit.offset + 1}–${Math.min(cockpit.offset + cockpit.limit, data.total)} of ${data.total}` : 'No documents match the filters';
  $('#prevPage').disabled = cockpit.offset === 0;
  $('#nextPage').disabled = cockpit.offset + cockpit.limit >= data.total;
}

function renderRows() {
  $('#docRows').innerHTML = cockpit.rows.map((r) => `
    <tr class="clickable" data-id="${esc(r.id)}">
      <td><input type="checkbox" data-id="${esc(r.id)}" ${cockpit.selected.has(r.id) ? 'checked' : ''} aria-label="Select ${esc(r.doc_number)}"></td>
      <td>${pill(r.status)}${r.milestone ? `<div class="muted" style="font-size:12px">${esc(r.milestone)}</div>` : ''}</td><td>${esc(r.country)}</td><td>${esc(r.doc_type)}</td><td class="mono">${esc(r.doc_number)}</td><td>${esc(r.issue_date)}</td>
      <td>${esc(r.buyer_name || '')}</td><td class="mono">${esc(r.buyer_tax_id || '')}</td>
      <td class="num">${money(r.net_amount)}</td><td class="num">${money(r.tax_amount)}</td><td class="num">${money(r.gross_amount, r.currency)}</td>
      <td>${esc(r.source_system)}</td>
      <td>${r.errorCount ? `<span class="sev-error">${r.errorCount} error${r.errorCount > 1 ? 's' : ''}</span>` : ''}${r.warningCount ? ` <span class="sev-warning">${r.warningCount} warn.</span>` : ''}</td>
      <td class="mono" title="${esc(r.authority_ref || '')}">${esc((r.authority_ref || '').slice(0, 18))}${(r.authority_ref || '').length > 18 ? '…' : ''}</td>
      <td>${dt(r.updated_at)}</td>
    </tr>`).join('') || '<tr><td colspan="15" class="muted">No documents</td></tr>';
  $('#selAll').checked = cockpit.rows.length > 0 && cockpit.rows.every((r) => cockpit.selected.has(r.id));
  updateSelCount();
}

function updateSelCount() {
  const n = cockpit.selected.size;
  const el = $('#selCount');
  if (el) el.textContent = n ? `${n} selected` : '';
  $$('[data-bulk]').forEach((b) => { b.disabled = !n; });
}

async function bulk(action) {
  const ids = [...cockpit.selected];
  let reason;
  if (action === 'cancel' || action === 'discard') {
    reason = prompt(`Reason to ${action} ${ids.length} document(s):`);
    if (!reason) return;
  }
  try {
    const { results } = await api('/api/documents-bulk', { method: 'POST', body: { action, ids, reason } });
    const failed = results.filter((r) => !r.ok);
    toast(failed.length ? `${results.length - failed.length} done, ${failed.length} skipped: ${failed[0].error}` : `${action}: ${results.length} document(s) done`, failed.length > 0);
    cockpit.selected.clear();
    loadRows();
  } catch (e) { toast(e.message, true); }
}

// ---- document drawer --------------------------------------------------------
let current = null;
let currentTab = 'overview';

function closeDrawer() {
  $('#drawer').classList.add('hidden');
  $('#drawerBackdrop').classList.add('hidden');
  clearTimeout(drawerTimer);
  closeFrameModal();
  current = null;
}
$('#drawerBackdrop').addEventListener('click', closeDrawer);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDrawer(); });

async function openDocument(id, tab = 'overview') {
  try {
    current = await api(`/api/documents/${encodeURIComponent(id)}`);
  } catch (e) { return toast(e.message, true); }
  currentTab = tab;
  $('#drawer').classList.remove('hidden');
  $('#drawerBackdrop').classList.remove('hidden');
  renderDrawer();
  if (current.status === 'SUBMITTED') pollDrawer(current.id);
}

// Attachments: what SAP DRC pushed for this document (TDD, FTA response, delivery, receipts, errors).
async function loadAttachments() {
  const id = current?.id;
  try {
    const a = await api(`/api/documents/${encodeURIComponent(id)}/attachments`);
    if (currentTab === 'attachments' && $('#attachBox') && current?.id === id) {
      $('#attachBox').innerHTML = attachmentsHtml(a);
      $$('[data-view]', $('#attachBox')).forEach((b) => b.addEventListener('click', () => openFrameModal(b.dataset.view, b.dataset.title)));
    }
  } catch (e) {
    if ($('#attachBox')) $('#attachBox').innerHTML = `<p class="sev-error">${esc(e.message)}</p>`;
  }
}

function attachmentsHtml(a) {
  const rows = a.items.map((i) => `<tr>
      <td>${esc(dt(i.receivedAt) || i.receivedAt)}</td><td>${esc(i.label)}</td><td class="mono">${esc(i.sender || '')}</td>
      <td class="num">${i.size ? `${(i.size / 1024).toFixed(1)} KB` : ''}</td>
      <td class="mono">${esc(i.action || '')}</td><td class="mono">${esc(i.documentType || '')}</td>
      <td class="wrap"><button class="btn sm" data-view="${esc(i.view)}" data-title="${esc(i.label)}">View</button>
        <a class="btn sm" href="${esc(i.download)}">Download</a></td></tr>`).join('');
  return `<div class="toolbar">
      <a class="btn" href="${esc(a.invoice.display)}" target="_blank" rel="noopener">Invoice (HTML, printable)</a>
      <a class="btn" href="${esc(a.invoice.download)}">Download invoice (.html)</a></div>
    ${a.items.length
      ? `<div class="table-wrap"><table><thead><tr><th>Received</th><th>Attachment</th><th>Sender</th><th class="num">Size</th><th>Action</th><th>Document type</th><th></th></tr></thead>
         <tbody>${rows}</tbody></table></div>`
      : '<p class="muted">SAP DRC has not pushed anything for this document yet.</p>'}`;
}

// The FTA's verdict: the MLS summary, then one line per rule (code, text, and the XPath in grey).
// Shown on the Overview and on the Validation tab (where the rules are also in the validation list).
const ruleText = (m) => String(m.message || '').replace(/^(FTA|Buyer AP): /, '');
function ftaNotice(d) {
  const fta = d.fta;
  if (!fta) return '';
  const rules = (fta.messages || []).map((m) => `<li><span class="mono">${esc(m.code)}</span>: ${esc(ruleText(m))}
      ${m.path ? `<div class="mono" style="font-size:12px;color:var(--muted)">${esc(m.path)}</div>` : ''}</li>`).join('');
  if (fta.responseCode === 'AP') {
    return `<div class="card"><strong>Accepted by the FTA (MLS AP)</strong>
      <div class="muted">${esc(fta.summary || '')} · MLS <span class="mono">${esc(fta.mlsId || '')}</span> · ${esc(dt(fta.receivedAt) || '')}</div></div>`;
  }
  if (fta.responseCode !== 'RE') return '';
  return `<div class="card" style="border-color:var(--danger)">
    <h3 class="sev-error">Rejected by the FTA (MLS RE)</h3>
    ${fta.summary ? `<p><strong>${esc(fta.summary)}</strong></p>` : ''}
    ${rules ? `<ul>${rules}</ul>` : ''}
    <p class="muted">${esc(dt(fta.receivedAt) || '')} · the document is final here; a correction must be issued separately.</p></div>`;
}

// A history entry's details: the summary and the messages as readable lines; the JSON stays one click away.
function historyDetails(details) {
  if (!details) return '';
  const lines = [];
  if (details.summary) lines.push(`<div><strong>${esc(details.summary)}</strong></div>`);
  for (const m of details.messages || []) lines.push(`<div>${esc(m.code)}: ${esc(ruleText(m))}</div>`);
  return `${lines.join('')}<details><summary class="muted">JSON</summary><pre class="code">${esc(JSON.stringify(details, null, 2))}</pre></details>`;
}

function renderDrawer() {
  const d = current;
  const doc = d.data;
  const a = new Set(d.allowedActions);
  const op = can('operator');
  const errs = d.validation.filter((m) => m.severity === 'error' && m.source !== 'FTA').length;
  // The authority's verdict (status) and the delivery of DRC's response are separate.
  const resp = d.responseStatus || 'NONE';
  const respLabel = { NONE: 'not sent', PENDING: 'PENDING', RECEIVED: 'RECEIVED', FAILED: 'FAILED (retry)' }[resp] || resp;
  const respPill = `<span class="pill ${resp === 'FAILED' ? 'REJECTED' : resp === 'RECEIVED' ? 'ACCEPTED' : 'SUBMITTED'}" title="${esc(d.responseError || '')}">Response: ${esc(respLabel)}</span>`;
  const authorityPill = `<span class="pill ${esc(d.status)}">Authority: ${esc(LABEL[d.status] || d.status)}</span>`;
  const tabs = [['overview', 'Overview'], ['validation', `Validation (${d.validation.length})`], ['payload', 'Payload'], ['authority', 'Authority response'], ['attachments', 'Attachments'], ['history', `History (${d.history.length})`]];
  // After the FTA's verdict the actions that would move the document back are disabled, with the reason.
  const lock = d.ftaLock;
  const lockAttr = lock ? ` disabled title="${esc(lock.reason)}"` : '';
  if (op && a.has('edit') && !lock) tabs.push(['edit', 'Edit & reprocess']);

  $('#drawerBody').innerHTML = `
    <div class="page-head" style="margin:0">
      <div><h1>${esc(DOC_TYPE[d.doc_type] || d.doc_type)} <span class="mono">${esc(d.doc_number)}</span></h1>
        <div>${authorityPill} ${respPill}${d.milestone ? ` <strong>${esc(d.milestone)}</strong>` : ''} <span class="muted">${esc(d.id)} · ${esc(packName(d.country))} · ${esc(d.scheme || '')}</span></div></div>
      <div class="toolbar">
        ${op && a.has('submit') ? '<button class="btn primary" data-act="submit">Submit</button>' : ''}
        ${op && a.has('refresh') ? '<button class="btn" data-act="refresh">Check status</button>' : ''}
        ${can('admin') && a.has('response-retry') && resp !== 'RECEIVED' ? '<button class="btn" data-act="response-retry" title="Fetch the response again; the invoice is never submitted again">Retry response</button>' : ''}
        ${op && a.has('apply-fixes') ? `<button class="btn" data-act="apply-fixes"${lockAttr}>Apply suggested fixes</button>` : ''}
        ${op && a.has('revalidate') ? `<button class="btn" data-act="revalidate"${lockAttr}>Revalidate</button>` : ''}
        ${op && a.has('cancel') ? `<button class="btn danger" data-act="cancel"${lockAttr}>Cancel at authority</button>` : ''}
        ${op && a.has('discard') ? '<button class="btn danger" data-act="discard">Discard</button>' : ''}
        <button class="btn ghost" id="closeDrawer" aria-label="Close">✕</button>
      </div>
    </div>
    ${errs ? `<p class="sev-error">${errs} validation error(s) block submission. Correct the data under "Edit & reprocess" or fix it in the source system and resend.</p>` : ''}
    <div class="tabs">${tabs.map(([k, l]) => `<button data-tab="${k}" class="${k === currentTab ? 'active' : ''}">${esc(l)}</button>`).join('')}</div>
    <div id="tabBody">${TABS[currentTab](d, doc)}</div>`;

  $('#closeDrawer').addEventListener('click', closeDrawer);
  $$('[data-tab]', $('#drawerBody')).forEach((b) => b.addEventListener('click', () => { currentTab = b.dataset.tab; renderDrawer(); }));
  $$('[data-act]', $('#drawerBody')).forEach((b) => b.addEventListener('click', () => docAction(b.dataset.act)));
  if (currentTab === 'edit') bindEdit();
  if (currentTab === 'attachments') loadAttachments();
}

async function docAction(action) {
  let reason;
  if (action === 'cancel' || action === 'discard') {
    reason = prompt(`Reason to ${action} this document:`);
    if (!reason) return;
  }
  try {
    const url = action === 'response-retry'
      ? `/api/documents/${encodeURIComponent(current.id)}/response/retry`
      : `/api/documents/${encodeURIComponent(current.id)}/${action}`;
    current = await api(url, { method: 'POST', body: { reason } });
    toast(action === 'response-retry' ? `Response: ${current.responseStatus || 'NONE'}` : `${action}: ${LABEL[current.status]}`);
    renderDrawer();
    if (state.view === 'cockpit') loadRows();
    // Follow a submission until the authority answers.
    if (current.status === 'SUBMITTED') pollDrawer(current.id);
  } catch (e) { toast(e.message, true); }
}

// While the document is "Awaiting authority" the open panel refreshes every 10 s. Any other
// status stops the refresh.
const DRAWER_REFRESH_MS = 10000;
let drawerTimer = null;
function pollDrawer(id) {
  clearTimeout(drawerTimer);
  drawerTimer = setTimeout(async () => {
    if (!current || current.id !== id) return;
    const d = await api(`/api/documents/${encodeURIComponent(id)}`).catch(() => null);
    if (!d || !current || current.id !== id) return;
    current = d;
    renderDrawer();
    if (d.status === 'SUBMITTED') pollDrawer(id);
    else if (state.view === 'cockpit') loadRows();
  }, DRAWER_REFRESH_MS);
}

const party = (p) => `<dl class="kv">
  <dt>Name</dt><dd>${esc(p.name)}</dd><dt>Tax ID</dt><dd class="mono">${esc(p.taxId)}</dd>
  <dt>Address</dt><dd>${esc([p.address.line1, p.address.city, p.address.state, p.address.postalCode, p.address.country].filter(Boolean).join(', '))}</dd></dl>`;

const TABS = {
  overview: (d, doc) => `${ftaNotice(d)}
    ${responseDeliveryHtml(d)}
    <div class="grid cols-2">
      <div class="card"><h3>Document</h3><dl class="kv">
        <dt>Source system</dt><dd>${esc(d.source_system)} (${esc(d.ingest_channel)})</dd>
        <dt>Source document</dt><dd class="mono">${esc(d.source_doc_id || '')}</dd>
        <dt>Company code</dt><dd>${esc(d.company_code || '')}</dd>
        <dt>Issue date</dt><dd>${esc(d.issue_date)}</dd>
        <dt>Currency</dt><dd>${esc(d.currency)}${doc.taxCurrency ? ` · tax currency ${esc(doc.taxCurrency)}${doc.taxAmountInTaxCurrency != null ? ` (VAT ${money(doc.taxAmountInTaxCurrency, doc.taxCurrency)})` : ''}` : ''}</dd>
        ${doc.customizationId ? `<dt>CustomizationID</dt><dd class="mono">${esc(doc.customizationId)}</dd>` : ''}
        ${doc.profileId ? `<dt>ProfileID</dt><dd class="mono">${esc(doc.profileId)}</dd>` : ''}
        ${doc.references.originalDocNumber ? `<dt>Original invoice</dt><dd class="mono">${esc(doc.references.originalDocNumber)}</dd>` : ''}
        ${d.batch_id ? `<dt>Batch</dt><dd class="mono">${esc(d.batch_id)}</dd>` : ''}
        <dt>Authority ref.</dt><dd class="mono">${esc(d.authority_ref || '—')}</dd>
        <dt>Connector</dt><dd>${esc(d.connector)}</dd>
        <dt>Submitted</dt><dd>${dt(d.submitted_at) || '—'} ${d.attempts ? `(attempts: ${d.attempts})` : ''}</dd>
        <dt>Accepted</dt><dd>${dt(d.accepted_at) || '—'}</dd></dl></div>
      <div class="card"><h3>Totals</h3><dl class="kv">
        <dt>Net</dt><dd>${money(doc.totals.net, d.currency)}</dd><dt>Tax</dt><dd>${money(doc.totals.tax, d.currency)}</dd>
        <dt>Gross</dt><dd><strong>${money(doc.totals.gross, d.currency)}</strong></dd>
        ${doc.declaredTotals ? `<dt>Declared by ERP</dt><dd>net ${optMoney(doc.declaredTotals.net)} · tax ${optMoney(doc.declaredTotals.tax)} · gross ${optMoney(doc.declaredTotals.gross)}${doc.declaredTotals.payable !== undefined ? ` · payable ${optMoney(doc.declaredTotals.payable)}` : ''}</dd>` : ''}</dl></div>
      <div class="card"><h3>Seller</h3>${party(doc.seller)}</div>
      <div class="card"><h3>Buyer</h3>${party(doc.buyer)}</div>
    </div>
    <h3 style="margin-top:14px">Lines</h3>
    <div class="table-wrap"><table><thead><tr><th>#</th><th>Description</th><th>Item / HSN</th><th class="num">Qty</th><th>Unit</th><th class="num">Price</th><th class="num">Discount</th>${hasVatCat(doc) ? '<th>VAT cat.</th>' : ''}<th class="num">Rate %</th><th class="num">Net</th><th class="num">Tax</th></tr></thead><tbody>
    ${doc.lines.map((l) => `<tr><td>${l.lineNo}</td><td class="wrap">${esc(l.description)}${l.isService ? ' <span class="muted">(service)</span>' : ''}</td><td class="mono">${esc(l.itemCode)}</td>
      <td class="num">${esc(l.quantity)}</td><td>${esc(l.unit)}</td><td class="num">${money(l.unitPrice)}</td><td class="num">${money(l.discount)}</td>${hasVatCat(doc) ? `<td class="mono">${esc(l.vatCategory || '')}</td>` : ''}<td class="num">${esc(l.taxRate)}</td>
      <td class="num">${money(l.netAmount)}</td><td class="num">${money(l.declaredTaxAmount ?? l.taxAmount)}${l.declaredTaxAmount != null && Math.abs(l.declaredTaxAmount - l.taxAmount) > 0.01 ? ` <span class="sev-error" title="Calculated: ${money(l.taxAmount)}">≠</span>` : ''}</td></tr>`).join('')}
    </tbody></table></div>`,

  validation: (d) => ftaNotice(d) + (d.validation.filter((m) => m.source !== 'FTA').length
    ? `${d.validation.some((m) => m.fix) ? `<p class="muted">Suggested fixes only touch identifiers, date format and TRN spacing — never amounts, quantities, party or VAT data.
        ${can('operator') && d.allowedActions.includes('apply-fixes') && !d.ftaLock ? '<button class="btn sm primary" data-act="apply-fixes">Apply suggested fixes</button>' : ''}</p>` : ''}
      <div class="table-wrap"><table><thead><tr><th>Severity</th><th>Rule</th><th>Field</th><th>Message</th><th>Suggested fix</th></tr></thead><tbody>
      ${d.validation.map((m) => `<tr><td class="sev-${esc(m.severity)}">${esc(m.severity)}</td><td class="mono">${esc(m.code)}</td><td class="mono">${esc(m.field)}</td><td class="wrap">${esc(m.message)}</td><td class="wrap">${m.fix ? esc(m.fix.description) : ''}</td></tr>`).join('')}
      </tbody></table></div>`
    : '<p>All pre-submission checks passed.</p>'),

  payload: (d) => (d.payload
    ? `<div class="toolbar"><span class="muted">${esc(d.scheme)} · ${esc(d.payload_format.toUpperCase())}</span><span class="spacer"></span>
       <a class="btn sm" href="/api/documents/${encodeURIComponent(d.id)}/payload">Download</a></div><pre class="code">${esc(d.payload)}</pre>`
    : '<p class="muted">The payload is generated once the document passes validation.</p>'),

  authority: (d) => (d.authority_response
    ? `${d.authority_response.SignedQRCode ? `<p><strong>Signed QR data</strong> <span class="mono">${esc(d.authority_response.SignedQRCode.slice(0, 60))}…</span></p>` : ''}
       <pre class="code">${esc(JSON.stringify(d.authority_response, null, 2))}</pre>`
    : '<p class="muted">Nothing has been sent to the authority yet.</p>'),

  attachments: () => '<div id="attachBox" class="muted">Loading…</div>',
  history: (d) => `<ul class="timeline">${d.history.map((h) => `<li>
      <strong>${esc(h.event.replace(/_/g, ' ').toLowerCase())}</strong>
      ${h.from_status || h.to_status ? ` ${h.from_status ? pill(h.from_status) : ''} → ${h.to_status ? pill(h.to_status) : ''}` : ''}
      <div class="muted">${dt(h.at)} · ${esc(h.actor)}</div>
      ${historyDetails(h.details)}</li>`).join('')}</ul>`,

  edit: (d, doc) => {
    const editable = { ...doc };
    delete editable.totals;
    editable.lines = doc.lines.map(({ lineNo, netAmount, taxAmount, ...l }) => l);
    return `<p class="muted">Correct the document and save. It is revalidated immediately; if it passes it becomes Ready for submission. Every change is recorded in the audit trail.</p>
      <textarea id="editJson" rows="26" spellcheck="false">${esc(JSON.stringify(editable, null, 2))}</textarea>
      <div class="toolbar" style="margin-top:8px"><button class="btn primary" id="saveEdit">Save & revalidate</button><span id="editErr" class="error-text"></span></div>`;
  },
};

function bindEdit() {
  $('#saveEdit').addEventListener('click', async () => {
    let body;
    try { body = JSON.parse($('#editJson').value); } catch (e) { $('#editErr').textContent = `Invalid JSON: ${e.message}`; return; }
    try {
      current = await api(`/api/documents/${encodeURIComponent(current.id)}`, { method: 'PUT', body });
      currentTab = current.status === 'VALIDATION_FAILED' ? 'validation' : 'overview';
      toast(current.status === 'READY' ? 'Saved — document is ready for submission' : 'Saved — validation errors remain', current.status !== 'READY');
      renderDrawer();
      if (state.view === 'cockpit') loadRows();
    } catch (e) { $('#editErr').textContent = e.message; }
  });
}

// ---- ingest -----------------------------------------------------------------
async function viewUpload() {
  freshMain();
  const srcOpts = state.sources.filter((s) => s.active).map((s) => `<option value="${esc(s.id)}"${s.id === 'SAP-S4-PROD' ? ' selected' : ''}>${esc(s.id)} — ${esc(s.name)}</option>`).join('');
  $('#main').innerHTML = `
    <div class="page-head"><div><h1>Ingest documents</h1><p class="muted">Batch upload from a file, or connect a source system to the real-time API</p></div></div>
    <div class="grid cols-2">
      <div class="card">
        <h2>Batch upload</h2>
        ${can('operator') ? `
        <div class="grid">
          <label>Source system<select id="upSource">${srcOpts}</select></label>
          <button type="button" class="btn primary" id="selectFileBtn">Select File</button>
          <div class="dropzone" id="drop">Drop a .json, .csv, .xml or .xlsx file here, or <label style="display:inline;color:var(--primary);cursor:pointer">browse<input type="file" id="upFile" accept=".json,.csv,.xml,.xlsx,application/json,text/csv,application/xml,text/xml,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" hidden></label></div>
          <div id="fileStateBox" class="hidden" style="display:flex; align-items:center; justify-content:space-between; gap:12px; background:var(--surface-2); padding:10px 14px; border:1px solid var(--border); border-radius:var(--radius);">
            <span class="muted" id="selectedFileInfo">No file selected</span>
            <button type="button" class="btn primary hidden" id="finalSubBtn">Final Submission</button>
          </div>
          <div id="upResult"></div>
          <p class="muted">Excel: use the <a href="/samples/invoices-template.xlsx" download>invoices-template.xlsx</a> layout (one row per invoice line; rows with the same document number form one invoice). Save as .xlsx; macro files (.xlsm) and old .xls files are rejected. The file is checked completely before anything is imported.</p>
          <p class="muted">XML files must be UBL 2.1 (Peppol BIS 3.0, PINT AE, ZATCA): one Invoice, CreditNote or DebitNote, or a wrapper element holding several. The country is taken from the seller's address.</p>
          <p class="muted">Samples: <a href="/samples/invoices.json" download>invoices.json</a> (all countries and outcomes) · <a href="/samples/invoices.csv" download>invoices.csv</a> (one row per line) · <a href="/samples/invoices.xml" download>invoices.xml</a> (UBL: UAE and Germany)</p>
        </div>` : '<p class="muted">Uploading requires the operator role.</p>'}
      </div>
      <div class="card">
        <h2>Real-time API</h2>
        <p>Each source system posts documents with its own API key. A single document, an array, or <code>{"documents": [...]}</code> is accepted; send <code>Content-Type: text/csv</code> for CSV, or <code>Content-Type: application/xml</code> for UBL 2.1 XML.</p>
        <pre class="code">curl -X POST ${esc(location.origin)}/api/v1/documents \\
  -H "X-API-Key: &lt;source system key&gt;" \\
  -H "Content-Type: application/json" \\
  -d @invoice.json

# Poll status
curl ${esc(location.origin)}/api/v1/documents/&lt;id&gt; -H "X-API-Key: &lt;key&gt;"</pre>
        <p class="muted">Responses: 202 when all documents were taken in, 207 when some were refused (duplicates). Documents that fail validation are still stored so they can be corrected in the cockpit.</p>
        <h3>Canonical document</h3>
        <pre class="code">${esc(JSON.stringify({
    sourceDocId: '9000001001', country: 'IN', companyCode: '1000', docType: 'INV', docNumber: 'MH/26/0001', issueDate: '2026-11-18', currency: 'INR',
    seller: { name: '…', taxId: 'GSTIN / VAT / TIN', address: { line1: '…', city: '…', state: '27', postalCode: '400093', country: 'IN' } },
    buyer: { name: '…', taxId: '…', address: { '…': '' } },
    references: { originalDocNumber: 'for CRN/DBN' },
    lines: [{ description: '…', itemCode: 'HSN/SAC', quantity: 1, unit: 'NOS', unitPrice: 100, discount: 0, taxRate: 18, isService: false }],
    declaredTotals: { net: 100, tax: 18, gross: 118 },
  }, null, 2))}</pre>
        <h3>Extra fields for the UAE (PINT AE)</h3>
        <pre class="code">${esc(JSON.stringify({
    country: 'AE', currency: 'AED',
    customizationId: 'urn:peppol:pint:billing-1@ae-1', profileId: 'urn:peppol:bis:billing',
    seller: { name: '…', taxId: '15-digit TRN' },
    lines: [{ description: '…', quantity: 1, unitPrice: 100, taxRate: 5, vatCategory: 'S | Z | E', declaredTaxAmount: 5 }],
    declaredTotals: { net: 100, tax: 5, gross: 105, payable: 105 },
    'taxCurrency + taxAmountInTaxCurrency': 'required when currency is not AED',
  }, null, 2))}</pre>
      </div>
    </div>`;
  if (!can('operator')) return;
  const drop = $('#drop');
  // Every write to the message panel goes through here, so the panel (right below
  // the upload controls) is scrolled into view whenever it changes.
  const putResult = (html) => {
    const el = $('#upResult');
    if (!el) return; // the user left the Ingest page while the upload was running
    el.innerHTML = html;
    el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  };
  // One message panel (#upResult): green summary, or a red list of every problem.
  const showProblems = (problems, title) => {
    putResult(`<div class="check-panel check-error" role="alert">
      <strong>${esc(title)}</strong>
      <ol>${problems.map((p) => `<li>${esc(p.text || p.message || '')}</li>`).join('')}</ol></div>`);
  };
  // Returns the numbers it shows, so the toast after Final Submission uses the same ones.
  const renderBatch = (r) => {
    const bad = r.results.filter((x) => !x.ok || x.status === 'VALIDATION_FAILED').length;
    const totals = { count: r.count, valid: r.count - bad, bad };
    const check = r.check ? `<div class="check-panel check-ok" role="status"><strong>File is OK: ${r.check.invoices} invoices, ${r.check.lines} lines</strong></div>` : '';
    putResult(`${check}
        <h3 style="margin-top:14px">Batch <span class="mono">${esc(r.batchId)}</span>: ${totals.count} documents, ${totals.valid} valid, ${totals.bad} need attention</h3>
        <p><a href="#cockpit?batchId=${esc(r.batchId)}">Open this batch in the cockpit</a></p>
        <div class="table-wrap"><table><thead><tr><th>Document</th><th>Result</th><th>Details</th></tr></thead><tbody>
        ${r.results.map((x) => `<tr><td class="mono">${esc(x.docNumber || '')}</td><td>${x.ok ? pill(x.status) : '<span class="sev-error">Refused</span>'}</td>
          <td class="wrap">${x.ok ? esc((x.messages || []).filter((m) => m.severity === 'error').map((m) => m.message).join('; ')) + (x.replaced ? ' (replaced earlier version)' : '') : esc(x.error)}</td></tr>`).join('')}
        </tbody></table></div>`);
    return totals;
  };
  // handle / handleXlsx resolve to an outcome for the toast:
  // { totals } on success, { network: true }, { session: true } or { reason } on failure.
  const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  const handleXlsx = async (file) => {
    putResult('<p class="muted">Checking the file…</p>');
    let res;
    try {
      res = await fetch('/api/batches/xlsx', {
        method: 'POST',
        headers: { 'X-Requested-With': 'edoc-ui', 'Content-Type': XLSX_MIME, 'X-Source-System': $('#upSource').value, 'X-File-Name': encodeURIComponent(file.name) },
        body: file,
      });
    } catch (e) {
      showProblems([{ text: e.message }], 'Could not reach the server. Nothing was imported.');
      return { network: true };
    }
    if (res.status === 401) { showLogin(); return { session: true }; }
    const data = await res.json().catch(() => ({}));
    if (res.status === 422) {
      const n = (data.problems || []).length;
      showProblems(data.problems || [], `The file has ${n} problem${n === 1 ? '' : 's'}. Nothing was imported. Fix ${n === 1 ? 'it' : 'them'} and upload again.`);
      return { reason: `the file has ${n} problem${n === 1 ? '' : 's'}` };
    }
    if (!res.ok) {
      showProblems([{ text: data.error || `HTTP ${res.status}` }], 'The file was not imported.');
      return { reason: data.error || `HTTP ${res.status}` };
    }
    return { totals: renderBatch(data) };
  };
  const handle = async (file) => {
    if (!file) return null;
    if (/\.(xlsm|xls|xlsb)$/i.test(file.name)) {
      showProblems([{ text: `'${file.name}' is not accepted. Save it as Excel Workbook (.xlsx) without macros.` }], 'The file was not imported.');
      return { reason: 'this file type is not accepted' };
    }
    if (/\.xlsx$/i.test(file.name)) return handleXlsx(file);
    const content = await file.text();
    const format = /\.csv$/i.test(file.name) || file.type === 'text/csv' ? 'csv'
      : /\.xml$/i.test(file.name) || /\bxml\b/.test(file.type) ? 'xml' : 'json';
    putResult('<p class="muted">Processing…</p>');
    let r;
    try {
      r = await api('/api/batches', { method: 'POST', body: { sourceSystem: $('#upSource').value, fileName: file.name, format, content } });
    } catch (e) {
      putResult(`<p class="error-text">${esc(e.message)}</p>`);
      // fetch() rejects with a TypeError only when the request never reached the server.
      if (e instanceof TypeError) return { network: true };
      if (e.message === 'Session expired') return { session: true };
      return { reason: e.message };
    }
    return { totals: renderBatch(r) };
  };
  // "Upload failed: <short reason>. See the details below." — one sentence, never "..".
  const shortReason = (s) => {
    const t = String(s || 'unknown error').trim().replace(/[.\s]+$/, '');
    return t.length > 120 ? `${t.slice(0, 117)}…` : t;
  };
  // File chosen in the UI, held until the user clicks "Final Submission".
  let pendingUploadFile = null;
  const setPendingFile = (file) => {
    if (!file) return;
    pendingUploadFile = file;
    $('#selectedFileInfo').textContent = `Selected file: ${file.name}`;
    $('#fileStateBox').classList.remove('hidden');
    $('#finalSubBtn').classList.remove('hidden');
  };
  $('#selectFileBtn')?.addEventListener('click', () => $('#upFile').click());
  $('#upFile')?.addEventListener('change', (e) => {
    setPendingFile(e.target.files[0]);
    e.target.value = ''; // allow picking the same file again
  });
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => {
    e.preventDefault();
    drop.classList.remove('over');
    setPendingFile(e.dataTransfer.files[0]);
  });
  $('#finalSubBtn')?.addEventListener('click', async () => {
    const file = pendingUploadFile;
    if (!file) return;
    const btn = $('#finalSubBtn');
    const info = $('#selectedFileInfo');
    btn.disabled = true; // a disabled button fires no clicks, so no double submission
    btn.textContent = 'Submitting…';
    let out;
    try {
      out = await handle(file);
    } catch (e) { // e.g. the file could not be read
      putResult(`<p class="error-text">${esc(e.message)}</p>`);
      out = { reason: e.message };
    } finally {
      btn.disabled = false;
      btn.textContent = 'Final Submission';
    }
    if (!out) return;
    if (out.totals) {
      const { count, valid, bad } = out.totals;
      toast(`Uploaded ${file.name}: ${count} documents, ${valid} valid, ${bad} need attention`);
      // Clear the selection so the same file is not submitted twice by mistake,
      // unless the user already picked another file while this one was uploading.
      if (pendingUploadFile === file) {
        pendingUploadFile = null;
        btn.classList.add('hidden');
        info.textContent = `Uploaded: ${file.name}`;
      }
    } else if (out.network) {
      toast('Could not reach the server. Nothing was imported.', true);
    } else if (out.session) {
      toast('Session expired. Nothing was imported.', true);
    } else {
      toast(`Upload failed: ${shortReason(out.reason)}. See the details below.`, true);
    }
  });
}

// ---- audit trail ------------------------------------------------------------
async function viewAudit() {
  const qs = new URLSearchParams(location.hash.split('?')[1] || '');
  const rows = await api(`/api/audit?${qs}`);
  freshMain();
  $('#main').innerHTML = `
    <div class="page-head"><div><h1>Audit trail</h1><p class="muted">Append-only record of every ingestion, change, submission and authority response</p></div></div>
    <form class="filters" id="auditFilters">
      <label>Document ID<input name="documentId" value="${esc(qs.get('documentId') || '')}"></label>
      <label>Actor<input name="actor" value="${esc(qs.get('actor') || '')}"></label>
      <label>Event<input name="event" placeholder="e.g. REJECTED" value="${esc(qs.get('event') || '')}"></label>
      <button class="btn primary">Filter</button>
    </form>
    <div class="table-wrap"><table><thead><tr><th>#</th><th>At</th><th>Actor</th><th>Event</th><th>Document</th><th>Status change</th><th>Details</th></tr></thead><tbody>
    ${rows.map((h) => `<tr><td>${h.id}</td><td>${dt(h.at)}</td><td>${esc(h.actor)}</td><td class="mono">${esc(h.event)}</td>
      <td>${h.document_id ? `<a data-doc="${esc(h.document_id)}" class="mono">${esc(h.document_id)}</a>` : ''}</td>
      <td>${h.from_status ? pill(h.from_status) : ''}${h.to_status ? ` → ${pill(h.to_status)}` : ''}</td>
      <td class="mono wrap" style="max-width:420px">${h.details ? esc(JSON.stringify(h.details)) : ''}</td></tr>`).join('') || '<tr><td colspan="7" class="muted">No entries</td></tr>'}
    </tbody></table></div>`;
  $('#auditFilters').addEventListener('submit', (e) => {
    e.preventDefault();
    location.hash = `audit?${new URLSearchParams([...new FormData(e.target)].filter(([, v]) => v))}`;
  });
  $('#main').addEventListener('click', (e) => { const a = e.target.closest('a[data-doc]'); if (a) openDocument(a.dataset.doc, 'history'); });
}

// ---- country rules ----------------------------------------------------------
async function viewRules() {
  freshMain();
  $('#main').innerHTML = `
    <div class="page-head"><div><h1>Country compliance packs</h1><p class="muted">Pre-submission validation rules and output format per country</p></div></div>
    <div class="card" style="margin-bottom:14px"><h2>Rules applied to every document</h2><ul>${state.common.map((r) => `<li>${esc(r)}</li>`).join('')}</ul></div>
    <div class="grid cols-2">${state.packs.map((p) => `
      <div class="card"><h2>${esc(p.name)} <span class="muted">(${esc(p.code)})</span></h2>
        <dl class="kv"><dt>Scheme</dt><dd>${esc(p.scheme)}</dd><dt>Authority</dt><dd>${esc(p.authority)}</dd>
          <dt>Format</dt><dd>${esc(p.payloadFormat.toUpperCase())}</dd><dt>Currency</dt><dd>${esc(p.currency)}</dd>
          <dt>Tax rates</dt><dd>${p.taxRates.map((r) => `${r}%`).join(', ')}</dd>
          <dt>Cancellation</dt><dd>${p.cancelWindowHours ? `within ${p.cancelWindowHours}h of acceptance` : 'not allowed — use a credit note'}</dd></dl>
        <ul>${p.rules.map((r) => `<li>${esc(r)}</li>`).join('')}</ul></div>`).join('')}</div>`;
}

// ---- administration ---------------------------------------------------------
async function viewAdmin() {
  if (!can('admin')) { location.hash = 'dashboard'; return; }
  freshMain();
  const [sources, users] = await Promise.all([api('/api/source-systems'), api('/api/users')]);
  state.sources = sources;
  $('#main').innerHTML = `
    <div class="page-head"><div><h1>Administration</h1></div></div>
    <div class="grid">
      <div class="card" id="erpSection"><h2>Source systems</h2>
        <p class="muted">Each ERP or system that sends documents. Auto-submit sends valid documents to the authority without manual release.
          Keys marked <em>managed by .env</em> are set in the server's .env file and can only be changed there.</p>
        <div class="table-wrap"><table><thead><tr><th>ID</th><th>Name</th><th>ERP</th><th>Auto-submit</th><th>Active</th><th>API key</th><th>Key changed</th><th></th></tr></thead><tbody>
        ${sources.map((s) => `<tr><td class="mono">${esc(s.id)}</td><td>${esc(s.name)}</td><td>${esc(s.erp_type)}</td>
          <td><input type="checkbox" data-src="${esc(s.id)}" data-field="autoSubmit" ${s.auto_submit ? 'checked' : ''} aria-label="Auto-submit"></td>
          <td><input type="checkbox" data-src="${esc(s.id)}" data-field="active" ${s.active ? 'checked' : ''} aria-label="Active"></td>
          <td>${s.key_status === 'revoked' ? '<span class="pill REJECTED">Revoked</span>' : '<span class="pill ACCEPTED">Active</span>'}
            ${s.managed_by_env ? ' <span class="pill READY" title="Set in .env; edit it there and restart">managed by .env</span>' : ''}
            ${s.legacy_hash ? ' <span class="pill QUEUED" title="Stored with the old unpeppered hash; rotate it">legacy hash</span>' : ''}</td>
          <td>${dt(s.key_updated_at || s.created_at)}</td>
          <td>${s.managed_by_env ? '<span class="muted">Change in .env</span>' : `<button class="btn sm" data-rotate="${esc(s.id)}">${s.key_status === 'revoked' ? 'Issue new key' : 'Rotate key'}</button>
            ${s.key_status === 'revoked' ? '' : `<button class="btn sm danger" data-revoke="${esc(s.id)}">Revoke</button>`}`}</td></tr>`).join('')}
        </tbody></table></div>
        <form class="filters" id="newSource" style="margin-top:12px">
          <label>ID<input name="id" placeholder="SAP-ECC-EU" required></label>
          <label>Name<input name="name" required></label>
          <label>ERP type<input name="erpType" placeholder="SAP ECC, Oracle, Tally…" required></label>
          <label style="flex-direction:row;display:flex;gap:6px;align-items:center"><input type="checkbox" name="autoSubmit" checked> Auto-submit</label>
          <button class="btn primary">Add source system</button>
        </form>
        <div id="keyOut"></div>
      </div>
      <div class="card" id="usersSection"><h2>Users</h2>
        <p class="muted">Passwords are at least 12 characters and stored only as salted hashes. You cannot change or delete your own account here, and the last active admin cannot be removed or demoted. Every change is recorded in the audit trail.</p>
        <div class="table-wrap"><table><thead><tr><th>User</th><th>Role</th><th>Active</th><th>Created</th><th>Last sign-in</th><th></th></tr></thead><tbody>
        ${users.map((u) => `<tr><td class="mono">${esc(u.username)}${u.username === state.user?.username ? ' <span class="muted">(you)</span>' : ''}</td>
          <td><select data-user-role="${esc(u.username)}" aria-label="Role of ${esc(u.username)}">${['viewer', 'operator', 'admin'].map((r) => `<option value="${r}"${r === u.role ? ' selected' : ''}>${r}</option>`).join('')}</select></td>
          <td><input type="checkbox" data-user-active="${esc(u.username)}" ${u.active ? 'checked' : ''} aria-label="Active ${esc(u.username)}"></td>
          <td>${dt(u.created_at)}</td><td>${u.last_login_at ? dt(u.last_login_at) : '—'}</td>
          <td>${u.username === state.user?.username ? '' : `<button class="btn sm danger" data-user-delete="${esc(u.username)}">Delete</button>`}</td></tr>`).join('')}
        </tbody></table></div>
        <form class="filters" id="newUser" style="margin-top:12px">
          <label>Username<input name="username" required pattern="[A-Za-z0-9._-]{3,40}"></label>
          <label>Password<input name="password" type="password" minlength="12" required autocomplete="new-password"></label>
          <label>Role<select name="role"><option value="viewer">viewer — read only</option><option value="operator" selected>operator — process documents</option><option value="admin">admin — everything</option></select></label>
          <button class="btn primary">Add user</button>
        </form>
        <form class="filters" id="resetPw" style="margin-top:12px">
          <label>User<select name="username">${users.map((u) => `<option value="${esc(u.username)}">${esc(u.username)}</option>`).join('')}</select></label>
          <label>New password<input name="password" type="password" minlength="12" required autocomplete="new-password"></label>
          <button class="btn">Reset password</button>
        </form>
        <p class="muted">A password reset, a change of role, or a deactivation signs that user out at once.</p>
      </div>
    </div>`;

  const showKey = (r) => {
    $('#keyOut').innerHTML = `<p style="margin-top:10px"><strong>API key for ${esc(r.id)}</strong> (shown once — store it in the source system now):<br><code class="mono">${esc(r.apiKey)}</code></p>`;
  };
  $$('[data-src]').forEach((cb) => cb.addEventListener('change', async () => {
    try { await api(`/api/source-systems/${encodeURIComponent(cb.dataset.src)}`, { method: 'PATCH', body: { [cb.dataset.field]: cb.checked } }); toast('Saved'); } catch (e) { toast(e.message, true); }
  }));
  $$('[data-rotate]').forEach((b) => b.addEventListener('click', async () => {
    if (!confirm(`Issue a new API key for ${b.dataset.rotate}? The old key stops working immediately.`)) return;
    try {
      const r = await api(`/api/source-systems/${encodeURIComponent(b.dataset.rotate)}/rotate-key`, { method: 'POST' });
      await viewAdmin();
      showKey(r);
    } catch (e) { toast(e.message, true); }
  }));
  $$('[data-revoke]').forEach((b) => b.addEventListener('click', async () => {
    if (!confirm(`Revoke the API key of ${b.dataset.revoke}? The system can no longer send documents until a new key is issued.`)) return;
    try { await api(`/api/source-systems/${encodeURIComponent(b.dataset.revoke)}/revoke-key`, { method: 'POST' }); toast('Key revoked'); viewAdmin(); } catch (e) { toast(e.message, true); }
  }));
  $('#newSource').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    try {
      const r = await api('/api/source-systems', { method: 'POST', body: { id: f.get('id'), name: f.get('name'), erpType: f.get('erpType'), autoSubmit: f.get('autoSubmit') === 'on' } });
      await viewAdmin();
      showKey(r);
    } catch (err) { toast(err.message, true); }
  });
  $('#newUser').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    try { await api('/api/users', { method: 'POST', body: Object.fromEntries(f) }); toast('User added'); viewAdmin(); } catch (err) { toast(err.message, true); }
  });
  $('#resetPw').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    if (!confirm(`Reset the password of ${f.get('username')}? They will be signed out at once.`)) return;
    try {
      await api(`/api/users/${encodeURIComponent(f.get('username'))}/password`, { method: 'POST', body: { password: f.get('password') } });
      toast('Password reset');
      viewAdmin();
    } catch (err) { toast(err.message, true); }
  });
  // Role and active changes are saved at once; on error the page reloads to show the stored value.
  $$('[data-user-role]').forEach((sel) => sel.addEventListener('change', async () => {
    try { await api(`/api/users/${encodeURIComponent(sel.dataset.userRole)}`, { method: 'PATCH', body: { role: sel.value } }); toast('Role saved'); viewAdmin(); }
    catch (err) { toast(err.message, true); viewAdmin(); }
  }));
  $$('[data-user-active]').forEach((cb) => cb.addEventListener('change', async () => {
    const verb = cb.checked ? 'activate' : 'deactivate';
    if (!cb.checked && !confirm(`Deactivate ${cb.dataset.userActive}? They will be signed out at once and cannot sign in until reactivated.`)) { cb.checked = true; return; }
    try { await api(`/api/users/${encodeURIComponent(cb.dataset.userActive)}`, { method: 'PATCH', body: { active: cb.checked } }); toast(`User ${verb}d`); viewAdmin(); }
    catch (err) { toast(err.message, true); viewAdmin(); }
  }));
  $$('[data-user-delete]').forEach((b) => b.addEventListener('click', async () => {
    if (!confirm(`Delete ${b.dataset.userDelete}? Their history stays in the audit trail; they can no longer sign in.`)) return;
    try { await api(`/api/users/${encodeURIComponent(b.dataset.userDelete)}`, { method: 'DELETE' }); toast('User deleted'); viewAdmin(); }
    catch (err) { toast(err.message, true); }
  }));
}

// Each render gets a new #main so event listeners from the previous view are dropped.
function freshMain() {
  const old = $('#main');
  const next = old.cloneNode(false);
  old.replaceWith(next);
  return next;
}

// Companies: no backend data yet.
// TODO: replace with a real companies list once an API exists.
function viewCompanies() {
  freshMain();
  $('#main').innerHTML = `
    <div class="page-head"><div><h1>Companies</h1><p class="muted">Legal entities and their compliance settings</p></div></div>
    <div class="card"><p class="muted">Coming soon</p></div>`;
  return Promise.resolve();
}

// SAP DRC page: the pushes that matched no document. Incoming documents have their own page.
async function viewDrc() {
  freshMain();
  $('#main').innerHTML = `
    <div class="page-head"><div><h1>SAP DRC</h1><p class="muted">Pushes that matched no document</p></div></div>`;
  await renderUnmatchedPushes();
}

// Incoming documents: invoices other companies sent to us through SAP Peppol.
async function viewIncoming() {
  freshMain();
  $('#main').innerHTML = `
    <div class="page-head">
      <div><h1>Incoming documents</h1><p class="muted">Invoices other companies sent to us through SAP Peppol</p></div>
      <div class="toolbar" style="margin:0"><button class="btn sm" id="incomingRefresh">Refresh</button></div>
    </div>
    <div class="card" id="incomingCard"><div id="incomingBody"><p class="muted">Loading…</p></div></div>`;
  $('#incomingRefresh').addEventListener('click', () => renderIncoming().catch((e) => toast(e.message, true)));
  $('#incomingCard').addEventListener('click', (e) => {
    const b = e.target.closest('[data-incoming-messages]');
    if (b) toggleIncomingMessages(b);
  });
  await renderIncoming();
}

// ---- SAP responses ----------------------------------------------------------
// Every push SAP DRC sent (accepted, refused or failed; the log is admin-only) and the
// documents whose DRC response is still pending or failed. Refreshes every 15 s while open.
const RESP_LABEL = { NONE: 'Not sent', PENDING: 'Pending', RECEIVED: 'Received', FAILED: 'Failed' };
const respBadge = (s) => {
  const cls = { FAILED: 'REJECTED', RECEIVED: 'ACCEPTED', PENDING: 'SUBMITTED' }[s] || 'CANCELLED';
  return `<span class="pill ${cls}">${esc(RESP_LABEL[s] || s || 'Not sent')}</span>`;
};
const resultBadge = (r) => (r === 'failed' ? '<span class="pill REJECTED">Failed</span>' : '<span class="pill ACCEPTED">Success</span>');
const responses = { result: 'all', kind: null };

async function viewResponses() {
  freshMain();
  const isAdmin = can('admin');
  const filterBtn = (v, l) => `<button class="btn sm" data-result="${v}" aria-pressed="${responses.result === v}">${l}</button>`;
  const c5FilterBtn = `<button class="btn sm" data-kind="TDD_RECEIPT" aria-pressed="${responses.kind === 'TDD_RECEIPT'}">C5 only</button>`;
  $('#main').innerHTML = `
    <div class="page-head">
      <div><h1>SAP responses</h1><p class="muted">Every push SAP DRC sent to us, and the response status of our documents</p></div>
      <div class="toolbar" style="margin:0"><button class="btn sm" id="responsesRefresh">Refresh</button></div>
    </div>
    <div class="metrics" id="respTiles"><p class="muted">Loading…</p></div>
    <div class="card" id="pushLogCard" style="margin-bottom:14px">
      <div class="toolbar"><h2 style="margin:0">Push log</h2><span class="spacer"></span>
        ${isAdmin ? `<div class="filter-btns" role="group" aria-label="Result filter">${filterBtn('all', 'All')}${filterBtn('success', 'Success')}${filterBtn('failed', 'Failed')}</div><div class="filter-btns" role="group" aria-label="Kind filter">${c5FilterBtn}</div>` : ''}</div>
      <div id="pushLogBody">${isAdmin ? '<p class="muted">Loading…</p>' : '<p class="muted">Push log is visible to admins</p>'}</div>
    </div>
    <div class="card" id="respDocsCard"><h2>Documents waiting for or missing a response</h2>
      <div id="respDocsBody"><p class="muted">Loading…</p></div></div>`;

  $('#responsesRefresh').addEventListener('click', () => loadResponses().catch((e) => toast(e.message, true)));
  $('#pushLogCard').addEventListener('click', (e) => {
    const f = e.target.closest('[data-result]');
    if (f) {
      responses.result = f.dataset.result;
      $$('[data-result]', $('#pushLogCard')).forEach((b) => b.setAttribute('aria-pressed', String(b === f)));
      renderPushLog().catch((err) => toast(err.message, true));
      return;
    }
    const kind = e.target.closest('[data-kind]');
    if (kind) {
      responses.kind = responses.kind === kind.dataset.kind ? null : kind.dataset.kind;
      $$('[data-kind]', $('#pushLogCard')).forEach((b) => b.setAttribute('aria-pressed', String(b === kind && responses.kind === kind.dataset.kind)));
      renderPushLog().catch((err) => toast(err.message, true));
      return;
    }
    const v = e.target.closest('[data-push-view]');
    if (v) openFrameModal(v.dataset.pushView, v.dataset.title);
  });
  $('#respDocsCard').addEventListener('click', async (e) => {
    const retry = e.target.closest('[data-retry]');
    if (retry) {
      retry.disabled = true;
      try {
        const d = await api(`/api/documents/${encodeURIComponent(retry.dataset.retry)}/response/retry`, { method: 'POST' });
        toast(`Response: ${RESP_LABEL[d.responseStatus] || d.responseStatus}`);
      } catch (err) { toast(err.message, true); }
      loadResponses().catch(() => {});
      return;
    }
    const tr = e.target.closest('tr[data-id]');
    if (tr) openDocument(tr.dataset.id);
  });

  await loadResponses();
  state.timer = setInterval(() => { if (state.view === 'responses') loadResponses().catch(() => {}); }, 15000);
}

// Each section loads on its own, so one failing call does not blank the page.
async function loadResponses() {
  const sections = [renderRespSummary(), renderRespDocuments()];
  if (can('admin')) sections.push(renderPushLog());
  const results = await Promise.allSettled(sections);
  const failed = results.find((r) => r.status === 'rejected');
  if (failed) throw failed.reason;
}

async function renderRespSummary() {
  const s = await api('/api/drc/push-log/summary');
  if (state.view !== 'responses' || !$('#respTiles')) return;
  const d = s.last24h;
  const tile = (label, value, tone = '', sub = '', small = false) => `<div class="metric static${tone ? ` ${tone}` : ''}">
      <div class="metric-label">${esc(label)}</div><div class="metric-value${small ? ' small' : ''}">${esc(value)}</div>
      ${sub ? `<div class="muted metric-sub">${esc(sub)}</div>` : ''}</div>`;
  const c5 = s.lastC5Receipt;
  const c5Failure = s.lastC5Failure;
  const c5Day = s.c5?.last24h || { success: 0, failed: 0 };
  const c5Week = s.c5?.last7d || { success: 0, failed: 0 };
  const lf = s.lastFailure;
  $('#respTiles').innerHTML = [
    tile('Received 24h', d.total.toLocaleString(), '', `7 days: ${s.last7d.total.toLocaleString()}`),
    tile('Success', d.success.toLocaleString(), 'ok', `7 days: ${s.last7d.success.toLocaleString()}`),
    tile('Failed', d.failed.toLocaleString(), d.failed > 0 ? 'bad' : '',
      d.failedByReason.length ? d.failedByReason.map((r) => `${r.reason}: ${r.n}`).join(' · ') : `7 days: ${s.last7d.failed.toLocaleString()}`),
    tile('Last C5 receipt', c5 ? dt(c5.at) : 'none yet', '', c5 ? `${c5.label}${c5.docNumber ? ` · ${c5.docNumber}` : ''}` : '', true),
    tile('C5 receipts 24h', `${c5Day.success.toLocaleString()} ok / ${c5Day.failed.toLocaleString()} failed`, c5Day.failed ? 'bad' : 'ok',
      `7 days: ${c5Week.success.toLocaleString()} ok / ${c5Week.failed.toLocaleString()} failed`, true),
    tile('Last C5 failure', c5Failure ? dt(c5Failure.at) : 'none', c5Failure ? 'bad' : '',
      c5Failure ? `${c5Failure.reason || 'unknown'} (HTTP ${c5Failure.httpStatus})${c5Failure.documentId ? ` · ${c5Failure.documentId}` : ''}` : '', true),
    tile('Last failure', lf ? dt(lf.at) : 'none', lf ? 'warn' : '', lf ? `${lf.reason || 'unknown'} (HTTP ${lf.httpStatus}${lf.replyStatus ? `, ${lf.replyStatus}` : ''})` : '', true),
  ].join('');
}

// Kind column of the push log. A refused push (401/503/400) whose body could not be read has no kind;
// a handshake or other non-POST request has none either and shows its method, as before.
const pushKindLabel = (r) => {
  if (r.kind) return r.label || r.kind;
  if (r.method && r.method !== 'POST') return r.method;
  return [400, 401, 503].includes(Number(r.http_status)) ? 'Unknown (refused before reading)' : '—';
};

async function renderPushLog() {
  const kind = responses.kind ? `&kind=${encodeURIComponent(responses.kind)}` : '';
  const rows = await api(`/api/drc/push-log?result=${encodeURIComponent(responses.result)}${kind}&limit=200`);
  if (state.view !== 'responses' || !$('#pushLogBody')) return;
  $('#pushLogBody').innerHTML = rows.length
    ? `<div class="table-wrap"><table class="fit-table"><thead><tr><th>Time</th><th>Result</th><th>Kind</th><th>Document</th><th class="num">HTTP</th><th>SAP status</th><th>Reason</th><th class="num">Duration</th><th></th></tr></thead><tbody>
       ${rows.map((r) => `<tr>
         <td>${esc(dt(r.at))}</td><td>${resultBadge(r.result)}</td>
         <td>${esc(pushKindLabel(r))}</td>
         <td class="mono">${esc(r.document_id || '')}</td>
         <td class="num">${esc(r.http_status)}</td><td>${esc(r.reply_status || '—')}</td>
         <td>${esc(r.reason || '')}</td>
         <td class="num">${r.duration_ms == null ? '' : `${esc(r.duration_ms)} ms`}</td>
         <td class="nowrap">${r.view ? `<button class="btn sm" data-push-view="${esc(r.view)}" data-title="${esc(r.label || 'SAP DRC push')}">View</button>` : ''}</td></tr>`).join('')}
       </tbody></table></div>`
    : `<p class="muted">${responses.result === 'all' ? 'No pushes received yet.' : `No ${responses.result === 'failed' ? 'failed' : 'successful'} pushes.`}</p>`;
}

async function renderRespDocuments() {
  const data = await api('/api/documents?responseStatus=PENDING,FAILED&limit=200');
  if (state.view !== 'responses' || !$('#respDocsBody')) return;
  const isAdmin = can('admin');
  $('#respDocsBody').innerHTML = data.rows.length
    ? `<div class="table-wrap"><table class="fit-table"><thead><tr><th>Document</th><th>Country</th><th>Authority status</th><th>Response status</th><th>Last error</th><th>Received at</th>${isAdmin ? '<th></th>' : ''}</tr></thead><tbody>
       ${data.rows.map((r) => `<tr class="clickable" data-id="${esc(r.id)}">
         <td><span class="mono">${esc(r.doc_number)}</span><div class="muted mono" style="font-size:11.5px">${esc(r.id)}</div></td>
         <td>${esc(r.country)}</td><td>${pill(r.status)}</td><td>${respBadge(r.response_status)}</td>
         <td>${esc(r.response_error || '')}</td><td>${esc(dt(r.response_received_at) || '—')}</td>
         ${isAdmin ? `<td class="nowrap"><button class="btn sm" data-retry="${esc(r.id)}"${r.status === 'SUBMITTED' ? '' : ' disabled title="Only a submitted document has a response to fetch"'}>Retry response</button></td>` : ''}</tr>`).join('')}
       </tbody></table></div>`
    : '<p class="muted">Every document has its response.</p>';
}

// Dashboard: SAP pushes in the last 24 hours, linking to the SAP responses page.
async function renderPushTile() {
  const s = await api('/api/drc/push-log/summary');
  if (state.view !== 'dashboard' || !$('#pushTile')) return;
  $('#pushTile').innerHTML = `<a class="metric push-tile ${s.last24h.failed ? 'bad' : 'ok'}" href="#responses">
      <div class="metric-label">SAP pushes 24h</div>
      <div><strong>${s.last24h.success.toLocaleString()}</strong> ok / <strong class="${s.last24h.failed ? 'sev-error' : ''}">${s.last24h.failed.toLocaleString()}</strong> failed</div></a>`;
}

// Document detail: the delivery of SAP DRC's response. The authority status is shown separately.
function responseDeliveryHtml(d) {
  const attempts = d.responseAttempts || [];
  return `<div class="card" style="margin-bottom:14px"><h3>Response delivery</h3>
    <p class="muted">Whether SAP DRC's response reached us. The authority status (${pill(d.status)}) is separate and never changed here.</p>
    <dl class="kv">
      <dt>Response status</dt><dd>${respBadge(d.responseStatus || 'NONE')}</dd>
      <dt>Received at</dt><dd>${esc(dt(d.responseReceivedAt) || '—')}</dd>
      <dt>Last error</dt><dd>${esc(d.responseError || '—')}</dd></dl>
    ${attempts.length
      ? `<div class="table-wrap" style="margin-top:10px"><table class="fit-table"><thead><tr><th>Time</th><th>Status</th><th>Action</th><th>Error</th></tr></thead><tbody>
         ${attempts.map((x) => `<tr><td>${esc(dt(x.at))}</td><td>${respBadge(x.status)}</td><td class="mono">${esc(x.action || '')}</td><td>${esc(x.error || '')}</td></tr>`).join('')}
         </tbody></table></div>`
      : '<p class="muted" style="margin-top:10px">No response attempts recorded yet.</p>'}</div>`;
}

const VIEWS = {
  dashboard: viewDashboard, cockpit: viewCockpit, upload: viewUpload, audit: viewAudit, rules: viewRules,
  companies: viewCompanies, drc: viewDrc, incoming: viewIncoming, responses: viewResponses,
  // Users and ERP systems are sections of the administration page.
  admin: viewAdmin, users: viewAdmin, erp: viewAdmin,
};

// ---- boot -------------------------------------------------------------------
// Company choice: saved in localStorage "edoc.company". Only "all" exists until a companies API is added.
const COMPANY_KEY = 'edoc.company';
{
  const sel = $('#companyDropdown');
  let saved = 'all';
  try { saved = localStorage.getItem(COMPANY_KEY) || 'all'; } catch { /* storage blocked: default */ }
  sel.value = [...sel.options].some((o) => o.value === saved) ? saved : 'all';
  sel.addEventListener('change', () => { try { localStorage.setItem(COMPANY_KEY, sel.value); } catch { /* not saved */ } });
}

api('/api/me').then((u) => { state.user = u; start(); }).catch(() => showLogin());
