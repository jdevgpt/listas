import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
import { SUPABASE_URL, SUPABASE_ANON_KEY } from './config.js';

const APP_VERSION = '1.1.0';
const BUCKET = 'fotos';
const ICONS = ['🛒', '🥦', '🍎', '🥩', '🧴', '💊', '🐶', '🎁', '🧹', '🧺', '🔧', '🌱', '🏠', '👶', '📦', '🍷', '🎉', '✅'];

// ---------- utilidades ----------
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const LS = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* lleno o bloqueado */ } },
};
const uuid = () => (crypto.randomUUID ? crypto.randomUUID()
  : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => { const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16); }));
const now = () => new Date().toISOString();
const fmtCode = (c) => (c || '').replace(/^(.{3})(.{3})$/, '$1-$2');
const fmtDate = (iso) => {
  if (!iso) return '';
  const d = new Date(iso);
  return d.toLocaleDateString('es-ES', { day: 'numeric', month: 'short' }) + ' ' + d.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
};
const isNetErr = (e) => !navigator.onLine || /fetch|network|load failed|timeout|offline/i.test(String(e?.message || e || ''));
const configured = () => SUPABASE_URL && !SUPABASE_URL.includes('TU-PROYECTO') && SUPABASE_ANON_KEY && !SUPABASE_ANON_KEY.includes('TU-CLAVE');

// ---------- estado ----------
const S = {
  sb: null,
  user: null,
  name: LS.get('lc_name', ''),
  houses: LS.get('lc_houses', []),
  houseId: LS.get('lc_house', null),
  lists: [],
  items: [],
  listId: null,
  outbox: LS.get('lc_outbox', []),
  flushing: false,
  offline: !navigator.onLine,
  rtOk: false,
  channel: null,
  showDone: LS.get('lc_showdone', true),
  openItemId: null,
  sheetHandler: null,
  uploading: new Set(),
  localPhotos: {},
  urlCache: {},
};

const house = () => S.houses.find((h) => h.id === S.houseId);
const sortedLists = () => [...S.lists].sort((a, b) => (a.position - b.position) || a.created_at?.localeCompare(b.created_at));
const currentList = () => S.lists.find((l) => l.id === S.listId);
const itemById = (id) => S.items.find((i) => i.id === id);
const pendingIds = () => new Set(S.outbox.map((o) => o.row.id));

// ---------- arranque ----------
async function init() {
  registerSW();
  bindStatic();
  if (!configured()) return showSetup();

  S.sb = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, storageKey: 'lc_auth' },
  });

  const params = new URLSearchParams(location.search);
  const joinCode = params.get('unir');
  if (joinCode) history.replaceState(null, '', location.pathname);

  if (S.houseId && house()) { loadCache(); renderAll(); }

  try {
    await ensureSession();
  } catch (e) {
    if (isNetErr(e) && S.houseId) { setOffline(true); return; }
    return showFatal('No se pudo iniciar sesión en Supabase', e);
  }

  if (joinCode && S.name) {
    try { await joinHouse(joinCode); return; } catch (e) { toast(e.message || 'Código no válido'); }
  }

  try { await loadHouses(); } catch (e) {
    if (isNetErr(e) && S.houses.length) { setOffline(true); return; }
    return showFatal('No se pudieron cargar tus casas', e);
  }

  if (!S.houses.length || joinCode) return showOnboarding(joinCode);
  if (!house()) S.houseId = S.houses[0].id;
  await openHouse(S.houseId);
  flush();
}

async function ensureSession() {
  const { data } = await S.sb.auth.getSession();
  if (data?.session) { S.user = data.session.user; return; }
  const res = await S.sb.auth.signInAnonymously();
  if (res.error) throw res.error;
  S.user = res.data.user;
}

async function loadHouses() {
  const { data, error } = await S.sb.from('house_members')
    .select('display_name, houses(id, name, code)')
    .eq('user_id', S.user.id);
  if (error) throw error;
  S.houses = (data || []).filter((r) => r.houses).map((r) => ({ ...r.houses, me: r.display_name }));
  LS.set('lc_houses', S.houses);
}

async function openHouse(id) {
  S.houseId = id;
  LS.set('lc_house', id);
  closeSheet();
  hideScreen();
  loadCache();
  renderAll();
  await fetchHouse();
  subscribe();
}

function loadCache() {
  const c = LS.get('lc_cache_' + S.houseId, null);
  S.lists = c?.lists || [];
  S.items = c?.items || [];
  pickList();
}

function saveCache() {
  if (S.houseId) LS.set('lc_cache_' + S.houseId, { lists: S.lists, items: S.items });
}

function pickList() {
  if (!S.lists.find((l) => l.id === S.listId)) {
    const saved = LS.get('lc_list_' + S.houseId, null);
    S.listId = S.lists.find((l) => l.id === saved) ? saved : sortedLists()[0]?.id || null;
  }
}

function merge(local, remote, pending) {
  const out = remote.filter((r) => !pending.has(r.id));
  for (const r of local) if (pending.has(r.id)) out.push(r);
  return out;
}

async function fetchHouse() {
  if (!S.sb || !S.houseId) return;
  const id = S.houseId;
  try {
    const [l, i, h] = await Promise.all([
      S.sb.from('lists').select('*').eq('house_id', id),
      S.sb.from('items').select('*').eq('house_id', id),
      S.sb.from('houses').select('id, name, code').eq('id', id).maybeSingle(),
    ]);
    const err = l.error || i.error || h.error;
    if (err) throw err;
    if (id !== S.houseId) return;
    if (!h.data) { // nos han sacado o la casa ya no existe
      S.houses = S.houses.filter((x) => x.id !== id);
      LS.set('lc_houses', S.houses);
      if (S.houses.length) return openHouse(S.houses[0].id);
      return showOnboarding();
    }
    Object.assign(house() || {}, h.data);
    const pending = pendingIds();
    S.lists = merge(S.lists, l.data || [], pending);
    S.items = merge(S.items, i.data || [], pending);
    pickList();
    setOffline(false);
    renderAll();
  } catch (e) {
    if (isNetErr(e)) setOffline(true);
    else toast('Error al cargar: ' + (e.message || e));
  }
}

// ---------- tiempo real ----------
function subscribe() {
  if (!S.sb) return;
  if (S.channel) S.sb.removeChannel(S.channel);
  const h = S.houseId;
  const f = { schema: 'public', filter: `house_id=eq.${h}` };
  S.rtOk = false;
  S.channel = S.sb.channel('casa-' + h)
    .on('postgres_changes', { ...f, event: 'INSERT', table: 'items' }, (p) => onRt('items', p))
    .on('postgres_changes', { ...f, event: 'UPDATE', table: 'items' }, (p) => onRt('items', p))
    .on('postgres_changes', { ...f, event: 'INSERT', table: 'lists' }, (p) => onRt('lists', p))
    .on('postgres_changes', { ...f, event: 'UPDATE', table: 'lists' }, (p) => onRt('lists', p))
    // los borrados no se pueden filtrar: llegan solo con el id
    .on('postgres_changes', { schema: 'public', event: 'DELETE', table: 'items' }, (p) => onRt('items', p))
    .on('postgres_changes', { schema: 'public', event: 'DELETE', table: 'lists' }, (p) => onRt('lists', p))
    .on('postgres_changes', { schema: 'public', event: 'UPDATE', table: 'houses', filter: `id=eq.${h}` }, (p) => {
      const cur = house();
      if (cur && p.new) { cur.name = p.new.name; LS.set('lc_houses', S.houses); renderHeader(); }
    })
    .subscribe((status) => {
      const was = S.rtOk;
      S.rtOk = status === 'SUBSCRIBED';
      renderSync();
      if (S.rtOk && !was) { flush(); fetchHouse(); }
    });
}

function onRt(table, p) {
  const arr = table === 'items' ? S.items : S.lists;
  const pending = pendingIds();
  if (p.eventType === 'DELETE') {
    const id = p.old?.id;
    if (!id || pending.has(id)) return;
    const idx = arr.findIndex((r) => r.id === id);
    if (idx < 0) return;
    arr.splice(idx, 1);
    if (table === 'items' && S.openItemId === id) closeSheet();
    if (table === 'lists') pickList();
  } else {
    const row = p.new;
    if (!row || row.house_id !== S.houseId || pending.has(row.id)) return;
    const idx = arr.findIndex((r) => r.id === row.id);
    if (idx >= 0) arr[idx] = row; else arr.push(row);
  }
  renderAll();
}

// ---------- cambios (con cola para cuando no hay cobertura) ----------
function mutate(table, op, row) {
  const arr = table === 'items' ? S.items : S.lists;
  if (op === 'delete') {
    const idx = arr.findIndex((r) => r.id === row.id);
    if (idx >= 0) arr.splice(idx, 1);
  } else if (op === 'insert') {
    const idx = arr.findIndex((r) => r.id === row.id);
    if (idx >= 0) arr[idx] = { ...arr[idx], ...row }; else arr.push({ ...row });
  } else {
    const cur = arr.find((r) => r.id === row.id);
    if (cur) Object.assign(cur, row);
  }
  S.outbox.push({ t: table, op, row: { ...row } });
  LS.set('lc_outbox', S.outbox);
  if (table === 'lists') pickList();
  renderAll();
  flush();
}

async function flush() {
  if (S.flushing || !S.sb || !S.user || !S.outbox.length) { renderSync(); return; }
  S.flushing = true;
  renderSync();
  try {
    while (S.outbox.length) {
      const o = S.outbox[0];
      let res;
      try {
        if (o.op === 'insert') res = await S.sb.from(o.t).upsert(o.row);
        else if (o.op === 'update') { const { id, ...rest } = o.row; res = await S.sb.from(o.t).update(rest).eq('id', id); }
        else res = await S.sb.from(o.t).delete().eq('id', o.row.id);
      } catch (e) { res = { error: e }; }
      if (res.error) {
        if (isNetErr(res.error)) { setOffline(true); break; }
        console.error(res.error);
        toast('No se pudo guardar un cambio: ' + (res.error.message || ''));
      }
      S.outbox.shift();
      LS.set('lc_outbox', S.outbox);
      if (!res.error) setOffline(false);
    }
  } finally {
    S.flushing = false;
    renderSync();
  }
}

function setOffline(v) {
  S.offline = v;
  $('#offlineBanner').hidden = !v;
  renderSync();
}

// ---------- acciones: casas ----------
async function createHouse(name) {
  const { data, error } = await S.sb.rpc('create_house', { p_name: name, p_display: S.name });
  if (error) throw error;
  await loadHouses();
  await openHouse(data.id);
  setTimeout(() => openHouseSheet(), 300);
}

async function joinHouse(code) {
  const { data, error } = await S.sb.rpc('join_house', { p_code: code, p_display: S.name });
  if (error) throw new Error(/no válido/i.test(error.message) ? 'Ese código no existe' : error.message);
  await loadHouses();
  await openHouse(data.id);
  toast('¡Te has unido a ' + data.name + '!');
}

async function leaveHouse() {
  const h = house();
  if (!h || !confirm(`¿Salir de "${h.name}"? Si eres la última persona, la casa y sus listas se borrarán.`)) return;
  const { error } = await S.sb.rpc('leave_house', { p_house: h.id });
  if (error) return toast(error.message);
  localStorage.removeItem('lc_cache_' + h.id);
  S.houses = S.houses.filter((x) => x.id !== h.id);
  LS.set('lc_houses', S.houses);
  closeSheet();
  if (S.houses.length) openHouse(S.houses[0].id); else { S.houseId = null; showOnboarding(); }
}

async function setMyName(name) {
  name = name.trim();
  if (!name || name === S.name) return;
  S.name = name;
  LS.set('lc_name', name);
  if (S.sb && S.user) await S.sb.from('house_members').update({ display_name: name }).eq('user_id', S.user.id);
}

async function shareInvite() {
  const h = house();
  if (!h) return;
  const url = `${location.origin}${location.pathname}?unir=${h.code}`;
  const text = `Únete a "${h.name}" en ListaCasa para compartir la lista de la compra.\nCódigo: ${fmtCode(h.code)}`;
  if (navigator.share) {
    try { await navigator.share({ title: 'ListaCasa', text, url }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  try { await navigator.clipboard.writeText(`${text}\n${url}`); toast('Enlace copiado'); } catch { prompt('Copia este enlace:', url); }
}

// ---------- acciones: listas ----------
function saveList({ id, name, kind, icon }) {
  name = name.trim() || (kind === 'tareas' ? 'Tareas' : 'Compra');
  if (id) return mutate('lists', 'update', { id, name, icon, kind });
  const pos = Math.max(0, ...S.lists.map((l) => l.position || 0)) + 1;
  const row = { id: uuid(), house_id: S.houseId, name, kind, icon, position: pos, created_at: now() };
  mutate('lists', 'insert', row);
  selectList(row.id);
}

function deleteList(id) {
  const l = S.lists.find((x) => x.id === id);
  if (!l) return;
  const n = S.items.filter((i) => i.list_id === id).length;
  if (!confirm(`¿Borrar la lista "${l.name}"${n ? ` y sus ${n} elementos` : ''}?`)) return;
  S.items.filter((i) => i.list_id === id && i.photo_path).forEach((i) => removePhoto(i.photo_path));
  S.items = S.items.filter((i) => i.list_id !== id);
  mutate('lists', 'delete', { id });
  closeSheet();
}

function selectList(id) {
  S.listId = id;
  LS.set('lc_list_' + S.houseId, id);
  renderAll();
}

// ---------- acciones: elementos ----------
function parseQty(text) {
  const m = text.match(/^(\d+(?:[.,]\d+)?\s*(?:kg|g|gr|l|ml|ud|uds|x|paq|paquetes?|latas?|botellas?|docenas?)?)\s+(.+)$/i);
  if (m) return { qty: m[1].trim(), text: m[2].trim() };
  const m2 = text.match(/^(.+?)\s+x\s?(\d+)$/i);
  if (m2) return { qty: m2[2], text: m2[1].trim() };
  return { qty: '', text };
}

function addItem(raw, file) {
  const list = currentList();
  if (!list) return toast('Crea primero una lista');
  let { qty, text } = list.kind === 'compra' ? parseQty(raw.trim()) : { qty: '', text: raw.trim() };
  if (!text && !file) return;
  if (!text) text = 'Foto';
  const row = {
    id: uuid(), house_id: S.houseId, list_id: list.id, text, qty, note: '',
    done: false, done_at: null, done_by: null, added_by: S.name, photo_path: null,
    position: -Date.now(), created_at: now(),
  };
  mutate('items', 'insert', row);
  if (file) attachPhoto(row.id, file);
}

function toggleItem(id) {
  const i = itemById(id);
  if (!i) return;
  const done = !i.done;
  mutate('items', 'update', { id, done, done_at: done ? now() : null, done_by: done ? S.name : null });
  if (navigator.vibrate) navigator.vibrate(12);
}

function deleteItem(id) {
  const i = itemById(id);
  if (!i) return;
  const copy = { ...i };
  mutate('items', 'delete', { id });
  closeSheet();
  let undone = false;
  toast(`"${copy.text}" eliminado`, 'Deshacer', () => {
    undone = true;
    mutate('items', 'insert', copy);
  });
  if (copy.photo_path) setTimeout(() => { if (!undone) removePhoto(copy.photo_path); }, 6500);
}

function clearDone() {
  const list = currentList();
  const done = S.items.filter((i) => i.list_id === list?.id && i.done);
  if (!done.length) return;
  const word = list.kind === 'compra' ? 'comprados' : 'hechas';
  if (!confirm(`¿Borrar los ${done.length} ${word}?`)) return;
  done.forEach((i) => {
    if (i.photo_path) removePhoto(i.photo_path);
    mutate('items', 'delete', { id: i.id });
  });
}

// ---------- fotos ----------
async function compress(file, max = 1280, quality = 0.8) {
  let src;
  try {
    src = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    src = await new Promise((res, rej) => {
      const img = new Image();
      img.onload = () => res(img);
      img.onerror = rej;
      img.src = URL.createObjectURL(file);
    });
  }
  const w = src.width, h = src.height;
  const k = Math.min(1, max / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.round(w * k);
  c.height = Math.round(h * k);
  c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
  return new Promise((res) => c.toBlob(res, 'image/jpeg', quality));
}

async function attachPhoto(itemId, file) {
  if (!navigator.onLine) return toast('Necesitas conexión para subir fotos');
  S.uploading.add(itemId);
  renderMain();
  try {
    const blob = await compress(file);
    const path = `${S.houseId}/${uuid()}.jpg`;
    const { error } = await S.sb.storage.from(BUCKET).upload(path, blob, { contentType: 'image/jpeg' });
    if (error) throw error;
    S.localPhotos[path] = URL.createObjectURL(blob);
    const old = itemById(itemId)?.photo_path;
    mutate('items', 'update', { id: itemId, photo_path: path });
    if (old) removePhoto(old);
    if (S.openItemId === itemId) reopenItemKeepingDraft(itemId);
  } catch (e) {
    toast('No se pudo subir la foto: ' + (e.message || e));
  } finally {
    S.uploading.delete(itemId);
    renderMain();
  }
}

function removePhoto(path) {
  if (!path || !S.sb) return;
  S.sb.storage.from(BUCKET).remove([path]).catch(() => {});
}

function photoSrc(path) {
  if (!path) return '';
  if (S.localPhotos[path]) return S.localPhotos[path];
  const c = S.urlCache[path];
  return c && c.exp > Date.now() + 60000 ? c.url : '';
}

async function resolvePhotos() {
  if (!S.sb) return;
  const imgs = [...document.querySelectorAll('img[data-path]')];
  const need = [...new Set(imgs.map((i) => i.dataset.path))].filter((p) => !photoSrc(p));
  if (need.length && navigator.onLine) {
    const { data } = await S.sb.storage.from(BUCKET).createSignedUrls(need, 3600);
    (data || []).forEach((d) => { if (d.signedUrl) S.urlCache[d.path] = { url: d.signedUrl, exp: Date.now() + 3600e3 }; });
  }
  document.querySelectorAll('img[data-path]').forEach((img) => {
    const u = photoSrc(img.dataset.path);
    if (u && img.getAttribute('src') !== u) img.src = u;
  });
}

let pickCb = null;
function pickPhoto(cb) {
  pickCb = cb;
  const inp = $('#filePick');
  inp.value = '';
  inp.click();
}

function showPhoto(path) {
  const v = $('#viewer');
  v.querySelector('img').src = photoSrc(path);
  v.hidden = false;
}

// ---------- pintado ----------
function renderAll() {
  renderHeader();
  renderTabs();
  renderMain();
  renderSync();
}

function renderHeader() {
  $('#houseName').textContent = house()?.name || 'ListaCasa';
}

function renderSync() {
  const d = $('#syncDot');
  d.className = 'sync ' + (S.offline ? 'off' : S.outbox.length ? 'pending' : S.rtOk ? 'ok' : '');
  d.title = S.offline ? 'Sin conexión' : S.outbox.length ? 'Enviando cambios…' : S.rtOk ? 'En vivo' : 'Conectando…';
}

function renderTabs() {
  const t = $('#tabs');
  t.innerHTML = sortedLists().map((l) => {
    const n = S.items.filter((i) => i.list_id === l.id && !i.done).length;
    return `<button class="tab ${l.id === S.listId ? 'on' : ''}" data-list="${l.id}"><span>${esc(l.icon || '🛒')}</span><span class="tname">${esc(l.name)}</span>${n ? ` <b>${n}</b>` : ''}</button>`;
  }).join('') + '<button class="tab add" data-act="newList">＋ Lista</button>';
  t.querySelector('.tab.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

const CHECK_SVG = '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';

function itemRow(i) {
  const meta = [];
  if (i.note) meta.push(esc(i.note));
  if (i.done && i.done_by) meta.push('✓ ' + esc(i.done_by));
  else if (!i.done && i.added_by && i.added_by !== S.name) meta.push('por ' + esc(i.added_by));
  const src = photoSrc(i.photo_path);
  return `<li class="item ${i.done ? 'is-done' : ''}" data-id="${i.id}">
    <button class="check" data-act="toggle" aria-label="${i.done ? 'Desmarcar' : 'Marcar'}">${CHECK_SVG}</button>
    <div class="body" data-act="open">
      <div class="txt">${i.qty ? `<span class="qty">${esc(i.qty)}</span>` : ''}${esc(i.text)}</div>
      ${meta.length ? `<div class="meta">${meta.join(' · ')}</div>` : ''}
    </div>
    ${S.uploading.has(i.id) ? '<span class="spin"></span>' : ''}
    ${i.photo_path ? `<img class="thumb" data-act="photo" data-path="${esc(i.photo_path)}" ${src ? `src="${src}"` : ''} alt="Foto">` : ''}
  </li>`;
}

function renderMain() {
  const area = $('#listArea');
  const list = currentList();
  saveCache();
  if (!list) {
    area.innerHTML = S.houseId ? '<div class="empty"><span class="big">📋</span>Crea una lista con <b>＋ Lista</b></div>' : '';
    return;
  }
  const compra = list.kind === 'compra';
  $('#addInput').placeholder = compra ? 'Añadir (ej: 2 leche)' : 'Nueva tarea…';
  const its = S.items.filter((i) => i.list_id === list.id);
  const pend = its.filter((i) => !i.done).sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  const done = its.filter((i) => i.done).sort((a, b) => (b.done_at || '').localeCompare(a.done_at || ''));
  let h = '';
  if (!its.length) {
    h = `<div class="empty"><span class="big">${esc(list.icon || '🛒')}</span>${compra ? 'La lista está vacía.<br>Apunta lo que haga falta comprar.' : 'No hay tareas pendientes.'}</div>`;
  } else if (!pend.length) {
    h = `<p class="allgood">${compra ? '¡Todo comprado! 🎉' : '¡Todo hecho! 🎉'}</p>`;
  }
  h += `<ul class="items">${pend.map(itemRow).join('')}</ul>`;
  if (done.length) {
    h += `<div class="donehead">
      <button class="link" data-act="toggleDone">${S.showDone ? '▾' : '▸'} ${compra ? 'Comprado' : 'Hecho'} (${done.length})</button>
      <button class="btn-ghost danger" data-act="clearDone">Borrar ${compra ? 'comprados' : 'hechas'}</button>
    </div>`;
    if (S.showDone) h += `<ul class="items done">${done.map(itemRow).join('')}</ul>`;
  }
  area.innerHTML = h;
  resolvePhotos();
}

// ---------- hojas (paneles inferiores) ----------
function openSheet(html, handler) {
  $('#sheetPanel').innerHTML = html;
  S.sheetHandler = handler;
  $('#sheet').hidden = false;
  resolvePhotos();
}

function closeSheet() {
  $('#sheet').hidden = true;
  S.sheetHandler = null;
  S.openItemId = null;
}

function openItem(id) {
  const i = itemById(id);
  if (!i) return;
  S.openItemId = id;
  const compra = S.lists.find((l) => l.id === i.list_id)?.kind === 'compra';
  const others = sortedLists();
  openSheet(`
    <h3>${compra ? 'Producto' : 'Tarea'}</h3>
    <label class="f">Nombre<input id="fText" value="${esc(i.text)}"></label>
    ${compra ? `<label class="f">Cantidad<input id="fQty" value="${esc(i.qty || '')}" placeholder="2, 1 kg, un paquete…"></label>` : ''}
    <label class="f">Nota<textarea id="fNote" rows="2" placeholder="${compra ? 'Marca, tamaño, dónde comprarlo…' : 'Detalles…'}">${esc(i.note || '')}</textarea></label>
    ${others.length > 1 ? `<label class="f">Lista<select id="fList">${others.map((l) => `<option value="${l.id}" ${l.id === i.list_id ? 'selected' : ''}>${esc(l.icon)} ${esc(l.name)}</option>`).join('')}</select></label>` : ''}
    ${i.photo_path ? `<img class="photo-big" data-act="photo" data-path="${esc(i.photo_path)}" ${photoSrc(i.photo_path) ? `src="${photoSrc(i.photo_path)}"` : ''} alt="Foto">` : ''}
    <div class="row" style="margin-top:12px">
      <button class="btn" data-act="pickPhoto">📷 ${i.photo_path ? 'Cambiar foto' : 'Añadir foto'}</button>
      ${i.photo_path ? '<button class="btn-ghost danger" data-act="rmPhoto">Quitar foto</button>' : ''}
      ${S.uploading.has(id) ? '<span class="spin"></span>' : ''}
    </div>
    <p class="small" style="margin-top:14px">Añadido por ${esc(i.added_by || '?')} · ${fmtDate(i.created_at)}${i.done ? `<br>${compra ? 'Comprado' : 'Hecho'} por ${esc(i.done_by || '?')} · ${fmtDate(i.done_at)}` : ''}</p>
    <div class="row end">
      <button class="btn-ghost danger" data-act="delItem">Eliminar</button>
      <button class="btn primary" data-act="saveItem">Guardar</button>
    </div>`, (act, el) => {
    if (act === 'saveItem') {
      const patch = { id, text: $('#fText').value.trim() || i.text, note: $('#fNote').value.trim() };
      if ($('#fQty')) patch.qty = $('#fQty').value.trim();
      if ($('#fList') && $('#fList').value !== i.list_id) patch.list_id = $('#fList').value;
      mutate('items', 'update', patch);
      closeSheet();
    } else if (act === 'delItem') deleteItem(id);
    else if (act === 'pickPhoto') pickPhoto((f) => attachPhoto(id, f));
    else if (act === 'rmPhoto') {
      const p = i.photo_path;
      mutate('items', 'update', { id, photo_path: null });
      removePhoto(p);
      reopenItemKeepingDraft(id);
    } else if (act === 'photo') showPhoto(el.dataset.path);
  });
}

// vuelve a pintar la ficha sin perder lo que se estaba escribiendo
function reopenItemKeepingDraft(id) {
  const draft = {};
  ['fText', 'fQty', 'fNote', 'fList'].forEach((k) => { const el = document.getElementById(k); if (el) draft[k] = el.value; });
  openItem(id);
  Object.entries(draft).forEach(([k, v]) => { const el = document.getElementById(k); if (el) el.value = v; });
}

function openListSheet(id) {
  const l = id ? S.lists.find((x) => x.id === id) : null;
  let kind = l?.kind || 'compra';
  let icon = l?.icon || '🛒';
  openSheet(`
    <h3>${l ? 'Editar lista' : 'Nueva lista'}</h3>
    <label class="f">Nombre<input id="lName" value="${esc(l?.name || '')}" placeholder="Mercadona, Farmacia, Limpieza…"></label>
    <label class="f">Tipo</label>
    <div class="seg" id="lKind">
      <button data-act="kind" data-v="compra" class="${kind === 'compra' ? 'on' : ''}">🛒 Compra</button>
      <button data-act="kind" data-v="tareas" class="${kind === 'tareas' ? 'on' : ''}">✅ Tareas</button>
    </div>
    <label class="f">Icono</label>
    <div class="icons">${ICONS.map((e) => `<button data-act="icon" data-v="${e}" class="${e === icon ? 'on' : ''}">${e}</button>`).join('')}</div>
    <div class="row end">
      ${l ? '<button class="btn-ghost danger" data-act="delList">Borrar lista</button>' : '<span></span>'}
      <button class="btn primary" data-act="saveList">${l ? 'Guardar' : 'Crear'}</button>
    </div>`, (act, el) => {
    if (act === 'kind') {
      kind = el.dataset.v;
      el.parentElement.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === el));
      if (!l && icon === '🛒' && kind === 'tareas') { icon = '🧹'; markIcon(); }
      if (!l && icon === '🧹' && kind === 'compra') { icon = '🛒'; markIcon(); }
    } else if (act === 'icon') { icon = el.dataset.v; markIcon(); }
    else if (act === 'saveList') { saveList({ id: l?.id, name: $('#lName').value, kind, icon }); closeSheet(); }
    else if (act === 'delList') deleteList(l.id);
  });
  function markIcon() {
    document.querySelectorAll('.icons button').forEach((b) => b.classList.toggle('on', b.dataset.v === icon));
  }
  if (!l) setTimeout(() => $('#lName')?.focus(), 250);
}

function openHouseSheet() {
  const h = house();
  if (!h) return;
  const others = S.houses.filter((x) => x.id !== h.id);
  openSheet(`
    <h3>🏠 ${esc(h.name)}</h3>
    <div class="codebox">
      <p>Código para que otra persona se una a esta casa</p>
      <div class="code">${esc(fmtCode(h.code))}</div>
      <button class="btn primary" data-act="share" style="margin-top:10px">Compartir invitación</button>
    </div>
    <h4>Casa</h4>
    <div class="row"><input class="inp" id="hName" value="${esc(h.name)}" style="flex:1;margin:0"><button class="btn" data-act="renameHouse">Cambiar</button></div>
    <h4>Tu nombre</h4>
    <div class="row"><input class="inp" id="myName" value="${esc(S.name)}" style="flex:1;margin:0"><button class="btn" data-act="saveName">Guardar</button></div>
    ${others.length ? `<h4>Otras casas</h4><div class="houselist">${others.map((o) => `<button data-act="switch" data-id="${o.id}">🏠 ${esc(o.name)}</button>`).join('')}</div>` : ''}
    <h4>Más</h4>
    <div class="row">
      <button class="btn" data-act="newHouse">＋ Crear otra casa</button>
      <button class="btn" data-act="joinOther">Unirme con código</button>
    </div>
    <div class="row end">
      <button class="btn-ghost danger" data-act="leave">Salir de esta casa</button>
      <span class="small">ListaCasa v${APP_VERSION}</span>
    </div>`, async (act, el) => {
    if (act === 'share') shareInvite();
    else if (act === 'renameHouse') {
      const name = $('#hName').value.trim();
      if (!name) return;
      const { error } = await S.sb.from('houses').update({ name }).eq('id', h.id);
      if (error) return toast(isNetErr(error) ? 'Sin conexión' : error.message);
      h.name = name; LS.set('lc_houses', S.houses); renderHeader(); toast('Nombre cambiado');
    } else if (act === 'saveName') {
      await setMyName($('#myName').value); toast('Guardado');
    } else if (act === 'switch') openHouse(el.dataset.id);
    else if (act === 'newHouse') {
      const n = prompt('Nombre de la nueva casa', 'Casa');
      if (n != null) createHouse(n).catch((e) => toast(e.message));
    } else if (act === 'joinOther') {
      const c = prompt('Código de la casa (ej: ABC-123)');
      if (c) joinHouse(c).catch((e) => toast(e.message));
    } else if (act === 'leave') leaveHouse();
  });
}

// ---------- pantallas completas ----------
function showScreen(html, handler) {
  const s = $('#screen');
  s.innerHTML = `<div class="wrap">${html}</div>`;
  s.hidden = false;
  s.onclick = (e) => { const el = e.target.closest('[data-act]'); if (el) handler(el.dataset.act, el); };
}
function hideScreen() { $('#screen').hidden = true; }

function showOnboarding(code = '') {
  showScreen(`
    <div class="hero"><img src="icons/icon.svg" alt=""><h1>ListaCasa</h1><p>La compra y las tareas de casa, compartidas y en vivo.</p></div>
    <div class="card">
      <h2>¿Cómo te llamas?</h2>
      <p class="small">Así se verá quién apunta o compra cada cosa.</p>
      <input class="inp" id="obName" value="${esc(S.name)}" placeholder="Tu nombre" autocomplete="given-name">
    </div>
    <div class="card ${code ? 'hl' : ''}">
      <h2>Unirme a una casa</h2>
      <p class="small">Pon el código que te han pasado.</p>
      <input class="inp" id="obCode" value="${esc(fmtCode((code || '').toUpperCase()))}" placeholder="ABC-123" autocapitalize="characters" style="text-transform:uppercase;letter-spacing:.1em">
      <button class="btn dark block" data-act="join" style="margin-top:10px">Unirme</button>
    </div>
    <div class="card ${code ? '' : 'hl'}">
      <h2>Crear una casa nueva</h2>
      <p class="small">Luego compartes el código con quien quieras.</p>
      <input class="inp" id="obHouse" placeholder="Nombre (ej: Casa)" value="Casa">
      <button class="btn primary block" data-act="create" style="margin-top:10px">Crear casa</button>
    </div>`, async (act, el) => {
    const name = $('#obName').value.trim();
    if (!name) { $('#obName').focus(); return toast('Escribe tu nombre'); }
    S.name = name;
    LS.set('lc_name', name);
    el.disabled = true;
    try {
      if (act === 'join') {
        const c = $('#obCode').value.trim();
        if (!c) { el.disabled = false; return toast('Escribe el código'); }
        await joinHouse(c);
      } else if (act === 'create') {
        await createHouse($('#obHouse').value);
      }
    } catch (e) {
      toast(isNetErr(e) ? 'Sin conexión' : (e.message || 'Error'));
    } finally { el.disabled = false; }
  });
}

function showSetup() {
  showScreen(`
    <div class="hero"><img src="icons/icon.svg" alt=""><h1>ListaCasa</h1><p>Falta conectar la base de datos</p></div>
    <div class="card">
      <h2>Configuración (una sola vez)</h2>
      <ol>
        <li>Crea un proyecto gratis en <b>supabase.com</b>.</li>
        <li>En <b>SQL Editor</b>, pega y ejecuta <code>supabase/schema.sql</code>.</li>
        <li>En <b>Authentication → Sign In / Providers</b>, activa <b>Allow anonymous sign-ins</b>.</li>
        <li>Copia la <b>Project URL</b> y la clave <b>anon / publishable</b> en <code>config.js</code> y sube el cambio.</li>
      </ol>
    </div>`, () => {});
}

function showFatal(msg, e) {
  console.error(e);
  const hint = /anonymous/i.test(e?.message || '') ? '<p class="small">Activa <b>Allow anonymous sign-ins</b> en Supabase → Authentication.</p>' : '';
  showScreen(`<div class="hero"><img src="icons/icon.svg" alt=""><h1>ListaCasa</h1></div>
    <div class="card"><h2>${esc(msg)}</h2><p class="small">${esc(e?.message || e || '')}</p>${hint}
    <button class="btn primary block" data-act="retry">Reintentar</button></div>`, () => location.reload());
}

// ---------- avisos ----------
let toastT;
function toast(msg, actionLabel, action) {
  const t = $('#toast');
  t.innerHTML = esc(msg) + (actionLabel ? ` <button>${esc(actionLabel)}</button>` : '');
  t.hidden = false;
  if (actionLabel) t.querySelector('button').onclick = () => { t.hidden = true; action(); };
  clearTimeout(toastT);
  toastT = setTimeout(() => { t.hidden = true; }, actionLabel ? 6000 : 2800);
}

// ---------- eventos ----------
function bindStatic() {
  $('#addForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const v = $('#addInput').value;
    if (!v.trim()) return;
    addItem(v);
    $('#addInput').value = '';
    $('#addInput').focus();
  });
  $('#addPhotoBtn').onclick = () => pickPhoto((f) => {
    addItem($('#addInput').value, f);
    $('#addInput').value = '';
  });
  $('#filePick').addEventListener('change', (e) => {
    const f = e.target.files?.[0];
    if (f && pickCb) pickCb(f);
    pickCb = null;
  });

  $('#tabs').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.act === 'newList') return openListSheet();
    if (b.dataset.list === S.listId) return openListSheet(S.listId);
    selectList(b.dataset.list);
  });

  $('#listArea').addEventListener('click', (e) => {
    const el = e.target.closest('[data-act]');
    if (!el) return;
    const id = el.closest('.item')?.dataset.id;
    const act = el.dataset.act;
    if (act === 'toggle') toggleItem(id);
    else if (act === 'open') openItem(id);
    else if (act === 'photo') showPhoto(el.dataset.path);
    else if (act === 'toggleDone') { S.showDone = !S.showDone; LS.set('lc_showdone', S.showDone); renderMain(); }
    else if (act === 'clearDone') clearDone();
  });

  $('#houseBtn').onclick = () => { if (house()) openHouseSheet(); };

  $('#sheet').addEventListener('click', (e) => {
    if (e.target.matches('[data-close]')) return closeSheet();
    const el = e.target.closest('[data-act]');
    if (el && S.sheetHandler) S.sheetHandler(el.dataset.act, el);
  });
  $('#sheetPanel').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.tagName === 'INPUT') {
      const primary = $('#sheetPanel .btn.primary[data-act^="save"]');
      if (primary) { e.preventDefault(); primary.click(); }
    }
  });
  $('#viewer').onclick = () => { $('#viewer').hidden = true; };
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { $('#viewer').hidden = true; closeSheet(); }
  });

  window.addEventListener('online', () => { setOffline(false); flush(); fetchHouse(); });
  window.addEventListener('offline', () => setOffline(true));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') { flush(); fetchHouse(); checkVersion(); }
  });
  setOffline(!navigator.onLine);
}

// ---------- instalación y actualizaciones ----------
let swReg = null;
function registerSW() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('sw.js').then((r) => {
    swReg = r;
    if (r.waiting && navigator.serviceWorker.controller) showUpdate();
    r.addEventListener('updatefound', () => {
      const w = r.installing;
      w?.addEventListener('statechange', () => {
        if (w.state === 'installed' && navigator.serviceWorker.controller) showUpdate();
      });
    });
  }).catch(() => {});
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloading) return;
    reloading = true;
    location.reload();
  });
  checkVersion();
  setInterval(checkVersion, 30 * 60 * 1000);
  $('#updateBtn').onclick = applyUpdate;
}

async function checkVersion() {
  try {
    const r = await fetch('version.json?t=' + Date.now(), { cache: 'no-store' });
    const v = (await r.json()).version;
    if (v && v !== APP_VERSION) { swReg?.update().catch(() => {}); showUpdate(); }
  } catch { /* sin conexión */ }
}

function showUpdate() { $('#updateBanner').hidden = false; }

async function applyUpdate() {
  $('#updateBtn').disabled = true;
  const r = swReg || await navigator.serviceWorker?.getRegistration();
  if (r) {
    await r.update().catch(() => {});
    const w = r.waiting || await new Promise((res) => {
      const inst = r.installing;
      if (!inst) return res(null);
      inst.addEventListener('statechange', () => { if (inst.state === 'installed') res(r.waiting); });
      setTimeout(() => res(r.waiting), 8000);
    });
    if (w) { w.postMessage('SKIP_WAITING'); return; }
  }
  const keys = await caches.keys();
  await Promise.all(keys.map((k) => caches.delete(k)));
  location.reload();
}

init();
