/* Public registration form for one campaign (/register/<slug>).
   Families add players, pick each player's program (only the ones their age
   fits), choose items, answer the questions, then pay on Stripe's hosted
   checkout. The server re-checks everything; this file just builds the form,
   keeps a draft in the browser in case they come back, and shows the total. */
'use strict';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (c) => `$${(c / 100).toFixed(c % 100 ? 2 : 0)}`;
const slug = decodeURIComponent(location.pathname.split('/')[2] || '');
const DRAFT = `reg-draft-${slug}`;
let C = null, nextId = 1, payPlan = false, payDay = null, planKind = 'thirds', depositDefaulted = false;

async function call(method, url, body) {
  const r = await fetch(url, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin' });
  let data = null; try { data = await r.json(); } catch { /* empty */ }
  if (!r.ok) throw new Error(data?.error || `Something went wrong (${r.status})`);
  return data;
}

/** League age: age on the cutoff month-day of the season year. */
function leagueAge(dob) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dob || ''); if (!m) return null;
  const [cm, cd] = C.campaign.ageCutoff.split('-').map(Number);
  let age = C.campaign.year - +m[1];
  if (+m[2] > cm || (+m[2] === cm && +m[3] > cd)) age--;
  return age;
}
const fits = (o, age) => age != null && (o.min_age == null || age >= o.min_age) && (o.max_age == null || age <= o.max_age);
const applies = (x, offeringId) => !x.offering_ids.length || x.offering_ids.includes(offeringId);
/* Full for this player? A returner the family confirmed already holds a seat in their program. */
function fullFor(o, returnerMatch) { return o.full && !(returnerMatch && returnerMatch.seatOfferingId === o.id); }
// Full, and the league isn't keeping a waitlist for it: this player can't register for it.
function shutFor(o, returnerMatch) { return fullFor(o, returnerMatch) && o.waitlist === false; }
const matchOf = (sec) => sec._matches?.find((m) => m.id === sec._returning);

/* ---------- questions ---------- */
function questionHtml(q, name, val) {
  const html = questionHtml0(q, name, val);
  // Required questions are marked so "Done" can jump to the first one left blank.
  return q.required ? html.replaceAll(`name="${name}"`, `name="${name}" data-req`) : html;
}
function questionHtml0(q, name, val) {
  const req = q.required ? ' <span aria-hidden="true" style="color:var(--stitch)">*</span>' : '';
  const help = q.help ? `<small>${esc(q.help)}</small>` : '';
  const id = `${name}`;
  switch (q.type) {
    case 'textarea': return `<label><span>${esc(q.label)}${req}</span>${help}<textarea name="${id}" rows="2">${esc(val)}</textarea></label>`;
    case 'number': return `<label><span>${esc(q.label)}${req}</span>${help}<input type="number" name="${id}" value="${esc(val)}"></label>`;
    case 'date': return `<label><span>${esc(q.label)}${req}</span>${help}<input type="date" name="${id}" value="${esc(val)}"></label>`;
    case 'yesno': return `<fieldset class="choice" style="border:0;padding:0;margin:0"><legend style="font-weight:600;font-size:.88rem;padding:0">${esc(q.label)}${req}</legend>${help}
      ${['Yes', 'No'].map((o) => `<label><input type="radio" name="${id}" value="${o}" ${val === o ? 'checked' : ''}> ${o}</label>`).join('')}</fieldset>`;
    case 'select': return `<label><span>${esc(q.label)}${req}</span>${help}<select name="${id}"><option value="">Choose…</option>${q.options.map((o) => `<option ${val === o ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select></label>`;
    case 'multi': return `<fieldset class="choice" style="border:0;padding:0;margin:0"><legend style="font-weight:600;font-size:.88rem;padding:0">${esc(q.label)}${req}</legend>${help}
      ${q.options.map((o) => `<label><input type="checkbox" name="${id}" value="${esc(o)}" ${Array.isArray(val) && val.includes(o) ? 'checked' : ''}> ${esc(o)}</label>`).join('')}</fieldset>`;
    case 'agreement': return `<label class="agree"><input type="checkbox" name="${id}" ${val === true ? 'checked' : ''}> <span>${esc(q.label)}${req}${help ? `<br>${help}` : ''}</span></label>`;
    default: return `<label><span>${esc(q.label)}${req}</span>${help}<input type="text" name="${id}" value="${esc(val)}"></label>`;
  }
}
function readQuestion(scope, q, name) {
  const els = [...scope.querySelectorAll(`[name="${CSS.escape(name)}"]`)];
  if (!els.length) return undefined;
  if (q.type === 'multi') return els.filter((e) => e.checked).map((e) => e.value);
  if (q.type === 'yesno') return els.find((e) => e.checked)?.value ?? '';
  if (q.type === 'agreement') return els[0].checked;
  return els[0].value.trim();
}

/* ---------- players ---------- */
function playerCard(d = {}) {
  const pid = nextId++;
  const sec = document.createElement('section');
  sec.className = 'regsec player'; sec.dataset.pid = pid;
  sec.innerHTML = `<button type="button" class="phead" data-toggle aria-expanded="true">
      <span class="pnum" aria-hidden="true"></span>
      <span class="pinfo"><b class="ptitle">New player</b><span class="pmeta"></span></span>
      <span class="pstate"></span><span class="pamt"></span><span class="chev" aria-hidden="true"></span>
    </button>
    <div class="pbody">
    <div class="fields">
      <label>First name<input type="text" name="first" value="${esc(d.firstName)}" required></label>
      <label>Last name<input type="text" name="last" value="${esc(d.lastName)}" required></label>
      <label>Birthdate<input type="date" name="dob" value="${esc(d.birthdate)}" required><small class="agehint"></small></label>
      <fieldset class="gfield"><legend>Gender</legend><div class="gseg">${['Boy', 'Girl'].map((g) => `<label><input type="radio" name="gender-${pid}" data-gender value="${g}" ${d.gender === g ? 'checked' : ''}><span>${g}</span></label>`).join('')}</div></fieldset>
    </div>
    <div class="returning" aria-live="polite"></div>
    <div class="siblings" aria-live="polite"></div>
    <div class="programs"></div>
    <div class="items"></div>
    <div class="qs pqs"></div>
    <p class="pmissing err-text" role="alert"></p>
    <div class="pactions"><button type="button" class="btn primary" data-done>Done with this player</button><button type="button" class="linkbtn danger" data-remove>Remove player</button></div>
    </div>`;
  sec._saved = d;
  sec._returning = d.returning || '';
  $('players').append(sec);
  openCard(sec);
  renderPlayer(sec);
  lookupReturning(sec);
  return sec;
}

/* Parent first: a known email → a 6-digit code by email → their players from last season, ready to add
   (or mark "Not this year"). Nothing about the kids shows until the code checks out. */
const FAM = { state: 'idle', email: '', token: '', kids: [], pick: {}, added: [] };
async function famLookup() {
  const email = $('form').elements.gEmail.value.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email === FAM.email) return;
  if (FAM.state === 'verified' || FAM.state === 'done') return; // already found them
  FAM.email = email;
  const r = await call('POST', `/api/register/${encodeURIComponent(slug)}/family/lookup`, { email }).catch(() => ({ known: false }));
  if ($('form').elements.gEmail.value.trim().toLowerCase() !== email) return;
  FAM.state = r.known ? 'known' : 'idle';
  drawFam();
}
function drawFam(err = '') {
  const el = $('famPanel'), prior = C.campaign.year - 1, year = C.campaign.year;
  el.hidden = FAM.state === 'idle' || FAM.state === 'dismissed';
  if (el.hidden) { el.innerHTML = ''; return; }
  const e = err ? `<p class="err-text" role="alert">${esc(err)}</p>` : '';
  if (FAM.state === 'known') {
    el.innerHTML = `<div class="fampanel"><p class="reyebrow">Returning family</p>
      <h3>Fill in your players from ${prior}</h3>
      <p>This email is on file with the league. We’ll email you a 6-digit code — enter it here and we’ll add your players for you.</p>${e}
      <div class="famrow"><button type="button" class="btn primary" data-fam="send">Email me a code</button>
      <button type="button" class="linkbtn" data-fam="dismiss">No thanks, I’ll add them myself</button></div></div>`;
  } else if (FAM.state === 'sent') {
    el.innerHTML = `<div class="fampanel"><p class="reyebrow">Check your email</p>
      <h3>Enter the code we sent</h3>
      <p>It went to <b>${esc(FAM.email)}</b> and works for 15 minutes. Can’t find it? Check spam.</p>
      <div class="famrow"><input class="famcode" id="famCode" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="••••••" aria-label="6-digit code">
      <button type="button" class="btn primary" data-fam="verify">Confirm</button></div>${e}
      <div class="famrow"><button type="button" class="linkbtn" data-fam="send">Send a new code</button><button type="button" class="linkbtn" data-fam="dismiss">I’ll add them myself</button></div></div>`;
    $('famCode').focus();
  } else if (FAM.state === 'verified') {
    const open = FAM.kids.filter((k) => !k.registered);
    const yes = open.filter((k) => FAM.pick[k.kidId] === 'yes' && !onFormKid(k)).length;
    el.innerHTML = `<div class="fampanel"><p class="reyebrow">Welcome back</p>
      <h3>Your players from ${prior}</h3>
      <p>Who’s playing in ${year}? We’ll add them below with their details filled in.</p>
      <div class="famkids">${FAM.kids.map((k) => `<div class="famkid ${k.registered ? 'done' : ''}">
        <span class="rcap" aria-hidden="true">${esc((k.firstName[0] || '') + (k.lastName[0] || ''))}</span>
        <span class="rwho"><b>${esc(k.firstName)} ${esc(k.lastName)}</b><span>${[k.division, k.team].filter(Boolean).map(esc).join(' · ') || 'Played'} in ${k.year}</span></span>
        ${k.registered ? `<span class="sibreg">✓ Registered for ${year}</span>` : onFormKid(k) ? '<span class="sibreg">✓ Added below</span>' : `<div class="seg" role="radiogroup" aria-label="${esc(k.firstName)} in ${year}">
          <label><input type="radio" name="fk-${esc(k.kidId)}" value="yes" ${FAM.pick[k.kidId] === 'yes' ? 'checked' : ''}><span>Playing</span></label>
          <label><input type="radio" name="fk-${esc(k.kidId)}" value="no" ${FAM.pick[k.kidId] === 'no' ? 'checked' : ''}><span>Not this year</span></label></div>`}
      </div>`).join('')}</div>${e}
      <div class="famrow">${open.length ? `<button type="button" class="btn primary" data-fam="add">${yes ? `Add ${yes === 1 ? 'player' : `${yes} players`}` : 'Save'}</button>` : ''}
        <span class="sub">“Not this year” frees their spot for another player — you can change your mind later.</span></div></div>`;
  } else if (FAM.state === 'done') {
    const no = FAM.kids.filter((k) => !k.registered && FAM.pick[k.kidId] === 'no');
    el.innerHTML = `<div class="rbanner yes" role="status"><span class="rcheck" aria-hidden="true">✓</span>
      <div><b>${FAM.added.length ? `Added ${FAM.added.map(esc).join(' and ')} below` : 'Saved'}</b>${no.length ? `<span>${no.map((k) => esc(k.firstName)).join(' and ')} — not playing this year.</span>` : ''}</div>
      <button type="button" class="linkbtn" data-fam="reopen">Change</button></div>`;
  }
}
const onFormKid = (k) => [...document.querySelectorAll('.player')].some((p) => p._returning === k.kidId);
async function famAction(act) {
  const api = (path, body) => call('POST', `/api/register/${encodeURIComponent(slug)}/family/${path}`, body);
  try {
    if (act === 'dismiss') { FAM.state = 'dismissed'; return drawFam(); }
    if (act === 'reopen') { FAM.state = 'verified'; return drawFam(); }
    if (act === 'send') { const r = await api('code', { email: FAM.email }); FAM.state = r.sent ? 'sent' : 'idle'; return drawFam(); }
    if (act === 'verify') {
      const v = await api('verify', { email: FAM.email, code: $('famCode').value });
      Object.assign(FAM, { state: 'verified', token: v.token, kids: v.kids });
      FAM.pick = Object.fromEntries(v.kids.map((k) => [k.kidId, k.notReturning ? 'no' : 'yes']));
      // Save them typing what we already have for the parent.
      const f = $('form').elements;
      if (!f.gFirst.value) f.gFirst.value = v.guardian.firstName;
      if (!f.gLast.value) f.gLast.value = v.guardian.lastName;
      if (!f.gPhone.value) f.gPhone.value = v.guardian.phone;
      return drawFam();
    }
    if (act === 'add') {
      const open = FAM.kids.filter((k) => !k.registered && !onFormKid(k));
      for (const k of open) {
        const was = k.notReturning ? 'no' : 'yes';
        if (FAM.pick[k.kidId] !== was) { await api('intent', { token: FAM.token, kidId: k.kidId, intent: FAM.pick[k.kidId] }); k.notReturning = FAM.pick[k.kidId] === 'no'; }
      }
      const add = open.filter((k) => FAM.pick[k.kidId] === 'yes');
      // An untouched empty card makes way for their real players.
      const blank = cards().find((p) => !p.querySelector('[name=first]').value.trim() && !p.querySelector('[name=last]').value.trim() && !p.querySelector('[name=dob]').value);
      if (blank && add.length) blank.remove();
      let first;
      for (const k of add) { const sec = playerCard({ firstName: k.firstName, lastName: k.lastName, birthdate: k.birthdate, gender: k.gender, returning: k.kidId }); first ||= sec; }
      FAM.added = [...FAM.added, ...add.map((k) => k.firstName)];
      FAM.state = 'done'; drawFam();
      redrawSiblings(); renderSummary();
      for (const sec of cards()) if (add.some((k) => k.kidId === sec._returning)) sec._showLeft = true;
      // Straight to the first thing we couldn't fill in for them (usually gender, or a question).
      if (first) { openCard(first); first.scrollIntoView({ behavior: 'smooth', block: 'start' }); setTimeout(() => goToNext(first), 700); }
    }
  } catch (err) { drawFam(err.message); }
}

/* Did this player play last season? Look them up once the name and birthdate are in,
   and have the family confirm it's the same kid (or say they're new). */
async function lookupReturning(sec) {
  const first = sec.querySelector('[name=first]').value.trim(), last = sec.querySelector('[name=last]').value.trim(), dob = sec.querySelector('[name=dob]').value;
  const key = `${first}|${last}|${dob}`;
  if (key === sec._lookedUp) return;
  sec._lookedUp = key;
  // A date box reports half-typed years ("0201-05-22"), so wait for a real birthdate of a player-aged kid.
  const age = /^(19|20)\d{2}-\d{2}-\d{2}$/.test(dob) ? leagueAge(dob) : null;
  if (!first || !last || age == null || age < 2 || age > 20) { sec._matches = []; sec._pendingAsk = false; return renderReturning(sec); }
  const r = await call('GET', `/api/register/${encodeURIComponent(slug)}/returning?${new URLSearchParams({ first, last, dob })}`).catch(() => ({ matches: [] }));
  if (sec._lookedUp !== key) return; // they kept typing
  sec._matches = r.matches;
  if (sec._returning && sec._returning !== 'new' && !r.matches.some((m) => m.id === sec._returning)) sec._returning = '';
  // Added already confirmed (from the family list or a sibling): the card was drawn before we knew their team,
  // so draw it again — the tryout question depends on it.
  // (and a possible returner shouldn't see the waiting-line note while we ask)
  if (r.matches.length) renderPlayer(sec);
  renderReturning(sec);
  pickSuggested(sec);
  lookupSiblings(sec);
  renderSummary();
  // Ask once per name + birthdate; if they close it, the card keeps asking.
  sec._pendingAsk = !!r.matches.length && !sec._returning && sec._asked !== key;
  if (sec._pendingAsk) sec._askKey = key;
  maybeAsk(sec);
  lookupAssist(sec);
}
/* Fayette County assistance: once we know the player, ask whether the league has them marked as approved.
   If so the registration fee is covered and the family pays only the LFUCG fee (checkout decides again). */
async function lookupAssist(sec) {
  const v = (n) => sec.querySelector(`[name=${n}]`).value.trim();
  const q = { first: v('first'), last: v('last'), dob: v('dob'), returning: sec._returning || '' };
  const key = JSON.stringify(q);
  if (key === sec._assistKey) return;
  sec._assistKey = key;
  const r = q.first && q.last && /^(19|20)\d{2}-\d{2}-\d{2}$/.test(q.dob)
    ? await call('GET', `/api/register/${encodeURIComponent(slug)}/assist?${new URLSearchParams(q)}`).catch(() => ({ assisted: false })) : { assisted: false };
  if (sec._assistKey !== key) return;
  if (!!r.assisted === !!sec._assist) return;
  sec._assist = !!r.assisted;
  renderPlayer(sec); renderSummary();
}
/* A fee assistance covers for this player: every required fee except the one they still pay (LFUCG). */
const covered = (sec, i) => !!sec._assist && i.required && !i.assist_pays;
/* Don't interrupt typing: ask once they've left the name and birthdate fields (or paused on a complete birthdate). */
function maybeAsk(sec) {
  clearTimeout(sec._askT);
  if (!sec._pendingAsk || $('retDlg')?.open || !sec.isConnected) return;
  const a = document.activeElement;
  if (a && sec.contains(a) && a.matches('[name=first],[name=last]')) return;
  if (a && sec.contains(a) && a.matches('[name=dob]')) { sec._askT = setTimeout(() => maybeAsk2(sec), 1200); return; }
  maybeAsk2(sec);
}
function maybeAsk2(sec) {
  if (!sec._pendingAsk || $('retDlg')?.open || !sec.isConnected) return;
  const a = document.activeElement;
  if (a && sec.contains(a) && a.matches('[name=first],[name=last]')) return;
  sec._pendingAsk = false; sec._asked = sec._askKey;
  askReturning(sec);
}
/* A confirmed returner usually goes back to the program they're expected in: pick it if nothing is picked yet. */
function pickSuggested(sec) {
  const m = matchOf(sec);
  const radio = m?.suggestOfferingId && sec.querySelector(`[data-program][value="${CSS.escape(m.suggestOfferingId)}"]`);
  if (radio && !sec.querySelector('[data-program]:checked')) { radio.checked = true; renderPlayer(sec); renderSummary(); }
}

/* Brothers and sisters: once a player is confirmed as a returner, and the parent's email or phone is
   one we have for them, offer the other kids in the family who played last season. */
const lookupLater = (fn, sec, ms = 450) => { clearTimeout(sec._t?.[fn.name]); (sec._t ||= {})[fn.name] = setTimeout(() => fn(sec), ms); };
async function lookupSiblings(sec) {
  if (!isReturner(sec)) { sec._siblings = []; return drawSiblings(); }
  const f = $('form').elements, v = (n) => sec.querySelector(`[name=${n}]`).value.trim();
  const body = { first: v('first'), last: v('last'), dob: v('dob'), email: f.gEmail.value.trim(), phone: f.gPhone.value.trim() };
  const key = JSON.stringify(body);
  if (key === sec._sibKey) return drawSiblings();
  sec._sibKey = key;
  if (!body.email && !body.phone) { sec._siblings = []; return drawSiblings(); }
  const r = await call('POST', `/api/register/${encodeURIComponent(slug)}/siblings`, body).catch(() => ({ siblings: [] }));
  if (sec._sibKey !== key) return;
  sec._siblings = r.siblings || [];
  drawSiblings();
}
const onForm = (s) => [...document.querySelectorAll('.player')].some((p) => p._returning === s.kidId
  || (p.querySelector('[name=dob]').value === s.birthdate && p.querySelector('[name=first]').value.trim().toLowerCase() === s.firstName.toLowerCase()));
function drawSiblings() {
  // One family-level offer, right above "Add another player" — not tucked inside a card that may be collapsed.
  let box = $('sibOffer');
  if (!box) { box = document.createElement('div'); box.id = 'sibOffer'; box.setAttribute('aria-live', 'polite'); $('addPlayer').before(box); }
  const seen = new Set(), list = [];
  for (const sec of document.querySelectorAll('.player')) for (const x of sec._siblings || []) {
    if (seen.has(x.kidId) || onForm(x)) continue;
    seen.add(x.kidId); list.push({ ...x, of: sec.querySelector('[name=first]').value.trim() });
  }
  const open = list.filter((x) => !x.registered);
  // A pointer in each card that found them, since the offer can sit below a long card.
  for (const sec of document.querySelectorAll('.player')) {
    const mine = open.filter((x) => (sec._siblings || []).some((y) => y.kidId === x.kidId));
    sec.querySelector('.siblings').innerHTML = mine.length ? `<button type="button" class="sibjump" data-sibjump>+ ${mine.map((x) => esc(x.firstName)).join(' and ')} played too — add them in one tap ↓</button>` : '';
  }
  if (!list.length) { box.innerHTML = ''; return; }
  const of = [...new Set(list.map((x) => x.of))].join(' and ');
  const initials = (x) => esc(`${x.firstName[0] || ''}${x.lastName[0] || ''}`);
  box.innerHTML = `<section class="siboffer">
    <div class="sibhead"><div><p class="reyebrow">Same family</p>
      <h3>${open.length ? `Registering ${open.map((x) => esc(x.firstName)).join(' and ')} too?` : `${esc(of)}’s ${list.length === 1 ? 'brother or sister is' : 'brothers and sisters are'} already registered`}</h3>
      <p class="sub">${open.length ? `We found ${list.length === 1 ? 'a brother or sister' : 'brothers and sisters'} of ${esc(of)} who played in ${list[0].year}. Add them with one tap — we’ll fill in what we know.` : ''}</p></div>
      ${open.length > 1 ? `<button type="button" class="btn primary" data-addsib="*">Add all ${open.length}</button>` : ''}</div>
    <div class="sibcards">${list.map((x) => `<div class="sibcard ${x.registered ? 'done' : ''}">
      <span class="rcap" aria-hidden="true">${initials(x)}</span>
      <span class="rwho"><b>${esc(x.firstName)} ${esc(x.lastName)}</b><span>${x.division ? esc(x.division) : 'Played'}${x.team ? ` · ${esc(x.team)}` : ''} in ${x.year}</span></span>
      ${x.registered ? `<span class="sibreg">✓ Registered for ${C.campaign.year}</span>` : `<button type="button" class="btn ${open.length > 1 ? '' : 'primary'}" data-addsib="${esc(x.kidId)}">+ Add ${esc(x.firstName)}</button>`}</div>`).join('')}</div>
  </section>`;
}
const redrawSiblings = () => drawSiblings();
const isReturner = (sec) => !!sec._returning && sec._returning !== 'new';
function renderReturning(sec) {
  const was = isReturner(sec);
  drawReturning(sec);
  // No longer a confirmed returner (name changed): bring back the new-player questions.
  if (was !== isReturner(sec)) { renderPlayer(sec); renderSummary(); }
}
function drawReturning(sec) {
  const box = sec.querySelector('.returning'), ms = sec._matches || [];
  const prior = C.campaign.year - 1, first = sec.querySelector('[name=first]').value.trim() || 'this player';
  if (!ms.length) {
    sec._returning = '';
    box.innerHTML = sec._lookedUp && sec._lookedUp.split('|').every(Boolean) ? `<p class="note">New player — welcome! We didn’t find them on a ${prior} roster.</p>` : '';
    return;
  }
  const m = matchOf(sec);
  if (m) {
    const where = [m.division, m.team].filter(Boolean).map(esc).join(' · ');
    // One slim line: who we matched, and the way out. The name, birthdate and gender fields fold away
    // (applyIdState) so the questions still to answer are on screen.
    const dob = sec.querySelector('[name=dob]').value, g = genderOf(sec);
    const born = dob ? new Date(`${dob}T12:00:00Z`).toLocaleDateString('en-US', { month: 'numeric', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : '';
    box.innerHTML = `<div class="rconf" role="status"><span class="rcheck sm" aria-hidden="true">✓</span>
      <span class="rconf-tx"><b>Welcome back!</b> ${where ? `${where} in ${m.year}` : `Played in ${m.year}`}<span class="rconf-sub">${[born && `Born ${esc(born)}`, g && esc(g)].filter(Boolean).join(' · ')}${m.dobDiffers ? ' · we’ll update the birthdate on file' : ''}</span></span>
      <span class="rconf-acts"><button type="button" class="linkbtn" data-editid>${sec._editId ? 'Hide details' : 'Edit'}</button><button type="button" class="linkbtn" data-askret>Not ${esc(first)}?</button></span></div>`;
  } else if (sec._returning === 'new') {
    box.innerHTML = `<div class="rbanner" role="status"><div><b>New player — welcome!</b></div><button type="button" class="linkbtn" data-askret>Change</button></div>`;
  } else if (!sec._dismissed) {
    // Not answered yet: the dialog asks (now, or once they finish typing). Nothing in the card meanwhile.
    box.innerHTML = '';
  } else {
    // They closed the dialog without answering: keep the question in the card until they do.
    box.innerHTML = `<div class="rbanner ask"><span class="rq" aria-hidden="true">?</span>
      <div><b>${ms.length === 1 ? `Did ${esc(first)} play with us in ${prior}?` : `We found more than one ${esc(first)} from ${prior}`}</b><span>Returning players keep their spot — tell us so we can hold it.</span></div>
      <button type="button" class="btn primary" data-askret>Answer</button></div>`;
  }
}

/* The question, asked properly: a dialog as soon as we find them on last season's roster. */
function askReturning(sec) {
  const ms = sec._matches || [];
  if (!ms.length) return;
  const prior = C.campaign.year - 1, first = sec.querySelector('[name=first]').value.trim() || 'this player';
  let dlg = $('retDlg');
  if (!dlg) { dlg = document.createElement('dialog'); dlg.id = 'retDlg'; dlg.className = 'retdlg'; document.body.append(dlg); }
  const card = (m, asButton) => {
    const tag = asButton ? 'button' : 'div';
    return `<${tag} ${asButton ? `type="button" data-ans="${esc(m.id)}"` : ''} class="rcard">
      <span class="rcap" aria-hidden="true">${esc(m.name.split(' ').map((w) => w[0]).slice(0, 2).join(''))}</span>
      <span class="rwho"><b>${esc(m.name)}</b><span>${m.division ? esc(m.division) : `Played in ${m.year}`}</span></span>
      ${m.team ? `<span class="rteam">${esc(m.team)}</span>` : ''}<span class="ryear">${m.year}</span></${tag}>`;
  };
  const m0 = ms[0];
  let body;
  if (ms.length === 1 && m0.dobDiffers) {
    body = `<p class="reyebrow">Welcome back?</p><h2 id="retTitle">Did ${esc(first)} play with us in ${prior}?</h2>
      <p class="rlead">We have a <b>${esc(m0.name)}</b> from ${prior}, but with a different birthdate. If the birthdate you entered is right, choose Yes and we’ll fix our records.</p>
      <div class="ractions"><button type="button" class="btn primary big" data-ans="${esc(m0.id)}">Yes, same player</button>
      <button type="button" class="btn" data-checkdob>Let me check the birthdate</button>
      <button type="button" class="linkbtn" data-ans="new">No — this is a new player</button></div>`;
  } else if (ms.length === 1) {
    body = `<p class="reyebrow">Welcome back?</p><h2 id="retTitle">Is this ${esc(first)}?</h2>
      <p class="rlead">We found this player on our ${prior} rosters${m0.name.split(' ')[0].toLowerCase() !== first.toLowerCase() ? ` — listed as <b>${esc(m0.name.split(' ')[0])}</b>` : ''}.</p>${card(m0, false)}
      <p class="rnote">Say yes and they keep their returning spot — we’ll pick their division and skip the new-player questions.</p>
      <div class="ractions"><button type="button" class="btn primary big" data-ans="${esc(m0.id)}">Yes, that’s ${esc(first)}</button>
      <button type="button" class="btn" data-ans="new">No — a different player</button></div>`;
  } else {
    body = `<p class="reyebrow">Welcome back?</p><h2 id="retTitle">Which one is ${esc(first)}?</h2>
      <p class="rlead">We found more than one match on our ${prior} rosters. Tap your player.</p>
      <div class="rcards">${ms.map((m) => card(m, true)).join('')}</div>
      <div class="ractions"><button type="button" class="btn" data-ans="new">None of these — a new player</button></div>`;
  }
  dlg.setAttribute('aria-labelledby', 'retTitle');
  dlg.innerHTML = `<div class="dlg">${body}</div>`;
  let answered = false;
  dlg.onclick = (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.hasAttribute('data-checkdob')) { dlg.close(); sec.querySelector('[name=dob]').focus(); return; }
    if (b.dataset.ans) { answered = true; dlg.close(); answerReturning(sec, b.dataset.ans); }
  };
  // Closed without an answer (Esc): only now does the card show the question.
  dlg.onclose = () => { if (!answered && !sec._returning) { sec._dismissed = true; drawReturning(sec); } };
  if (!dlg.open) dlg.showModal();
  dlg.querySelector('.btn.primary, .rcard')?.focus();
}

/* Yes: take their program (the one holding their seat, else the one their age points to), drop the
   new-player questions, then put them on the first thing still needed and say what's left. */
function answerReturning(sec, value) {
  sec._returning = value;
  lookupAssist(sec);
  const m = matchOf(sec);
  renderPlayer(sec);
  if (m) {
    const want = m.seatOfferingId || m.suggestOfferingId;
    const radio = want && sec.querySelector(`[data-program][value="${CSS.escape(want)}"]`);
    if (radio) { radio.checked = true; renderPlayer(sec); }
  }
  drawReturning(sec);
  lookupSiblings(sec);
  redrawSiblings();
  renderSummary();
  const need = missing(sec);
  // We know their gender from a past registration: fill it in.
  if (m?.gender && !genderOf(sec)) { const g = sec.querySelector(`[data-gender][value="${m.gender}"]`); if (g) g.checked = true; renderSummary(); }
  // The "what's left" note under the banner; renderHead keeps it current as they fill things in.
  sec._showLeft = !!m;
  drawLeft(sec, need);
  // Bring the next thing to fill in onto the screen — the "Welcome back" note sits just under Gender,
  // so with Gender at the top of the screen they see both. (Focus alone doesn't scroll on phones.)
  setTimeout(() => goToNext(sec), 60);
}
/** Scroll to the next blank thing in a card (no red outline — they haven't done anything wrong). */
function goToNext(sec, next) {
  if (!sec.isConnected || $('retDlg')?.open) return;
  const blank = (el) => (el.type === 'radio' || el.type === 'checkbox') ? !sec.querySelector(`[name="${CSS.escape(el.name)}"]:checked`) : !String(el.value || '').trim();
  next ||= [...sec.querySelectorAll('[data-gender],[data-program],.pqs :is(input,select,textarea):is([required],[data-req])')].find((x) => !x.disabled && x.offsetParent && blank(x));
  // A confirmed returner's card is short now: put the whole card at the top so they see everything that's left.
  const target = sec.classList.contains('idok') ? sec : next ? next.closest('fieldset,label') || next : sec.querySelector('.returning');
  target?.scrollIntoView({ behavior: 'smooth', block: target === sec || next?.matches('[data-gender]') ? 'start' : 'center' });
  if (next && !next.matches('[type=text],textarea')) next.focus({ preventScroll: true }); // no surprise keyboard
}
// A returner with their division already picked: show just that one (Change shows the rest).
const foldDiv = (sec, ok, cur) => isReturner(sec) && !sec._allDiv && ok.length > 1 && ok.some((o) => o.id === cur);
function renderPlayer(sec) {
  const d = sec._saved || {};
  const dob = sec.querySelector('[name=dob]').value, age = leagueAge(dob);
  sec.querySelector('.agehint').textContent = age != null ? `League age ${age} for ${C.campaign.year}` : '';
  const first = sec.querySelector('[name=first]').value.trim();
  const ok = C.offerings.filter((o) => fits(o, age));
  const cur = sec.querySelector('[name=program]:checked')?.value || d.offeringId;
  const prog = sec.querySelector('.programs');
  prog.innerHTML = age == null ? '<p class="note">Enter a birthdate to see the divisions this player can join.</p>'
    : ok.length ? `<b style="font-size:.88rem">Division${foldDiv(sec, ok, cur) ? ' <button type="button" class="linkbtn" data-alldiv>Change</button>' : ''}</b>${ok.filter((o) => !foldDiv(sec, ok, cur) || o.id === cur).map((o) => `<label><input type="radio" name="program-${sec.dataset.pid}" data-program value="${esc(o.id)}" ${o.id === cur || ok.length === 1 ? 'checked' : ''}>
        <span><b>${esc(o.name)} ${shutFor(o, matchOf(sec)) ? '<span class="pill wait">Full</span>' : fullFor(o, matchOf(sec)) ? '<span class="pill wait">Waitlist</span>' : waitsFor(sec, o) ? '<span class="pill wait">Waitlist</span>' : o.left != null && !holdsSeat(sec, o) ? `<span class="pill wait">${o.left} left</span>` : ''}</b>${o.description ? `<span class="sub">${esc(o.description)}</span>` : ''}</span></label>`).join('')}`
      : `<p class="err-text">No ${C.campaign.year} division fits league age ${age}.</p>`;
  // Only one division showing and it's picked: a slim line, not a big option box.
  prog.classList.toggle('one', age != null && isReturner(sec) && prog.querySelectorAll('[data-program]').length === 1 && !!prog.querySelector('[data-program]:checked'));
  const offeringId = sec.querySelector('[data-program]:checked')?.value;
  const offering = C.offerings.find((o) => o.id === offeringId);
  // Say it plainly the moment we know: full, but they can still sign up and pay nothing today.
  const shut = offering && shutFor(offering, matchOf(sec));
  if (shut) prog.insertAdjacentHTML('beforeend', `<div class="warnbox waitnote" role="alert"><b>${esc(offering.name)} is full for ${C.campaign.year}.</b>
    We’re not taking more registrations for it right now. Please contact the league if you have questions.</div>`);
  const waits = offering && !shut && waitsFor(sec, offering) && !(sec._matches?.length && !sec._returning);
  if (waits) prog.insertAdjacentHTML('beforeend', `<div class="warnbox waitnote" role="status">${lineNote(sec, offering, first || 'this player')}</div>`);
  // Getting tight: say so while there's still a seat, so nobody is surprised by the line.
  else if (offering && !shut && offering.left != null && !holdsSeat(sec, offering) && !(sec._matches?.length && !sec._returning)) {
    const n = offering.left - newAhead(sec, offering), F = esc(first || 'this player');
    prog.insertAdjacentHTML('beforeend', `<div class="warnbox waitnote" role="status"><b>${esc(offering.name)} is filling up — ${n === 1 ? 'one spot is' : `${n} spots are`} left for new players.</b>
      The rest are held for returning players. If ${n === 1 ? 'it’s' : 'they’re'} taken before you finish, ${F} joins the waiting line instead${lineCard() ? ' and nothing is charged unless they get in' : ''}.</div>`);
  }
  // Items
  const its = offering ? C.items.filter((i) => applies(i, offering.id)) : [];
  const qty = (i) => { const el = sec.querySelector(`[data-item="${i.id}"]`); return el ? (el.type === 'checkbox' ? (el.checked ? 1 : 0) : +el.value) : (d.items?.[i.id] ?? 0); };
  const prevQ = Object.fromEntries(its.map((i) => [i.id, qty(i)]));
  // Required fees need no answer: one line. The add-ons they can choose get a row each.
  const req = its.filter((i) => i.required), opt = its.filter((i) => !i.required);
  sec.querySelector('.items').innerHTML = its.length ? `<b style="font-size:.88rem">Fees &amp; add-ons${waits && !C.campaign.lineDeposit ? ' <span class="sub">(charged only if a spot opens up)</span>' : ''}</b>`
    + (sec._assist ? `<div class="warnbox assistnote" role="status"><b>Fayette County assistance — approved.</b> We have ${esc(first || 'this player')} marked as approved for the county’s assistance program, so the registration fee is covered.${req.some((i) => i.assist_pays) ? ` You pay only the ${req.filter((i) => i.assist_pays).map((i) => `${esc(i.name)} fee (${money(i.price_cents)})`).join(' and ')}.` : ''}</div>` : '')
    + (req.length ? `<div class="itemrow reqrow"><div><span class="sub">Included:</span> ${req.map((i) => covered(sec, i) ? `<s>${esc(i.name)} <span class="sub">${money(i.price_cents)}</span></s> <span class="sub">covered</span>` : `${esc(i.name)} <span class="sub">${money(i.price_cents)}</span>`).join('<span class="dotsep">·</span>')}</div><span class="price">${money(req.reduce((a, i) => a + (covered(sec, i) ? 0 : i.price_cents), 0))}</span></div>` : '')
    + opt.map((i) => `<div class="itemrow"><div><b>${esc(i.name)}</b>${i.required ? ' <span class="sub">required</span>' : ''}${i.description ? `<div class="sub">${esc(i.description)}</div>` : ''}</div>
      <div class="row" style="flex-wrap:nowrap">${i.required ? '<span class="sub">×1</span>' : i.max_qty > 1
        ? `<select data-item="${esc(i.id)}" aria-label="${esc(i.name)} quantity">${Array.from({ length: i.max_qty + 1 }, (_, n) => `<option ${prevQ[i.id] === n ? 'selected' : ''}>${n}</option>`).join('')}</select>`
        : `<input type="checkbox" data-item="${esc(i.id)}" aria-label="Add ${esc(i.name)}" ${prevQ[i.id] ? 'checked' : ''}>`}<span class="price">${money(i.price_cents)}${i.max_qty > 1 ? ' each' : ''}</span></div></div>`).join('') : '';
  // Player questions
  // A confirmed returner skips the questions only new players are asked (experience, last team).
  const qs = offering ? C.questions.filter((q) => q.scope === 'player' && applies(q, offering.id) && !(q.new_only && isReturner(sec))) : [];
  const prevA = Object.fromEntries(qs.map((q) => [q.id, readQuestion(sec, q, `pq-${sec.dataset.pid}-${q.id}`) ?? d.answers?.[q.id]]));
  sec.querySelector('.pqs').innerHTML = tryoutHtml(sec, offering, d) + qs.map((q) => questionHtml(q, `pq-${sec.dataset.pid}-${q.id}`, prevA[q.id])).join('');
  sec._saved = null;
}
/* Majors tryouts depend on where the player stands.
   9-Year-Old League: try out for Majors or not.
   Major/Minor: back on a Majors team → nothing to do. Back on a Minors team → stay on it (no tryout), or try out
   and go back to it if not drafted. Moving up from the 9s → tryouts required; Majors and Minors, or Minors only.
   New to the league → tryouts required, nothing to choose. */
const groupCaseOf = (sec, offering) => (offering?.tryout === 'group' ? matchOf(sec)?.groupCase ?? null : null);
const asksTryout = (sec, offering) => !!offering && (offering.tryout === 'playup' || ['minors', 'rising'].includes(groupCaseOf(sec, offering)));
function readTryout(sec) { const v = sec.querySelector(`[name=tryout-${sec.dataset.pid}]:checked`)?.value; return v ? v === 'yes' : undefined; }
function tryoutHtml(sec, offering, d) {
  if (!offering?.tryout) return '';
  const m = matchOf(sec), v = readTryout(sec) ?? d.tryout, name = `tryout-${sec.dataset.pid}`;
  const first = esc(sec.querySelector('[name=first]').value.trim() || 'this player');
  const star = ' <span aria-hidden="true" style="color:var(--stitch)">*</span>';
  const opt = (val, label, sub) => `<label><input type="radio" name="${name}" value="${val}" required ${v === (val === 'yes') ? 'checked' : ''}> <span>${label}<span class="sub">${sub}</span></span></label>`;
  const info = (title, text) => `<div class="tryinfo"><b>${title}</b><span>${text}</span></div>`;
  if (offering.tryout === 'playup') return info(`${first} is in the ${esc(offering.name)}`, `That’s certain, whatever you choose below. Every 9-year-old goes to the same tryout. Being drafted to a Majors team is optional — and a player who is drafted plays on both teams.`)
    + `<fieldset class="choice tryq"><legend>Should ${first} be considered for the Majors draft?${star}</legend>
    ${opt('yes', 'Yes — consider them for Majors too', `If a Majors team drafts them, they play Majors and the ${esc(offering.name)}. If not, they play in the ${esc(offering.name)}.`)}
    ${opt('no', `No — ${esc(offering.name)} only`, `They play in the ${esc(offering.name)}.`)}</fieldset>`;
  const gc = groupCaseOf(sec, offering), ages = offering.min_age != null ? `${offering.min_age}–${offering.max_age}` : '';
  if (gc === 'majors') return `<p class="trynote">✓ Back on ${m?.team ? `the ${esc(m.team)}` : 'their Majors team'} — no tryout needed.</p>`;
  if (gc === 'minors') {
    const team = m?.tryoutTeam ? `the ${esc(m.tryoutTeam)}` : 'their Minors team';
    return `<fieldset class="choice tryq"><legend>Does ${first} want to try out for Majors?${star}</legend>
      ${opt('no', `No — stay with ${team} in Minors`, 'No tryout needed.')}
      ${opt('yes', 'Yes — try out for Majors', `If not drafted to a Majors team, ${first} goes back to ${team}.`)}</fieldset>`;
  }
  if (gc === 'rising') return info('Tryouts required', `Players moving up from the 9-Year-Old League go to tryouts${ages ? ` for ages ${ages}` : ''}.`)
    + `<fieldset class="choice tryq"><legend>Which teams should ${first} be considered for?${star}</legend>
      ${opt('yes', 'Majors and Minors', 'Eligible for the Majors draft; if not picked, they go into the Minors draft.')}
      ${opt('no', 'Minors only', 'They go straight into the Minors draft.')}</fieldset>`;
  return info('Tryouts required', `New players${ages ? ` ages ${ages}` : ''} go to tryouts. The draft places each player on a Majors or Minors team.`);
}
const genderOf = (sec) => sec.querySelector('[data-gender]:checked')?.value || '';
function readPlayer(sec) {
  const offeringId = sec.querySelector('[data-program]:checked')?.value || '';
  const items = {}, answers = {};
  sec.querySelectorAll('[data-item]').forEach((el) => (items[el.dataset.item] = el.type === 'checkbox' ? (el.checked ? 1 : 0) : +el.value));
  for (const q of C.questions.filter((q) => q.scope === 'player')) { const v = readQuestion(sec, q, `pq-${sec.dataset.pid}-${q.id}`); if (v !== undefined) answers[q.id] = v; }
  return { firstName: sec.querySelector('[name=first]').value.trim(), lastName: sec.querySelector('[name=last]').value.trim(), birthdate: sec.querySelector('[name=dob]').value,
    gender: genderOf(sec), offeringId, items, answers, returning: sec._returning || undefined,
    tryout: asksTryout(sec, C.offerings.find((o) => o.id === offeringId)) ? readTryout(sec) : undefined };
}
function readForm() {
  const f = $('form'), v = (n) => f.elements[n].value.trim();
  const answers = {};
  for (const q of C.questions.filter((q) => q.scope === 'family')) { const a = readQuestion($('familyQs'), q, `fq-${q.id}`); if (a !== undefined) answers[q.id] = a; }
  return {
    guardian: { firstName: v('gFirst'), lastName: v('gLast'), email: v('gEmail'), phone: v('gPhone'), address: v('gAddress'), city: v('gCity'), state: v('gState'), zip: v('gZip') },
    answers, players: [...document.querySelectorAll('.player')].map(readPlayer), plan: payPlan, payDay: payPlan ? dayFor() ?? undefined : undefined, planKind: payPlan && C.plan?.downCents ? planKind : undefined,
    newAck: !$('newNote').hidden && !!$('newAck')?.checked,
  };
}

/* ---------- player cards: one open at a time, the rest a one-line summary ---------- */
const cards = () => [...document.querySelectorAll('.player')];
function openCard(sec) {
  for (const p of cards()) {
    const on = p === sec;
    p.classList.toggle('open', on);
    p.querySelector('.phead').setAttribute('aria-expanded', String(on));
  }
}
/** What this player still needs before checkout (the server checks again; this is for the card's status). */
function missing(sec) {
  const p = readPlayer(sec), o = C.offerings.find((x) => x.id === p.offeringId), out = [];
  if (!p.firstName || !p.lastName) out.push('name');
  if (!p.birthdate) out.push('birthdate');
  if (!p.gender) out.push('gender');
  if (sec._matches?.length && !sec._returning) out.push(`whether they played in ${C.campaign.year - 1}`);
  if (!o) { if (p.birthdate) out.push('division'); return out; }
  if (shutFor(o, matchOf(sec))) out.push(`a division with room (${o.name} is full)`);
  if (asksTryout(sec, o) && p.tryout === undefined) out.push(groupCaseOf(sec, o) === 'rising' ? 'Majors or Minors only' : o.tryout === 'playup' ? 'whether to consider them for Majors' : 'the Majors tryout question');
  for (const q of C.questions.filter((q) => q.scope === 'player' && q.required && applies(q, o.id) && !(q.new_only && isReturner(sec)))) {
    const v = p.answers[q.id];
    if (v === undefined || v === '' || v === false || (Array.isArray(v) && !v.length)) out.push(q.label.toLowerCase().replace(/[?:]$/, ''));
  }
  return out;
}
/* The waiting line: when every seat is spoken for by returning players, new families wait in line — with a card
   saved when the league asks for one, charged only if they get in. */
const lineCard = () => !!C.campaign.lineCard;
/* Returners-only window: anyone who isn't a confirmed returning player joins the line until it opens to everyone. */
const holdsSeat = (sec, o) => matchOf(sec)?.seatOfferingId === o.id;
/** New players on this form ahead of this one for the same division (each takes one of the few seats left). */
function newAhead(sec, o) {
  let n = 0;
  for (const s of cards()) {
    if (s === sec) break;
    if (s.querySelector('[data-program]:checked')?.value === o.id && !holdsSeat(s, o)) n++;
  }
  return n;
}
/** In line: the division is spoken for, or earlier players on this form take the last seats left. */
const waitsFor = (sec, o) => fullFor(o, matchOf(sec)) || (o.left != null && !holdsSeat(sec, o) && newAhead(sec, o) >= o.left);
/** This player's place in line: everyone already waiting, plus any earlier player on this form waiting for the same division. */
function linePos(sec, o) {
  if (!o.line) return null;
  let mine = 0;
  for (const s of cards()) {
    if (s === sec) break;
    const id = s.querySelector('[data-program]:checked')?.value;
    if (id === o.id && waitsFor(s, o)) mine++;
  }
  return o.line.ahead + mine + 1;
}
function lineNote(sec, o, first) {
  const pos = linePos(sec, o), F = esc(first.charAt(0).toUpperCase() + first.slice(1));
  const head = pos ? `<b>${F} will join the ${esc(o.name)} waitlist at #${pos}.</b>` : `<b>${F} will join the ${esc(o.name)} waitlist.</b>`;
  if (C.campaign.lineDeposit) return `${head} Your payment today holds ${F}’s place in line${C.plan?.downCents ? ` — just ${money(C.plan.downCents)} is enough, or pay more if you like` : ''}. If we’re unable to place ${F}, we’ll refund you in full.`;
  if (!lineCard()) return `${head}${C.campaign.lineMessage && !C.campaign.newNotice ? `<span class="linemsg">${esc(C.campaign.lineMessage)}</span>` : ''} Families are added in the order they register, and nothing is charged today. If a spot opens, we’ll email you a link to pay and claim it.`;
  // The waitlist note (shown above the pay button) says it all when the league has written one.
  const msg = C.campaign.lineMessage && !C.campaign.newNotice ? `<span class="linemsg">${esc(C.campaign.lineMessage)}</span>` : '';
  const charge = `Save your card today — it’s charged only when ${F} gets in, and we’ll email you when that happens.`;
  if (pos && pos <= o.line.likely) return `${head}${msg} We anticipate having room for ${F}. ${charge}`;
  if (pos) return `${head}${msg} We’re working to make room for as many players as we can, and we’ll hold ${F}’s place. Nothing is charged unless ${F} gets in.`;
  return `${head}${msg} ${charge}`;
}
function playerCost(sec, p) {
  const o = C.offerings.find((x) => x.id === p.offeringId);
  if (!o) return { o: null, lines: [], total: 0, waits: false };
  if (shutFor(o, matchOf(sec))) return { o, lines: [], total: 0, waits: false, shut: true };
  const lines = [];
  for (const i of C.items.filter((i) => applies(i, o.id))) {
    const q = i.required ? 1 : p.items[i.id] || 0;
    if (q) lines.push(covered(sec, i) ? { name: `${i.name} — covered by assistance`, cents: 0 } : { name: i.name + (q > 1 ? ` ×${q}` : ''), cents: q * i.price_cents });
  }
  const sum = lines.reduce((t, l) => t + l.cents, 0);
  // On the waitlist with a deposit: they pay today (at least the plan minimum) to hold their place.
  if (waitsFor(sec, o) && C.campaign.lineDeposit) return { o, lines, total: sum, waits: true, deposit: true, pos: linePos(sec, o) };
  // In line: nothing today; with a card saved, this is what's charged if they get in.
  if (waitsFor(sec, o)) return lineCard() ? { o, lines, total: 0, later: sum, waits: true, pos: linePos(sec, o) } : { o, lines: [], total: 0, waits: true, pos: linePos(sec, o) };
  return { o, lines, total: sum, waits: false };
}
/* A confirmed returner: we already know who they are, so fold the name / birthdate / gender fields away
   (gender stays until it's picked) and let the fees and questions come up the screen. "Edit" brings them back. */
function applyIdState(sec) {
  const folded = isReturner(sec) && !!matchOf(sec) && !sec._editId;
  sec.classList.toggle('idok', folded);
  const fields = sec.querySelector('.fields');
  for (const el of fields.children) el.hidden = folded && !(el.classList.contains('gfield') && !genderOf(sec));
  fields.hidden = folded && [...fields.children].every((el) => el.hidden);
}
/* After a "Yes": what this returner still needs, kept live, gone once they're done. */
function drawLeft(sec, need) {
  let el = sec.querySelector('.returning .rleft');
  if (!sec._showLeft || !isReturner(sec) || !need.length) { el?.remove(); return; }
  if (!el) {
    const banner = sec.querySelector('.returning .rbanner, .returning .rconf');
    if (!banner) return;
    el = document.createElement('p'); el.className = 'rleft'; banner.after(el);
  }
  el.textContent = `Just ${need.length === 1 ? 'one thing' : 'a few things'} left for ${sec.querySelector('[name=first]').value.trim()}: ${need.join(', ')}.`;
}
/* "Done" with something left: take them to the first unanswered field and point at it. */
function showMissing(sec) {
  document.querySelectorAll('.reg .missing').forEach((x) => x.classList.remove('missing'));
  const blank = (el) => el.type === 'radio' || el.type === 'checkbox'
    ? !sec.querySelector(`[name="${CSS.escape(el.name)}"]:checked`)
    : el.type === 'email' ? !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(el.value.trim()) : !String(el.value || '').trim();
  const el = [...sec.querySelectorAll(':is(input,select,textarea):is([required],[data-req]),[data-gender]')].find((x) => !x.disabled && x.offsetParent && blank(x));
  if (!el) return null;
  const box = el.closest('fieldset') || el.closest('label') || el;
  box.classList.add('missing');
  box.scrollIntoView({ behavior: 'smooth', block: 'center' });
  el.focus({ preventScroll: true });
  const clear = () => { box.classList.remove('missing'); box.removeEventListener('change', clear); box.removeEventListener('input', clear); };
  box.addEventListener('change', clear); box.addEventListener('input', clear);
  return el;
}
/* Register tapped with something left: go to the first thing missing — parent, then each player, then the
   family questions — open it, outline it, and say what else is left. */
function goToMissing() {
  const parent = document.querySelector('.regsec.guardian');
  const g = showMissing(parent);
  const left = [];
  if (g) left.push('your contact details');
  for (const sec of cards()) if (sec._need?.length) left.push(`${sec.querySelector('[name=first]').value.trim() || 'a player'}: ${sec._need.join(', ')}`);
  const famBox = $('familySec');
  const famBlank = !famBox.hidden && [...famBox.querySelectorAll('[data-req]')].some((el) => (el.type === 'radio' || el.type === 'checkbox') ? !famBox.querySelector(`[name="${CSS.escape(el.name)}"]:checked`) : !el.value.trim());
  if (famBlank) left.push('the questions under “Your family”');
  if (!left.length) return false;
  $('err').textContent = `Almost there — still needed: ${left.join('; ')}.`;
  if (g) return true;
  const sec = cards().find((s) => s._need?.length);
  if (sec) {
    openCard(sec);
    sec.querySelector('.pmissing').textContent = `Still needed: ${sec._need.join(', ')}.`;
    if (sec._matches?.length && !sec._returning) { askReturning(sec); return true; }
    if (!showMissing(sec)) sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return true;
  }
  showMissing(famBox);
  return true;
}
function renderHead(sec, n, p, cost) {
  const age = leagueAge(p.birthdate), m = matchOf(sec), need = missing(sec);
  sec.querySelector('.pnum').textContent = n + 1;
  sec.querySelector('.ptitle').textContent = `${p.firstName} ${p.lastName}`.trim() || 'New player';
  const bits = [];
  if (age != null) bits.push(`Age ${age}`);
  if (cost.o) bits.push(esc(cost.o.name));
  if (m) bits.push(m.team ? `Returning · ${esc(m.team)}` : 'Returning');
  else if (sec._returning === 'new' || (Array.isArray(sec._matches) && !sec._matches.length && p.birthdate)) bits.push('New player');
  sec.querySelector('.pmeta').innerHTML = bits.join('<span class="dotsep">·</span>');
  sec.querySelector('.pstate').innerHTML = cost.shut ? '<span class="tag need">Full</span>' : cost.waits ? `<span class="tag wait">${cost.pos ? `#${cost.pos} in line` : 'In line'}</span>`
    : need.length ? '<span class="tag need">Needs info</span>' : '<span class="tag ok">Ready</span>';
  sec.querySelector('.pamt').textContent = cost.o ? money(cost.later ?? cost.total) : '';
  sec._need = need;
  applyIdState(sec);
  drawLeft(sec, need);
  if (!need.length) sec.querySelector('.pmissing').textContent = '';
}

/* ---------- payment plan: the same schedule the server makes (it checks again at checkout) ---------- */
const dUtc = (d) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10));
const dIso = (t) => new Date(t).toISOString().slice(0, 10);
const addDaysIso = (d, n) => dIso(dUtc(d) + n * 864e5);
function addMonthsIso(d, n, dom) {
  const y = +d.slice(0, 4), m = +d.slice(5, 7) - 1 + n, day = dom ?? +d.slice(8, 10), last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return dIso(Date.UTC(y, m, Math.min(day, last)));
}
/* Down-payment plans (src/lib/plans.ts downSchedule): at least downCents today, then monthly on their
   day until the final date — earlier sign-ups get more payments; none fit = one payment on the final date. */
function downSchedule(total) {
  const p = C.plan, down = downFor(), max = Math.max(1, (p.installments || 13) - 1);
  if (!down || total <= down) return null;
  const day = dayFor(), dates = [];
  if (day) for (let k = 1; dates.length < max; k++) { const d = addMonthsIso(p.today, k, day); if (d > p.finalDate) break; dates.push(d); }
  if (!dates.length) { if (Math.round((dUtc(p.finalDate) - dUtc(p.today)) / 864e5) < 7) return null; dates.push(p.finalDate); }
  const rest = total - down, base = Math.floor(rest / dates.length);
  return [{ due: p.today, cents: down }, ...dates.map((due, i) => ({ due, cents: base + (i === 0 ? rest - base * dates.length : 0) }))];
}
/** The least they can pay today on the minimum plan: the per-player amount × players charged today (3 kids × $50 = $150). */
const downFor = () => lastDown || (C.plan?.downCents || 0) * Math.max(1, lastPayers);
let lastPayers = 1, lastDown = 0, lastLocked = 0;
/* A returner the league lets keep the starting minimum (families registering late on assistance). */
const downOf = (sec) => (isReturner(sec) && matchOf(sec)?.downCents) || C.plan?.downCents || 0;
/* The suggested plan (src/lib/plans.ts thirdsSchedule): a third today, two more a month apart on their day;
   if two months don't fit, spaced evenly to the final date (the server's planSchedule with 3 payments). */
function thirdsSchedule(total) {
  const p = C.plan, day = dayFor();
  const dates = day ? [1, 2].map((k) => addMonthsIso(p.today, k, day)).filter((d) => d <= p.finalDate) : [];
  if (dates.length === 2) { const base = Math.floor(total / 3); return [{ due: p.today, cents: total - 2 * base }, ...dates.map((due) => ({ due, cents: base }))]; }
  return evenSchedule(total, 3);
}
function evenSchedule(total, n) {
  const p = C.plan, start = p.today, span = Math.round((dUtc(p.finalDate) - dUtc(start)) / 864e5);
  if (span < 7 * (n - 1)) return null;
  const base = Math.floor(total / n), monthly = addMonthsIso(start, n - 1) <= p.finalDate;
  return Array.from({ length: n }, (_, k) => ({ due: k === 0 ? start : monthly ? addMonthsIso(start, k) : dIso(dUtc(start) + Math.round((span * k) / (n - 1)) * 864e5), cents: k === 0 ? total - base * (n - 1) : base }));
}
function planSchedule(total) {
  const p = C.plan;
  if (!p || total <= 0 || total < (p.minCents || 0)) return null;
  if (p.downCents) {
    const t = thirdsSchedule(total), d = downSchedule(total);
    if (!t && planKind === 'thirds' && d) planKind = 'down'; // too late for 3 payments: only the minimum plan is left
    return planKind === 'down' ? d : t;
  }
  const n = p.installments, start = p.today, span = Math.round((dUtc(p.finalDate) - dUtc(start)) / 864e5);
  if (span < 7 * (n - 1)) return null;
  const base = Math.floor(total / n), first = total - base * (n - 1), monthly = addMonthsIso(start, n - 1) <= p.finalDate;
  const out = [{ due: start, cents: first }];
  // The family's day of the month for payments 2 onward (only when the plan is monthly).
  const day = dayFor();
  if (day && monthly) { for (let k = 1; k < n; k++) out.push({ due: addMonthsIso(start, k, day), cents: base }); return out; }
  for (let k = 1; k < n; k++) out.push({ due: monthly ? addMonthsIso(start, k) : dIso(dUtc(start) + Math.round((span * k) / (n - 1)) * 864e5), cents: base });
  return out;
}
/** The payment day in effect: theirs if it still fits, else today's day of the month (or the latest that fits). */
function dayFor() {
  const days = C.plan?.payDays || [];
  if (!days.length) return null;
  if (payDay && days.includes(payDay)) return payDay;
  if (C.plan.payDay && days.includes(C.plan.payDay)) return C.plan.payDay;
  const t = +C.plan.today.slice(8, 10);
  return days.includes(t) ? t : days[days.length - 1];
}
const ordinal = (n) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th'}`;
const shortDate = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

/* ---------- summary ---------- */
function renderSummary() {
  const data = readForm(), secs = cards();
  let total = 0, waiting = 0, later = 0, payers = 0, deposits = 0, down = 0, locked = 0;
  const blocks = [], names = [];
  data.players.forEach((p, n) => {
    const sec = secs[n], cost = playerCost(sec, p);
    renderHead(sec, n, p, cost);
    const name = `${p.firstName} ${p.lastName}`.trim() || `Player ${n + 1}`;
    names.push(p.firstName || `Player ${n + 1}`);
    total += cost.total;
    if (cost.total > 0 && (!cost.waits || cost.deposit)) { payers++; down += Math.min(downOf(sec), cost.total); if (isReturner(sec) && matchOf(sec)?.downCents) locked++; }
    if (cost.deposit) deposits++;
    later += cost.later || 0;
    if (cost.waits && !cost.deposit) waiting++;
    blocks.push(`<li class="sumplayer"><button type="button" class="sumname" data-open="${n}"><b>${esc(name)}</b><span>${cost.o ? (cost.waits && !cost.deposit ? (cost.later ? money(cost.later) : '$0') : money(cost.total)) : '—'}</span></button>
      <div class="sub">${cost.o ? esc(cost.o.name) : 'Pick a division'}${cost.waits ? ` · <span class="pill wait">${cost.pos ? `#${cost.pos} in line` : 'in line'}</span>` : ''}${sec._need?.length && !cost.waits ? ' · <span class="needtxt">needs info</span>' : ''}</div>
      ${cost.lines.length ? `<ul class="sumlines">${cost.lines.map((l) => `<li><span>${esc(l.name)}</span><span>${money(l.cents)}</span></li>`).join('')}</ul>` : ''}</li>`);
  });
  const count = data.players.length;
  renderNewNote(secs, data);
  $('summary').innerHTML = `<ul class="sumlist">${blocks.join('')}</ul>
    <div class="sumtotal"><span id="sumTotalLabel">Total today</span><span>${money(total)}</span></div>
    <div class="sumtotal sumdue" id="sumDue" hidden></div>
    ${later ? `<div class="sumtotal sumlater"><span>Charged only if they get in</span><span>${money(later)}</span></div>
      <p class="note">Players in line aren’t registered yet. We let families in, in line order, as returning players finish registering — then we charge the card you save today and email you.</p>`
      : waiting ? `<p class="note">Players in line aren’t charged. If a spot opens, we’ll email you a link to pay for it.</p>` : ''}`;
  $('sumCount').textContent = `${count} player${count === 1 ? '' : 's'}`;
  // Pay in full, or split it (when the league offers a plan for this total).
  lastPayers = payers; lastDown = down; lastLocked = locked;
  // Joining the waitlist: suggest just the minimum today (they can pay more). Only the first time, so their own choice sticks.
  if (deposits && C.plan?.downCents && !depositDefaulted) { depositDefaulted = true; payPlan = true; planKind = 'down'; }
  const sched = planSchedule(total);
  if (!sched) payPlan = false;
  $('payChoice').hidden = !sched;
  if (sched) {
    const rest = sched.slice(1), same = rest.every((x) => x.cents === rest[0].cents);
    const dp = C.plan.downCents;
    // Down-payment campaigns: pay in full is the main path; the plan is a quiet "pay over time" link.
    // Inside it, 3 payments is the suggestion and "just the minimum today" the smaller alternative.
    const fin = shortDate(C.plan.finalDate);
    const th = dp ? thirdsSchedule(total) : null, dn = dp ? downSchedule(total) : null;
    const when = (xs) => xs.map((x) => `${money(x.cents)} ${shortDate(x.due)}`).join(' · ');
    const next = lastLocked && lastLocked === payers ? null : C.plan.downNext;
    const html = dp ? (!payPlan
      ? `<p class="planoffer"><button type="button" class="linkbtn" data-plan="open">Prefer to pay over time?</button> <span class="sub">${th ? `3 interest-free payments of about ${money(th[1].cents)}` : `Start with ${money(dn[0].cents)} today`}, paid off by ${fin}.</span></p>`
      : `<legend>Payment plan <span class="sub">· no interest, no fees · paid off by ${fin}</span></legend>
      ${th ? `<label><input type="radio" name="plankind" value="thirds" ${planKind === 'thirds' ? 'checked' : ''}> <span><b>3 payments of ${money(th[1].cents)}</b>${th[0].cents !== th[1].cents ? ` <span class="sub">(${money(th[0].cents)} today)</span>` : ''}<span class="sub">${when(th)}</span></span></label>` : ''}
      ${dn ? `<label class="planalt"><input type="radio" name="plankind" value="down" ${planKind === 'down' || !th ? 'checked' : ''}> <span>${th ? 'Or ' : ''}just <b>${money(dn[0].cents)} today</b>${payers > 1 ? ` (${lastDown === dp * payers ? `${money(dp)} per player` : 'your players’ minimums'})` : ''}, then ${dn.length - 1 === 1 ? `${money(dn[1].cents)} on ${shortDate(dn[1].due)}` : `${dn.length - 1} monthly payments of about ${money(dn.at(-1).cents)}`}<span class="sub">${dn.length > 2 ? when(dn.slice(1)) : ''}${next ? `${dn.length > 2 ? ' · ' : ''}Register by ${shortDate(addDaysIso(next.from, -1))} — after that it’s ${money(next.cents)} per player today.` : ''}</span></span></label>` : ''}
      ${C.plan.payDays?.length ? `<label class="payday"><span>Charge my payments on the</span><select id="payDay" aria-label="Day of the month for the later payments">${C.plan.payDays.map((d) => `<option value="${d}" ${d === dayFor() ? 'selected' : ''}>${ordinal(d)}</option>`).join('')}</select><span>of each month</span></label>` : ''}
      <p class="note">Charged automatically to the card you use today; we’ll email a reminder before each payment. <button type="button" class="linkbtn" data-plan="close">Pay in full instead</button></p>`)
      : `<legend>How would you like to pay?</legend>
      <label><input type="radio" name="payplan" value="full" ${payPlan ? '' : 'checked'}> <span><b>Pay in full — ${money(total)}</b></span></label>
      <label><input type="radio" name="payplan" value="plan" ${payPlan ? 'checked' : ''}> <span><b>${sched.length} payments of ${same ? money(rest[0].cents) : 'about ' + money(rest[0].cents)}</b> — no interest, no fees
        <span class="sub">${money(sched[0].cents)} today, then ${rest.map((x) => `${money(x.cents)} on ${shortDate(x.due)}`).join(', ')}. Charged automatically to the card you use today; we’ll email a reminder before each one.</span></span></label>
      ${payPlan && C.plan.payDays?.length ? `<label class="payday"><span>Charge the later payments on the</span><select id="payDay" aria-label="Day of the month for payments 2 to ${sched.length}">${C.plan.payDays.map((d) => `<option value="${d}" ${d === dayFor() ? 'selected' : ''}>${ordinal(d)}</option>`).join('')}</select><span>of each month</span></label>` : ''}`;
    if ($('payChoice').dataset.html !== html) { $('payChoice').innerHTML = html; $('payChoice').dataset.html = html; } // don't rebuild under a click
  }
  const now = payPlan && sched ? sched[0].cents : total;
  $('sumTotalLabel').textContent = payPlan && sched ? 'Total' : 'Total today';
  $('sumDue').hidden = !(payPlan && sched);
  if (payPlan && sched) $('sumDue').innerHTML = `<span>${C.plan.downCents ? 'Due today' : `Due today (payment 1 of ${sched.length})`}</span><span>${money(now)}</span>`;
  $('submit').textContent = total > 0 ? `Continue to payment — ${money(now)}${payPlan && sched ? ' today' : ''}` : later ? 'Save my card & join the line' : waiting ? 'Join the line' : 'Register';
  $('payNote').hidden = !(total > 0 || later);
  $('payNote').textContent = total > 0 ? `You'll pay securely on Stripe's checkout page. Nothing is charged until you finish there.${later ? ' Your card is saved for the players in line, charged only if they get in.' : ''}`
    : later ? `You'll add your card on Stripe's secure page. Nothing is charged today.` : '';
  $('regbarText').innerHTML = `<b>${count} player${count === 1 ? '' : 's'}</b><span class="sub">${esc(names.join(', '))}</span>`;
  $('regbarTotal').textContent = payPlan && sched ? `${money(now)} today` : !total && later ? `$0 today` : money(total);
  try { localStorage.setItem(DRAFT, JSON.stringify(data)); } catch { /* private mode */ }
}

/* ---------- the waitlist: a family whose player will join it reads how that works before saving a card ---------- */
function noteHtml(text) {
  return text.split(/\n\s*\n/).map((para) => {
    const lines = para.split('\n').map((l) => l.trim()).filter(Boolean);
    const bullets = lines.filter((l) => /^[-•]\s/.test(l)), head = lines.filter((l) => !/^[-•]\s/.test(l));
    return (head.length ? `<p>${head.map(esc).join('<br>')}</p>` : '') + (bullets.length ? `<ul>${bullets.map((l) => `<li>${esc(l.replace(/^[-•]\s+/, ''))}</li>`).join('')}</ul>` : '');
  }).join('');
}
function renderNewNote(secs, data) {
  const box = $('newNote'), text = C.campaign.newNotice || '';
  // Only players who'll actually join the waitlist when this registration goes through.
  const who = text ? data.players.map((p, n) => ({ p, cost: playerCost(secs[n], p) })).filter((x) => x.cost.o && x.cost.waits).map((x) => x.p.firstName || 'your player') : [];
  box.hidden = !who.length;
  if (!who.length) return;
  const names = who.length === 1 ? who[0] : `${who.slice(0, -1).join(', ')} and ${who.at(-1)}`;
  const html = `<h3>Please read: joining the waitlist</h3>${noteHtml(text)}
    <label class="newack"><input type="checkbox" id="newAck"> <span>I understand that ${esc(names)} will be on the waitlist, and registered only if a spot opens.</span></label>`;
  if (box.dataset.html !== html) { const was = !!$('newAck')?.checked; box.innerHTML = html; box.dataset.html = html; $('newAck').checked = was; }
}

/* ---------- boot ---------- */
const PSTATUS = {
  registered: 'registered',
  waitlisted: 'in line — nothing charged. We’ll email you if a spot opens.',
  offered: 'a spot is open for this player!',
  expired: 'the offer to claim a spot has expired. Please contact the league.',
  cancelled: 'not registered',
  held: 'waiting for your card to be saved.',
  onhold: 'on the waitlist — your payment holds their place. If we’re unable to place them, we’ll refund you in full.',
};
async function showDone() {
  const qs = new URLSearchParams(location.search);
  $('form').hidden = true; $('done').hidden = false;
  const show = (r) => {
    const ok = r.status === 'paid' || r.status === 'waitlisted';
    const inLine = r.players.filter((p) => p.line);
    const lineText = (p) => `<b>#${p.line.pos} in line</b> — ${p.line.card ? `card saved, charged only if ${esc(p.name.split(' ')[0])} gets in` : 'nothing charged'}.${p.line.likely === true ? ' We anticipate having room.' : p.line.likely === false ? ' We can’t promise a spot that far down, but we’ll hold the place.' : ''}`;
    const allHeld = r.players.length && r.players.every((p) => p.status === 'onhold');
    $('done').innerHTML = `<section class="regsec"><h2>${r.status === 'paid' && allHeld ? 'You’re on the waitlist' : r.status === 'paid' ? 'You’re registered!' : r.status === 'waitlisted' ? 'You’re in line' : r.status === 'pending' ? 'Confirming…' : 'This registration wasn’t completed'}</h2>
      ${inLine.length ? `<div class="warnbox earlynote">${r.lineMessage ? `<p class="linemsg">${esc(r.lineMessage)}</p>` : ''}<b>What happens next</b> ${inLine.length > 1 || r.status === 'paid' ? 'Players in line aren’t registered yet.' : 'You’re not registered yet.'} We let families in, in line order${inLine.some((p) => p.line.card) ? `, charge ${r.card ? esc(r.card) : 'the card you saved'}` : ''} and email you. If a spot doesn’t open, nothing is charged.</div>` : ''}
      <ul>${r.players.map((p) => `<li><b>${esc(p.name)}</b> — ${esc(p.program)}: ${p.line ? lineText(p) : p.status === 'onhold' ? `<b>${p.pos ? `#${p.pos} on the waitlist` : 'On the waitlist'}</b> — your payment holds ${esc(p.name.split(' ')[0])}’s place. If we’re unable to place them, we’ll refund you in full.` : PSTATUS[p.status] ?? esc(p.status)}${p.pay_url ? ` <a class="btn primary" href="${esc(p.pay_url)}">Pay to claim the spot</a> <span class="sub">by ${esc(p.pay_by)}</span>` : ''}</li>`).join('')}</ul>
      ${r.status === 'paid' && !r.plan && r.total_cents ? `<p>Paid ${money(r.total_cents)}. Stripe emails your receipt.</p>` : ''}
      ${r.status === 'paid' && r.plan ? `<p><b>Your payment plan</b>${r.plan.card ? ` — charged to ${esc(r.plan.card)}` : ''}</p>
        <table class="sumtable">${r.plan.installments.map((i) => `<tr><td>${i.seq}. ${esc(shortDate(i.due))}</td><td>${money(i.cents)} <span class="sub">${i.status === 'paid' ? 'paid' : i.status === 'waived' ? 'waived' : 'scheduled'}</span></td></tr>`).join('')}</table>
        ${r.players.some((p) => p.status === 'onhold') ? '<p class="note"><b>Paused while on the waitlist:</b> the payments after today aren’t charged until your player is accepted, then they pick back up.</p>' : ''}
        <p class="note">We’ll email a reminder a few days before each payment. To pay early or change your card: <a href="${esc(r.plan.pay_url)}">${esc(r.plan.pay_url)}</a></p>` : ''}
      ${ok && r.confirmation ? `<div class="intro">${esc(r.confirmation)}</div>` : ''}
      ${r.status === 'cancelled' ? `<p><a class="btn primary" href="/register/${esc(slug)}">Start again</a></p>` : ''}</section>`;
    if (ok) try { localStorage.removeItem(DRAFT); } catch { /* private */ }
    return r.status;
  };
  for (let i = 0; i < 10; i++) {
    const r = await call('GET', `/api/register/order/${encodeURIComponent(qs.get('order'))}${qs.get('session_id') ? `?session_id=${encodeURIComponent(qs.get('session_id'))}` : ''}`).catch((e) => ({ status: 'error', players: [], error: e.message }));
    if (r.status === 'error') { $('done').innerHTML = `<p class="err-text">${esc(r.error)}</p>`; return; }
    if (show(r) !== 'pending') return;
    await new Promise((res) => setTimeout(res, 2000));
  }
}

(async () => {
  try { C = await call('GET', `/api/register/${encodeURIComponent(slug)}`); }
  catch (e) { $('loading').textContent = e.message; return; }
  document.title = `${C.campaign.name} Registration`;
  $('title').textContent = `${C.campaign.name} Registration`;
  $('loading').hidden = true;
  if (location.pathname.endsWith('/done')) return showDone();
  $('form').hidden = false;
  $('intro').textContent = C.campaign.intro;
  const qs = new URLSearchParams(location.search);
  const notes = [];
  if (C.campaign.closedReason) notes.push(C.campaign.closedReason);
  else if (C.campaign.preview) notes.push('Admin preview: this campaign is still a draft, so families can’t see it yet. Because Stripe is in test mode you can register test players here.');
  if (qs.get('cancelled')) notes.push('Payment was cancelled — nothing was charged. Your answers are still here.');
  if (C.stripe === 'test') notes.push('Test mode: use card 4242 4242 4242 4242, any future date and any CVC. No real money moves.');
  $('notice').hidden = !notes.length; $('notice').innerHTML = notes.map(esc).join('<br>');
  $('submit').disabled = !!C.campaign.closedReason;
  // Say why right where they're looking (an admin previewing a draft campaign sees this too).
  if (C.campaign.closedReason) $('payNote').insertAdjacentHTML('beforebegin', `<p class="err-text">${esc(C.campaign.closedReason)}${C.campaign.preview ? ' You’re seeing an admin preview — open it on the Registration tab to take registrations.' : ''}</p>`);
  const fam = C.questions.filter((q) => q.scope === 'family');
  $('familySec').hidden = !fam.length;
  let draft = null;
  try { draft = JSON.parse(localStorage.getItem(DRAFT) || 'null'); } catch { /* private */ }
  // A personal link from a returning-player email fills in the family and their players.
  if (qs.get('invite')) {
    try {
      const inv = await call('GET', `/api/register/${encodeURIComponent(slug)}/invite/${encodeURIComponent(qs.get('invite'))}`);
      draft = { ...(draft || {}), guardian: { ...(draft?.guardian || {}), ...Object.fromEntries(Object.entries(inv.guardian).filter(([, v]) => v)) },
        players: inv.players.length ? inv.players : draft?.players || [] };
      notes.push(inv.players.length ? 'Welcome back! We’ve filled in your returning players — check the details, pick their division and answer the rest.' : 'Your players are already registered — you can add another player below.');
      $('notice').hidden = false; $('notice').innerHTML = notes.map(esc).join('<br>');
    } catch (e) { notes.push(e.message); $('notice').hidden = false; $('notice').innerHTML = notes.map(esc).join('<br>'); }
  }
  $('familyQs').innerHTML = fam.map((q) => questionHtml(q, `fq-${q.id}`, draft?.answers?.[q.id])).join('');
  if (draft?.guardian) for (const [k, v] of Object.entries({ gFirst: 'firstName', gLast: 'lastName', gEmail: 'email', gPhone: 'phone', gAddress: 'address', gCity: 'city', gState: 'state', gZip: 'zip' })) $('form').elements[k].value = draft.guardian[v] || '';
  payPlan = !!draft?.plan; payDay = draft?.payDay || null; planKind = draft?.planKind === 'down' ? 'down' : 'thirds';
  (draft?.players?.length ? draft.players : [{}]).forEach((p) => playerCard(p));
  renderSummary();
  if (cards().length > 1) openCard(cards().find((sec) => sec._need?.length) || null);

  // Phones: a slim bar with the players and total, until the summary itself is on screen.
  const sumSec = document.querySelector('.regsec.summary');
  $('regbarGo').onclick = () => sumSec.scrollIntoView({ behavior: 'smooth', block: 'start' });
  if ('IntersectionObserver' in window) new IntersectionObserver(([e]) => $('regbar').classList.toggle('away', e.isIntersecting), { threshold: 0.15 }).observe(sumSec);
  $('summary').addEventListener('click', (e) => {
    const b = e.target.closest('[data-open]');
    if (!b) return;
    const sec = cards()[+b.dataset.open];
    openCard(sec); sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  $('addPlayer').onclick = () => {
    const sec = playerCard({ lastName: document.querySelector('.player [name=last]')?.value || '' });
    renderSummary(); sec.scrollIntoView({ behavior: 'smooth', block: 'start' }); sec.querySelector('[name=first]').focus({ preventScroll: true });
  };
  $('players').addEventListener('click', (e) => {
    const sec = e.target.closest('.player');
    if (e.target.closest('[data-toggle]')) { openCard(sec.classList.contains('open') ? null : sec); return; }
    // "Answer" / "Not Eli? Change" / "Change": ask the returning-player question again.
    if (e.target.closest('[data-askret]')) { askReturning(sec); return; }
    if (e.target.closest('[data-editid]')) { sec._editId = !sec._editId; drawReturning(sec); applyIdState(sec); if (sec._editId) sec.querySelector('[name=first]').focus(); return; }
    if (e.target.closest('[data-alldiv]')) { sec._allDiv = true; renderPlayer(sec); renderSummary(); return; }
    if (e.target.matches('[data-done]')) {
      renderSummary();
      if (sec._need.length) { sec.querySelector('.pmissing').textContent = `Still needed: ${sec._need.join(', ')}.`; showMissing(sec); return; }
      sec.querySelector('.pmissing').textContent = '';
      // On to the next player who still needs something, else close up so the family sees the list.
      openCard(cards().find((p) => p !== sec && p._need?.length) || null);
      sec.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      return;
    }
    if (e.target.matches('[data-remove]')) {
      const name = sec.querySelector('[name=first]').value.trim();
      if (name && !confirm(`Remove ${name} from this registration?`)) return;
      const only = cards().length === 1;
      sec.remove();
      // A registration always has at least one player: removing the only one starts a fresh, empty card.
      if (only) playerCard().querySelector('[name=first]').focus();
      renderSummary(); redrawSiblings();
    }
  });
  // The sibling offer lives outside the cards.
  document.addEventListener('click', (e) => {
    if (e.target.closest('[data-sibjump]')) { $('sibOffer').scrollIntoView({ behavior: 'smooth', block: 'center' }); $('sibOffer').querySelector('[data-addsib]')?.focus({ preventScroll: true }); return; }
    const add = e.target.closest('#sibOffer [data-addsib]');
    if (!add) return;
    const all = [...document.querySelectorAll('.player')].flatMap((p) => p._siblings || []);
    const pick = all.filter((x, i) => !x.registered && !onForm(x) && all.findIndex((y) => y.kidId === x.kidId) === i && (add.dataset.addsib === '*' || x.kidId === add.dataset.addsib));
    let last;
    // Their details come from last season's roster, so they're already confirmed as the returning player.
    for (const x of pick) last = playerCard({ firstName: x.firstName, lastName: x.lastName, birthdate: x.birthdate, gender: x.gender, returning: x.kidId });
    redrawSiblings(); renderSummary();
    last?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
  $('players').addEventListener('change', (e) => {
    const sec = e.target.closest('.player');
    if (e.target.matches('[name=dob],[data-program],[name=first]')) renderPlayer(sec);
    if (e.target.matches('[data-gender]') && matchOf(sec)) drawReturning(sec);
    if (e.target.matches('[name=first],[name=last],[name=dob]')) lookupReturning(sec);
    if (e.target.matches('[name^="returning-"]')) {
      sec._returning = e.target.value;
      lookupAssist(sec);
      renderPlayer(sec);
      // Returners usually go back to the program they're expected in; pick it for them.
      pickSuggested(sec);
      lookupSiblings(sec);
      redrawSiblings();
    }
    renderSummary();
  });
  // Left the name/birthdate fields: now's the time to ask about a match.
  $('players').addEventListener('focusout', (e) => {
    const sec = e.target.closest('.player');
    if (sec && e.target.matches('[name=first],[name=last],[name=dob]')) setTimeout(() => maybeAsk(sec), 0);
  });
  $('players').addEventListener('input', (e) => {
    const sec = e.target.closest('.player');
    if (e.target.matches('[name=first],[name=last],[name=dob]')) clearTimeout(sec._askT);
    if (e.target.matches('[name=first]')) sec.querySelector('.ptitle').textContent = e.target.value || 'Player';
    // Check as they type, not only when they leave the field.
    if (e.target.matches('[name=first],[name=last],[name=dob]')) lookupLater(lookupReturning, sec);
  });
  // A parent's email or phone (typed or corrected later) can be what unlocks the sibling offer.
  $('form').addEventListener('input', (e) => { if (e.target.matches('[name=gEmail],[name=gPhone]')) document.querySelectorAll('.player').forEach((sec) => lookupLater(lookupSiblings, sec, 600)); });
  // Parent first: once they've typed their email, see if it's a returning family.
  $('form').elements.gEmail.addEventListener('change', famLookup);
  $('famPanel').addEventListener('click', (e) => { const b = e.target.closest('[data-fam]'); if (b) famAction(b.dataset.fam); });
  $('famPanel').addEventListener('change', (e) => { const m = /^fk-(.+)$/.exec(e.target.name || ''); if (m) { FAM.pick[m[1]] = e.target.value; drawFam(); } });
  $('famPanel').addEventListener('keydown', (e) => { if (e.target.id === 'famCode' && e.key === 'Enter') { e.preventDefault(); famAction('verify'); } });
  $('famPanel').addEventListener('input', (e) => { if (e.target.id === 'famCode' && e.target.value.replace(/\D/g, '').length === 6) famAction('verify'); });
  $('form').addEventListener('input', (e) => { if (e.target.name === 'payplan') payPlan = e.target.value === 'plan'; if (e.target.id === 'payDay') payDay = +e.target.value; if (e.target.name === 'plankind') planKind = e.target.value; renderSummary(); });
  // "Prefer to pay over time?" / "Pay in full instead"
  $('payChoice').addEventListener('click', (e) => { const b = e.target.closest('[data-plan]'); if (!b) return; payPlan = b.dataset.plan === 'open'; renderSummary(); if (payPlan) $('payChoice').querySelector('input[name=plankind]:checked')?.focus(); else $('payChoice').querySelector('[data-plan=open]')?.focus(); });
  $('form').onsubmit = async (e) => {
    e.preventDefault();
    $('err').textContent = '';
    const unsure = [...document.querySelectorAll('.player')].find((sec) => sec._matches?.length && !sec._returning);
    if (unsure) { $('err').textContent = `${unsure.querySelector('[name=first]').value.trim() || 'A player'}: tell us whether this is the player who played in ${C.campaign.year - 1}.`; askReturning(unsure); return; }
    renderSummary();
    if (goToMissing()) return;
    if (!$('newNote').hidden && !$('newAck')?.checked) { $('err').textContent = 'Please read the note about new players and tick the box to continue.'; $('newNote').scrollIntoView({ behavior: 'smooth', block: 'center' }); $('newAck')?.focus(); return; }
    $('submit').disabled = true;
    try {
      const r = await call('POST', `/api/register/${encodeURIComponent(slug)}/checkout`, readForm());
      location.href = r.url;
    } catch (err) { $('err').textContent = err.message; $('submit').disabled = false; }
  };
})();
