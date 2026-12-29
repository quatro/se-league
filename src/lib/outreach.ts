import { randomBytes } from 'node:crypto'
import { config } from '../config.js'
import { db } from '../db.js'
import { campaign, mustCampaign, returningMatches } from './campaigns.js'
import { audit, changed, mustSeason, updateEnrollment, UserError, type Enrollment, type Kid } from './league.js'
import { mailConfigured, sendBatch, type Mail } from './mailer.js'
import { STATUSES, uid, type Status } from './text.js'
import { e164, isOptedOut, plainText, prettyPhone, quietHours, segments, sendMany, sendSms, smsConfigured } from './sms.js'

// Outreach: asking returning families to register early, so the league knows
// its numbers sooner. Pick a season's divisions and which returners (usually
// Anticipated and Need to contact — anyone already Registered drops out on their
// own), and every parent email on file gets one message covering all of their
// kids, with a personal link that opens the registration form already filled
// in. Sending again later only reaches families who still haven't registered.

/**
 * A group (divisions × statuses × how the family answered the interest check), or — when kidIds is set — just
 * those players' parents. Answers: 'yes' (said they're playing), 'unsure', 'none' (no answer on record yet).
 * No answers given means everyone, as before.
 */
export type Answer = 'yes' | 'unsure' | 'none'
export const ANSWERS: readonly Answer[] = ['yes', 'unsure', 'none']
export interface Filter { divisionIds: string[]; statuses: Status[]; kidIds?: string[]; answers?: Answer[] }
export type Kind = 'register' | 'interest'
/** How it goes out: email, text, or both (each family gets whichever they have). */
export type Channel = 'email' | 'text' | 'both'
export interface OutreachInput extends Filter { seasonId: string; campaignId: string; subject: string; body: string; kind?: Kind; channel?: Channel; smsBody?: string }
const usesEmail = (c?: Channel) => c !== 'text'
const usesText = (c?: Channel) => c === 'text' || c === 'both'

// Texts: short, plain characters (one curly quote makes a text cost 3x), and a way to opt out.
// Written to fit one 160-character text with a typical name ("Sam and Ella") and the short link.
export const SMS_REGISTER = `{league}: {season} registration is open! Sign up {players} here: {link} Reply STOP to opt out`
export const SMS_INTEREST = `{league}: Is {players} playing in {season}? Tap to answer: {answer_link} Reply STOP to opt out`
export const SMS_REMINDER = `{league}: Still need to hear if {players} is playing in {season}. Tap: {answer_link} Reply STOP to opt out`
const OPT_OUT = 'Reply STOP to opt out'
/** The short link texted to a family (/r/<token>): it opens their registration link or their answer page. */
const shortLink = (token: string) => `${config.baseUrl}/r/${token}`
export function shortTarget(token: string): string | null {
  const m = db.prepare('SELECT m.token, o.kind, o.campaign_id FROM outreach_messages m JOIN outreach o ON o.id = m.outreach_id WHERE m.token = ?').get(token) as { token: string; kind: Kind; campaign_id: string } | undefined
  if (!m) return null
  const c = campaign(m.campaign_id)
  return m.kind === 'interest' || !c ? `/interest/${m.token}` : `/register/${encodeURIComponent(c.slug)}?invite=${m.token}`
}

export const DEFAULT_SUBJECT = 'Register {players} for {season} — returning players first'
export const DEFAULT_BODY = `Hi {parent_first},

Registration for the {season} season is open, and we're asking returning families to sign up first. The sooner we hear from you, the better we can plan teams for everyone.

{player_details}

Your personal link fills in the form for you:
{link}

If {players} won't be playing this year, just reply and let us know.

Thank you,
{league}`

// The interest check: one click per kid — no form, no payment — so the league hears early who's coming back.
export const INTEREST_SUBJECT = 'Is {players} playing in {season}?'
export const INTEREST_BODY = `Hi {parent_first},

We're planning teams for the {season} season and want to save a spot for every returning player. Will {players} be playing?

{answer_buttons}

One click is all it takes — registration comes later. Changed your mind? Just click again.

Thank you,
{league}`

// The follow-up: same thread, only the kids still unanswered, same answer buttons.
export const REMINDER_BODY = `Hi {parent_first},

Just following up on our note about the {season} season — we haven't heard back yet about {players}.

{answer_buttons}

One click is all it takes. If you've already told your coach, please click anyway so we have it on record.

Thank you,
{league}`

const FIELDS = ['parent_first', 'parent', 'players', 'player_details', 'link', 'answer_buttons', 'answer_link', 'season', 'league']
export type Intent = 'yes' | 'no' | 'unsure'
export const INTENT_LABEL: Record<Intent, string> = { yes: 'Yes, playing', no: 'Not this year', unsure: 'Not sure yet' }
const answerUrl = (token: string, kidId: string, a: Intent) => `${config.baseUrl}/interest/${token}?kid=${encodeURIComponent(kidId)}&a=${a}`

interface AudienceKid { id: string; name: string; division: string; team: string | null; status: Status }
export interface Family { email: string; phone?: string; name: string; kids: AudienceKid[] }

function filterOf(f: Partial<Filter>): Filter {
  const statuses = (f.statuses?.length ? f.statuses : ['Anticipated', 'Need to contact']).filter((s) => (STATUSES as readonly string[]).includes(s)) as Status[]
  const kidIds = [...new Set(f.kidIds ?? [])].slice(0, 20)
  if (kidIds.length) return { divisionIds: [], statuses, kidIds }
  const answers = ANSWERS.filter((a) => f.answers?.includes(a))
  // All three (or none picked) is the same as no answer filter.
  return answers.length && answers.length < ANSWERS.length ? { divisionIds: f.divisionIds ?? [], statuses, answers } : { divisionIds: f.divisionIds ?? [], statuses }
}
const answerOf = (intent: string): Answer | 'no' => (intent === 'yes' || intent === 'unsure' || intent === 'no' ? intent : 'none')

/**
 * Who a filter reaches: one family per parent (by email, or by mobile when there's no email), plus the kids
 * no one can reach this way. A phone shared by two parents is texted once.
 */
export function audience(seasonId: string, f: Partial<Filter> & { kind?: Kind; channel?: Channel }) {
  mustSeason(seasonId)
  // One interest thread per player per season: anyone already asked gets reminders, never a second check.
  const asked = f.kind === 'interest' ? askedKidIds(seasonId) : new Set<string>()
  let alreadyAsked = 0
  const { divisionIds, statuses, kidIds, answers } = filterOf(f)
  // Picked players: anyone this season who hasn't registered yet (new or returning, any status).
  const all = (kidIds?.length
    ? db.prepare(`SELECT k.id, k.name, d.name AS division, t.name AS team, e.status, e.intent, d.sort
      FROM enrollments e JOIN kids k ON k.id = e.kid_id JOIN divisions d ON d.id = e.division_id LEFT JOIN teams t ON t.id = e.team_id
      WHERE e.season_id = ? AND e.status <> 'Registered' AND k.no_contact = '' AND e.kid_id IN (${kidIds.map(() => '?').join(',')})
      ORDER BY d.sort, t.name, k.name`).all(seasonId, ...kidIds)
    : db.prepare(`SELECT k.id, k.name, d.name AS division, t.name AS team, e.status, e.intent, d.sort
      FROM enrollments e JOIN kids k ON k.id = e.kid_id JOIN divisions d ON d.id = e.division_id LEFT JOIN teams t ON t.id = e.team_id
      WHERE e.season_id = ? AND e.returner = 1 AND k.no_contact = '' AND e.status IN (${statuses.map(() => '?').join(',')})
        ${divisionIds.length ? `AND e.division_id IN (${divisionIds.map(() => '?').join(',')})` : ''}
      ORDER BY d.sort, t.name, k.name`).all(seasonId, ...statuses, ...divisionIds)) as (AudienceKid & { sort: number; intent: string })[]
  // How many kids in this group fall in each answer cohort, so the composer can show the choices with their sizes.
  const byAnswer: Record<Answer, number> = { yes: 0, unsure: 0, none: 0 }
  for (const r of all) { const a = answerOf(r.intent); if (a !== 'no') byAnswer[a]++ }
  const rows = answers ? all.filter((r) => (answers as string[]).includes(answerOf(r.intent))) : all
  const ch = f.channel ?? 'email'
  const contacts = db.prepare(`SELECT name, email, phone FROM contacts WHERE kid_id = ? AND (email <> '' OR phone <> '') ORDER BY created_at, rowid`)
  const fams = new Map<string, Family>()
  const missing: AudienceKid[] = []
  const phoneOwner = new Map<string, Family>()
  let optedOut = 0
  for (const r of rows) {
    if (asked.has(r.id)) { alreadyAsked++; continue }
    const kid: AudienceKid = { id: r.id, name: r.name, division: r.division, team: r.team, status: r.status }
    let reached = false
    for (const c of contacts.all(r.id) as { name: string; email: string; phone: string }[]) {
      // The email is always kept (it's who the family is: the form pre-fill, the audit trail); it's only *sent to* when emailing.
      const email = c.email
      let phone = usesText(ch) ? e164(c.phone) : ''
      if (phone && isOptedOut(phone)) { optedOut++; phone = '' }
      const owner = phone ? phoneOwner.get(phone) : undefined
      const addKid = (x: Family) => { if (!x.kids.some((k) => k.id === kid.id)) x.kids.push(kid) }
      // Reachable by this channel? Email needs an address; text needs a mobile (a shared one is texted once, through the first parent).
      const viaEmail = usesEmail(ch) && !!email, viaText = !!phone && !owner
      if (!viaEmail && !viaText) { if (owner) { addKid(owner); reached = true } continue }
      const key = email ? `e:${email}` : `p:${phone}`
      const fam = fams.get(key) ?? { email, phone: '', name: c.name, kids: [] }
      fams.set(key, fam)
      if (viaText && !fam.phone) { fam.phone = phone; phoneOwner.set(phone, fam) }
      else if (owner && owner !== fam) addKid(owner)
      if (!fam.name) fam.name = c.name
      addKid(fam)
      reached = true
    }
    if (!reached) missing.push(kid)
  }
  const families = [...fams.values()]
  return { families, missing, kids: rows.length - alreadyAsked, alreadyAsked, optedOut, byAnswer,
    emails: usesEmail(ch) ? families.filter((x) => x.email).length : 0, texts: families.filter((x) => x.phone).length }
}

const firstName = (n: string) => n.trim().split(/\s+/)[0] ?? ''
const listNames = (ns: string[]) => (ns.length <= 1 ? ns.join('') : `${ns.slice(0, -1).join(', ')} and ${ns.at(-1)}`)
const linkFor = (slug: string, token: string) => `${config.baseUrl}/register/${encodeURIComponent(slug)}?invite=${token}`

function vars(fam: Family, link: string, year: number, token = 'personal-link') {
  return {
    answer_link: `${config.baseUrl}/interest/${token}`,
    parent_first: firstName(fam.name) || 'there',
    parent: fam.name || 'there',
    players: listNames(fam.kids.map((k) => firstName(k.name))),
    player_details: fam.kids.map((k) => `• ${k.name} — ${k.division}${k.team ? `, ${k.team}` : ''}`).join('\n'),
    link, season: String(year), league: config.leagueName,
  } as Record<string, string>
}
const fill = (tpl: string, v: Record<string, string>) => tpl.replace(/\{(\w+)\}/g, (m, k: string) => (k in v ? v[k]! : m))
const escHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!))

/** Plain text plus a simple HTML version: paragraphs, line breaks, and the personal link as a button. An interest check's {answer_buttons} becomes three buttons per kid. */
export function compose(subject: string, body: string, fam: Family, link: string, year: number, token = 'personal-link'): Mail {
  const v = vars(fam, link, year, token)
  const btn = (href: string, label: string, bg: string) => `<a href="${escHtml(href)}" style="display:inline-block;margin:4px 6px 4px 0;background:${bg};color:#fff;padding:9px 14px;border-radius:6px;text-decoration:none;font-weight:bold;font-size:14px">${escHtml(label)}</a>`
  const answersText = fam.kids.map((k) => `${k.name}:\n  ${INTENT_LABEL.yes} — ${answerUrl(token, k.id, 'yes')}\n  ${INTENT_LABEL.no} — ${answerUrl(token, k.id, 'no')}\n  ${INTENT_LABEL.unsure} — ${answerUrl(token, k.id, 'unsure')}`).join('\n\n')
  const answersHtml = fam.kids.map((k) => `<div style="margin:0 0 14px"><b>${escHtml(k.name)}</b> <span style="color:#5d6577">${escHtml(k.division)}${k.team ? ` · ${escHtml(k.team)}` : ''}</span><br>${
    btn(answerUrl(token, k.id, 'yes'), INTENT_LABEL.yes, '#1f7a4d')}${btn(answerUrl(token, k.id, 'no'), INTENT_LABEL.no, '#5d6577')}${btn(answerUrl(token, k.id, 'unsure'), INTENT_LABEL.unsure, '#b5651d')}</div>`).join('')
  const MARK = '\u0000answers\u0000'
  const text = fill(body, { ...v, answer_buttons: answersText })
  const forHtml = fill(body, { ...v, answer_buttons: MARK })
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#14213D;max-width:560px">${
    forHtml.split(/\n{2,}/).map((p) => p.trim() === MARK ? answersHtml : `<p>${p.trim().split('\n').map((line) => {
      // A line that is just the link becomes a button; elsewhere it's an ordinary link.
      if (line.trim() === link) return `<a href="${escHtml(link)}" style="display:inline-block;margin-top:6px;background:#14213D;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none;font-weight:bold">Register now</a>`
      return escHtml(line).replace(escHtml(link), `<a href="${escHtml(link)}">${escHtml(link)}</a>`)
    }).join('<br>')}</p>`).join('')}</div>`
  return { to: fam.email, subject: fill(subject, v).replace(/\s+/g, ' ').trim(), text, html }
}

/** The text version: plain characters, no buttons — {answer_link} opens the same one-click answer page. Ends with how to opt out. */
export function composeSms(body: string, fam: Family, link: string, year: number, token = 'personal-link') {
  const v = { ...vars(fam, link, year, token), link: shortLink(token), answer_link: shortLink(token) }
  let text = plainText(fill(body.trim(), { ...v, player_details: fam.kids.map((k) => `${k.name} (${k.division})`).join(', '), answer_buttons: v.answer_link }))
  if (!/\bSTOP\b/.test(text)) text += ` ${OPT_OUT}`
  return { to: fam.phone ?? '', text, ...segments(text) }
}

function check(inp: OutreachInput) {
  const s = mustSeason(inp.seasonId)
  const c = mustCampaign(inp.campaignId)
  if (c.season_id !== s.id) throw new UserError(`${c.name} isn't a ${s.year} registration`)
  if (usesEmail(inp.channel)) {
    if (!inp.subject.trim() || !inp.body.trim()) throw new UserError('Write a subject and a message')
    if (inp.kind === 'interest') { if (!inp.body.includes('{answer_buttons}')) throw new UserError('Put {answer_buttons} in the message — it’s where each family clicks their answer') }
    else if (!inp.body.includes('{link}')) throw new UserError('Put {link} in the message — it is each family’s personal registration link')
  }
  if (usesText(inp.channel)) {
    const t = inp.smsBody ?? ''
    if (!t.trim()) throw new UserError('Write the text message')
    if (inp.kind === 'interest' ? !/\{answer_link\}|\{answer_buttons\}/.test(t) : !t.includes('{link}')) throw new UserError(inp.kind === 'interest' ? 'Put {answer_link} in the text — it’s where the family taps their answer' : 'Put {link} in the text — it is each family’s personal registration link')
  }
  const unknown = [...(usesEmail(inp.channel) ? [...inp.body.matchAll(/\{(\w+)\}/g), ...inp.subject.matchAll(/\{(\w+)\}/g)] : []), ...(usesText(inp.channel) ? (inp.smsBody ?? '').matchAll(/\{(\w+)\}/g) : [])].map((m) => m[1]!).filter((k) => !FIELDS.includes(k))
  if (unknown.length) throw new UserError(`Unknown field {${unknown[0]}} — use ${FIELDS.map((f) => `{${f}}`).join(', ')}`)
  return { s, c }
}

/** What the admin sees before sending: counts, the kids with no email on file, and the first family's message. */
export function preview(inp: OutreachInput) {
  const s = mustSeason(inp.seasonId)
  const a = audience(inp.seasonId, inp)
  const c = inp.campaignId ? campaign(inp.campaignId) : undefined
  const fe = usesEmail(inp.channel) ? a.families.find((x) => x.email) : undefined, fp = a.families.find((x) => x.phone)
  const sample = usesEmail(inp.channel) && fe && c ? compose(inp.subject, inp.body, fe, linkFor(c.slug, 'personal-link'), s.year) : null
  const smsSample = usesText(inp.channel) && fp && c && inp.smsBody?.trim() ? { ...composeSms(inp.smsBody, fp, linkFor(c.slug, 'xxxxxxxxxxxxxxxxxxxxxxxx'), s.year, 'xxxxxxxxxxxxxxxxxxxxxxxx'), to: prettyPhone(fp.phone!) } : null
  return {
    families: a.families.length, kids: a.kids, reached: a.kids - a.missing.length, missing: a.missing, alreadyAsked: a.alreadyAsked, byAnswer: a.byAnswer,
    emails: a.emails, texts: a.texts, optedOut: a.optedOut, channel: inp.channel ?? 'email',
    to: filterOf(inp).kidIds ? a.families.map((f) => ({ email: f.email, phone: f.phone ? prettyPhone(f.phone) : '', name: f.name })) : undefined,
    sample, smsSample, mail: mailConfigured() ? { from: config.mail.from } : null, sms: smsConfigured(), quiet: quietHours(),
  }
}

const token = () => randomBytes(18).toString('base64url')

/** Record an outreach and one message per family. Nothing is sent yet. */
export function createOutreach(inp: OutreachInput, actor: string): string {
  check(inp)
  const a = audience(inp.seasonId, inp)
  if (!a.families.length && a.alreadyAsked && !a.kids) throw new UserError(`${a.alreadyAsked === 1 ? 'This player was' : `All ${a.alreadyAsked} players were`} already asked this season — send a reminder from the Interest check tab instead`)
  const how = inp.channel === 'text' ? 'a mobile number' : inp.channel === 'both' ? 'an email or mobile number' : 'an email'
  if (!a.families.length) throw new UserError(a.kids ? `None of these families have ${how} on file yet` : filterOf(inp).kidIds ? 'That player is already registered — nothing to send' : filterOf(inp).answers ? 'No returning players match these answers' : 'No returning players match — everyone may already be registered')
  const id = uid(), ch = inp.channel ?? 'email'
  // The email fields still describe a text-only send (the list and detail views show the subject), so give it one.
  const subject = usesEmail(ch) ? inp.subject.trim() : `Text: ${plainText((inp.smsBody ?? '').trim()).replace(/\s+/g, ' ').slice(0, 80)}`
  db.transaction(() => {
    db.prepare('INSERT INTO outreach (id, season_id, campaign_id, subject, body, filter, created_by, kind, channel, sms_body) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, inp.seasonId, inp.campaignId, subject, usesEmail(ch) ? inp.body : '', JSON.stringify(filterOf(inp)), actor, inp.kind ?? 'register', ch, usesText(ch) ? (inp.smsBody ?? '').trim() : '')
    const ins = db.prepare('INSERT INTO outreach_messages (id, outreach_id, email, name, kid_ids, token, status, phone, sms_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    for (const f of a.families) ins.run(uid(), id, f.email, f.name, JSON.stringify(f.kids.map((k) => k.id)), token(), f.email && usesEmail(ch) ? 'queued' : 'none', f.phone ?? '', f.phone ? 'queued' : 'none')
  })()
  return id
}

interface Msg { id: string; outreach_id: string; email: string; name: string; kid_ids: string; token: string; status: string; error: string; sent_at: string | null; clicked_at: string | null
  phone: string; sms_status: string; sms_sid: string | null; sms_error: string; sms_sent_at: string | null }
interface Outreach { id: string; season_id: string; campaign_id: string; subject: string; body: string; filter: string; created_by: string; created_at: string; kind: Kind; channel: Channel; sms_body: string }
/** Who the family is in the audit trail: their email, or their phone. */
const whoOf = (m: Pick<Msg, 'email' | 'phone'>) => m.email || m.phone
const outreach = (id: string) => db.prepare('SELECT * FROM outreach WHERE id = ?').get(id) as Outreach | undefined
function mustOutreach(id: string) { const o = outreach(id); if (!o) throw new UserError('Unknown outreach'); return o }

/** A message's family as it stands now (kids who registered since are left out of a retry). */
function familyOf(m: Msg): Family {
  const ids = JSON.parse(m.kid_ids) as string[]
  const o = outreach(m.outreach_id)!
  const kids = ids.map((id) => db.prepare(`SELECT k.id, k.name, d.name AS division, t.name AS team, e.status FROM enrollments e JOIN kids k ON k.id = e.kid_id
    JOIN divisions d ON d.id = e.division_id LEFT JOIN teams t ON t.id = e.team_id WHERE e.season_id = ? AND e.kid_id = ? AND k.no_contact = ''`).get(o.season_id, id) as AudienceKid | undefined).filter(Boolean) as AudienceKid[]
  return { email: m.email, phone: m.phone, name: m.name, kids }
}

const sending = new Set<string>()

/**
 * Send every message not yet sent (new ones, and any that failed before), by email and/or text. Exported ones are
 * left alone — those families were reached some other way. Texts wait during quiet hours (evenings): emails still go,
 * and "Send the rest" in the morning sends the texts.
 */
export async function sendOutreach(id: string, actor: string) {
  const o = mustOutreach(id)
  const pending = (db.prepare(`SELECT * FROM outreach_messages WHERE outreach_id = ? AND (status IN ('queued','failed') OR sms_status IN ('queued','failed'))`).all(id) as Msg[])
  const wantsMail = pending.some((m) => ['queued', 'failed'].includes(m.status)), wantsText = pending.some((m) => ['queued', 'failed'].includes(m.sms_status))
  if (wantsMail && !mailConfigured() && !(wantsText && smsConfigured())) throw new UserError('Email isn’t set up yet — export the list with personal links instead')
  if (wantsText && !smsConfigured() && !(wantsMail && mailConfigured())) throw new UserError('Texting isn’t set up yet — export the list with personal links instead')
  if (sending.has(id)) throw new UserError('Already sending — give it a moment')
  sending.add(id)
  try {
    const s = mustSeason(o.season_id), c = mustCampaign(o.campaign_id)
    const todo = (mailConfigured() ? (db.prepare(`SELECT * FROM outreach_messages WHERE outreach_id = ? AND status IN ('queued','failed') ORDER BY email, phone`).all(id) as Msg[]) : [])
      .map((m) => ({ m, fam: familyOf(m) })).filter((x) => x.fam.kids.some((k) => k.status !== 'Registered'))
    let sent = 0, failed = 0
    for (let i = 0; i < todo.length; i += 100) {
      const chunk = todo.slice(i, i + 100)
      const out = await sendBatch(chunk.map(({ m, fam }) => compose(o.subject, o.body, fam, linkFor(c.slug, m.token), s.year, m.token)))
      db.transaction(() => chunk.forEach(({ m, fam }, j) => {
        const r = out[j]!
        db.prepare(`UPDATE outreach_messages SET status = ?, provider_id = ?, error = ?, sent_at = CASE WHEN ? THEN datetime('now') ELSE sent_at END WHERE id = ?`)
          .run(r.ok ? 'sent' : 'failed', r.id, r.error, r.ok ? 1 : 0, m.id)
        if (r.ok) { sent++; for (const k of fam.kids) audit(actor, 'outreach_emailed', o.season_id, k.id, { to: m.email, subject: o.subject }) } else failed++
      }))()
    }
    // Texts
    let texted = 0, textFailed = 0, optedOut = 0, textError = ''
    const held = wantsText && smsConfigured() && quietHours()
    if (smsConfigured() && !held) {
      const texts = (db.prepare(`SELECT * FROM outreach_messages WHERE outreach_id = ? AND sms_status IN ('queued','failed') ORDER BY email, phone`).all(id) as Msg[])
        .map((m) => ({ m, fam: familyOf(m) })).filter((x) => x.fam.kids.some((k) => k.status !== 'Registered'))
      await sendMany(texts, async ({ m, fam }) => {
        const r = await sendSms(m.phone, composeSms(o.sms_body, fam, linkFor(c.slug, m.token), s.year, m.token).text, m.id)
        db.prepare(`UPDATE outreach_messages SET sms_status = ?, sms_sid = ?, sms_error = ?, sms_sent_at = CASE WHEN ? THEN datetime('now') ELSE sms_sent_at END WHERE id = ?`)
          .run(r.ok ? 'sent' : r.optedOut ? 'opted_out' : 'failed', r.sid, r.error, r.ok ? 1 : 0, m.id)
        if (r.ok) { texted++; for (const k of fam.kids) audit(actor, 'outreach_texted', o.season_id, k.id, { to: m.phone }) }
        else if (r.optedOut) optedOut++
        else { textFailed++; textError ||= r.error }
      })
    }
    audit(actor, 'outreach_sent', o.season_id, null, { outreach: id, sent, failed, texted, textFailed, optedOut })
    changed()
    const error = failed ? (db.prepare(`SELECT error FROM outreach_messages WHERE outreach_id = ? AND status = 'failed' LIMIT 1`).get(id) as { error: string }).error : textError
    return { sent, failed, texted, textFailed, optedOut, held, error }
  } finally { sending.delete(id) }
}

/** The result of a send, as one line for the admin. */
export function sendSummary(r: Awaited<ReturnType<typeof sendOutreach>>) {
  const parts = [r.sent ? `${r.sent} emailed` : '', r.texted ? `${r.texted} texted` : '', r.failed + r.textFailed ? `${r.failed + r.textFailed} failed — ${r.error}` : '',
    r.optedOut ? `${r.optedOut} opted out of texts` : '', r.held ? 'texts wait until 8am (quiet hours) — press “Send the rest” then' : ''].filter(Boolean)
  return parts.join(' · ') || 'Nothing left to send'
}

/** One message to an admin's own email address or mobile, with the first family's details, to check how it reads. */
export async function sendTest(inp: OutreachInput, to: string) {
  const { s, c } = check(inp)
  const phone = e164(to)
  const fam = audience(inp.seasonId, inp).families[0] ?? { email: to, name: 'Pat Parent', kids: [{ id: '', name: 'Sample Player', division: 'Majors', team: 'Reds', status: 'Anticipated' as Status }] }
  if (phone && !/@/.test(to)) {
    if (!usesText(inp.channel)) throw new UserError('This one goes by email — enter an email address for the test')
    if (!smsConfigured()) throw new UserError('Texting isn’t set up yet')
    const r = await sendSms(phone, `[Test] ${composeSms(inp.smsBody ?? '', fam, linkFor(c.slug, 'test-link'), s.year, 'test-link').text}`)
    if (!r.ok) throw new UserError(`Test didn’t send: ${r.error}`)
    return { ok: true, message: `Test text sent to ${prettyPhone(phone)}` }
  }
  if (!usesEmail(inp.channel)) throw new UserError('This one goes by text — enter a mobile number for the test')
  if (!mailConfigured()) throw new UserError('Email isn’t set up yet')
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) throw new UserError('Enter the email address or mobile number to send the test to')
  const mail = compose(inp.subject, inp.body, { ...fam, email: to }, linkFor(c.slug, 'test-link'), s.year)
  const [r] = await sendBatch([{ ...mail, subject: `[Test] ${mail.subject}` }])
  if (!r!.ok) throw new UserError(`Test didn’t send: ${r!.error}`)
  return { ok: true, message: `Test sent to ${to}` }
}

/** The list as CSV — email, parent, players, message, personal link — for sending from another tool. Marks unsent messages as exported. */
export function exportOutreach(id: string): string[][] {
  const o = mustOutreach(id), s = mustSeason(o.season_id), c = mustCampaign(o.campaign_id)
  const msgs = db.prepare('SELECT * FROM outreach_messages WHERE outreach_id = ? ORDER BY email, phone').all(id) as Msg[]
  db.prepare(`UPDATE outreach_messages SET status = 'exported' WHERE outreach_id = ? AND status = 'queued'`).run(id)
  db.prepare(`UPDATE outreach_messages SET sms_status = 'exported' WHERE outreach_id = ? AND sms_status = 'queued'`).run(id)
  const rows = [['Email', 'Mobile', 'Parent', 'Players', 'Subject', 'Message', 'Text message', 'Personal link', 'Email status', 'Text status']]
  for (const m of msgs) {
    const fam = familyOf(m), link = linkFor(c.slug, m.token)
    const mail = m.email && o.body ? compose(o.subject, o.body, fam, link, s.year, m.token) : null
    const sms = m.phone && o.sms_body ? composeSms(o.sms_body, fam, link, s.year, m.token).text : ''
    rows.push([m.email, m.phone ? prettyPhone(m.phone) : '', m.name, fam.kids.map((k) => k.name).join('; '), mail?.subject ?? '', mail?.text ?? '', sms,
      o.kind === 'interest' ? `${config.baseUrl}/interest/${m.token}` : link, m.status === 'queued' ? 'exported' : m.status, m.sms_status === 'queued' ? 'exported' : m.sms_status])
  }
  return rows
}

/** Sent outreach for a season, newest first, with how it's doing. */
export function listOutreach(seasonId: string) {
  const os = db.prepare('SELECT * FROM outreach WHERE season_id = ? ORDER BY created_at DESC, rowid DESC').all(seasonId) as Outreach[]
  return os.map((o) => {
    const ms = db.prepare('SELECT * FROM outreach_messages WHERE outreach_id = ?').all(o.id) as Msg[]
    const kidIds = [...new Set(ms.flatMap((m) => JSON.parse(m.kid_ids) as string[]))]
    const registered = kidIds.filter((k) => db.prepare(`SELECT 1 FROM enrollments WHERE season_id = ? AND kid_id = ? AND status = 'Registered'`).get(o.season_id, k)).length
    const n = (st: string) => ms.filter((m) => m.status === st).length, t = (st: string) => ms.filter((m) => m.sms_status === st).length
    const replies = (db.prepare(`SELECT COUNT(*) n FROM sms_log WHERE direction = 'in' AND status = 'reply' AND message_id IN (SELECT id FROM outreach_messages WHERE outreach_id = ?)`).get(o.id) as { n: number }).n
    // An interest check's answers, kid by kid (answered on or after the day it was sent; later answers win).
    const answers = { yes: 0, no: 0, unsure: 0, none: 0 }
    if (o.kind === 'interest') for (const k of kidIds) {
      const e = db.prepare('SELECT intent, intent_at FROM enrollments WHERE season_id = ? AND kid_id = ?').get(o.season_id, k) as { intent: string; intent_at: string | null } | undefined
      const a = e?.intent && e.intent_at && e.intent_at >= o.created_at.replace(' ', 'T') ? e.intent as Intent : null
      answers[a ?? 'none']++
    }
    return {
      id: o.id, kind: o.kind, answers, subject: o.subject, created_at: o.created_at, created_by: o.created_by, campaign: campaign(o.campaign_id)?.name ?? '', filter: JSON.parse(o.filter) as Filter,
      families: ms.length, sent: n('sent'), failed: n('failed'), exported: n('exported'), queued: n('queued'),
      channel: o.channel, texted: t('sent') + t('delivered'), delivered: t('delivered'), textFailed: t('failed'), textQueued: t('queued'), optedOut: t('opted_out'), textExported: t('exported'), replies,
      emails: ms.filter((m) => m.status !== 'none').length, texts: ms.filter((m) => m.sms_status !== 'none').length,
      clicked: ms.filter((m) => m.clicked_at).length, kids: kidIds.length, registered,
    }
  })
}

/** One outreach, family by family. */
export function outreachDetail(id: string) {
  const o = mustOutreach(id)
  const ms = db.prepare('SELECT * FROM outreach_messages WHERE outreach_id = ? ORDER BY email').all(id) as Msg[]
  return {
    ...listOutreach(o.season_id).find((x) => x.id === id)!, body: o.body, sms_body: o.sms_body,
    messages: ms.map((m) => {
      const kids = (JSON.parse(m.kid_ids) as string[]).map((k) => {
        const r = db.prepare(`SELECT k.name, e.status, e.intent, e.intent_at FROM enrollments e JOIN kids k ON k.id = e.kid_id WHERE e.season_id = ? AND e.kid_id = ?`).get(o.season_id, k) as { name: string; status: string; intent: string; intent_at: string | null } | undefined
        return { id: k, name: r?.name ?? '?', status: r?.status ?? '', intent: r?.intent ?? '', intent_at: r?.intent_at ?? null }
      })
      const replies = db.prepare(`SELECT at, body FROM sms_log WHERE direction = 'in' AND message_id = ? ORDER BY at`).all(m.id) as { at: string; body: string }[]
      return { email: m.email, name: m.name, status: m.status, error: m.error, sent_at: m.sent_at, clicked_at: m.clicked_at, kids,
        phone: m.phone ? prettyPhone(m.phone) : '', sms_status: m.sms_status, sms_error: m.sms_error, sms_sent_at: m.sms_sent_at, replies }
    }),
  }
}

/**
 * A family opening their personal link: what to pre-fill the form with. Only
 * kids not yet registered; the form still asks them to confirm each returning
 * player, exactly as if they had typed the names in themselves.
 */
export function invite(slugStr: string, tok: string) {
  const m = db.prepare('SELECT * FROM outreach_messages WHERE token = ?').get(tok) as Msg | undefined
  const o = m && outreach(m.outreach_id)
  const c = o && campaign(o.campaign_id)
  if (!m || !c || c.slug !== slugStr) throw new UserError('This registration link isn’t valid — you can still register below')
  if (!m.clicked_at) db.prepare(`UPDATE outreach_messages SET clicked_at = datetime('now') WHERE id = ?`).run(m.id)
  const [gFirst = '', ...gRest] = m.name.trim().split(/\s+/)
  const players = (JSON.parse(m.kid_ids) as string[]).flatMap((kidId) => {
    const k = db.prepare('SELECT * FROM kids WHERE id = ?').get(kidId) as Kid | undefined
    if (!k || (k as Kid & { no_contact?: string }).no_contact || db.prepare(`SELECT 1 FROM enrollments WHERE season_id = ? AND kid_id = ? AND status = 'Registered'`).get(o.season_id, kidId)) return []
    const [first = '', ...rest] = k.name.split(/\s+/)
    const returning = k.birthdate && returningMatches(c, first, rest.join(' '), k.birthdate).some((x) => x.id === k.id) ? k.id : undefined
    return [{ firstName: first, lastName: rest.join(' '), birthdate: k.birthdate ?? '', gender: k.gender || '', returning }]
  })
  return { guardian: { firstName: gFirst, lastName: gRest.join(' '), email: m.email }, players }
}

/* ---------- interest check: the family's answers ---------- */
const msgByToken = (tok: string) => db.prepare('SELECT * FROM outreach_messages WHERE token = ?').get(tok) as Msg | undefined

/** The answer page: this family's kids and what they've said so far. */
export function interestPage(tok: string) {
  const m = msgByToken(tok), o = m && outreach(m.outreach_id)
  if (!m || !o) throw new UserError('This link isn’t valid. Please check the email we sent, or contact the league.')
  if (!m.clicked_at) db.prepare(`UPDATE outreach_messages SET clicked_at = datetime('now') WHERE id = ?`).run(m.id)
  const s = mustSeason(o.season_id), c = campaign(o.campaign_id)
  const kids = (JSON.parse(m.kid_ids) as string[]).flatMap((id) => {
    const r = db.prepare(`SELECT k.id, k.name, d.name AS division, t.name AS team, e.status, e.intent FROM enrollments e JOIN kids k ON k.id = e.kid_id
      LEFT JOIN divisions d ON d.id = e.division_id LEFT JOIN teams t ON t.id = e.team_id WHERE e.season_id = ? AND e.kid_id = ? AND k.no_contact = ''`).get(o.season_id, id) as
      { id: string; name: string; division: string | null; team: string | null; status: string; intent: string } | undefined
    return r ? [{ id: r.id, name: r.name, division: r.division, team: r.team, registered: r.status === 'Registered', intent: r.intent || null }] : []
  })
  return { league: config.leagueName, season: s.year, parent: firstName(m.name), kids,
    // Registration open? Then the thank-you can offer their personal link straight away.
    register: c && c.status === 'open' ? linkFor(c.slug, m.token) : null }
}

/**
 * Record a family's answers. "Not this year" frees the seat held for them (Not returning); "Yes" puts a
 * Need-to-contact kid back to Anticipated; "Not sure" marks them Need to contact. An admin-locked status is
 * left alone (only the answer is kept), and so is anyone already Registered.
 */
export function answerInterest(tok: string, answers: { kidId: string; intent: Intent }[]) {
  const m = msgByToken(tok), o = m && outreach(m.outreach_id)
  if (!m || !o) throw new UserError('This link isn’t valid. Please check the email we sent, or contact the league.')
  const mine = new Set(JSON.parse(m.kid_ids) as string[])
  let saved = 0
  db.transaction(() => {
    for (const a of answers) {
      if (!mine.has(a.kidId)) throw new UserError('That player isn’t on this link')
      if (applyIntent(o.season_id, a.kidId, a.intent, `family:${whoOf(m)}`)) saved++
    }
  })()
  changed()
  return { saved }
}

/**
 * A family's answer for one kid, from an interest email or the registration form. "Not this year" frees the
 * seat held for them; "Yes" puts a Need-to-contact or Not-returning kid back to Anticipated (however they got
 * marked out — an earlier "No" or a hand-set status); "Not sure" marks Need to contact.
 * An admin-locked status keeps only the answer; anyone already Registered is left alone.
 */
export function applyIntent(seasonId: string, kidId: string, intent: Intent, actor: string, override = false): boolean {
  const e = db.prepare('SELECT * FROM enrollments WHERE season_id = ? AND kid_id = ?').get(seasonId, kidId) as (Enrollment & { intent: string }) | undefined
  if (!e || e.status === 'Registered') return false
  const prev = e.intent
  const by = actor.startsWith('family:') ? 'family' : actor.startsWith('coach:') ? 'coach' : 'league'
  // A coach or the league passing on an answer never overwrites what the family told us directly.
  if (!override && by !== 'family' && (e as { intent_by?: string }).intent_by === 'family' && prev && prev !== intent) throw new UserError('The family already answered this themselves — ask the league to change it')
  db.prepare(`UPDATE enrollments SET intent = ?, intent_at = ?, intent_by = ? WHERE id = ?`).run(intent, new Date().toISOString(), by, e.id)
  const undoNo = e.status === 'Not returning' && prev === 'no'
  const to = intent === 'no' ? (['Anticipated', 'Need to contact'].includes(e.status) ? 'Not returning' : null)
    : intent === 'yes' ? (['Need to contact', 'Not returning'].includes(e.status) ? 'Anticipated' : null)
    : (e.status === 'Anticipated' || undoNo ? 'Need to contact' : null)
  if (to && !e.status_locked) updateEnrollment(e.id, { status: to }, actor)
  audit(actor, 'interest_answered', seasonId, kidId, { answer: intent, status: to ?? e.status })
  return true
}

/* ---------- interest check, player by player: one thread each, tracked, with reminders ---------- */
interface ThreadMsg extends Msg { reminders: number; reminded_at: string | null; o_created: string; o_subject: string; o_body: string; campaign_id: string }
const iso = (x: string | null | undefined) => (!x ? null : x.includes('T') ? x : `${x.replace(' ', 'T')}Z`)
const threadMsgs = (seasonId: string) => db.prepare(`SELECT m.*, o.created_at AS o_created, o.subject AS o_subject, o.body AS o_body, o.campaign_id
  FROM outreach_messages m JOIN outreach o ON o.id = m.outreach_id WHERE o.season_id = ? AND o.kind = 'interest' ORDER BY o.created_at, m.rowid`).all(seasonId) as ThreadMsg[]
/** Kids already in an interest-check message this season (sent, exported, or waiting to go). */
export function askedKidIds(seasonId: string) {
  return new Set(threadMsgs(seasonId).flatMap((m) => JSON.parse(m.kid_ids) as string[]))
}
/** When a message reached the family: sent, or the day it was exported to go out another way. */
const askedAt = (m: ThreadMsg) => [m.status === 'sent' ? iso(m.sent_at) : m.status === 'exported' ? iso(m.o_created) : null,
  ['sent', 'delivered'].includes(m.sms_status) ? iso(m.sms_sent_at) : m.sms_status === 'exported' ? iso(m.o_created) : null].filter(Boolean).sort()[0] ?? null
const lastTouch = (m: ThreadMsg) => [askedAt(m), iso(m.reminded_at)].filter(Boolean).sort().at(-1) ?? null
const OUT_STATUSES = ['Registered', 'Not returning', 'Withdrawn']

export type TrackState = 'registered' | 'answered' | 'waiting' | 'undelivered' | 'not_asked' | 'no_email' | 'out'

/** Every returner (and anyone else who got an interest check) with where their answer stands. */
export function interestTracker(seasonId: string) {
  const s = mustSeason(seasonId)
  const msgs = threadMsgs(seasonId)
  const byKid = new Map<string, ThreadMsg[]>()
  for (const m of msgs) for (const k of JSON.parse(m.kid_ids) as string[]) byKid.set(k, [...(byKid.get(k) ?? []), m])
  const rows = db.prepare(`SELECT k.id, k.name, e.status, e.intent, e.intent_at, e.intent_by, e.returner, d.name AS division, d.id AS division_id, d.sort, t.name AS team
    FROM enrollments e JOIN kids k ON k.id = e.kid_id LEFT JOIN divisions d ON d.id = e.division_id LEFT JOIN teams t ON t.id = e.team_id
    WHERE e.season_id = ? ORDER BY d.sort, t.name, k.name`).all(seasonId) as { id: string; name: string; status: Status; intent: Intent | null; intent_at: string | null; intent_by: string | null; returner: number; division: string | null; division_id: string | null; sort: number; team: string | null }[]
  const emails = db.prepare(`SELECT name, email, phone FROM contacts WHERE kid_id = ? AND (email <> '' OR phone <> '') ORDER BY created_at, rowid`)
  const players = rows.filter((r) => r.returner || byKid.has(r.id)).map((r) => {
    const ms = byKid.get(r.id) ?? []
    const reached = ms.filter((m) => askedAt(m))
    const family = r.intent_by === 'family' && r.intent ? r.intent : null
    const parents = ms.length ? ms.map((m) => ({ name: m.name, email: m.email, phone: m.phone ? prettyPhone(m.phone) : '' }))
      : (emails.all(r.id) as { name: string; email: string; phone: string }[]).filter((c) => c.email || e164(c.phone)).map((c) => ({ name: c.name, email: c.email, phone: e164(c.phone) ? prettyPhone(e164(c.phone)) : '' }))
    const state: TrackState = r.status === 'Registered' ? 'registered' : family ? 'answered' : reached.length ? 'waiting'
      : ms.length ? 'undelivered' : OUT_STATUSES.includes(r.status) ? 'out' : parents.length ? 'not_asked' : 'no_email'
    return {
      id: r.id, name: r.name, division: r.division, divisionId: r.division_id, team: r.team, status: r.status, returner: !!r.returner, state,
      parents, answer: family, answeredAt: family ? iso(r.intent_at) : null,
      // What the league or a coach passed on, when the family hasn't answered themselves.
      relayed: !family && r.intent ? { intent: r.intent, by: r.intent_by } : null,
      askedAt: reached.map(askedAt).sort()[0] ?? null,
      reminders: Math.max(0, ...ms.map((m) => m.reminders)), remindedAt: ms.map((m) => iso(m.reminded_at)).filter(Boolean).sort().at(-1) ?? null,
      lastTouch: ms.map(lastTouch).filter(Boolean).sort().at(-1) ?? null,
      opened: ms.map((m) => iso(m.clicked_at)).filter(Boolean).sort()[0] ?? null,
      delivery: ms.some((m) => m.status === 'failed' || m.sms_status === 'failed') && !reached.length ? 'failed' : ms.some((m) => m.status === 'queued' || m.sms_status === 'queued') && !reached.length ? 'queued' : null,
      texted: ms.some((m) => ['sent', 'delivered'].includes(m.sms_status)), emailed: ms.some((m) => m.status === 'sent'),
    }
  })
  const count = (st: TrackState) => players.filter((p) => p.state === st).length
  return {
    season: { id: s.id, year: s.year }, players, mail: mailConfigured(), sms: smsConfigured(),
    summary: { total: players.length, not_asked: count('not_asked'), no_email: count('no_email'), undelivered: count('undelivered'), waiting: count('waiting'),
      answered: count('answered'), registered: count('registered'), out: count('out'),
      yes: players.filter((p) => p.state === 'answered' && p.answer === 'yes').length, no: players.filter((p) => p.state === 'answered' && p.answer === 'no').length,
      unsure: players.filter((p) => p.state === 'answered' && p.answer === 'unsure').length },
  }
}

/** Families to follow up: reached at least `days` ago (counting the last reminder) with a kid still unanswered. */
function reminderTargets(seasonId: string, days: number) {
  const cutoff = new Date(Date.now() - days * 864e5).toISOString()
  const pendingOf = db.prepare(`SELECT k.id, k.name, d.name AS division, t.name AS team, e.status, e.intent, e.intent_by FROM enrollments e JOIN kids k ON k.id = e.kid_id
    LEFT JOIN divisions d ON d.id = e.division_id LEFT JOIN teams t ON t.id = e.team_id WHERE e.season_id = ? AND e.kid_id = ? AND k.no_contact = ''`)
  const out: { m: ThreadMsg; byEmail: boolean; byText: boolean; all: Family; pending: Family }[] = []
  for (const m of threadMsgs(seasonId)) {
    const last = lastTouch(m)
    if (!last || last > cutoff) continue
    const kids = (JSON.parse(m.kid_ids) as string[]).map((id) => pendingOf.get(seasonId, id) as (AudienceKid & { intent: string | null; intent_by: string | null }) | undefined).filter(Boolean) as (AudienceKid & { intent: string | null; intent_by: string | null })[]
    const pending = kids.filter((k) => !OUT_STATUSES.includes(k.status) && !(k.intent_by === 'family' && k.intent))
    if (!pending.length) continue
    const strip = (k: AudienceKid) => ({ id: k.id, name: k.name, division: k.division, team: k.team, status: k.status })
    // The same channels the first message reached them on (a phone that has since opted out is skipped).
    const byEmail = !!m.email && ['sent', 'exported'].includes(m.status)
    const byText = !!m.phone && ['sent', 'delivered', 'exported'].includes(m.sms_status) && !isOptedOut(m.phone)
    if (!byEmail && !byText) continue
    out.push({ m, byEmail, byText, all: { email: m.email, phone: m.phone, name: m.name, kids: kids.map(strip) }, pending: { email: m.email, phone: m.phone, name: m.name, kids: pending.map(strip) } })
  }
  return out
}

function reminderMail(t: ReturnType<typeof reminderTargets>[number], body: string, year: number) {
  const c = campaign(t.m.campaign_id)
  const link = c ? linkFor(c.slug, t.m.token) : ''
  // Same subject as the first email, so it lands in the family's existing thread.
  const first = compose(t.m.o_subject, t.m.o_body, t.all, link, year, t.m.token).subject
  const mail = compose('x', body, t.pending, link, year, t.m.token)
  return { ...mail, subject: /^re:/i.test(first) ? first : `Re: ${first}` }
}

const reminderSms = (t: ReturnType<typeof reminderTargets>[number], smsBody: string, year: number) => {
  const c = campaign(t.m.campaign_id)
  return composeSms(smsBody || SMS_REMINDER, t.pending, c ? linkFor(c.slug, t.m.token) : '', year, t.m.token)
}

function checkReminderBody(body: string, smsBody?: string) {
  if (smsBody !== undefined && smsBody.trim() && !/\{answer_link\}|\{answer_buttons\}/.test(smsBody)) throw new UserError('Put {answer_link} in the text — it’s where the family taps their answer')
  if (!body.includes('{answer_buttons}')) throw new UserError('Put {answer_buttons} in the reminder — it’s where each family clicks their answer')
  const unknown = [...body.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!).filter((k) => !FIELDS.includes(k))
  if (unknown.length) throw new UserError(`Unknown field {${unknown[0]}}`)
}

export function reminderPreview(seasonId: string, days: number, body: string, smsBody = '') {
  const s = mustSeason(seasonId), ts = reminderTargets(seasonId, days)
  const te = ts.find((t) => t.byEmail), tp = ts.find((t) => t.byText)
  return { families: ts.length, kids: new Set(ts.flatMap((t) => t.pending.kids.map((k) => k.id))).size,
    emails: ts.filter((t) => t.byEmail).length, texts: ts.filter((t) => t.byText).length,
    sample: te ? reminderMail(te, body || REMINDER_BODY, s.year) : null,
    smsSample: tp ? { ...reminderSms(tp, smsBody, s.year), to: prettyPhone(tp.m.phone) } : null,
    mail: mailConfigured() ? { from: config.mail.from } : null, sms: smsConfigured(), quiet: quietHours() }
}

/** Send (or export) the follow-up to every family still unanswered after `days`. Each counts on its message: reminders + 1. */
export async function sendReminders(seasonId: string, p: { days: number; body: string; smsBody?: string; mode: 'send' | 'export' }, actor: string) {
  const s = mustSeason(seasonId)
  checkReminderBody(p.body, p.smsBody)
  const ts = reminderTargets(seasonId, p.days)
  if (!ts.length) throw new UserError(`Nobody to remind — every family reached ${p.days}+ days ago has answered`)
  const anyMail = ts.some((t) => t.byEmail), anyText = ts.some((t) => t.byText)
  if (p.mode === 'send' && !(anyMail && mailConfigured()) && !(anyText && smsConfigured())) throw new UserError(`${anyMail ? 'Email' : 'Texting'} isn’t set up yet — export the reminder list instead`)
  if (p.mode === 'send' && anyText && !anyMail && quietHours()) throw new UserError('It’s quiet hours — texts go out between 8am and 9pm. Try again in the morning.')
  const mark = db.prepare(`UPDATE outreach_messages SET reminders = reminders + 1, reminded_at = datetime('now') WHERE id = ?`)
  const note = (t: (typeof ts)[number], how: string) => { mark.run(t.m.id); for (const k of t.pending.kids) audit(actor, 'interest_reminded', seasonId, k.id, { to: whoOf(t.m), how, n: t.m.reminders + 1 }) }
  if (p.mode === 'export') {
    const rows = [['Email', 'Mobile', 'Parent', 'Players', 'Subject', 'Message', 'Text message', 'Answer link', 'Reminder #']]
    db.transaction(() => { for (const t of ts) {
      const mail = t.byEmail ? reminderMail(t, p.body, s.year) : null, sms = t.byText ? reminderSms(t, p.smsBody ?? '', s.year).text : ''
      rows.push([t.byEmail ? t.m.email : '', t.byText ? prettyPhone(t.m.phone) : '', t.m.name, t.pending.kids.map((k) => k.name).join('; '), mail?.subject ?? '', mail?.text ?? '', sms, `${config.baseUrl}/interest/${t.m.token}`, String(t.m.reminders + 1)])
      note(t, 'exported')
    } })()
    audit(actor, 'interest_reminders_exported', seasonId, null, { families: ts.length, days: p.days })
    changed()
    return { rows, families: ts.length }
  }
  let sent = 0, failed = 0, texted = 0, error = ''
  const reached = new Set<string>()
  const em = mailConfigured() ? ts.filter((t) => t.byEmail) : []
  for (let i = 0; i < em.length; i += 100) {
    const chunk = em.slice(i, i + 100)
    const res = await sendBatch(chunk.map((t) => reminderMail(t, p.body, s.year)))
    chunk.forEach((t, j) => { if (res[j]!.ok) { sent++; reached.add(t.m.id) } else { failed++; error ||= res[j]!.error } })
  }
  const held = anyText && smsConfigured() && quietHours()
  if (smsConfigured() && !held) await sendMany(ts.filter((t) => t.byText), async (t) => {
    const r = await sendSms(t.m.phone, reminderSms(t, p.smsBody ?? '', s.year).text, t.m.id)
    if (r.ok) { texted++; reached.add(t.m.id) } else if (!r.optedOut) { failed++; error ||= r.error }
  })
  db.transaction(() => { for (const t of ts) if (reached.has(t.m.id)) note(t, [t.byEmail && 'emailed', t.byText && 'texted'].filter(Boolean).join('+')) })()
  audit(actor, 'interest_reminders_sent', seasonId, null, { sent, texted, failed, days: p.days })
  changed()
  return { sent, texted, failed, held, error, families: ts.length }
}

/* ---------- text replies ---------- */
/** Parents' texts back to the league number, newest first, with who they are when we can tell. */
export function textReplies(seasonId: string) {
  const rows = db.prepare(`SELECT l.id, l.at, l.phone, l.body, l.status, l.read_at, m.name, m.email, m.kid_ids, o.season_id, o.kind, o.subject
    FROM sms_log l LEFT JOIN outreach_messages m ON m.id = l.message_id LEFT JOIN outreach o ON o.id = m.outreach_id
    WHERE l.direction = 'in' AND (o.season_id = ? OR o.season_id IS NULL) ORDER BY l.at DESC, l.id DESC LIMIT 300`).all(seasonId) as
    { id: number; at: string; phone: string; body: string; status: string; read_at: string | null; name: string | null; email: string | null; kid_ids: string | null; kind: string | null; subject: string | null }[]
  const kidName = db.prepare('SELECT id, name FROM kids WHERE id = ?')
  return {
    unread: rows.filter((r) => !r.read_at).length,
    replies: rows.map((r) => ({ id: r.id, at: iso(r.at), phone: prettyPhone(r.phone), body: r.body, kind: r.status, unread: !r.read_at, name: r.name ?? '', email: r.email ?? '',
      about: r.subject ?? '', kids: (r.kid_ids ? JSON.parse(r.kid_ids) as string[] : []).map((id) => kidName.get(id) as { id: string; name: string } | undefined).filter(Boolean) })),
  }
}
export function markRepliesRead(ids: number[]) {
  const st = db.prepare(`UPDATE sms_log SET read_at = datetime('now') WHERE id = ? AND direction = 'in' AND read_at IS NULL`)
  db.transaction(() => ids.forEach((id) => st.run(id)))()
}

/** Pass a parent's text on to the league inbox (MAIL_REPLY_TO), so it's seen where email replies are. */
export async function forwardReply(logId: number) {
  if (!mailConfigured() || !config.mail.replyTo) return
  const r = db.prepare(`SELECT l.phone, l.body, m.name, m.email, m.kid_ids FROM sms_log l LEFT JOIN outreach_messages m ON m.id = l.message_id WHERE l.id = ?`).get(logId) as
    { phone: string; body: string; name: string | null; email: string | null; kid_ids: string | null } | undefined
  if (!r) return
  const kids = (r.kid_ids ? JSON.parse(r.kid_ids) as string[] : []).map((id) => (db.prepare('SELECT name FROM kids WHERE id = ?').get(id) as { name: string } | undefined)?.name).filter(Boolean)
  const who = `${r.name || 'Unknown sender'} ${prettyPhone(r.phone)}`
  const text = `${who}${kids.length ? ` (parent of ${kids.join(', ')})` : ''} texted:\n\n${r.body}\n\n${r.email ? `Their email: ${r.email}\n` : ''}Reply by text from your phone to ${prettyPhone(r.phone)}, or see all replies in Outreach: ${config.baseUrl}/outreach`
  await sendBatch([{ to: config.mail.replyTo.replace(/^.*<([^>]+)>.*$/, '$1'), subject: `Text from ${who}`, text, html: `<pre style="font-family:Arial,sans-serif;white-space:pre-wrap">${escHtml(text)}</pre>` }]).catch(() => undefined)
}
