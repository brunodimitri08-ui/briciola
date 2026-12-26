{
const C = Core, $ = (id) => document.getElementById(id);
const view = $('view'), sheet = $('sheet'), body = $('sheet-body');

/** Crea un elemento. I testi passano sempre da textContent, mai come HTML. */
function h(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'style') e.style.cssText = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  e.append(...kids.flat().filter((x) => x != null && x !== false));
  return e;
}
const btn = (text, cls, onclick, more) => h('button', { type: 'button', class: cls, onclick, ...more }, text);
function toast(text) {
  $('toast').textContent = text; $('toast').classList.add('on');
  clearTimeout(toast.t); toast.t = setTimeout(() => $('toast').classList.remove('on'), 3200);
}

/* ================= stato e salvataggio ================= */
const S = { tab: 'diario', day: C.dayKey(), range: 7, days: {}, foods: {}, profile: null, ready: false, cloud: null, unsubs: [], owner: false, note: '', info: '' };
let lastToday = S.day;
let sample = null, limits = null;
let queue = Promise.resolve();
const LS = 'briciola:';
const local = {
  get(k) { try { return JSON.parse(localStorage.getItem(LS + k)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(LS + k, JSON.stringify(v)); return true; } catch { return false; } },
};

const LOCAL_NOTE = 'Il diario resta in questo browser: se ne cancelli i dati si perde, e non passa ad altri dispositivi.';
let waiting4 = null; // modifiche fatte prima di sapere dove salvare: vanno ripetute se arriva l'account
function save(work, localKey, localValue) {
  if (!S.cloud) {
    waiting4?.push(work);
    if (!local.set(localKey, localValue)) toast('Questo browser non permette di salvare: chiudendo la pagina il diario si perde.');
    return;
  }
  queue = queue.then(work).catch((e) => {
    // Chi apre il link da esterno può leggere ma non scrivere: il diario resta nel suo browser.
    if (e?.code === 'invalid_argument' && !S.owner) return goLocal(true);
    toast(e?.code === 'quota_exceeded' ? 'Lo spazio del diario è pieno.' : 'Non salvato: controlla la connessione e riprova.');
  });
}
function goLocal(keep) {
  S.unsubs.splice(0).forEach((stop) => stop());
  S.cloud = null; S.ready = true; S.note = ''; S.info = LOCAL_NOTE;
  const days = local.get('days') ?? {};
  if (keep) {
    local.set('here', true); // alla prossima apertura riparto da qui
    for (const [d, e] of Object.entries(S.days)) days[d] = { ...days[d], ...e };
    local.set('days', days); local.set('foods', { ...local.get('foods'), ...S.foods }); if (S.profile) local.set('profile', S.profile);
  }
  S.days = days; S.foods = local.get('foods') ?? {}; S.profile = local.get('profile');
  render();
}
/** Aggiorna una voce del giorno (null = rimossa) senza toccare le altre. */
function putEntries(day, patch) {
  S.days[day] = { ...S.days[day], ...patch };
  const copy = structuredClone(patch);
  save(async () => {
    const ref = S.cloud.days.doc(day);
    if ((await ref.get()).exists) await ref.update({ e: copy }); else await ref.set({ day, e: copy });
  }, 'days', S.days);
  render();
}
function remember(food) {
  const key = food.code || food.own;
  if (!key) return;
  S.foods[key] = food;
  save(() => S.cloud.foods.doc(key).set(structuredClone(food)), 'foods', S.foods);
}
function forget(key) {
  delete S.foods[key];
  save(() => S.cloud.foods.doc(key).delete(), 'foods', S.foods);
}
/** I prodotti aggiunti a mano, dal più recente. Quelli senza codice a barre hanno un nome interno in `own`. */
const mine = () => Object.values(S.foods).filter((f) => f.source === 'manual').sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
function saveProfile(p) {
  S.profile = p;
  save(() => S.cloud.profile.set(p), 'profile', p);
}
const entriesOf = (day) => Object.entries(S.days[day] ?? {}).filter(([, v]) => v).map(([id, v]) => ({ id, ...v }));

async function connect() {
  const use = (n) => (window.claude?.use ? window.claude.use(n).catch(() => null) : Promise.resolve(null));
  use('sample').then(async (s) => { sample = s; limits = s ? await s.limits().catch(() => null) : null; render(); });
  // Senza account la risposta può tardare molto: dopo 6 secondi parto dal browser.
  const before = Object.fromEntries(['days', 'foods', 'profile'].map((k) => [k, local.get(k)]));
  const early = setTimeout(() => { waiting4 = []; goLocal(); }, 6000);
  const [db, user] = await Promise.all([use('db'), use('user')]);
  const id = db && user ? await user.id().catch(() => null) : null;
  const canWrite = id ? await Promise.resolve(user.can?.('data.write')).catch(() => null) : false;
  clearTimeout(early);
  const replay = waiting4 ?? []; waiting4 = null;
  if (!id || canWrite === false || (canWrite !== true && local.get('here'))) { if (!S.ready) goLocal(); return; }
  if (replay.length) for (const k in before) local.set(k, before[k]);
  S.info = ''; S.owner = canWrite === true;
  const root = 'data/users/' + id;
  S.cloud = { days: db.collection(root + '/lists/days'), foods: db.collection(root + '/lists/foods'), profile: db.doc(root + '/profile') };
  for (const work of replay) save(work);
  const slow = setTimeout(() => { S.note = 'Non riesco ancora a raggiungere il diario salvato.'; render(); }, 10000);
  const fail = () => { clearTimeout(slow); S.note = 'Il diario salvato non è raggiungibile. Chiudi e riapri Briciola.'; render(); };
  S.unsubs.push(S.cloud.days.orderBy('day', 'desc').limit(400).onSnapshot((snap) => {
    S.days = Object.fromEntries(snap.docs.map((d) => [d.id, d.data().e ?? {}]));
    if (!snap.metadata.fromCache) { S.ready = true; S.note = ''; clearTimeout(slow); } else if (!snap.empty) S.ready = true;
    render();
  }, fail));
  S.unsubs.push(S.cloud.foods.onSnapshot((snap) => { S.foods = Object.fromEntries(snap.docs.map((d) => [d.id, d.data()])); }, () => {}));
  S.unsubs.push(S.cloud.profile.onSnapshot((snap) => { if (snap.exists) S.profile = snap.data(); render(); }, () => {}));
}

/* ================= schermate ================= */
function render() {
  // Passata la mezzanotte "Oggi" diventa il nuovo giorno.
  const today = C.dayKey();
  if (today !== lastToday) { if (S.day === lastToday) S.day = today; lastToday = today; }
  for (const b of $('tabs').children) b.toggleAttribute('aria-current', b.dataset.tab === S.tab);
  // Non ridisegno il profilo mentre la persona ci scrive.
  if (S.tab === 'profilo' && view.dataset.tab === 'profilo' && view.contains(document.activeElement)) return;
  view.dataset.tab = S.tab;
  if (!S.ready) return view.replaceChildren(h('p', { class: 'muted' }, S.note || 'Apro il diario…'));
  view.replaceChildren(...({ diario, andamento, profilo }[S.tab]()).filter(Boolean));
}

const WIDTHS = [3, 1, 2, 1, 1, 3, 2, 1, 2, 3, 1, 1, 2, 1, 3, 1, 2, 2, 1, 3, 1, 1, 2, 3, 1, 2, 1, 1, 3, 2, 1, 2, 1, 3, 1, 1, 2, 1, 3, 2, 1, 1, 2, 3, 1, 2];
function dayBars(byMeal, goal) {
  const total = WIDTHS.reduce((a, b) => a + b), stops = []; let acc = 0;
  for (const [m] of C.MEALS) { acc += byMeal[m]; stops.push([m, acc / Math.max(goal, 1)]); }
  let x = 0;
  return h('div', { class: 'bars', role: 'img', 'aria-label': `${Math.round(acc)} calorie su ${goal}` }, WIDTHS.map((w) => {
    const at = (x + w / 2) / total; x += w;
    const hit = stops.find(([, s]) => at < s);
    return h('i', { style: `flex:${w};${hit ? `background:var(--${hit[0]})` : ''}` });
  }));
}

function diario() {
  const list = entriesOf(S.day), t = C.targets(S.profile), tot = C.sum(list), eaten = Math.round(tot.kcal ?? 0), left = t.kcal - eaten;
  const byMeal = Object.fromEntries(C.MEALS.map(([m]) => [m, C.sum(list.filter((e) => e.meal === m)).kcal ?? 0]));
  const macro = (name, key, color) => h('div', {}, h('small', {}, name), h('b', {}, C.fmt(tot[key] ?? 0, 0)), h('small', { style: 'display:inline' }, ` / ${t[key]} g`),
    h('div', { class: 'track' }, h('i', { style: `width:${Math.min(100, ((tot[key] ?? 0) / t[key]) * 100)}%;background:var(--${color})` })));
  return [
    h('div', { class: 'row day' }, btn('‹', '', () => { S.day = C.shift(S.day, -1); render(); }, { 'aria-label': 'Giorno precedente' }), h('h2', {}, C.dayLabel(S.day)),
      btn('›', '', () => { S.day = C.shift(S.day, 1); render(); }, { 'aria-label': 'Giorno successivo', disabled: S.day >= C.dayKey() })),
    S.note && h('p', { class: 'note' }, S.note),
    h('div', { class: 'big' }, Math.abs(left)), h('div', { class: 'muted' }, left >= 0 ? 'calorie ancora disponibili' : 'calorie oltre l’obiettivo'),
    dayBars(byMeal, t.kcal),
    h('div', { class: 'row apart' }, h('span', {}, `${eaten} mangiate`), h('span', { class: 'muted' }, `Obiettivo ${t.kcal}`)),
    h('div', { class: 'macros' }, macro('Proteine', 'protein', 'pranzo'), macro('Carboidrati', 'carbs', 'colazione'), macro('Grassi', 'fat', 'grassi')),
    h('div', { class: 'shoot' }, btn('Scansiona', 'go', openPhoto), btn('Storico', '', openHistory), btn('Cerca', '', () => openSearch())),
    !C.validProfile(S.profile) && h('p', { class: 'muted' }, '2000 calorie è un valore generico. ', btn('Calcola il mio obiettivo', 'ghost', () => go('profilo'))),
    !list.length && h('p', { class: 'muted' }, sample ? 'Nessun alimento per questo giorno. Fotografa un codice a barre, un’etichetta o il piatto.' : 'Nessun alimento per questo giorno. Scansiona un codice a barre oppure cerca per nome.'),
    ...C.MEALS.map(([m, label]) => {
      const items = list.filter((e) => e.meal === m).sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
      return items.length > 0 && h('section', { class: 'meal', style: `--c:var(--${m})` }, h('header', {}, h('h3', {}, label), h('b', {}, `${Math.round(byMeal[m])} kcal`)),
        items.map((e) => foodRow(e, C.scale(e.per100, e.amount).kcal, `${e.brand ? e.brand + ', ' : ''}${C.fmt(e.amount)} ${e.unit}`, () => openFood(e, { entry: e }))));
    }),
    S.info && h('p', { style: 'margin-top:28px' }, h('small', {}, S.info)),
  ];
}
const foodRow = (f, kcal, sub, onclick) => h('button', { type: 'button', class: 'item', onclick }, h('span', {}, f.name, h('small', {}, sub)), h('b', {}, kcal == null ? 'n.d.' : `${Math.round(kcal)} kcal`));

function andamento() {
  const keys = Array.from({ length: S.range }, (_, i) => C.shift(C.dayKey(), i - S.range + 1)), goal = C.targets(S.profile);
  const sums = keys.map((k) => (entriesOf(k).length ? C.sum(entriesOf(k)) : null)), used = sums.filter(Boolean);
  const top = Math.max(goal.kcal * 1.15, ...used.map((s) => s.kcal ?? 0)), avg = (k) => used.reduce((a, s) => a + (s[k] ?? 0), 0) / used.length;
  const head = [h('h1', {}, 'Andamento'), chips([[7, '7 giorni'], [30, '30 giorni']], S.range, (v) => { S.range = v; render(); })];
  if (!used.length) return [...head, h('p', { class: 'muted' }, 'Qui vedrai le tue giornate appena segni il primo alimento.')];
  return [...head,
    h('div', { class: 'big' }, Math.round(avg('kcal'))), h('p', { class: 'muted' }, `calorie al giorno in media, su ${used.length} ${used.length === 1 ? 'giorno segnato' : 'giorni segnati'}`),
    h('div', { class: 'chart' }, h('u', { style: `bottom:${(goal.kcal / top) * 100}%` }), keys.map((k, i) => {
      const v = sums[i]?.kcal ?? 0;
      return h('button', { type: 'button', 'aria-label': `${C.dayLabel(k)}: ${sums[i] ? Math.round(v) + ' calorie' : 'niente segnato'}`, onclick: () => { S.day = k; go('diario'); } },
        h('i', { class: !sums[i] ? 'none' : v > goal.kcal ? 'over' : '', style: `height:${(v / top) * 100}%` }),
        (S.range === 7 || i % 5 === 4) && h('span', {}, S.range === 7 ? C.dayDate(k).toLocaleDateString('it-IT', { weekday: 'short' }) : String(C.dayDate(k).getDate())));
    })),
    h('p', { class: 'muted' }, `La linea è il tuo obiettivo di ${goal.kcal} kcal. Tocca un giorno per aprirlo.`),
    h('table', { class: 'facts' }, h('tbody', {}, [['Proteine', 'protein'], ['Carboidrati', 'carbs'], ['Grassi', 'fat']].map(([n, k]) => h('tr', {}, h('td', {}, n), h('td', {}, `${C.fmt(avg(k), 0)} g su ${goal[k]} g`))))),
  ];
}

function chips(options, value, onpick) {
  const box = h('div', { class: options === C.MEALS ? 'chips meals' : 'chips' }, options.map(([v, label]) => btn(label, '', () => {
    for (const b of box.children) b.setAttribute('aria-pressed', String(b === btns.get(v)));
    onpick(v);
  }, { 'aria-pressed': String(v === value) })));
  const btns = new Map(options.map(([v], i) => [v, box.children[i]]));
  return box;
}
const field = (id, label, value, more) => h('label', { for: id }, label, h('input', { id, value: value ?? '', autocomplete: 'off', ...more }));
const numField = (id, label, value) => field(id, label, value == null ? '' : C.fmt(value, 2), { inputmode: 'decimal' });

function profilo() {
  const p = { sex: 'donna', activity: 'leggera', goal: 'mantenere', ...S.profile };
  const out = h('p', { role: 'status' }), show = () => { const t = C.targets(p); out.textContent = C.validProfile(p) ? `${t.kcal} kcal al giorno: ${t.protein} g proteine, ${t.carbs} g carboidrati, ${t.fat} g grassi` : 'Inserisci età, peso e altezza.'; };
  const inputs = h('div', { class: 'grid three' }, numField('p-age', 'Età', p.age), numField('p-weight', 'Peso, kg', p.weight), numField('p-height', 'Altezza, cm', p.height));
  const read = () => { p.age = C.parseNum($('p-age').value); p.weight = C.parseNum($('p-weight').value); p.height = C.parseNum($('p-height').value); show(); };
  inputs.addEventListener('input', read); show();
  let sure = false;
  const wipe = btn('Cancella tutti i miei dati', 'bad', () => {
    if (!sure) { sure = true; wipe.textContent = 'Tocca di nuovo: cancello diario, prodotti e profilo per sempre'; return; }
    const days = Object.keys(S.days), foods = Object.keys(S.foods);
    if (S.cloud) queue = queue.then(async () => {
      for (const d of days) await S.cloud.days.doc(d).delete();
      for (const f of foods) await S.cloud.foods.doc(f).delete();
      await S.cloud.profile.delete();
      toast('Dati cancellati.');
    }).catch(() => toast('Non ho cancellato tutto: riprova.'));
    S.days = {}; S.foods = {}; S.profile = null;
    if (!S.cloud) { local.set('days', {}); local.set('foods', {}); local.set('profile', null); toast('Dati cancellati.'); }
    wipe.blur(); render();
  });
  return [
    h('h1', {}, 'Profilo'), h('small', {}, 'Sesso (serve alla formula)'), chips([['donna', 'Donna'], ['uomo', 'Uomo']], p.sex, (v) => { p.sex = v; show(); }), inputs,
    h('p', { style: 'margin:16px 0 0' }, h('small', {}, 'Attività')), chips([['sedentaria', 'Sedentaria'], ['leggera', '1–3 volte a settimana'], ['moderata', '3–5 volte'], ['intensa', 'Quasi ogni giorno']], p.activity, (v) => { p.activity = v; show(); }),
    h('small', {}, 'Peso'), chips([['perdere', 'Perdere'], ['mantenere', 'Mantenere'], ['aumentare', 'Aumentare']], p.goal, (v) => { p.goal = v; show(); }),
    out, btn('Salva obiettivo', 'go wide', (e) => { read(); if (!C.validProfile(p)) return toast('Controlla età (da 14 anni), peso e altezza.'); saveProfile({ ...p }); e.target.blur(); toast('Obiettivo salvato.'); }),
    h('p', { class: 'muted', style: 'margin-top:14px' }, h('small', {}, 'È una stima (formula di Mifflin-St Jeor), non un parere medico. In gravidanza, allattamento o con una patologia chiedi a un professionista.')),
    h('p', {}, h('small', {}, 'Prodotti confezionati: ', h('a', { href: 'https://it.openfoodfacts.org' }, 'Open Food Facts'), ', dati compilati da volontari, licenza ODbL. In caso di dubbio vale l’etichetta. ', sample ? 'Piatti ed etichette sono letti da Claude con il tuo account; le foto non vengono salvate nel diario.' : 'Le immagini della fotocamera e le foto sono lette nel tuo browser e non vengono inviate a nessuno.')),
    wipe,
  ];
}
function go(tab) { document.activeElement?.blur(); S.tab = tab; render(); scrollTo(0, 0); }

/* ================= pannelli ================= */
const noCode = () => open('Non vedo un codice a barre', h('p', {}, 'Avvicinati, tieni il codice a fuoco ed evita i riflessi. Leggo solo i codici, non i piatti o le etichette.'), btn('Riprova', 'go wide', openPhoto), btn('Scrivi il codice a barre', 'wide', () => openCode()), btn('Cerca per nome', 'wide', () => openSearch()), btn('Aggiungi un prodotto a mano', 'wide', () => openManual()));
let pendingCode = null; // codice non trovato: il prossimo prodotto fotografato o scritto lo ricorda
let job = null; // richiesta a Claude in corso, annullata se il pannello si chiude
function open(title, ...kids) {
  stopScan(); delete body.dataset.scan;
  $('sheet-title').textContent = title; body.replaceChildren(...kids.flat().filter(Boolean));
  if (!sheet.open) sheet.showModal();
  sheet.scrollTop = 0;
}
function tidy() { stopScan(); job?.abort(); job = null; pendingCode = null; handlePhoto.n = (handlePhoto.n ?? 0) + 1; body.replaceChildren(); }
function close() { sheet.close(); tidy(); }
// L'evento arriva in ritardo: se nel frattempo il pannello è stato riaperto non va svuotato.
sheet.addEventListener('close', () => { if (!sheet.open) tidy(); });
$('sheet-close').onclick = close;
sheet.addEventListener('click', (e) => { if (e.target === sheet) close(); });

const known = async (code) => S.foods[code] ?? C.byCode(code);
let scan = null; // fotocamera accesa: si spegne appena il pannello cambia, si chiude o la pagina va in secondo piano
function stopScan() { scan?.abort(); scan = null; }
const CAMERA_ERR = {
  NotAllowedError: 'Briciola non ha il permesso di usare la fotocamera. Consentilo nelle impostazioni del browser per questo sito, oppure scatta una foto del codice.',
  NotReadableError: 'La fotocamera è occupata da un’altra app. Chiudila e riprova, oppure scatta una foto del codice.',
};
async function openPhoto() {
  const video = h('video', { playsinline: true, muted: true, autoplay: true, 'aria-label': 'Immagine della fotocamera' });
  video.muted = true;
  const light = btn('Luce', 'light', null, { hidden: true, 'aria-pressed': 'false' }), finder = h('div', { class: 'finder' }, video, h('i'), light);
  const say = h('p', { class: 'muted', role: 'status' }, 'Accendo la fotocamera…');
  const pick = (id) => () => { stopScan(); $(id).click(); };
  open('Inquadra il codice', finder, say,
    btn(sample ? 'Fotografa piatto o etichetta' : 'Scatta una foto', 'wide', pick('shot')), btn('Scegli dalla galleria', 'wide', pick('pick')), btn('Scrivi il codice a barre', 'wide', () => openCode()), btn('Aggiungi un prodotto a mano', 'wide', () => openManual()));
  body.dataset.scan = '1';
  const ctl = (scan = new AbortController()), { signal } = ctl;
  let stream;
  try {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('camera');
    stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } } });
    const off = () => { stream.getTracks().forEach((t) => t.stop()); video.srcObject = null; };
    if (signal.aborted) return off();
    signal.addEventListener('abort', off);
    const track = stream.getVideoTracks()[0], can = track.getCapabilities?.() ?? {};
    if (can.focusMode?.includes('continuous')) track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
    if (can.torch) {
      let on = false; light.hidden = false;
      light.onclick = () => track.applyConstraints({ advanced: [{ torch: !on }] }).then(() => { on = !on; light.setAttribute('aria-pressed', String(on)); }).catch(() => toast('La luce non si accende.'));
    }
    video.srcObject = stream;
    await video.play();
  } catch (e) {
    if (signal.aborted) return;
    stopScan(); finder.remove();
    say.className = 'note'; say.textContent = CAMERA_ERR[e?.name] ?? 'Qui non riesco ad accendere la fotocamera. Scatta una foto del codice oppure scrivilo.';
    return;
  }
  const ready = 'Inquadra il codice a barre o il QR: lo leggo da solo, senza scattare.';
  say.textContent = ready;
  let back;
  const code = await C.watch(video, signal, { known, onHint: () => {
    say.textContent = 'Questo QR non indica quale prodotto è. Inquadra il codice a barre, quello a strisce.';
    clearTimeout(back); back = setTimeout(() => { say.textContent = ready; }, 4000);
  } });
  clearTimeout(back);
  if (!code) return;
  navigator.vibrate?.(60);
  lookup(code);
}
for (const id of ['shot', 'pick']) $(id).addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) handlePhoto(f); });
for (const id of ['shot', 'pick']) $(id).addEventListener('cancel', () => resumeScan());
function resumeScan() { if (sheet.open && body.dataset.scan && !scan && body.querySelector('.finder')) openPhoto(); }

const waiting = (title, text, img) => open(title, img, h('p', { role: 'status' }, text), h('div', { class: 'wait' }, h('i')), btn('Annulla', 'wide', close));
/** Chiede a Claude; restituisce null se il pannello è stato chiuso nel frattempo. */
async function ask(prompt, options, source) {
  const ctl = (job = new AbortController());
  try {
    if (!sample) throw { code: 'not_ready' };
    const data = await sample.json(prompt, { ...options, signal: ctl.signal });
    return ctl.signal.aborted ? null : C.clean(data, source);
  } catch (e) {
    if (ctl.signal.aborted || e?.code === 'cancelled') return null;
    throw e;
  }
}
async function handlePhoto(file) {
  let canvas, blob, url;
  const ticket = (handlePhoto.n = (handlePhoto.n ?? 0) + 1), stale = () => ticket !== handlePhoto.n || !sheet.open;
  waiting('Leggo la foto', 'Cerco un codice a barre…');
  try { canvas = await C.toCanvas(file); blob = await C.toJpeg(canvas); } catch { return !stale() && problem('Questa foto non si apre. Prova a scattarne un’altra.'); }
  const code = await C.readBarcode(canvas, known);
  if (stale()) return;
  if (code) return lookup(code);
  if (!sample) return noCode();
  url = URL.createObjectURL(blob);
  const img = () => h('img', { class: 'photo', src: url, alt: 'La tua foto' });
  waiting('Leggo la foto', 'Claude sta guardando la foto. Di solito servono 10–40 secondi.', img());
  try {
    const r = await ask(C.PHOTO_PROMPT, { images: [blob], cache: false }, 'ai');
    if (!r || stale()) return;
    const known = r.code && r.kind !== 'etichetta' ? S.foods[r.code] ?? (await C.byCode(r.code).catch(() => null)) : null;
    if (stale()) return;
    if (known) return openFood(known);
    if (!r.items.length) return r.code ? notFound(r.code) : problem('Non vedo cibo, etichette o codici leggibili. Avvicinati e riprova con più luce.');
    if (r.items.length === 1) { const f = r.items[0]; if (r.code || pendingCode) f.code = r.code || pendingCode; }
    openFound('Cosa vedo nella foto', r, img());
  } catch (e) { if (!stale()) problem(e?.code === 'not_ready' ? 'La lettura delle foto funziona aprendo Briciola dentro Claude, con il tuo account.' : C.errText(e)); }
}
const problem = (text) => open('Non ci sono riuscito', h('p', {}, text), btn('Riprova', 'go wide', openPhoto), btn('Cerca per nome', 'wide', () => openSearch()), btn('Aggiungi un prodotto a mano', 'wide', () => openManual()));

function openCode() {
  pendingCode = null;
  const err = h('p', { class: 'note', hidden: true });
  open('Codice a barre', h('form', { onsubmit: (e) => {
    e.preventDefault(); const c = C.normCode($('code').value);
    if (!c) { err.textContent = 'Il codice non è corretto: controlla le cifre sotto le strisce.'; err.hidden = false; return; }
    lookup(c);
  } }, field('code', 'Cifre sotto le strisce', '', { inputmode: 'numeric', maxlength: 18 }), err, h('button', { class: 'go wide' }, 'Cerca il prodotto')));
  $('code').focus();
}
async function lookup(code) {
  pendingCode = null;
  if (S.foods[code]) return openFood(S.foods[code]);
  waiting('Cerco il prodotto', `Codice ${code}`);
  try {
    const food = await C.byCode(code);
    if (sheet.open) food ? openFood(food) : notFound(code);
  } catch { if (sheet.open) problem('Il catalogo non si è caricato. Controlla la connessione e riprova.'); }
}
function notFound(code) {
  pendingCode = code;
  open('Prodotto non in catalogo', h('p', {}, code.length === 13 && code[0] === '2' ? 'È un codice stampato dal negozio: cambia da un punto vendita all’altro, quindi non sta in nessun catalogo.' : `Il codice ${code} non è nel catalogo.`, sample ? ' Fotografa la tabella nutrizionale: la prossima volta lo riconoscerò.' : ' Puoi aggiungerlo tu copiando i valori dall’etichetta: la prossima volta lo riconoscerò.'),
    sample && btn('Fotografa l’etichetta', 'go wide', () => $('shot').click()), limits?.webSearch && btn('Cerca il codice sul web', 'wide', () => webSearch(code)),
    btn('Aggiungi questo prodotto', sample ? 'wide' : 'go wide', () => openManual()), btn('Cerca per nome', 'wide', () => openSearch()));
}

/** Tutto ciò che è stato segnato almeno una volta, dall'ultimo usato, con l'ultima quantità. */
function history() {
  const all = Object.keys(S.days).flatMap(entriesOf).sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  return [...new Map(all.map((e) => { const k = e.code || e.own || e.name + '|' + e.brand; return [k, { ...e, ...(S.foods[k] && { ...S.foods[k], amount: e.amount, at: e.at }) }]; })).values()].sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
}
const strip = ({ id, meal, amount, at, ...f }) => ({ ...f, portion: amount ?? f.portion });
function openHistory() {
  const all = history(), out = h('div'), meal = C.mealNow(), mealName = C.MEALS.find(([m]) => m === meal)[1].toLowerCase();
  if (!all.length) return open('Storico', h('p', {}, 'Qui ritrovi i prodotti già segnati nel diario, per aggiungerli di nuovo senza scansionarli.'), btn('Scansiona', 'go wide', openPhoto), btn('Cerca per nome', 'wide', () => openSearch()));
  const show = (q) => {
    const hits = C.filter(all, q);
    out.replaceChildren(...hits.slice(0, 100).map((e) => h('div', { class: 'again' },
      foodRow(e, C.scale(e.per100, e.amount).kcal, `${e.brand ? e.brand + ', ' : ''}${C.fmt(e.amount)} ${e.unit}`, () => openFood(strip(e))),
      btn('+', 'go', () => { putEntries(S.day, { [newId()]: entry(e, meal, e.amount) }); close(); toast(`${e.name}: aggiunto a ${mealName}.`); }, { 'aria-label': `Aggiungi ${e.name}, ${C.fmt(e.amount)} ${e.unit}, a ${mealName}` }))),
      hits.length ? '' : h('p', { class: 'muted', style: 'margin-top:16px' }, 'Nessun prodotto con questo nome nello storico.'));
  };
  open('Storico', h('p', { class: 'muted' }, `Tocca + per aggiungere a ${mealName} la stessa quantità dell’ultima volta, oppure il nome per cambiarla.`),
    field('h-q', 'Filtra per nome o marca', '', { type: 'search', oninput: (e) => show(e.target.value) }), out);
  show('');
}

function openSearch() {
  const out = h('div', { 'aria-live': 'polite' }); let n = 0, timer;
  const own = mine(), names = new Set(own.map((f) => f.name + f.brand));
  const line = (f) => foodRow(f, f.per100.kcal, `${f.brand ? f.brand + ', ' : ''}per 100 ${f.unit}`, () => openFood(f));
  const past = history().filter((e) => !names.has(e.name + e.brand)), others = past.slice(0, 15);
  const idle = () => out.replaceChildren(
    ...(own.length ? [h('h3', { style: 'margin:18px 0 6px' }, 'I miei prodotti'), ...own.slice(0, 15).map((f) => line(strip(f)))] : []),
    ...(others.length ? [h('h3', { style: 'margin:18px 0 6px' }, 'Recenti'), ...others.map((e) => line(strip(e)))] : []), btn('Aggiungi un prodotto a mano', 'wide', () => openManual()));
  const run = async () => {
    if (!$('q')) return;
    const q = $('q').value.trim(), my = ++n;
    if (q.length < 2) return idle();
    try {
      const found = C.filter([...own, ...past], q).map(strip), seen = new Set(found.flatMap((f) => [f.code, f.name + f.brand]).filter(Boolean));
      const hits = [...found, ...(await C.search(q)).filter((f) => !seen.has(f.code) && !seen.has(f.name + f.brand))];
      if (my !== n) return;
      out.replaceChildren(...hits.map(line), !hits.length ? h('p', { class: 'muted', style: 'margin-top:16px' }, 'Nessun risultato nel catalogo.') : '',
        limits?.webSearch ? btn(`Cerca «${q}» sul web`, 'wide', () => webSearch(q)) : '', btn('Aggiungi un prodotto a mano', 'wide', () => openManual({ name: q })));
    } catch { if (my === n) out.replaceChildren(h('p', { class: 'note' }, 'Il catalogo non si è caricato. Controlla la connessione e riprova.')); }
  };
  open('Cerca un alimento', field('q', 'Nome o marca', '', { type: 'search', enterkeyhint: 'search', oninput: () => { clearTimeout(timer); timer = setTimeout(run, 180); } }), out);
  idle(); $('q').focus();
}
async function webSearch(q) {
  waiting('Cerco sul web', 'Claude confronta le pagine trovate. Può servire un minuto.');
  try {
    const r = await ask(C.webPrompt(q), { webSearch: true }, 'web');
    if (!r) return;
    if (!r.items.length) return problem('Non ho trovato valori affidabili per questo prodotto.');
    if (r.items.length === 1 && pendingCode) r.items[0].code = pendingCode;
    openFound('Trovati sul web', r, null, false);
  } catch (e) { if (sheet.open) problem(C.errText(e)); }
}

/** Alimenti riconosciuti: dalla foto si aggiungono tutti, dal web se ne sceglie uno. */
function openFound(title, r, img, all = true) {
  if (r.items.length === 1) return openFood(r.items[0], { img, note: r.note, sources: r.sources });
  if (!all) return open(title, r.items.map((f) => foodRow(f, f.per100.kcal, `${f.brand ? f.brand + ', ' : ''}per 100 ${f.unit}`, () => openFood(f, { note: r.note, sources: r.sources }))), sourceList(r.sources));
  let meal = C.mealNow();
  const rows = r.items.map((f, i) => ({ f, on: h('input', { type: 'checkbox', id: 'on' + i, checked: true }), amount: h('input', { id: 'am' + i, inputmode: 'decimal', value: C.fmt(f.amount), 'aria-label': `Quantità di ${f.name}` }), kcal: h('b') }));
  const add = btn('', 'go wide', () => {
    const picked = rows.filter((x) => x.on.checked);
    if (picked.some((x) => !(C.parseNum(x.amount.value) > 0))) return toast('Controlla le quantità.');
    putEntries(S.day, Object.fromEntries(picked.map((x, i) => [newId(i), entry(x.f, meal, C.parseNum(x.amount.value))])));
    close(); toast('Aggiunto al diario.');
  });
  const update = () => {
    let tot = 0, n = 0;
    for (const x of rows) { const k = C.scale(x.f.per100, C.parseNum(x.amount.value) ?? 0).kcal; x.kcal.textContent = k == null ? 'n.d.' : `${Math.round(k)} kcal`; if (x.on.checked) { tot += k ?? 0; n++; } }
    add.textContent = `Aggiungi ${Math.round(tot)} kcal`; add.disabled = !n;
  };
  open(title, img, h('p', { class: 'muted' }, 'Quantità e valori sono stime: correggi i grammi, se li conosci.'), r.note && h('p', { class: 'note' }, r.note),
    h('div', { oninput: update }, rows.map((x) => h('div', { class: 'found' }, h('label', { class: 'pick', for: x.on.id }, x.on, h('span', { style: 'flex:1' }, x.f.name, h('small', { style: 'display:block' }, `sicurezza ${x.f.confidence}`)), x.kcal), h('div', { class: 'row' }, x.amount, x.f.unit)))),
    chips(C.MEALS, meal, (v) => { meal = v; }), add);
  update();
}
const newId = (i = 0) => 'e' + Date.now().toString(36) + i + Math.random().toString(36).slice(2, 6);
const entry = (f, meal, amount) => ({ name: f.name, brand: f.brand ?? '', unit: f.unit, source: f.source, per100: { ...f.per100 }, ...(f.code ? { code: f.code } : f.own ? { own: f.own } : {}), meal, amount, at: Date.now() });
const sourceList = (urls) => urls?.length > 0 && h('p', {}, h('small', {}, 'Fonti: ', urls.flatMap((u, i) => [i ? ', ' : '', h('a', { href: u, rel: 'noopener' }, new URL(u).hostname.replace('www.', ''))])));
const SOURCE = { off: 'Dati di Open Food Facts', base: 'Valori medi indicativi', ai: 'Letto da Claude nella foto', web: 'Trovato da Claude sul web', manual: 'Inserito da te' };

function openFood(f, { entry: old, img, note, sources } = {}) {
  let meal = old?.meal ?? C.mealNow();
  const saved = S.foods[f.code || f.own]?.source === 'manual';
  const first = old?.amount ?? f.amount ?? f.portion ?? 100;
  const amount = h('input', { id: 'amount', inputmode: 'decimal', value: C.fmt(first) }), table = h('tbody'), head = h('th');
  const act = btn('', 'go wide', () => {
    const a = C.parseNum(amount.value);
    if (!(a > 0 && a <= 5000)) return toast('Scrivi una quantità tra 1 e 5000.');
    if (f.per100.kcal == null) return toast('Mancano le calorie: tocca «Correggi i valori».');
    if (!old && (f.code || f.own) && f.source !== 'off') remember({ ...entry(f, meal, a), portion: a });
    putEntries(S.day, { [old?.id ?? newId()]: { ...entry(f, meal, a), at: old?.at ?? Date.now() } });
    pendingCode = null; close(); toast(old ? 'Modifica salvata.' : 'Aggiunto al diario.');
  });
  const update = () => {
    const a = C.parseNum(amount.value) ?? 0, s = C.scale(f.per100, a);
    head.textContent = `${C.fmt(a)} ${f.unit}`;
    table.replaceChildren(...C.KEYS.map((k) => { const u = k === 'kcal' ? '' : ' g', d = k === 'kcal' ? 0 : k === 'salt' ? 2 : 1, w = (v) => (v == null ? 'n.d.' : C.fmt(v, d) + u);
      return h('tr', { class: k === 'kcal' ? 'kcal' : /^di cui/.test(C.LABELS[k]) ? 'sub' : null }, h('td', {}, C.LABELS[k]), h('td', {}, w(f.per100[k])), h('td', {}, w(s[k]))); }));
    act.textContent = old ? 'Salva le modifiche' : s.kcal == null ? 'Aggiungi' : `Aggiungi ${Math.round(s.kcal)} kcal`;
  };
  const step = (d) => { const a = C.parseNum(amount.value) ?? 0, by = a + d > 30 || a > 30 ? 10 : 1; amount.value = C.fmt(Math.max(1, a + d * by)); update(); };
  const sizes = [...new Map([[f.portion, 'Porzione'], [100, ''], [f.pack, 'Confezione']].filter(([v]) => v).map(([v, l]) => [v, l ? `${l}, ${C.fmt(v)} ${f.unit}` : `100 ${f.unit}`]))];
  amount.addEventListener('input', update);
  open(f.name, img, h('p', { class: 'muted' }, [f.brand, SOURCE[f.source]].filter(Boolean).join(' · ')), note && h('p', { class: 'note' }, note),
    f.confidence && f.confidence !== 'alta' && h('p', { class: 'note' }, 'Non ne sono del tutto sicuro: controlla nome e quantità.'), C.suspicious(f.per100) && h('p', { class: 'note' }, 'Calorie e nutrienti non tornano tra loro: confronta con l’etichetta.'),
    h('label', { for: 'amount' }, `Quantità mangiata, ${f.unit}`), h('div', { class: 'row' }, amount, btn('−', '', () => step(-1), { 'aria-label': 'Meno' }), btn('+', '', () => step(1), { 'aria-label': 'Più' })),
    sizes.length > 1 && h('div', { class: 'chips' }, sizes.map(([v, l]) => btn(l, '', () => { amount.value = C.fmt(v); update(); }))),
    chips(C.MEALS, meal, (v) => { meal = v; }), act,
    h('table', { class: 'facts' }, h('thead', {}, h('tr', {}, h('th', {}, 'Valori nutrizionali'), h('th', {}, `100 ${f.unit}`), head)), table), sourceList(sources),
    btn('Correggi i valori', 'wide', () => openManual({ ...f, amount: C.parseNum(amount.value) ?? first }, old && { ...old, meal })), !old && saved && btn('Elimina dai miei prodotti', 'bad wide', () => { forget(f.code || f.own); close(); toast('Prodotto eliminato. Il diario resta com’è.'); }), old && btn('Togli dal diario', 'bad wide', () => { putEntries(S.day, { [old.id]: null }); close(); toast('Tolto dal diario.'); }));
  update();
}

function openManual(f = {}, old) {
  const known = f.code ?? pendingCode, isNew = !f.per100, v = f.per100 ?? {}; let unit = f.unit ?? 'g';
  const err = h('p', { class: 'note', hidden: true });
  open(isNew ? 'Aggiungi un prodotto' : 'Correggi i valori', h('form', { onsubmit: (e) => {
    e.preventDefault();
    const name = $('m-name').value.trim(), per100 = {}, bad = [];
    for (const k of C.KEYS) { const t = $('m-' + k).value, n = C.parseNum(t); per100[k] = n; if (t.trim() && (n === null || n > (k === 'kcal' ? 905 : 100))) bad.push(C.LABELS[k].replace('di cui ', '')); }
    per100.kcal ??= C.kcalFromMacros(per100);
    const typed = isNew ? $('m-code').value.trim() : '', code = isNew ? C.normCode(typed) : known;
    const msg = !name ? 'Scrivi il nome.' : bad.length ? `Controlla: ${bad.join(', ')}.` : per100.kcal == null ? 'Servono le calorie, oppure grassi, carboidrati e proteine.' : typed && !code ? 'Il codice a barre non è corretto: controlla le cifre o lascialo vuoto.' : '';
    if (msg) { err.textContent = msg; err.hidden = false; return err.scrollIntoView({ block: 'center' }); }
    const own = code ? null : f.own ?? (isNew ? newId() : null);
    const food = { name, brand: $('m-brand').value.trim(), unit, per100, source: 'manual', portion: f.portion ?? 100, ...(code ? { code } : own ? { own } : {}) };
    // Un prodotto nuovo resta salvato anche se poi non lo aggiungi al diario.
    if (isNew || S.foods[own]) { remember({ ...food, at: Date.now() }); toast('Prodotto salvato.'); }
    pendingCode = null;
    openFood({ ...food, amount: f.amount }, { entry: old && { ...old, amount: f.amount ?? old.amount } });
  } }, isNew ? h('p', { class: 'muted' }, 'Lo ritrovi cercandolo per nome o, se scrivi il codice, scansionandolo.') : known && h('p', { class: 'muted' }, `Codice ${known}: la prossima volta lo riconoscerò.`),
    h('div', { class: 'grid' }, field('m-name', 'Nome', f.name), field('m-brand', 'Marca', f.brand)), isNew && h('div', { style: 'margin-top:12px' }, field('m-code', 'Codice a barre (facoltativo)', known, { inputmode: 'numeric', maxlength: 18 })), h('p', { style: 'margin:16px 0 0' }, 'Valori scritti sull’etichetta, per 100:'),
    chips([['g', 'grammi'], ['ml', 'millilitri']], unit, (x) => { unit = x; }),
    h('div', { class: 'grid' }, C.KEYS.map((k) => numField('m-' + k, `${C.LABELS[k]}, ${k === 'kcal' ? 'kcal' : 'g'}`, v[k]))), err, h('button', { class: 'go wide' }, isNew ? 'Salva il prodotto' : 'Continua')));
}

/* ================= avvio ================= */
$('tabs').addEventListener('click', (e) => e.target.dataset.tab && go(e.target.dataset.tab));
document.addEventListener('visibilitychange', () => { if (document.hidden) return stopScan(); render(); resumeScan(); });
const hot = window.claude?.hot;
hot?.snapshot?.(() => ({ tab: S.tab, day: S.day, range: S.range }));
const start = (d) => { if (d?.tab) Object.assign(S, { tab: d.tab, day: d.day, range: d.range }); connect(); };
hot?.ready ? hot.ready(start) : start(hot?.data);
}
