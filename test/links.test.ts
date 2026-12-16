import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const dir = mkdtempSync(path.join(tmpdir(), 'seleague-links-'))
process.env.DB_PATH = path.join(dir, 'league.db')
process.env.AUTH_DB_PATH = path.join(dir, 'auth.db')
const L = await import('../src/lib/league.js')
const D = await import('../src/lib/drafts.js')
const { db } = await import('../src/db.js')

const A = 'test', MAJ = '2027-majors', MIN = '2027-minors'
db.prepare(`INSERT INTO seasons (id, year, status) VALUES ('2027', 2027, 'active')`).run()
for (const [key, name] of [['minors', 'Minors'], ['majors', 'Majors']] as const) {
  L.saveDivision('2027', null, { key, name, teams: 2, roster_size: 3, min_age: 9, max_age: 12, keep_teams: true, group_key: 'g' }, A)
  const d = L.divisionByKey('2027', key)!
  for (const t of ['Reds', 'Cubs']) if (!L.divisionTeams(d.id).some((x) => x.name === t)) L.saveTeam(d.id, null, { name: t }, A)
  D.saveDraft('2027', d.id, {}, A)
}
D.saveDraft('2027', L.divisionByKey('2027', 'majors')!.id, { nextId: MIN }, A)
const kids = ['ann', 'bob', 'cat', 'dan', 'eve', 'fay', 'gus', 'hal']
for (const k of kids) {
  db.prepare(`INSERT INTO kids (id, name, name_key) VALUES (?, ?, ?)`).run(k, k, k)
  db.prepare(`INSERT INTO enrollments (id, season_id, kid_id, division_id, status, tryout, age) VALUES (?, '2027', ?, ?, 'Registered', 1, 10)`).run(k, k, L.divisionByKey('2027', 'minors')!.id)
}
L.refreshPools('2027')
const picks = (id = MAJ) => D.draftState(id, true).picks
const at = (who: string, id = MAJ) => picks(id).find((p) => p.player === who)

test('linking: two kids in the pool, once each', () => {
  assert.throws(() => D.linkPlayers(MAJ, 'ann', 'ann', A), /two different/)
  D.linkPlayers(MAJ, 'ann', 'bob', A)
  assert.throws(() => D.linkPlayers(MAJ, 'bob', 'cat', A), /already linked with ann/)
  assert.equal(D.draftState(MAJ, true).players.find((p) => p.id === 'ann' && 'link' in p) !== undefined, true)
})

test('drafting one drafts both to the same team, on its next pick; the draft skips that pick', () => {
  D.makePick(MAJ, 'bob', A)
  assert.equal(at('ann')!.team, at('bob')!.team)
  assert.deepEqual([at('bob')!.round, at('ann')!.round], [1, 2])
  D.makePick(MAJ, 'cat', A)
  D.makePick(MAJ, 'dan', A) // round 2: the pair's team is skipped
  assert.equal(at('dan')!.round, 2)
  assert.notEqual(at('dan')!.team, at('bob')!.team)
})

test('a linked pick can’t be swapped one at a time; undo and remove take both', () => {
  assert.throws(() => D.replacePick(MAJ, at('ann')!.key, 'eve', A), /linked with bob/)
  D.removePick(MAJ, at('ann')!.key, A)
  assert.equal(at('ann'), undefined); assert.equal(at('bob'), undefined)
  assert.throws(() => D.replacePick(MAJ, at('cat')!.key, 'ann', A), /linked with bob/)
  D.clearPicks(MAJ, A)
  D.makePick(MAJ, 'ann', A)
  D.undoLast(MAJ, A)
  assert.equal(picks().length, 0)
})

test('a team with one pick left can’t take a pair', () => {
  const first = D.draftState(MAJ, true).current!.team
  for (const k of ['cat', 'dan', 'eve', 'fay']) D.makePick(MAJ, k, A)
  assert.equal(D.draftState(MAJ, true).current!.team, first)
  assert.throws(() => D.makePick(MAJ, 'ann', A), /only one pick left/)
  assert.equal(picks().length, 4, 'neither was drafted')
  D.clearPicks(MAJ, A)
})

test('a sibling pick for one brings the other, and both survive a clear', () => {
  const t = D.draftState(MAJ, true).teams[0]!.id
  D.siblingPick(MAJ, 'ann', t, 3, A)
  assert.deepEqual([at('ann')!.round, at('bob')!.round], [3, 1])
  D.clearPicks(MAJ, A)
  assert.equal(picks().length, 2)
  D.removePick(MAJ, at('bob')!.key, A)
  assert.equal(picks().length, 0)
})

test('if the other one drops out, the pick goes ahead alone', () => {
  db.prepare(`UPDATE enrollments SET status = 'Withdrawn' WHERE id = 'bob'`).run()
  D.makePick(MAJ, 'ann', A)
  assert.equal(picks().length, 1)
  D.undoLast(MAJ, A)
  db.prepare(`UPDATE enrollments SET status = 'Registered' WHERE id = 'bob'`).run()
})

test('undrafted, the pair stays linked in the next draft; unlinking lets them go separately', () => {
  D.closeDraft(MAJ, A)
  D.makePick(MIN, 'ann', A)
  assert.equal(at('bob', MIN)!.team, at('ann', MIN)!.team)
  D.undoLast(MIN, A)
  D.unlinkPlayer(MIN, 'bob', A)
  D.makePick(MIN, 'ann', A)
  assert.equal(picks(MIN).length, 1)
})
