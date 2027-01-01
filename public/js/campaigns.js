/* Registration tab: set up a registration (programs, fees, questions, payment
   plan) and work its orders — waitlist offers, the SportsEngine export, and
   marking orders as entered in SportsEngine. Shares helpers with app.js.

   Layout: a header (status, web address, numbers, the one primary action),
   then one section at a time. Everything reads as plain text; editing happens
   in a focused dialog, never in a grid of always-open inputs. */
'use strict';

const CS = { list: [], id: null, data: null, filter: 'paid', busy: false, section: 'details', pf: { q: '', div: '', show: 'signed', who: '', sort: '', age: '' }, rf: { q: '', div: '', ans: '' }, rsel: new Set() };
try { CS.section = localStorage.getItem('league-reg-section') || 'players'; } catch { /* private mode */ }
const dollars = (c) => `$${(c / 100).toFixed(2)}`;
const cash = (c) => `$${(c / 100).toLocaleString('en-US', { minimumFractionDigits: c % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
const QTYPES = { text: 'Short answer', textarea: 'Paragraph', number: 'Number', date: 'Date', yesno: 'Yes / No', select: 'Pick one', multi: 'Pick any', agreement: 'Agreement (must tick)' };
const REG_MODES = {
  open: ['Open', 'Takes registrations up to the spots you set below.'],
  waitlist: ['Waitlist only', 'Every new registration joins the waitlist and pays nothing until you offer a spot.'],
  closed: ['Closed', 'Hidden from families.'],
};
const STATUS = {
  draft: { label: 'Draft', cls: 'meh', line: 'Not open yet — families see “Registration hasn’t opened yet.” Only admins can see the form.' },
  open: { label: 'Open', cls: 'good', line: 'Families can register now.' },
  closed: { label: 'Closed', cls: '', line: 'The form is closed — families see a “registration is closed” message.' },
};
const KINDS = {
  spring: ['Spring league', 'The annual league: returning players hold their seats, protection keeps room for them, and interest checks ask who’s coming back.'],
  standard: ['Simple sign-up', 'Summer, fall ball, camps: divisions, fees, spots and a waitlist — no returner tracking.'],
};
const PHASE = { open: ['Open to everyone', 'good'], protected: ['Protecting returners', 'meh'], full: ['Full', 'bad'], waitlist: ['Waitlist only', 'meh'] };
const OFFER_LABEL = { 24: '24 hours', 48: '48 hours', 72: '3 days', 168: '1 week' };
const CA = (path = '') => `/api/admin/campaigns${CS.id ? `/${encodeURIComponent(CS.id)}` : ''}${path}`;
const whenLocal = (iso) => (iso ? new Date(iso).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');
const dayLocal = (d) => (d ? new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : '');

async function loadCampaigns() {
  if (CS.busy) return;
  CS.busy = true;
  try {
    CS.list = await call('GET', '/api/admin/campaigns');
    // A link to /registration/<slug>/<section> picks that registration (once).
    if (S.deep?.campaign) { const c = CS.list.find((x) => x.slug === S.deep.campaign || x.id === S.deep.campaign); if (c) CS.id = c.id; S.deep.campaign = null; }
    if (!CS.id || !CS.list.some((c) => c.id === CS.id)) CS.id = CS.list[0]?.id ?? null;
    CS.data = CS.id ? await call('GET', CA()) : null;
    renderCampaigns();
    if (S.tab === 'campaigns') syncUrl();
  } catch (e) { toast(e.message, true); } finally { CS.busy = false; }
}

/* ---------- reading helpers ---------- */
const progName = (id) => CS.data.offerings.find((o) => o.id === id)?.name ?? '?';
const appliesTo = (ids) => (!ids.length || ids.length === CS.data.offerings.length ? 'All divisions' : ids.map(progName).join(', '));
// The program's own limit on new players, in plain words (division seats and expected returners don't enter into it).
function spotLine(o) {
  const after = o.when_full === 'close' ? 'closed to new players' : 'new players join the waitlist';
  if (o.reg_mode === 'closed') return { cls: 'muted', text: 'Hidden from families' };
  if (o.reg_mode === 'waitlist') return { cls: 'warn', text: 'Waitlist only' };
  if (o.capacity == null) return { cls: '', text: 'No limit' };
  if (o.open <= 0) return { cls: 'warn', text: `Full — ${after}` };
  return { cls: 'ok', text: `${o.open} of ${o.capacity} spot${o.capacity === 1 ? '' : 's'} left` };
}
// Taken = new players registered or waiting; checkouts still in progress are shown but don't hold a spot.
const spotMeter = (o) => (o.capacity ? `<span class="spotbar" role="img" aria-label="${o.taken} of ${o.capacity} spots taken"><i style="width:${Math.min(100, (100 * o.taken) / o.capacity).toFixed(1)}%"></i></span>` : '');
// A one-player example for the payment plan: the required fees every program charges.
// The required fees for one player in the priciest division (fees can be per division: $250 Majors vs $125 Wee Ball).
const sampleTotal = () => {
  const req = CS.data.items.filter((i) => i.active && i.required), offs = CS.data.offerings.filter((o) => o.reg_mode !== 'closed');
  const forO = (o) => req.filter((i) => !i.offering_ids.length || i.offering_ids.includes(o.id)).reduce((a, i) => a + i.price_cents, 0);
  return Math.max(0, ...offs.map(forO)) || req.filter((i) => !i.offering_ids.length).reduce((a, i) => a + i.price_cents, 0) || 20500;
};
// Same schedule the server makes (src/lib/plans.ts planSchedule; register.js mirrors it too).
function planPreview(total, n, finalDate) {
  const today = new Date().toLocaleDateString('en-CA');
  if (!n || !finalDate || total <= 0) return null;
  const dUtc = (d) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)), dIso = (t) => new Date(t).toISOString().slice(0, 10);
  const addM = (d, k) => { const y = +d.slice(0, 4), m = +d.slice(5, 7) - 1 + k, day = +d.slice(8, 10), last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate(); return dIso(Date.UTC(y, m, Math.min(day, last))); };
  const span = Math.round((dUtc(finalDate) - dUtc(today)) / 864e5);
  if (span < 7 * (n - 1)) return null;
  const base = Math.floor(total / n), monthly = addM(today, n - 1) <= finalDate;
  return Array.from({ length: n }, (_, k) => ({ due: k === 0 ? today : monthly ? addM(today, k) : dIso(dUtc(today) + Math.round((span * k) / (n - 1)) * 864e5), cents: k === 0 ? total - base * (n - 1) : base }));
}

// Down-payment plan (src/lib/plans.ts downSchedule): `down` today, the rest monthly on the same day until finalDate.
function downPreview(total, down, finalDate, start = new Date().toLocaleDateString('en-CA')) {
  if (!down || !finalDate || total <= down) return null;
  const dIso = (t) => new Date(t).toISOString().slice(0, 10), dUtc = (d) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10));
  const addM = (d, k, day) => { const y = +d.slice(0, 4), m = +d.slice(5, 7) - 1 + k, last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate(); return dIso(Date.UTC(y, m, Math.min(day, last))); };
  const days = Array.from({ length: 28 }, (_, i) => i + 1).filter((d) => addM(start, 1, d) <= finalDate);
  const t = Math.min(28, +start.slice(8, 10)), day = days.includes(t) ? t : days.at(-1);
  const dates = [];
  if (day) for (let k = 1; dates.length < 12; k++) { const d = addM(start, k, day); if (d > finalDate) break; dates.push(d); }
  if (!dates.length) { if (Math.round((dUtc(finalDate) - dUtc(start)) / 864e5) < 7) return null; dates.push(finalDate); }
  const rest = total - down, base = Math.floor(rest / dates.length);
  return [{ due: start, cents: down }, ...dates.map((due, i) => ({ due, cents: base + (i === 0 ? rest - base * dates.length : 0) }))];
}
/* Example sign-up dates for a down-payment plan: today, then the 15th of each month until the final date. */
function downExamples(total, down, finalDate) {
  const now = new Date().toLocaleDateString('en-CA'), out = [now];
  for (let y = +now.slice(0, 4), m = +now.slice(5, 7); out.length < 6; m++) {
    const d = new Date(Date.UTC(y, m - 1, 15)).toISOString().slice(0, 10);
    if (d >= finalDate) break; if (d > now) out.push(d);
  }
  return out.map((start) => ({ start, s: downPreview(total, down, finalDate, start) }));
}
// The per-player minimum on a date: the base, or the latest step started (src/lib/plans.ts downPerPlayer).
const downOn = (base, steps, d) => (steps || []).filter((s) => s.from <= d).sort((a, b) => a.from.localeCompare(b.from)).at(-1)?.cents ?? base;
// The suggested 3 payments (src/lib/plans.ts thirdsSchedule): a third today, then two monthly; else evenly to the final date.
function thirdsPreview(total, finalDate, start) {
  const dIso = (t) => new Date(t).toISOString().slice(0, 10), dUtc = (d) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10));
  const addM = (d, k, day) => { const y = +d.slice(0, 4), m = +d.slice(5, 7) - 1 + k, last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate(); return dIso(Date.UTC(y, m, Math.min(day ?? +d.slice(8, 10), last))); };
  const days = Array.from({ length: 28 }, (_, i) => i + 1).filter((d) => addM(start, 1, d) <= finalDate);
  const t = Math.min(28, +start.slice(8, 10)), day = days.includes(t) ? t : days.at(-1);
  const dates = day ? [1, 2].map((k) => addM(start, k, day)).filter((d) => d <= finalDate) : [];
  const base = Math.floor(total / 3), first = total - 2 * base;
  if (dates.length === 2) return [{ due: start, cents: first }, ...dates.map((due) => ({ due, cents: base }))];
  const span = Math.round((dUtc(finalDate) - dUtc(start)) / 864e5);
  if (span < 14) return null;
  const monthly = addM(start, 2) <= finalDate;
  return [0, 1, 2].map((k) => ({ due: k === 0 ? start : monthly ? addM(start, k) : dIso(dUtc(start) + Math.round((span * k) / 2) * 864e5), cents: k === 0 ? first : base }));
}
const downTable = (total, down, finalDate, steps) => {
  const ex = downExamples(total, down, finalDate).map(({ start }) => ({ start, d: downOn(down, steps, start), s: downPreview(total, downOn(down, steps, start), finalDate, start), t: thirdsPreview(total, finalDate, start) }));
  const sd = (d) => esc(dayLocal(d).replace(/, \d{4}$/, ''));
  return `<table class="kt sched"><thead><tr><th>Signs up</th><th>Suggested: 3 payments</th><th>Or the minimum today</th></tr></thead><tbody>${ex.map(({ start, d, s, t }, i) => `<tr><td>${i === 0 ? 'Today' : sd(start)}</td>
    <td>${t ? `${dollars(t[1].cents)} × 3 <span class="sub">${t.slice(1).map((x) => sd(x.due)).join(', ')}</span>` : '<span class="sub">—</span>'}</td>
    <td>${s ? `<b>${dollars(d)}</b> today, then ${s.length - 1 === 1 ? `${dollars(s[1].cents)} on ${sd(s[1].due)}` : `${s.length - 1} × about ${dollars(s.at(-1).cents)}, ${sd(s[1].due)} – ${sd(s.at(-1).due)}`}` : '<span class="sub">Too close — pays in full</span>'}</td></tr>`).join('')}</tbody></table>`;
};

/* ---------- page ---------- */
function renderCampaigns() {
  $('campSel').innerHTML = CS.list.length ? CS.list.map((c) => `<option value="${esc(c.id)}" ${c.id === CS.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('') : '<option>No registrations yet</option>';
  const ed = $('campEditor');
  if (!CS.data) {
    ed.innerHTML = `<div class="panel"><div class="bd regempty"><h2>No registrations yet</h2><p>Create one — for example “2027 Spring” — to start registering players for the season.</p><div><button class="btn primary" data-act="new">New registration</button></div></div></div>`;
    return;
  }
  const d = CS.data, c = d.campaign, t = d.totals, st = STATUS[c.status];
  const fullUrl = new URL(d.url, location.origin).href;
  const primary = c.status === 'draft' ? ['open', 'Open registration'] : c.status === 'open' ? ['closed', 'Close registration'] : ['open', 'Reopen registration'];
  const stripe = !d.stripe ? '<span class="chip bad">Stripe not connected</span>'
    : `<button class="chip ${d.stripe === 'live' ? 'good' : 'meh'}" data-paymode title="${d.stripe === 'live' ? 'Real cards are charged' : 'Payments are rehearsals — no real money moves'}">${d.stripe === 'live' ? 'Stripe live' : 'Stripe test mode'} ▾</button>`;
  const stat = (n, label, cls = '') => `<div class="rstat ${cls}"><b>${n}</b><span>${label}</span></div>`;
  const qOn = d.questions.filter((q) => q.active).length, iOn = d.items.filter((i) => i.active).length, progOn = d.offerings.filter((o) => o.reg_mode !== 'closed').length;
  const waiting = d.waitlist.reduce((a, w) => a + w.players.length, 0);
  const plan = c.plan_installments >= 2 && c.plan_final_date, planWorks = plan && planPreview(sampleTotal(), c.plan_installments, c.plan_final_date);
  // Two kinds of tab: what's happening (sign-ups as they come in) and how the registration is set up.
  // "In line" is the quick list of who's waiting; the waiting line's settings and forecast live under Setup.
  const LIVE = [['players', 'Players', t.players], ['inline', 'In line', d.roster.players.filter(inLine).length], ...(c.kind === 'spring' && c.season_id ? [['returners', 'Returners not signed up', d.roster.returners.filter((x) => x.status !== 'Not returning').length]] : []), ['orders', 'Orders', d.orders.filter((o) => o.status === 'paid').length], ['volunteers', 'Volunteers', volunteerFamilies(d).length], ...(d.assistance ? [['assist', 'Assistance', d.assistance.length]] : [])];
  const SETUP = [['details', 'Details', ''], ['programs', 'Divisions', progOn], ['fees', 'Fees', iOn], ['questions', 'Questions', qOn], ['plan', 'Payment plan', plan ? (planWorks ? 'On' : '!') : 'Off'], ['waitlist', c.kind === 'spring' ? 'Waiting line' : 'Waitlist', waiting]];
  const SECTIONS = [...LIVE, ...SETUP];
  if (!SECTIONS.some(([k]) => k === CS.section)) CS.section = 'players';

  ed.innerHTML = `
  <div class="panel reghero">
    <div class="rh-top">
      <div class="rh-title">
        <div class="row" style="gap:10px"><h2 class="rh-name">${esc(c.name)}</h2><span class="chip ${st.cls}">${st.label}</span><span class="chip">${esc(KINDS[c.kind][0])}</span></div>
        <p class="rh-line">${st.line}</p>
        <div class="rh-url"><a href="${esc(d.url)}" target="_blank" rel="noopener">${esc(fullUrl.replace(/^https?:\/\//, ''))}</a><button class="mini" data-act="copyurl" data-url="${esc(fullUrl)}">Copy link</button></div>
      </div>
      <div class="rh-actions">
        <button class="btn big ${primary[0] === 'open' ? 'go' : 'stop'}" data-act="status" data-to="${primary[0]}"><span aria-hidden="true">${primary[0] === 'open' ? '▶' : '■'}</span> ${primary[1]}</button>
        <a class="btn" href="${esc(d.url)}" target="_blank" rel="noopener">${c.status === 'draft' ? 'Preview the form' : 'View the form'} ↗</a>
      </div>
    </div>
    <div class="rstats">
      ${stat(t.players, 'players registered')}${stat(t.waitlisted, 'on the waitlist', t.waitlisted ? 'warn' : '')}${stat(cash(t.paid), 'collected')}
      ${stat(t.pending, 'checkouts in progress')}${stat(t.unsynced, 'paid, not yet in SportsEngine', t.unsynced ? 'warn' : '')}
    </div>
    <div class="rh-meta">${stripe}${d.webhook ? '' : ' <span class="chip meh" title="Payments still confirm when families return from Stripe">No Stripe webhook</span>'}</div>
  </div>

  <nav class="secnav" role="tablist" aria-label="Registration sections">
    ${[['live', 'Sign-ups', LIVE], ['setup', 'Setup', SETUP]].map(([g, label, tabs]) => `<div class="secgrp ${g}" role="presentation"><span class="seclbl" aria-hidden="true">${label}</span><div class="sectabs">
      ${tabs.map(([k, l, n]) => `<button role="tab" aria-selected="${CS.section === k}" data-sec="${k}">${l}${n !== '' ? ` <span class="cnt ${n === '!' ? 'warn' : ''}" ${n === '!' ? 'title="Set up, but families aren’t being offered it — see why"' : ''}>${n}</span>` : ''}</button>`).join('')}</div></div>`).join('')}
  </nav>
  <div id="regSection">${sectionHtml(CS.section)}</div>`;
  if (CS.section === 'orders') renderOrders();
  if (CS.section === 'players' || CS.section === 'inline') renderPlayers();
  if (CS.section === 'volunteers') renderVolunteers();
  if (CS.section === 'returners') renderReturners();
}

function sectionHtml(s) {
  const d = CS.data, c = d.campaign;
  if (s === 'details') {
    const dl = (k, v) => `<div class="kv"><dt>${k}</dt><dd>${v}</dd></div>`;
    const season = c.season_id ? S.st.seasons.find((x) => x.id === c.season_id)?.year ?? c.season_id : 'None — standalone registration';
    return `<div class="panel"><div class="hd"><h2>Details</h2><button class="btn" data-act="details">Edit details</button></div><div class="bd">
      <dl class="kvs">
        ${dl('Name', esc(c.name))}
        ${dl('Type', `${esc(KINDS[c.kind][0])} <span class="sub">— ${esc(KINDS[c.kind][1])}</span>`)}
        ${dl('Season', esc(String(season)))}
        ${dl('Web address', `<code>/register/${esc(c.slug)}</code>`)}
        ${c.kind === 'spring' ? dl('Day-one seats', c.churn_seats ? 'On — new families get in right away, up to the returners we anticipate won’t return' : 'Off — when a division is spoken for, new families join the line') : ''}
        ${c.kind === 'spring' ? dl('Waiting line', c.line_card ? 'New families save a card when their division is spoken for; you charge it when you let them in' : 'Free — you send a pay link when a spot opens') : ''}
        ${dl('Intro', c.intro ? `<div class="quote">${esc(c.intro)}</div>` : '<span class="sub">None — the form starts with the parent’s details</span>')}
        ${dl('After registering', c.confirmation ? `<div class="quote">${esc(c.confirmation)}</div>` : '<span class="sub">None — families see the standard “You’re registered” page</span>')}
      </dl></div></div>`;
  }
  if (s === 'programs') {
    return `<div class="panel"><div class="hd"><h2>Divisions</h2><div class="row">${c.season_id ? '<button class="linkbtn" data-act="fromSeason">Add the season’s divisions</button>' : ''}<button class="btn" data-act="addProg">Add division</button></div></div><div class="bd">
      <p class="note">What a family can register each player for. Families only see the divisions their player’s league age fits.</p>
      <details class="explain"><summary>How spots and the waitlist work</summary>
        <p>Each division has its own number of spots for <b>new</b> players, and its own rule for when they’re gone: start a free waitlist, or stop taking registrations. Returning players we’re holding seats for in that division always get in and don’t use a spot. In the spring league, <b>returner protection</b> watches each division’s buffer and sends new players to the waitlist when it gets tight. People on the waitlist count as already in line, so if you add spots they go to the families waiting (offer them from the Waitlist section), not to the next registration.</p></details>
      <ul class="lrows">${d.offerings.map((o) => {
        const sl = spotLine(o), g = o.guard, ph = PHASE[o.phase], div = o.division_id ? S.st.divisions.find((x) => x.id === o.division_id)?.name : null;
        const ages = o.min_age != null || o.max_age != null ? `Ages ${o.min_age ?? '?'}${o.max_age !== o.min_age ? `–${o.max_age ?? '?'}` : ''}` : 'Any age';
        return `<li class="lrow ${o.reg_mode === 'closed' ? 'off' : ''}">
          <div class="lmain"><div class="lname">${esc(o.name)} ${o.reg_mode === 'closed' ? '<span class="chip">Closed</span>' : `<span class="chip ${ph[1]}">${ph[0]}</span>`}</div>
            <div class="lmeta">${ages}${div ? ` · goes to ${esc(div)}` : o.division_id ? '' : ' · standalone'}${o.capacity != null && o.reg_mode === 'open' ? ` · ${o.capacity} spots, then ${o.when_full === 'close' ? 'closes' : 'waitlist'}` : ''}</div>
            ${o.description ? `<div class="ldesc">${esc(o.description)}</div>` : ''}
            ${g && o.reg_mode !== 'closed' ? `<div class="guard ${o.phase !== 'open' || (g.protectAt == null && g.buffer <= 10) ? 'on' : ''}"><b>Buffer ${g.buffer}</b> <span>= ${g.capacity - g.registered} open seats − ${g.outstanding} returners still to register${g.anticipated ? ` + ${g.anticipated} anticipated not returning` : ''}${g.waitlist ? ` − ${g.waitlist} waiting` : ''}</span>
              <span class="sub ${g.protectAt == null && g.buffer <= 10 ? 'warn-text' : ''}">${g.protectAt == null ? (g.buffer <= 10 ? 'Protection off — new players could take seats returners need' : 'Protection off') : `Protects returners at ${g.protectAt} or fewer`}</span></div>` : ''}</div>
          <div class="lstat"><div class="seat ${sl.cls}">${sl.text}</div>${spotMeter(o)}
            <div class="regcounts"><span><b>${o.new_registered}</b> new</span><span><b>${o.returning_registered}</b> returning</span>${o.waitlisted ? `<span class="w"><b>${o.waitlisted}</b> waiting</span>` : ''}${o.in_checkout ? `<span><b>${o.in_checkout}</b> checking out</span>` : ''}</div></div>
          <div class="lact"><button class="btn" data-act="editProg" data-id="${esc(o.id)}">Edit</button></div></li>`;
      }).join('') || '<li class="note">No divisions yet — add one, or add the season’s divisions.</li>'}</ul>
      ${c.season_id && c.season_id !== S.sid ? `<p class="note">Switch the season picker (top right) to ${esc(c.season_id)} to tie these to its season divisions.</p>` : ''}
    </div></div>`;
  }
  if (s === 'fees') {
    const on = d.items.filter((i) => i.active), off = d.items.filter((i) => !i.active);
    const row = (i) => `<li class="lrow ${i.active ? '' : 'off'}">
      <div class="lmain"><div class="lname">${esc(i.name)}${i.active ? '' : ' <span class="chip">Not offered</span>'}</div>
        <div class="lmeta">${i.required ? '<b>Required</b> — added to every player' : i.max_qty > 1 ? `Optional — up to ${i.max_qty} per player` : 'Optional — a checkbox'} · ${esc(appliesTo(i.offering_ids))}${i.tag ? ` · tag <code>${esc(i.tag)}</code>` : ''}</div>
        ${i.description ? `<div class="ldesc">${esc(i.description)}</div>` : ''}</div>
      <div class="lstat"><div class="price">${cash(i.price_cents)}</div><div class="sub">${i.sold} sold</div></div>
      <div class="lact"><button class="btn" data-act="editItem" data-id="${esc(i.id)}">Edit</button></div></li>`;
    const perPlayer = on.filter((i) => i.required && !i.offering_ids.length).reduce((a, i) => a + i.price_cents, 0);
    return `<div class="panel"><div class="hd"><h2>Fees &amp; add-ons</h2><button class="btn" data-act="addItem">Add fee</button></div><div class="bd">
      <p class="note">Charged per player.${perPlayer ? ` Every player pays at least <b>${cash(perPlayer)}</b> in required fees.` : ''}</p>
      <ul class="lrows">${on.map(row).join('') || '<li class="note">No fees yet.</li>'}</ul>
      ${off.length ? `<h3 class="subhd">Not offered</h3><ul class="lrows">${off.map(row).join('')}</ul>` : ''}
    </div></div>`;
  }
  if (s === 'questions') {
    const group = (scope, title, sub) => {
      const qs = d.questions.filter((q) => q.scope === scope).sort((a, b) => a.sort - b.sort);
      return `<section class="qgroup"><div class="row"><h3>${title}</h3><span class="sub">${sub}</span><span class="spacer"></span><button class="btn" data-act="addQ" data-scope="${scope}">Add question</button></div>
        <ol class="lrows qlist">${qs.map((q, n) => `<li class="lrow ${q.active ? '' : 'off'}">
          <div class="qnum">${n + 1}</div>
          <div class="lmain"><div class="lname">${esc(q.label)}${q.active ? '' : ' <span class="chip">Not asked</span>'}</div>
            <div class="lmeta">${QTYPES[q.type]}${q.required || q.type === 'agreement' ? ' · <b>Required</b>' : ' · Optional'}${q.new_only ? ' · New players only' : ''}${scope === 'player' && q.offering_ids.length ? ` · Only for ${esc(appliesTo(q.offering_ids))}` : ''}</div>
            ${q.help ? `<div class="ldesc">${esc(q.help)}</div>` : ''}
            ${['select', 'multi'].includes(q.type) && q.options.length ? `<div class="opts">${q.options.map((o) => `<span>${esc(o)}</span>`).join('')}</div>` : ''}</div>
          <div class="lact"><button class="mini" data-act="moveQ" data-id="${esc(q.id)}" data-dir="-1" ${n ? '' : 'disabled'} aria-label="Move up">↑</button><button class="mini" data-act="moveQ" data-id="${esc(q.id)}" data-dir="1" ${n < qs.length - 1 ? '' : 'disabled'} aria-label="Move down">↓</button><button class="btn" data-act="editQ" data-id="${esc(q.id)}">Edit</button></div></li>`).join('') || '<li class="note">None yet.</li>'}</ol></section>`;
    };
    return `<div class="panel"><div class="hd"><h2>Questions</h2></div><div class="bd">
      ${group('player', 'For each player', 'experience, shirt size…')}
      ${group('family', 'Once per family', 'volunteering, the waiver…')}
    </div></div>`;
  }
  if (s === 'plan') {
    const on = c.plan_installments >= 2 && c.plan_final_date, ex = sampleTotal(), sched = on ? planPreview(ex, c.plan_installments, c.plan_final_date) : null;
    const down = on && c.plan_down_cents, downOk = down && downPreview(ex, c.plan_down_cents, c.plan_final_date), steps = (() => { try { return c.plan_down_steps ? JSON.parse(c.plan_down_steps) : []; } catch { return []; } })();
    return `<div class="panel"><div class="hd"><h2>Payment plan</h2><button class="btn ${on ? '' : 'primary'}" data-act="plan">${on ? 'Change' : 'Set up a payment plan'}</button></div><div class="bd">
      ${down ? `<p class="lead"><b>Pay in full</b> is the main option at checkout. Under a quieter “Prefer to pay over time?”, families are offered <b>3 payments</b> (a third today), or just <b>${cash(c.plan_down_cents)} per player</b> today${steps.length ? steps.map((s) => ` (<b>${cash(s.cents)}</b> from ${esc(dayLocal(s.from))})`).join('') : ''} with the rest monthly. Either way it’s <b>paid off by ${esc(dayLocal(c.plan_final_date))}</b>${c.plan_min_cents ? `, for totals of ${cash(c.plan_min_cents)} or more` : ''}. No interest, no fees.</p>
        ${downOk ? `<div><h3 class="subhd">Example: one player, ${cash(ex)}</h3>${downTable(ex, c.plan_down_cents, c.plan_final_date, steps)}</div>`
          : `<div class="alertbox"><b>Families aren’t being offered this plan.</b> The paid-off date, ${esc(dayLocal(c.plan_final_date))}, is ${c.plan_final_date <= new Date().toLocaleDateString('en-CA') ? 'past' : 'less than a week away'}. <button class="linkbtn" data-act="plan">Pick a new date</button></div>`}
        <p class="note">Families pick the day of the month for their payments. The minimum is per player: two players means ${cash(2 * c.plan_down_cents)} today; a player joining the waiting line doesn’t count until they get in. Cards are saved at checkout and charged on the dates, with an email reminder 3 days before each. Declined cards are retried and show in <b>Finance</b>.</p>`
      : on ? `<p class="lead">Families can split their total into <b>${c.plan_installments} payments</b>, the last by <b>${esc(dayLocal(c.plan_final_date))}</b>${c.plan_min_cents ? `, when their total is <b>${cash(c.plan_min_cents)}</b> or more` : ''}. No interest, no fees.</p>
        ${sched ? `<div><h3 class="subhd">Example: one player, ${cash(ex)}, registering today</h3><table class="kt sched">${sched.map((x, k) => `<tr><td>${k === 0 ? 'Today, at checkout' : esc(dayLocal(x.due))}</td><td class="num">${dollars(x.cents)}</td></tr>`).join('')}</table></div>`
          : `<div class="alertbox"><b>Families aren’t being offered this plan.</b> ${c.plan_final_date <= new Date().toLocaleDateString('en-CA') ? `The last payment date, ${esc(dayLocal(c.plan_final_date))}, has already passed.` : 'The last payment date is too close for this many payments — they need to be at least a week apart.'} <button class="linkbtn" data-act="plan">Pick a new date</button></div>`}
        <p class="note">The first payment is taken at checkout and the card is saved; the rest are charged on their dates, with an email reminder 3 days before each. Declined cards are retried and show in <b>Finance</b>.</p>`
      : `<p class="lead">Off — families pay in full at checkout.</p><p class="note">Turn it on to let families pay a set amount per player at checkout and the rest monthly (or split it into equal payments), with no interest or fees. The league collects them automatically from the card used at checkout; missed payments show in <b>Finance</b>.</p>`}
    </div></div>`;
  }
  if (s === 'waitlist') return waitlistPanel(d);
  if (s === 'volunteers') return volunteersPanel(d);
  if (s === 'players') return playersPanel(d);
  if (s === 'inline') return inLinePanel(d);
  if (s === 'returners') return returnersPanel(d);
  if (s === 'assist') return assistPanel(d);
  return `<div class="panel"><div class="hd"><h2>Orders</h2><div class="row">
      <select id="ordFilter" style="width:auto" aria-label="Show">${[['paid', 'Paid'], ['unsynced', 'Paid, not in SportsEngine'], ['waitlisted', 'Waitlist'], ['pending', 'Checkout in progress'], ['refunded', 'Refunded'], ['cancelled', 'Abandoned'], ['all', 'All']].map(([v, l]) => `<option value="${v}" ${CS.filter === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
      <a class="btn" href="${esc(CA('/export.csv?unsynced=1'))}">Export new for SportsEngine</a><a class="linkbtn" href="${esc(CA('/export.csv'))}">Export all</a></div></div>
    <div class="bd"><p class="note">Exports have one row per player with the parent’s details, purchases and answers, laid out for SportsEngine. After entering them, tick <b>In SE</b> (or <button class="linkbtn" data-act="markShown">mark everything shown</button>) so the next export only has new ones.</p>
      <div class="scroll"><table class="kt ordt" id="ordTable"></table></div></div></div>`;
}

/* Each program's line in sign-up order. Spring: the churn forecast says how far down we expect room, and a family
   that saved a card is let in with one click (charged then). Others get a pay link (Offer the spot). */
function waitlistPanel(d) {
  const c = d.campaign, spring = c.kind === 'spring';
  const when = (iso) => (iso ? new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');
  const state = (p) => p.status === 'offered' ? `<span class="chip meh">Offered — pay by ${esc(when(p.offer_expires_at))}</span>`
    : p.status === 'expired' ? `<span class="chip bad">Offer expired ${esc(when(p.offer_expires_at))}</span>` : '<span class="chip">Waiting</span>';
  const fc = (f) => {
    if (!f) return '';
    const n = (x, w) => `${x} ${w}${x === 1 ? '' : 's'}`;
    return `<p class="forecast"><b>${f.room ? `Room anticipated for about the first ${f.room} in line` : 'No room anticipated yet'}</b>
      <span class="sub">${f.capacity} spots − ${f.registered} registered − ${f.outstanding} returners still to register = ${f.open < 0 ? `${-f.open} over` : `${f.open} open now`}${f.expectedOut ? `, plus ~${f.expectedOut} returners we anticipate won’t return (of ${f.up} moving up and ${f.stay} staying${f.sure ? `; ${n(f.sure, 'family')} said yes` : ''})` : ''}.</span></p>`;
  };
  const row = (p, w) => `<tr data-wp="${esc(p.id)}" class="${w.forecast && p.pos === w.forecast.room && p.pos < w.players.length ? 'cutline' : ''}"><td class="num"><b>${p.pos}</b></td>
    <td><button class="linkbtn" ${p.kid_id ? `data-kid="${esc(p.kid_id)}"` : 'disabled'}>${esc(p.name)}</button>${w.forecast ? (p.pos <= w.forecast.room ? ' <span class="chip good">Likely</span>' : '') : ''}${p.error ? `<div class="err-text sub">${esc(p.error)}</div>` : ''}</td>
    <td>${esc(p.family)}<div class="sub">${esc(p.email)} · ${esc(p.phone)}</div></td><td class="sub">${esc(when(p.signed_up.replace(' ', 'T') + 'Z'))}</td>
    <td class="num">${dollars(p.due_cents)}${spring ? `<div class="sub">${p.card ? esc(p.card) : 'No card'}</div>` : ''}</td><td>${state(p)}</td>
    <td style="white-space:nowrap">${p.card && p.status === 'waitlisted' ? `<button class="btn primary mini" data-laccept="${esc(p.id)}" data-who="${esc(p.name)}" data-due="${p.due_cents}" data-card="${esc(p.card)}" data-room="${w.forecast ? w.forecast.room : ''}" data-open="${w.forecast ? w.forecast.open : ''}" data-pos="${p.pos}" data-program="${esc(w.program)}">Let in</button> ` : ''}${p.offer_url ? `<button class="mini" data-copy="${esc(p.offer_url)}">Copy pay link</button> ` : ''}${p.card && p.status === 'waitlisted' ? '' : `<button class="mini" data-offer="${esc(p.id)}" data-who="${esc(p.name)}" data-due="${p.due_cents}">${p.status === 'waitlisted' ? 'Offer the spot' : 'Offer again'}</button> `}<button class="mini" data-remove="${esc(p.id)}">Remove</button></td></tr>`;
  return `<div class="panel"><div class="hd"><h2>${spring ? 'Waiting line' : 'Waitlist'}</h2>${spring && d.churn && canEdit() ? '<span class="row"><button class="btn" data-linemsg>Message to families</button><button class="btn" data-churn>Anticipated churn</button></span>' : ''}</div><div class="bd">
    ${spring && c.churn_seats ? `<p class="forecast"><b>Day-one seats are on.</b> <span class="sub">New families get in right away until the seats we anticipate returners won’t use are gone, then join this line. Families already in line keep their place — let them in first.</span></p>` : ''}
    <p class="note">First come, first served.${spring ? ` New families wait here when every seat in a division is spoken for — returners still to register hold theirs.${c.line_card ? ' Families in line save a card; <b>Let in</b> charges it and registers the player.' : ''}` : ''}
      <b>Offer the spot</b> gives a family a personal pay link with a deadline${d.mail ? ' and emails it to them' : ' to send them (email isn’t set up yet, so copy it)'}.${spring && d.churn ? ` “Likely” uses your anticipated churn: ${d.churn.up}% of returners moving up and ${d.churn.stay}% staying won’t be back (per-division changes under <b>Anticipated churn</b>).` : ''}</p>
    ${spring ? `<blockquote class="linemsg">${esc(c.line_message || d.defaultLineMessage)}</blockquote>` : ''}
    ${d.waitlist.length ? d.waitlist.map((w) => `<h3 class="subhd">${esc(w.program)} <span class="sub">${w.players.length} waiting</span></h3>${fc(w.forecast)}
      ${w.players.length ? `<div class="scroll"><table class="kt"><tr><th class="num">#</th><th>Player</th><th>Family</th><th>Joined</th><th class="num">Owes</th><th>Status</th><th></th></tr>
      ${w.players.map((p) => row(p, w)).join('')}</table></div>` : ''}`).join('') : '<p class="lead">Nobody is waiting.</p>'}
  </div></div>`;
}

/* Players: everyone signed up, one row per player — new or returning, where their registration stands and where
   their money stands — with the line's actions right on the row. Spring also lists returners still to register. */
const REG_STATE = { registered: ['Registered', 'ok'], waitlisted: ['In line', 'wait'], offered: ['Offered a spot', 'warn'], expired: ['Offer expired', 'bad'], held: ['Saving card', 'warn'], pending: ['Checking out', 'warn'], returner: ['Not registered yet', 'muted'] };
const PL_SHOW = [['signed', 'Everyone signed up'], ['registered', 'Registered'], ['line', 'In line'], ['checkout', 'Checking out'], ['owes', 'Owes money'], ['returners', 'Returners not registered yet'], ['all', 'Everyone, incl. returners not registered']];
const PL_INTENT = { yes: 'Said they’re coming back', no: 'Said they’re not coming back', unsure: 'Unsure' };
function playersPanel(d) {
  const r = d.roster, spring = d.campaign.kind === 'spring';
  const by = (id) => r.players.filter((p) => p.offering_id === id);
  const rows = d.offerings.filter((o) => o.reg_mode !== 'closed' || by(o.id).length).map((o) => {
    const ps = by(o.id), reg = ps.filter((p) => p.status === 'registered' && !p.hold);
    return { o, ret: reg.filter((p) => p.returning).length, neu: reg.filter((p) => !p.returning).length, line: ps.filter((p) => ['waitlisted', 'offered', 'expired', 'held'].includes(p.status) || p.hold === 'waitlist').length,
      out: r.returners.filter((x) => x.offering_id === o.id && x.status !== 'Not returning').length, owes: ps.filter((p) => ['owes', 'plan_late', 'plan_failed'].includes(p.pay.state)).length };
  });
  const sum = (k) => rows.reduce((a, x) => a + x[k], 0);
  const cell = (n, div, show, cls = '') => (n ? `<button class="linkbtn ${cls}" data-pdiv="${esc(div)}" data-pshow="${show}">${n}</button>` : '<span class="sub">0</span>');
  return `<div class="panel"><div class="hd"><h2>Players</h2><a class="linkbtn" href="${esc(CA('/export.csv'))}">Export</a></div><div class="bd">
    <div class="scroll"><table class="kt plsum"><tr><th>Division</th><th class="num">Returning</th><th class="num">New</th><th class="num">Registered</th>${spring ? '<th class="num" title="Returners we’re holding a seat for who haven’t registered yet">Returners still to register</th>' : ''}<th class="num">In line</th><th class="num">Owes</th><th class="num">Spots</th></tr>
      ${rows.map((x) => `<tr class="${CS.pf.div === x.o.id ? 'on' : ''}"><td><button class="linkbtn" data-pdiv="${esc(x.o.id)}" data-pshow="signed"><b>${esc(x.o.name)}</b></button></td>
        <td class="num">${x.ret}</td><td class="num">${x.neu}</td><td class="num">${cell(x.ret + x.neu, x.o.id, 'registered')}</td>${spring ? `<td class="num">${cell(x.out, x.o.id, 'returners')}</td>` : ''}
        <td class="num">${cell(x.line, x.o.id, 'line', 'warn-text')}</td><td class="num">${cell(x.owes, x.o.id, 'owes', 'warn-text')}</td>
        <td class="num sub" title="Seats a new family can take right now${x.o.guard?.anticipated ? ', counting returners we anticipate won’t return' : ''}">${x.o.guard ? `${Math.max(0, x.o.guard.buffer)} open of ${x.o.guard.capacity}${x.o.guard.anticipated ? `<div class="c2">incl. ${x.o.guard.anticipated} anticipated</div>` : ''}` : x.o.capacity != null ? `${x.o.taken ?? 0} of ${x.o.capacity} taken` : '—'}</td></tr>`).join('')}
      <tr class="tot"><td><button class="linkbtn" data-pdiv="" data-pshow="signed"><b>All divisions</b></button></td><td class="num">${sum('ret')}</td><td class="num">${sum('neu')}</td><td class="num">${sum('ret') + sum('neu')}</td>${spring ? `<td class="num">${sum('out')}</td>` : ''}<td class="num">${sum('line')}</td><td class="num">${sum('owes')}</td><td></td></tr></table></div>
    <div class="row plfilters">
      <input type="search" data-pf="q" placeholder="Search player or family" value="${esc(CS.pf.q)}" aria-label="Search players">
      <select data-pf="div" aria-label="Division"><option value="">All divisions</option>${d.offerings.map((o) => `<option value="${esc(o.id)}" ${CS.pf.div === o.id ? 'selected' : ''}>${esc(o.name)}</option>`).join('')}</select>
      <select data-pf="show" aria-label="Show">${PL_SHOW.filter(([k]) => spring || !['returners', 'all'].includes(k)).map(([k, l]) => `<option value="${k}" ${CS.pf.show === k ? 'selected' : ''}>${l}</option>`).join('')}</select>
      <select data-pf="sort" aria-label="Order"><option value="">By division</option><option value="old" ${CS.pf.sort === 'old' ? 'selected' : ''}>Sign-up order (first to last)</option><option value="new" ${CS.pf.sort === 'new' ? 'selected' : ''}>Newest sign-ups first</option></select>
      <select data-pf="who" aria-label="New or returning"><option value="">New &amp; returning</option><option value="new" ${CS.pf.who === 'new' ? 'selected' : ''}>New only</option><option value="returning" ${CS.pf.who === 'returning' ? 'selected' : ''}>Returning only</option></select>
      <select data-pf="age" aria-label="League age" id="plAge"></select>
      <span class="sub" id="plCount"></span></div>
    <div class="scroll"><table class="kt plt" id="plTable"></table></div></div></div>`;
}
/* In line: everyone waiting for a spot, by division and line position — one click from Sign-ups. */
const inLine = (p) => ['waitlisted', 'offered', 'expired', 'held'].includes(p.status) || p.hold === 'waitlist';
function inLinePanel(d) {
  const ps = d.roster.players.filter(inLine), divs = d.offerings.filter((o) => ps.some((p) => p.offering_id === o.id));
  return `<div class="panel"><div class="hd"><h2>In line</h2><span class="sub">Players waiting for a spot, in line order · forecast and settings under Setup → ${d.campaign.kind === 'spring' ? 'Waiting line' : 'Waitlist'}</span></div><div class="bd">
    ${ps.length ? `<div class="row volchips">${[['', `All ${ps.length}`], ...divs.map((o) => [o.id, `${o.name} ${ps.filter((p) => p.offering_id === o.id).length}`])].map(([id, l]) => `<button class="chip ${CS.pf.div === id ? 'on' : ''}" data-ldiv="${esc(id)}">${esc(l)}</button>`).join('')}</div>` : ''}
    <div class="row plfilters"><input type="search" data-pf="q" placeholder="Search player or family" value="${esc(CS.pf.q)}" aria-label="Search players"><span class="sub" id="plCount"></span></div>
    <div class="scroll"><table class="kt plt" id="plTable"></table></div></div></div>`;
}
/* Returners not signed up: last season's players we're holding seats for, with what the family told us.
   One click records their answer — "Not coming back" releases the seat for families in line (undo any time). */
const RET_ANS = [['', 'Everyone'], ['none', 'No answer yet'], ['yes', 'Coming back'], ['unsure', 'Not sure'], ['no', 'Not coming back']];
const retAns = (x) => (x.status === 'Not returning' ? 'no' : x.intent === 'yes' ? 'yes' : x.intent === 'unsure' ? 'unsure' : 'none');
const RET_BY = { family: 'Family', coach: 'Coach', league: 'League' };
function returnersPanel(d) {
  const all = d.roster.returners, f = CS.rf;
  const count = (k) => all.filter((x) => (!f.div || x.offering_id === f.div) && (!k || retAns(x) === k)).length;
  return `<div class="panel"><div class="hd"><h2>Returners not signed up</h2><span class="sub">Last season’s players we’re holding a spot for · record what each family tells you</span></div><div class="bd">
    <div class="row volchips" role="group" aria-label="Answer">${RET_ANS.map(([k, l]) => `<button class="chip ${f.ans === k ? 'on' : ''}" data-rans="${k}" aria-pressed="${f.ans === k}">${l} <b>${count(k)}</b></button>`).join('')}</div>
    <div class="row plfilters">
      <input type="search" data-rf="q" placeholder="Search player or family" value="${esc(f.q)}" aria-label="Search returners">
      <select data-rf="div" aria-label="Division"><option value="">All divisions</option>${d.offerings.filter((o) => all.some((x) => x.offering_id === o.id)).map((o) => `<option value="${esc(o.id)}" ${f.div === o.id ? 'selected' : ''}>${esc(o.name)}</option>`).join('')}</select>
      <span class="sub" id="rtCount"></span></div>
    ${canEdit() ? `<div class="row retbulk" id="rtBulk" hidden><b id="rtSelN"></b><span class="sub">Mark selected:</span><button class="mini" data-rbulk="yes">Coming back</button><button class="mini" data-rbulk="unsure">Not sure</button><button class="mini" data-rbulk="no">Not coming back</button><button class="linkbtn" data-rbulk="">Clear</button></div>` : ''}
    <div class="scroll"><table class="kt plt rett" id="rtTable"></table></div>
    <p class="note"><b>Not coming back</b> releases the spot we were holding, so it can go to a family in line. <b>Coming back</b> and <b>Not sure</b> keep holding it. You can change an answer any time; a family that registers comes off this list.</p></div></div>`;
}
function shownReturners() {
  const f = CS.rf, q = f.q.trim().toLowerCase();
  return CS.data.roster.returners.filter((x) => (!f.div || x.offering_id === f.div) && (!f.ans || retAns(x) === f.ans)
    && (!q || `${x.name} ${x.contact} ${x.email} ${x.phone}`.toLowerCase().includes(q)));
}
function renderReturners() {
  const el = $('rtTable'); if (!el) return;
  const d = CS.data, xs = shownReturners(), sel = CS.rsel, edit = canEdit();
  for (const id of [...sel]) if (!xs.some((x) => x.kid_id === id)) sel.delete(id);
  $('rtCount').textContent = `${xs.length} ${xs.length === 1 ? 'player' : 'players'}`;
  const prog = (x) => d.offerings.find((o) => o.id === x.offering_id)?.name ?? x.division;
  const ans = (x) => {
    const a = retAns(x), [cls, l] = { none: ['muted', x.status === 'Need to contact' ? 'Need to contact' : 'No answer yet'], yes: ['ok', 'Coming back'], unsure: ['warn', 'Not sure'], no: ['bad', 'Not coming back'] }[a];
    const by = x.intent && RET_BY[x.intent_by] ? `${RET_BY[x.intent_by]}${x.intent_at ? ` · ${esc(new Date(x.intent_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }))}` : ''}` : a === 'no' ? 'Not expected back' : '';
    return two(st(cls, l), by);
  };
  const btns = (x) => { const a = retAns(x); return [['yes', 'Yes', 'Coming back'], ['unsure', 'Not sure', 'Not sure yet'], ['no', 'No', 'Not coming back — releases their spot']].map(([k, l, t]) => `<button class="mini ${a === k ? 'on' : ''}" data-rint="${k}" data-kidr="${esc(x.kid_id)}" aria-pressed="${a === k}" title="${t}">${l}</button>`).join(''); };
  el.innerHTML = `<tr>${edit ? `<th><input type="checkbox" data-rall aria-label="Select all shown" ${xs.length && xs.every((x) => sel.has(x.kid_id)) ? 'checked' : ''}></th>` : ''}<th>Player</th><th>Division</th><th>Family</th><th>Answer</th>${edit ? '<th>Coming back?</th>' : ''}</tr>`
    + (xs.length ? xs.map((x) => `<tr class="${retAns(x) === 'no' ? 'retno' : ''}">${edit ? `<td><input type="checkbox" data-rsel="${esc(x.kid_id)}" ${sel.has(x.kid_id) ? 'checked' : ''} aria-label="Select ${esc(x.name)}"></td>` : ''}
      <td>${two(`<button class="linkbtn plname" data-kid="${esc(x.kid_id)}">${esc(x.name)}</button>`, x.prior ? esc(x.prior) : '')}</td>
      <td>${esc(prog(x))}</td>
      <td>${two(esc(x.contact || '—'), [x.phone, x.email].filter(Boolean).map((v) => `<span class="nw">${esc(v)}</span>`).join('<br>'))}</td>
      <td>${ans(x)}</td>${edit ? `<td class="retbtns">${btns(x)}</td>` : ''}</tr>`).join('')
      : `<tr><td colspan="6" class="note">No returners match.</td></tr>`);
  const bulk = $('rtBulk'); if (bulk) { bulk.hidden = !sel.size; $('rtSelN').textContent = `${sel.size} selected`; }
}
async function setIntent(kidIds, intent) {
  const sid = CS.data.campaign.season_id;
  const r = kidIds.length === 1 ? await act('POST', `/api/admin/kids/${encodeURIComponent(kidIds[0])}/intent`, { season: sid, intent })
    : await act('POST', '/api/admin/kids/intent', { season: sid, intent, kidIds });
  if (r) { CS.rsel.clear(); toast(intent === 'no' ? `Marked not coming back — spot${kidIds.length === 1 ? '' : 's'} released` : 'Saved'); loadCampaigns(); }
}
/* Two quiet lines per cell: what it is (a status dot + plain text), then the detail in muted type. */
const st = (cls, text) => `<span class="st ${cls}">${text}</span>`;
const two = (main, sub = '') => `<div class="c1">${main}</div>${sub ? `<div class="c2">${sub}</div>` : ''}`;
function payCell(p) {
  const x = p.pay, test = p.test ? ' · test' : '';
  switch (x.state) {
    case 'paid': return two(st('ok', `Paid ${dollars(x.paid)}`), test.slice(3));
    case 'free': return two(st('ok', 'No charge'));
    case 'owes': return two(st('warn', `Owes ${dollars(x.owed)}`), `${dollars(x.paid)} paid${test}`);
    case 'plan': case 'plan_late': case 'plan_failed': {
      const pct = x.total ? Math.round((100 * x.paid) / x.total) : 0;
      const head = x.state === 'plan' ? st('plan', `${dollars(x.paid)} <span class="of">of ${dollars(x.total)}</span>`) : st('bad', x.state === 'plan_late' ? 'Past due' : 'Card declined');
      const sub = `${p.family_plan ? 'Family plan' : 'Plan'} · ${x.n} of ${x.count} paid${x.next ? ` · next ${dollars(x.next.cents)} ${esc(dayLocal(x.next.due).replace(/, \d{4}$/, ''))}` : ''}${test}`;
      return `${two(head, sub)}<div class="pbar" role="img" aria-label="${pct}% paid"><i style="width:${pct}%"></i></div>`;
    }
    case 'card': return two(st('wait', 'Card saved'), `${esc(x.card.replace(/ \(exp .*\)$/, ''))} · ${dollars(x.owed)} when let in`);
    case 'checkout': return two(st('warn', 'Not paid yet'), `${dollars(x.owed)} at checkout`);
    case 'refunded': return two(st('muted', 'Refunded'));
    default: return p.status === 'returner' ? '<span class="c2">—</span>' : two(st('warn', 'No card'), x.owed ? `${dollars(x.owed)} when offered` : '');
  }
}
function shownPlayers(ignoreAge = false) {
  const d = CS.data, line = CS.section === 'inline', f = line ? { ...CS.pf, show: 'line', who: '', sort: '', age: '' } : CS.pf, q = f.q.trim().toLowerCase();
  const rets = d.roster.returners.filter((x) => x.status !== 'Not returning').map((x) => ({ ...x, est: x.status, id: `r:${x.kid_id}`, status: 'returner', returning: true, program: d.offerings.find((o) => o.id === x.offering_id)?.name ?? x.division, family: x.contact, pay: { state: 'none' } }));
  const pool = f.show === 'returners' ? rets : f.show === 'all' ? [...d.roster.players, ...rets] : d.roster.players;
  return pool.filter((p) => {
    if (f.div && p.offering_id !== f.div) return false;
    if (f.age && !ignoreAge && String(p.age ?? '?') !== f.age) return false;
    if (f.who === 'new' && p.returning) return false;
    if (f.who === 'returning' && !p.returning) return false;
    if (f.show === 'registered' && (p.status !== 'registered' || p.hold)) return false;
    if (f.show === 'line' && !inLine(p)) return false;
    if (f.show === 'checkout' && p.status !== 'pending') return false;
    if (f.show === 'owes' && !['owes', 'plan_late', 'plan_failed'].includes(p.pay.state)) return false;
    if (q && !`${p.name} ${p.family} ${p.email} ${p.phone}`.toLowerCase().includes(q)) return false;
    return true;
  }).sort(f.sort ? (a, b) => (f.sort === 'new' ? -1 : 1) * ((a.signed_up || '9').localeCompare(b.signed_up || '9') || a.name.localeCompare(b.name))
    : (a, b) => a.program.localeCompare(b.program) || (a.status === 'returner') - (b.status === 'returner') || (a.line_pos ?? 0) - (b.line_pos ?? 0) || (a.signed_up || '').localeCompare(b.signed_up || '') || a.name.localeCompare(b.name));
}
/* League ages among the players the other filters show, each with its count: "12-year-olds (14)". */
function renderAgeFilter() {
  const sel = $('plAge'); if (!sel) return;
  const n = new Map();
  for (const p of shownPlayers(true)) { const k = String(p.age ?? '?'); n.set(k, (n.get(k) || 0) + 1); }
  const cur = CS.pf.age;
  if (cur && !n.has(cur)) n.set(cur, 0);
  const keys = [...n.keys()].sort((a, b) => (a === '?') - (b === '?') || +a - +b);
  sel.innerHTML = `<option value="">All ages</option>${keys.map((k) => `<option value="${esc(k)}" ${k === cur ? 'selected' : ''}>${k === '?' ? 'Age unknown' : `${k}-year-olds`} (${n.get(k)})</option>`).join('')}`;
}
function renderPlayers() {
  const el = $('plTable'); if (!el) return;
  const d = CS.data, ps = shownPlayers(), when = (iso) => (iso ? new Date(iso.replace(' ', 'T') + (iso.includes('Z') || iso.includes('+') ? '' : 'Z')).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');
  $('plCount').textContent = `${ps.length} ${ps.length === 1 ? 'player' : 'players'}`;
  renderAgeFilter();
  const fc = (id) => d.waitlist.find((w) => w.offering_id === id)?.forecast;
  const actions = (p) => {
    if (p.status === 'returner') return '';
    const b = [], f = fc(p.offering_id);
    if (p.pay.state === 'card' && p.status === 'waitlisted' && canEdit()) b.push(`<button class="btn primary mini" data-laccept="${esc(p.id)}" data-who="${esc(p.name)}" data-due="${p.pay.owed}" data-card="${esc(p.pay.card)}" data-room="${f ? f.room : ''}" data-open="${f ? f.open : ''}" data-pos="${p.line_pos ?? ''}" data-program="${esc(p.program)}">Let in</button>`);
    if (p.offer_url) b.push(`<button class="mini" data-copy="${esc(p.offer_url)}">Copy pay link</button>`);
    if (['waitlisted', 'offered', 'expired'].includes(p.status) && !(p.pay.state === 'card' && p.status === 'waitlisted') && canEdit()) b.push(`<button class="mini" data-offer="${esc(p.id)}" data-who="${esc(p.name)}" data-due="${p.pay.owed}">${p.status === 'waitlisted' ? 'Offer the spot' : 'Offer again'}</button>`);
    if (['waitlisted', 'offered', 'expired', 'held'].includes(p.status) && canEdit()) b.push(`<button class="mini" data-remove="${esc(p.id)}">Remove</button>`);
    // Paid players the league waitlists after the fact (new players, once returners are counted).
    if (p.status === 'registered' && !p.hold && !p.returning && canEdit()) b.push(`<button class="mini" data-hold="${esc(p.id)}" data-who="${esc(p.name)}" title="Put this paid player on the waitlist: their plan payments pause and the family is emailed">Move to waitlist</button>`);
    if (p.hold === 'waitlist' && canEdit()) b.push(`<button class="btn primary mini" data-haccept="${esc(p.id)}" title="They’re in: plan payments resume and the family is emailed">Accept</button>`,
      `<button class="mini" data-hdecline="${esc(p.id)}" data-who="${esc(p.name)}" title="Refund everything paid for this player, release them, and email the family">Not placed — refund</button>`);
    return b.join(' ');
  };
  const reg = (p) => {
    const [l, c] = p.hold === 'waitlist' ? ['Waitlisted · paid', 'wait'] : p.hold === 'not_placed' ? ['Not placed', 'bad'] : REG_STATE[p.status] ?? [p.status, ''];
    const extra = p.status === 'waitlisted' && p.line_pos ? ` #${p.line_pos}` : '';
    const sub = p.status === 'returner' ? (PL_INTENT[p.intent] || (p.est === 'Need to contact' ? 'Need to contact' : 'Hasn’t responded yet')) : p.status === 'offered' ? `Pay by ${when(p.offer_expires_at)}` : p.hold === 'waitlist' ? (p.pay.state?.startsWith('plan') ? 'Plan payments paused' : 'Spot held by their payment') : p.hold === 'not_placed' ? `Refunded ${dollars(p.refunded)}` : p.status === 'registered' && p.in_se ? 'In SportsEngine' : '';
    return two(st(c, `${l}${extra}`), [sub && esc(sub), p.error && `<span class="err-text">${esc(p.error)}</span>`].filter(Boolean).join('<br>'));
  };
  const chrono = CS.section !== 'inline' && !!CS.pf.sort, n = ps.length;
  el.classList.toggle('chrono', chrono);
  el.innerHTML = `<tr>${chrono ? '<th class="num" title="Order they signed up in">#</th>' : ''}<th>Player</th><th>Division</th><th>Registration</th><th>Payment</th><th>Family</th><th>Signed up</th><th></th></tr>`
    + (ps.length ? ps.map((p, i) => `<tr class="${p.status === 'returner' ? 'pending-ret' : ''}">${chrono ? `<td class="num sub">${CS.pf.sort === 'new' ? n - i : i + 1}</td>` : ''}
      <td>${two(`<button class="linkbtn plname" ${p.kid_id ? `data-kid="${esc(p.kid_id)}"` : 'disabled'}>${esc(p.name)}</button>`, `${p.returning ? 'Returning' : 'New'}${p.age != null ? ` · ${p.age}` : ''}${p.prior ? ` · ${esc(p.prior)}` : ''}${p.assisted ? ' · <span class="chip good" title="Fayette County assistance: registration fee covered">Assistance</span>' : ''}`)}</td>
      <td>${esc(p.program)}</td><td>${reg(p)}</td><td>${payCell(p)}</td>
      <td>${two(esc(p.family || '—') + roleBadges(CS.data.orders.find((o) => o.id === p.order_id)), [p.phone, p.email].filter(Boolean).map((v) => `<span class="nw">${esc(v)}</span>`).join('<br>'))}</td>
      <td class="c2" style="white-space:nowrap" title="${esc(when(p.signed_up))}">${p.signed_up ? esc(chrono ? when(p.signed_up) : when(p.signed_up).replace(/,? \d+:\d+ [AP]M$/, '')) : ''}</td>
      <td style="white-space:nowrap">${actions(p)}</td></tr>`).join('')
      : `<tr><td colspan="${chrono ? 8 : 7}" class="note">${CS.section === 'inline' ? 'Nobody is in line.' : CS.pf.show === 'returners' ? 'Every returner we’re holding a seat for has registered.' : 'No players match.'}</td></tr>`);
}

/* Fayette County assistance: players the city approved this season. They pay only the fees tagged assist-pays
   (LFUCG); the registration fee is covered. A new player is added by name alone and recognized when their family registers. */
function assistPanel(d) {
  const xs = d.assistance || [], pays = d.assistPays || [], edit = canEdit();
  const payTxt = pays.length ? pays.map((i) => `${esc(i.name)} (${dollars(i.price_cents)})`).join(' + ') : '';
  const when = (x) => (x ? new Date(x.replace(' ', 'T') + (/[Z+]/.test(x) ? '' : 'Z')).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : '');
  const reg = (x) => x.registration ? `${st('ok', 'Registered')}<div class="c2">${x.registration.assisted ? `Paid ${dollars(x.registration.cents)} · ${when(x.registration.at)}` : `<span class="warn-text">Registered before approval — paid ${dollars(x.registration.cents)}</span>`}</div>` : `${st('muted', 'Not registered yet')}`;
  return `<div class="panel"><div class="hd"><h2>Fayette County assistance</h2>${edit ? '<button class="btn primary" data-act="addAssist">Add approved player</button>' : ''}</div><div class="bd">
    <p class="note">When the city emails that a player is approved, add them here. When their family registers them, the registration fee is covered${payTxt ? ` and they pay only <b>${payTxt}</b>` : ''}. Returning players are picked from the roster; a new player needs their name and birthdate, and is recognized when the family enters both on the form.</p>
    ${pays.length ? '' : `<p class="err-text">No fee is tagged <code>assist-pays</code>, so approved players would pay nothing at all. Under Setup → Fees, give the LFUCG fee the tag <code>assist-pays</code>.</p>`}
    <div class="scroll"><table class="kt plt"><tr><th>Player</th><th>Approved</th><th>Registration</th><th>Family on file</th><th></th></tr>
    ${xs.length ? xs.map((x) => `<tr><td>${two(`<button class="linkbtn plname" data-kid="${esc(x.kid_id)}">${esc(x.name)}</button>`, x.status ? `${x.returning ? 'Returning' : 'New'}${x.age != null ? ` · ${x.age}` : ''}${x.division ? ` · ${esc(x.division)}` : ''}${x.team ? ` · ${esc(x.team)}` : ''}` : `New${x.age != null ? ` · ${x.age}` : ''}${x.birthdate ? ` · born ${esc(x.birthdate)}` : ''}`)}</td>
      <td>${two(esc(when(x.approved_at)), esc([x.approved_by.split('@')[0], x.note].filter(Boolean).join(' · ')))}</td>
      <td>${reg(x)}</td>
      <td>${x.contact ? two(esc(x.contact.name || '—'), [x.contact.phone, x.contact.email].filter(Boolean).map((v) => `<span class="nw">${esc(v)}</span>`).join('<br>')) : '<span class="c2">—</span>'}</td>
      <td>${edit ? `<button class="mini" data-unassist="${esc(x.kid_id)}" data-who="${esc(x.name)}">Remove</button>` : ''}</td></tr>`).join('')
      : '<tr><td colspan="5" class="note">No approved players yet.</td></tr>'}</table></div></div></div>`;
}
function assistDialog() {
  const sid = CS.data.campaign.season_id;
  openDialog(`<form class="dlg" id="asForm"><h2>Add an approved player</h2>
    <div class="row volchips" role="radiogroup"><label class="chk"><input type="radio" name="askind" value="ret" checked> <span>Returning player</span></label><label class="chk"><input type="radio" name="askind" value="new"> <span>New player</span></label></div>
    <div id="asRet">${fld('Find the player', '<input type="search" id="asQ" placeholder="Type a name" autocomplete="off">')}<ul class="pickl" id="asHits"></ul></div>
    <div id="asNew" hidden><div class="row">${fld('First name', '<input type="text" name="first" autocomplete="off">')}${fld('Last name', '<input type="text" name="last" autocomplete="off">')}</div>
      ${fld('Birthdate', '<input type="date" name="dob">')}
      <p class="sub">When the family registers a player with this name and birthdate, the fee is covered.</p></div>
    ${fld('Note', '<input type="text" name="note" placeholder="Optional, e.g. city email Jan 5">')}
    <div class="row"><span class="spacer"></span><button class="btn" data-close>Cancel</button><button class="btn primary" type="submit" id="asGo" disabled>Mark approved</button></div></form>`, (dl) => {
    const f = dl.querySelector('#asForm'); let pick = null, seq = 0;
    const ready = () => { dl.querySelector('#asGo').disabled = f.elements.askind.value === 'ret' ? !pick : !(f.elements.first.value.trim() && f.elements.last.value.trim() && f.elements.dob.value); };
    f.addEventListener('change', (e) => { if (e.target.name === 'askind') { dl.querySelector('#asRet').hidden = e.target.value !== 'ret'; dl.querySelector('#asNew').hidden = e.target.value !== 'new'; } ready(); });
    f.addEventListener('input', async (e) => {
      ready();
      if (e.target.id !== 'asQ') return;
      const q = e.target.value.trim(), n = ++seq; pick = null; ready();
      if (q.length < 2) { dl.querySelector('#asHits').innerHTML = ''; return; }
      const hits = await call('GET', `/api/admin/kids/search?q=${encodeURIComponent(q)}`).catch(() => []);
      if (n !== seq) return;
      dl.querySelector('#asHits').innerHTML = hits.length ? hits.map((k) => `<li><button type="button" class="linkbtn" data-aspick="${esc(k.id)}">${esc(k.name)}</button> <span class="sub">${esc(k.birthdate || '')}</span></li>`).join('') : '<li class="sub">No player by that name — add them as a new player.</li>';
    });
    f.addEventListener('click', (e) => { const b = e.target.closest('[data-aspick]'); if (!b) return; pick = b.dataset.aspick; dl.querySelectorAll('[data-aspick]').forEach((x) => x.classList.toggle('on', x === b)); dl.querySelector('#asQ').value = b.textContent; ready(); });
    f.onsubmit = async (e) => {
      e.preventDefault();
      const ret = f.elements.askind.value === 'ret';
      const body = { seasonId: sid, note: f.elements.note.value, ...(ret ? { kidId: pick } : { first: f.elements.first.value, last: f.elements.last.value, birthdate: f.elements.dob.value }) };
      if (await act('POST', '/api/admin/assistance', body)) { dl.close(); loadCampaigns(); }
    };
  });
}

/* Test (sandbox) or live payments, for every new checkout. Orders already made keep their own account. */
function payModeDialog() {
  const d = CS.data, live = d.payments.mode === 'live';
  if (live) return openDialog(`<div class="dlg"><h2>Switch back to test mode?</h2>
    <p>New checkouts go to the Stripe sandbox: <b>families who register while it’s on pay nothing real</b>, and their registrations count anyway. Use it only before registration opens, or to rehearse.</p>
    <p class="note">Live orders already made stay live — their saved cards, payment plans and line charges keep using the live account.</p>
    <div class="row"><button class="btn" id="pmGo">Switch to test mode</button><span class="spacer"></span><button class="btn primary" data-close>Stay live</button></div></div>`, (dl) => {
    dl.querySelector('#pmGo').onclick = async () => { if (await act('POST', '/api/admin/stripe-mode', { mode: 'test' })) { dl.close(); loadCampaigns(); } };
  });
  openDialog(`<form class="dlg" id="pmF"><h2>Go live with payments?</h2>
    <p>Every new checkout, saved card and pay link will use the league’s <b>live Stripe account</b> — real cards are charged and the money goes to the league’s bank account.</p>
    <ul class="note"><li>Orders made in test mode stay test; their test cards are never charged.</li>
      <li>${d.campaign.status === 'open' ? '<b>Registration is open</b> — the next family to check out pays for real.' : 'Registration stays <b>' + esc(d.campaign.status) + '</b> until you open it. While live, admins can’t make practice checkouts on a draft.'}</li>
      <li>Applies to every registration and payment plan, not just this one.</li></ul>
    ${d.payments.liveWhy ? `<div class="alertbox">${esc(d.payments.liveWhy)}.</div>` : fld('Type LIVE to confirm', '<input type="text" name="confirm" autocomplete="off" required>')}
    <div class="row"><button class="btn primary" type="submit" ${d.payments.liveWhy ? 'disabled' : ''}>Go live</button><span class="spacer"></span><button class="btn" data-close>Cancel</button></div></form>`, (dl) => {
    dl.querySelector('#pmF').onsubmit = async (e) => {
      e.preventDefault();
      if (e.target.elements.confirm.value.trim().toUpperCase() !== 'LIVE') return toast('Type LIVE to confirm');
      if (await act('POST', '/api/admin/stripe-mode', { mode: 'live' })) { dl.close(); loadCampaigns(); }
    };
  });
}

/* What families in line read on the form and their confirmation page. */
function lineMessageDialog() {
  const c = CS.data.campaign, def = CS.data.defaultLineMessage;
  editDialog(`<form class="dlg"><h2>Message to families in line</h2>
    <p class="note">Shown to every family whose player joins the waiting line — on the form, before they save a card, and on their confirmation page — next to their place in line.</p>
    ${fld('Message', `<textarea name="msg" rows="5" maxlength="1000">${esc(c.line_message || def)}</textarea>`)}
    <button type="button" class="linkbtn" data-reset style="justify-self:start">Use the standard message</button>
    ${footer()}</form>`, (f) => act('PATCH', CA(), { name: c.name, line_message: f.elements.msg.value }, 'Saved'));
  const f = $('dlg').querySelector('form');
  f.querySelector('[data-reset]').onclick = () => { f.elements.msg.value = def; };
}

/* Let a family in from the line: charge their saved card and register the player. */
function acceptLineDialog(btn) {
  const who = btn.dataset.who, first = who.split(' ')[0], room = btn.dataset.room === '' ? null : +btn.dataset.room, open = btn.dataset.open === '' ? null : +btn.dataset.open;
  const beyond = room != null && +btn.dataset.pos > room;
  const counting = open != null && open <= 0;
  openDialog(`<div class="dlg"><h2>Let ${esc(who)} in?</h2>
    <p>We’ll charge <b>${dollars(+btn.dataset.due)}</b> to ${esc(btn.dataset.card || 'the card their family saved')}, register ${esc(first)} in ${esc(btn.dataset.program)} and email the family a receipt.</p>
    ${counting ? `<div class="alertbox">Every ${esc(btn.dataset.program)} seat is still spoken for by registered players and returners who haven’t signed up yet — letting ${esc(first)} in counts on some of those returners not coming back.${beyond ? ` ${esc(first)} is #${btn.dataset.pos}, past the ${room} your anticipated churn makes room for.` : ''}</div>` : ''}
    <p class="note">If the card is declined, the family gets a pay link good for 3 days${CS.data.mail ? ' by email' : ' (copy it from this list — email isn’t set up yet)'}.</p>
    <div class="row"><button class="btn primary" id="lGo">Charge &amp; register</button><span class="spacer"></span><button class="btn" data-close>Cancel</button></div></div>`, (dl) => {
    dl.querySelector('#lGo').onclick = async (e) => {
      e.target.disabled = true; e.target.textContent = 'Charging…';
      const r = await act('POST', CA(`/line/${encodeURIComponent(btn.dataset.laccept)}/accept`), {});
      dl.close(); loadCampaigns();
      if (r?.url) openDialog(`<div class="dlg"><h2>Card declined</h2><p>${esc(r.message)}</p><input type="text" value="${esc(r.url)}" readonly onclick="this.select()">
        <div class="row"><button class="btn primary" id="copyLink">Copy pay link</button><span class="spacer"></span><button class="btn" data-close>Close</button></div></div>`,
        (d2) => { d2.querySelector('#copyLink').onclick = () => navigator.clipboard?.writeText(r.url).then(() => toast('Copied')); });
      else if (r?.message) toast(r.message);
    };
  });
}

/* Anticipated churn: the share of returners still expected back who won't sign up. Moving up into a division
   (T-Ball → Rookie) usually loses more than a second year in the same one. */
function churnDialog() {
  const ch = CS.data.churn, c = CS.data.campaign;
  const out = (r, up, stay) => Math.floor((r.up * up + r.stay * stay) / 100);
  editDialog(`<form class="dlg churndlg"><h2>Anticipated churn</h2>
    <p class="note">Of the returners we’re holding seats for, the percent we anticipate won’t return. It guides the waiting line — “Likely” and what families are told — and, if you turn on day-one seats below, how many new families get in right away. Families who answered <b>yes</b> on the interest check count as coming back.</p>
    <div class="fld2">${fld('Moving up into a new division', `<input type="number" name="up" min="0" max="100" step="1" value="${ch.up}">`, '% — e.g. T-Ball → Rookie')}${fld('Staying in the same division', `<input type="number" name="stay" min="0" max="100" step="1" value="${ch.stay}">`, '% — e.g. a second year of Rookie')}</div>
    <div class="scroll"><table class="kt"><tr><th>Division</th><th class="num">Moving up</th><th class="num">Staying</th><th class="num">Up %</th><th class="num">Stay %</th><th class="num">Anticipated not returning</th></tr>
    ${ch.divisions.map((r) => `<tr data-div="${esc(r.divisionId)}"><td>${esc(r.name)}</td><td class="num">${r.up}</td><td class="num">${r.stay}</td>
      <td class="num"><input type="number" class="mini-in" name="up-${esc(r.divisionId)}" min="0" max="100" step="1" placeholder="${ch.up}" value="${r.rates ? r.rates.up : ''}" aria-label="${esc(r.name)} moving up percent"></td>
      <td class="num"><input type="number" class="mini-in" name="stay-${esc(r.divisionId)}" min="0" max="100" step="1" placeholder="${ch.stay}" value="${r.rates ? r.rates.stay : ''}" aria-label="${esc(r.name)} staying percent"></td>
      <td class="num"><b data-out>${r.expectedOut}</b></td></tr>`).join('')}</table></div>
    <p class="note">Leave a division blank to use the defaults above.</p>
    <div class="dayone"><label class="chk"><input type="checkbox" name="cseats" ${c.churn_seats ? 'checked' : ''}> <b>Day-one seats:</b> let new families in right away, up to the number we anticipate won’t return</label>
      <small class="sub">New families register and pay immediately until those seats are gone, then join the line. If more returners come back than anticipated, a division can end up with more players than seats — be ready to add a roster spot or a team.</small></div>
    <label class="chk"><input type="checkbox" name="lcard" ${c.line_card ? 'checked' : ''}> Families joining the line save a card (charged only when you let them in)</label>
    ${footer()}</form>`, (f) => {
    const num = (n) => (f.elements[n].value === '' ? null : +f.elements[n].value);
    const div = {};
    for (const r of ch.divisions) { const up = num(`up-${r.divisionId}`), stay = num(`stay-${r.divisionId}`); if (up != null || stay != null) div[r.divisionId] = { up: up ?? num('up') ?? 0, stay: stay ?? num('stay') ?? 0 }; }
    return act('PATCH', CA(), { name: c.name, churn: { up: num('up') ?? 0, stay: num('stay') ?? 0, div }, line_card: f.elements.lcard.checked, churn_seats: f.elements.cseats.checked }, 'Saved');
  });
  // Live totals as they type.
  const f = $('dlg').querySelector('form');
  f.addEventListener('input', () => {
      const num = (n, d) => (f.elements[n].value === '' ? d : +f.elements[n].value);
      for (const r of ch.divisions) {
        const up = num(`up-${r.divisionId}`, num('up', 0)), stay = num(`stay-${r.divisionId}`, num('stay', 0));
        f.querySelector(`[data-div="${CSS.escape(r.divisionId)}"] [data-out]`).textContent = out(r, up, stay);
        f.elements[`up-${r.divisionId}`].placeholder = num('up', 0); f.elements[`stay-${r.divisionId}`].placeholder = num('stay', 0);
      }
  });
}

function offerDialog(btn) {
  const d = CS.data;
  openDialog(`<form class="dlg" id="offerF"><h2>Offer ${esc(btn.dataset.who)} a spot</h2>
    <p>The family gets a personal link to pay ${dollars(+btn.dataset.due)} and claim the spot. When they pay, ${esc(btn.dataset.who.split(' ')[0])} is registered automatically.</p>
    <div class="row"><label for="offerHours">They have</label><select id="offerHours" style="width:auto">${d.offerHours.map((h) => `<option value="${h}" ${h === 48 ? 'selected' : ''}>${OFFER_LABEL[h] ?? `${h} hours`}</option>`).join('')}</select><span class="sub">to pay</span></div>
    <p class="note">${d.mail ? 'We’ll email the link to the family.' : 'Email isn’t set up yet, so you’ll get the link to copy and send yourself.'}${btn.textContent.includes('again') ? ' The earlier link stops working.' : ''}</p>
    <div class="row"><button class="btn primary" type="submit">Offer the spot</button><span class="spacer"></span><button class="btn" data-close>Cancel</button></div></form>`, (dl) => {
    dl.querySelector('#offerF').onsubmit = async (e) => {
      e.preventDefault();
      const r = await act('POST', CA(`/players/${encodeURIComponent(btn.dataset.offer)}/offer`), { hours: +dl.querySelector('#offerHours').value });
      if (!r) return;
      dl.close();
      loadCampaigns();
      if (!r.url) return;
      openDialog(`<div class="dlg"><h2>${r.emailed ? 'Offer sent' : 'Pay link'}</h2>
        <p>${r.emailed ? `Emailed to <b>${esc(r.emailed)}</b>.` : r.emailError ? `<span class="err-text">The email didn’t send (${esc(r.emailError)}).</span> Send this link to the family yourself.` : 'Send this link to the family.'}
          It works until <b>${esc(new Date(r.expiresAt).toLocaleString())}</b>.</p>
        <input type="text" value="${esc(r.url)}" readonly onclick="this.select()"><div class="row"><button class="btn primary" id="copyLink">Copy</button><span class="spacer"></span><button class="btn" data-close>Close</button></div></div>`,
        (d2) => { d2.querySelector('#copyLink').onclick = () => navigator.clipboard?.writeText(r.url).then(() => toast('Copied')); });
    };
  });
}

function shownOrders() {
  const f = CS.filter, os = CS.data.orders;
  if (f === 'all') return os;
  if (f === 'unsynced') return os.filter((o) => o.status === 'paid' && !o.se_synced_at);
  if (f === 'waitlisted') return os.filter((o) => o.players.some((p) => ['waitlisted', 'offered'].includes(p.status)));
  return os.filter((o) => o.status === f);
}
const ORDER_STATUS = { paid: ['Paid', 'ok'], pending: ['Checking out', 'need'], waitlisted: ['Waitlist', 'wait'], held: ['Saving card', 'need'], refunded: ['Refunded', 'need'], cancelled: ['Abandoned', ''] };
/* Notes stay out of the way: an icon to add one, the note itself (click to edit) once there is one. */
const NOTE_ICON = '<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="M4 3h9l3 3v11H4z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M7 9h6M7 12h6M7 15h3" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
function noteHtml(o) {
  return o.admin_notes
    ? `<button class="notebtn has" data-note title="Edit note">${NOTE_ICON}<span>${esc(o.admin_notes)}</span></button>`
    : `<button class="notebtn" data-note title="Add a note" aria-label="Add a note">${NOTE_ICON}</button>`;
}
function openNote(cell) {
  const o = CS.data.orders.find((x) => x.id === cell.closest('[data-ord]').dataset.ord);
  cell.innerHTML = `<div class="noteedit"><textarea rows="3" aria-label="Note" placeholder="Note for the league (families don’t see it)">${esc(o.admin_notes)}</textarea>
    <div class="row"><button class="btn primary" data-notesave>Save</button><button class="linkbtn" data-notecancel>Cancel</button></div></div>`;
  const ta = cell.querySelector('textarea'); ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length);
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') cell.querySelector('[data-notecancel]').click();
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) cell.querySelector('[data-notesave]').click();
  });
}
async function saveNote(cell, save) {
  const o = CS.data.orders.find((x) => x.id === cell.closest('[data-ord]').dataset.ord);
  if (save) {
    const v = cell.querySelector('textarea').value.trim();
    if (v !== (o.admin_notes || '') && await act('PATCH', CA(`/orders/${encodeURIComponent(o.id)}`), { admin_notes: v }, v ? 'Note saved' : 'Note removed')) o.admin_notes = v;
  }
  cell.innerHTML = noteHtml(o);
  cell.querySelector('[data-note]').focus();
}
/* ---------- volunteers: what each family offered to help with (the family "Are you interested in…" boxes) ---------- */
const ROLE_SHORT = [[/head coach/i, 'Head coach', 'good'], [/assist/i, 'Asst. coach', 'good'], [/team mom|team parent/i, 'Team mom', ''], [/sponsor/i, 'Sponsor', ''], [/umpir/i, 'Umpire', ''], [/board/i, 'Board', '']];
const roleShort = (opt) => (ROLE_SHORT.find(([re]) => re.test(opt)) || [null, opt.length > 24 ? `${opt.slice(0, 22)}…` : opt, '']);
const volunteerQs = (d) => d.questions.filter((q) => q.scope === 'family' && q.type === 'multi' && q.options.length);
// A family's other answers that say what they bring (experience, a spouse who'll help) — the free-text family questions.
const noteQs = (d) => d.questions.filter((q) => q.scope === 'family' && ['text', 'textarea'].includes(q.type));
const ownRoles = (o, d) => volunteerQs(d).flatMap((q) => [].concat(o.answers?.[q.id] ?? []).filter((v) => q.options.includes(v)));
const famKey = (o) => String(o.guardian?.email || o.id).trim().toLowerCase();
// What a family offered, across all their registrations (a second order for a sibling often skips the boxes).
function orderRoles(o, d = CS.data) {
  if (!o) return [];
  const k = famKey(o), opts = [...new Set(volunteerQs(d).flatMap((q) => q.options))];
  const mine = new Set(d.orders.filter((x) => LIVE_ORDER.includes(x.status) && famKey(x) === k).flatMap((x) => ownRoles(x, d)));
  if (!LIVE_ORDER.includes(o.status)) ownRoles(o, d).forEach((v) => mine.add(v));
  return opts.filter((v) => mine.has(v));
}
function roleBadges(o) {
  const r = orderRoles(o);
  return r.length ? `<div class="roles">${r.map((v) => { const [, l, c] = roleShort(v); return `<span class="pill role ${c}" title="${esc(v)}">${esc(l)}</span>`; }).join('')}</div>` : '';
}
const LIVE_ORDER = ['paid', 'waitlisted', 'held'];
// One row per family (by parent email), with every player and note from all their registrations.
function volunteerFamilies(d) {
  const by = new Map();
  for (const o of d.orders.filter((x) => LIVE_ORDER.includes(x.status))) by.set(famKey(o), [...(by.get(famKey(o)) ?? []), o]);
  return [...by.values()].map((os) => {
    const o = os.find((x) => ownRoles(x, d).length) || os[0];
    return { o, roles: orderRoles(o, d), players: os.flatMap((x) => x.players.filter((p) => !['cancelled', 'pending'].includes(p.status))),
      notes: noteQs(d).map((q) => [q.label, [...new Set(os.map((x) => String(x.answers?.[q.id] ?? '').trim()).filter(Boolean))].join(' / ')]).filter(([, v]) => v) };
  }).filter((x) => x.roles.length);
}
function volunteersPanel(d) {
  CS.vf = CS.vf || { role: '', div: '' };
  const opts = [...new Set(volunteerQs(d).flatMap((q) => q.options))];
  if (!opts.length) return `<div class="panel"><div class="hd"><h2>Volunteers</h2></div><div class="bd"><p class="lead">This registration doesn’t ask families how they’d like to help.</p><p class="note">Add a <b>Once per family</b> question with checkboxes (e.g. “Are you interested in…” Head coaching, Assistant coaching…) under <b>Questions</b>, and everyone who ticks one shows up here.</p></div></div>`;
  const count = (v) => volunteerFamilies(d).filter((f) => f.roles.includes(v)).length;
  return `<div class="panel"><div class="hd"><h2>Volunteers</h2><div class="row">
      <select id="volDiv" style="width:auto" aria-label="Division"><option value="">Every division</option>${d.offerings.map((o) => `<option value="${esc(o.id)}" ${CS.vf.div === o.id ? 'selected' : ''}>${esc(o.name)}</option>`).join('')}</select>
      <button class="btn" data-act="volcsv">Download CSV</button></div></div>
    <div class="bd"><p class="note">Families who ticked a box on “${esc(volunteerQs(d)[0].label)}” when they registered. Paid and waitlisted registrations only.</p>
      <div class="row volchips" role="group" aria-label="Show">${[['', 'Everyone', volunteerFamilies(d).length], ...opts.map((v) => [v, roleShort(v)[1], count(v)])].map(([v, l, n]) => `<button class="chip ${CS.vf.role === v ? 'on' : ''}" data-vrole="${esc(v)}" aria-pressed="${CS.vf.role === v}" title="${esc(v || 'Everyone who ticked anything')}">${esc(l)} <b>${n}</b></button>`).join('')}</div>
      <div class="scroll"><table class="kt" id="volTable"></table></div></div></div>`;
}
function shownVolunteers() {
  const d = CS.data, f = CS.vf || { role: '', div: '' };
  const rank = (x) => Math.min(...x.roles.map((v) => { const i = ROLE_SHORT.findIndex(([re]) => re.test(v)); return i < 0 ? 99 : i; }));
  return volunteerFamilies(d).filter((x) => (!f.role || x.roles.includes(f.role)) && (!f.div || x.players.some((p) => p.offering_id === f.div)))
    .sort((a, b) => rank(a) - rank(b) || `${a.o.guardian.lastName}`.localeCompare(`${b.o.guardian.lastName}`));
}
function renderVolunteers() {
  const el = $('volTable'); if (!el) return;
  const vs = shownVolunteers();
  el.innerHTML = '<tr><th>Family</th><th>Wants to help with</th><th>Players</th><th>What they told us</th></tr>'
    + (vs.length ? vs.map((x) => `<tr data-ord="${esc(x.o.id)}">
      <td><b>${esc(`${x.o.guardian.firstName} ${x.o.guardian.lastName}`)}</b><div class="sub"><span class="nw">${esc(x.o.guardian.email)}</span><br><span class="nw">${esc(x.o.guardian.phone || '')}</span></div></td>
      <td>${roleBadges(x.o)}</td>
      <td>${x.players.map((p) => `<div><button class="linkbtn" ${p.kid_id ? `data-kid="${esc(p.kid_id)}"` : 'disabled'}>${esc(p.first_name)} ${esc(p.last_name)}</button> <span class="sub">${esc(p.program || '')}</span></div>`).join('')}</td>
      <td class="volnote">${x.notes.map(([l, v]) => `<div>${x.notes.length > 1 ? `<span class="sub">${esc(l)}:</span> ` : ''}${esc(v)}</div>`).join('') || '<span class="sub">—</span>'}</td></tr>`).join('')
      : '<tr><td colspan="4" class="note">Nobody matches.</td></tr>');
}
function volunteersCsv() {
  const d = CS.data, q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const nq = noteQs(d);
  const rows = [['Parent', 'Email', 'Phone', 'Wants to help with', 'Players', 'Divisions', ...nq.map((x) => x.label)],
    ...shownVolunteers().map((x) => [`${x.o.guardian.firstName} ${x.o.guardian.lastName}`, x.o.guardian.email, x.o.guardian.phone, x.roles.join('; '),
      x.players.map((p) => `${p.first_name} ${p.last_name}`).join('; '), [...new Set(x.players.map((p) => p.program))].join('; '), ...nq.map((qq) => x.o.answers?.[qq.id] ?? '')])];
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([rows.map((r) => r.map(q).join(',')).join('\r\n')], { type: 'text/csv' }));
  a.download = `volunteers-${d.campaign.slug}${CS.vf?.role ? `-${roleShort(CS.vf.role)[1].toLowerCase().replace(/[^a-z]+/g, '-')}` : ''}.csv`;
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function renderOrders() {
  const el = $('ordTable'); if (!el) return;
  const os = shownOrders();
  el.innerHTML = '<tr><th>Placed</th><th>Family</th><th>Players</th><th class="num">Amount</th><th>Status</th><th title="Tick once this family is entered in SportsEngine. “Export new” leaves ticked families out.">In SportsEngine</th><th><span class="vh">Notes</span></th></tr>'
    + (os.length ? os.map((o) => {
      const [sl, sc] = ORDER_STATUS[o.status] ?? [o.status, ''];
      return `<tr data-ord="${esc(o.id)}"><td class="sub" style="white-space:nowrap">${esc(whenLocal(o.created_at.replace(' ', 'T') + (o.created_at.includes('Z') ? '' : 'Z')))}</td>
      <td><b>${esc(`${o.guardian.firstName} ${o.guardian.lastName}`)}</b>${roleBadges(o)}<div class="sub">${esc(o.guardian.email)}<br>${esc(o.guardian.phone)}</div></td>
      <td>${o.players.map((p) => `<div class="oplayer"><button class="linkbtn" ${p.kid_id ? `data-kid="${esc(p.kid_id)}"` : 'disabled'}>${esc(p.first_name)} ${esc(p.last_name)}</button>
        <span class="sub">${esc(p.program)}${p.prior_match === 'new' ? ' · new' : p.prior_match ? ' · returning' : ''}${p.status !== 'registered' ? ` · ${esc(p.status)}` : ''}</span>${p.wait_pos ? ` <span class="pill wait">waitlist #${p.wait_pos}</span>` : ''}</div>`).join('')}</td>
      <td class="num">${dollars(o.total_cents)}${o.stripe_mode === 'test' ? '<div class="sub">test</div>' : ''}</td>
      <td><span class="tag ${sc}">${esc(sl)}</span>${['paid', 'waitlisted'].includes(o.status) || o.emails?.sent ? `<div><button class="linkbtn ordmail ${o.emails?.confirmed ? '' : 'warn'}" data-emails title="See every email this family got">${o.emails?.confirmed ? '✉ Confirmation sent' : '✉ No confirmation yet'}${o.emails?.sent > 1 ? ` · ${o.emails.sent} emails` : ''}</button></div>` : ''}</td>
      <td><input type="checkbox" data-synced ${o.se_synced_at ? 'checked' : ''} ${o.status === 'paid' ? '' : 'disabled'} aria-label="Entered in SportsEngine"
        title="${o.status === 'paid' ? 'Tick once this family is entered in SportsEngine' : 'Only paid registrations go into SportsEngine'}"></td>
      <td class="notecell">${noteHtml(o)}</td></tr>`;
    }).join('') : '<tr><td colspan="7" class="note">No orders here.</td></tr>');
}

/* ---------- the league's waitlist for paid players ---------- */
function holdDialog(id, who) {
  openDialog(`<div class="dlg"><h2>Move ${esc(who)} to the waitlist?</h2>
    <p>Their payment holds the spot. If they’re on a payment plan, the family’s remaining payments <b>pause</b> until you accept them.</p>
    <p>The family is emailed that ${esc(who.split(' ')[0])} is on the waitlist, that payments are paused, and that they’ll get a full refund if not placed.</p>
    <div class="row dlgfoot"><button class="btn primary" type="button" data-go>Move to waitlist &amp; email family</button><span class="spacer"></span><button class="btn" data-close>Cancel</button></div></div>`, (dl) => {
    const b = dl.querySelector('[data-go]');
    b.onclick = async () => { b.disabled = true; if (await act('POST', CA(`/players/${encodeURIComponent(id)}/hold`), {})) { dl.close(); loadCampaigns(); } else b.disabled = false; };
  });
}
function declineDialog(id, who) {
  const first = esc(who.split(' ')[0]);
  openDialog(`<div class="dlg"><h2>Not placing ${esc(who)}?</h2>
    <p>This refunds <b>everything paid for ${first}</b> back to the card, cancels the registration, and emails the family. On a family payment plan, the rest of the plan is lowered by ${first}’s share.</p>
    <p class="note">This can’t be undone.</p>
    <div class="row dlgfoot"><button class="btn danger" type="button" data-go>Refund in full &amp; email family</button><span class="spacer"></span><button class="btn" data-close>Cancel</button></div></div>`, (dl) => {
    const b = dl.querySelector('[data-go]');
    b.onclick = async () => { b.disabled = true; b.textContent = 'Refunding…'; if (await act('POST', CA(`/players/${encodeURIComponent(id)}/decline`), {})) { dl.close(); loadCampaigns(); } else { b.disabled = false; b.textContent = 'Refund in full & email family'; } };
  });
}

/* ---------- the emails a family got for one registration, exactly as sent ---------- */
const MAIL_KIND = { confirmation: 'Registration confirmation', offer: 'Waitlist spot offered', declined: 'Card declined', upcoming: 'Payment coming up', failed: 'Payment didn’t go through', reminder: 'Payment reminder', custom: 'Email from the league', waitlisted: 'Moved to the waitlist', accepted: 'Accepted from the waitlist', not_placed: 'Not placed — refunded' };
// The email itself, in a sandboxed frame so its styles (and anything in it) stay out of the page.
const mailFrame = (html) => `<iframe class="mailframe" sandbox="" referrerpolicy="no-referrer" srcdoc="${esc(`<!doctype html><meta charset="utf-8"><base target="_blank"><body style="margin:12px;background:#fff">${html}</body>`)}"></iframe>`;
async function emailsDialog(orderId) {
  const d = await act('GET', CA(`/orders/${encodeURIComponent(orderId)}/emails`)); if (!d) return;
  const o = CS.data.orders.find((x) => x.id === orderId), fam = o ? `${o.guardian.firstName} ${o.guardian.lastName}` : 'this family';
  const sentConf = d.emails.some((m) => m.kind === 'confirmation' && m.ok);
  openDialog(`<div class="dlg maildlg"><h2>Emails to ${esc(fam)}</h2>
    <p class="sub">Every email this family got for this registration, exactly as it was sent.${o?.guardian.email ? ` Sent to ${esc(o.guardian.email)}.` : ''}</p>
    ${d.emails.length ? `<div class="maillist">${d.emails.map((m, i) => `<details class="mailitem" ${i === 0 ? 'open' : ''}>
      <summary><b>${esc(MAIL_KIND[m.kind] || m.kind)}</b> <span class="sub">${esc(whenLocal(m.sent_at))} · to ${esc(m.to_email)}${m.actor && !['registration', 'plans'].includes(m.actor) ? ` · sent by ${esc(m.actor)}` : ''}</span>
        ${m.ok ? '<span class="tag ok">Sent</span>' : `<span class="tag bad" title="${esc(m.error)}">Failed</span>`}</summary>
      ${m.ok ? '' : `<p class="note err">${esc(m.error)}</p>`}
      <div class="mailsubj"><span class="sub">Subject</span> ${esc(m.subject)}</div>${mailFrame(m.html)}</details>`).join('')}</div>`
      : '<p class="note">No emails sent for this registration yet.</p>'}
    ${d.preview ? `<details class="mailitem" ${d.emails.length ? '' : 'open'}><summary><b>${sentConf ? 'The confirmation as it would read today' : 'Preview: the confirmation this family will get'}</b> <span class="sub">not sent — reflects payments and changes since</span></summary>
      <div class="mailsubj"><span class="sub">Subject</span> ${esc(d.preview.subject)}</div>${mailFrame(d.preview.html)}</details>` : ''}
    <div class="row dlgfoot">${d.preview ? `<button class="btn ${sentConf ? '' : 'primary'}" type="button" data-sendconf>${sentConf ? 'Send the confirmation again' : 'Send the confirmation'}</button>` : ''}<span class="spacer"></span><button class="btn" data-close>Close</button></div></div>`, (dl) => {
    const b = dl.querySelector('[data-sendconf]');
    if (b) b.onclick = async () => {
      if (sentConf && !b.dataset.armed) { b.dataset.armed = '1'; b.textContent = `Send it again to ${o?.guardian.email || 'the family'}?`; return; }
      b.disabled = true;
      if (await act('POST', CA(`/orders/${encodeURIComponent(orderId)}/confirmation`), {})) { await loadCampaigns(); emailsDialog(orderId); } else b.disabled = false;
    };
  });
}

/* ---------- edit dialogs ---------- */
const fld = (label, control, hint = '') => `<label class="fld"><span>${label}</span>${control}${hint ? `<small>${hint}</small>` : ''}</label>`;
const progChecks = (chosen, allLabel) => `<fieldset class="fld checks"><legend>${allLabel}</legend>${CS.data.offerings.map((o) => `<label class="chk"><input type="checkbox" name="prog" value="${esc(o.id)}" ${chosen.includes(o.id) ? 'checked' : ''}> ${esc(o.name)}</label>`).join('')}<small>Leave all unticked for every program.</small></fieldset>`;
const checkedProgs = (f) => [...f.querySelectorAll('[name=prog]:checked')].map((x) => x.value);
function footer(delLabel) {
  return `<div class="row dlgfoot"><button class="btn primary" type="submit">Save</button><button class="btn" data-close>Cancel</button><span class="spacer"></span>${delLabel ? `<button class="btn danger" type="button" data-del>${delLabel}</button>` : ''}</div>`;
}
// Shared wiring: submit → save, delete needs a second click.
function editDialog(html, save, del) {
  openDialog(html, (dl) => {
    const f = dl.querySelector('form');
    f.onsubmit = async (e) => { e.preventDefault(); if (await save(f)) { dl.close(); loadCampaigns(); } };
    const db = f.querySelector('[data-del]');
    if (db) db.onclick = async () => {
      if (!db.dataset.armed) { db.dataset.armed = '1'; db.textContent = 'Click again to delete'; return; }
      if (await del()) { dl.close(); loadCampaigns(); }
    };
    f.querySelector('input:not([type=checkbox]):not([type=radio]),textarea')?.focus();
  });
}

function detailsDialog() {
  const c = CS.data.campaign, local = (iso) => (iso ? new Date(new Date(iso).getTime() - new Date(iso).getTimezoneOffset() * 6e4).toISOString().slice(0, 16) : '');
  editDialog(`<form class="dlg"><h2>Registration details</h2>
    ${fld('Name', `<input type="text" name="name" value="${esc(c.name)}" required>`)}
    ${fld('Status', `<select name="status">${Object.entries(STATUS).map(([k, v]) => `<option value="${k}" ${c.status === k ? 'selected' : ''}>${v.label} — ${v.line}</option>`).join('')}</select>`)}
    ${fld('Season', `<select name="season"><option value="">None — standalone (summer team, fall league)</option>${S.st.seasons.map((s) => `<option value="${esc(s.id)}" ${s.id === c.season_id ? 'selected' : ''}>${s.year}</option>`).join('')}</select>`)}
    ${fld('Type', `<select name="kind">${Object.entries(KINDS).map(([k, [l]]) => `<option value="${k}" ${c.kind === k ? 'selected' : ''}>${l}</option>`).join('')}</select>`, 'Spring league turns on returner seats, protection and interest checks.')}
    ${fld('Web address', `<div class="prefix"><span>/register/</span><input type="text" name="slug" value="${esc(c.slug)}" required></div>`, 'Changing it breaks links you’ve already sent.')}
    ${fld('Intro at the top of the form', `<textarea name="intro" rows="3">${esc(c.intro)}</textarea>`)}
    ${fld('Message after a family registers', `<textarea name="conf" rows="3">${esc(c.confirmation)}</textarea>`)}
    ${fld('Note for families joining the waitlist', `<textarea name="newnote" rows="8">${esc(c.new_notice || '')}</textarea>`, 'Shown only when a player will go onto the waitlist; the family ticks a box to say they’ve read it before saving their card. Also in their confirmation email. Blank paragraphs separate; lines starting with “- ” become bullets. Leave empty for no note.')}
    ${footer()}</form>`, (f) => {
    const v = (n) => f.elements[n].value, iso = (x) => (x ? new Date(x).toISOString() : null);
    return act('PATCH', CA(), { name: v('name'), slug: v('slug').trim(), status: v('status'), season_id: v('season') || null, kind: v('kind'), intro: v('intro'), confirmation: v('conf'), new_notice: v('newnote') }, 'Saved');
  });
}

function programDialog(o) {
  const c = CS.data.campaign, divs = c.season_id === S.sid ? S.st.divisions : [];
  editDialog(`<form class="dlg"><h2>${o.id ? esc(o.name) : 'New division'}</h2>
    ${fld('Name', `<input type="text" name="name" value="${esc(o.name)}" required>`)}
    ${fld('Description', `<input type="text" name="description" value="${esc(o.description)}" placeholder="Optional — shown under the name">`)}
    ${fld('Players go to', `<select name="division"><option value="">Nowhere — standalone</option>${divs.map((x) => `<option value="${esc(x.id)}" ${x.id === o.division_id ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}${o.division_id && !divs.some((x) => x.id === o.division_id) ? `<option value="${esc(o.division_id)}" selected>${esc(o.division_id)}</option>` : ''}</select>`, 'Where registered players are placed for the season. It doesn’t limit signups — spots below do.')}
    <div class="fld2">${fld('Youngest (league age)', `<input type="number" name="min" value="${esc(o.min_age ?? '')}" min="3" max="19">`)}${fld('Oldest', `<input type="number" name="max" value="${esc(o.max_age ?? '')}" min="3" max="19">`)}</div>
    <fieldset class="fld radios"><legend>Registration</legend>${Object.entries(REG_MODES).map(([k, [l, h]]) => `<label class="chk"><input type="radio" name="mode" value="${k}" ${o.reg_mode === k ? 'checked' : ''}> <span><b>${l}</b> <small>${h}</small></span></label>`).join('')}</fieldset>
    ${CS.data.campaign.kind === 'spring' ? `<div class="spotbox" data-show="open">
      <label class="chk"><input type="checkbox" name="protect" ${o.protect_at != null ? 'checked' : ''}> <span><b>Protect returning players’ seats</b>
        <small>When the buffer — open seats in the division, minus returners who haven’t registered yet and anyone waiting — drops to the number below, new players go to the waitlist while returners keep registering.${o.guard ? ` Right now: ${o.guard.capacity - o.guard.registered} open − ${o.guard.outstanding} returners${o.guard.waitlist ? ` − ${o.guard.waitlist} waiting` : ''} = <b>${o.guard.buffer}</b>.` : ''}</small></span></label>
      <div data-show="protect">${fld('Start protecting at a buffer of', `<input type="number" name="protectAt" value="${esc(o.protect_at ?? 10)}" min="0" max="500" style="max-width:120px">`, 'For example 10: once only 10 seats are left beyond the returners still out, new players wait.')}</div>
    </div>` : ''}
    <div class="spotbox" data-show="open">
      ${fld('Spots for new players', `<input type="number" name="cap" value="${esc(o.capacity ?? '')}" min="0" placeholder="No limit" style="max-width:160px">`, `Leave blank for no limit. Returning players we’re holding seats for always get in and don’t use a spot.${o.id ? ` Taken now: ${o.taken} (${o.new_registered} registered${o.waitlisted ? `, ${o.waitlisted} waiting` : ''}).` : ''}`)}
      <fieldset class="fld radios"><legend>When the spots are gone</legend>
        <label class="chk"><input type="radio" name="whenfull" value="waitlist" ${o.when_full !== 'close' ? 'checked' : ''}> <span><b>Start a waitlist</b> <small>New players sign up free and wait in line; you offer spots from the Waitlist section.</small></span></label>
        <label class="chk"><input type="radio" name="whenfull" value="close" ${o.when_full === 'close' ? 'checked' : ''}> <span><b>Stop taking registrations</b> <small>Families see that this division is full.</small></span></label></fieldset>
    </div>
    ${footer(o.id && 'Delete division')}</form>`, (f) => {
    const v = (n) => f.elements[n].value, num = (n) => (v(n) === '' ? null : parseInt(v(n), 10));
    return act(o.id ? 'PATCH' : 'POST', CA(o.id ? `/programs/${encodeURIComponent(o.id)}` : '/programs'), { name: v('name'), description: v('description'), division_id: v('division') || null, min_age: num('min'), max_age: num('max'), capacity: num('cap'), reg_mode: f.querySelector('[name=mode]:checked').value, when_full: f.querySelector('[name=whenfull]:checked').value,
      ...(f.elements.protect ? { protect_at: f.elements.protect.checked ? Math.max(0, parseInt(v('protectAt'), 10) || 0) : null } : {}) }, o.id ? 'Saved' : 'Division added');
  }, () => act('DELETE', CA(`/programs/${encodeURIComponent(o.id)}`), undefined, 'Division deleted'));
  // Spots only matter while the program is open.
  const f = $('dlg').querySelector('form'), sync = () => {
    const open = f.querySelector('[name=mode]:checked').value === 'open';
    f.querySelectorAll('[data-show=open]').forEach((x) => (x.hidden = !open));
    const p = f.querySelector('[data-show=protect]'); if (p) p.hidden = !f.elements.protect.checked;
  };
  f.addEventListener('change', sync); sync();
}

function itemDialog(i) {
  editDialog(`<form class="dlg"><h2>${i.id ? esc(i.name) : 'New fee'}</h2>
    ${fld('Name', `<input type="text" name="name" value="${esc(i.name)}" required>`)}
    ${fld('Description', `<input type="text" name="description" value="${esc(i.description)}" placeholder="Optional — shown to families">`)}
    <div class="fld2">${fld('Price per player', `<div class="prefix"><span>$</span><input type="number" name="price" value="${(i.price_cents / 100).toFixed(2)}" step="0.01" min="0" required></div>`)}
      ${fld('Most per player', `<input type="number" name="max" value="${i.max_qty}" min="1" max="99">`, '1 = a checkbox')}</div>
    <fieldset class="fld radios"><legend>Families</legend>
      <label class="chk"><input type="radio" name="req" value="1" ${i.required ? 'checked' : ''}> <span><b>Must pay it</b> <small>Added to every player automatically.</small></span></label>
      <label class="chk"><input type="radio" name="req" value="0" ${i.required ? '' : 'checked'}> <span><b>Can choose it</b> <small>An optional add-on.</small></span></label></fieldset>
    ${progChecks(i.offering_ids, 'Charged for')}
    ${fld('Tag', `<input type="text" name="tag" value="${esc(i.tag)}" placeholder="Optional, e.g. volunteer-exempt">`, 'Follows the purchase onto the kid’s record and the export.')}
    <label class="chk"><input type="checkbox" name="active" ${i.active ? 'checked' : ''}> Offered on the form</label>
    ${footer(i.id && 'Delete fee')}</form>`, (f) => {
    const v = (n) => f.elements[n].value, req = f.querySelector('[name=req]:checked').value === '1';
    return act(i.id ? 'PATCH' : 'POST', CA(i.id ? `/items/${encodeURIComponent(i.id)}` : '/items'), { name: v('name'), description: v('description'), price_cents: Math.round(parseFloat(v('price') || '0') * 100), required: req, max_qty: req ? 1 : Math.max(1, parseInt(v('max'), 10) || 1), offering_ids: checkedProgs(f), tag: v('tag').trim(), active: f.elements.active.checked }, i.id ? 'Saved' : 'Fee added');
  }, () => act('DELETE', CA(`/items/${encodeURIComponent(i.id)}`), undefined, 'Fee deleted'));
}

function questionDialog(q) {
  editDialog(`<form class="dlg"><h2>${q.id ? '' : 'New '}${q.scope === 'player' ? 'player' : 'family'} question</h2>
    ${fld('Question', `<input type="text" name="label" value="${esc(q.label)}" required>`)}
    ${fld('Help text', `<input type="text" name="help" value="${esc(q.help)}" placeholder="Optional — shown under the question">`)}
    <div class="fld2">${fld('Answer type', `<select name="type">${Object.entries(QTYPES).map(([k, v]) => `<option value="${k}" ${q.type === k ? 'selected' : ''}>${v}</option>`).join('')}</select>`)}
      ${fld('Asked', `<select name="scope"><option value="player" ${q.scope === 'player' ? 'selected' : ''}>For each player</option><option value="family" ${q.scope === 'family' ? 'selected' : ''}>Once per family</option></select>`)}</div>
    <div data-show="choices">${fld('Choices', `<textarea name="options" rows="4">${esc(q.options.join('\n'))}</textarea>`, 'One per line.')}</div>
    <label class="chk" data-show="required"><input type="checkbox" name="required" ${q.required ? 'checked' : ''}> Required</label>
    <label class="chk" data-show="player"><input type="checkbox" name="new_only" ${q.new_only ? 'checked' : ''}> <span>New players only <small>Skipped when the family confirms the player played last season.</small></span></label>
    <div data-show="player">${progChecks(q.offering_ids, 'Asked for')}</div>
    <label class="chk"><input type="checkbox" name="active" ${q.active ? 'checked' : ''}> Asked on the form</label>
    ${footer(q.id && 'Delete question')}</form>`, (f) => {
    const v = (n) => f.elements[n].value, player = v('scope') === 'player';
    if (['select', 'multi'].includes(v('type')) && !v('options').trim()) { toast('List the choices, one per line', true); return null; }
    return act(q.id ? 'PATCH' : 'POST', CA(q.id ? `/questions/${encodeURIComponent(q.id)}` : '/questions'), { scope: v('scope'), label: v('label'), help: v('help'), type: v('type'),
      options: v('options').split(/\n|,(?=\s)/).map((s) => s.trim()).filter(Boolean), required: f.elements.required.checked, new_only: player && f.elements.new_only.checked,
      offering_ids: player ? checkedProgs(f) : [], active: f.elements.active.checked, sort: q.sort }, q.id ? 'Saved' : 'Question added');
  }, () => act('DELETE', CA(`/questions/${encodeURIComponent(q.id)}`), undefined, 'Question deleted'));
  // Show only what applies to the chosen type and scope.
  const f = $('dlg').querySelector('form');
  const sync = () => {
    const type = f.elements.type.value, player = f.elements.scope.value === 'player';
    f.querySelector('[data-show=choices]').hidden = !['select', 'multi'].includes(type);
    f.querySelector('[data-show=required]').hidden = type === 'agreement';
    f.querySelectorAll('[data-show=player]').forEach((x) => (x.hidden = !player));
  };
  f.addEventListener('change', sync); sync();
}

function planDialog() {
  const c = CS.data.campaign, ex = sampleTotal();
  editDialog(`<form class="dlg"><h2>Payment plan</h2>
    ${fld('Offer', `<select name="n"><option value="0">No payment plan — pay in full</option><option value="down" ${c.plan_installments && c.plan_down_cents ? 'selected' : ''}>Pay part at checkout, the rest monthly</option>${[2, 3, 4, 5, 6].map((n) => `<option value="${n}" ${c.plan_installments === n && !c.plan_down_cents ? 'selected' : ''}>${n} equal payments</option>`).join('')}</select>`)}
    <div data-show="down"><div class="fld2">${fld('Minimum at checkout, per player', `<div class="prefix"><span>$</span><input type="number" name="down" min="1" step="1" value="${Math.round((c.plan_down_cents || 5000) / 100)}"></div>`, 'Three players = three times this. 3 equal payments are suggested first.')}
      ${(() => { let st = null; try { st = JSON.parse(c.plan_down_steps || '[]')[0] || null; } catch { /* */ } return fld('Goes up to', `<div class="row" style="gap:6px;flex-wrap:nowrap"><div class="prefix"><span>$</span><input type="number" name="stepc" min="0" step="1" value="${st ? Math.round(st.cents / 100) : ''}" placeholder="—" style="width:90px"></div><span class="sub">from</span><input type="date" name="stepd" value="${esc(st?.from || '')}"></div>`, 'Optional: a bigger minimum for later sign-ups'); })()}</div></div>
    <div data-show="on"><div class="fld2">${fld('Paid off by', `<input type="date" name="final" value="${esc(c.plan_final_date || '')}">`, 'e.g. Opening Day')}
      ${fld('Only for totals of at least', `<div class="prefix"><span>$</span><input type="number" name="min" min="0" step="1" value="${Math.round((c.plan_min_cents || 0) / 100)}"></div>`, '0 = any total')}</div>
      <div class="planex" id="planEx"></div></div>
    ${footer()}</form>`, (f) => {
    const v = f.elements.n.value, isDown = v === 'down', n = isDown ? 12 : +v;
    if (n && !f.elements.final.value) { toast('Pick the date the last payment is due', true); return null; }
    if (isDown && !(+f.elements.down.value > 0)) { toast('Set the amount due at checkout', true); return null; }
    const stc = Math.round(+f.elements.stepc.value * 100), std = f.elements.stepd.value;
    if (isDown && (stc > 0) !== !!std) { toast('Give the higher minimum both an amount and a date (or clear both)', true); return null; }
    return act('PATCH', CA(), { name: c.name, plan_installments: n, plan_final_date: n ? f.elements.final.value : null, plan_min_cents: Math.round(+f.elements.min.value * 100) || 0, plan_down_cents: isDown ? Math.round(+f.elements.down.value * 100) : 0, plan_down_steps: isDown && stc > 0 && std ? [{ from: std, cents: stc }] : [] }, n ? 'Payment plan saved' : 'Payment plan turned off');
  });
  const f = $('dlg').querySelector('form');
  const sync = () => {
    const v = f.elements.n.value, isDown = v === 'down', n = isDown ? 12 : +v, fin = f.elements.final.value, dn = Math.round(+f.elements.down.value * 100);
    const s = isDown ? null : planPreview(ex, n, fin);
    f.querySelector('[data-show=on]').hidden = !n;
    f.querySelector('[data-show=down]').hidden = !isDown;
    if (isDown) {
      $('planEx').innerHTML = !fin ? '<p class="note">Pick the paid-off date to see the schedule.</p>'
        : fin <= new Date().toLocaleDateString('en-CA') ? '<p class="warn-text">That date has already passed — pick a date in the future.</p>'
        : dn > 0 ? `<p class="note">One player at ${cash(ex)}, by sign-up date:</p>${downTable(ex, dn, fin, +f.elements.stepc.value > 0 && f.elements.stepd.value ? [{ from: f.elements.stepd.value, cents: Math.round(+f.elements.stepc.value * 100) }] : [])}` : '';
      return;
    }
    $('planEx').innerHTML = !n ? '' : !fin ? '<p class="note">Pick the last payment date to see the schedule.</p>'
      : s ? `<p class="note">One player at ${cash(ex)}, registering today:</p><table class="kt sched">${s.map((x, k) => `<tr><td>${k === 0 ? 'Today, at checkout' : esc(dayLocal(x.due))}</td><td class="num">${dollars(x.cents)}</td></tr>`).join('')}</table>`
      : f.elements.final.value <= new Date().toLocaleDateString('en-CA') ? '<p class="warn-text">That date has already passed — pick a date in the future.</p>'
      : '<p class="warn-text">Too close — payments need to be at least a week apart. Pick a later date or fewer payments.</p>';
  };
  f.addEventListener('input', sync); sync();
}

function newDialog() {
  openDialog(`<form class="dlg" id="ncf"><h2>New registration</h2>
    ${fld('Name', '<input type="text" id="ncName" required placeholder="e.g. 2027 Spring">')}
    <fieldset class="fld radios"><legend>Type</legend>${Object.entries(KINDS).map(([k, [l, h]], i) => `<label class="chk"><input type="radio" name="nckind" value="${k}" ${i ? '' : 'checked'}> <span><b>${l}</b> <small>${h}</small></span></label>`).join('')}</fieldset>
    ${fld('Season', `<select id="ncSeason"><option value="">None — standalone (summer team, fall league)</option>${S.st.seasons.map((s) => `<option value="${esc(s.id)}" ${s.id === S.st.current ? 'selected' : ''}>${s.year}</option>`).join('')}</select>`)}
    <p class="note">It starts as a draft with the season’s divisions, a $200 registration fee, the $5 LFUCG fee, an optional $60 value card, and starter questions on experience, volunteering and the waiver — change anything before opening it.</p>
    <p class="err-text" id="ncErr"></p>
    <div class="row dlgfoot"><button class="btn primary" type="submit">Create</button><button class="btn" data-close>Cancel</button></div></form>`, (dl) => {
    dl.querySelector('#ncf').onsubmit = async (e) => {
      e.preventDefault();
      try { const c = await call('POST', '/api/admin/campaigns', { name: dl.querySelector('#ncName').value, season_id: dl.querySelector('#ncSeason').value || null, kind: dl.querySelector('[name=nckind]:checked').value }); CS.id = c.id; CS.section = 'details'; toast('Registration created as a draft'); dl.close(); loadCampaigns(); }
      catch (err) { dl.querySelector('#ncErr').textContent = err.message; }
    };
  });
}

function statusDialog(to) {
  const c = CS.data.campaign, d = CS.data, url = new URL(d.url, location.origin).href;
  const opening = to === 'open';
  openDialog(`<form class="dlg"><h2>${opening ? `Open ${esc(c.name)}?` : `Close ${esc(c.name)}?`}</h2>
    ${opening ? `<p>Families will be able to register and pay at <b>${esc(url.replace(/^https?:\/\//, ''))}</b>.</p>
      ${d.stripe === 'test' ? '<p class="warn-text">Stripe is still in test mode — families can’t actually pay until the league switches to live keys.</p>' : ''}
      ${!d.offerings.some((o) => o.reg_mode !== 'closed') ? '<p class="err-text">No divisions are open yet.</p>' : ''}`
      : '<p>Families will see that registration is closed. Waitlist offers you’ve already sent keep working.</p>'}
    <div class="row dlgfoot"><button class="btn ${opening ? 'go' : 'stop'}" type="submit">${opening ? 'Open registration' : 'Close registration'}</button><button class="btn" data-close>Cancel</button></div></form>`, (dl) => {
    dl.querySelector('form').onsubmit = async (e) => {
      e.preventDefault();
      if (await act('PATCH', CA(), { name: c.name, status: to }, opening ? 'Registration is open' : 'Registration closed')) { dl.close(); loadCampaigns(); }
    };
  });
}

/* Swap a question with its neighbor (renumbering the group so the order is unambiguous). */
async function moveQuestion(id, dir) {
  const q = CS.data.questions.find((x) => x.id === id);
  const qs = CS.data.questions.filter((x) => x.scope === q.scope).sort((a, b) => a.sort - b.sort);
  const i = qs.indexOf(q), j = i + dir;
  if (j < 0 || j >= qs.length) return;
  [qs[i], qs[j]] = [qs[j], qs[i]];
  const body = (x, sort) => ({ scope: x.scope, label: x.label, help: x.help, type: x.type, options: x.options, required: !!x.required, new_only: !!x.new_only, offering_ids: x.offering_ids, active: !!x.active, sort });
  try { for (const [k, x] of qs.entries()) if (x.sort !== k + 1) await call('PATCH', CA(`/questions/${encodeURIComponent(x.id)}`), body(x, k + 1)); }
  catch (e) { toast(e.message, true); }
  loadCampaigns();
}

/* ---------- events ---------- */
$('campSel').onchange = (e) => { CS.id = e.target.value; CS.data = null; loadCampaigns(); };
$('newCamp').onclick = newDialog;

$('campEditor').addEventListener('click', async (e) => {
  const t = e.target.closest('button,a,[data-kid]'); if (!t) return;
  if (t.matches('[data-note]')) return openNote(t.closest('td'));
  if (t.matches('[data-emails]')) return emailsDialog(t.closest('[data-ord]').dataset.ord);
  if (t.dataset.hold) return holdDialog(t.dataset.hold, t.dataset.who);
  if (t.dataset.unassist) {
    if (!confirm(`Remove ${t.dataset.who}'s Fayette County assistance approval? A registration already made keeps what it paid.`)) return;
    if (await act('DELETE', `/api/admin/assistance/${encodeURIComponent(CS.data.campaign.season_id)}/${encodeURIComponent(t.dataset.unassist)}`)) loadCampaigns();
    return;
  }
  if (t.dataset.haccept) { t.disabled = true; if (await act('POST', CA(`/players/${encodeURIComponent(t.dataset.haccept)}/accept`), {})) loadCampaigns(); else t.disabled = false; return; }
  if (t.dataset.hdecline) return declineDialog(t.dataset.hdecline, t.dataset.who);
  if (t.matches('[data-notesave],[data-notecancel]')) return saveNote(t.closest('td'), t.matches('[data-notesave]'));
  const sec = t.dataset.sec;
  if (sec) {
    CS.section = sec;
    try { localStorage.setItem('league-reg-section', sec); } catch { /* private mode */ }
    document.querySelectorAll('.secnav [data-sec]').forEach((b) => b.setAttribute('aria-selected', b.dataset.sec === sec));
    $('regSection').innerHTML = sectionHtml(sec);
    if (sec === 'orders') renderOrders();
    if (sec === 'players' || sec === 'inline') renderPlayers();
    if (sec === 'volunteers') renderVolunteers();
    if (sec === 'returners') renderReturners();
    syncUrl();
    return;
  }
  if (t.dataset.rans !== undefined) { CS.rf.ans = t.dataset.rans; $('regSection').innerHTML = sectionHtml('returners'); return renderReturners(); }
  if (t.dataset.rint) { t.disabled = true; return setIntent([t.dataset.kidr], t.dataset.rint); }
  if (t.dataset.rbulk !== undefined) { if (!t.dataset.rbulk) { CS.rsel.clear(); return renderReturners(); } const ids = [...CS.rsel]; if (t.dataset.rbulk === 'no' && !confirm(`Mark ${ids.length} player${ids.length === 1 ? '' : 's'} not coming back? Their held spots are released.`)) return; return setIntent(ids, t.dataset.rbulk); }
  if (t.dataset.ldiv !== undefined) { CS.pf.div = t.dataset.ldiv; $('regSection').innerHTML = sectionHtml('inline'); return renderPlayers(); }
  if (t.dataset.vrole !== undefined) { CS.vf.role = t.dataset.vrole; $('regSection').innerHTML = sectionHtml('volunteers'); return renderVolunteers(); }
  const a = t.dataset.act, id = t.dataset.id, d = CS.data;
  if (a === 'volcsv') return volunteersCsv();
  if (a === 'new') return newDialog();
  if (a === 'status') return statusDialog(t.dataset.to);
  if (a === 'copyurl') { navigator.clipboard?.writeText(t.dataset.url).then(() => toast('Link copied'), () => prompt('Copy this:', t.dataset.url)); return; }
  if (a === 'details') return detailsDialog();
  if (a === 'plan') return planDialog();
  if (a === 'editProg') return programDialog(d.offerings.find((x) => x.id === id));
  if (a === 'editItem') return itemDialog(d.items.find((x) => x.id === id));
  if (a === 'editQ') return questionDialog(d.questions.find((x) => x.id === id));
  if (a === 'moveQ') return moveQuestion(id, +t.dataset.dir);
  if (a === 'fromSeason') { if (await act('POST', CA('/programs-from-season'), {}, 'Divisions added')) loadCampaigns(); return; }
  // "Add" opens an empty form; nothing is created until Save.
  if (a === 'addProg') return programDialog({ id: null, name: '', description: '', division_id: null, min_age: null, max_age: null, capacity: null, reg_mode: 'open', when_full: 'waitlist', protect_at: null, guard: null });
  if (a === 'addAssist') return assistDialog();
  if (a === 'addItem') return itemDialog({ id: null, name: '', description: '', price_cents: 0, required: false, max_qty: 1, offering_ids: [], tag: '', active: true });
  if (a === 'addQ') {
    const scope = t.dataset.scope, last = Math.max(0, ...d.questions.filter((x) => x.scope === scope).map((x) => x.sort));
    return questionDialog({ id: null, scope, label: '', help: '', type: 'text', options: [], required: false, new_only: false, offering_ids: [], active: true, sort: last + 1 });
  }
  if (a === 'markShown') {
    const ids = shownOrders().filter((o) => o.status === 'paid' && !o.se_synced_at).map((o) => o.id);
    if (!ids.length) return toast('No paid orders here that still need marking');
    if (await act('POST', CA('/orders/synced'), { ids, on: true })) loadCampaigns();
    return;
  }
  if (t.dataset.pdiv !== undefined) { CS.pf.div = t.dataset.pdiv; CS.pf.show = t.dataset.pshow || CS.pf.show; $('regSection').innerHTML = sectionHtml('players'); return renderPlayers(); }
  if (t.dataset.kid) return showKid(t.dataset.kid);
  if (t.dataset.laccept) return acceptLineDialog(t);
  if (t.matches('[data-churn]')) return churnDialog();
  if (t.matches('[data-linemsg]')) return lineMessageDialog();
  if (t.matches('[data-paymode]')) return payModeDialog();
  if (t.dataset.offer) return offerDialog(t);
  if (t.dataset.copy) { navigator.clipboard?.writeText(t.dataset.copy).then(() => toast('Pay link copied')); return; }
  if (t.dataset.remove) {
    if (!t.dataset.armed) { t.dataset.armed = '1'; t.textContent = 'Remove?'; return; }
    if (await act('POST', CA(`/players/${encodeURIComponent(t.dataset.remove)}/remove`), {})) loadCampaigns();
  }
});
$('campEditor').addEventListener('input', (e) => { if (e.target.matches('[data-pf=q]')) { CS.pf.q = e.target.value; renderPlayers(); } if (e.target.matches('[data-rf=q]')) { CS.rf.q = e.target.value; renderReturners(); } });
$('campEditor').addEventListener('change', async (e) => {
  const t = e.target;
  if (t.id === 'ordFilter') { CS.filter = t.value; return renderOrders(); }
  if (t.id === 'volDiv') { CS.vf.div = t.value; return renderVolunteers(); }
  if (t.matches('[data-pf]')) { CS.pf[t.dataset.pf] = t.value; return renderPlayers(); }
  if (t.matches('[data-rf=div]')) { CS.rf.div = t.value; $('regSection').innerHTML = sectionHtml('returners'); return renderReturners(); }
  if (t.matches('[data-rsel]')) { t.checked ? CS.rsel.add(t.dataset.rsel) : CS.rsel.delete(t.dataset.rsel); return renderReturners(); }
  if (t.matches('[data-rall]')) { for (const x of shownReturners()) t.checked ? CS.rsel.add(x.kid_id) : CS.rsel.delete(x.kid_id); return renderReturners(); }
  const ord = t.closest('[data-ord]');
  if (ord && t.matches('[data-synced]')) { if (await act('POST', CA('/orders/synced'), { ids: [ord.dataset.ord], on: t.checked })) loadCampaigns(); return; }
});
