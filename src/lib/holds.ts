import { config } from '../config.js'
import { db } from '../db.js'
import { mustCampaign, order } from './campaigns.js'
import { audit, changed, enrollment, updateEnrollment, UserError } from './league.js'
import { mailConfigured } from './mailer.js'
import { sendOrderEmail } from './maillog.js'
import { addDays, installmentsFor, logContact, niceDate, today, type Installment } from './plans.js'
import { modeOf, refundPayment, stripeConfigured } from './stripe.js'

// The league's own waitlist for players who already paid. New players register and pay like everyone
// else; once the league knows how many returners are coming back it may put some of them on hold:
//   hold    → the player is on the waitlist; their family's plan payments stop (plans.ts skips the order)
//   accept  → they're in; the plan picks back up (anything that came due while waiting moves a few days out)
//   decline → not placed: everything paid toward them is refunded in full and the family is told
// Each step emails the family, and the email is kept with the registration.

interface Player { id: string; order_id: string; first_name: string; last_name: string; status: string; offering_id: string; enrollment_id: string | null; kid_id: string | null; charge_id: string | null; league_hold: string; refunded_cents: number; prior_match: string; held_seat: number }
interface Guardian { firstName?: string; lastName?: string; email?: string }

const J = <T>(s: string, d: T): T => { try { return JSON.parse(s) as T } catch { return d } }
const money = (c: number) => `$${(c / 100).toFixed(c % 100 ? 2 : 0)}`
const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!))
const isOpen = (i: Installment) => i.status === 'due' || i.status === 'failed'

function player(id: string): Player {
  const p = db.prepare('SELECT * FROM order_players WHERE id = ?').get(id) as Player | undefined
  if (!p) throw new UserError('Unknown player')
  return p
}
const programOf = (p: Player) => (db.prepare('SELECT name FROM offerings WHERE id = ?').get(p.offering_id) as { name: string } | undefined)?.name ?? 'the league'
const fee = (opId: string) => (db.prepare('SELECT COALESCE(SUM(unit_cents * qty), 0) s FROM order_lines WHERE order_player_id = ? AND charged = 1').get(opId) as { s: number }).s
/** Players on the order who are (still) paying for a spot. */
const payingOn = (orderId: string) => db.prepare(`SELECT * FROM order_players WHERE order_id = ? AND status = 'registered'`).all(orderId) as Player[]

/** This player's share of a family plan (by what each player's spot costs). */
function share(p: Player): number {
  const all = payingOn(p.order_id).reduce((a, x) => a + fee(x.id), 0)
  return all ? fee(p.id) / all : 1
}

/** What's been paid toward this player so far (their part of a plan, or their charges). */
export function paidFor(p: Player): { cents: number; plan: boolean } {
  const o = order(p.order_id)!
  if ((o as { plan?: number }).plan) {
    const paid = installmentsFor(o.id).filter((i) => i.status === 'paid').reduce((a, i) => a + i.amount_cents, 0)
    return { cents: Math.round(paid * share(p)), plan: true }
  }
  return { cents: fee(p.id), plan: false }
}

function setLeagueStatus(p: Player, status: 'Registered' | 'Waitlist' | 'Withdrawn', actor: string) {
  if (p.enrollment_id && enrollment(p.enrollment_id)) {
    try { updateEnrollment(p.enrollment_id, { status }, actor) } catch (e) { if (!(e instanceof UserError)) throw e }
  }
}

// ---------- emails ----------
function mail(o: { id: string; guardian: string }, subject: string, paras: string[], list: string[] = []) {
  const g = J<Guardian>(o.guardian, {})
  const hi = `Hi ${g.firstName || 'there'},`
  const body = paras.filter(Boolean)
  const text = [hi, ...body, ...(list.length ? [list.map((l) => `  ${l}`).join('\n')] : []), 'Questions? Just reply to this email.', config.leagueName].join('\n\n')
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#14213D;max-width:560px">
<p>${esc(hi)}</p>${body.map((x) => `<p>${esc(x)}</p>`).join('')}
${list.length ? `<table style="border-collapse:collapse;font-size:14px;margin:0 0 14px">${list.map((l) => `<tr><td style="padding:2px 0">${esc(l)}</td></tr>`).join('')}</table>` : ''}
<p style="color:#5d6577;font-size:13px">Questions? Just reply to this email.</p><p>${esc(config.leagueName)}</p></div>`
  return { to: g.email ?? '', subject, text, html }
}
async function tell(orderId: string, kind: string, actor: string, m: ReturnType<typeof mail>): Promise<boolean> {
  if (!mailConfigured() || !m.to) return false
  return (await sendOrderEmail(orderId, kind, actor, m)).ok
}
const remaining = (orderId: string) => installmentsFor(orderId).filter(isOpen).map((i) => `${niceDate(i.due_date)} — ${money(i.amount_cents)}`)

// ---------- the three steps ----------
/** A checkout that was started but never paid isn't a registration: don't accept, refund or email on it. */
function mustHavePaid(p: Player) {
  if (p.status === 'pending') throw new UserError(`This is an unfinished checkout for ${p.first_name} — nothing was paid on it. Look for their paid registration instead.`)
}
/** Put a paid player on the league's waitlist: their family's plan payments stop until they're accepted. */
export async function holdPlayer(opId: string, actor: string) {
  const p = player(opId)
  if (p.status !== 'registered') throw new UserError('Only a registered (paid) player can be moved to the waitlist')
  if (p.league_hold === 'waitlist') throw new UserError(`${p.first_name} is already on the waitlist`)
  const o = order(p.order_id)!, c = mustCampaign(o.campaign_id), program = programOf(p)
  db.prepare(`UPDATE order_players SET league_hold = 'waitlist' WHERE id = ?`).run(p.id)
  setLeagueStatus(p, 'Waitlist', actor)
  audit(actor, 'registration_waitlisted', c.season_id, p.kid_id, { campaign: c.name, player: `${p.first_name} ${p.last_name}`, program })
  changed()
  const paid = paidFor(p), plan = paid.plan && installmentsFor(o.id).some(isOpen)
  if (plan) logContact(o.id, 'note', 'paused', actor, { subject: `Plan payments paused — ${p.first_name} on the waitlist` })
  const emailed = await tell(o.id, 'waitlisted', actor, mail(o, `${p.first_name} is on the waitlist for ${program} — ${c.name}`, [
    `Thank you for registering ${p.first_name}. With all of the improvements at the park this year, ${program} is in very high demand, and ${p.first_name} is on our waitlist for now. We're doing our best to give as many players as possible a quality experience.`,
    `Your payment${paid.cents ? ` of ${money(paid.cents)}` : ''} holds ${p.first_name}'s spot on the waitlist.${plan ? ` Your remaining payment plan payments are paused — nothing more will be charged unless ${p.first_name} is accepted.` : ''}`,
    `If ${p.first_name} is accepted, we'll email you right away${plan ? ' and your payment plan will pick back up' : ''}. If we aren't able to place ${p.first_name}, we'll refund everything you've paid for them, in full.`,
  ]))
  return { message: `${p.first_name} moved to the waitlist${plan ? ' — plan payments paused' : ''}${emailed ? '; family emailed' : ''}` }
}

/** Accept a held player: they're in, and the plan picks back up. */
export async function acceptPlayer(opId: string, actor: string) {
  const p = player(opId)
  mustHavePaid(p)
  if (p.league_hold !== 'waitlist') throw new UserError(`${p.first_name} isn’t on the waitlist`)
  const o = order(p.order_id)!, c = mustCampaign(o.campaign_id), program = programOf(p)
  db.prepare(`UPDATE order_players SET league_hold = '' WHERE id = ?`).run(p.id)
  setLeagueStatus(p, 'Registered', actor)
  // Payments that came due while they waited: give the family a few days' notice instead of charging tonight.
  let moved = false
  const still = db.prepare(`SELECT 1 FROM order_players WHERE order_id = ? AND league_hold = 'waitlist'`).get(o.id)
  if (!still) {
    const soon = addDays(today(), 3)
    for (const i of installmentsFor(o.id).filter((i) => isOpen(i) && i.due_date < soon)) {
      db.prepare(`UPDATE installments SET due_date = ?, attempts = 0, next_attempt_at = NULL, reminded_at = NULL WHERE id = ?`).run(soon, i.id)
      moved = true
    }
  }
  audit(actor, 'registration_accepted', c.season_id, p.kid_id, { campaign: c.name, player: `${p.first_name} ${p.last_name}`, program })
  changed()
  const left = still ? [] : remaining(o.id)
  if (left.length) logContact(o.id, 'note', 'resumed', actor, { subject: `Plan payments resumed — ${p.first_name} accepted` })
  const emailed = await tell(o.id, 'accepted', actor, mail(o, `Good news — ${p.first_name} is in for ${c.name}!`, [
    `${p.first_name} has been accepted from the waitlist into ${program}. Welcome to the season!`,
    left.length ? `Your payment plan picks back up, charged automatically to ${(o as { card_label?: string }).card_label || 'your card on file'}${moved ? ' (any payment that came due while you waited is now scheduled a few days out)' : ''}:` : '',
  ], left))
  return { message: `${p.first_name} accepted${left.length ? ' — plan payments resume' : ''}${emailed ? '; family emailed' : ''}` }
}

/** Not placed: refund everything paid toward the player, in full, and release them. */
export async function declinePlayer(opId: string, actor: string) {
  const p = player(opId)
  mustHavePaid(p)
  if (p.league_hold !== 'waitlist') throw new UserError(`Move ${p.first_name} to the waitlist first — only waitlisted players can be refunded here`)
  const o = order(p.order_id)!, c = mustCampaign(o.campaign_id), program = programOf(p), mode = modeOf(o)
  const isPlan = !!(o as { plan?: number }).plan
  const s = share(p), sole = payingOn(o.id).length === 1
  const owed = Math.max(0, paidFor(p).cents - p.refunded_cents)

  // Where the money came from: plan payments (newest first) or the player's / order's own charge.
  const sources: { pi: string; cents: number }[] = []
  let byHand = 0
  if (isPlan) {
    for (const i of installmentsFor(o.id).filter((i) => i.status === 'paid').reverse()) {
      if (i.stripe_payment_id) sources.push({ pi: i.stripe_payment_id, cents: i.amount_cents }); else byHand += Math.round(i.amount_cents * s)
    }
  } else {
    const pi = p.charge_id || o.stripe_payment_id
    if (pi) sources.push({ pi, cents: fee(p.id) }); else byHand = owed
  }
  let toCard = Math.max(0, owed - byHand), refunded = 0
  if (toCard && !stripeConfigured(mode)) throw new UserError('Stripe isn’t connected, so the refund can’t go back to the card')
  for (const src of sources) {
    if (toCard <= 0) break
    const amt = Math.min(src.cents, toCard)
    try {
      await refundPayment({ paymentIntent: src.pi, cents: amt, reason: 'not placed from the waitlist', metadata: { order_id: o.id, order_player_id: p.id }, idempotencyKey: `refund-${p.id}-${src.pi}-${amt}`, mode })
    } catch (e) {
      if (refunded) db.prepare('UPDATE order_players SET refunded_cents = refunded_cents + ? WHERE id = ?').run(refunded, p.id)
      const msg = (e instanceof Error ? e.message : String(e)).replace(/^Stripe: /, '')
      throw new UserError(`Refund didn’t go through${refunded ? ` after ${money(refunded)} was refunded` : ''}: ${msg}${/permission|restricted/i.test(msg) ? ' — the Stripe key needs “Refunds: write” permission' : ''}`)
    }
    refunded += amt; toCard -= amt
  }

  // The plan: the rest of this player's share is no longer owed.
  const cut: string[] = []
  if (isPlan) {
    const open = installmentsFor(o.id).filter(isOpen)
    if (sole) for (const i of open) db.prepare(`UPDATE installments SET status = 'void', note = TRIM(note || ' ' || ?) WHERE id = ?`).run(`${p.first_name} not placed`, i.id)
    else if (open.length) {
      const target = Math.round(open.reduce((a, i) => a + i.amount_cents, 0) * s)
      let done = 0
      open.forEach((i, n) => {
        const less = n === open.length - 1 ? target - done : Math.round(i.amount_cents * s)
        done += less
        db.prepare('UPDATE installments SET amount_cents = ? WHERE id = ?').run(Math.max(0, i.amount_cents - less), i.id)
      })
      cut.push(...remaining(o.id))
    }
  }
  const total = refunded + byHand
  db.transaction(() => {
    db.prepare(`UPDATE order_players SET status = 'cancelled', league_hold = 'not_placed', refunded_cents = refunded_cents + ? WHERE id = ?`).run(refunded, p.id)
    db.prepare(`UPDATE orders SET total_cents = MAX(0, total_cents - ?), status = CASE WHEN ? THEN 'refunded' ELSE status END, admin_notes = TRIM(admin_notes || ' ' || ?) WHERE id = ?`)
      .run(fee(p.id), sole ? 1 : 0, `${p.first_name} not placed — ${money(refunded)} refunded to the card${byHand ? `, ${money(byHand)} to refund by hand` : ''}.`, o.id)
  })()
  setLeagueStatus(p, 'Withdrawn', actor)
  audit(actor, 'registration_not_placed', c.season_id, p.kid_id, { campaign: c.name, player: `${p.first_name} ${p.last_name}`, program, refunded_cents: refunded, by_hand_cents: byHand })
  changed()
  const emailed = await tell(o.id, 'not_placed', actor, mail(o, `An update on ${p.first_name}'s registration — ${c.name}`, [
    `We're so sorry — with the high demand this season, we weren't able to place ${p.first_name} in ${program}. Thank you for your patience while we worked through the waitlist.`,
    total ? `We've refunded ${money(total)}, everything you paid for ${p.first_name}${byHand ? `: ${money(refunded)} back to your card${refunded ? ' (it usually shows up within 5–10 business days)' : ''}, and ${money(byHand)} we'll return to you directly` : ', to the card you paid with. It usually shows up within 5–10 business days'}.` : '',
    isPlan && sole ? 'No further payments will be charged.' : cut.length ? 'Your payment plan for the rest of your family has been lowered to:' : '',
  ], cut))
  return { message: `${p.first_name}: ${money(refunded)} refunded${byHand ? ` (+ ${money(byHand)} paid by cash/check — refund that by hand)` : ''}${emailed ? '; family emailed' : ''}`, refunded_cents: refunded, by_hand_cents: byHand }
}
