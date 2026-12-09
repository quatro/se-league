// Schedule: which days and time slots each division plays on, on which field.
// A plan belongs to one division in one season. Its slots are game times not yet
// tied to two teams; they are numbered in date order against the season's total
// (teams × games per team ÷ 2 league games, plus a single-elimination playoff).
// Fields and cages are league-wide resources shared by every division's plan.
import { db } from '../db.js'
import { audit, changed, UserError } from './league.js'
import { uid } from './text.js'

export type SlotKind = 'league' | 'r16' | 'qf' | 'sf' | 'final'
export type DayKind = 'off' | 'rain' | 'note'
export const KIND_LABEL: Record<SlotKind, string> = { league: 'League', r16: 'Round of 16', qf: 'Quarterfinal', sf: 'Semifinal', final: 'Final' }

/** Standard time slots: two on a weeknight, four on Saturday, three on Sunday (nothing before 1pm). */
export const TIMES = {
  weeknight: [['17:30', '19:30'], ['19:45', '21:45']],
  weekend: [['10:00', '12:00'], ['12:00', '14:00'], ['14:00', '16:00'], ['16:00', '18:00']],
  sunday: [['13:00', '15:00'], ['15:00', '17:00'], ['17:00', '19:00']],
} as const
export type Times = { weeknight: readonly (readonly [string, string])[]; weekend: readonly (readonly [string, string])[]; sunday: readonly (readonly [string, string])[] }
export const timesFor = (date: string, t: Times = TIMES) => (dow(date) === 0 ? t.sunday : isWeekend(date) ? t.weekend : t.weeknight)
type Pairs = [string, string][]
/** A division's own times, stored on the plan as {weeknight, weekend, sunday} (an older plan may hold a bare weeknight list). */
function ownTimes(p: Pick<Plan, 'weeknight'>): Partial<Record<keyof Times, Pairs>> {
  try {
    const v = p.weeknight ? JSON.parse(p.weeknight) : null
    return Array.isArray(v) ? { weeknight: v } : v && typeof v === 'object' ? v : {}
  } catch { return {} }
}
/** The standard times for one division: its own where set (Rookie weeknights 6:00 and 7:30; T-Ball every 1h15), else the league's. */
export function planTimes(p: Pick<Plan, 'weeknight'>): Times {
  const o = ownTimes(p)
  return { weeknight: o.weeknight?.length ? o.weeknight : TIMES.weeknight, weekend: o.weekend?.length ? o.weekend : TIMES.weekend, sunday: o.sunday?.length ? o.sunday : TIMES.sunday }
}
const dow = (date: string) => new Date(`${date}T12:00:00Z`).getUTCDay()
const isWeekend = (date: string) => dow(date) === 0 || dow(date) === 6

export interface Resource { id: string; name: string; kind: 'field' | 'cage'; sort: number }
export interface Plan { id: string; season_id: string; division_id: string; games_per_team: number; playoff_teams: number; resource_id: string; notes: string; weeknight: string }
export interface Slot { id: string; plan_id: string; resource_id: string; date: string; start: string; end: string; kind: SlotKind; note: string }
export interface Day { plan_id: string; date: string; kind: DayKind; label: string }

const DATE = /^\d{4}-\d{2}-\d{2}$/, TIME = /^([01]\d|2[0-3]):[0-5]\d$/
const checkDate = (d: string) => { if (!DATE.test(d) || Number.isNaN(Date.parse(`${d}T12:00:00Z`))) throw new UserError(`Not a date: ${d}`) }
const checkTime = (s: string, e: string) => {
  if (!TIME.test(s) || !TIME.test(e)) throw new UserError('Times are HH:MM')
  if (e <= s) throw new UserError('A slot has to end after it starts')
}

export const resources = () => db.prepare('SELECT id, name, kind, sort FROM sched_resources ORDER BY sort, name').all() as Resource[]
const resource = (id: string) => db.prepare('SELECT * FROM sched_resources WHERE id = ?').get(id) as Resource | undefined
export function saveResource(r: { id?: string; name: string; kind: 'field' | 'cage' }, actor: string) {
  const name = r.name.trim()
  if (!name) throw new UserError('Give it a name')
  if (r.id) {
    if (!resource(r.id)) throw new UserError('Unknown field')
    db.prepare('UPDATE sched_resources SET name = ?, kind = ? WHERE id = ?').run(name, r.kind, r.id)
  } else {
    const sort = (db.prepare('SELECT COALESCE(MAX(sort), 0) + 1 AS n FROM sched_resources').get() as { n: number }).n
    db.prepare('INSERT INTO sched_resources (id, name, kind, sort) VALUES (?, ?, ?, ?)').run(uid(), name, r.kind, sort)
  }
  audit(actor, 'schedule_resource_saved', null, null, { name, kind: r.kind })
  changed()
}

const plan = (id: string) => {
  const p = db.prepare('SELECT * FROM sched_plans WHERE id = ?').get(id) as Plan | undefined
  if (!p) throw new UserError('Unknown schedule')
  return p
}
const division = (id: string) => db.prepare('SELECT id, season_id, name, teams FROM divisions WHERE id = ?').get(id) as { id: string; season_id: string; name: string; teams: number } | undefined

/** Single elimination: how many games each round needs for this many playoff teams. */
export function playoffGames(teams: number): Record<Exclude<SlotKind, 'league'>, number> {
  // Single elimination; when the field isn't a power of two, the top seeds get first-round byes
  // (6 teams: seeds 1–2 sit out, 2 quarterfinals, 2 semifinals, a final).
  const n = Math.min(16, Math.max(0, Math.floor(teams)))
  return {
    r16: n > 8 ? n - 8 : 0,
    qf: n >= 8 ? 4 : n > 4 ? n - 4 : 0,
    sf: n >= 4 ? 2 : n > 2 ? n - 2 : 0,
    final: n >= 2 ? 1 : 0,
  }
}
export function targets(p: Pick<Plan, 'games_per_team' | 'playoff_teams'>, teams: number) {
  const league = Math.ceil((teams * p.games_per_team) / 2)
  const po = playoffGames(p.playoff_teams)
  const playoffs = po.r16 + po.qf + po.sf + po.final
  return { league, ...po, playoffs, total: league + playoffs }
}

/** Every division in the season, with its schedule if it has one. */
export function scheduleIndex(seasonId: string) {
  const divs = db.prepare('SELECT id, key, name, teams FROM divisions WHERE season_id = ? ORDER BY sort, name').all(seasonId) as { id: string; key: string; name: string; teams: number }[]
  const plans = db.prepare(`SELECT p.*, (SELECT COUNT(*) FROM sched_slots s WHERE s.plan_id = p.id) AS slots FROM sched_plans p WHERE p.season_id = ?`).all(seasonId) as (Plan & { slots: number })[]
  return {
    divisions: divs.map((d) => {
      const p = plans.find((x) => x.division_id === d.id)
      return { ...d, plan: p ? { id: p.id, slots: p.slots, total: targets(p, d.teams).total } : null }
    }),
    resources: resources(),
    times: TIMES,
  }
}

/** Every division's games for the season in one list — the all-fields weekly plan. */
export function seasonGames(seasonId: string) {
  const divs = db.prepare('SELECT id, key, name, teams, sort FROM divisions WHERE season_id = ? ORDER BY sort, name').all(seasonId) as { id: string; key: string; name: string; teams: number; sort: number }[]
  const plans = db.prepare('SELECT id, division_id, weeknight FROM sched_plans WHERE season_id = ?').all(seasonId) as { id: string; division_id: string; weeknight: string }[]
  const byPlan = new Map(plans.map((p) => [p.id, p.division_id]))
  const slots = db.prepare(`SELECT s.plan_id, s.resource_id, s.date, s.start, s.end, s.kind FROM sched_slots s JOIN sched_plans p ON p.id = s.plan_id
    WHERE p.season_id = ? ORDER BY s.date, s.start`).all(seasonId) as Omit<Slot, 'id' | 'note'>[]
  const days = db.prepare(`SELECT d.plan_id, d.date, d.kind, d.label FROM sched_days d JOIN sched_plans p ON p.id = d.plan_id WHERE p.season_id = ? ORDER BY d.date`).all(seasonId) as (Day & { plan_id: string })[]
  return {
    divisions: divs.map((d) => ({ ...d, scheduled: plans.some((p) => p.division_id === d.id) })),
    fields: resources().filter((r) => r.kind === 'field'),
    games: slots.map(({ plan_id, ...s }) => ({ ...s, division_id: byPlan.get(plan_id)! })),
    days: days.map(({ plan_id, ...d }) => ({ ...d, division_id: byPlan.get(plan_id)! })),
  }
}

export function createPlan(seasonId: string, divisionId: string, o: { games_per_team: number; playoff_teams: number; resource_id: string }, actor: string) {
  const d = division(divisionId)
  if (!d || d.season_id !== seasonId) throw new UserError('Unknown division')
  if (db.prepare('SELECT 1 FROM sched_plans WHERE division_id = ?').get(divisionId)) throw new UserError(`${d.name} already has a schedule`)
  if (!resource(o.resource_id)) throw new UserError('Unknown field')
  const id = uid()
  db.prepare('INSERT INTO sched_plans (id, season_id, division_id, games_per_team, playoff_teams, resource_id) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, seasonId, divisionId, o.games_per_team, o.playoff_teams, o.resource_id)
  audit(actor, 'schedule_created', seasonId, null, { division: d.name, games_per_team: o.games_per_team, playoff_teams: o.playoff_teams })
  changed()
  return { id }
}

export function updatePlan(id: string, o: { games_per_team?: number; playoff_teams?: number; resource_id?: string; notes?: string; weeknight?: Pairs; weekend?: Pairs; sunday?: Pairs }, actor: string) {
  const p = plan(id)
  if (o.resource_id && !resource(o.resource_id)) throw new UserError('Unknown field')
  const { weeknight, weekend, sunday, ...rest } = o
  for (const list of [weeknight, weekend, sunday]) for (const [s, e] of list ?? []) checkTime(s, e)
  const n = { ...p, ...Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)) } as Plan
  if (weeknight || weekend || sunday) {
    const t = ownTimes(p)
    for (const [k, v] of [['weeknight', weeknight], ['weekend', weekend], ['sunday', sunday]] as const) if (v !== undefined) t[k] = [...v].sort((a, b) => a[0].localeCompare(b[0]))
    n.weeknight = Object.values(t).some((v) => v?.length) ? JSON.stringify(t) : ''
  }
  db.prepare('UPDATE sched_plans SET games_per_team = ?, playoff_teams = ?, resource_id = ?, notes = ?, weeknight = ? WHERE id = ?')
    .run(n.games_per_team, n.playoff_teams, n.resource_id, n.notes, n.weeknight, id)
  audit(actor, 'schedule_updated', p.season_id, null, { division: division(p.division_id)?.name, ...o })
  changed()
}

export function deletePlan(id: string, actor: string) {
  const p = plan(id)
  db.prepare('DELETE FROM sched_plans WHERE id = ?').run(id)
  audit(actor, 'schedule_deleted', p.season_id, null, { division: division(p.division_id)?.name })
  changed()
}

/** Slots on the same field whose times overlap — across every division's plan in the season. */
function clashes(seasonId: string) {
  const rows = db.prepare(`SELECT s.id, s.resource_id, s.date, s.start, s.end, d.name AS division
    FROM sched_slots s JOIN sched_plans p ON p.id = s.plan_id JOIN divisions d ON d.id = p.division_id
    WHERE p.season_id = ? ORDER BY s.resource_id, s.date, s.start`).all(seasonId) as { id: string; resource_id: string; date: string; start: string; end: string; division: string }[]
  const out = new Map<string, string>()
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const a = rows[i]!, b = rows[j]!
      if (b.resource_id !== a.resource_id || b.date !== a.date) break
      if (b.start < a.end) {
        out.set(a.id, `Same field and time as a ${b.division} game`)
        out.set(b.id, `Same field and time as a ${a.division} game`)
      }
    }
  }
  return out
}

/** The whole schedule for one division, numbered in date order. */
export function schedulePlan(id: string) {
  const p = plan(id)
  const d = division(p.division_id)!
  const t = targets(p, d.teams)
  const slots = db.prepare(`SELECT s.* FROM sched_slots s LEFT JOIN sched_resources r ON r.id = s.resource_id
    WHERE s.plan_id = ? ORDER BY s.date, s.start, r.sort, s.id`).all(id) as Slot[]
  const days = db.prepare('SELECT * FROM sched_days WHERE plan_id = ? ORDER BY date').all(id) as Day[]
  const off = new Map(days.filter((x) => x.kind === 'off').map((x) => [x.date, x.label]))
  const clash = clashes(p.season_id)
  const perKind: Record<SlotKind, number> = { league: 0, r16: 0, qf: 0, sf: 0, final: 0 }
  const half = Math.max(1, d.teams / 2)
  const numbered = slots.map((s, i) => {
    const k = ++perKind[s.kind]
    const issues: string[] = []
    if (clash.has(s.id)) issues.push(clash.get(s.id)!)
    if (off.has(s.date)) issues.push(`On a day off (${off.get(s.date) || 'no games'})`)
    if (k > (t[s.kind] ?? 0)) issues.push(`More ${KIND_LABEL[s.kind].toLowerCase()} games than needed (${t[s.kind]})`)
    return {
      ...s, n: i + 1, k,
      // League games played by every team once this slot is done (a "round" is teams ÷ 2 games).
      per_team: s.kind === 'league' ? Math.floor(k / half) : null,
      issues,
    }
  })
  const league = numbered.filter((s) => s.kind === 'league')
  // Weekends (Sat + Sun) between Opening Day and the final with no games for this division —
  // open for travel tournaments. A Friday game is noted, since tournaments often start Friday.
  const openWeekends: { sat: string; sun: string; label: string; friday_games: number }[] = []
  const has = new Set(numbered.map((s) => s.date))
  const lastDate = numbered.at(-1)?.date
  if (numbered[0] && lastDate) {
    const shift = (d: string, n: number) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10) }
    let sat = shift(numbered[0].date, (6 - dow(numbered[0].date) + 7) % 7)
    for (; sat <= lastDate; sat = shift(sat, 7)) {
      const sun = shift(sat, 1), fri = shift(sat, -1)
      if (has.has(sat) || has.has(sun)) continue
      const lab = days.find((x) => x.date === sat && x.label)?.label ?? days.find((x) => x.date === sun && x.label)?.label ?? ''
      openWeekends.push({ sat, sun, label: lab, friday_games: numbered.filter((x) => x.date === fri).length })
    }
  }
  const last = (k: SlotKind) => numbered.filter((s) => s.kind === k).at(-1)?.date ?? null
  return {
    plan: { ...p, division: d.name, teams: d.teams },
    targets: t,
    counts: perKind,
    slots: numbered,
    days,
    resources: resources(),
    times: planTimes(p),
    summary: {
      first: numbered[0]?.date ?? null,
      league_ends: league.at(-1)?.date ?? null,
      // When the target's last league game lands, if there are extras beyond it.
      league_done: league[t.league - 1]?.date ?? null,
      final: last('final'),
      issues: numbered.filter((s) => s.issues.length).length,
    },
    open_weekends: openWeekends,
  }
}

function slotRow(id: string) {
  const s = db.prepare('SELECT * FROM sched_slots WHERE id = ?').get(id) as Slot | undefined
  if (!s) throw new UserError('That game slot is gone — refresh')
  return s
}
const taken = (resourceId: string, date: string, except: string[] = []) =>
  (db.prepare('SELECT id, start, end FROM sched_slots WHERE resource_id = ? AND date = ?').all(resourceId, date) as { id: string; start: string; end: string }[])
    .filter((x) => !except.includes(x.id))
/** The first standard time on that day the field is free, or null if every one is used. */
export function firstFree(resourceId: string, date: string, except: string[] = [], t: Times = TIMES) {
  const busy = taken(resourceId, date, except)
  return timesFor(date, t).find(([s, e]) => !busy.some((b) => s < b.end && b.start < e)) ?? null
}

export function saveSlot(planId: string, o: { id?: string; date: string; start?: string; end?: string; resource_id?: string; kind?: SlotKind; note?: string }, actor: string) {
  const p = plan(planId)
  checkDate(o.date)
  const resourceId = o.resource_id || p.resource_id
  if (!resource(resourceId)) throw new UserError('Unknown field')
  let start = o.start, end = o.end
  if (!start || !end) {
    const f = firstFree(resourceId, o.date, o.id ? [o.id] : [], planTimes(p))
    if (!f) throw new UserError(`Every standard time on ${fmt(o.date)} is already used — pick a time`)
    ;[start, end] = f
  }
  checkTime(start, end)
  if (o.id) {
    const s = slotRow(o.id)
    if (s.plan_id !== planId) throw new UserError('That slot belongs to another schedule')
    db.prepare('UPDATE sched_slots SET date = ?, start = ?, end = ?, resource_id = ?, kind = ?, note = ? WHERE id = ?')
      .run(o.date, start, end, resourceId, o.kind ?? s.kind, o.note ?? s.note, o.id)
    audit(actor, 'schedule_slot_moved', p.season_id, null, { from: `${s.date} ${s.start}`, to: `${o.date} ${start}` })
    changed()
    return { id: o.id }
  }
  const id = uid()
  db.prepare('INSERT INTO sched_slots (id, plan_id, resource_id, date, start, end, kind, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, planId, resourceId, o.date, start, end, o.kind ?? 'league', o.note ?? '')
  audit(actor, 'schedule_slot_added', p.season_id, null, { date: o.date, start, kind: o.kind ?? 'league' })
  changed()
  return { id }
}

/** Add up to `count` games on one day, in its free standard times. */
export function fillDay(planId: string, date: string, count: number, kind: SlotKind, actor: string) {
  const p = plan(planId)
  checkDate(date)
  let added = 0
  db.transaction(() => {
    for (let i = 0; i < count; i++) {
      const f = firstFree(p.resource_id, date, [], planTimes(p))
      if (!f) break
      db.prepare('INSERT INTO sched_slots (id, plan_id, resource_id, date, start, end, kind) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(uid(), planId, p.resource_id, date, f[0], f[1], kind)
      added++
    }
  })()
  if (!added) throw new UserError(`Every standard time on ${fmt(date)} is already used`)
  audit(actor, 'schedule_slots_added', p.season_id, null, { date, games: added, kind })
  changed()
  return { added, message: added < count ? `Added ${added} — the other times that day are taken` : undefined }
}

/** Two slots trade places (date, time and field). */
export function swapSlots(a: string, b: string, actor: string) {
  const x = slotRow(a), y = slotRow(b)
  if (x.plan_id !== y.plan_id) throw new UserError('Those are in different schedules')
  db.transaction(() => {
    const u = db.prepare('UPDATE sched_slots SET date = ?, start = ?, end = ?, resource_id = ? WHERE id = ?')
    u.run(y.date, y.start, y.end, y.resource_id, x.id)
    u.run(x.date, x.start, x.end, x.resource_id, y.id)
  })()
  audit(actor, 'schedule_slots_swapped', plan(x.plan_id).season_id, null, { a: `${x.date} ${x.start}`, b: `${y.date} ${y.start}` })
  changed()
}

export function deleteSlot(id: string, actor: string) {
  const s = slotRow(id)
  db.prepare('DELETE FROM sched_slots WHERE id = ?').run(id)
  audit(actor, 'schedule_slot_removed', plan(s.plan_id).season_id, null, { date: s.date, start: s.start, kind: s.kind })
  changed()
}

/** Remove every slot on a day — e.g. after marking it a day off. */
export function clearDay(planId: string, date: string, actor: string) {
  const p = plan(planId)
  const n = db.prepare('DELETE FROM sched_slots WHERE plan_id = ? AND date = ?').run(planId, date).changes
  audit(actor, 'schedule_day_cleared', p.season_id, null, { date, games: n })
  changed()
  return { removed: n }
}

/** Mark a day off (no games), a rain date, or just a note. kind null clears it. */
export function setDay(planId: string, date: string, kind: DayKind | null, label: string, actor: string) {
  const p = plan(planId)
  checkDate(date)
  if (!kind) db.prepare('DELETE FROM sched_days WHERE plan_id = ? AND date = ?').run(planId, date)
  else db.prepare(`INSERT INTO sched_days (plan_id, date, kind, label) VALUES (?, ?, ?, ?)
    ON CONFLICT (plan_id, date) DO UPDATE SET kind = excluded.kind, label = excluded.label`).run(planId, date, kind, label.trim())
  audit(actor, 'schedule_day_set', p.season_id, null, { date, kind: kind ?? 'cleared', label })
  changed()
}

export function scheduleCsv(id: string) {
  const s = schedulePlan(id)
  const res = new Map(s.resources.map((r) => [r.id, r.name]))
  const total = s.targets.total
  return [
    ['Game #', 'Of', 'Type', 'Date', 'Day', 'Start', 'End', 'Field', 'League game', 'Each team has played', 'Note'],
    ...s.slots.map((x) => [x.n, total, x.kind === 'league' ? 'League' : `${KIND_LABEL[x.kind]} ${x.k}`, x.date,
      new Date(`${x.date}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' }),
      x.start, x.end, res.get(x.resource_id) ?? '', x.kind === 'league' ? `${x.k} of ${s.targets.league}` : '', x.per_team ?? '', x.note]),
  ]
}

const fmt = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })

/**
 * The season at a glance, one row per division: teams, games per team, first and last games, playoffs,
 * Sunday games, and whether every team plays on the league's big days (days noted "Opening Day" or
 * "Super Saturday" on any division's schedule; a Saturday's following Sunday counts as the same weekend).
 */
/**
 * When a division's games start and finish, by kind of day (weeknights, Saturdays, Sundays), leaving out the
 * big weekends. "Usual" start times are the ones most games use; anything else is an edge case, and so is a
 * game that finishes after the usual last game does. The big weekends get each day's first start and last finish.
 */
type TimedSlot = Pick<Slot, 'date' | 'start' | 'end' | 'resource_id' | 'kind' | 'note'>
const mostCommon = (xs: string[], late = false) => {
  const t = new Map<string, number>(); for (const x of xs) t.set(x, (t.get(x) ?? 0) + 1)
  return [...t].sort((a, b) => b[1] - a[1] || (late ? b[0].localeCompare(a[0]) : a[0].localeCompare(b[0])))[0]?.[0] ?? null
}
function gameTimes(slots: TimedSlot[], bigDates: Map<string, string>) {
  const kindOf = (date: string) => { const w = dow(date); return w === 0 ? 'sunday' : w === 6 ? 'saturday' : 'weeknight' }
  const window = (xs: TimedSlot[]) => ({ games: xs.length, first: xs.map((x) => x.start).sort()[0]!, last_end: xs.map((x) => x.end).sort().at(-1)!, fields: [...new Set(xs.map((x) => x.resource_id))] })
  const league = slots.filter((x) => x.kind === 'league' && !bigDates.has(x.date))
  const groups = (['weeknight', 'saturday', 'sunday'] as const).map((key) => {
    const xs = league.filter((x) => kindOf(x.date) === key)
    const dates = [...new Set(xs.map((x) => x.date))]
    const days = dates.map((d) => window(xs.filter((x) => x.date === d)))
    // The usual day: the most common first start and the most common last finish across these days.
    // (a start time counts as regular when it's used often: twice or more, and by a sixth of the games)
    const tally = new Map<string, number>(); for (const x of xs) tally.set(x.start, (tally.get(x.start) ?? 0) + 1)
    const starts = [...tally].map(([t, n]) => ({ t, n })).sort((a, b) => a.t.localeCompare(b.t))
    const first = starts.find((x) => x.n >= 2 && x.n >= xs.length / 6)?.t ?? mostCommon(days.map((d) => d.first)), done = mostCommon(days.map((d) => d.last_end))
    // Edge cases: earlier than the usual first start, later than the usual finish, or a one-off start time.
    const edges = xs.map((x) => ({ x, why: first && x.start < first ? 'early' : done && x.end > done ? 'late' : (tally.get(x.start) ?? 0) < 2 && xs.length > 4 ? 'odd' : '' }))
      .filter((e) => e.why).map(({ x, why }) => ({ date: x.date, start: x.start, end: x.end, resource_id: x.resource_id, note: x.note, why }))
    return { key, games: xs.length, days: dates.length, first, done, starts: starts.filter((x) => x.n >= 2).map((x) => x.t), edges }
  })
  const special = (pick: (x: TimedSlot) => boolean) => [...new Set(slots.filter(pick).map((x) => x.date))].sort()
    .map((date) => ({ date, ...window(slots.filter((x) => x.date === date)) }))
  return {
    groups,
    big: special((x) => bigDates.has(x.date)).map((d) => ({ ...d, key: bigDates.get(d.date)! })),
    playoffs: special((x) => x.kind !== 'league' && !bigDates.has(x.date)),
  }
}

export function seasonSummary(seasonId: string) {
  const divs = db.prepare('SELECT id, key, name, teams, sort FROM divisions WHERE season_id = ? ORDER BY sort, name').all(seasonId) as { id: string; key: string; name: string; teams: number; sort: number }[]
  const plans = db.prepare('SELECT * FROM sched_plans WHERE season_id = ?').all(seasonId) as Plan[]
  const notes = db.prepare(`SELECT DISTINCT d.date, d.label FROM sched_days d JOIN sched_plans p ON p.id = d.plan_id WHERE p.season_id = ? AND d.kind = 'note'`).all(seasonId) as { date: string; label: string }[]
  const big: { key: string; label: string; date: string }[] = []
  for (const [key, label, re] of [['opening', 'Opening Day', /opening day/i], ['super', 'Super Saturday', /super saturday/i]] as const) {
    const ds = notes.filter((n) => re.test(n.label)).map((n) => n.date).sort()
    if (ds[0]) big.push({ key, label, date: ds.find((x) => dow(x) === 6) ?? ds[0] })
  }
  const nextDay = (d: string) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + 1); return x.toISOString().slice(0, 10) }
  // Opening Day and Super Saturday weekends (Saturday + the Sunday after) are packed on purpose: reported on their own.
  const bigDates = new Map(big.flatMap((b) => [[b.date, b.key], [nextDay(b.date), b.key]] as [string, string][]))
  const rows = divs.map((d) => {
    const p = plans.find((x) => x.division_id === d.id)
    if (!p) return { id: d.id, name: d.name, teams: d.teams, scheduled: false as const }
    const s = schedulePlan(p.id)
    const league = s.slots.filter((x) => x.kind === 'league'), po = s.slots.filter((x) => x.kind !== 'league')
    // League games shared out: every team gets `base`, and `extra` teams get one more.
    const teamGames = league.length * 2, base = d.teams ? Math.floor(teamGames / d.teams) : 0, extra = d.teams ? teamGames - base * d.teams : 0
    const sundays = s.slots.filter((x) => dow(x.date) === 0)
    const days = big.map((b) => {
      const sat = s.slots.filter((x) => x.date === b.date).length, sun = s.slots.filter((x) => x.date === nextDay(b.date)).length
      return { key: b.key, sat, sun, need: Math.ceil(d.teams / 2), all: sat + sun >= Math.ceil(d.teams / 2) }
    })
    return {
      id: d.id, name: d.name, teams: d.teams, scheduled: true as const, games_per_team: p.games_per_team,
      league: league.length, league_target: s.targets.league, per_team: { base, extra },
      first: league[0]?.date ?? s.slots[0]?.date ?? null, last_league: league.at(-1)?.date ?? null,
      playoff_teams: p.playoff_teams, playoff_games: po.length, playoff_target: s.targets.playoffs, playoffs_start: po[0]?.date ?? null, final: s.summary.final,
      sundays: { games: sundays.length, league: sundays.filter((x) => x.kind === 'league').length, playoff: sundays.filter((x) => x.kind !== 'league').length, dates: [...new Set(sundays.map((x) => x.date))] },
      days, issues: s.summary.issues, times: gameTimes(s.slots, bigDates),
    }
  })
  return { season: seasonId, big_days: big, divisions: rows, fields: Object.fromEntries(resources().map((r) => [r.id, r.name])) }
}
