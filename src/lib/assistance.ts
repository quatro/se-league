import { db } from '../db.js'
import { ageIn, audit, changed, createKid, kid, mustSeason, UserError } from './league.js'
import { nameKey, normDate, uid } from './text.js'

// Fayette County registration assistance. The city tells the league a player is approved; the league marks
// them here for the season. A returning player is picked from the roster; a new one is added by first and
// last name and birthdate. When a family registers a player whose name and birthdate match, the registration fee is covered and they pay only the fees tagged 'assist-pays'.

/** The tag on a fee that assisted players still pay (the $5 LFUCG fee). */
export const ASSIST_PAYS = 'assist-pays'
export const ASSIST_LABEL = 'Fayette County assistance'

export interface AssistRow { id: string; season_id: string; kid_id: string; approved_at: string; approved_by: string; note: string }

/** Mark a player on this season's roster (or any kid we know) as approved. */
export function approveAssistance(seasonId: string, kidId: string, note: string, actor: string) {
  mustSeason(seasonId)
  const k = kid(kidId)
  if (!k) throw new UserError('Unknown player')
  const had = db.prepare('SELECT 1 FROM assistance WHERE season_id = ? AND kid_id = ?').get(seasonId, kidId)
  if (had) throw new UserError(`${k.name} is already approved for ${seasonId}`)
  db.prepare('INSERT INTO assistance (id, season_id, kid_id, approved_by, note) VALUES (?, ?, ?, ?, ?)').run(uid(), seasonId, kidId, actor, note.trim().slice(0, 500))
  audit(actor, 'assistance_approved', seasonId, kidId, note.trim() ? { note: note.trim() } : '')
  changed()
  return { message: `${k.name} marked as approved for ${ASSIST_LABEL}` }
}

/** A new player the city approved: name and birthdate. They're matched on both when the family registers. */
export function addAssistedPlayer(seasonId: string, first: string, last: string, birthdate: string, note: string, actor: string) {
  mustSeason(seasonId)
  const name = `${first.trim()} ${last.trim()}`.replace(/\s+/g, ' ').trim()
  if (!first.trim() || !last.trim()) throw new UserError('Enter the player’s first and last name')
  const born = normDate(birthdate)
  if (!born) throw new UserError('Enter the player’s birthdate')
  const key = nameKey(name)
  // Already someone we know by this exact name this season or last: they should be picked, not added twice.
  const known = db.prepare(`SELECT k.id, k.name FROM kids k WHERE k.name_key = ? AND EXISTS (SELECT 1 FROM enrollments e WHERE e.kid_id = k.id AND e.season_id = ?)`).get(key, seasonId) as { id: string; name: string } | undefined
  if (known) throw new UserError(`${known.name} is already on the ${seasonId} roster — choose “Returning player” and pick them instead`)
  if (db.prepare(`SELECT 1 FROM assistance a JOIN kids k ON k.id = a.kid_id WHERE a.season_id = ? AND k.name_key = ?`).get(seasonId, key)) throw new UserError(`${name} is already approved for ${seasonId}`)
  // Someone we already know by this name and birthdate (played years ago, say): approve that kid, don't add a twin.
  const k = (db.prepare('SELECT * FROM kids WHERE name_key = ? AND birthdate = ?').get(key, born) as ReturnType<typeof kid>) ?? createKid(name, born)
  db.prepare('INSERT INTO assistance (id, season_id, kid_id, approved_by, note) VALUES (?, ?, ?, ?, ?)').run(uid(), seasonId, k.id, actor, note.trim().slice(0, 500))
  audit(actor, 'assistance_approved', seasonId, k.id, { new_player: true, ...(note.trim() ? { note: note.trim() } : {}) })
  changed()
  return { message: `${name} added — when their family registers them, they’ll pay only the LFUCG fee` }
}

export function removeAssistance(seasonId: string, kidId: string, actor: string) {
  const k = kid(kidId)
  const n = db.prepare('DELETE FROM assistance WHERE season_id = ? AND kid_id = ?').run(seasonId, kidId).changes
  if (!n) throw new UserError('That player isn’t marked as approved')
  audit(actor, 'assistance_removed', seasonId, kidId, '')
  changed()
  return { message: `${k?.name ?? 'Player'} is no longer marked as approved. A registration already made keeps what it paid.` }
}

/**
 * The approved player this registration is for, if any: the returning player the family confirmed, else an
 * approved kid with this exact name whose birthdate matches (or who has none on file yet: a new player added by name).
 */
export function assistedKid(seasonId: string | null, first: string, last: string, dob: string, confirmedKidId?: string | null): string | null {
  if (!seasonId) return null
  if (confirmedKidId && confirmedKidId !== 'new' && db.prepare('SELECT 1 FROM assistance WHERE season_id = ? AND kid_id = ?').get(seasonId, confirmedKidId)) return confirmedKidId
  const key = nameKey(`${first} ${last}`), born = normDate(dob)
  if (!key || !born) return null
  const rows = db.prepare(`SELECT k.id, k.birthdate FROM assistance a JOIN kids k ON k.id = a.kid_id WHERE a.season_id = ? AND k.name_key = ?`).all(seasonId, key) as { id: string; birthdate: string | null }[]
  // A family that said "not the returning player" isn't matched to that returner by name.
  const ok = rows.filter((r) => (r.birthdate ? r.birthdate === born : true) && r.id !== confirmedKidId)
  return ok.find((r) => r.birthdate === born)?.id ?? (ok.length === 1 ? ok[0]!.id : null)
}

/** The season's approved players and where each stands: registered (and what they paid), or not yet. */
export function assistanceList(seasonId: string) {
  const s = mustSeason(seasonId)
  const rows = db.prepare(`SELECT a.*, k.name, k.birthdate, e.status, e.returner, e.age, d.name AS division, t.name AS team
    FROM assistance a JOIN kids k ON k.id = a.kid_id LEFT JOIN enrollments e ON e.kid_id = a.kid_id AND e.season_id = a.season_id
    LEFT JOIN divisions d ON d.id = e.division_id LEFT JOIN teams t ON t.id = e.team_id WHERE a.season_id = ? ORDER BY k.name`).all(seasonId) as (AssistRow & { name: string; birthdate: string | null; status: string | null; returner: number | null; age: number | null; division: string | null; team: string | null })[]
  const reg = db.prepare(`SELECT op.id, op.order_id, op.assisted, o.status, o.created_at, o.total_cents FROM order_players op JOIN orders o ON o.id = op.order_id JOIN campaigns c ON c.id = o.campaign_id
    WHERE op.kid_id = ? AND c.season_id = ? AND o.status IN ('paid','waitlisted') AND op.status <> 'cancelled' ORDER BY o.created_at DESC LIMIT 1`)
  const contact = db.prepare('SELECT name, email, phone FROM contacts WHERE kid_id = ? ORDER BY created_at LIMIT 1')
  return rows.map((r) => {
    const o = reg.get(r.kid_id, seasonId) as { id: string; order_id: string; assisted: number; status: string; created_at: string; total_cents: number } | undefined
    const paid = o ? (db.prepare('SELECT COALESCE(SUM(unit_cents * qty), 0) s FROM order_lines WHERE order_player_id = ?').get(o.id) as { s: number }).s : 0
    return {
      kid_id: r.kid_id, name: r.name, age: ageIn(s, r.birthdate, r.age), birthdate: r.birthdate, returning: !!r.returner, division: r.division, team: r.team, status: r.status,
      approved_at: r.approved_at, approved_by: r.approved_by, note: r.note, contact: contact.get(r.kid_id) ?? null,
      registration: o ? { order_id: o.order_id, at: o.created_at, assisted: !!o.assisted, cents: paid } : null,
    }
  })
}
