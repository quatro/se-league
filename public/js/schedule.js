/* Schedule tab: each division's game days and time slots for the season, on a
   week-by-week calendar. Games are numbered in date order against the total the
   season needs (league games + playoffs). Drag a game to another day to move it,
   drop it on another game to swap them; click a game or a date for the details.
   Shares helpers with app.js. */
'use strict';

const SCH = { idx: null, div: null, data: null, view: 'cal', busy: false, drag: null, wk: null, week: null };
/* The division picker's first choice: every field, every division, one week at a time. */
const WEEK = '__week';
/* …and the season at a glance: every division's totals, dates, Sundays and big days. */
const SUMMARY = '__summary';
try { SCH.view = localStorage.getItem('sched-view') || 'cal'; SCH.div = localStorage.getItem('sched-div'); } catch { /* private mode */ }

const SK = { league: 'League', r16: 'Round of 16', qf: 'Quarterfinal', sf: 'Semifinal', final: 'Final' };
const SK_SHORT = { r16: 'R16', qf: 'QF', sf: 'SF', final: 'Final' };
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const utc = (d) => new Date(`${d}T12:00:00Z`);
const ymdOf = (dt) => dt.toISOString().slice(0, 10);
const addDays = (d, n) => { const x = utc(d); x.setUTCDate(x.getUTCDate() + n); return ymdOf(x); };
const mondayOf = (d) => addDays(d, -((utc(d).getUTCDay() + 6) % 7));
const sDate = (d, o = {}) => utc(d).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', ...o });
const sDay = (d) => sDate(d, { weekday: 'short' });
const t12 = (hm, ampm) => { const [h, m] = hm.split(':').map(Number); return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')}${ampm ? (h < 12 ? ' AM' : ' PM') : ''}`; };
const span = (s) => `${t12(s.start)}–${t12(s.end, true)}`;
const isWkend = (d) => [0, 6].includes(utc(d).getUTCDay());
const stdTimes = (t, d) => (utc(d).getUTCDay() === 0 ? t.sunday || t.weekend : isWkend(d) ? t.weekend : t.weeknight);

async function loadSchedule(keepPlan) {
  if (!S.sid) return;
  try {
    SCH.idx = await call('GET', `/api/admin/schedule?season=${encodeURIComponent(S.sid)}`);
    const divs = SCH.idx.divisions;
    // A link to /schedule/<division> picks that division (once).
    if (S.deep?.schedDiv) { const m = divs.find((d) => d.key === S.deep.schedDiv || d.id === S.deep.schedDiv); if (m) SCH.div = m.id; else if (S.deep.schedDiv === 'week') SCH.div = WEEK; else if (S.deep.schedDiv === 'summary') SCH.div = SUMMARY; S.deep.schedDiv = null; }
    if (SCH.div === SUMMARY) {
      SCH.data = null;
      SCH.sum = await call('GET', `/api/admin/schedule/summary?season=${encodeURIComponent(S.sid)}`);
      if (!keepPlan || S.tab === 'schedule') renderSchedule();
      if (S.tab === 'schedule') syncUrl();
      return;
    }
    if (SCH.div === WEEK) {
      SCH.data = null;
      SCH.wk = await call('GET', `/api/admin/schedule/week?season=${encodeURIComponent(S.sid)}`);
      if (!keepPlan || S.tab === 'schedule') renderSchedule();
      if (S.tab === 'schedule') syncUrl();
      return;
    }
    if (!divs.some((d) => d.id === SCH.div)) SCH.div = (divs.find((d) => d.plan && /major/i.test(d.name)) || divs.find((d) => d.plan) || divs[0])?.id ?? null;
    const d = divs.find((x) => x.id === SCH.div);
    SCH.data = d?.plan ? await call('GET', `/api/admin/schedule/${encodeURIComponent(d.plan.id)}`) : null;
    if (!keepPlan || S.tab === 'schedule') renderSchedule();
    if (S.tab === 'schedule') syncUrl();
  } catch (e) { toast(e.message, true); }
}

function renderSchedule() {
  const idx = SCH.idx; if (!idx) { $('schBody').innerHTML = '<p class="note">Loading…</p>'; return; }
  $('schDiv').innerHTML = `<option value="${SUMMARY}" ${SCH.div === SUMMARY ? 'selected' : ''}>Season summary</option><option value="${WEEK}" ${SCH.div === WEEK ? 'selected' : ''}>All fields — weekly plan</option><optgroup label="Division">`
    + idx.divisions.map((d) => `<option value="${esc(d.id)}" ${d.id === SCH.div ? 'selected' : ''}>${esc(d.name)}${d.plan ? '' : ' — no schedule yet'}</option>`).join('') + '</optgroup>';
  if (SCH.div === WEEK) { $('schCsv').hidden = true; $('schSettings').hidden = true; renderWeekPlan(); return; }
  if (SCH.div === SUMMARY) { $('schCsv').hidden = true; $('schSettings').hidden = true; renderSummary(); return; }
  const sd = SCH.data;
  $('schCsv').hidden = !sd;
  if (sd) $('schCsv').href = `/api/admin/schedule/${encodeURIComponent(sd.plan.id)}/games.csv`;
  $('schSettings').hidden = !sd;
  if (!sd) { $('schBody').innerHTML = newPlanForm(); bindNewPlan(); return; }

  const t = sd.targets, c = sd.counts, sm = sd.summary;
  const scheduled = sd.slots.length;
  const tile = (label, big, small, cls = '') => `<div class="fintile ${cls}"><span>${label}</span><b>${big}</b><small>${small}</small></div>`;
  const of = (k) => `${c[k]}/${t[k]}`;
  const po = ['r16', 'qf', 'sf', 'final'].filter((k) => t[k]).map((k) => `${SK_SHORT[k]} ${of(k)}`).join(' · ');
  const left = t.total - scheduled;
  $('schBody').innerHTML = `
    <div class="fintiles schtiles">
      ${tile('Games to schedule', t.total, `${t.league} league (${sd.plan.teams} teams × ${sd.plan.games_per_team} ÷ 2)${t.playoffs ? ` + ${t.playoffs} playoff` : ''}`)}
      ${tile('Scheduled', `${scheduled}<i>/${t.total}</i>`, left > 0 ? `${left} still to place` : left < 0 ? `${-left} more than needed` : 'Every game has a slot', left === 0 ? 'done' : left < 0 ? 'alert' : '')}
      ${tile('League', `${c.league}<i>/${t.league}</i>`, `${sd.plan.games_per_team} games per team${c.league >= t.league && sm.league_done ? ` · done ${sDay(sm.league_done)}` : ''}`)}
      ${t.playoffs ? tile('Playoffs', `${(c.r16 || 0) + c.qf + c.sf + c.final}<i>/${t.playoffs}</i>`, po || '—') : ''}
      ${tile('Season', sm.first ? `${sDate(sm.first)} – ${sDate(sm.final || sm.league_ends || sm.first)}` : '—', sm.first ? `Opening ${sDay(sm.first)}${sm.final ? ` · Final ${sDay(sm.final)}` : ''}` : 'No games yet')}
      ${sm.issues ? tile('To check', sm.issues, 'games flagged below', 'alert') : ''}
    </div>
    ${openWeekends(sd)}
    <div class="schbar">
      <div class="segs" role="tablist" aria-label="View">
        <button class="mini ${SCH.view === 'cal' ? 'on' : ''}" data-sview="cal" role="tab" aria-selected="${SCH.view === 'cal'}">Calendar</button>
        <button class="mini ${SCH.view === 'list' ? 'on' : ''}" data-sview="list" role="tab" aria-selected="${SCH.view === 'list'}">List</button>
      </div>
      <span class="schlegend"><span><i class="gm-sw league"></i>League</span>${t.playoffs ? '<span><i class="gm-sw po"></i>Playoffs</span>' : ''}<span><i class="gm-sw off"></i>No games</span><span><i class="gm-sw rain"></i>Rain / makeup date</span></span>
      <span class="spacer"></span>
      <span class="note">${canEdit() ? 'Drag a game to another day to move it, or onto another game to swap. Click a game or a date for more.' : 'View only.'}</span>
    </div>
    ${SCH.view === 'list' ? schList(sd) : schCalendar(sd)}`;
  bindSchedule();
}

/* ---------- season summary: one row per division ---------- */
function renderSummary() {
  const sm = SCH.sum; if (!sm) { $('schBody').innerHTML = '<p class="note">Loading…</p>'; return; }
  const ds = sm.divisions, on = ds.filter((d) => d.scheduled);
  const tot = (f) => on.reduce((a, d) => a + f(d), 0);
  const perTeam = (d) => d.per_team.extra ? `${d.per_team.base}<span class="sub"> · ${d.per_team.extra} teams get ${d.per_team.base + 1}</span>` : `${d.per_team.base}`;
  const vsTarget = (d) => d.league === d.league_target ? `${d.league}` : `${d.league} <span class="${d.league > d.league_target ? 'sub' : 'err-text'}">(target ${d.league_target})</span>`;
  const bigCell = (d, b) => {
    const x = d.days.find((y) => y.key === b.key); if (!x) return '<td>—</td>';
    const where = [x.sat && `${x.sat} Sat`, x.sun && `${x.sun} Sun`].filter(Boolean).join(' + ') || 'no games';
    return `<td><span class="st ${x.all ? 'ok' : 'warn'}">${x.all ? '✓ Every team' : `${Math.min(d.teams, (x.sat + x.sun) * 2)} of ${d.teams} teams`}</span><div class="c2">${where}</div></td>`;
  };
  const sun = (d) => d.sundays.games ? `<b>${d.sundays.games}</b><div class="c2">${[d.sundays.league && `${d.sundays.league} league`, d.sundays.playoff && `${d.sundays.playoff} playoff`].filter(Boolean).join(' · ')}<br>${d.sundays.dates.map((x) => sDate(x)).join(', ')}</div>` : '<span class="sub">None</span>';
  const po = (d) => d.playoff_teams ? `${d.playoff_teams} teams · ${d.playoff_games} games${d.playoff_games !== d.playoff_target ? ` <span class="err-text">(need ${d.playoff_target})</span>` : ''}<div class="c2">${d.playoffs_start ? `${sDay(d.playoffs_start)} – ${d.final ? sDay(d.final) : '?'}` : 'Not scheduled'}</div>` : '<span class="sub">None</span>';
  $('schBody').innerHTML = `
    <div class="fintiles schtiles">
      <div class="fintile"><span>Teams</span><b>${tot((d) => d.teams)}</b><small>${on.length} divisions scheduled</small></div>
      <div class="fintile"><span>League games</span><b>${tot((d) => d.league)}</b><small>+ ${tot((d) => d.playoff_games)} playoff games</small></div>
      <div class="fintile"><span>Sunday games</span><b>${tot((d) => d.sundays.games)}</b><small>${on.filter((d) => d.sundays.games).map((d) => `${shortDiv(d.name)} ${d.sundays.games}`).join(' · ') || 'None'}</small></div>
      ${sm.big_days.map((b) => `<div class="fintile ${on.every((d) => d.days.find((y) => y.key === b.key)?.all) ? 'done' : 'alert'}"><span>${esc(b.label)}</span><b>${sDate(b.date)}</b><small>${on.every((d) => d.days.find((y) => y.key === b.key)?.all) ? 'Every team plays that weekend' : `${on.filter((d) => !d.days.find((y) => y.key === b.key)?.all).map((d) => shortDiv(d.name)).join(', ')} not every team`}</small></div>`).join('')}
    </div>
    <div class="panel"><div class="hd"><h2>Season summary</h2><span class="sub">Every division at a glance — click a division to open its schedule</span></div><div class="bd">
      <div class="scroll"><table class="kt sumt">
        <tr><th>Division</th><th class="num">Teams</th><th>Games per team</th><th class="num">League games</th><th>First game</th><th>Last league game</th><th>Playoffs</th><th>Sundays</th>${sm.big_days.map((b) => `<th>${esc(b.label)}<div class="sub">${sDay(b.date)} weekend</div></th>`).join('')}</tr>
        ${ds.map((d) => d.scheduled ? `<tr>
          <td><button class="linkbtn" data-sumdiv="${esc(d.id)}">${esc(d.name)}</button>${d.issues ? `<div class="c2">${d.issues} flagged</div>` : ''}</td>
          <td class="num">${d.teams}</td><td>${perTeam(d)}<div class="c2">target ${d.games_per_team}</div></td><td class="num">${vsTarget(d)}</td>
          <td>${d.first ? sDay(d.first) : '—'}</td><td>${d.last_league ? sDay(d.last_league) : '—'}</td><td>${po(d)}</td><td>${sun(d)}</td>
          ${sm.big_days.map((b) => bigCell(d, b)).join('')}</tr>`
          : `<tr><td>${esc(d.name)}</td><td class="num">${d.teams}</td><td colspan="${6 + sm.big_days.length}" class="sub">No schedule yet</td></tr>`).join('')}
      </table></div>
      <p class="note">Games per team: each league game counts for both teams. “Big days” are the dates noted Opening Day or Super Saturday on the schedule; a division whose teams play the next day (Sunday) counts as playing that weekend.</p>
    </div></div>
    ${timesHtml(sm, on)}`;
  $('schBody').querySelectorAll('[data-sumdiv]').forEach((b) => (b.onclick = () => { SCH.div = b.dataset.sumdiv; try { localStorage.setItem('sched-div', SCH.div); } catch { /* */ } loadSchedule(); }));
}

/* Game times: the usual window each kind of day (big weekends and playoffs apart), and every game outside it. */
function timesHtml(sm, on) {
  if (!on.length || !on.every((d) => d.times)) return ''; // server not updated yet
  const T = (hm) => t12(hm, true).replace(':00 ', ' ');
  const span = (a, b) => `${T(a)} – ${T(b)}`;
  const KIND = { weeknight: 'Weeknights', saturday: 'Saturdays', sunday: 'Sundays' };
  const field = (id) => esc(sm.fields[id] || id);
  const g = (d, k) => d.times.groups.find((x) => x.key === k);
  const cell = (x) => !x?.games ? '<td class="sub">—</td>'
    : `<td><b>${span(x.first, x.done)}</b><div class="c2">${x.starts.length ? `Starts ${x.starts.map(T).join(', ')}` : ''}<br>${x.games} games · ${x.days} ${x.key === 'weeknight' ? 'nights' : 'days'}</div>${x.edges.length ? `<span class="st warn">${x.edges.length} outside the usual</span>` : '<span class="st ok">All in the window</span>'}</td>`;
  // Big weekends: flag a day that starts earlier or runs later than the division's usual Saturday.
  const bigDays = [...new Set(on.flatMap((d) => d.times.big.map((b) => b.date)))].sort();
  const bigCell = (d, date) => {
    const b = d.times.big.find((x) => x.date === date); if (!b) return '<td class="sub">—</td>';
    const sat = utc(date).getUTCDay() === 0 ? null : g(d, 'saturday'), early = sat?.first && b.first < sat.first, late = sat?.done && b.last_end > sat.done;
    return `<td><b>${span(b.first, b.last_end)}</b><div class="c2">${b.games} game${b.games === 1 ? '' : 's'} · ${b.fields.map(field).join(', ')}</div>${!sat ? '<span class="c2">Sunday afternoon</span>' : ''}${early || late ? `<span class="st warn">${[early && 'earlier', late && 'later'].filter(Boolean).join(' & ')} than a usual Saturday</span>` : ''}</td>`;
  };
  const WHY = { early: (x) => `Starts before the usual ${T(x.first)}`, late: (x) => `Ends after the usual ${T(x.done)} finish`, odd: () => 'One-off start time' };
  const edges = on.flatMap((d) => d.times.groups.flatMap((x) => x.edges.map((e) => ({ ...e, div: d.name, grp: x })))).sort((a, b) => a.date.localeCompare(b.date) || a.start.localeCompare(b.start));
  const latest = on.flatMap((d) => d.times.groups.filter((x) => x.done).map((x) => ({ d, x }))).sort((a, b) => b.x.done.localeCompare(a.x.done))[0];
  const earliest = on.flatMap((d) => d.times.big.map((b) => ({ d, b }))).sort((a, b) => a.b.first.localeCompare(b.b.first))[0];
  // The general approach, from the data: weeknight window, each division's Saturday start, and whether regular Sundays are used.
  const wk = on.map((d) => g(d, 'weeknight')).filter((x) => x?.games), sats = on.map((d) => ({ d, x: g(d, 'saturday') })).filter((y) => y.x?.games);
  const satBy = new Map(); for (const y of sats) satBy.set(y.x.first, [...(satBy.get(y.x.first) || []), shortDiv(y.d.name)]);
  const sundays = on.filter((d) => g(d, 'sunday')?.games).map((d) => shortDiv(d.name));
  const approach = [
    wk.length ? `<b>Weeknights</b> start ${[...new Set(wk.map((x) => x.first))].sort().map(T).join(' or ')} with games back to back, finishing by ${T(wk.map((x) => x.done).sort().at(-1))} at the latest.` : '',
    sats.length ? `<b>Saturdays</b> run in fixed slots: ${[...satBy].sort((a, b) => a[0].localeCompare(b[0])).map(([t, ds]) => `${ds.join(', ')} from ${T(t)}`).join('; ')}.` : '',
    sundays.length ? `<b>Sundays</b> are used in the regular season by ${sundays.join(', ')}.` : '<b>Sundays</b> are only used on the big weekends.',
    `Opening Day and Super Saturday are packed on purpose${earliest ? ` — the earliest first pitch is ${T(earliest.b.first)} (${esc(shortDiv(earliest.d.name))}, ${sDay(earliest.b.date)})` : ''}.`,
  ].filter(Boolean).join(' ');
  return `<div class="panel"><div class="hd"><h2>Game times</h2><span class="sub">When games usually start and finish — and every game outside that</span></div><div class="bd">
    <p class="lead" style="margin-top:0">${approach}</p>
    <h3 class="subhd">Usual windows <span class="sub">regular season, big weekends and playoffs not included</span></h3>
    <div class="scroll"><table class="kt sumt"><tr><th>Division</th><th>Weeknights</th><th>Saturdays</th><th>Sundays</th></tr>
      ${on.map((d) => `<tr><td><b>${esc(d.name)}</b></td>${['weeknight', 'saturday', 'sunday'].map((k) => cell(g(d, k))).join('')}</tr>`).join('')}</table></div>
    ${bigDays.length ? `<h3 class="subhd">Opening Day &amp; Super Saturday weekends <span class="sub">first pitch – last finish each day</span></h3>
    <div class="scroll"><table class="kt sumt"><tr><th>Division</th>${bigDays.map((x) => `<th>${sDay(x)}<div class="sub">${esc(sm.big_days.find((b) => b.date === x || addDays(b.date, 1) === x)?.label || '')}</div></th>`).join('')}</tr>
      ${on.map((d) => `<tr><td><b>${esc(d.name)}</b></td>${bigDays.map((x) => bigCell(d, x)).join('')}</tr>`).join('')}</table></div>` : ''}
    <h3 class="subhd">Playoffs <span class="sub">first pitch – last finish each day</span></h3>
    <div class="scroll"><table class="kt sumt"><tr><th>Division</th><th>Days</th></tr>
      ${on.filter((d) => d.times.playoffs.length).map((d) => `<tr><td><b>${esc(d.name)}</b></td><td>${d.times.playoffs.map((p) => `<span class="nw"><b>${sDay(p.date)}</b> ${span(p.first, p.last_end)}${p.games > 1 ? ` <span class="sub">(${p.games})</span>` : ''}</span>`).join(' · ')}</td></tr>`).join('')}</table></div>
    <h3 class="subhd">Edge cases <span class="sub">${edges.length} regular-season game${edges.length === 1 ? '' : 's'} outside the usual window</span></h3>
    ${edges.length ? `<div class="scroll"><table class="kt"><tr><th>Date</th><th>Time</th><th>Division</th><th>Field</th><th>Why it stands out</th></tr>
      ${edges.map((e) => `<tr><td>${sDay(e.date)}</td><td class="nw">${span(e.start, e.end)}</td><td>${esc(e.div)}</td><td>${field(e.resource_id)}</td><td>${WHY[e.why](e.grp)}${e.note ? `<div class="c2">${esc(e.note)}</div>` : ''}</td></tr>`).join('')}</table></div>`
      : '<p class="note">Every regular-season game fits its division’s usual window.</p>'}
  </div></div>`;
}

/* ---------- weekly plan: every field across every division, one week ---------- */
/* A week is "Majors weekend" when Majors plays Sat or Sun, "Majors weekend off" when it plays
   weeknights only. The two buttons jump to a typical week of each kind. */
function weekKinds(wk) {
  const majors = wk.divisions.find((d) => /major/i.test(d.name) && d.scheduled);
  const weeks = new Map();
  for (const g of wk.games) {
    const m = mondayOf(g.date);
    const w = weeks.get(m) || weeks.set(m, { mon: m, games: 0, majWkend: 0, majWkday: 0, league: 0, wkend: 0 }).get(m);
    w.games++; if (isWkend(g.date)) w.wkend++; if (g.kind === 'league') w.league++; else w.po = (w.po || 0) + 1;
    if (majors && g.division_id === majors.id && g.kind === 'league') isWkend(g.date) ? w.majWkend++ : w.majWkday++;
  }
  // Every week from the first game to the last — a week with no games (spring break) still gets a line, as an off week.
  if (weeks.size) {
    const mons = [...weeks.keys()].sort();
    for (let m = mons[0]; m < mons.at(-1); m = addDays(m, 7)) if (!weeks.has(m)) weeks.set(m, { mon: m, games: 0, majWkend: 0, majWkday: 0, league: 0, wkend: 0 });
  }
  const list = [...weeks.values()].sort((a, b) => a.mon.localeCompare(b.mon));
  // Typical = a full league week: the busiest week of each kind with no playoff games.
  const full = list.filter((w) => w.league === w.games);
  const pick = (f) => full.filter(f).sort((a, b) => b.games - a.games || a.mon.localeCompare(b.mon))[0]?.mon ?? null;
  // Majors' weekend off: show one where the other divisions use the weekend (the Major field opens up), not a league-wide off weekend.
  const offs = full.filter((w) => w.majWkend === 0 && w.majWkday > 0).sort((a, b) => b.wkend - a.wkend || b.games - a.games || a.mon.localeCompare(b.mon));
  return { list, majors, playing: pick((w) => w.majWkend > 0), off: offs[0]?.mon ?? null };
}

function renderWeekPlan() {
  const wk = SCH.wk; if (!wk) { $('schBody').innerHTML = '<p class="note">Loading…</p>'; return; }
  if (!wk.games.length) { $('schBody').innerHTML = '<div class="panel"><div class="bd"><p class="note">No division has games yet. Pick a division above to start its schedule.</p></div></div>'; return; }
  const k = weekKinds(wk);
  if (!SCH.week || !k.list.some((w) => w.mon === SCH.week)) SCH.week = k.playing || k.list[0].mon;
  const mon = SCH.week;
  const days = [0, 1, 2, 3, 4, 5, 6].map((i) => addDays(mon, i));
  const divOrder = wk.divisions.map((d) => d.id);
  const dv = new Map(wk.divisions.map((d, i) => [d.id, { ...d, i }]));
  const games = wk.games.filter((g) => g.date >= days[0] && g.date <= days[6]);
  // An off week says why (the off-day label, e.g. "Spring break").
  const offWhy = (m) => [0, 1, 2, 3, 4, 5, 6].map((i) => wk.days.find((x) => x.date === addDays(m, i) && x.kind === 'off')?.label).find(Boolean);
  const tag = (w) => !w.games ? `No games${offWhy(w.mon) ? ` — ${offWhy(w.mon)}` : ''}` : w.po ? (w.league ? 'Season ends, tournaments start' : 'Tournaments') : w.majWkend ? 'Majors play the weekend' : w.majWkday ? 'Majors weekend off' : w.games ? 'No Majors games' : '';
  const thisW = k.list.find((w) => w.mon === mon);
  // A day's note (off, rain, opening day…) — any division's, off days first.
  // A day with games shows its note ("Majors off — Major Field open"); an off label only leads when nothing is played.
  const dayNote = (d) => { const ds = wk.days.filter((x) => x.date === d && x.label), played = games.some((g) => g.date === d); return ((played ? ds.find((x) => x.kind !== 'off') : null) || ds.find((x) => x.kind === 'off') || ds[0])?.label || ''; };
  const dayOff = (d) => !games.some((g) => g.date === d) && wk.days.some((x) => x.date === d && x.kind === 'off');
  const usedIds = new Set(wk.games.map((g) => g.resource_id));
  const cell = (f, d) => {
    if (!usedIds.has(f.id)) return '<td class="wpc"></td>';
    const gs = games.filter((g) => g.resource_id === f.id && g.date === d).sort((a, b) => a.start.localeCompare(b.start));
    if (!gs.length) return `<td class="wpc ${dayOff(d) ? 'off' : 'open'}">${dayOff(d) ? '' : '<span class="sub">open</span>'}</td>`;
    return `<td class="wpc">${gs.map((g) => { const x = dv.get(g.division_id); return `<div class="wpg dv-${x.i % 6}${g.kind !== 'league' ? ' po' : ''}" title="${esc(x.name)} · ${esc(span(g))}${g.kind !== 'league' ? ` · ${SK[g.kind]}` : ''}"><b>${t12(g.start)}</b> ${esc(shortDiv(x.name))}${g.kind !== 'league' ? ` <i>${SK_SHORT[g.kind]}</i>` : ''}</div>`; }).join('')}</td>`;
  };
  const used = wk.fields.filter((f) => wk.games.some((g) => g.resource_id === f.id));
  const idle = wk.fields.filter((f) => !used.includes(f));
  const per = divOrder.map((id) => { const x = dv.get(id); const gs = games.filter((g) => g.division_id === id); return { x, n: gs.length, fields: [...new Set(gs.map((g) => wk.fields.find((f) => f.id === g.resource_id)?.name))] }; });
  const unscheduled = wk.divisions.filter((d) => !d.scheduled);
  const jump = (m, label, hint) => m ? `<button class="btn ${mon === m ? 'primary' : ''}" data-wpweek="${m}">${label}<small>${hint} · week of ${sDate(m)}</small></button>` : '';
  $('schBody').innerHTML = `
    <div class="panel"><div class="hd"><h2>Weekly plan · every field</h2><span class="sub">What each field hosts in one week, across all divisions</span></div><div class="bd">
      <div class="wpjump">
        ${jump(k.playing, 'A week Majors plays the weekend', 'Majors on Saturday')}
        ${jump(k.off, 'A week Majors has the weekend off', 'Majors weeknights only')}
        <label class="wpsel"><span class="sub">Or any week</span><select id="wpWeek" style="width:auto">${k.list.map((w) => `<option value="${w.mon}" ${w.mon === mon ? 'selected' : ''}>${sDate(w.mon)} – ${sDate(addDays(w.mon, 6))} · ${plural(w.games, 'game')}${tag(w) ? ` · ${tag(w)}` : ''}</option>`).join('')}</select></label>
      </div>
      <p class="note"><b>Week of ${sDate(mon)}${thisW && tag(thisW) ? ` — ${esc(tag(thisW).toLowerCase().replace(/^majors/, 'Majors'))}` : ''}.</b> ${plural(games.length, 'game')} on ${plural(new Set(games.map((g) => g.resource_id)).size, 'field')}.</p>
      <div class="scroll"><table class="wptable">
        <thead><tr><th scope="col">Field</th>${days.map((d) => `<th scope="col" class="${isWkend(d) ? 'wkend' : ''}">${DOW[utc(d).getUTCDay()]} <span class="sub">${sDate(d)}</span>${dayNote(d) ? `<small>${esc(dayNote(d))}</small>` : ''}</th>`).join('')}</tr></thead>
        <tbody>${wk.fields.map((f) => `<tr><th scope="row">${esc(f.name)}</th>${days.map((d) => cell(f, d)).join('')}</tr>`).join('')}</tbody>
      </table></div>
      <div class="wplegend">${per.map(({ x, n, fields }) => `<div class="wpdiv"><i class="wpsw dv-${x.i % 6}"></i><b>${esc(x.name)}</b> <span class="sub">${x.scheduled ? `${plural(n, 'game')}${n && x.teams ? ` · ${Math.round((n * 2 / x.teams) * 10) / 10} per team` : ''}${fields.length ? ` · ${esc(fields.join(', '))}` : ''}` : 'no schedule yet'}</span></div>`).join('')}</div>
      ${unscheduled.length ? `<p class="note">${esc(unscheduled.map((d) => d.name).join(' and '))} ${unscheduled.length === 1 ? 'has' : 'have'} no schedule yet, so ${unscheduled.length === 1 ? 'it isn’t' : 'they aren’t'} shown${idle.length ? `, and the ${esc(idle.map((f) => f.name).join(', '))} ${idle.length === 1 ? 'stays' : 'stay'} blank until then` : ''}.</p>` : ''}
      <p class="note">“open” = nothing scheduled on that field that day: spare room for rain makeups. Striped days are off for the whole league. Pick a division above to move games.</p>
    </div></div>`;
  $('schBody').querySelectorAll('[data-wpweek]').forEach((b) => (b.onclick = () => { SCH.week = b.dataset.wpweek; renderWeekPlan(); }));
  $('wpWeek').onchange = (e) => { SCH.week = e.target.value; renderWeekPlan(); };
}
const shortDiv = (n) => n.replace(/\s*\(.*\)\s*/, '').replace(/^9-Year-Old League$/i, '9U');

/* ---------- open weekends: no games for this division, free for travel tournaments ---------- */
function openWeekends(sd) {
  const ow = sd.open_weekends || [];
  if (!sd.summary.first) return '';
  const range = (w) => `${sDate(w.sat, { weekday: 'short' })}–${utc(w.sun).getUTCMonth() === utc(w.sat).getUTCMonth() ? utc(w.sun).getUTCDate() : sDate(w.sun)}`;
  const brk = (w) => /spring break/i.test(w.label);
  const others = ow.filter((w) => !brk(w)), around = ow.filter(brk);
  const item = (w) => `<li><b>${esc(range(w))}</b>${w.label ? ` <span class="sub">${esc(w.label)}</span>` : ''}${w.friday_games ? ` <span class="owfri">Friday game${w.friday_games === 1 ? '' : 's'}</span>` : ''}</li>`;
  return `<div class="panel owpanel"><div class="hd"><h2>Open weekends for travel tournaments</h2><span class="sub">No ${esc(sd.plan.division)} games Saturday or Sunday, ${sDate(sd.summary.first)} – ${sDate(sd.summary.final || sd.summary.league_ends)}</span></div><div class="bd">
    ${ow.length ? `<ul class="owlist">${others.map(item).join('')}${around.map(item).join('')}</ul>
      <p class="note">${plural(ow.length, 'open weekend')}${around.length ? `, ${around.length} of them around spring break` : ''}. Weekends before Opening Day and after the final are open too.</p>`
      : '<p class="note">Every weekend in the season has games.</p>'}
  </div></div>`;
}

/* ---------- calendar ---------- */
function schCalendar(sd) {
  const dates = [...sd.slots.map((s) => s.date), ...sd.days.map((d) => d.date)].sort();
  if (!dates.length) {
    return `<div class="panel"><div class="bd"><p class="note">No game days yet. Pick a date to start: <input type="date" id="schStart" style="width:auto"> <button class="btn primary" id="schGo">Open that week</button></p></div></div>`;
  }
  const from = mondayOf(SCH.from && SCH.from < dates[0] ? SCH.from : dates[0]);
  let to = mondayOf(dates.at(-1)); if (SCH.extra) to = addDays(to, 7 * SCH.extra);
  const byDate = new Map(); sd.slots.forEach((s) => (byDate.get(s.date) || byDate.set(s.date, []).get(s.date)).push(s));
  const dayInfo = new Map(sd.days.map((d) => [d.date, d]));
  const res = new Map(sd.resources.map((r) => [r.id, r.name]));
  const total = sd.targets.total;
  let html = `<div class="schcal" role="grid" aria-label="${esc(sd.plan.division)} schedule"><div class="schrow schhead" role="row"><div class="wk"></div>${['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((d) => `<div class="dh" role="columnheader">${d}</div>`).join('')}<div class="wt">Week</div></div>`;
  for (let wk = from; wk <= to; wk = addDays(wk, 7)) {
    const days = [0, 1, 2, 3, 4, 5, 6].map((i) => addDays(wk, i));
    const games = days.flatMap((d) => byDate.get(d) || []);
    const league = games.filter((g) => g.kind === 'league');
    const lastLeague = league.at(-1);
    const allOff = !games.length && days.some((d) => dayInfo.get(d)?.kind === 'off');
    html += `<div class="schrow" role="row"><div class="wk"><b>${sDate(wk)}</b></div>`;
    for (const d of days) {
      const info = dayInfo.get(d), gs = byDate.get(d) || [];
      const first = d.endsWith('-01');
      html += `<div class="day ${info ? `d-${info.kind}` : ''} ${isWkend(d) ? 'wkend' : ''} ${utc(d).getUTCDay() === 6 ? 'sat' : ''}" role="gridcell" data-date="${d}">
        <button class="dnum" data-sday="${d}" data-dow="${DOW[utc(d).getUTCDay()]}" aria-label="${esc(sDay(d))}${info?.label ? ` — ${esc(info.label)}` : ''}${gs.length ? ` — ${plural(gs.length, 'game')}` : ''}">${first ? `<em>${sDate(d, { day: undefined, month: 'short' })}</em> ` : ''}${utc(d).getUTCDate()}</button>
        ${info?.label ? `<div class="dlab">${esc(info.label)}</div>` : ''}
        ${gs.map((g) => chip(g, res, sd, total)).join('')}
      </div>`;
    }
    const nums = games.length ? `#${games[0].n}–${games.at(-1).n}` : '';
    const poN = games.length - league.length;
    html += `<div class="wt">${games.length ? `<b>${poN && league.length ? `${league.length} league + ${poN} playoff` : plural(games.length, poN ? 'playoff game' : 'game')}</b><span>${nums}</span>${lastLeague ? `<span>each team: ${lastLeague.per_team}</span>` : ''}` : `<span class="sub">${allOff ? 'Off' : '—'}</span>`}</div></div>`;
  }
  html += `</div><div class="row schmore">${canEdit() ? '<button class="linkbtn" id="schEarlier">+ Show an earlier week</button><button class="linkbtn" id="schLater">+ Show another week</button>' : ''}</div>`;
  return html;
}

function chip(g, res, sd, total) {
  const po = g.kind !== 'league';
  const field = g.resource_id !== sd.plan.resource_id ? res.get(g.resource_id) : '';
  const tip = [`Game ${g.n} of ${total}`, po ? `${SK[g.kind]} ${g.k}` : `League game ${g.k} of ${sd.targets.league} · each team has played ${g.per_team} after this`, `${res.get(g.resource_id)} · ${span(g)}`, g.note, ...g.issues].filter(Boolean).join('\n');
  // A div, not a <button>: Chrome won't start a drag from a button.
  return `<div class="gm ${po ? 'po' : 'league'} ${g.issues.length ? 'bad' : ''}" role="button" tabindex="0" data-slot="${esc(g.id)}" ${canEdit() ? 'draggable="true"' : ''} data-tip="${esc(tip)}" aria-label="${esc(tip.replace(/\n/g, '. '))}">
    <b>#${g.n}</b><span class="gt">${t12(g.start)}</span>${po ? `<span class="gk">${SK_SHORT[g.kind]}${t_k(sd, g)}</span>` : ''}${field ? `<span class="gf">${esc(field)}</span>` : ''}${g.note ? '<span class="gnote" aria-hidden="true">•</span>' : ''}
  </div>`;
}
const t_k = (sd, g) => (sd.targets[g.kind] > 1 ? ` ${g.k}` : '');

/* ---------- list ---------- */
function schList(sd) {
  const res = new Map(sd.resources.map((r) => [r.id, r.name]));
  const off = sd.days.filter((d) => d.kind !== 'note' || d.label);
  return `<div class="panel"><div class="bd"><div class="scroll"><table class="kt schlist">
    <tr><th>#</th><th>Date</th><th>Time</th><th>Field</th><th>Game</th><th>Each team after</th><th></th></tr>
    ${sd.slots.map((g) => `<tr class="${g.issues.length ? 'bad' : ''}"><td class="num"><b>${g.n}</b><span class="sub"> of ${sd.targets.total}</span></td><td>${esc(sDay(g.date))}</td><td>${span(g)}</td><td>${esc(res.get(g.resource_id))}</td>
      <td>${g.kind === 'league' ? `League ${g.k} of ${sd.targets.league}` : `<b>${SK[g.kind]}${t_k(sd, g)}</b>`}</td><td>${g.per_team ?? ''}</td>
      <td>${g.note ? esc(g.note) : ''}${g.issues.map((i) => `<div class="iss">${esc(i)}</div>`).join('')}${canEdit() ? ` <button class="mini" data-slot="${esc(g.id)}">Edit</button>` : ''}</td></tr>`).join('')}
  </table></div>
  ${off.length ? `<h3>Days off &amp; notes</h3><table class="kt">${off.map((d) => `<tr><td>${esc(sDay(d.date))}</td><td>${d.kind === 'off' ? 'No games' : d.kind === 'rain' ? 'Rain / makeup date' : 'Note'}</td><td>${esc(d.label)}</td></tr>`).join('')}</table>` : ''}
  </div></div>`;
}

/* ---------- events ---------- */
function bindSchedule() {
  const body = $('schBody');
  body.querySelectorAll('[data-sview]').forEach((b) => (b.onclick = () => { SCH.view = b.dataset.sview; try { localStorage.setItem('sched-view', SCH.view); } catch { /* */ } renderSchedule(); }));
  body.querySelectorAll('[data-slot]').forEach((b) => {
    b.onclick = () => slotDialog(b.dataset.slot);
    if (b.tagName === 'DIV') b.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); slotDialog(b.dataset.slot); } };
  });
  body.querySelectorAll('[data-sday]').forEach((b) => (b.onclick = () => dayDialog(b.dataset.sday)));
  const go = $('schGo'); if (go) go.onclick = () => { const v = $('schStart').value; if (v) { SCH.from = v; dayDialog(v); } };
  const ea = $('schEarlier'); if (ea) ea.onclick = () => { const first = SCH.data.slots[0]?.date || SCH.data.days[0]?.date; SCH.from = addDays(mondayOf(SCH.from && SCH.from < first ? SCH.from : first), -7); renderSchedule(); };
  const la = $('schLater'); if (la) la.onclick = () => { SCH.extra = (SCH.extra || 0) + 1; renderSchedule(); };
  if (!canEdit()) return;
  // Drag and drop: onto a day = move (first free standard time that day); onto a game = swap.
  body.querySelectorAll('.gm[draggable]').forEach((g) => {
    g.ondragstart = (e) => { SCH.drag = g.dataset.slot; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', g.dataset.slot); g.classList.add('dragging'); body.classList.add('dragmode'); };
    g.ondragend = () => { SCH.drag = null; g.classList.remove('dragging'); body.classList.remove('dragmode'); body.querySelectorAll('.over').forEach((x) => x.classList.remove('over')); };
  });
  body.querySelectorAll('.day').forEach((cell) => {
    cell.ondragover = (e) => { if (!SCH.drag) return; e.preventDefault(); body.querySelectorAll('.over').forEach((x) => x !== cell && x.classList.remove('over')); cell.classList.add('over'); const tgt = e.target.closest('.gm'); body.querySelectorAll('.gm.swap').forEach((x) => x !== tgt && x.classList.remove('swap')); if (tgt && tgt.dataset.slot !== SCH.drag) tgt.classList.add('swap'); };
    cell.ondragleave = (e) => { if (!cell.contains(e.relatedTarget)) { cell.classList.remove('over'); cell.querySelectorAll('.swap').forEach((x) => x.classList.remove('swap')); } };
    cell.ondrop = async (e) => {
      e.preventDefault();
      const id = SCH.drag || e.dataTransfer.getData('text/plain'); if (!id) return;
      const onto = e.target.closest('.gm');
      const sd = SCH.data, g = sd.slots.find((x) => x.id === id);
      if (onto && onto.dataset.slot !== id) {
        const o = sd.slots.find((x) => x.id === onto.dataset.slot);
        if (await act('POST', `/api/admin/schedule/${sd.plan.id}/swap`, { a: id, b: onto.dataset.slot }, `Swapped #${g.n} and #${o.n}`)) loadSchedule();
        return;
      }
      if (g.date === cell.dataset.date) return;
      if (await act('POST', `/api/admin/schedule/${sd.plan.id}/slots`, { id, date: cell.dataset.date }, `Moved to ${sDay(cell.dataset.date)}`)) loadSchedule();
    };
  });
}

/* ---------- dialogs ---------- */
function timeOptions(date, cur) {
  const std = stdTimes(SCH.data.times, date).map(([s, e]) => ({ start: s, end: e }));
  const has = cur && std.some((x) => x.start === cur.start && x.end === cur.end);
  return std.map((x) => `<option value="${x.start}-${x.end}" ${cur && x.start === cur.start && x.end === cur.end ? 'selected' : ''}>${span(x)}</option>`).join('')
    + `<option value="custom" ${cur && !has ? 'selected' : ''}>Other time…</option>`;
}

function slotDialog(id) {
  const sd = SCH.data, g = sd.slots.find((x) => x.id === id); if (!g) return;
  const ro = !canEdit();
  openDialog(`<form class="dlg" id="slf"><h2>Game #${g.n} <span class="sub">of ${sd.targets.total}</span></h2>
    <p class="note">${g.kind === 'league' ? `League game ${g.k} of ${sd.targets.league} — after it, each team has played ${g.per_team}.` : `${SK[g.kind]}${t_k(sd, g)} of the playoffs.`} The number follows the date: move a game and the games around it renumber.</p>
    ${g.issues.map((i) => `<p class="banner">${esc(i)}</p>`).join('')}
    <label class="fld"><span>Date</span><input type="date" id="slDate" value="${g.date}" ${ro ? 'disabled' : ''}></label>
    <label class="fld"><span>Time</span><select id="slTime" ${ro ? 'disabled' : ''}>${timeOptions(g.date, g)}</select></label>
    <div class="row" id="slCustom" ${timeOptions(g.date, g).includes('value="custom" selected') ? '' : 'hidden'}><input type="time" id="slStart" value="${g.start}" style="width:auto" aria-label="Start"> to <input type="time" id="slEnd" value="${g.end}" style="width:auto" aria-label="End"></div>
    <label class="fld"><span>Field</span><select id="slRes" ${ro ? 'disabled' : ''}>${sd.resources.map((r) => `<option value="${r.id}" ${r.id === g.resource_id ? 'selected' : ''}>${esc(r.name)}${r.kind === 'cage' ? ' (cage)' : ''}</option>`).join('')}</select></label>
    <label class="fld"><span>Game</span><select id="slKind" ${ro ? 'disabled' : ''}>${Object.entries(SK).map(([k, v]) => `<option value="${k}" ${k === g.kind ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
    <label class="fld"><span>Note</span><input type="text" id="slNote" value="${esc(g.note)}" maxlength="300" placeholder="Optional" ${ro ? 'disabled' : ''}></label>
    <div class="row">${ro ? '' : '<button class="btn primary" type="submit">Save</button><button class="btn danger" type="button" id="slDel">Remove this game</button>'}<span class="spacer"></span><button class="btn" data-close>Close</button></div>
  </form>`, (d) => {
    const time = d.querySelector('#slTime'), date = d.querySelector('#slDate');
    const sync = () => { d.querySelector('#slCustom').hidden = time.value !== 'custom'; };
    time.onchange = sync;
    date.onchange = () => { const cur = time.value === 'custom' ? null : time.value; time.innerHTML = timeOptions(date.value, null); if (cur && [...time.options].some((o) => o.value === cur)) time.value = cur; sync(); };
    const del = d.querySelector('#slDel');
    if (del) del.onclick = async () => { if (!confirm(`Remove game #${g.n}?`)) return; if (await act('DELETE', `/api/admin/schedule/${sd.plan.id}/slots/${g.id}`, undefined, 'Removed')) { d.close(); loadSchedule(); } };
    d.querySelector('#slf').onsubmit = async (e) => {
      e.preventDefault(); if (ro) return;
      let start, end;
      if (time.value === 'custom') { start = d.querySelector('#slStart').value; end = d.querySelector('#slEnd').value; } else [start, end] = time.value.split('-');
      const body = { id: g.id, date: date.value, start, end, resource_id: d.querySelector('#slRes').value, kind: d.querySelector('#slKind').value, note: d.querySelector('#slNote').value };
      if (await act('POST', `/api/admin/schedule/${sd.plan.id}/slots`, body, 'Saved')) { d.close(); loadSchedule(); }
    };
  });
}

function dayDialog(date) {
  const sd = SCH.data; if (!sd) return;
  const info = sd.days.find((x) => x.date === date);
  const gs = sd.slots.filter((s) => s.date === date);
  const std = stdTimes(sd.times, date).length;
  const ro = !canEdit();
  const res = new Map(sd.resources.map((r) => [r.id, r.name]));
  openDialog(`<form class="dlg" id="dyf"><h2>${esc(utc(date).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' }))}</h2>
    ${gs.length ? `<table class="kt">${gs.map((g) => `<tr><td><b>#${g.n}</b></td><td>${span(g)}</td><td>${esc(res.get(g.resource_id))}</td><td>${g.kind === 'league' ? 'League' : SK[g.kind]}</td><td>${ro ? '' : `<button class="mini" type="button" data-edit="${g.id}">Edit</button>`}</td></tr>`).join('')}</table>` : '<p class="note">No games this day.</p>'}
    ${ro ? '' : `<div class="row"><label for="dyN" style="min-width:0">Add</label><select id="dyN" style="width:auto">${Array.from({ length: Math.max(1, std - gs.length) }, (_, i) => `<option value="${i + 1}" ${i + 1 === std - gs.length ? 'selected' : ''}>${plural(i + 1, 'game')}</option>`).join('')}</select>
      <select id="dyK" style="width:auto">${Object.entries(SK).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select>
      <button class="btn" type="button" id="dyAdd" ${gs.length >= std ? 'disabled title="Every standard time is used — edit a game to use another time"' : ''}>Add</button></div>
      <p class="note">${utc(date).getUTCDay() === 0 ? 'Sunday' : isWkend(date) ? 'Saturday' : 'Weeknight'} times: ${stdTimes(sd.times, date).map(([s, e]) => span({ start: s, end: e })).join(', ')}. New games take the first open time on ${esc(res.get(sd.plan.resource_id))}.</p>
      <h3>This day is…</h3>
      <div class="segs dykind">${[['', 'A normal day'], ['off', 'No games'], ['rain', 'Rain / makeup date'], ['note', 'Note only']].map(([k, v]) => `<label class="chkpill"><input type="radio" name="dyk" value="${k}" ${(info?.kind || '') === k ? 'checked' : ''}> ${v}</label>`).join('')}</div>
      <label class="fld"><span>Label</span><input type="text" id="dyLabel" value="${esc(info?.label || '')}" maxlength="80" placeholder="e.g. Spring break, Opening Day"></label>
      ${gs.length ? `<label class="chkpill" id="dyClearWrap" hidden><input type="checkbox" id="dyClear" checked> Also remove the ${plural(gs.length, 'game')} on this day</label>` : ''}`}
    <div class="row">${ro ? '' : '<button class="btn primary" type="submit">Save</button>'}<span class="spacer"></span><button class="btn" data-close>Close</button></div>
  </form>`, (d) => {
    d.querySelectorAll('[data-edit]').forEach((b) => (b.onclick = () => { d.close(); slotDialog(b.dataset.edit); }));
    const add = d.querySelector('#dyAdd');
    if (add) add.onclick = async () => { if (await act('POST', `/api/admin/schedule/${sd.plan.id}/fill`, { date, count: Number(d.querySelector('#dyN').value), kind: d.querySelector('#dyK').value }, 'Added')) { d.close(); loadSchedule(); } };
    const cw = d.querySelector('#dyClearWrap');
    d.querySelectorAll('[name=dyk]').forEach((r) => (r.onchange = () => { if (cw) cw.hidden = d.querySelector('[name=dyk]:checked').value !== 'off'; }));
    d.querySelector('#dyf').onsubmit = async (e) => {
      e.preventDefault(); if (ro) return;
      const kind = d.querySelector('[name=dyk]:checked')?.value || null;
      const body = { date, kind, label: d.querySelector('#dyLabel').value, clear: kind === 'off' && !!d.querySelector('#dyClear')?.checked };
      if (await act('POST', `/api/admin/schedule/${sd.plan.id}/day`, body, 'Saved')) { d.close(); loadSchedule(); }
    };
  });
}

/* Same bracket math as the server's playoffGames(). */
function poLabel(n) {
  if (!n) return 'No playoffs';
  const r16 = n > 8 ? n - 8 : 0, qf = n >= 8 ? 4 : n > 4 ? n - 4 : 0, sf = n >= 4 ? 2 : n > 2 ? n - 2 : 0;
  const byes = n > 8 ? 16 - n : n > 4 ? 8 - n : n > 2 ? 4 - n : 0;
  const rounds = [r16 && 'round of 16', qf && 'quarterfinals', sf && 'semifinals', 'final'].filter(Boolean).join(', ');
  return `${n} teams — ${byes ? `top ${byes} seed${byes > 1 ? 's' : ''} get byes; ` : ''}${rounds} (${plural(r16 + qf + sf + 1, 'game')})`;
}
function planFields(p) {
  const res = SCH.idx.resources.filter((r) => r.kind === 'field');
  return `<label class="fld"><span>Games per team</span><input type="number" id="npGames" min="1" max="60" value="${p?.games_per_team ?? 17}" style="max-width:100px"><small>League games each team plays, playoffs not counted.</small></label>
    <label class="fld"><span>Playoffs</span><select id="npPo" style="width:auto">${[16, 14, 12, 10, 8, 6, 4, 2, 0].map((v) => `<option value="${v}" ${(p?.playoff_teams ?? 8) === v ? 'selected' : ''}>${poLabel(v)}</option>`).join('')}</select><small>Single elimination. When the bracket isn’t full, the top seeds get first-round byes.</small></label>
    ${p ? `<label class="fld"><span>Weeknight times</span><span class="row" style="gap:6px;flex-wrap:wrap">${[0, 1].map((i) => { const w = (SCH.data?.times.weeknight || [])[i] || ['', '']; return `<input type="time" id="npW${i}s" value="${w[0]}" style="width:auto">–<input type="time" id="npW${i}e" value="${w[1]}" style="width:auto">`; }).join('<span class="sub">and</span>')}</span><small>This division’s standard weeknight games. New games and the time picker use these.</small></label>` : ''}
    <label class="fld"><span>Home field</span><select id="npRes" style="width:auto">${res.map((r) => `<option value="${r.id}" ${(p?.resource_id ?? '') === r.id ? 'selected' : ''}>${esc(r.name)}</option>`).join('')}</select><small>Where new games go. Any single game can be moved to another field.</small></label>`;
}
const planBody = (d) => {
  const b = { games_per_team: Number(d.querySelector('#npGames').value), playoff_teams: Number(d.querySelector('#npPo').value), resource_id: d.querySelector('#npRes').value };
  if (d.querySelector('#npW0s')) b.weeknight = [0, 1].map((i) => [d.querySelector(`#npW${i}s`).value, d.querySelector(`#npW${i}e`).value]).filter(([s, e]) => s && e);
  return b;
};

function newPlanForm() {
  const d = SCH.idx.divisions.find((x) => x.id === SCH.div);
  if (!d) return '<div class="panel"><div class="bd"><p class="note">This season has no divisions yet.</p></div></div>';
  return `<div class="panel"><div class="hd"><h2>Start the ${esc(d.name)} schedule</h2></div><div class="bd"><form class="dlg" id="npf" style="padding:0">
    <p class="note">${esc(d.name)} has ${plural(d.teams, 'team')}. Set how many games each plays; the schedule counts the games to place from that.</p>
    ${planFields(null)}
    <div class="row"><button class="btn primary" type="submit" ${canEdit() ? '' : 'disabled'}>Start the schedule</button></div></form></div></div>`;
}
function bindNewPlan() {
  const f = $('npf'); if (!f) return;
  f.querySelector('#npRes').value = /major/i.test(SCH.idx.divisions.find((x) => x.id === SCH.div)?.name || '') ? 'major-field' : f.querySelector('#npRes').value;
  f.onsubmit = async (e) => { e.preventDefault(); if (await act('POST', '/api/admin/schedule', { season: S.sid, division: SCH.div, ...planBody(f) }, 'Schedule started')) loadSchedule(); };
}

function settingsDialog() {
  const sd = SCH.data; if (!sd) return;
  openDialog(`<form class="dlg" id="psf"><h2>${esc(sd.plan.division)} schedule</h2>
    <p class="note">${plural(sd.plan.teams, 'team')} (from Season → Divisions &amp; teams).</p>
    ${planFields(sd.plan)}
    <div class="row">${canEdit() ? '<button class="btn primary" type="submit">Save</button><button class="btn danger" type="button" id="psDel">Delete this schedule</button>' : ''}<span class="spacer"></span><button class="btn" data-close>Close</button></div>
  </form>`, (d) => {
    const del = d.querySelector('#psDel');
    if (del) del.onclick = async () => { if (!confirm(`Delete the whole ${sd.plan.division} schedule — all ${sd.slots.length} games and day notes?`)) return; if (await act('DELETE', `/api/admin/schedule/${sd.plan.id}`, undefined, 'Deleted')) { d.close(); loadSchedule(); } };
    d.querySelector('#psf').onsubmit = async (e) => { e.preventDefault(); if (await act('PATCH', `/api/admin/schedule/${sd.plan.id}`, planBody(d), 'Saved')) { d.close(); loadSchedule(); } };
  });
}

$('schDiv').onchange = () => { SCH.div = $('schDiv').value; SCH.from = null; SCH.extra = 0; try { localStorage.setItem('sched-div', SCH.div); } catch { /* */ } SCH.data = null; loadSchedule(); };
$('schSettings').onclick = settingsDialog;
