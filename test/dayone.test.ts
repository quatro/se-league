import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const dir = mkdtempSync(path.join(tmpdir(), 'seleague-d1-'))
process.env.DB_PATH = path.join(dir, 'league.db')
process.env.AUTH_DB_PATH = path.join(dir, 'auth.db') // never the real shared login database
// Never touch a real Stripe account or send real email from tests, whatever .env says.
process.env.STRIPE_SECRET_KEY = 'sk_test_fake'
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test'
process.env.RESEND_API_KEY = 're_fake'
process.env.MAIL_FROM = 'League <league@example.com>'

// A pretend Stripe + Resend. `decline` makes the next off-session charge fail.
const calls: { url: string; body: string }[] = []
const mails: { to: string[]; subject: string; text: string }[] = []
let decline = false
globalThis.fetch = (async (url: string, init: { method?: string; body?: string } = {}) => {
  const u = String(url), body = init.body ? (u.includes('/emails/') ? init.body : decodeURIComponent(init.body)) : ''
  calls.push({ url: u, body })
  if (u.includes('/emails/batch')) { const m = JSON.parse(init.body!) as typeof mails; mails.push(...m); return new Response(JSON.stringify({ data: m.map((_, i) => ({ id: `em_${i}` })) }), { status: 200 }) }
  if (u.endsWith('/customers')) return new Response(JSON.stringify({ id: 'cus_line' }), { status: 200 })
  if (u.includes('/checkout/sessions')) return new Response(JSON.stringify({ id: `cs_${calls.length}`, url: `https://checkout.stripe.com/c/pay/cs_${calls.length}`, status: 'open', payment_status: 'unpaid', metadata: {} }), { status: 200 })
  if (u.includes('/setup_intents/'))
    return new Response(JSON.stringify({ id: 'seti_1', status: 'succeeded', customer: 'cus_line', payment_method: { id: 'pm_line', card: { brand: 'visa', last4: '4242', exp_month: 4, exp_year: 2030 } } }), { status: 200 })
  if (u.endsWith('/payment_intents')) {
    if (decline) return new Response(JSON.stringify({ error: { message: 'Your card was declined.' } }), { status: 402 })
    return new Response(JSON.stringify({ id: `pi_line_${calls.length}`, status: 'succeeded', amount: 1, customer: 'cus_line', payment_method: 'pm_line' }), { status: 200 })
  }
  throw new Error(`unexpected fetch ${u}`)
}) as typeof fetch

const L = await import('../src/lib/league.js')
const C = await import('../src/lib/campaigns.js')
const { db } = await import('../src/db.js')
const A = 'test'
const base = 'https://league.test'

let cid = ''
const rookie = () => C.offerings(cid).find((o) => o.name === 'Rookie')!
const pubRookie = () => C.publicCampaign('2027-spring').offerings.find((o) => o.name === 'Rookie')!
const fam = (first: string, kid: string) => ({
  guardian: { firstName: first, lastName: 'Parent', email: `${first.toLowerCase()}@example.com`, phone: '(555) 123-4567' }, answers: {},
  players: [{ firstName: kid, lastName: 'New', birthdate: '2019-09-15', offeringId: rookie().id, items: {}, answers: {} }],
})
const card = async (orderId: string) => {
  C.handleStripeEvent({ type: 'checkout.session.completed', data: { object: { id: 'cs_x', mode: 'setup', status: 'complete', setup_intent: 'seti_1', metadata: { order_id: orderId } } } })
  await new Promise((res) => setTimeout(res, 20))
}
const op = (orderId: string) => db.prepare('SELECT * FROM order_players WHERE order_id = ?').get(orderId) as { id: string; status: string; charge_id: string | null; early_error: string }

const paid = (orderId: string) => C.handleStripeEvent({ type: 'checkout.session.completed', data: { object: { id: C.order(orderId)!.stripe_session_id ?? 'x', payment_status: 'paid', payment_intent: `pi_${orderId}`, metadata: { order_id: orderId } } } })

test('setup: Rookie is spoken for — 10 seats, 10 returners anticipated back', () => {
  db.prepare(`INSERT INTO seasons (id, year) VALUES ('2027', 2027)`).run()
  L.saveDivision('2027', null, { key: 'rookie', name: 'Rookie', teams: 1, roster_size: 10, min_age: 7, max_age: 8 }, A)
  const d = L.divisionByKey('2027', 'rookie')!
  for (let i = 0; i < 10; i++) L.enroll('2027', L.createKid(`Ret${i} Kid`, `2019-0${(i % 9) + 1}-1${i % 9}`).id, { divisionId: d.id, returner: true }, A)
  assert.equal((db.prepare(`SELECT COUNT(*) n FROM enrollments WHERE status = 'Anticipated'`).get() as { n: number }).n, 10, 'returners start Anticipated')
  cid = C.saveCampaign(null, { name: '2027 Spring', season_id: '2027', status: 'open' }, A).id
  C.programsFromSeason(cid, A)
  C.saveItem(cid, null, { name: 'Registration fee', price_cents: 20000, required: true }, A)
  assert.equal(C.quote('2027-spring', fam('Ann', 'Ava')).players[0]!.waitlisted, true, 'switch off: new families wait in line')
})

test('day-one seats: new families get in right away, up to the returners we anticipate won’t return; then the line', async () => {
  C.saveCampaign(cid, { name: '2027 Spring', churn: { up: 20, stay: 20 }, churn_seats: true }, A)
  const g = C.availability(rookie()).guard!
  assert.deepEqual([g.anticipated, g.buffer], [2, 2], '20% of 10')
  for (const [f, k] of [['Ann', 'Ava'], ['Bo', 'Ben']]) {
    const q = C.quote('2027-spring', fam(f!, k!))
    assert.equal(q.players[0]!.waitlisted, false, `${k} gets in`)
    const r = await C.startCheckout('2027-spring', fam(f!, k!), base)
    paid(r.orderId)
    assert.equal(op(r.orderId).status, 'registered')
  }
  assert.equal(C.availability(rookie()).guard!.buffer, 0)
  assert.equal(C.quote('2027-spring', fam('Cy', 'Cal')).players[0]!.waitlisted, true, 'the anticipated seats are used up: the line')
  C.saveCampaign(cid, { name: '2027 Spring', churn_seats: false }, A)
  assert.equal(C.availability(rookie()).guard!.anticipated, 0)
})
