'use strict';

/* ---------- Helfer ---------- */
const $ = (sel, root = document) => root.querySelector(sel);
const pad = n => String(n).padStart(2, '0');
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtKm = n => n.toLocaleString('de-DE', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const fmtEur = n => n.toLocaleString('de-DE', { style: 'currency', currency: 'EUR' });
const round1 = n => Math.round(n * 10) / 10;
const round2 = n => Math.round(n * 100) / 100;
const todayStr = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

function parseNum(s) {
  let t = String(s).replace(/\s/g, '');
  if (t.includes(',')) t = t.replace(/\./g, '').replace(',', '.');
  const n = parseFloat(t);
  return Number.isFinite(n) ? n : NaN;
}

const store = {
  get(key, fallback) {
    try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; } catch (e) { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch (e) { toast('Speichern fehlgeschlagen: Speicher voll?'); return false; }
  }
};

/* ---------- Daten ---------- */
let trips = store.get('fk.trips', []);
let places = store.get('fk.places', []);
let routeCache = store.get('fk.routes', {});
const settings = Object.assign({ rate: 0.40, startMode: 'gps', roundTrip: false }, store.get('fk.settings', {}));

// Zustand des Formulars. baseKm = einfache Strecke; im Feld steht baseKm × (1 oder 2).
const form = { id: null, from: null, to: null, baseKm: null, fromTouched: false };
let lastPos = null;
let routeSeq = 0;

const amountOf = t => round2(t.km * t.rate);

/* ---------- Erinnerung an die Datensicherung ---------- */
// at = Zeitpunkt der letzten Sicherung, pending = Änderungen seither, since = Zeitpunkt der ersten davon
const BACKUP_AFTER_CHANGES = 5;
const BACKUP_AFTER_DAYS = 7;
let backupState = store.get('fk.backup', null) || { at: 0, pending: trips.length, since: trips.length ? Date.now() : 0 };
let backupSnoozed = false;

function markChanged() {
  backupState.pending++;
  if (!backupState.since) backupState.since = Date.now();
  store.set('fk.backup', backupState);
  renderBackupHint();
}

function renderBackupHint() {
  const n = backupState.pending;
  const dateText = ts => new Date(ts).toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });
  const changes = `${n} ${n === 1 ? 'Änderung' : 'Änderungen'}`;
  const due = trips.length > 0 && (n >= BACKUP_AFTER_CHANGES || (n > 0 && Date.now() - backupState.since > BACKUP_AFTER_DAYS * 86400000));
  $('#backup-hint').hidden = !due || backupSnoozed;
  $('#backup-hint-text').textContent = backupState.at
    ? `${changes} seit der letzten Sicherung am ${dateText(backupState.at)}.`
    : 'Deine Fahrten wurden noch nie gesichert.';
  $('#backup-status').textContent = (backupState.at ? `Letzte Sicherung: ${dateText(backupState.at)}` : 'Noch keine Sicherung erstellt') +
    (n > 0 && trips.length ? `, ${changes} seither.` : '.') +
    ' Alle Fahrten liegen nur auf diesem Gerät.';
}

/* ---------- Dienste: Adresssuche und Route ---------- */
const PHOTON = 'https://photon.komoot.io';
const ROUTERS = [
  'https://routing.openstreetmap.de/routed-car/route/v1/driving/',
  'https://router.project-osrm.org/route/v1/driving/'
];

async function getJson(url, ms = 8000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const res = await fetch(url, { signal: ctl.signal });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function labelOf(p) {
  const street = [p.street, p.housenumber].filter(Boolean).join(' ');
  const town = p.city || p.town || p.village || p.county || '';
  const city = [p.postcode, town].filter(Boolean).join(' ');
  const parts = [];
  if (p.name && p.name !== p.street && p.name !== town) parts.push(p.name);
  if (street) parts.push(street);
  if (city) parts.push(city);
  if (!parts.length) parts.push(p.name || p.country || 'Unbekannter Ort');
  if (p.countrycode && p.countrycode !== 'DE' && p.country && !parts.includes(p.country)) parts.push(p.country);
  return parts.join(', ');
}

function toPlaces(json) {
  const seen = new Set();
  const out = [];
  for (const f of (json && json.features) || []) {
    const label = labelOf(f.properties || {});
    if (seen.has(label)) continue;
    seen.add(label);
    out.push({ label, lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0] });
  }
  return out;
}

async function searchPlaces(q) {
  const url = new URL(PHOTON + '/api/');
  url.searchParams.set('q', q);
  url.searchParams.set('limit', '6');
  url.searchParams.set('lang', 'de');
  const bias = lastPos || places.find(p => p.lat != null);
  if (bias) { url.searchParams.set('lat', bias.lat); url.searchParams.set('lon', bias.lon); }
  return toPlaces(await getJson(url));
}

async function reverseGeocode(lat, lon) {
  const found = toPlaces(await getJson(`${PHOTON}/reverse?lat=${lat}&lon=${lon}&lang=de`));
  return found.length ? found[0].label : null;
}

async function fetchRoute(a, b) {
  const key = [a.lon, a.lat, b.lon, b.lat].map(n => Number(n).toFixed(5)).join(',');
  if (routeCache[key]) return routeCache[key];
  const path = `${a.lon},${a.lat};${b.lon},${b.lat}?overview=false`;
  for (const base of ROUTERS) {
    try {
      const j = await getJson(base + path);
      if (j.code === 'Ok' && j.routes && j.routes[0]) {
        const r = { km: j.routes[0].distance / 1000, min: Math.round(j.routes[0].duration / 60) };
        const keys = Object.keys(routeCache);
        if (keys.length >= 200) delete routeCache[keys[0]];
        routeCache[key] = r;
        store.set('fk.routes', routeCache);
        return r;
      }
    } catch (e) { /* nächsten Dienst versuchen */ }
  }
  throw new Error('Keine Route');
}

/* ---------- Meldungen ---------- */
let toastTimer;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

function setStatus(msg, warn) {
  const el = $('#route-status');
  el.textContent = msg || '';
  el.classList.toggle('warn', !!warn);
}

/* ---------- Formular ---------- */
const factor = () => ($('#round').checked ? 2 : 1);

function renderKm() {
  $('#km').value = form.baseKm == null ? '' : fmtKm(round1(form.baseKm * factor()));
  renderAmount();
}

function currentKm() {
  const n = parseNum($('#km').value);
  return n > 0 ? round1(n) : NaN;
}

function renderAmount() {
  const km = currentKm();
  $('#amount').textContent = km > 0 ? `${fmtKm(km)} km × ${fmtEur(settings.rate)} = ${fmtEur(round2(km * settings.rate))}` : '';
}

function setPlace(which, place, route = true) {
  form[which] = place;
  $('#' + which).value = place ? place.label : '';
  if (route) updateRoute();
}

async function updateRoute() {
  const a = form.from, b = form.to;
  const my = ++routeSeq;
  if (!a || !b) { setStatus(''); return; }
  if (a.lat == null || b.lat == null) {
    setStatus('Für die automatische Berechnung Start und Ziel aus den Vorschlägen wählen.');
    return;
  }
  setStatus('Strecke wird berechnet …');
  try {
    const r = await fetchRoute(a, b);
    if (my !== routeSeq) return;
    form.baseKm = r.km;
    renderKm();
    const dur = r.min >= 60 ? `${Math.floor(r.min / 60)} h ${r.min % 60} min` : `${r.min} min`;
    setStatus(`Autoroute: ${fmtKm(round1(r.km))} km einfach, etwa ${dur}`);
  } catch (e) {
    if (my !== routeSeq) return;
    setStatus(navigator.onLine === false
      ? 'Offline: bitte Kilometer von Hand eintragen.'
      : 'Strecke konnte nicht berechnet werden. Bitte Kilometer von Hand eintragen.', true);
  }
}

function locate(silent) {
  if (!navigator.geolocation) { if (!silent) toast('Standort wird von diesem Gerät nicht unterstützt'); return; }
  const btn = $('#locate');
  btn.classList.add('busy');
  navigator.geolocation.getCurrentPosition(async pos => {
    const lat = pos.coords.latitude, lon = pos.coords.longitude;
    lastPos = { lat, lon };
    let label = null;
    try { label = await reverseGeocode(lat, lon); } catch (e) { /* ohne Adresse weiter */ }
    btn.classList.remove('busy');
    // Automatische Ortung überschreibt nichts, was inzwischen eingetippt wurde.
    if (silent && (form.fromTouched || form.id)) return;
    setPlace('from', { label: label || `Standort ${lat.toFixed(4)}, ${lon.toFixed(4)}`, lat, lon });
  }, err => {
    btn.classList.remove('busy');
    if (!silent) toast(err.code === 1 ? 'Standortzugriff ist nicht erlaubt' : 'Standort nicht verfügbar');
  }, { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 });
}

function setupPlaceField(which) {
  const input = $('#' + which);
  const list = $('#' + which + '-suggest');
  let items = [], timer, seq = 0;

  const render = arr => {
    items = arr;
    list.innerHTML = arr.map((p, i) =>
      `<li role="option" data-i="${i}">${p.recent ? '<span class="tag">Zuletzt</span>' : ''}<span class="lbl">${esc(p.label)}</span></li>`).join('');
    list.hidden = !arr.length;
  };

  const update = () => {
    const q = input.value.trim();
    const ql = q.toLowerCase();
    const local = places
      .filter(p => !ql || p.label.toLowerCase().includes(ql))
      .slice(0, q ? 3 : 6)
      .map(p => Object.assign({ recent: true }, p));
    render(local);
    clearTimeout(timer);
    const my = ++seq;
    if (q.length < 3) return;
    timer = setTimeout(async () => {
      try {
        const found = await searchPlaces(q);
        if (my !== seq) return;
        const known = new Set(local.map(p => p.label));
        render(local.concat(found.filter(p => !known.has(p.label))));
      } catch (e) { /* offline: nur die zuletzt verwendeten Orte */ }
    }, 300);
  };

  const choose = p => {
    seq++;
    clearTimeout(timer);
    list.hidden = true;
    if (which === 'from') form.fromTouched = true;
    setPlace(which, { label: p.label, lat: p.lat, lon: p.lon });
    input.blur();
  };

  input.addEventListener('focus', update);
  input.addEventListener('input', () => {
    if (which === 'from') form.fromTouched = true;
    const text = input.value.trim();
    form[which] = text ? { label: text } : null;
    update();
    updateRoute();
  });
  input.addEventListener('keydown', e => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    if (items[0]) choose(items[0]);
  });
  list.addEventListener('click', e => {
    const li = e.target.closest('li');
    if (li) choose(items[Number(li.dataset.i)]);
  });
  document.addEventListener('pointerdown', e => {
    if (!e.target.closest(`.place[data-which="${which}"]`)) { seq++; clearTimeout(timer); list.hidden = true; }
  });
}

function rememberPlace(p) {
  if (!p || p.lat == null) return;
  places = [{ label: p.label, lat: p.lat, lon: p.lon }].concat(places.filter(x => x.label !== p.label)).slice(0, 30);
}

function renderReasons() {
  const seen = [];
  for (const t of trips) if (t.reason && !seen.includes(t.reason)) seen.push(t.reason);
  $('#reasons').innerHTML = seen.slice(0, 20).map(r => `<option value="${esc(r)}">`).join('');
}

function resetForm() {
  form.id = null; form.from = null; form.to = null; form.baseKm = null; form.fromTouched = false;
  routeSeq++;
  $('#trip-form').reset();
  $('#date').value = todayStr();
  $('#round').checked = settings.roundTrip;
  $('#save').textContent = 'Fahrt speichern';
  $('#edit-actions').hidden = true;
  setStatus('');
  renderKm();
  renderReasons();
  if ($('#view-new').classList.contains('active')) $('#title').textContent = 'Neue Fahrt';

  // Start vorbelegen: zuletzt verwendeter Start sofort, der aktuelle Standort ersetzt ihn, sobald er da ist.
  if (settings.startMode !== 'none') {
    const last = trips.length ? trips.reduce((a, b) => (b.created > a.created ? b : a)).from : null;
    if (last) setPlace('from', last, false);
    if (settings.startMode === 'gps') locate(true);
  }
}

function editTrip(id) {
  const t = trips.find(x => x.id === id);
  if (!t) return;
  routeSeq++;
  form.id = t.id; form.from = t.from; form.to = t.to; form.fromTouched = true;
  form.baseKm = t.km / (t.roundTrip ? 2 : 1);
  $('#date').value = t.date;
  $('#from').value = t.from ? t.from.label : '';
  $('#to').value = t.to ? t.to.label : '';
  $('#round').checked = !!t.roundTrip;
  $('#reason').value = t.reason || '';
  $('#save').textContent = 'Änderungen speichern';
  $('#edit-actions').hidden = false;
  setStatus('');
  renderKm();
  showView('new');
}

function saveTrip(e) {
  e.preventDefault();
  const date = $('#date').value;
  const km = currentKm();
  if (!date) { toast('Bitte ein Datum wählen'); return; }
  if (!(km > 0)) { toast('Bitte die gefahrenen Kilometer eintragen'); $('#km').focus(); return; }

  const existing = form.id ? trips.find(t => t.id === form.id) : null;
  const trip = {
    id: form.id || newId(),
    date,
    from: form.from,
    to: form.to,
    roundTrip: $('#round').checked,
    km,
    reason: $('#reason').value.trim(),
    rate: existing ? existing.rate : settings.rate,
    created: existing ? existing.created : Date.now()
  };
  trips = existing ? trips.map(t => (t.id === trip.id ? trip : t)) : trips.concat(trip);
  rememberPlace(trip.to);
  rememberPlace(trip.from);
  if (!store.set('fk.trips', trips)) return;
  store.set('fk.places', places);
  markChanged();

  toast(`${existing ? 'Geändert' : 'Gespeichert'}: ${fmtKm(km)} km`);
  const wasEdit = !!existing;
  resetForm();
  if (wasEdit) showView('list');
  else window.scrollTo(0, 0);
}

function deleteTrip() {
  if (!form.id || !confirm('Diese Fahrt wirklich löschen?')) return;
  trips = trips.filter(t => t.id !== form.id);
  store.set('fk.trips', trips);
  markChanged();
  resetForm();
  showView('list');
  toast('Fahrt gelöscht');
}

/* ---------- Fahrtenliste ---------- */
let period = 'y:' + new Date().getFullYear();
const monthName = ym => new Date(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)) - 1, 1).toLocaleDateString('de-DE', { month: 'long', year: 'numeric' });
const dayLabel = iso => new Date(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10))).toLocaleDateString('de-DE', { weekday: 'short', day: '2-digit', month: '2-digit' });

function filteredTrips() {
  const list = trips.filter(t =>
    period === 'all' ||
    (period[0] === 'y' && t.date.startsWith(period.slice(2))) ||
    (period[0] === 'm' && t.date.startsWith(period.slice(2))));
  return list.sort((a, b) => (a.date === b.date ? a.created - b.created : a.date < b.date ? -1 : 1));
}

function renderPeriodOptions() {
  const years = new Set([String(new Date().getFullYear())]);
  const months = new Set();
  trips.forEach(t => { years.add(t.date.slice(0, 4)); months.add(t.date.slice(0, 7)); });
  let html = '<option value="all">Alle Fahrten</option>';
  [...years].sort().reverse().forEach(y => {
    html += `<option value="y:${y}">Jahr ${y}</option>`;
    [...months].filter(m => m.startsWith(y)).sort().reverse().forEach(m => {
      html += `<option value="m:${m}">${esc(monthName(m))}</option>`;
    });
  });
  const sel = $('#period');
  sel.innerHTML = html;
  sel.value = period;
  if (sel.value !== period) { period = 'all'; sel.value = period; }
}

function renderList() {
  renderPeriodOptions();
  const list = filteredTrips();
  const km = list.reduce((s, t) => s + t.km, 0);
  const eur = list.reduce((s, t) => s + amountOf(t), 0);
  $('#summary').innerHTML =
    `<div><b>${list.length}</b><span>${list.length === 1 ? 'Fahrt' : 'Fahrten'}</span></div>` +
    `<div><b>${fmtKm(km)}</b><span>Kilometer</span></div>` +
    `<div><b>${fmtEur(eur)}</b><span>Fahrtkosten</span></div>`;
  $('#export').disabled = !list.length;

  if (!list.length) {
    $('#trips').innerHTML = `<p class="empty">${trips.length ? 'Keine Fahrten in diesem Zeitraum.' : 'Noch keine Fahrten gespeichert.'}</p>`;
    return;
  }
  const groups = new Map();
  list.slice().reverse().forEach(t => {
    const ym = t.date.slice(0, 7);
    if (!groups.has(ym)) groups.set(ym, []);
    groups.get(ym).push(t);
  });
  let html = '';
  groups.forEach((items, ym) => {
    const sum = items.reduce((s, t) => s + t.km, 0);
    html += `<div class="month"><span>${esc(monthName(ym))}</span><span>${fmtKm(sum)} km</span></div><div class="triplist">`;
    items.forEach(t => {
      const a = t.from ? t.from.label : '', b = t.to ? t.to.label : '';
      const routeText = a && b ? `${a} → ${b}` : (a || b || 'Fahrt ohne Ortsangabe');
      const sub = [dayLabel(t.date), t.reason, t.roundTrip ? 'hin und zurück' : ''].filter(Boolean).join(' · ');
      html += `<button type="button" class="trip" data-id="${esc(t.id)}">` +
        `<span class="t-main"><span class="t-route">${esc(routeText)}</span><span class="t-sub">${esc(sub)}</span></span>` +
        `<span class="t-km">${fmtKm(t.km)} km<small>${fmtEur(amountOf(t))}</small></span></button>`;
    });
    html += '</div>';
  });
  $('#trips').innerHTML = html;
}

/* ---------- Export ---------- */
async function shareOrDownload(blob, filename) {
  try {
    const file = new File([blob], filename, { type: blob.type });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file] });
      return true;
    }
  } catch (e) {
    if (e && e.name === 'AbortError') return false;   // Teilen-Dialog geschlossen
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
  return true;
}

function buildExportRows(list) {
  const rows = [['Datum', 'Start', 'Ziel', 'Hin und zurück', 'Kilometer', 'Grund', '€ je km', 'Betrag'].map(v => ({ v, s: 1 }))];
  list.forEach(t => {
    rows.push([
      { v: xlsxDateSerial(t.date), s: 2 },
      { v: t.from ? t.from.label : '' },
      { v: t.to ? t.to.label : '' },
      { v: t.roundTrip ? 'Ja' : 'Nein' },
      { v: t.km, s: 3 },
      { v: t.reason || '' },
      { v: t.rate, s: 7 },
      { v: amountOf(t), s: 4 }
    ]);
  });
  const last = list.length + 1;
  rows.push([
    { v: 'Summe', s: 1 }, null, null, null,
    { f: `SUM(E2:E${last})`, v: round1(list.reduce((s, t) => s + t.km, 0)), s: 5 },
    null, null,
    { f: `SUM(H2:H${last})`, v: round2(list.reduce((s, t) => s + amountOf(t), 0)), s: 6 }
  ]);
  return rows;
}

function exportExcel() {
  const list = filteredTrips();
  if (!list.length) return;
  const bytes = buildXlsx({ sheetName: 'Fahrtkosten', widths: [12, 36, 36, 15, 12, 30, 10, 12], rows: buildExportRows(list) });
  const suffix = period === 'all' ? 'alle' : period.slice(2);
  const blob = new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  shareOrDownload(blob, `Fahrtkosten_${suffix}.xlsx`);
}

/* ---------- Sicherung ---------- */
async function backup() {
  if (!trips.length) { toast('Es gibt noch keine Fahrten zu sichern'); return; }
  const data = { app: 'fahrtkosten', version: 1, exported: new Date().toISOString(), trips, places, settings };
  const done = await shareOrDownload(new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' }), `Fahrtkosten_Sicherung_${todayStr()}.json`);
  if (!done) return;   // abgebrochen: Erinnerung bleibt stehen
  backupState = { at: Date.now(), pending: 0, since: 0 };
  store.set('fk.backup', backupState);
  renderBackupHint();
}

async function restore(file) {
  try {
    const data = JSON.parse(await file.text());
    if (!data || !Array.isArray(data.trips)) throw new Error('Format');
    const valid = data.trips.filter(t => t && t.id && /^\d{4}-\d{2}-\d{2}$/.test(t.date) && t.km > 0);
    const known = new Set(trips.map(t => t.id));
    const added = valid.filter(t => !known.has(t.id)).map(t => Object.assign({ rate: settings.rate, created: Date.now() }, t));
    if (!added.length) { toast('Keine neuen Fahrten in der Sicherung'); return; }
    if (!confirm(`${added.length} ${added.length === 1 ? 'Fahrt' : 'Fahrten'} aus der Sicherung hinzufügen?`)) return;
    trips = trips.concat(added);
    store.set('fk.trips', trips);
    if (Array.isArray(data.places)) {
      const labels = new Set(places.map(p => p.label));
      places = places.concat(data.places.filter(p => p && p.label && p.lat != null && !labels.has(p.label))).slice(0, 30);
      store.set('fk.places', places);
    }
    renderReasons();
    toast(`${added.length} ${added.length === 1 ? 'Fahrt' : 'Fahrten'} hinzugefügt`);
  } catch (e) {
    toast('Die Datei ist keine gültige Sicherung');
  }
}

/* ---------- Ansichten ---------- */
const TITLES = { list: 'Fahrten', settings: 'Einstellungen' };

function showView(name) {
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + name));
  document.querySelectorAll('.tabs button').forEach(b => b.classList.toggle('active', b.dataset.view === name));
  $('#title').textContent = name === 'new' ? (form.id ? 'Fahrt bearbeiten' : 'Neue Fahrt') : TITLES[name];
  if (name === 'list') renderList();
  window.scrollTo(0, 0);
}

function renderSettings() {
  $('#rate').value = settings.rate.toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 3 });
  $('#start-mode').value = settings.startMode;
  $('#default-round').checked = settings.roundTrip;
}

/* ---------- Start ---------- */
function init() {
  setupPlaceField('from');
  setupPlaceField('to');

  $('#trip-form').addEventListener('submit', saveTrip);
  $('#locate').addEventListener('click', () => { form.fromTouched = true; locate(false); });
  $('#swap').addEventListener('click', () => {
    const a = form.from, b = form.to;
    form.fromTouched = true;
    setPlace('from', b, false);
    setPlace('to', a, false);
    updateRoute();
  });
  $('#round').addEventListener('change', renderKm);
  $('#km').addEventListener('input', () => {
    const n = parseNum($('#km').value);
    form.baseKm = n > 0 ? n / factor() : null;
    routeSeq++;
    setStatus('');
    renderAmount();
  });
  $('#km').addEventListener('blur', () => { if (form.baseKm != null) renderKm(); });
  $('#cancel-edit').addEventListener('click', () => { resetForm(); showView('list'); });
  $('#delete-trip').addEventListener('click', deleteTrip);

  document.querySelectorAll('.tabs button').forEach(b => b.addEventListener('click', () => showView(b.dataset.view)));
  $('#period').addEventListener('change', e => { period = e.target.value; renderList(); });
  $('#trips').addEventListener('click', e => { const el = e.target.closest('.trip'); if (el) editTrip(el.dataset.id); });
  $('#export').addEventListener('click', exportExcel);

  $('#rate').addEventListener('change', () => {
    const n = parseNum($('#rate').value);
    if (n >= 0) { settings.rate = n; store.set('fk.settings', settings); }
    renderSettings();
    renderAmount();
  });
  $('#start-mode').addEventListener('change', e => { settings.startMode = e.target.value; store.set('fk.settings', settings); });
  $('#default-round').addEventListener('change', e => {
    settings.roundTrip = e.target.checked;
    store.set('fk.settings', settings);
    if (!form.id) { $('#round').checked = settings.roundTrip; renderKm(); }
  });
  $('#backup').addEventListener('click', backup);
  $('#backup-now').addEventListener('click', backup);
  $('#backup-later').addEventListener('click', () => { backupSnoozed = true; renderBackupHint(); });
  $('#restore').addEventListener('click', () => $('#restore-file').click());
  $('#restore-file').addEventListener('change', e => { if (e.target.files[0]) restore(e.target.files[0]); e.target.value = ''; });

  renderSettings();
  renderBackupHint();
  resetForm();

  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
}

init();
