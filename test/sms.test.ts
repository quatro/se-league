import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const dir = mkdtempSync(path.join(tmpdir(), 'seleague-sms-'))
process.env.DB_PATH = path.join(dir, 'league.db')
process.env.AUTH_DB_PATH = path.join(dir, 'auth.db')
process.env.RESEND_API_KEY = 're_test_fake'
process.env.MAIL_FROM = 'SE Baseball <test@league.test>'
process.env.MAIL_REPLY_TO = 'VP <vp@league.test>'
process.env.RESEND_API_BASE = 'https://resend.test'
process.env.STRIPE_SECRET_KEY = 'sk_test_fake'
process.env.BASE_URL = 'https://registration.sebaseball.org'
process.env.TWILIO_ACCOUNT_SID = 'AC_test'
process.env.TWILIO_AUTH_TOKEN = 'tok_test'
process.env.TWILIO_FROM = '+18885550100'   // a toll-free number
process.env.TWILIO_API_BASE = 'https://twilio.test'
process.env.SMS_QUIET_START = '0'; process.env.SMS_QUIET_END = '0' // never quiet in tests

const texts: Record<string, string>[] = []
const mails: { to: string[]; subject: string; text: string }[] = []
let twilioError: { status: number; code: number } | null = null
globalThis.fetch = (async (url: string, init: { body: string | URLSearchParams }) => {
  if (String(url).startsWith('https://twilio.test/2010-04-01/Accounts/AC_test/Messages.json')) {
    if (twilioError) { const e = twilioError; twilioError = null; return new Response(JSON.stringify({ code: e.code, message: 'nope' }), { status: e.status }) }
    const f = Object.fromEntries(new URLSearchParams(String(init.body)))
    texts.push(f)
    return new Response(JSON.stringify({ sid: `SM${texts.length}` }), { status: 201 })
  }
  if (String(url).startsWith('https://resend.test/emails/batch')) {
    const b = JSON.parse(String(init.body)); mails.push(...b)
    return new Response(JSON.stringify({ data: b.map(() => ({ id: 'em' })) }), { status: 200 })
  }
  throw new Error(`unexpected fetch ${url}`)
}) as typeof fetch

const L = await import('../src/lib/league.js')
const C = await import('../src/lib/campaigns.js')
const K = await import('../src/lib/contacts.js')
const O = await import('../src/lib/outreach.js')
const SMS = await import('../src/lib/sms.js')
const { db } = await import('../src/db.js')
const A = 'test'
const kidId = (name: string) => (db.prepare('SELECT id FROM kids WHERE name = ?').get(name) as { id: string }).id
let campaignId = ''
const input = (extra: Partial<Parameters<typeof O.preview>[0]> = {}) => ({ seasonId: '2027', campaignId, subject: O.INTEREST_SUBJECT, body: O.INTEREST_BODY, smsBody: O.SMS_INTEREST,
  kind: 'interest', channel: 'text', divisionIds: [], statuses: [], ...extra }) as Parameters<typeof O.preview>[0]

test('setup: families with emails, phones, both, and a phone-only parent', () => {
  db.prepare(`INSERT INTO seasons (id, year, status) VALUES ('2027', 2027, 'planning')`).run()
  const maj = L.saveDivision('2027', null, { key: 'majors', name: 'Majors', teams: 1, roster_size: 12, min_age: 10, max_age: 12, keep_teams: true }, A)
  const add = (name: string) => L.enroll('2027', L.createKid(name, '2015-06-01').id, { divisionId: maj.id, returner: true, status: 'Anticipated' }, A)
  add('Sam Turner'); add('Ella Turner'); add('Pat Phoneonly'); add('Eve Emailonly'); add('Lan Landline')
  K.addContact(kidId('Sam Turner'), { name: 'Stephen Turner', email: 'steve@example.com', phone: '859-111-2222' }, 'import')
  K.addContact(kidId('Sam Turner'), { name: 'Michelle Turner', email: 'michelle@example.com', phone: '(859) 111-2222' }, 'import') // same home phone
  K.addContact(kidId('Ella Turner'), { name: 'Stephen Turner', email: 'steve@example.com', phone: '8591112222' }, 'import')
  K.addContact(kidId('Pat Phoneonly'), { name: 'Robin Phoneonly', phone: '1-859-777-8888' }, 'import')
  K.addContact(kidId('Eve Emailonly'), { name: 'Erin Emailonly', email: 'erin@example.com' }, 'import')
  K.addContact(kidId('Lan Landline'), { name: 'Lee Landline', phone: '555' }, 'import') // not a usable number
  campaignId = C.saveCampaign(null, { name: '2027 Spring', season_id: '2027' }, A).id
  C.seedDefaults(campaignId, A); C.programsFromSeason(campaignId, A)
})

test('phone numbers: US numbers to +1, everything else refused', () => {
  assert.deepEqual(['859-111-2222', '(859) 111-2222', '1 859 111 2222', '+18591112222', '555', '011-44-20', '059-111-2222'].map(SMS.e164),
    ['+18591112222', '+18591112222', '+18591112222', '+18591112222', '', '', ''])
})

test('audience by text: one text per phone (a shared home phone once), phone-only parents included, email-only left out', () => {
  const a = O.audience('2027', { channel: 'text' })
  assert.deepEqual(a.families.map((f) => [f.email, f.phone, f.kids.map((k) => k.name)]), [
    ['steve@example.com', '+18591112222', ['Ella Turner', 'Sam Turner']], ['', '+18597778888', ['Pat Phoneonly']]])
  assert.deepEqual(a.missing.map((k) => k.name).sort(), ['Eve Emailonly', 'Lan Landline'])
  // Both: everyone with either; Michelle gets the email, the shared phone is texted once (through Stephen).
  const b = O.audience('2027', { channel: 'both' })
  assert.deepEqual(b.families.map((f) => [f.email, f.phone]).sort(), [['', '+18597778888'], ['erin@example.com', ''], ['michelle@example.com', ''], ['steve@example.com', '+18591112222']])
  assert.deepEqual([b.emails, b.texts], [3, 2])
  assert.deepEqual(b.missing.map((k) => k.name), ['Lan Landline'])
})

test('the text: plain characters, the short link, an opt-out, one 160-character part', () => {
  const p = O.preview(input())
  assert.equal(p.sample, null, 'text only: no email sample')
  assert.match(p.smsSample!.text, /^SE Baseball: Is Ella and Sam playing in 2027\? Tap to answer: https:\/\/registration\.sebaseball\.org\/r\/x{24} Reply STOP to opt out$/)
  assert.equal(p.smsSample!.segments, 1)
  assert.ok(p.smsSample!.chars <= 160)
  const reg = O.preview(input({ kind: 'register', smsBody: O.SMS_REGISTER }))
  assert.equal(reg.smsSample!.segments, 1, `registration text fits one part (${reg.smsSample!.chars})`)
  // Curly quotes and dashes are straightened; an opt-out line is added when missing.
  const fam = { email: '', phone: '+18591112222', name: 'Pat', kids: [{ id: 'k', name: 'Sam T', division: 'Majors', team: null, status: 'Anticipated' as const }] }
  const t = O.composeSms('Hi {parent_first} — it’s time: {link}', fam, '', 2027, 'tok')
  assert.equal(t.text, "Hi Pat - it's time: https://registration.sebaseball.org/r/tok Reply STOP to opt out")
  assert.equal(SMS.segments('Go team ⚾').gsm, false)
  assert.equal(SMS.segments('x'.repeat(161)).segments, 2)
  assert.throws(() => O.createOutreach(input({ smsBody: 'Is {players} playing?' }), A), /\{answer_link\}/)
})

let oid = ''
test('send by text: each family texted from the toll-free number with its own short link', async () => {
  oid = O.createOutreach(input(), A)
  twilioError = { status: 400, code: 30006 }
  const r1 = await O.sendOutreach(oid, A)
  assert.deepEqual([r1.sent, r1.texted, r1.textFailed], [0, 1, 1])
  const r2 = await O.sendOutreach(oid, A)
  assert.deepEqual([r2.texted, r2.textFailed], [1, 0], 'the failed one is retried')
  assert.equal(texts.length, 2)
  assert.deepEqual(texts.map((t) => [t.To, t.From]).sort(), [['+18591112222', '+18885550100'], ['+18597778888', '+18885550100']])
  assert.match(texts[0]!.StatusCallback!, /\/webhooks\/twilio\/status$/)
  assert.equal(mails.length, 0, 'text only: no email')
  assert.equal((await O.sendOutreach(oid, A)).texted, 0, 'nothing texted twice')
  // The short link opens the family's answer page.
  const tok = /\/r\/([\w-]+)/.exec(texts.find((t) => t.To === '+18597778888')!.Body!)![1]!
  assert.equal(O.shortTarget(tok), `/interest/${tok}`)
  assert.equal(O.shortTarget('nope'), null)
  const l = O.listOutreach('2027')[0]!
  assert.deepEqual([l.channel, l.families, l.texted, l.textFailed, l.sent], ['text', 2, 2, 0, 0])
  // Asked by text counts as asked: they're waiting for an answer, and won't get a second interest check.
  const tr = O.interestTracker('2027').players.find((p) => p.name === 'Pat Phoneonly')!
  assert.equal(tr.state, 'waiting')
  assert.equal(O.audience('2027', { kind: 'interest', channel: 'text' }).families.length, 0)
})

test('delivery reports: delivered, or why not', () => {
  const m = db.prepare(`SELECT sms_sid FROM outreach_messages WHERE phone = '+18597778888'`).get() as { sms_sid: string }
  SMS.statusUpdate(m.sms_sid, 'delivered')
  assert.equal(O.listOutreach('2027')[0]!.delivered, 1)
  SMS.statusUpdate(m.sms_sid, 'undelivered', '30006')
  assert.deepEqual(db.prepare(`SELECT sms_status, sms_error FROM outreach_messages WHERE phone = '+18597778888'`).get(), { sms_status: 'failed', sms_error: 'Landline — can’t get texts' })
  SMS.statusUpdate(m.sms_sid, 'delivered')
})

test('replies: kept with the family, forwarded to the league inbox; STOP and START honored', async () => {
  const r = SMS.inbound('+18597778888', 'Yes he is playing!', 'SMin1')
  assert.equal(r.kind, 'reply')
  await O.forwardReply(r.logId)
  assert.equal(mails.at(-1)!.to[0], 'vp@league.test')
  assert.match(mails.at(-1)!.text, /Robin Phoneonly \(859\) 777-8888 \(parent of Pat Phoneonly\) texted:\n\nYes he is playing!/)
  const rep = O.textReplies('2027')
  assert.equal(rep.unread, 1)
  assert.deepEqual([rep.replies[0]!.name, rep.replies[0]!.kids.map((k) => k.name)], ['Robin Phoneonly', ['Pat Phoneonly']])
  O.markRepliesRead([rep.replies[0]!.id])
  assert.equal(O.textReplies('2027').unread, 0)
  // STOP: never texted again (the reminder skips them), until START.
  assert.equal(SMS.inbound('+18597778888', 'Stop', 'SMin2').kind, 'stop')
  assert.ok(SMS.isOptedOut('+18597778888'))
  assert.equal(O.audience('2027', { channel: 'text' }).optedOut, 1)
  const out = await SMS.sendSms('+18597778888', 'hi')
  assert.deepEqual([out.ok, out.optedOut], [false, true])
  assert.equal(SMS.inbound('+18597778888', 'yes', 'SMin3').kind, 'start', '“yes” after a STOP re-subscribes')
  assert.ok(!SMS.isOptedOut('+18597778888'))
  assert.equal(SMS.inbound('+18597778888', 'yes', 'SMin4').kind, 'reply', 'otherwise “yes” is just a reply')
  // Twilio's own STOP block (error 21610) is remembered too.
  twilioError = { status: 400, code: 21610 }
  assert.equal((await SMS.sendSms('+18591112222', 'hi')).optedOut, true)
  assert.ok(SMS.isOptedOut('+18591112222'))
  SMS.optIn('+18591112222')
})

test('reminders go back the way the family was reached', async () => {
  db.prepare(`UPDATE outreach_messages SET sms_sent_at = datetime('now', '-8 days')`).run()
  const p = O.reminderPreview('2027', 7, O.REMINDER_BODY, O.SMS_REMINDER)
  assert.deepEqual([p.families, p.emails, p.texts], [2, 0, 2])
  assert.equal(p.smsSample!.segments, 1)
  const n = texts.length
  const r = await O.sendReminders('2027', { days: 7, body: O.REMINDER_BODY, smsBody: O.SMS_REMINDER, mode: 'send' }, A)
  assert.deepEqual([r.sent, (r as { texted: number }).texted], [0, 2])
  assert.equal(texts.length, n + 2)
  assert.match(texts.at(-1)!.Body!, /Still need to hear/)
})

test('Twilio webhook signatures', () => {
  const url = 'https://registration.sebaseball.org/webhooks/twilio/sms', params = { From: '+18597778888', Body: 'hi', MessageSid: 'SM1' }
  const sig = createHmac('sha1', 'tok_test').update(url + 'Bodyhi' + 'From+18597778888' + 'MessageSidSM1').digest('base64')
  assert.ok(SMS.validTwilioSignature(url, params, sig))
  assert.ok(!SMS.validTwilioSignature(url, { ...params, Body: 'changed' }, sig))
  assert.ok(!SMS.validTwilioSignature(url, params, undefined))
})
