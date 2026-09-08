const STATUS_ORDER = ['booked', 'picked_up', 'departed', 'in_transit', 'arrived', 'customs', 'cleared', 'delivered'];
const CHARGE_CATEGORIES = ['freight_fee', 'clearance_fee', 'local_delivery', 'customs_duty', 'vat', 'other'];
const PAYMENT_METHODS = ['Wire Transfer', 'Cash', 'Zelle', 'Bank Deposit', 'Check', 'Other'];

const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => Array.from(el.querySelectorAll(sel));

function fmtMoney(n) {
  const v = Number(n || 0);
  return (v < 0 ? '-$' : '$') + Math.abs(v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function fmtDate(s) {
  if (!s) return '—';
  return s.split(' ')[0].split('T')[0];
}

// Every name/notes/description/etc. below came from a form some user
// typed into. This app renders it into other users' screens via
// innerHTML — without escaping, a customer name like
// <img src=x onerror=fetch(...)> would run in whoever's browser views it.
function esc(v) {
  if (v == null) return '';
  return String(v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function api(path, opts) {
  const res = await fetch('/api' + path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts
  });
  if (res.status === 401) {
    showLogin();
    throw new Error('Session expired — please log in again.');
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || res.statusText);
  }
  if (res.status === 204) return null;
  return res.json();
}

// Wraps a form submit handler so any failure (network error, server
// rejection, a thrown exception) surfaces as a visible alert instead of
// failing silently — without this, an unhandled rejection in an async
// submit handler just logs to the console and the form appears to do
// nothing when clicked.
function guardedSubmit(handler) {
  return async e => {
    try {
      await handler(e);
    } catch (err) {
      console.error(err);
      alert('Something went wrong: ' + err.message);
    }
  };
}
const guardedClick = guardedSubmit;

// ---------- Sequential (voucher-style) entry ----------
// Enter moves focus to the next field in DOM order; Enter on the last
// field submits the form. Mirrors Tally-style voucher entry.
function enableSequentialEntry(form, { autofocus = true } = {}) {
  const fields = () => $$('input, select, textarea', form).filter(el => !el.disabled && el.type !== 'hidden');
  form.addEventListener('keydown', e => {
    if (e.key !== 'Enter') return;
    if (e.target.tagName === 'TEXTAREA' && !e.metaKey && !e.ctrlKey) return; // allow real newlines
    e.preventDefault();
    const list = fields();
    const idx = list.indexOf(e.target);
    const next = list[idx + 1];
    if (next) {
      next.focus();
      if (next.select) next.select();
    } else {
      form.requestSubmit();
    }
  });
  if (autofocus) {
    const first = fields()[0];
    if (first) first.focus();
  }
}

// Show only the field group matching the selected item type (vehicle vs. cargo)
function toggleItemFields(form) {
  const type = $('select[name="item_type"]', form).value;
  const vehicleBox = $('.item-fields-vehicle', form);
  const cargoBox = $('.item-fields-cargo', form);
  const isVehicle = type === 'vehicle';
  vehicleBox.style.display = isVehicle ? '' : 'none';
  cargoBox.style.display = isVehicle ? 'none' : '';
  $$('input, select', vehicleBox).forEach(el => { el.disabled = !isVehicle; });
  $$('input, select', cargoBox).forEach(el => { el.disabled = isVehicle; });
}

// ---------- Navigation ----------

function showTab(name) {
  $$('.tab-panel').forEach(p => p.classList.remove('active'));
  $('#tab-' + name).classList.add('active');
  if (name === 'gateway') loadGatewayStats();
  if (name === 'dashboard') loadDashboard();
  if (name === 'shipments') loadShipments();
  if (name === 'customers') loadCustomers();
  if (name === 'users') loadUsers();
}

async function loadGatewayStats() {
  const d = await api('/dashboard');
  const activeShipments = d.shipmentCount - (d.pipeline.delivered || 0) - (d.pipeline.cancelled || 0);
  $('#gateway-stats').innerHTML = `
    <div class="stat-card"><div class="label">Customers</div><div class="value">${d.customerCount}</div></div>
    <div class="stat-card"><div class="label">Active shipments</div><div class="value">${activeShipments}</div></div>
    <div class="stat-card"><div class="label">Outstanding</div><div class="value money ${d.outstanding > 0 ? 'negative' : ''}">${fmtMoney(d.outstanding)}</div></div>
    <div class="stat-card"><div class="label">Collected</div><div class="value money">${fmtMoney(d.collected)}</div></div>
  `;
}

document.addEventListener('click', e => {
  const gwItem = e.target.closest('.gateway-item');
  if (gwItem) {
    if (gwItem.dataset.tab) showTab(gwItem.dataset.tab);
    if (gwItem.dataset.action === 'new-shipment') openShipmentForm();
    if (gwItem.dataset.action === 'new-customer') openCustomerForm();
    return;
  }
  const backBtn = e.target.closest('[data-action="gateway"]');
  if (backBtn) { showTab('gateway'); return; }

  const pwToggle = e.target.closest('.pw-toggle');
  if (pwToggle) {
    const input = pwToggle.previousElementSibling;
    const showing = input.type === 'text';
    input.type = showing ? 'password' : 'text';
    pwToggle.textContent = showing ? 'Show' : 'Hide';
    pwToggle.setAttribute('aria-label', showing ? 'Show password' : 'Hide password');
  }
});

document.addEventListener('keydown', e => {
  if (!overlay.classList.contains('hidden')) {
    if (e.key === 'Escape') closeModal();
    return;
  }
  const activePanel = $('.tab-panel.active');
  if (e.key === 'Escape' && activePanel && activePanel.id !== 'tab-gateway') {
    showTab('gateway');
    return;
  }
  if (activePanel && activePanel.id === 'tab-gateway' && /^[1-6]$/.test(e.key)) {
    const item = $(`.gateway-item[data-key="${e.key}"]`);
    if (item) item.click();
  }
});

// ---------- Modal helpers ----------

const overlay = $('#modal-overlay');
const modal = $('#modal');
function openModal(html) {
  modal.innerHTML = html;
  overlay.classList.remove('hidden');
}
function closeModal() {
  overlay.classList.add('hidden');
  modal.innerHTML = '';
}
overlay.addEventListener('click', e => { if (e.target === overlay) closeModal(); });

// ---------- Today's date ----------

$('#today-date').textContent = new Date().toLocaleDateString(undefined, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });

// ---------- Dashboard ----------

async function loadDashboard(range = {}) {
  const ledgerQuery = new URLSearchParams();
  if (range.from) ledgerQuery.set('from', range.from);
  if (range.to) ledgerQuery.set('to', range.to);
  const qs = ledgerQuery.toString() ? '?' + ledgerQuery.toString() : '';

  const [d, customers, ledger, backups] = await Promise.all([
    api('/dashboard'), api('/customers'), api('/ledger' + qs), api('/backups')
  ]);
  const activeShipments = d.shipmentCount - (d.pipeline.delivered || 0) - (d.pipeline.cancelled || 0);
  const stageChips = STATUS_ORDER
    .map(s => ({ s, n: d.pipeline[s] || 0 }))
    .filter(x => x.n > 0)
    .map(x => `<span class="chip">${x.n} ${x.s.replace('_', ' ')}</span>`)
    .join('');

  const ledgerRows = ledger.entries.slice(0, 30).map(e => `
    <tr>
      <td>${fmtDate(e.date)}</td>
      <td><span class="badge ${e.type === 'inflow' ? 'status-delivered' : 'status-cancelled'}">${esc(e.type)}</span></td>
      <td>${esc(e.customer_name)}</td>
      <td>#${e.shipment_id}</td>
      <td class="meta">${esc(e.detail)}</td>
      <td class="money">${fmtMoney(e.amount)}</td>
    </tr>`).join('');

  const lastBackup = backups[0];

  $('#dashboard-content').innerHTML = `
    <div class="stat-grid">
      <div class="stat-card"><div class="label">Active shipments</div><div class="value">${activeShipments}</div></div>
      <div class="stat-card"><div class="label">Outstanding</div><div class="value money ${d.outstanding > 0 ? 'negative' : ''}">${fmtMoney(d.outstanding)}</div></div>
      <div class="stat-card"><div class="label">Collected</div><div class="value money">${fmtMoney(d.collected)}</div></div>
    </div>
    <div class="section-title">Pipeline</div>
    <div class="chip-row">${stageChips || '<span class="meta">No active shipments.</span>'}</div>

    <div class="section-title">Customer Search</div>
    <input type="text" id="dash-customer-search" placeholder="Type a customer name…" style="width:100%" />
    <div id="dash-customer-results"></div>

    <div class="section-title">Inflow / Outflow</div>
    <div class="inline-filter">
      <label>From <input type="date" id="ledger-from" value="${range.from || ''}" /></label>
      <label>To <input type="date" id="ledger-to" value="${range.to || ''}" /></label>
      <button type="button" id="ledger-filter-apply">Apply</button>
      <button type="button" class="secondary" id="ledger-filter-clear">Clear</button>
      <a href="/api/export/ledger.csv${qs}" class="button-link">Export CSV</a>
    </div>
    <div class="stat-grid">
      <div class="stat-card"><div class="label">Total inflow</div><div class="value money">${fmtMoney(ledger.totalInflow)}</div></div>
      <div class="stat-card"><div class="label">Total outflow</div><div class="value money">${fmtMoney(ledger.totalOutflow)}</div></div>
      <div class="stat-card"><div class="label">Net</div><div class="value money ${ledger.net < 0 ? 'negative' : ''}">${fmtMoney(ledger.net)}</div></div>
    </div>
    ${ledger.entries.length ? `
      <table>
        <thead><tr><th>Date</th><th>Type</th><th>Customer</th><th>Shipment</th><th>Detail</th><th>Amount</th></tr></thead>
        <tbody>${ledgerRows}</tbody>
      </table>
      ${ledger.entries.length > 30 ? `<p class="meta">Showing latest 30 of ${ledger.entries.length} transactions.</p>` : ''}
    ` : `<p class="meta">No inflow or outflow recorded in this range.</p>`}

    <div class="section-title">Backups</div>
    <div class="meta">${lastBackup ? `Last backup: ${new Date(lastBackup.modified).toLocaleString()} (${lastBackup.file})` : 'No backups yet.'} · ${backups.length} kept, automatic every 6 hours.</div>
    <div class="form-actions" style="justify-content:flex-start">
      <button type="button" id="backup-now">Backup Now</button>
    </div>
  `;

  $('#backup-now').addEventListener('click', guardedClick(async () => {
    await api('/backup', { method: 'POST' });
    loadDashboard(range);
  }));
  $('#ledger-filter-apply').addEventListener('click', () => {
    loadDashboard({ from: $('#ledger-from').value || undefined, to: $('#ledger-to').value || undefined });
  });
  $('#ledger-filter-clear').addEventListener('click', () => loadDashboard({}));

  const searchInput = $('#dash-customer-search');
  const resultsBox = $('#dash-customer-results');
  searchInput.addEventListener('input', () => {
    const q = searchInput.value.trim().toLowerCase();
    if (!q) { resultsBox.innerHTML = ''; return; }
    const matches = customers.filter(c => c.name.toLowerCase().includes(q));
    resultsBox.innerHTML = matches.length ? matches.map(c => `
      <div class="card" data-id="${c.id}">
        <div class="card-row">
          <div>
            <h3>${esc(c.name)} ${c.id_verified ? '<span class="badge">ID verified</span>' : ''}</h3>
            <div class="meta">${esc([c.phone, c.email, c.location].filter(Boolean).join(' · ')) || 'No contact info'}</div>
          </div>
          <div style="text-align:right">
            <div>${c.shipment_count} shipment${c.shipment_count === 1 ? '' : 's'}</div>
            <div class="money">${fmtMoney(c.total_collected)} collected</div>
            <div class="money ${c.outstanding > 0 ? 'negative' : ''}">${fmtMoney(c.outstanding)} outstanding</div>
          </div>
        </div>
      </div>
    `).join('') : `<p class="meta">No matching customers.</p>`;
    $$('.card', resultsBox).forEach(card => card.addEventListener('click', () => openCustomerDetail(card.dataset.id)));
  });
}

// ---------- Shipments list ----------

async function populateStatusFilter() {
  const sel = $('#status-filter');
  if (sel.dataset.filled) return;
  sel.dataset.filled = '1';
  [...STATUS_ORDER, 'cancelled'].forEach(s => {
    const opt = document.createElement('option');
    opt.value = s; opt.textContent = s.replace('_', ' ');
    sel.appendChild(opt);
  });
  sel.addEventListener('change', loadShipments);
}

async function loadShipments() {
  await populateStatusFilter();
  const status = $('#status-filter').value;
  const shipments = await api('/shipments' + (status ? `?status=${status}` : ''));
  const list = $('#shipments-list');
  if (!shipments.length) {
    list.innerHTML = `<p class="meta">No shipments yet.</p>`;
    return;
  }
  list.innerHTML = shipments.map(s => `
    <div class="card" data-id="${s.id}">
      <div class="card-row">
        <div>
          <h3>#${s.id} — ${esc(s.customer_name)} ${s.is_saved_customer ? '' : '<span class="badge">walk-in</span>'} <span class="badge status-${esc(s.status)}">${esc(s.status.replace('_', ' '))}</span></h3>
          <div class="meta">${esc(s.shipment_type)} · ${esc(s.origin_port)} → ${esc(s.destination_port || 'TBD')} · booked ${fmtDate(s.booked_date)}</div>
        </div>
        <div style="text-align:right">
          <div class="money">${fmtMoney(s.financials.revenue)} revenue</div>
          <div class="money ${s.financials.outstanding > 0 ? 'negative' : ''}">${fmtMoney(s.financials.outstanding)} outstanding</div>
        </div>
      </div>
    </div>
  `).join('');
  $$('.card', list).forEach(card => card.addEventListener('click', () => openShipmentDetail(card.dataset.id)));
}

$('#new-shipment-btn').addEventListener('click', () => openShipmentForm());

async function openShipmentForm() {
  const customers = await api('/customers');
  openModal(`
    <h2>New Shipment</h2>
    <div class="modal-body">
    <form id="shipment-form">
      <div class="voucher-row">
        <label>Customer</label>
        <div class="combo">
          <input type="text" id="customer-input" autocomplete="off" placeholder="Type a name…" required />
          <input type="hidden" name="customer_id" id="customer-id-hidden" />
          <div class="combo-list" id="customer-combo-list"></div>
        </div>
      </div>
      <div class="voucher-row">
        <label>Date</label>
        <input type="date" name="booked_date_input" id="shipment-date-input" value="${new Date().toISOString().slice(0, 10)}" />
      </div>
      <div class="voucher-row">
        <label>Type</label>
        <select name="shipment_type" required>
          <option value="vehicle">Vehicle</option>
          <option value="cargo">Cargo</option>
          <option value="mixed">Mixed</option>
        </select>
      </div>
      <div class="voucher-row">
        <label>Destination port</label>
        <input name="destination_port" placeholder="e.g. Apapa, Lagos" />
      </div>
      <div class="voucher-row">
        <label>Carrier / Vessel</label>
        <input name="carrier_vessel" />
      </div>
      <div class="voucher-row">
        <label>Notes</label>
        <textarea name="notes" rows="2"></textarea>
      </div>
      <div class="form-actions">
        <button type="button" class="secondary" id="cancel-modal">Cancel</button>
        <button type="submit">Create Shipment (Enter)</button>
      </div>
    </form>
    </div>
  `);
  $('#cancel-modal').addEventListener('click', closeModal);
  const form = $('#shipment-form');
  setupCustomerCombo(form, customers);
  form.addEventListener('submit', guardedSubmit(async e => {
    e.preventDefault();
    const nameInput = $('#customer-input', form);
    const hiddenId = $('#customer-id-hidden', form);
    const typedName = nameInput.value.trim();
    if (!typedName) { nameInput.focus(); alert('Enter a name.'); return; }

    const data = Object.fromEntries(new FormData(e.target));
    if (hiddenId.value) {
      // A suggestion was explicitly picked — link to that saved customer.
      data.customer_id = hiddenId.value;
    } else {
      // Free text with nothing picked — this is a walk-in, not a saved
      // customer. Reuse an existing customer only on an exact name match
      // (so retyping a regular's name still attaches to their history);
      // otherwise the name lives on the shipment itself and nothing gets
      // written to the customers table. Someone becomes a saved customer
      // only via the explicit "Save as Customer" action later.
      const existing = customers.find(c => c.name.toLowerCase() === typedName.toLowerCase());
      if (existing) {
        data.customer_id = existing.id;
      } else {
        data.walk_in_name = typedName;
      }
    }
    data.booked_date = data.booked_date_input || undefined;
    delete data.booked_date_input;
    const shipment = await api('/shipments', { method: 'POST', body: JSON.stringify(data) });
    closeModal();
    loadShipments();
    openShipmentDetail(shipment.id);
  }));
  enableSequentialEntry(form);
}

// Type-ahead customer picker: blank text field, dropdown of matching
// names appears as the user types. Selecting one locks in customer_id;
// leaving free text with no match is resolved (find-or-create) on submit.
function setupCustomerCombo(form, customers) {
  const input = $('#customer-input', form);
  const hidden = $('#customer-id-hidden', form);
  const list = $('#customer-combo-list', form);
  let highlighted = -1;

  function renderMatches() {
    const q = input.value.trim().toLowerCase();
    hidden.value = '';
    if (!q) { list.classList.remove('open'); list.innerHTML = ''; return; }
    const matches = customers
      .filter(c => c.name.toLowerCase().includes(q))
      .sort((a, b) => a.name.toLowerCase().indexOf(q) - b.name.toLowerCase().indexOf(q))
      .slice(0, 8);
    highlighted = -1;
    if (!matches.length) {
      list.innerHTML = `<div class="combo-empty">No match — "${esc(input.value.trim())}" will ship as a one-time customer (not saved to Customers)</div>`;
      list.classList.add('open');
      return;
    }
    list.innerHTML = matches.map((c, i) => `<div class="combo-option" data-id="${c.id}" data-index="${i}">${esc(c.name)}</div>`).join('');
    list.classList.add('open');
  }

  function selectOption(el) {
    if (!el) return;
    input.value = el.textContent;
    hidden.value = el.dataset.id;
    list.classList.remove('open');
    list.innerHTML = '';
  }

  input.addEventListener('input', renderMatches);
  input.addEventListener('focus', renderMatches);
  list.addEventListener('mousedown', e => {
    const opt = e.target.closest('.combo-option');
    if (opt) selectOption(opt);
  });

  input.addEventListener('keydown', e => {
    const options = $$('.combo-option', list);
    if (!options.length) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      highlighted = Math.min(highlighted + 1, options.length - 1);
      options.forEach((o, i) => o.classList.toggle('highlighted', i === highlighted));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      highlighted = Math.max(highlighted - 1, 0);
      options.forEach((o, i) => o.classList.toggle('highlighted', i === highlighted));
    } else if (e.key === 'Enter' && highlighted >= 0) {
      e.preventDefault();
      e.stopPropagation();
      selectOption(options[highlighted]);
    }
  });

  document.addEventListener('click', e => {
    if (!list.contains(e.target) && e.target !== input) list.classList.remove('open');
  });
}

// ---------- Shipment detail ----------

async function openShipmentDetail(id) {
  const s = await api(`/shipments/${id}`);
  const f = s.financials;

  const rowActions = (kind, id) => `
    <td><button type="button" class="secondary row-edit" data-kind="${kind}" data-id="${id}">Edit</button>
    <button type="button" class="danger row-delete" data-kind="${kind}" data-id="${id}">Delete</button></td>`;

  const itemsHtml = s.items.length ? `
    <table>
      <thead><tr><th>Type</th><th>Details</th><th>Actions</th></tr></thead>
      <tbody>
        ${s.items.map(i => `
          <tr>
            <td>${esc(i.item_type)}</td>
            <td>${i.item_type === 'vehicle'
              ? esc([i.year, i.make, i.model].filter(Boolean).join(' ')) + (i.vin ? ` · VIN ${esc(i.vin)}` : '')
              : esc(i.description || '') + (i.weight_lbs ? ` · ${esc(i.weight_lbs)} lbs` : '')}</td>
            ${rowActions('item', i.id)}
          </tr>`).join('')}
      </tbody>
    </table>` : `<p class="meta">No cargo items logged yet.</p>`;

  const chargesHtml = f.charges.length ? `
    <table>
      <thead><tr><th>Category</th><th>Quoted</th><th>Actual</th><th>Pass-through</th><th>Actions</th></tr></thead>
      <tbody>
        ${f.charges.map(c => `
          <tr>
            <td>${esc(c.category.replace('_', ' '))}</td>
            <td class="money">${fmtMoney(c.quoted_amount)}</td>
            <td class="money">${c.actual_amount != null ? fmtMoney(c.actual_amount) : '—'}</td>
            <td>${c.is_pass_through ? 'yes' : 'no'}</td>
            ${rowActions('charge', c.id)}
          </tr>`).join('')}
      </tbody>
    </table>` : `<p class="meta">No charges logged yet.</p>`;

  const paymentsHtml = f.payments.length ? `
    <table>
      <thead><tr><th>Date</th><th>Amount</th><th>Method</th><th>Reference</th><th>Actions</th></tr></thead>
      <tbody>
        ${f.payments.map(p => `
          <tr>
            <td>${fmtDate(p.paid_date)}</td>
            <td class="money">${fmtMoney(p.amount)}</td>
            <td>${esc(p.method) || '—'}</td>
            <td>${esc(p.reference) || '—'}</td>
            ${rowActions('payment', p.id)}
          </tr>`).join('')}
      </tbody>
    </table>` : `<p class="meta">No payments logged yet.</p>`;

  const statusButtons = [...STATUS_ORDER, 'cancelled'].map(st => `
    <button class="${st === s.status ? 'current' : 'secondary'}" data-status="${st}">${st.replace('_', ' ')}</button>
  `).join('');

  openModal(`
    <h2>Shipment #${s.id} — ${esc(s.customer_name)} ${s.is_saved_customer ? '' : '<span class="badge">walk-in</span>'}</h2>
    <div class="modal-body">
    <div class="meta">${esc(s.shipment_type)} · ${esc(s.origin_port)} → ${esc(s.destination_port || 'TBD')} · ${esc(s.carrier_vessel || 'carrier TBD')}</div>
    ${!s.is_saved_customer ? `<div class="form-actions" style="justify-content:flex-start"><button type="button" class="secondary" id="promote-customer">Save "${esc(s.customer_name)}" as a Customer</button></div>` : ''}
    <div class="status-track">${statusButtons}</div>

    <div class="section-title">Financial summary</div>
    <div class="stat-grid">
      <div class="stat-card"><div class="label">Revenue</div><div class="value money">${fmtMoney(f.revenue)}</div></div>
      <div class="stat-card"><div class="label">Pass-through</div><div class="value money">${fmtMoney(f.passThrough)}</div></div>
      <div class="stat-card"><div class="label">Collected</div><div class="value money">${fmtMoney(f.collected)}</div></div>
      <div class="stat-card"><div class="label">Outstanding</div><div class="value money ${f.outstanding > 0 ? 'negative' : ''}">${fmtMoney(f.outstanding)}</div></div>
    </div>

    <div class="section-title">1. Goods — Cargo items</div>
    ${itemsHtml}
    <form id="item-form">
      <div class="voucher-row"><label>Item type</label>
        <select name="item_type">
          <option value="vehicle">Vehicle</option>
          <option value="cargo">Cargo</option>
        </select>
      </div>
      <div class="item-fields-vehicle">
        <div class="voucher-row"><label>Make</label><input name="make" placeholder="Vehicle make" /></div>
        <div class="voucher-row"><label>Model</label><input name="model" /></div>
        <div class="voucher-row"><label>Year</label><input name="year" type="number" /></div>
        <div class="voucher-row"><label>VIN</label><input name="vin" /></div>
      </div>
      <div class="item-fields-cargo">
        <div class="voucher-row"><label>Description</label><input name="description" placeholder="Cargo description" /></div>
        <div class="voucher-row"><label>Weight (lbs)</label><input name="weight_lbs" type="number" step="0.1" /></div>
      </div>
      <div class="form-actions"><button type="submit">Add item (Enter)</button></div>
    </form>

    <div class="section-title">2. Price — Charges</div>
    ${chargesHtml}
    <form id="charge-form">
      <div class="voucher-row"><label>Category</label>
        <select name="category">
          ${CHARGE_CATEGORIES.map(c => `<option value="${c}">${c.replace('_', ' ')}</option>`).join('')}
        </select>
      </div>
      <div class="voucher-row"><label>Quoted amount</label><input name="quoted_amount" type="number" step="0.01" required /></div>
      <div class="voucher-row"><label>Actual amount</label><input name="actual_amount" type="number" step="0.01" placeholder="optional" /></div>
      <div class="form-actions"><button type="submit">Add charge (Enter)</button></div>
    </form>

    <div class="section-title">3. Others — Payments</div>
    ${paymentsHtml}
    <form id="payment-form">
      <div class="voucher-row"><label>Amount</label><input name="amount" type="number" step="0.01" required /></div>
      <div class="voucher-row"><label>Method</label>
        <select name="method">
          <option value="">Method…</option>
          ${PAYMENT_METHODS.map(m => `<option value="${m}">${m}</option>`).join('')}
        </select>
      </div>
      <div class="voucher-row"><label>Reference</label><input name="reference" /></div>
      <div class="form-actions"><button type="submit">Log payment (Enter)</button></div>
    </form>

    <div class="form-actions">
      <button type="button" class="danger" id="delete-shipment">Delete Shipment</button>
      <button type="button" class="secondary" id="edit-shipment">Edit Shipment</button>
      <button type="button" class="secondary" id="print-receipt">Print Receipt</button>
      <button type="button" class="secondary" id="cancel-modal">Close</button>
    </div>
    </div>
  `);

  $('#cancel-modal').addEventListener('click', closeModal);
  $('#print-receipt').addEventListener('click', () => window.open(`/receipts/${id}`, '_blank'));
  $('#edit-shipment').addEventListener('click', () => openShipmentEditForm(s));
  const promoteBtn = $('#promote-customer');
  if (promoteBtn) {
    promoteBtn.addEventListener('click', guardedClick(async () => {
      if (!confirm(`Save "${s.customer_name}" as a Customer? Future shipments under this name will attach to their history.`)) return;
      await api(`/shipments/${id}/promote-customer`, { method: 'POST' });
      openShipmentDetail(id);
      loadShipments();
      loadCustomers();
      loadDashboard();
    }));
  }
  $('#delete-shipment').addEventListener('click', guardedClick(async () => {
    if (!confirm(`Delete shipment #${id} for ${s.customer_name}? This also removes its cargo items, charges, and payments. This cannot be undone.`)) return;
    await api(`/shipments/${id}`, { method: 'DELETE' });
    closeModal();
    loadShipments();
    loadDashboard();
  }));

  $$('.status-track button').forEach(btn => btn.addEventListener('click', guardedClick(async () => {
    await api(`/shipments/${id}/status`, { method: 'PATCH', body: JSON.stringify({ status: btn.dataset.status }) });
    openShipmentDetail(id);
    loadShipments();
    loadDashboard();
  })));

  const itemForm = $('#item-form');
  toggleItemFields(itemForm);
  $('select[name="item_type"]', itemForm).addEventListener('change', () => toggleItemFields(itemForm));
  itemForm.addEventListener('submit', guardedSubmit(async e => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(e.target));
    const editingId = e.target.dataset.editingId;
    if (editingId) {
      await api(`/items/${editingId}`, { method: 'PUT', body: JSON.stringify(data) });
    } else {
      await api(`/shipments/${id}/items`, { method: 'POST', body: JSON.stringify(data) });
    }
    openShipmentDetail(id);
  }));
  enableSequentialEntry(itemForm, { autofocus: false });

  const chargeForm = $('#charge-form');
  chargeForm.addEventListener('submit', guardedSubmit(async e => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(e.target));
    if (data.actual_amount === '') delete data.actual_amount;
    const editingId = e.target.dataset.editingId;
    if (editingId) {
      await api(`/charges/${editingId}`, { method: 'PUT', body: JSON.stringify(data) });
    } else {
      await api(`/shipments/${id}/charges`, { method: 'POST', body: JSON.stringify(data) });
    }
    openShipmentDetail(id);
    loadShipments();
    loadDashboard();
  }));
  enableSequentialEntry(chargeForm, { autofocus: false });

  const paymentForm = $('#payment-form');
  paymentForm.addEventListener('submit', guardedSubmit(async e => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(e.target));
    const editingId = e.target.dataset.editingId;
    if (editingId) {
      await api(`/payments/${editingId}`, { method: 'PUT', body: JSON.stringify(data) });
    } else {
      await api(`/shipments/${id}/payments`, { method: 'POST', body: JSON.stringify(data) });
    }
    openShipmentDetail(id);
    loadShipments();
    loadDashboard();
  }));
  enableSequentialEntry(paymentForm, { autofocus: false });

  $$('.row-delete', modal).forEach(btn => btn.addEventListener('click', guardedClick(async () => {
    if (!confirm('Delete this record? This cannot be undone.')) return;
    const endpoint = { item: 'items', charge: 'charges', payment: 'payments' }[btn.dataset.kind];
    await api(`/${endpoint}/${btn.dataset.id}`, { method: 'DELETE' });
    openShipmentDetail(id);
    loadShipments();
    loadDashboard();
  })));

  $$('.row-edit', modal).forEach(btn => btn.addEventListener('click', () => {
    const rowId = btn.dataset.id;
    if (btn.dataset.kind === 'item') {
      const item = s.items.find(i => String(i.id) === rowId);
      itemForm.dataset.editingId = rowId;
      itemForm.elements['item_type'].value = item.item_type;
      toggleItemFields(itemForm);
      if (itemForm.elements['make']) itemForm.elements['make'].value = item.make || '';
      if (itemForm.elements['model']) itemForm.elements['model'].value = item.model || '';
      if (itemForm.elements['year']) itemForm.elements['year'].value = item.year || '';
      if (itemForm.elements['vin']) itemForm.elements['vin'].value = item.vin || '';
      if (itemForm.elements['description']) itemForm.elements['description'].value = item.description || '';
      if (itemForm.elements['weight_lbs']) itemForm.elements['weight_lbs'].value = item.weight_lbs || '';
      $('button[type="submit"]', itemForm).textContent = 'Update item (Enter)';
      itemForm.scrollIntoView({ behavior: 'smooth', block: 'center' });
    } else if (btn.dataset.kind === 'charge') {
      const charge = f.charges.find(c => String(c.id) === rowId);
      chargeForm.dataset.editingId = rowId;
      chargeForm.elements['category'].value = charge.category;
      chargeForm.elements['quoted_amount'].value = charge.quoted_amount;
      chargeForm.elements['actual_amount'].value = charge.actual_amount != null ? charge.actual_amount : '';
      $('button[type="submit"]', chargeForm).textContent = 'Update charge (Enter)';
      chargeForm.scrollIntoView({ behavior: 'smooth', block: 'center' });
    } else if (btn.dataset.kind === 'payment') {
      const payment = f.payments.find(p => String(p.id) === rowId);
      paymentForm.dataset.editingId = rowId;
      paymentForm.elements['amount'].value = payment.amount;
      paymentForm.elements['method'].value = payment.method || '';
      paymentForm.elements['reference'].value = payment.reference || '';
      $('button[type="submit"]', paymentForm).textContent = 'Update payment (Enter)';
      paymentForm.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }));
}

function openShipmentEditForm(s) {
  openModal(`
    <h2>Edit Shipment #${s.id}</h2>
    <div class="modal-body">
    <form id="shipment-edit-form">
      <div class="voucher-row"><label>Date</label><input type="date" name="booked_date" value="${esc(s.booked_date ? s.booked_date.slice(0, 10) : '')}" /></div>
      <div class="voucher-row"><label>Type</label>
        <select name="shipment_type">
          <option value="vehicle" ${s.shipment_type === 'vehicle' ? 'selected' : ''}>Vehicle</option>
          <option value="cargo" ${s.shipment_type === 'cargo' ? 'selected' : ''}>Cargo</option>
          <option value="mixed" ${s.shipment_type === 'mixed' ? 'selected' : ''}>Mixed</option>
        </select>
      </div>
      <div class="voucher-row"><label>Destination port</label><input name="destination_port" value="${esc(s.destination_port || '')}" /></div>
      <div class="voucher-row"><label>Carrier / Vessel</label><input name="carrier_vessel" value="${esc(s.carrier_vessel || '')}" /></div>
      <div class="voucher-row"><label>Notes</label><textarea name="notes" rows="2">${esc(s.notes || '')}</textarea></div>
      <div class="form-actions">
        <button type="button" class="secondary" id="cancel-modal">Cancel</button>
        <button type="submit">Save Changes (Enter)</button>
      </div>
    </form>
    </div>
  `);
  $('#cancel-modal').addEventListener('click', closeModal);
  const form = $('#shipment-edit-form');
  form.addEventListener('submit', guardedSubmit(async e => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(e.target));
    await api(`/shipments/${s.id}`, { method: 'PUT', body: JSON.stringify(data) });
    closeModal();
    loadShipments();
    loadDashboard();
    openShipmentDetail(s.id);
  }));
  enableSequentialEntry(form);
}

// ---------- Customers ----------

async function loadCustomers() {
  const customers = await api('/customers');
  const list = $('#customers-list');
  if (!customers.length) {
    list.innerHTML = `<p class="meta">No customers yet.</p>`;
    return;
  }
  list.innerHTML = customers.map(c => `
    <div class="card" data-id="${c.id}">
      <div class="card-row">
        <div>
          <h3>${esc(c.name)} ${c.id_verified ? '<span class="badge">ID verified</span>' : ''}</h3>
          <div class="meta">${esc([c.phone, c.email, c.location].filter(Boolean).join(' · ')) || 'No contact info'}</div>
        </div>
        <div style="text-align:right">
          <div>${c.shipment_count} shipment${c.shipment_count === 1 ? '' : 's'}</div>
          <div class="money">${fmtMoney(c.total_collected)} collected</div>
          <div class="money ${c.outstanding > 0 ? 'negative' : ''}">${fmtMoney(c.outstanding)} outstanding</div>
        </div>
      </div>
    </div>
  `).join('');
  $$('.card', list).forEach(card => card.addEventListener('click', () => openCustomerDetail(card.dataset.id)));
}

async function openCustomerDetail(id) {
  const c = await api(`/customers/${id}`);
  const shipmentsHtml = c.shipments.length ? c.shipments.map(s => `
    <div class="card">
      <div class="card-row">
        <div>
          <strong>#${s.id}</strong> <span class="badge status-${esc(s.status)}">${esc(s.status.replace('_', ' '))}</span>
          <div class="meta">${esc(s.shipment_type)} · booked ${fmtDate(s.booked_date)}</div>
        </div>
        <div class="money">${fmtMoney(s.financials.collected)} / ${fmtMoney(s.financials.billed)}</div>
      </div>
    </div>
  `).join('') : `<p class="meta">No shipments yet.</p>`;

  openModal(`
    <h2>${esc(c.name)}</h2>
    <div class="modal-body">
    <div class="meta">${esc([c.phone, c.email, c.location].filter(Boolean).join(' · ')) || 'No contact info'}</div>
    <div class="meta">${c.id_verified ? 'ID verified' : 'ID not on file'}</div>
    ${c.notes ? `<p>${esc(c.notes)}</p>` : ''}
    <div class="section-title">Shipment history</div>
    ${shipmentsHtml}
    <div class="form-actions">
      <button type="button" class="danger" id="delete-customer">Delete Customer</button>
      <button type="button" class="secondary" id="edit-customer">Edit</button>
      <button type="button" class="secondary" id="cancel-modal">Close</button>
    </div>
    </div>
  `);
  $('#cancel-modal').addEventListener('click', closeModal);
  $('#edit-customer').addEventListener('click', () => openCustomerForm(c));
  $('#delete-customer').addEventListener('click', guardedClick(async () => {
    if (c.shipments.length) {
      alert(`Cannot delete: this customer has ${c.shipments.length} shipment(s) on record. Delete those first.`);
      return;
    }
    if (!confirm(`Delete customer ${c.name}? This cannot be undone.`)) return;
    await api(`/customers/${id}`, { method: 'DELETE' });
    closeModal();
    loadCustomers();
  }));
}

$('#new-customer-btn').addEventListener('click', () => openCustomerForm());

function openCustomerForm(existing) {
  const isEdit = !!existing;
  openModal(`
    <h2>${isEdit ? 'Edit Customer' : 'New Customer'}</h2>
    <div class="modal-body">
    <form id="customer-form">
      <div class="voucher-row"><label>Name</label><input name="name" required value="${esc(existing ? existing.name : '')}" /></div>
      <div class="voucher-row"><label>Phone</label><input name="phone" value="${esc(existing?.phone || '')}" /></div>
      <div class="voucher-row"><label>Email</label><input name="email" type="email" value="${esc(existing?.email || '')}" /></div>
      <div class="voucher-row"><label>Location</label><input name="location" placeholder="e.g. Diaspora - Houston, TX" value="${esc(existing?.location || '')}" /></div>
      <div class="voucher-row"><label>ID verified</label><input type="checkbox" name="id_verified" style="width:auto;justify-self:start" ${existing?.id_verified ? 'checked' : ''} /></div>
      <div class="voucher-row"><label>Notes</label><textarea name="notes" rows="2">${esc(existing?.notes || '')}</textarea></div>
      <div class="form-actions">
        <button type="button" class="secondary" id="cancel-modal">Cancel</button>
        <button type="submit">${isEdit ? 'Save Changes' : 'Create Customer'} (Enter)</button>
      </div>
    </form>
    </div>
  `);
  $('#cancel-modal').addEventListener('click', closeModal);
  const form = $('#customer-form');
  form.addEventListener('submit', guardedSubmit(async e => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const data = Object.fromEntries(fd);
    data.id_verified = fd.get('id_verified') === 'on';
    if (isEdit) {
      await api(`/customers/${existing.id}`, { method: 'PUT', body: JSON.stringify(data) });
      closeModal();
      loadCustomers();
      openCustomerDetail(existing.id);
    } else {
      await api('/customers', { method: 'POST', body: JSON.stringify(data) });
      closeModal();
      loadCustomers();
    }
  }));
  enableSequentialEntry(form);
}

// ---------- Auth ----------

function showLogin() {
  $('#app-shell').hidden = true;
  $('#login-screen').hidden = false;
  const err = $('#login-error');
  err.hidden = true;
  err.textContent = '';
  const form = $('#login-form');
  form.reset();
  const first = $('input[name="username"]', form);
  if (first) first.focus();
}
enableSequentialEntry($('#login-form'));

function showApp(username) {
  $('#login-screen').hidden = true;
  $('#app-shell').hidden = false;
  $('#whoami').textContent = username;
  showTab('gateway');
}

$('#login-form').addEventListener('submit', async e => {
  e.preventDefault();
  const data = Object.fromEntries(new FormData(e.target));
  const err = $('#login-error');
  const btn = $('button[type="submit"]', e.target);
  // Without this, a click gives no visible response until the request
  // finishes — reads as "nothing happened," inviting repeated clicks that
  // can burn through the login rate limit for what was really one attempt.
  if (btn.disabled) return;
  btn.disabled = true;
  const originalLabel = btn.textContent;
  btn.textContent = 'Logging in…';
  err.hidden = true;
  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data)
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      err.textContent = body.error || 'Login failed';
      err.hidden = false;
      return;
    }
    showApp(body.username);
  } catch {
    err.textContent = 'Could not reach the server.';
    err.hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = originalLabel;
  }
});

$('#logout-btn').addEventListener('click', guardedClick(async () => {
  await fetch('/api/logout', { method: 'POST' });
  showLogin();
}));

// ---------- Users management ----------

async function loadUsers() {
  const [users, session] = await Promise.all([api('/users'), api('/session')]);
  $('#users-content').innerHTML = `
    <div class="section-title">Accounts</div>
    ${users.map(u => `
      <div class="card">
        <div class="card-row">
          <div><strong>${esc(u.username)}</strong>${u.username === session.username ? ' <span class="badge">you</span>' : ''}</div>
          <div>
            <button type="button" class="secondary" data-action="reset-pw" data-id="${u.id}" data-username="${esc(u.username)}">Reset password</button>
            ${users.length > 1 ? `<button type="button" class="danger" data-action="remove-user" data-id="${u.id}">Remove</button>` : ''}
          </div>
        </div>
      </div>
    `).join('')}
    <div class="section-title">Add a user</div>
    <form id="add-user-form">
      <div class="voucher-row"><label>Username</label><input name="username" required /></div>
      <div class="voucher-row"><label>Password</label>
        <div class="pw-field">
          <input name="password" type="password" required minlength="8" placeholder="min. 8 characters" />
          <button type="button" class="pw-toggle" aria-label="Show password">Show</button>
        </div>
      </div>
      <div class="form-actions"><button type="submit">Add user (Enter)</button></div>
    </form>
  `;

  $$('[data-action="remove-user"]', $('#users-content')).forEach(btn => btn.addEventListener('click', guardedClick(async () => {
    if (!confirm('Remove this user? They will be logged out immediately.')) return;
    await api(`/users/${btn.dataset.id}`, { method: 'DELETE' });
    loadUsers();
  })));

  $$('[data-action="reset-pw"]', $('#users-content')).forEach(btn => btn.addEventListener('click', guardedClick(async () => {
    const pw = prompt(`New password for ${btn.dataset.username} (min. 8 characters):`);
    if (!pw) return;
    if (pw.length < 8) { alert('Password must be at least 8 characters.'); return; }
    await api(`/users/${btn.dataset.id}/password`, { method: 'POST', body: JSON.stringify({ password: pw }) });
    alert('Password updated.');
  })));

  const addForm = $('#add-user-form');
  addForm.addEventListener('submit', guardedSubmit(async e => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(e.target));
    await api('/users', { method: 'POST', body: JSON.stringify(data) });
    loadUsers();
  }));
  enableSequentialEntry(addForm, { autofocus: false });
}

// ---------- Init ----------

(async function init() {
  try {
    const session = await fetch('/api/session');
    if (session.ok) {
      const body = await session.json();
      showApp(body.username);
    } else {
      showLogin();
    }
  } catch {
    showLogin();
  }
})();
