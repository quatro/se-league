/* Users tab: one entry per person who may sign in, with every hat they wear —
   Admin (changes things), Board of Directors (sees every admin area, view only),
   Coach (from being named on a team; shown here, set on Divisions & teams).
   The list is for reading at a glance (access, teams, what emails each coach gets);
   changes happen in one "Manage" dialog per person. Shares helpers with app.js. */
'use strict';

const US = { list: [], mail: false, links: false, loaded: false, f: '', q: '' };

async function loadUsers() {
  US.loaded = true;
  try { const r = await call('GET', '/api/admin/users'); US.list = r.users; US.mail = r.mail; US.links = !!r.canSendLinks; renderUsers(); }
  catch (e) { toast(e.message, true); }
}

const REGS = {
  each: ['Each registration', 'An email as each player signs up'],
  daily: ['Daily summary', 'One email each morning with the day before’s sign-ups'],
  off: ['None', 'No registration emails — they check their coach page instead'],
};
const isCoachU = (u) => !!u.coachEmails;
const userKinds = [
  ['', 'Everyone', () => true],
  ['admin', 'Admins', (u) => u.role === 'admin'],
  ['board', 'Board', (u) => u.board && u.role !== 'admin'],
  ['coach', 'Coaches', isCoachU],
  ['nomail', 'Coaches getting no emails', (u) => isCoachU(u) && (u.coachEmails.regs === 'off' || (u.emailScope && u.emailScope.off.length && u.emailScope.off.length === u.emailScope.own.length))],
];

/** "Today 2:14 PM", "Dec 3", "Mar 4, 2025" — sign-in times are stored in UTC. */
function whenSeen(s) {
  if (!s) return '<span class="sub">Never</span>';
  const d = new Date(s.replace(' ', 'T') + 'Z'); if (isNaN(d)) return esc(s);
  const now = new Date(), t = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return `Today ${t}`;
  return `<span title="${esc(d.toLocaleString())}">${d.toLocaleDateString([], { month: 'short', day: 'numeric', ...(d.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}) })}</span>`;
}

/** What a coach's registration emails actually cover, in words. */
function emailCover(u) {
  const p = u.coachEmails, sc = u.emailScope || { own: [], partner: [], off: [] };
  if (p.regs === 'off') return { head: 'None', parts: [], warn: '' };
  const live = (xs) => xs.filter((d) => !sc.off.includes(d));
  const divs = [...live(sc.own), ...(p.partner ? live(sc.partner) : [])];
  const parts = [divs.length ? divs.join(' + ') : '', p.waitlist ? 'incl. waitlist' : 'no waitlist'].filter(Boolean);
  const warn = sc.off.length ? `Coach emails are off for ${sc.off.join(' + ')} (division setting)` : '';
  return { head: REGS[p.regs][0], parts, warn, none: !divs.length };
}

function emailsCell(u) {
  if (!isCoachU(u)) return '<span class="sub">—</span>';
  const c = emailCover(u);
  const cls = c.head === 'None' || c.none ? 'off' : u.coachEmails.regs;
  return `<button class="uem ${cls}" data-umanage="emails" title="Change ${esc(u.name || u.email)}’s emails">
    <b>${c.none && c.head !== 'None' ? 'None (division off)' : c.head}</b>${c.parts.length && !c.none ? `<small>${esc(c.parts.join(' · '))}</small>` : ''}${c.warn && !c.none ? `<small class="warn">${esc(c.warn)}</small>` : ''}</button>`;
}

function renderUsers() {
  const me = S.me.user.email;
  const coaches = US.list.filter(isCoachU);
  const tally = ['each', 'daily', 'off'].map((k) => [k, coaches.filter((u) => u.coachEmails.regs === k).length]).filter(([, n]) => n);
  $('userBar').innerHTML = `<div class="row volchips">${userKinds.map(([k, l, f]) => { const n = US.list.filter(f).length; return n || !k ? `<button class="chip ${US.f === k ? 'on' : ''}" data-uf="${k}">${l} ${n}</button>` : ''; }).join('')}</div>
    <input type="search" id="userQ" placeholder="Find by name, email or team" value="${esc(US.q)}" aria-label="Find a person">
    ${coaches.length ? `<p class="sub ubar-sum">Coach registration emails: ${tally.map(([k, n]) => `<b>${n}</b> ${k === 'each' ? 'each registration' : k === 'daily' ? 'daily summary' : 'none'}`).join(' · ')}</p>` : ''}`;
  const f = userKinds.find(([k]) => k === US.f)?.[2] || (() => true), q = US.q.trim().toLowerCase();
  const rows = US.list.filter(f).filter((u) => !q || [u.email, u.name, ...(u.coaching || []).map((c) => `${c.name} ${c.division}`)].join(' ').toLowerCase().includes(q));
  $('userTable').innerHTML = '<thead><tr><th>Person</th><th>Access</th><th>Coaching</th><th>Registration emails</th><th>Last sign-in</th><th></th></tr></thead><tbody>'
    + (rows.length ? '' : `<tr><td colspan="6" class="note">${US.list.length ? 'Nobody matches.' : 'Nobody yet.'}</td></tr>`)
    + rows.map((u) => {
      const coach = u.coaching || [];
      const latest = coach.length ? coach.filter((c) => c.season_id === coach[0].season_id) : [];
      const access = u.role === 'admin' ? '<span class="chip acc-admin">Admin</span>' : u.board ? '<span class="chip acc-board">Board</span>' : '<span class="chip">Member</span>';
      return `<tr data-uid="${u.id}">
      <td class="uwho"><b>${esc(u.name || u.email)}</b>${u.email === me ? ' <span class="sub">(you)</span>' : ''}${u.name ? `<small>${esc(u.email)}</small>` : ''}</td>
      <td>${access}</td>
      <td>${latest.length ? latest.map((c) => `<span class="uteam">${esc(c.name)} <span class="sub">${esc(c.division)} ${esc(c.season_id)}</span></span>`).join('') : '<span class="sub">—</span>'}</td>
      <td>${emailsCell(u)}</td>
      <td class="sub nowrap">${whenSeen(u.last_login_at)}</td>
      <td class="num"><button class="mini" data-umanage>Manage</button></td></tr>`;
    }).join('') + '</tbody>';
}

/** One person, everything about them in one place. Saves only what changed. */
function manageUser(u, focus) {
  const me = S.me.user.email, self = u.email === me, edit = canEdit();
  const dis = edit ? '' : 'disabled';
  const p = u.coachEmails, sc = u.emailScope;
  const coach = u.coaching || [];
  const latest = coach.length ? coach.filter((c) => c.season_id === coach[0].season_id) : [];
  const radio = (v) => `<label class="cvemopt"><input type="radio" name="regs" value="${v}" ${p.regs === v ? 'checked' : ''} ${dis}><span><b>${REGS[v][0]}</b><small>${REGS[v][1]}</small></span></label>`;
  const emailsSec = p ? `
    <fieldset class="dvsec" id="umEmails"><legend>Registration emails</legend>
      <p class="sub" style="margin:0">Coaches ${latest.map((c) => `<b>${esc(c.name)}</b> (${esc(c.division)})`).join(', ')} in ${esc(sc?.season || coach[0].season_id)}. Sent when a player registers or joins the waitlist.</p>
      <div class="cvemrow" role="radiogroup" aria-label="When a player registers">${radio('each')}${radio('daily')}${radio('off')}</div>
      <div class="uminc">
        <label class="chk"><input type="checkbox" name="waitlist" ${p.waitlist ? 'checked' : ''} ${dis}> <span><b>Waitlist sign-ups</b><small>Also tell them when a player joins the waitlist</small></span></label>
        ${sc?.partner.length ? `<label class="chk"><input type="checkbox" name="partner" ${p.partner ? 'checked' : ''} ${dis}> <span><b>${esc(sc.partner.join(' + '))} too</b><small>Not just ${esc(sc.own.join(' + '))} — ${esc(sc.partner.join(' + '))} shares their group</small></span></label>` : ''}
      </div>
      ${sc?.off.length ? `<p class="uwarn">Coach emails are switched off for <b>${esc(sc.off.join(' + '))}</b>, so nothing goes out for ${sc.off.length > 1 ? 'those divisions' : 'that division'} whatever is chosen here. Turn it back on under Season → Divisions &amp; teams.</p>` : ''}
    </fieldset>`
    : `<fieldset class="dvsec" id="umEmails"><legend>Registration emails</legend><p class="sub" style="margin:0">Only coaches get registration emails. Name ${esc(u.name || 'them')} as a team’s coach (Season → Divisions &amp; teams) and their choices show up here.</p></fieldset>`;
  const links = US.links ? `<div class="row">${US.mail ? '<button class="btn" type="button" data-umlink="email">Email a sign-in link</button>' : ''}<button class="btn" type="button" data-umlink="copy">Copy sign-in link</button></div>` : '';
  openDialog(`<form class="dlg umdlg" id="umf"><h2>${esc(u.name || u.email)}${self ? ' <span class="sub">(you)</span>' : ''}</h2>
    <fieldset class="dvsec"><legend>Person</legend>
      ${dfld('Name', `<input type="text" name="name" value="${esc(u.name)}" autocomplete="off" ${dis}>`)}
      ${dfld('Email', `<input type="email" name="email" value="${esc(u.email)}" autocomplete="off" ${self || !edit ? 'disabled' : ''}>`, self ? 'You can’t change your own address here.' : 'Changing it moves their teams’ coach email and parent contacts too, and signs them out.')}
    </fieldset>
    <fieldset class="dvsec"><legend>Access</legend>
      <label class="chk"><input type="checkbox" name="admin" ${u.role === 'admin' ? 'checked' : ''} ${self || !edit ? 'disabled' : ''}> <span><b>Admin</b><small>${self ? 'You can’t remove your own admin access.' : 'Sees and changes everything, including Users and Settings.'}</small></span></label>
      <label class="chk"><input type="checkbox" name="board" ${u.board || u.role === 'admin' ? 'checked' : ''} ${u.role === 'admin' || !edit ? 'disabled' : ''}> <span><b>Board of Directors</b><small>Sees every season page, changes nothing.${u.role === 'admin' ? ' Admins already see everything.' : ''}</small></span></label>
      ${latest.length ? '' : '<p class="sub" style="margin:0">Without either, they see seat counts and draft boards — plus their team, once they coach one.</p>'}
    </fieldset>
    ${emailsSec}
    <fieldset class="dvsec"><legend>Sign-in</legend>
      <p class="sub" style="margin:0">Last signed in: ${whenSeen(u.last_login_at)}. Links work once, for 20 minutes.</p>
      ${links}
    </fieldset>
    <div class="row dlgfoot">${edit ? '<button class="btn primary" type="submit">Save</button>' : ''}<button class="btn" data-close>${edit ? 'Cancel' : 'Close'}</button>${edit && !self ? '<button class="btn danger" type="button" data-umremove style="margin-left:auto">Remove…</button>' : ''}</div>
  </form>`, (d) => {
    const f = d.querySelector('form'), el = f.elements;
    // "None" means nothing goes out, so what to include doesn't apply.
    const sync = () => { if (!p) return; const off = el.regs.value === 'off'; f.querySelectorAll('.uminc input').forEach((i) => (i.disabled = off || !edit)); f.querySelector('.uminc').classList.toggle('dim', off); };
    sync(); f.querySelectorAll('[name=regs]').forEach((r) => (r.onchange = sync));
    if (focus === 'emails') requestAnimationFrame(() => { const s = d.querySelector('#umEmails'); s.scrollIntoView({ block: 'start' }); s.querySelector('input:checked,input')?.focus(); });
    f.querySelectorAll('[data-umlink]').forEach((b) => (b.onclick = () => (b.dataset.umlink === 'email' ? act('POST', `/api/admin/users/${u.id}/email-link`, {}) : copyLink(u))));
    const rm = f.querySelector('[data-umremove]');
    if (rm) rm.onclick = async () => {
      if (!confirm(`Remove ${u.email}? They'll be signed out and can't sign in again unless re-added.`)) return;
      if (await act('DELETE', `/api/admin/users/${u.id}`, {}, `Removed ${u.email}`)) { d.close(); loadUsers(); }
    };
    f.onsubmit = async (e) => {
      e.preventDefault();
      const patch = {};
      if (el.name.value.trim() !== (u.name || '')) patch.name = el.name.value.trim();
      if (!self) {
        const role = el.admin.checked ? 'admin' : 'user';
        if (role !== u.role) patch.role = role;
        if (role !== 'admin' && el.board.checked !== !!u.board) patch.board = el.board.checked;
      }
      const email = el.email.value.trim().toLowerCase();
      const prefs = {};
      if (p) {
        if (el.regs.value !== p.regs) prefs.regs = el.regs.value;
        if (el.waitlist.checked !== p.waitlist) prefs.waitlist = el.waitlist.checked;
        if (el.partner && el.partner.checked !== p.partner) prefs.partner = el.partner.checked;
      }
      const msgs = [];
      if (Object.keys(patch).length) { if (!(await act('PATCH', `/api/admin/users/${u.id}`, patch))) return; msgs.push('details'); }
      if (Object.keys(prefs).length) { if (!(await act('PUT', `/api/admin/users/${u.id}/coach-emails`, prefs))) return; msgs.push('emails'); }
      if (!self && email && email !== u.email) {
        if (!confirm(`Change ${u.email} to ${email}?\nTheir team's coach email and any parent contacts with the old address change too. They'll need to sign in again.`)) return;
        if (!(await act('PATCH', `/api/admin/users/${u.id}`, { email }))) return;
        msgs.push('email');
      }
      if (!msgs.length) toast('Nothing changed');
      d.close(); loadUsers();
    };
  });
}

async function copyLink(u) {
  const r = await act('POST', `/api/admin/users/${u.id}/link`, {});
  if (!r?.url) return;
  try { await navigator.clipboard.writeText(r.url); toast(`Sign-in link for ${u.email} copied — it works once, for 20 minutes`); }
  catch { prompt(`Sign-in link for ${u.email} (works once, for 20 minutes):`, r.url); }
}

/** Add someone: a dialog, so the page stays about the people already on the list. */
function addUserDialog() {
  const invite = US.links && US.mail;
  const note = !US.links ? 'Once added, they sign in from the sign-in page with their email. Only the league’s sign-in owner can send links to other people.'
    : !US.mail ? 'Email isn’t set up yet, so nothing is sent — use “Copy sign-in link” under Manage and send it to them yourself.' : '';
  openDialog(`<form class="dlg dvdlg" id="uaf"><h2>Add someone</h2>
    ${dfld('Email', '<input type="email" name="email" required autocomplete="off" autofocus>')}
    ${dfld('Name', '<input type="text" name="name" autocomplete="off" placeholder="Optional">')}
    ${dfld('Access', '<select name="role"><option value="user">Member — seat counts, draft boards (and their team, if they coach)</option><option value="admin">Admin — sees and changes everything</option></select>')}
    <label class="chk"><input type="checkbox" name="board"> <span><b>Board of Directors</b> <small>Sees every season page, changes nothing.</small></span></label>
    ${invite ? '<label class="chk"><input type="checkbox" name="invite" checked> <span><b>Email them a sign-in link now</b></span></label>' : ''}
    ${note ? `<p class="note" style="margin:0">${note}</p>` : ''}
    <p class="err-text" id="uaErr"></p>
    <div class="row dlgfoot"><button class="btn primary" type="submit">Add</button><button class="btn" data-close>Cancel</button></div>
  </form>`, (d) => {
    const f = d.querySelector('form');
    f.onsubmit = async (e) => {
      e.preventDefault();
      const el = f.elements;
      const body = { email: el.email.value, name: el.name.value, role: el.role.value, board: el.board.checked, invite: invite && !!el.invite?.checked };
      if (await act('POST', '/api/admin/users', body)) { d.close(); loadUsers(); }
    };
  });
}
$('userAddBtn').onclick = addUserDialog;

$('userBar').onclick = (e) => { const b = e.target.closest('[data-uf]'); if (b) { US.f = b.dataset.uf; renderUsers(); } };
$('userBar').oninput = (e) => {
  if (e.target.id !== 'userQ') return;
  US.q = e.target.value; const at = e.target.selectionStart;
  renderUsers(); const q = $('userQ'); q.focus(); q.setSelectionRange(at, at);
};

$('userTable').onclick = (e) => {
  const tr = e.target.closest('[data-uid]'); if (!tr) return;
  const u = US.list.find((x) => x.id === Number(tr.dataset.uid)); if (!u) return;
  const b = e.target.closest('[data-umanage]');
  if (b) manageUser(u, b.dataset.umanage);
};
