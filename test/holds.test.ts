import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const dir = mkdtempSync(path.join(tmpdir(), 'seleague-h-'))
process.env.DB_PATH = path.join(dir, 'league.db')
process.env.AUTH_DB_PATH = path.join(dir, 'auth.db') // never the real shared login database
process.env.STRIPE_SECRET_KEY = 'sk_test_fake'
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test'
process.env.RESEND_API_KEY = 're_fake'
process.env.MAIL_FROM = 'League <league@example.com>'

// A pretend Stripe + Resend.
const calls: { url: string; body: string }[] = []
let stripeDown = false
const mails: { to: string[]; subject: string; text: string }[] = []
globalThis.fetch = (async (url: string, init: { method?: string; body?: string } = {}) => {
  const u = String(url), body = init.body ? (u.includes('/emails/') ? init.body : decodeURIComponent(init.body)) : ''
  calls.push({ url: u, body })
  if (u.includes('/emails/batch')) { const m = JSON.parse(init.body!) as typeof mails; mails.push(...m); return new Response(JSON.stringify({ data: m.map((_, i) => ({ id: `em_${i}` })) }), { status: 200 }) }
  if (u.includes('/checkout/sessions') && stripeDown) return new Response(JSON.stringify({ error: { message: 'down' } }), { status: 500 })
  if (u.includes('/checkout/sessions')) return new Response(JSON.stringify({ id: `cs_${calls.length}`, url: `https://checkout.stripe.com/c/pay/cs_${calls.length}`, status: 'open', payment_status: 'unpaid', metadata: {} }), { status: 200 })
  if (u.includes('/payment_intents/') && (init.method ?? 'GET') === 'GET')
    return new Response(JSON.stringify({ id: 'pi_x', status: 'succeeded', amount: 1, customer: 'cus_1', payment_method: { id: 'pm_1', card: { brand: 'visa', last4: '4242', exp_month: 4, exp_year: 2030 } } }), { status: 200 })
  if (u.endsWith('/payment_intents')) return new Response(JSON.stringify({ id: `pi_off_${calls.length}`, status: 'succeeded', amount: 1, customer: 'cus_1', payment_method: 'pm_1' }), { status: 200 })
  if (u.endsWith('/customers')) return new Response(JSON.stringify({ id: 'cus_w' }), { status: 200 })
  if (u.endsWith('/refunds')) return new Response(JSON.stringify({ id: `re_${calls.length}`, status: 'succeeded', amount: 1 }), { status: 200 })
  throw new Error(`unexpected fetch ${u}`)
}) as typeof fetch

const L = await import('../src/lib/league.js')
const C = await import('../src/lib/campaigns.js')
const P = await import('../src/lib/plans.js')
const H = await import('../src/lib/holds.js')
const { orderEmails } = await import('../src/lib/maillog.js')
const { db } = await import('../src/db.js')
const A = 'vp@league.test'
const base = 'https://league.test'
const settle = () => new Promise((res) => setTimeout(res, 30))
const NOTE = 'Some divisions are in very high demand this year.\n\n- Your payment today holds the spot.\n- If they are not placed, we refund you in full.'

let cid = ''
const pub = () => C.publicCampaign('2027-spring')
const q = (label: string) => pub().questions.find((x) => x.label.startsWith(label))!.id
const fam = (players: object[], extra: object = {}) => ({ guardian: { firstName: 'Pat', lastName: 'Parent', email: 'pat@example.com', phone: '(555) 123-4567' }, answers: { [q('I agree')]: true }, players, ...extra })
const kid = (first: string) => ({ firstName: first, lastName: 'Kid', birthdate: '2021-01-15', offeringId: pub().offerings.find((o) => o.name === 'T-Ball')!.id, items: {}, answers: { [q('Baseball experience')]: 'First season', [q('Shirt size')]: 'Youth M' } })
const pay = (orderId: string, pi: string) => C.handleStripeEvent({ type: 'checkout.session.completed', data: { object: { id: 'cs_x', payment_status: 'paid', payment_intent: pi, metadata: { order_id: orderId } } } })
const opOf = (orderId: string, first: string) => (db.prepare('SELECT * FROM order_players WHERE order_id = ? AND first_name = ?').get(orderId, first) as { id: string; status: string; league_hold: string; refunded_cents: number; enrollment_id: string })
const refunds = () => calls.filter((c) => c.url.endsWith('/refunds')).map((c) => c.body)

test('setup', () => {
  db.prepare(`INSERT INTO seasons (id, year) VALUES ('2027', 2027)`).run()
  L.saveDivision('2027', null, { key: 'tball', name: 'T-Ball', teams: 2, roster_size: 10, min_age: 5, max_age: 6 }, A)
  cid = C.saveCampaign(null, { name: '2027 Spring', season_id: '2027', status: 'open' }, A).id
  C.seedDefaults(cid, A)
  C.programsFromSeason(cid, A)
  C.saveCampaign(cid, { name: '2027 Spring', plan_installments: 3, plan_final_date: P.addDays(P.today(), 100), plan_min_cents: 15000, new_notice: NOTE }, A)
  assert.equal(pub().campaign.newNotice, NOTE)
})

let planOrder = ''
test('the waitlist note: only for a player who will join the waitlist, and the family must tick it', async () => {
  // New players with room: they register and pay, no note to tick, nothing about the waitlist in their email.
  planOrder = (await C.startCheckout('2027-spring', fam([kid('Ann'), kid('Bo')], { plan: true }), base)).orderId
  pay(planOrder, 'pi_first')
  await settle()
  const conf = mails.find((m) => /You're registered/.test(m.subject))!
  assert.doesNotMatch(conf.text, /About the waitlist/)
  // A division that's full: the family has to tick that they've read the note.
  const tb = pub().offerings.find((o) => o.name === 'T-Ball')!.id
  db.prepare(`UPDATE offerings SET reg_mode = 'waitlist' WHERE id = ?`).run(tb)
  await assert.rejects(C.startCheckout('2027-spring', fam([kid('Wes')]), base), /note about the waitlist/)
  mails.length = 0
  const w = await C.startCheckout('2027-spring', fam([kid('Wes')], { newAck: true }), base)
  await settle()
  const wm = orderEmails(w.orderId).find((e) => e.kind === 'confirmation')
  if (wm) assert.match(wm.text, /About the waitlist\nSome divisions are in very high demand/)
  db.prepare(`UPDATE offerings SET reg_mode = 'open' WHERE id = ?`).run(tb)
  // No note set: nothing to tick.
  C.saveCampaign(cid, { name: '2027 Spring', new_notice: '' }, A)
  db.prepare(`UPDATE offerings SET reg_mode = 'waitlist' WHERE id = ?`).run(tb)
  assert.doesNotThrow(() => C.quote('2027-spring', fam([kid('Cy')])))
  db.prepare(`UPDATE offerings SET reg_mode = 'open' WHERE id = ?`).run(tb)
  C.saveCampaign(cid, { name: '2027 Spring', new_notice: NOTE }, A)
})

test('waitlisting a paid player pauses the plan; accepting resumes it a few days out', async () => {
  const ins = P.installmentsFor(planOrder)
  assert.equal(ins.length, 3)
  assert.equal(ins[0]!.status, 'paid')
  mails.length = 0
  const ann = opOf(planOrder, 'Ann')
  assert.match((await H.holdPlayer(ann.id, A)).message, /plan payments paused; family emailed/)
  assert.equal(opOf(planOrder, 'Ann').league_hold, 'waitlist')
  assert.equal(L.enrollment(ann.enrollment_id)!.status, 'Waitlist')
  assert.match(mails[0]!.subject, /Ann is on the waitlist for T-Ball/)
  assert.match(mails[0]!.text, /Your payment of \$\d+(\.\d\d)? holds Ann's spot on the waitlist\. Your remaining payment plan payments are paused/)
  assert.match(mails[0]!.text, /refund everything you've paid for them, in full/)
  // Payment 2 comes due while she waits: nothing is charged, no heads-up either.
  db.prepare('UPDATE installments SET due_date = ? WHERE id = ?').run(P.addDays(P.today(), -1), ins[1]!.id)
  db.prepare('UPDATE installments SET due_date = ? WHERE id = ?').run(P.addDays(P.today(), 2), ins[2]!.id)
  assert.deepEqual(await P.runPlans(), { charged: 0, failed: 0, reminded: 0 })
  // Accepted: she's in, the missed payment moves 3 days out, the family is told the schedule.
  mails.length = 0
  assert.match((await H.acceptPlayer(ann.id, A)).message, /plan payments resume/)
  assert.equal(L.enrollment(ann.enrollment_id)!.status, 'Registered')
  const after = P.installmentsFor(planOrder)
  assert.equal(after[1]!.due_date, P.addDays(P.today(), 3))
  assert.equal(after[2]!.due_date, P.addDays(P.today(), 3))
  assert.match(mails[0]!.subject, /Good news — Ann is in/)
  assert.match(mails[0]!.text, /Your payment plan picks back up/)
  assert.equal((await P.runPlans()).charged, 0, 'not charged tonight')
  const kinds = orderEmails(planOrder).map((e) => e.kind)
  assert.ok(kinds.includes('accepted') && kinds.includes('waitlisted'))
  assert.ok(kinds.includes('upcoming'), 'the usual heads-up before the resumed payment')
})

test('not placed: their share is refunded to the card and taken off the plan', async () => {
  const bo = opOf(planOrder, 'Bo')
  await assert.rejects(H.declinePlayer(bo.id, A), /Move Bo to the waitlist first/)
  await H.holdPlayer(bo.id, A)
  const before = P.installmentsFor(planOrder), paid1 = before[0]!.amount_cents
  const openBefore = before.filter((i) => i.status === 'due').reduce((a, i) => a + i.amount_cents, 0)
  mails.length = 0
  const r = await H.declinePlayer(bo.id, A)
  assert.equal(r.refunded_cents, Math.round(paid1 / 2), 'half of what the family paid (two kids, same fee)')
  assert.match(refunds()[0]!, new RegExp(`payment_intent=pi_first&amount=${Math.round(paid1 / 2)}`))
  assert.equal(opOf(planOrder, 'Bo').status, 'cancelled')
  assert.equal(opOf(planOrder, 'Bo').league_hold, 'not_placed')
  assert.equal(L.enrollment(bo.enrollment_id)!.status, 'Withdrawn')
  const openAfter = P.installmentsFor(planOrder).filter((i) => i.status === 'due').reduce((a, i) => a + i.amount_cents, 0)
  assert.equal(openAfter, openBefore - Math.round(openBefore / 2), 'the rest of the plan drops by Bo’s share')
  assert.equal(C.order(planOrder)!.status, 'paid', 'Ann is still registered')
  assert.match(mails[0]!.subject, /An update on Bo's registration/)
  assert.match(mails[0]!.text, /Your payment plan for the rest of your family has been lowered to:/)
  await assert.rejects(H.declinePlayer(bo.id, A), /isn’t|first/)
})

test('not placed, paid in full: the whole payment goes back and the order is refunded', async () => {
  const id = (await C.startCheckout('2027-spring', fam([kid('Cal')]), base)).orderId
  pay(id, 'pi_cal')
  await settle()
  const cal = opOf(id, 'Cal')
  await H.holdPlayer(cal.id, A)
  const r = await H.declinePlayer(cal.id, A)
  assert.equal(r.refunded_cents, 20500)
  assert.match(refunds().at(-1)!, /payment_intent=pi_cal&amount=20500/)
  assert.equal(C.order(id)!.status, 'refunded')
  assert.match(orderEmails(id)[0]!.text, /We've refunded \$205, everything you paid for Cal, to the card you paid with/)
  assert.match(orderEmails(id)[0]!.text, /No further|5–10 business days/)
})

test('waitlist with a deposit: the minimum today holds the place; plan paused; refunded in full if not placed', async () => {
  C.saveCampaign(cid, { name: '2027 Spring', plan_down_cents: 5000 }, A)
  db.prepare(`UPDATE campaigns SET line_deposit = 1 WHERE id = ?`).run(cid)
  const tb = pub().offerings.find((o) => o.name === 'T-Ball')!.id
  db.prepare(`UPDATE offerings SET reg_mode = 'waitlist' WHERE id = ?`).run(tb)
  assert.equal(pub().campaign.lineDeposit, true)
  const inp = fam([kid('Dee')], { plan: true, planKind: 'down' })
  const qt = C.quote('2027-spring', inp)
  assert.equal(qt.total, 20500, 'a waitlisted player pays like anyone else')
  assert.equal(qt.plan![0]!.cents, 5000, 'just the $50 minimum today')
  await assert.rejects(C.startCheckout('2027-spring', inp, base), /note about the waitlist/)
  mails.length = 0
  const id = (await C.startCheckout('2027-spring', { ...inp, newAck: true }, base)).orderId
  pay(id, 'pi_dee')
  await settle()
  const dee = opOf(id, 'Dee')
  assert.deepEqual([dee.status, dee.league_hold], ['registered', 'waitlist'])
  assert.equal(L.enrollment(dee.enrollment_id)!.status, 'Waitlist')
  const conf = mails.find((m) => m.subject.includes('on the waitlist'))!
  assert.match(conf.subject, /Dee is on the waitlist — 2027 Spring/)
  assert.match(conf.text, /Status: On the waitlist — your payment holds the spot/)
  assert.match(conf.text, /Your payment holds Dee's place on the waitlist\. Your remaining payments are paused/)
  assert.match(conf.text, /Paid so far: \$50/)
  assert.match(conf.text, /About the waitlist/)
  // Thank-you page
  const done = await C.confirmFromReturn(id, null)
  assert.equal(done.players[0]!.status, 'onhold')
  // Paused: payment 2 comes due, nothing is charged.
  const ins = P.installmentsFor(id)
  db.prepare('UPDATE installments SET due_date = ? WHERE id = ?').run(P.today(), ins[1]!.id)
  assert.equal((await P.runPlans()).charged, 0)
  // Not placed: the $50 goes back, the rest of the plan is cancelled.
  const r = await H.declinePlayer(dee.id, A)
  assert.equal(r.refunded_cents, 5000)
  assert.match(refunds().at(-1)!, /payment_intent=pi_dee&amount=5000/)
  assert.ok(P.installmentsFor(id).filter((i) => i.seq > 1).every((i) => i.status === 'void'))
  assert.equal(C.order(id)!.status, 'refunded')
  db.prepare(`UPDATE offerings SET reg_mode = 'open' WHERE id = ?`).run(tb)
})

test('waitlist deposit paid in full: charged the whole fee, once; a failed or unpaid checkout never looks like a registration', async () => {
  const tb = pub().offerings.find((o) => o.name === 'T-Ball')!.id
  db.prepare(`UPDATE offerings SET reg_mode = 'waitlist' WHERE id = ?`).run(tb)
  const inp = { ...fam([kid('Lee')]), newAck: true }
  const inLine = () => C.adminCampaign(cid).roster.players.filter((p) => p.name === 'Lee Kid' && p.hold === 'waitlist').length
  const rows = () => C.adminCampaign(cid).roster.players.filter((p) => p.name === 'Lee Kid').length
  stripeDown = true
  await assert.rejects(C.startCheckout('2027-spring', inp, base), /couldn’t open the payment page/)
  stripeDown = false
  assert.equal(rows(), 0, 'the failed attempt is dropped')
  const id = (await C.startCheckout('2027-spring', inp, base)).orderId
  const sent = calls.filter((c) => c.url.includes('/checkout/sessions')).at(-1)!.body
  assert.match(sent, /line_items\[0\]/)
  const cents = [...sent.matchAll(/unit_amount\]=(\d+)/g)].reduce((a, m) => a + Number(m[1]), 0)
  assert.equal(cents, C.order(id)!.total_cents, 'Stripe charges what the order says')
  // Started, not paid: not in line, and can't be accepted or declined.
  assert.equal(inLine(), 0)
  mails.length = 0
  await assert.rejects(H.acceptPlayer(opOf(id, 'Lee').id, A), /unfinished checkout/)
  await assert.rejects(H.declinePlayer(opOf(id, 'Lee').id, A), /unfinished checkout/)
  assert.equal(mails.length, 0)
  pay(id, 'pi_lee')
  await settle()
  assert.equal(inLine(), 1)
  assert.throws(() => C.quote('2027-spring', inp), /already on the waitlist for T-Ball/)
  await H.acceptPlayer(opOf(id, 'Lee').id, A)
  assert.throws(() => C.quote('2027-spring', inp), /already registered/)
  db.prepare(`UPDATE offerings SET reg_mode = 'open' WHERE id = ?`).run(tb)
})
