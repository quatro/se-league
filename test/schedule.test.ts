import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const dir = mkdtempSync(path.join(tmpdir(), 'seleague-s-'))
process.env.DB_PATH = path.join(dir, 'league.db')
process.env.AUTH_DB_PATH = path.join(dir, 'auth.db')
process.env.STRIPE_SECRET_KEY = ''
process.env.RESEND_API_KEY = ''

const L = await import('../src/lib/league.js')
const SC = await import('../src/lib/schedule.js')
const { db } = await import('../src/db.js')
// @ts-expect-error plain JS fixture
const M = await import('./fixtures-majors-2027.mjs') as { games: [string, number, 'league' | 'qf' | 'sf' | 'final'][]; days: [string, 'off' | 'rain' | 'note', string][] }
const A = 'test'

db.prepare(`INSERT INTO seasons (id, year) VALUES ('2027', 2027)`).run()
const majors = L.saveDivision('2027', null, { key: 'majors', name: 'Majors', teams: 8, roster_size: 12 }, A)
const minors = L.saveDivision('2027', null, { key: 'minors', name: 'Minors', teams: 12, roster_size: 12 }, A)

test('the 2027 Majors calendar: 68 league games + 7 playoff, numbered in date order', () => {
  assert.equal(SC.resources().length, 7)
  const { id } = SC.createPlan('2027', majors.id, { games_per_team: 17, playoff_teams: 8, resource_id: 'major-field' }, A)
  for (const [date, n, kind] of M.games) SC.fillDay(id, date, n, kind, A)
  for (const [date, kind, label] of M.days) SC.setDay(id, date, kind, label, A)
  const s = SC.schedulePlan(id)
  assert.deepEqual(s.targets, { league: 68, r16: 0, qf: 4, sf: 2, final: 1, playoffs: 7, total: 75 })
  assert.deepEqual(SC.targets({ games_per_team: 12, playoff_teams: 16 }, 16), { league: 96, r16: 8, qf: 4, sf: 2, final: 1, playoffs: 15, total: 111 })
  assert.deepEqual(SC.playoffGames(6), { r16: 0, qf: 2, sf: 2, final: 1 })
  assert.deepEqual(SC.playoffGames(4), { r16: 0, qf: 0, sf: 2, final: 1 })
  assert.deepEqual(s.counts, { league: 68, r16: 0, qf: 4, sf: 2, final: 1 })
  assert.equal(s.summary.first, '2027-03-20')
  assert.equal(s.summary.league_ends, '2027-05-18')
  assert.equal(s.summary.final, '2027-05-26')
  assert.equal(s.summary.issues, 0)
  // Open for travel tournaments: the weekends around spring break, Apr 24 and May 15.
  assert.deepEqual(s.open_weekends.map((w) => w.sat), ['2027-04-03', '2027-04-10', '2027-04-24', '2027-05-15'])
  assert.equal(s.open_weekends[0]!.friday_games, 0)
  assert.deepEqual(s.slots.map((x) => x.n), Array.from({ length: 75 }, (_, i) => i + 1))
  // A division can have its own weeknight times (Rookie: 6:00 and 7:30); weekends stay standard.
  const rt = SC.planTimes({ weeknight: JSON.stringify([['18:00', '19:30'], ['19:30', '21:00']]) })
  assert.deepEqual(SC.timesFor('2027-03-23', rt).map(([b]) => b), ['18:00', '19:30'])
  assert.deepEqual(SC.timesFor('2027-03-27', rt).map(([b]) => b), ['10:00', '12:00', '14:00', '16:00'])
  assert.deepEqual(SC.timesFor('2027-03-23', SC.planTimes({ weeknight: '' })).map(([b]) => b), ['17:30', '19:45'])
  // Weekend times too (T-Ball: Saturdays from noon every 1h15); an old bare weeknight list still reads.
  const tb = SC.planTimes({ weeknight: JSON.stringify({ weeknight: [['17:45', '19:00'], ['19:00', '20:15']], weekend: [['12:00', '13:15'], ['13:15', '14:30']] }) })
  assert.deepEqual([tb.weeknight[0], tb.weekend[1], tb.sunday[0]], [['17:45', '19:00'], ['13:15', '14:30'], ['13:00', '15:00']])
  // Sundays: nothing before 1pm.
  assert.deepEqual(SC.timesFor('2027-03-21').map(([b]) => b), ['13:00', '15:00', '17:00'])
  // Saturdays use the four weekend times, weeknights the two evening ones.
  assert.deepEqual(s.slots.filter((x) => x.date === '2027-03-20').map((x) => x.start), ['10:00', '12:00', '14:00', '16:00'])
  assert.deepEqual(s.slots.filter((x) => x.date === '2027-03-22').map((x) => x.start), ['17:30', '19:45'])
  // Three games each before spring break; 17 when the regular season ends.
  assert.equal(s.slots.filter((x) => x.date < '2027-04-05').at(-1)!.per_team, 3)
  assert.equal(s.slots.filter((x) => x.kind === 'league').at(-1)!.per_team, 17)
  assert.equal(s.slots.find((x) => x.kind === 'final')!.n, 75)
  assert.deepEqual(SC.scheduleCsv(id)[1]!.slice(0, 6), [1, 75, 'League', '2027-03-20', 'Sat', '10:00'])
})

test('moving, swapping and flagging', () => {
  const plan = SC.scheduleIndex('2027').divisions.find((d) => d.id === majors.id)!.plan!
  const before = SC.schedulePlan(plan.id)
  const g1 = before.slots[0]!, g5 = before.slots.find((x) => x.date === '2027-03-22')!
  // A Saturday game dropped on a full Monday has nowhere to go…
  assert.throws(() => SC.saveSlot(plan.id, { id: g1.id, date: '2027-03-22' }, A), /already used/)
  // …but onto an empty Wednesday it takes the first evening time and the numbers follow the date.
  SC.saveSlot(plan.id, { id: g1.id, date: '2027-03-24' }, A)
  let s = SC.schedulePlan(plan.id)
  const moved = s.slots.find((x) => x.id === g1.id)!
  assert.equal(moved.start, '17:30')
  assert.equal(s.slots[0]!.id, before.slots[1]!.id)
  // Swap puts each in the other's date and time.
  SC.swapSlots(g1.id, g5.id, A)
  s = SC.schedulePlan(plan.id)
  assert.equal(s.slots.find((x) => x.id === g5.id)!.date, '2027-03-24')
  assert.equal(s.slots.find((x) => x.id === g1.id)!.date, '2027-03-22')
  // A game on a day off, an extra league game, and two divisions on one field at once are flagged.
  SC.saveSlot(plan.id, { date: '2027-04-07', start: '17:30', end: '19:30' }, A)
  s = SC.schedulePlan(plan.id)
  const extra = s.slots.find((x) => x.date === '2027-04-07')!
  assert.ok(extra.issues.some((i) => /day off/.test(i)))
  // The 69th league game in date order is the extra one.
  assert.ok(s.slots.filter((x) => x.kind === 'league').at(-1)!.issues.some((i) => /More league games/.test(i)))
  assert.ok(!extra.issues.some((i) => /More league games/.test(i)))
  const m = SC.createPlan('2027', minors.id, { games_per_team: 16, playoff_teams: 0, resource_id: 'major-field' }, A)
  SC.saveSlot(m.id, { date: '2027-03-20', start: '12:00', end: '14:00' }, A) // 10:00 is free now — game 1 moved
  assert.ok(SC.schedulePlan(plan.id).slots[0]!.issues.some((i) => /Minors/.test(i)))
  assert.equal(SC.schedulePlan(m.id).targets.total, 96)
  // Marking a day off and clearing it.
  assert.equal(SC.clearDay(plan.id, '2027-04-07', A).removed, 1)
})
