import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const dir = mkdtempSync(path.join(tmpdir(), 'seleague-a-'))
process.env.DB_PATH = path.join(dir, 'league.db')
process.env.AUTH_DB_PATH = path.join(dir, 'auth.db') // never the real shared login database
process.env.STRIPE_SECRET_KEY = 'sk_test_fake'
process.env.RESEND_API_KEY = ''
const calls: { url: string; body: string }[] = []
globalThis.fetch = (async (url: string, init: { body?: string } = {}) => {
  const u = String(url)
  calls.push({ url: u, body: init.body ? decodeURIComponent(init.body) : '' })
  if (u.includes('/checkout/sessions')) return new Response(JSON.stringify({ id: `cs_${calls.length}`, url: 'https://checkout.stripe.com/x', status: 'open', payment_status: 'unpaid', metadata: {} }), { status: 200 })
  if (u.includes('/payment_intents/')) return new Response(JSON.stringify({ id: 'pi_x', status: 'succeeded', amount: 1, customer: 'cus_1', payment_method: { id: 'pm_1', card: { brand: 'visa', last4: '4242', exp_month: 4, exp_year: 2030 } } }), { status: 200 })
  return new Response('{}', { status: 200 })
}) as typeof fetch

const L = await import('../src/lib/league.js')
const C = await import('../src/lib/campaigns.js')
const AS = await import('../src/lib/assistance.js')
const { db } = await import('../src/db.js')
const A = 'vp@league.test'

const pub = () => C.publicCampaign('2027-spring')
const q = (label: string) => pub().questions.find((x) => x.label.startsWith(label))!.id
const fam = (players: object[]) => ({ guardian: { firstName: 'Pat', lastName: 'Parent', email: 'pat@example.com', phone: '(555) 123-4567' }, answers: { [q('I agree')]: true }, players })
const player = (first: string, last: string, extra: object = {}) => ({ firstName: first, lastName: last, birthdate: '2021-01-15', offeringId: pub().offerings.find((o) => o.name === 'T-Ball')!.id,
  items: {}, answers: { [q('Baseball experience')]: 'First season', [q('Shirt size')]: 'Youth M' }, ...extra })
const total = (first: string, last: string, extra: object = {}) => C.quote('2027-spring', fam([player(first, last, extra)])).total

test('setup: a spring registration whose LFUCG fee is still paid by assisted players', () => {
  db.prepare(`INSERT INTO seasons (id, year) VALUES ('2027', 2027)`).run()
  L.saveDivision('2027', null, { key: 'tball', name: 'T-Ball', teams: 2, roster_size: 10, min_age: 5, max_age: 6 }, A)
  const cid = C.saveCampaign(null, { name: '2027 Spring', season_id: '2027', status: 'open', kind: 'spring' }, A).id
  C.seedDefaults(cid, A)
  C.programsFromSeason(cid, A)
  assert.deepEqual(pub().items.filter((i) => i.assist_pays).map((i) => i.name), ['LFUCG'])
  assert.equal(total('Ava', 'Newkid'), 20500) // nobody approved yet: the full fee
})

test('a new player added by name and birthdate: the family enters both and pays only LFUCG', async () => {
  assert.throws(() => AS.addAssistedPlayer('2027', 'Ava', 'Newkid', '', '', A), /birthdate/)
  AS.addAssistedPlayer('2027', 'Ava', 'Newkid', '01/15/2021', 'city email Jan 5', A)
  assert.throws(() => AS.addAssistedPlayer('2027', 'ava', 'NEWKID', '2021-01-15', '', A), /already approved/)
  assert.equal(total('Ava', 'Newkid', { birthdate: '2021-01-16' }), 20500) // another birthdate isn't them
  assert.equal(total('Ava', 'Newkid'), 500)
  assert.equal(total(' ava ', 'newkid'), 500) // case and spacing don't matter
  assert.equal(total('Ava', 'Newkidd'), 20500) // a different name isn't them
  // An optional add-on they choose is still theirs to pay.
  const card = pub().items.find((i) => i.name === 'Value card')!.id
  assert.equal(total('Ava', 'Newkid', { items: { [card]: 1 } }), 6500)
  const r = await C.startCheckout('2027-spring', fam([player('Ava', 'Newkid')]), 'https://league.test')
  // Stripe is only asked for the $5; the covered fee is kept on the order at $0.
  const stripe = calls.filter((c) => c.url.includes('/checkout/sessions')).at(-1)!.body
  assert.match(stripe, /LFUCG/)
  assert.doesNotMatch(stripe, /Registration fee/)
  const lines = db.prepare('SELECT name, unit_cents, tag FROM order_lines WHERE order_id = ? ORDER BY unit_cents').all(r.orderId) as { name: string; unit_cents: number; tag: string }[]
  assert.deepEqual(lines.map((l) => [l.name, l.unit_cents]), [['Registration fee (covered by Fayette County assistance)', 0], ['LFUCG', 500]])
  C.handleStripeEvent({ type: 'checkout.session.completed', data: { object: { id: 'cs_x', payment_status: 'paid', payment_intent: 'pi_a', metadata: { order_id: r.orderId } } } })
  // Registered on the kid we added, not a duplicate.
  const kids = db.prepare(`SELECT id, birthdate FROM kids WHERE name_key = 'ava newkid'`).all() as { id: string; birthdate: string }[]
  assert.equal(kids.length, 1)
  assert.equal(kids[0]!.birthdate, '2021-01-15')
  const row = AS.assistanceList('2027').find((x) => x.name === 'Ava Newkid')!
  assert.equal(row.status, 'Registered')
  assert.deepEqual(row.registration && [row.registration.assisted, row.registration.cents], [true, 500])
  const rp = C.adminCampaign(C.campaignBySlug('2027-spring')!.id).roster.players.find((p) => p.name === 'Ava Newkid')!
  assert.equal(rp.assisted, true)
})

test('a player already on the roster: approved, matched by name and birthdate; removing the approval restores the fee', () => {
  const k = L.createKid('Ben Roster', '2021-01-15')
  L.enroll('2027', k.id, { divisionId: '2027-tball', returner: true, status: 'Anticipated' }, A)
  assert.throws(() => AS.addAssistedPlayer('2027', 'Ben', 'Roster', '2021-01-15', '', A), /already on the 2027 roster/)
  AS.approveAssistance('2027', k.id, '', A)
  assert.equal(total('Ben', 'Roster'), 500)
  assert.equal(total('Ben', 'Roster', { birthdate: '2021-02-20' }), 20500) // birthdate on file doesn't match: not them
  AS.removeAssistance('2027', k.id, A)
  assert.equal(total('Ben', 'Roster'), 20500)
})
