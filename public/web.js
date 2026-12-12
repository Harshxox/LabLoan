import { lenderQueues, loanStatus } from './lender-queues.js';

const byId = (id) => document.getElementById(id);
const format = new Intl.DateTimeFormat(undefined, {
  month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
});
const timeRange = (start, end) => `${format.format(start)} to ${format.format(end)}`;
const text = (id, value) => { byId(id).textContent = value; };
const statuses = { reserved: 'Reserved', checked_out: 'Checked out', returned: 'Returned', cancelled: 'Cancelled', overdue: 'Overdue', missed: 'Missed pickup' };

async function api(path, { body, key } = {}) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (key) headers.Authorization = `Bearer ${key}`;
  const result = await fetch(`/api${path}`, {
    method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined,
  });
  const payload = await result.json();
  if (!result.ok) throw Object.assign(new Error(payload.message), { code: payload.code });
  return payload;
}

function displayError(id, error) {
  text(id, error.message || 'Please try again.');
}

function localValue(timestamp) {
  const date = new Date(timestamp);
  return new Date(timestamp - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function borrowView() {
  const windowForm = byId('check-window');
  const reservationForm = byId('reserve');
  const confirmation = byId('confirmation');
  const soon = Math.ceil(Date.now() / 300_000) * 300_000 + 300_000;
  windowForm.elements.start.value = localValue(soon);
  windowForm.elements.end.value = localValue(soon + 3_600_000);
  text('time-zone', `Times use ${Intl.DateTimeFormat().resolvedOptions().timeZone}.`);
  let selected;
  let slot;
  let version = 0;
  let pending;

  function clearSelection() {
    selected = undefined;
    reservationForm.hidden = true;
  }

  function drawInventory(items) {
    const list = byId('items');
    const count = items.filter((item) => item.available).length;
    text('stock-count', `${count} available for this time`);
    list.replaceChildren();
    for (const item of items) {
      const card = byId('equipment-card').content.firstElementChild.cloneNode(true);
      const select = card.querySelector('button');
      card.querySelector('.category').textContent = item.demo ? `${item.category} · Sample` : item.category;
      card.querySelector('.availability').textContent = item.available ? 'Available' : 'Unavailable for this time';
      card.querySelector('.availability').classList.toggle('open', item.available);
      card.querySelector('h3').textContent = item.name;
      card.querySelector('.location').textContent = item.location;
      card.querySelector('.limit').textContent = `Up to ${item.maxHours} hours`;
      select.disabled = !item.available;
      select.addEventListener('click', () => {
        selected = item;
        for (const sibling of list.children) sibling.classList.toggle('is-selected', sibling === card);
        text('selected-item', item.name);
        text('selected-window', timeRange(slot.start, slot.end));
        text('reserve-error', '');
        reservationForm.hidden = false;
        confirmation.hidden = true;
        reservationForm.elements.borrower.focus();
      });
      list.append(card);
    }
    if (items.length === 0) text('stock-error', 'The lender has no items listed yet.');
  }

  async function refresh() {
    const requestedVersion = ++version;
    const start = Date.parse(windowForm.elements.start.value);
    const end = Date.parse(windowForm.elements.end.value);
    clearSelection();
    byId('items').replaceChildren();
    text('stock-error', '');
    text('stock-count', 'Checking…');
    try {
      const data = await api(`/inventory?start=${start}&end=${end}`);
      if (version !== requestedVersion) return;
      slot = { start, end };
      drawInventory(data.items);
    } catch (error) {
      if (version !== requestedVersion) return;
      text('stock-count', '');
      displayError('stock-error', error);
    }
  }

  windowForm.addEventListener('input', () => {
    version++;
    clearSelection();
    byId('items').replaceChildren();
    text('stock-count', '');
    text('stock-error', 'Check availability for your new time.');
    text('reserve-error', '');
  });
  windowForm.addEventListener('submit', (event) => {
    event.preventDefault();
    refresh();
  });
  reservationForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!selected) return;
    const item = selected;
    const details = { itemId: item.id, ...slot, borrower: reservationForm.elements.borrower.value.trim() };
    const signature = JSON.stringify(details);
    if (pending?.signature !== signature) pending = { signature, requestId: crypto.randomUUID() };
    const button = reservationForm.querySelector('button');
    button.disabled = true;
    text('reserve-error', '');
    try {
      const { reservation } = await api('/reservations', { body: { ...details, requestId: pending.requestId } });
      const active = reservation.status === 'reserved';
      text('confirmation-title', active ? 'Reservation confirmed' : statuses[reservation.status]);
      text('confirmation-details', `${item.name} · ${item.location} · ${timeRange(reservation.start, reservation.end)}`);
      text('pickup-code', reservation.pickupCode ?? '');
      text('pickup-note', active ? 'Save this code and show it at pickup.' : `This reservation is ${statuses[reservation.status].toLowerCase()}.`);
      confirmation.hidden = false;
      pending = undefined;
      await refresh();
    } catch (error) {
      if (error.code === 'unavailable') await refresh();
      displayError('reserve-error', error);
    } finally {
      button.disabled = false;
    }
  });
  refresh();
}

function node(tag, value, className) {
  const result = document.createElement(tag);
  if (className) result.className = className;
  if (value) result.textContent = value;
  return result;
}

function lenderView() {
  let key;
  let loadVersion = 0;
  let reservations = [];
  let names = new Map();
  const login = byId('lender-login');
  const dashboard = byId('dashboard');
  const filter = byId('equipment-filter');
  const queues = {
    pickup: ['Ready for pickup', 'No reservations are ready for pickup.'],
    upcoming: ['Upcoming', 'No upcoming reservations.'],
    checkedOut: ['Checked out', 'No equipment is checked out.'],
    history: ['History', 'No completed, cancelled, or missed reservations.'],
  };

  async function update(id, action, body, button) {
    button.disabled = true;
    text('lender-message', '');
    try {
      await api(`/lender/reservations/${id}/${action}`, { key, body });
      await refresh();
    } catch (error) {
      displayError('lender-message', error);
    } finally {
      button.disabled = false;
    }
  }

  function actionButton(value, loan, action) {
    const button = node('button', value, `button${action === 'cancel' ? ' secondary' : ''}`);
    button.type = 'button';
    button.addEventListener('click', () => update(loan.id, action, {}, button));
    return button;
  }

  function drawLoan(loan, itemName, current, showPickup) {
    const card = node('article', '', 'loan panel');
    const details = node('div', '', 'loan-details');
    details.append(node('h4', itemName), node('p', loan.borrower), node('p', timeRange(loan.start, loan.end), 'muted'));
    if (loan.returnedAt) details.append(node('p', `Returned ${format.format(loan.returnedAt)}`, 'muted'));
    const controls = node('div', '', 'loan-actions');
    controls.append(node('span', statuses[current], `status ${current}`));
    if (current === 'reserved') {
      if (showPickup) {
        const form = node('form', '', 'pickup-form');
        const label = node('label', 'Pickup code');
        const input = node('input');
        input.required = true;
        input.pattern = '[A-Fa-f0-9]{10}';
        input.maxLength = 10;
        input.autocomplete = 'off';
        label.append(input);
        const button = node('button', 'Record pickup', 'button');
        form.append(label, button);
        form.addEventListener('submit', (event) => {
          event.preventDefault();
          update(loan.id, 'pickup', { code: input.value }, button);
        });
        controls.append(form);
      }
      controls.append(actionButton('Cancel reservation', loan, 'cancel'));
    }
    if (current === 'checked_out' || current === 'overdue') controls.append(actionButton('Record return', loan, 'return'));
    card.append(details, controls);
    return card;
  }

  function drawQueues() {
    const now = Date.now();
    const groups = lenderQueues(reservations, now, filter.value);
    const sections = Object.entries(queues).map(([id, [label, empty]]) => {
      const section = node('section', '', 'loan-queue');
      const heading = node('h3', `${label} (${groups[id].length})`);
      heading.id = `queue-${id}`;
      section.setAttribute('aria-labelledby', heading.id);
      section.append(heading);
      if (groups[id].length) {
        section.append(...groups[id].map((loan) =>
          drawLoan(loan, names.get(loan.itemId), loanStatus(loan, now), id === 'pickup')));
      } else {
        section.append(node('p', empty, 'panel muted empty-queue'));
      }
      return section;
    });
    byId('loans').replaceChildren(...sections);
  }

  async function refresh() {
    const version = ++loadVersion;
    byId('refresh').disabled = true;
    text('lender-message', '');
    try {
      const result = await api('/lender', { key });
      if (version !== loadVersion) return;
      reservations = result.reservations;
      names = new Map(result.items.map((item) => [item.id, item.name]));
      for (const { itemId } of reservations) {
        if (!names.has(itemId)) names.set(itemId, itemId);
      }
      const selected = filter.value;
      const entries = [...names].sort((first, second) => first[1].localeCompare(second[1]));
      filter.replaceChildren(new Option('All equipment', ''), ...entries.map(([id, name]) => new Option(name, id)));
      filter.value = names.has(selected) ? selected : '';
      drawQueues();
      dashboard.hidden = false;
      login.hidden = true;
      login.reset();
    } catch (error) {
      if (version === loadVersion) displayError('lender-message', error);
    } finally {
      if (version === loadVersion) byId('refresh').disabled = false;
    }
  }

  login.addEventListener('submit', (event) => {
    event.preventDefault();
    key = login.elements.key.value;
    refresh();
  });
  byId('refresh').addEventListener('click', refresh);
  filter.addEventListener('change', drawQueues);
}

const lender = location.pathname === '/lender';
byId('main').append(byId(lender ? 'lender-view' : 'borrow-view').content.cloneNode(true));
byId(lender ? 'lender-nav' : 'borrow-nav').setAttribute('aria-current', 'page');
if (lender) lenderView();
else borrowView();
