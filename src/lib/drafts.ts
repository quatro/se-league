import { randomUUID } from 'node:crypto'
import { db } from '../db.js'
import { slots, type EngineInput } from './engine.js'
import { lastNotes } from './playernotes.js'
import {
  ageIn, audit, changed, currentVersion, division, divisionTeams, draftFor, enrollment, mustSeason, refreshPools, season, team,
  UserError, type Draft, type Placement,
} from './league.js'

// Draft rooms, one per division per season.
//
//   standard  Majors, Minors, Rookie: returners stay on their teams, each team
//             owes (roster size − returners) picks, so teams that lost more
//             players get the later "comp" rounds. Straight or snake order.
//   blind     T-Ball: returners stay on their teams the same way; every kid in
//             the pool gets a hidden random number, and a coach calls a number
//             to reveal the kid.
//
// A draft can hand off to a next one (Majors → Minors). Closing it moves every
// undrafted kid in its pool to the next draft, and the next draft can't make
// picks until the one before it is closed.

const OUT = ['Not returning', 'Withdrawn']

export const draft = (id: string) => db.prepare('SELECT * FROM drafts WHERE id = ?').get(id) as Draft | undefined
export const draftByKey = (seasonId: string, key: string) =>
  db.prepare('SELECT * FROM drafts WHERE season_id = ? AND key = ?').get(seasonId, key) as Draft | undefined
export function mustDraft(id: string): Draft {
  const r = draft(id)
  if (!r) throw new UserError('Unknown draft')
  return r
}
const prevDraft = (r: Draft) => db.prepare('SELECT * FROM drafts WHERE next_id = ?').get(r.id) as Draft | undefined

interface PickRow { draft_id: string; slot_key: string; n: number; round: number; team_id: string; enrollment_id: string; at: number; took_ms: number | null; actor: string | null; sibling: number }
const picksOf = (draftId: string) => db.prepare('SELECT * FROM picks WHERE draft_id = ? ORDER BY n').all(draftId) as PickRow[]

function board(r: Draft) {
  const d = division(r.division_id)!
  const ts = divisionTeams(d.id)
  const keepers = db.prepare(`SELECT * FROM placements WHERE team_id IS NOT NULL AND division_id = ? AND picked_in IS NULL`).all(d.id) as Placement[]
  const keepersByTeam: Record<string, number> = {}
  for (const p of keepers) if (!OUT.includes(p.status) && p.team_id) keepersByTeam[p.team_id] = (keepersByTeam[p.team_id] ?? 0) + 1
  const input: EngineInput = { order: ts.map((t) => t.id), mode: r.mode, swap: JSON.parse(r.swap), rosterSize: d.roster_size, keepersByTeam }
  const sl = slots(input)
  const pk = picksOf(r.id)
  const taken = new Set(pk.map((p) => p.slot_key))
  const valid = new Set(sl.list.map((x) => x.key))
  return { d, ts, keepers, sl, pk, current: sl.list.find((x) => !taken.has(x.key)) ?? null, orphans: pk.filter((p) => !valid.has(p.slot_key)) }
}

/** The other half of a linked pair: two kids who must be on the same team, so drafting one drafts both. */
function linkedTo(enrollmentId: string): (Placement & { name: string }) | undefined {
  return db.prepare(`SELECT p.*, k.name FROM enrollments e JOIN placements p ON p.link_id = e.link_id AND p.id <> e.id AND p.season_id = e.season_id
    JOIN kids k ON k.id = p.kid_id WHERE e.id = ?`).get(enrollmentId) as (Placement & { name: string }) | undefined
}
const kidName = (kidId: string) => (db.prepare('SELECT name FROM kids WHERE id = ?').get(kidId) as { name: string }).name

/**
 * Drafting a linked kid brings their partner along: they take the same team's next open pick
 * (or its earliest one, if none comes later). Call inside the pick's transaction, before inserting,
 * with the board as it stood; throws when the pair can't both fit, so they're never split up.
 */
function partnerPick(r: Draft, b: ReturnType<typeof board>, e: { id: string; kid_id: string }, slot: { key: string; n: number; team: string }) {
  const mate = linkedTo(e.id)
  if (!mate || OUT.includes(mate.status)) return null // the other one isn't playing: nothing to keep together
  const name = kidName(e.kid_id), t = b.ts.find((x) => x.id === slot.team)!
  if (mate.eff_team_id) {
    if (mate.eff_team_id === slot.team) return null // already there
    throw new UserError(`${name} is linked with ${mate.name}, who is already on the ${team(mate.eff_team_id)?.name ?? 'other team'} — they have to be on the same team`)
  }
  if (mate.draft_id !== r.id) throw new UserError(`${name} is linked with ${mate.name}, who isn't in this draft — add them or remove the link in Setup first`)
  const open = b.sl.list.filter((x) => x.team === slot.team && x.key !== slot.key && !b.pk.some((p) => p.slot_key === x.key)).sort((x, y) => x.n - y.n)
  const s = open.find((x) => x.n > slot.n) ?? open[0]
  if (!s) throw new UserError(`${name} and ${mate.name} are drafted together, and the ${t.name} have only one pick left`)
  return { mate, slot: s }
}

/** Link two kids in this draft's pool so they're drafted together. The link stays with them into the next draft. */
export function linkPlayers(draftId: string, aId: string, bId: string, actor: string) {
  const r = mustDraft(draftId)
  if (r.status === 'closed') throw new UserError('This draft is closed')
  if (r.format === 'blind') throw new UserError('Linked players are for drafts by name')
  if (aId === bId) throw new UserError('Pick two different players')
  const pair = [aId, bId].map((id) => {
    const e = enrollment(id)
    if (!e) throw new UserError('Unknown player')
    const name = kidName(e.kid_id)
    if (e.draft_id !== r.id) throw new UserError(`${name} isn't in this draft's pool`)
    if (OUT.includes(e.status)) throw new UserError(`${name} is marked ${e.status}`)
    if (db.prepare('SELECT 1 FROM picks WHERE enrollment_id = ?').get(id)) throw new UserError(`${name} has already been drafted`)
    const mate = linkedTo(id)
    if (mate) throw new UserError(`${name} is already linked with ${mate.name}`)
    return { e, name }
  })
  const link = randomUUID()
  db.transaction(() => {
    pair.forEach(({ e }, i) => {
      db.prepare(`UPDATE enrollments SET link_id = ?, updated_at = datetime('now') WHERE id = ?`).run(link, e.id)
      audit(actor, 'players_linked', r.season_id, e.kid_id, { with: pair[1 - i]!.name })
    })
  })()
  changed()
  return { message: `${pair[0]!.name} and ${pair[1]!.name} are linked — drafting one drafts both` }
}
export function unlinkPlayer(draftId: string, enrollmentId: string, actor: string) {
  const r = mustDraft(draftId), e = enrollment(enrollmentId), mate = linkedTo(enrollmentId)
  if (!e || e.season_id !== r.season_id || !mate) throw new UserError('That player isn’t linked with anyone')
  const name = kidName(e.kid_id)
  db.transaction(() => {
    db.prepare(`UPDATE enrollments SET link_id = NULL, updated_at = datetime('now') WHERE id IN (?, ?)`).run(e.id, mate.id)
    audit(actor, 'players_unlinked', r.season_id, e.kid_id, { with: mate.name })
    audit(actor, 'players_unlinked', r.season_id, mate.kid_id, { with: name })
  })()
  changed()
  return { message: `${name} and ${mate.name} are no longer linked` }
}

/** Why picks can't be made right now, if they can't. */
function blocked(r: Draft): string | null {
  if (r.status === 'closed') return 'This draft is closed'
  const prev = prevDraft(r)
  if (prev && prev.status !== 'closed') return `Waiting for the ${division(prev.division_id)?.name ?? prev.key} draft to close`
  return null
}

/** Shape sent to draft rooms. Notes are admin-only; a blind draft hides who is behind each number until it's picked. */
export function draftState(id: string, isAdmin: boolean, canSee = isAdmin) {
  const r = mustDraft(id)
  const s = mustSeason(r.season_id)
  const b = board(r)
  const pool = db.prepare(`SELECT * FROM placements WHERE draft_id = ?`).all(r.id) as Placement[]
  const picked = db.prepare(`SELECT * FROM placements WHERE picked_in = ?`).all(r.id) as Placement[]
  const seen = new Map<string, Placement>()
  for (const p of [...b.keepers, ...pool, ...picked]) seen.set(p.id, p)
  const kids = new Map((db.prepare(`SELECT k.id, k.name, k.birthdate FROM kids k JOIN enrollments e ON e.kid_id = k.id WHERE e.season_id = ?`).all(s.id) as { id: string; name: string; birthdate: string | null }[]).map((k) => [k.id, k]))
  const numbers = new Map((db.prepare('SELECT number, enrollment_id FROM blind_numbers WHERE draft_id = ?').all(r.id) as { number: number; enrollment_id: string }[]).map((n) => [n.enrollment_id, n.number]))
  const pickedIds = new Set(b.pk.map((p) => p.enrollment_id))
  const notes = canSee ? lastNotes(s.id) : new Map()
  const ck = coachKids(s.id, b.d.id)
  // Linked pairs: who each kid has to be on a team with.
  const links = new Map((db.prepare(`SELECT e.id, o.id AS mate, k.name, o.status FROM enrollments e JOIN enrollments o ON o.link_id = e.link_id AND o.id <> e.id AND o.season_id = e.season_id
    JOIN kids k ON k.id = o.kid_id WHERE e.season_id = ?`).all(s.id) as { id: string; mate: string; name: string; status: string }[]).map((x) => [x.id, { id: x.mate, name: x.name, out: OUT.includes(x.status) }]))
  const prev = prevDraft(r), next = r.next_id ? draft(r.next_id) : undefined
  return {
    version: currentVersion(), canWrite: isAdmin, canSee, serverNow: Date.now(),
    season: { id: s.id, year: s.year },
    draft: {
      id: r.id, key: r.key, divisionId: b.d.id, name: b.d.name, format: r.format, status: r.status, mode: r.mode, swap: JSON.parse(r.swap), rosterSize: b.d.roster_size,
      blocked: blocked(r), prev: prev ? division(prev.division_id)?.name ?? prev.key : null, next: next ? division(next.division_id)?.name ?? next.key : null,
    },
    clock: { clockStart: r.clock_start, startedAt: r.started_at },
    teams: b.ts.map(({ id, name, color, fg, wins, losses, ties, coach }) => ({ id, name, color, fg, coach: coach || '', record: wins != null && losses != null ? `${wins}–${losses}${ties ? `–${ties}` : ''}` : null })),
    players: [...seen.values()].map((p) => {
      const k = kids.get(p.kid_id)
      const kind = b.keepers.some((x) => x.id === p.id) ? 'returning' : 'pool'
      const hide = r.format === 'blind' && kind === 'pool' && !pickedIds.has(p.id)
      return {
        id: p.id, kind, teamId: kind === 'returning' ? p.team_id : null, number: numbers.get(p.id) ?? null,
        // A returner trying out from another division's team (a Minors returner): the team they go back to if
        // not drafted, and whether that's their answer or only assumed because they haven't registered yet.
        ...(kind === 'pool' && p.tryout && p.returning_team_id ? (() => {
          const t = team(p.returning_team_id)
          return t && t.division_id !== b.d.id ? { from: { division: division(t.division_id)?.name ?? '', team: t.name, assumed: p.status !== 'Registered' } } : {}
        })() : {}),
        ...(hide ? { name: null, age: null, status: null, rank: null, hidden: true } : {
          ...(ck.get(p.kid_id) ? { coachOf: ck.get(p.kid_id) } : {}),
          ...(links.get(p.id) ? { link: links.get(p.id) } : {}),
          // How committed the family is, shown on the name for everyone: registered, or the family itself said they're coming back.
          commit: p.status === 'Registered' ? 'reg' : (p as { intent?: string | null }).intent === 'yes' && (p as { intent_by?: string | null }).intent_by === 'family' && !OUT.includes(p.status) ? 'yes' : null,
          name: k?.name ?? '?', age: ageIn(s, k?.birthdate ?? null, p.age), status: p.status, rank: p.rank, tryout: !!p.tryout, prior: p.prior,
          // A younger player trying out from their own division (a 9 from the 9-Year-Old League): drafted up, or back home — never into Minors.
          ...(kind === 'pool' && p.tryout && p.division_id && p.division_id !== b.d.id && !division(p.division_id)?.group_key ? { playingUp: division(p.division_id)?.name ?? '' } : {}),
          // The league's own view: notes, the family's answer, and the latest draft-room note (admins and the Board).
          ...(canSee ? { notes: p.notes, intent: (p as { intent?: string | null }).intent ?? null, intentBy: (p as { intent_by?: string | null }).intent_by ?? null, lastNote: notes.get(p.kid_id) ?? null } : {}),
        }),
      }
    }),
    picks: b.pk.map((p) => ({ key: p.slot_key, n: p.n, round: p.round, team: p.team_id, player: p.enrollment_id, at: p.at, took: p.took_ms, sibling: !!p.sibling })),
    slots: b.sl.list, open: b.sl.open, maxRound: b.sl.max, minRound: b.sl.min,
    current: b.current, orphans: b.orphans.map((p) => p.slot_key),
    unnumbered: r.format === 'blind' ? pool.filter((p) => !numbers.has(p.id) && !OUT.includes(p.status)).length : 0,
  }
}

/** Kids whose parent coaches a team this season: a parent contact with the coach's email or exact name is sure;
    the same last name alone is only a "possible". Teams in this draft's division win over other divisions. */
function coachKids(seasonId: string, divisionId: string) {
  const norm = (x: string) => (x || '').toLowerCase().replace(/[^a-z ]/g, '').replace(/\s+/g, ' ').trim()
  const ts = db.prepare(`SELECT t.id, t.name, t.coach, t.coach_email, t.division_id, d.name AS dname FROM teams t JOIN divisions d ON d.id = t.division_id
    WHERE t.season_id = ? AND (t.coach <> '' OR t.coach_email <> '')`).all(seasonId) as { id: string; name: string; coach: string; coach_email: string; division_id: string; dname: string }[]
  const out = new Map<string, { teamId: string; team: string; division: string; coach: string; sure: boolean; here: boolean }>()
  if (!ts.length) return out
  const contacts = db.prepare(`SELECT c.kid_id, c.email, c.name FROM contacts c JOIN enrollments e ON e.kid_id = c.kid_id AND e.season_id = ?`).all(seasonId) as { kid_id: string; email: string; name: string }[]
  const kidsIn = db.prepare(`SELECT k.id, k.name FROM kids k JOIN enrollments e ON e.kid_id = k.id AND e.season_id = ?`).all(seasonId) as { id: string; name: string }[]
  const put = (kidId: string, t: (typeof ts)[number], sure: boolean) => {
    const cur = out.get(kidId), here = t.division_id === divisionId, score = (x: { sure: boolean; here: boolean }) => (x.sure ? 2 : 0) + (x.here ? 1 : 0)
    if (cur && score(cur) >= score({ sure, here })) return
    out.set(kidId, { teamId: t.id, team: t.name, division: t.dname, coach: t.coach || t.coach_email, sure, here })
  }
  for (const t of ts) {
    const email = t.coach_email.toLowerCase(), name = norm(t.coach)
    for (const c of contacts) if ((email && c.email.toLowerCase() === email) || (name && norm(c.name) === name)) put(c.kid_id, t, true)
    const last = name.split(' ').pop()
    if (last) for (const k of kidsIn) if (norm(k.name).split(' ').pop() === last) put(k.id, t, false)
  }
  return out
}

function touch(r: Draft, patch: Partial<Pick<Draft, 'clock_start' | 'started_at'>>) {
  db.prepare('UPDATE drafts SET clock_start = ?, started_at = ? WHERE id = ?').run(
    patch.clock_start !== undefined ? patch.clock_start : r.clock_start, patch.started_at !== undefined ? patch.started_at : r.started_at, r.id)
}

export function makePick(draftId: string, enrollmentId: string | null, actor: string, opts: { slot?: string; number?: number } = {}) {
  const res = db.transaction(() => {
    const r = mustDraft(draftId)
    const why = blocked(r)
    if (why) throw new UserError(why)
    const b = board(r)
    if (!b.ts.length) throw new UserError(`Add ${b.d.name} teams before drafting`)
    const slot = opts.slot ? b.sl.list.find((x) => x.key === opts.slot) : b.current
    if (!slot) throw new UserError(opts.slot ? 'That pick slot does not exist' : 'The draft is complete')
    if (b.pk.some((p) => p.slot_key === slot.key)) throw new UserError('That pick has already been made')
    if (opts.number != null) {
      const row = db.prepare('SELECT enrollment_id FROM blind_numbers WHERE draft_id = ? AND number = ?').get(r.id, opts.number) as { enrollment_id: string } | undefined
      if (!row) throw new UserError(`There is no number ${opts.number}`)
      enrollmentId = row.enrollment_id
    }
    const e = enrollmentId ? enrollment(enrollmentId) : undefined
    if (!e) throw new UserError('Unknown player')
    const name = (db.prepare('SELECT name FROM kids WHERE id = ?').get(e.kid_id) as { name: string }).name
    if (e.draft_id !== r.id) throw new UserError(`${name} isn't in this draft's pool`)
    if (OUT.includes(e.status)) throw new UserError(`${name} is marked ${e.status}`)
    if (db.prepare('SELECT 1 FROM picks WHERE enrollment_id = ?').get(e.id)) throw new UserError(`${name} has already been drafted`)
    const mate = partnerPick(r, b, e, slot)
    const now = Date.now()
    db.prepare('INSERT INTO picks (draft_id, slot_key, n, round, team_id, enrollment_id, at, took_ms, actor) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(r.id, slot.key, slot.n, slot.round, slot.team, e.id, now, r.clock_start ? now - r.clock_start : null, actor)
    if (mate) db.prepare('INSERT INTO picks (draft_id, slot_key, n, round, team_id, enrollment_id, at, took_ms, actor) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)')
      .run(r.id, mate.slot.key, mate.slot.n, mate.slot.round, mate.slot.team, mate.mate.id, now, actor)
    touch(r, { clock_start: now, started_at: r.started_at ?? now })
    const t = b.ts.find((x) => x.id === slot.team)!
    if (mate) audit(actor, 'drafted', r.season_id, mate.mate.kid_id, { draft: b.d.name, team: t.name, round: mate.slot.round, pick: mate.slot.n, linked: name })
    audit(actor, 'drafted', r.season_id, e.kid_id, { draft: b.d.name, team: t.name, round: slot.round, pick: slot.n, number: opts.number })
    return { message: opts.number != null ? `#${opts.number} is ${name} — ${t.name}` : mate ? `${t.name} take ${name} and ${mate.mate.name} (linked) — rounds ${slot.round} and ${mate.slot.round}` : `${t.name} take ${name}` }
  })()
  changed()
  return res
}

/**
 * A sibling pick: the kid goes to a team (usually a sibling's) in a chosen round,
 * set before or during the draft. It fills that team's slot in that round, so
 * the draft skips it when it gets there, and it doesn't touch the clock.
 */
export function siblingPick(draftId: string, enrollmentId: string, teamId: string, round: number, actor: string) {
  const res = db.transaction(() => {
    const r = mustDraft(draftId)
    if (r.status === 'closed') throw new UserError('This draft is closed')
    if (r.format === 'blind') throw new UserError('Sibling picks are for drafts by name')
    const b = board(r)
    const t = b.ts.find((x) => x.id === teamId)
    if (!t) throw new UserError('Pick a team in this draft')
    const e = enrollment(enrollmentId)
    if (!e) throw new UserError('Unknown player')
    const name = (db.prepare('SELECT name FROM kids WHERE id = ?').get(e.kid_id) as { name: string }).name
    if (e.draft_id !== r.id) throw new UserError(`${name} isn't in this draft's pool`)
    if (OUT.includes(e.status)) throw new UserError(`${name} is marked ${e.status}`)
    if (db.prepare('SELECT 1 FROM picks WHERE enrollment_id = ?').get(e.id)) throw new UserError(`${name} has already been drafted`)
    const slot = b.sl.list.find((x) => x.team === teamId && x.round === round)
    if (!slot) throw new UserError(`${t.name} have ${b.sl.open[teamId] ?? 0} picks — there's no round ${round} pick`)
    if (b.pk.some((p) => p.slot_key === slot.key)) throw new UserError(`${t.name}' round ${round} pick is already made`)
    const mate = partnerPick(r, b, e, slot), at = Date.now()
    const put = db.prepare('INSERT INTO picks (draft_id, slot_key, n, round, team_id, enrollment_id, at, took_ms, actor, sibling) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, 1)')
    put.run(r.id, slot.key, slot.n, slot.round, slot.team, e.id, at, actor)
    if (mate) {
      put.run(r.id, mate.slot.key, mate.slot.n, mate.slot.round, mate.slot.team, mate.mate.id, at, actor)
      audit(actor, 'sibling_pick', r.season_id, mate.mate.kid_id, { draft: b.d.name, team: t.name, round: mate.slot.round, pick: mate.slot.n, linked: name })
    }
    audit(actor, 'sibling_pick', r.season_id, e.kid_id, { draft: b.d.name, team: t.name, round, pick: slot.n })
    return { message: `${name} is the ${t.name}' round ${round} pick (sibling pick)${mate ? `, and ${mate.mate.name} (linked) is round ${mate.slot.round}` : ''}` }
  })()
  refreshPools(mustDraft(draftId).season_id)
  changed()
  return res
}

/** Removing one of a linked pair removes both, so they stay together. */
export function removePick(draftId: string, slotKey: string, actor: string) {
  const r = mustDraft(draftId)
  if (r.status === 'closed') throw new UserError('Reopen the draft to change picks')
  const p = db.prepare('SELECT * FROM picks WHERE draft_id = ? AND slot_key = ?').get(draftId, slotKey) as PickRow | undefined
  if (!p) throw new UserError('No pick in that slot')
  const mate = linkedTo(p.enrollment_id)
  const both = [p, ...(mate ? picksOf(draftId).filter((x) => x.enrollment_id === mate.id) : [])]
  db.transaction(() => {
    for (const x of both) {
      db.prepare('DELETE FROM picks WHERE draft_id = ? AND slot_key = ?').run(draftId, x.slot_key)
      audit(actor, 'pick_removed', r.season_id, enrollment(x.enrollment_id)?.kid_id ?? null, { draft: r.key, slot: x.slot_key, n: x.n })
    }
    if (!p.sibling) touch(r, { clock_start: Date.now() }) // a sibling pick never ran the clock
  })()
  refreshPools(r.season_id)
  changed()
}
export function undoLast(draftId: string, actor: string) {
  // Sibling picks are set up ahead; undo only walks back picks made at the table.
  const last = db.prepare('SELECT * FROM picks WHERE draft_id = ? AND sibling = 0 ORDER BY at DESC LIMIT 1').get(draftId) as PickRow | undefined
  if (!last) throw new UserError('No picks to undo')
  removePick(draftId, last.slot_key, actor)
}
export function replacePick(draftId: string, slotKey: string, enrollmentId: string, actor: string) {
  db.transaction(() => {
    const r = mustDraft(draftId)
    if (r.status === 'closed') throw new UserError('Reopen the draft to change picks')
    const p = db.prepare('SELECT * FROM picks WHERE draft_id = ? AND slot_key = ?').get(draftId, slotKey) as PickRow | undefined
    if (!p) throw new UserError('No pick in that slot')
    const e = enrollment(enrollmentId)
    if (!e || e.draft_id !== draftId) throw new UserError('Pick a player from this draft\'s pool')
    if (db.prepare('SELECT 1 FROM picks WHERE enrollment_id = ? AND NOT (draft_id = ? AND slot_key = ?)').get(enrollmentId, draftId, slotKey)) throw new UserError('Already drafted')
    // Swapping one half of a linked pair in or out would split them.
    for (const id of new Set([p.enrollment_id, enrollmentId])) {
      const mate = linkedTo(id)
      if (mate && !OUT.includes(mate.status)) throw new UserError(`${kidName(enrollment(id)!.kid_id)} is linked with ${mate.name} — remove the pick and draft them together, or remove the link in Setup`)
    }
    db.prepare('UPDATE picks SET enrollment_id = ?, actor = ? WHERE draft_id = ? AND slot_key = ?').run(enrollmentId, actor, draftId, slotKey)
    audit(actor, 'pick_replaced', r.season_id, e.kid_id, { draft: r.key, slot: slotKey, previous: p.enrollment_id })
  })()
  refreshPools(mustDraft(draftId).season_id)
  changed()
}
export function clearPicks(draftId: string, actor: string) {
  const r = mustDraft(draftId)
  if (r.status === 'closed') throw new UserError('Reopen the draft first')
  // Sibling picks stay: they're arranged before the draft, not part of what's being redone.
  const n = db.prepare('DELETE FROM picks WHERE draft_id = ? AND sibling = 0').run(draftId).changes
  touch(r, { clock_start: null, started_at: null })
  audit(actor, 'picks_cleared', r.season_id, null, { draft: r.key, count: n })
  refreshPools(r.season_id)
  changed()
}
export function startClock(draftId: string, actor: string) {
  const r = mustDraft(draftId), now = Date.now()
  touch(r, { clock_start: now, started_at: r.started_at ?? now })
  audit(actor, 'clock_started', r.season_id, null, { draft: r.key })
  changed()
}

export interface DraftInput { format?: 'standard' | 'blind'; mode?: 'straight' | 'snake'; swap?: [string, string]; nextId?: string | null }
export function saveDraft(seasonId: string, divisionId: string, p: DraftInput, actor: string) {
  const d = division(divisionId)
  if (!d || d.season_id !== seasonId) throw new UserError('Unknown division')
  let r = draftFor(divisionId)
  if (p.nextId && (p.nextId === r?.id || draft(p.nextId)?.season_id !== seasonId)) throw new UserError('Pick another draft in this season to hand off to')
  if (!r) {
    db.prepare('INSERT INTO drafts (id, season_id, division_id, key, format, mode, swap, next_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(`${seasonId}-${d.key}`, seasonId, divisionId, d.key, p.format ?? 'standard', p.mode ?? 'straight', JSON.stringify(p.swap ?? ['', '']), p.nextId ?? null)
    audit(actor, 'draft_added', seasonId, null, { division: d.name, format: p.format ?? 'standard' })
  } else {
    if (p.format && p.format !== r.format && picksOf(r.id).length) throw new UserError('Clear the picks before changing the draft format')
    db.prepare('UPDATE drafts SET format = ?, mode = ?, swap = ?, next_id = ? WHERE id = ?').run(p.format ?? r.format, p.mode ?? r.mode,
      p.swap ? JSON.stringify(p.swap) : r.swap, p.nextId !== undefined ? p.nextId : r.next_id, r.id)
    audit(actor, 'draft_saved', seasonId, null, { division: d.name, ...p })
  }
  r = draftFor(divisionId)!
  refreshPools(seasonId)
  changed()
  return r
}
export function deleteDraft(id: string, actor: string) {
  const r = mustDraft(id)
  if (picksOf(id).length) throw new UserError('This draft has picks — clear them first')
  db.prepare('DELETE FROM drafts WHERE id = ?').run(id)
  audit(actor, 'draft_deleted', r.season_id, null, { draft: r.key })
  refreshPools(r.season_id)
  changed()
}

/**
 * Close a draft. A Minors returner who tried out and wasn't picked goes back to their own Minors
 * team; everyone else still in the pool moves to the next draft (Majors → Minors) — refreshPools does
 * that, since a closed draft is skipped.
 */
export function closeDraft(id: string, actor: string) {
  const r = mustDraft(id)
  if (r.status === 'closed') throw new UserError('Already closed')
  const unpicked = `draft_id = ? AND status NOT IN ('Not returning','Withdrawn') AND id NOT IN (SELECT enrollment_id FROM picks)`
  const left = (db.prepare(`SELECT COUNT(*) n FROM enrollments WHERE ${unpicked}`).get(id) as { n: number }).n
  const back = db.prepare(`UPDATE enrollments SET team_id = returning_team_id, updated_at = datetime('now') WHERE ${unpicked} AND ${TRIED_FROM_TEAM}`).run(id, r.division_id).changes
  db.prepare(`UPDATE drafts SET status = 'closed', closed_at = datetime('now') WHERE id = ?`).run(id)
  refreshPools(r.season_id)
  const next = r.next_id ? draft(r.next_id) : undefined
  audit(actor, 'draft_closed', r.season_id, null, { draft: r.key, undrafted: left, backToTeam: back, movedTo: next?.key ?? null })
  changed()
  return { undrafted: left - back, backToTeam: back, next: next ? division(next.division_id)?.name ?? next.key : null }
}
/** Tried out from a team in their own (other) division — a Minors returner: not drafted, that team is still theirs. */
const TRIED_FROM_TEAM = `tryout = 1 AND returning_team_id IS NOT NULL AND division_id <> ?
  AND returning_team_id IN (SELECT t.id FROM teams t WHERE t.division_id = enrollments.division_id)`
export function reopenDraft(id: string, actor: string) {
  const r = mustDraft(id)
  if (r.status === 'open') throw new UserError('Already open')
  const next = r.next_id ? draft(r.next_id) : undefined
  if (next && picksOf(next.id).length) throw new UserError(`The ${division(next.division_id)?.name} draft has already started — clear its picks before reopening this one`)
  db.prepare(`UPDATE drafts SET status = 'open', closed_at = NULL WHERE id = ?`).run(id)
  // Minors returners sent back to their teams when it closed are in this draft's pool again.
  const g = division(r.division_id)?.group_key
  if (g) db.prepare(`UPDATE enrollments SET team_id = NULL, updated_at = datetime('now') WHERE season_id = ? AND team_id = returning_team_id
    AND id NOT IN (SELECT enrollment_id FROM picks) AND division_id IN (SELECT id FROM divisions WHERE season_id = ? AND group_key = ?) AND ${TRIED_FROM_TEAM}`)
    .run(r.season_id, r.season_id, g, r.division_id)
  refreshPools(r.season_id)
  audit(actor, 'draft_reopened', r.season_id, null, { draft: r.key })
  changed()
}

/**
 * Blind draft: give every kid in the pool without a number a random one,
 * continuing after the highest number already handed out (so a late
 * registration never changes anyone else's number).
 */
export function assignNumbers(id: string, actor: string) {
  const r = mustDraft(id)
  if (r.format !== 'blind') throw new UserError('Numbers are only for blind drafts')
  const pool = db.prepare(`SELECT id FROM enrollments WHERE draft_id = ? AND status NOT IN ('Not returning','Withdrawn')
    AND id NOT IN (SELECT enrollment_id FROM blind_numbers WHERE draft_id = ?)`).all(id, id) as { id: string }[]
  if (!pool.length) throw new UserError('Every kid in the pool already has a number')
  for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [pool[i], pool[j]] = [pool[j]!, pool[i]!] }
  const start = (db.prepare('SELECT COALESCE(MAX(number), 0) m FROM blind_numbers WHERE draft_id = ?').get(id) as { m: number }).m
  const ins = db.prepare('INSERT INTO blind_numbers (draft_id, number, enrollment_id) VALUES (?, ?, ?)')
  db.transaction(() => pool.forEach((p, i) => ins.run(id, start + i + 1, p.id)))()
  audit(actor, 'numbers_assigned', r.season_id, null, { draft: r.key, count: pool.length, from: start + 1 })
  changed()
  return { assigned: pool.length, from: start + 1, to: start + pool.length }
}
/** Start the numbering over (only before the first pick). */
export function clearNumbers(id: string, actor: string) {
  const r = mustDraft(id)
  if (picksOf(id).length) throw new UserError('Picks have been made — numbers can no longer be reshuffled')
  db.prepare('DELETE FROM blind_numbers WHERE draft_id = ?').run(id)
  audit(actor, 'numbers_cleared', r.season_id, null, { draft: r.key })
  changed()
}

export { season }
