import { config } from '../config.js'
import { db } from '../db.js'
import { canTryOut, division } from './league.js'
import { mailConfigured, type Mail } from './mailer.js'
import { sendOrderEmail } from './maillog.js'
import { installmentsFor, niceDate, payLink } from './plans.js'

// The registration confirmation: what each player is signed up for, what was paid, what's left on a
// payment plan, and what happens next. Stripe sends its own payment receipt; this is the league's
// "you're registered" email. One goes out when an order is paid, and again for a player whose standing
// changes (a waitlisted player who gets a spot). Every copy is kept (order_emails).

interface Row { id: string; first_name: string; last_name: string; status: string; offering_id: string; answers: string; early: number; confirmed_status: string | null; program: string; division_id: string | null; prior_match: string; held_seat: number; league_hold: string }
interface Guardian { firstName?: string; lastName?: string; email?: string }

const J = <T>(s: string, d: T): T => { try { return JSON.parse(s) as T } catch { return d } }
const money = (c: number) => `$${(c / 100).toFixed(c % 100 ? 2 : 0)}`
const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!))
const names = (xs: string[]) => (xs.length <= 2 ? xs.join(' and ') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`)
const longDay = (iso: string) => new Date(iso).toLocaleDateString('en-US', { timeZone: config.timeZone, month: 'long', day: 'numeric', year: 'numeric' })

const CONFIRMABLE = ['registered', 'waitlisted']
/** The league's note: blank lines between paragraphs, "- " lines as bullets. */
const noticeHtml = (text: string) => text.split(/\n\s*\n/).map((para) => {
  const lines = para.split('\n').map((l) => l.trim()).filter(Boolean)
  const head = lines.filter((l) => !/^[-•]\s/.test(l)), bullets = lines.filter((l) => /^[-•]\s/.test(l))
  return (head.length ? `<p style="margin:0 0 8px">${head.map(esc).join('<br>')}</p>` : '') + (bullets.length ? `<ul style="margin:0 0 8px;padding-left:20px">${bullets.map((l) => `<li>${esc(l.replace(/^[-•]\s+/, ''))}</li>`).join('')}</ul>` : '')
}).join('')

function rows(orderId: string): Row[] {
  return db.prepare(`SELECT op.id, op.first_name, op.last_name, op.status, op.offering_id, op.answers, op.early, op.confirmed_status, op.prior_match, op.held_seat, op.league_hold, f.name program, f.division_id
    FROM order_players op JOIN offerings f ON f.id = op.offering_id WHERE op.order_id = ? ORDER BY op.rowid`).all(orderId) as Row[]
}

/** The Majors tryout line for a player, from the answer they gave on the form. */
function tryoutLine(r: Row): string {
  const v = J<Record<string, unknown>>(r.answers, {})._tryout
  if (typeof v !== 'boolean') return ''
  const d = r.division_id ? division(r.division_id) : undefined
  if (d?.group_key) return v ? 'Majors tryout: Yes — trying out for Majors' : 'Majors tryout: No — not trying out for Majors'
  if (d && canTryOut(d)) return v ? 'Majors draft: Yes — consider for the Majors draft too' : `Majors draft: No — ${r.program} only`
  return ''
}

/**
 * Build the confirmation for an order. `only` limits it to the players whose standing hasn't been
 * confirmed yet; without it the email covers everyone currently registered or waitlisted (a resend or preview).
 */
export function confirmationEmail(orderId: string, only?: Set<string>): (Mail & { playerIds: string[] }) | null {
  const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as { id: string; campaign_id: string; guardian: string; total_cents: number; plan: number; paid_at: string | null; created_at: string; card_label: string } | undefined
  if (!o) return null
  const c = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(o.campaign_id) as { name: string; slug: string; confirmation: string; new_notice: string }
  const g = J<Guardian>(o.guardian, {})
  if (!g.email) return null
  const all = rows(o.id).filter((r) => CONFIRMABLE.includes(r.status))
  const ps = only ? all.filter((r) => only.has(r.id)) : all
  if (!ps.length) return null
  const qs = new Map((db.prepare(`SELECT id, label, type FROM questions WHERE campaign_id = ?`).all(o.campaign_id) as { id: string; label: string; type: string }[]).map((q) => [q.id, q]))
  const lines = (pid: string) => db.prepare('SELECT name, unit_cents, qty, charged FROM order_lines WHERE order_player_id = ?').all(pid) as { name: string; unit_cents: number; qty: number; charged: number }[]

  // On the waitlist: in line (nothing paid) or holding their place with a payment (league_hold).
  const held = (r: Row) => r.status === 'registered' && r.league_hold === 'waitlist'
  const reg = ps.filter((r) => r.status === 'registered' && !held(r)), wait = ps.filter((r) => r.status === 'waitlisted' || held(r))
  const paying = ps.filter((r) => r.status === 'registered')
  const first = (rs: Row[]) => names(rs.map((r) => r.first_name))
  const subject = !wait.length ? `You're registered for ${c.name}: ${first(reg)}`
    : !reg.length ? `${first(wait)} ${wait.length === 1 ? 'is' : 'are'} ${wait.every((r) => r.early) ? 'signed up' : 'on the waitlist'} — ${c.name}`
    : `Your ${c.name} registration: ${first(ps)}`
  const intro = !wait.length ? `Thanks for registering! ${first(reg)} ${reg.length === 1 ? 'is' : 'are'} all set for ${c.name}. Here's your confirmation — please keep it for your records.`
    : !reg.length ? `Thanks for signing up for ${c.name}. Here's what we have for ${first(wait)}.`
    : `Thanks for registering for ${c.name}. Here's your confirmation — please keep it for your records.`

  // Players who joined the waitlist: repeat the note the family ticked before saving their card.
  const notice = (c.new_notice || '').trim()
  const isNew = (r: Row) => r.status === 'waitlisted' || held(r)
  const showNotice = !!notice && ps.some(isNew)
  // Each player: program, standing, tryout choice, what they bought, their answers.
  type Block = { title: string; status: string; details: string[]; items: { name: string; cents: number }[] }
  const blocks: Block[] = ps.map((r) => {
    const ls = lines(r.id)
    const ans = J<Record<string, unknown>>(r.answers, {})
    const details = [tryoutLine(r)]
    for (const [k, v] of Object.entries(ans)) {
      const q = qs.get(k)
      // Short answers only: no waivers, and nothing medical or long-form in an email.
      if (!q || q.type === 'agreement' || q.type === 'textarea' || /medic|allerg|health|condition/i.test(q.label) || v == null || v === '' || (Array.isArray(v) && !v.length)) continue
      details.push(`${q.label}: ${Array.isArray(v) ? v.join(', ') : v === true ? 'Yes' : v === false ? 'No' : String(v)}`)
    }
    const status = r.league_hold === 'waitlist' ? 'On the waitlist — your payment holds the spot'
      : r.status === 'registered' ? 'Registered'
      : r.early ? 'Signed up — card saved, not charged yet'
      : 'On the waitlist — no charge'
    return { title: `${r.first_name} ${r.last_name} — ${r.program}`, status, details: details.filter(Boolean), items: ls.map((l) => ({ name: `${l.name}${l.qty > 1 ? ` ×${l.qty}` : ''}`, cents: l.unit_cents * l.qty })) }
  })

  // Money: paid in full, or a plan with what's left.
  const charged = (db.prepare('SELECT COALESCE(SUM(unit_cents * qty), 0) s FROM order_lines WHERE order_id = ? AND charged = 1').get(o.id) as { s: number }).s
  const regCharged = paying.reduce((a, r) => a + lines(r.id).filter((l) => l.charged).reduce((b, l) => b + l.unit_cents * l.qty, 0), 0)
  const inst = o.plan ? installmentsFor(o.id).filter((i) => i.status !== 'void') : []
  let pay: string[] = [], plan: { label: string; amount: string; note: string }[] = [], planLink = ''
  if (paying.length && inst.length) {
    const paid = inst.filter((i) => i.status === 'paid'), open = inst.filter((i) => i.status === 'due' || i.status === 'failed')
    const total = inst.reduce((a, i) => a + i.amount_cents, 0)
    pay = [`Total: ${money(total)} on a payment plan (no interest, no fees)`, `Paid so far: ${money(paid.reduce((a, i) => a + i.amount_cents, 0))}`]
    if (open.length) pay.push(`Remaining: ${money(open.reduce((a, i) => a + i.amount_cents, 0))}, charged automatically to ${o.card_label && o.card_label !== 'Card on file' ? o.card_label : 'your card on file'} on these dates:`)
    plan = inst.map((i) => ({ label: `${i.seq}. ${niceDate(i.due_date)}`, amount: money(i.amount_cents), note: i.status === 'paid' ? 'paid' : i.status === 'waived' ? 'waived' : 'scheduled' }))
    try { planLink = payLink(o.id) } catch { planLink = '' }
  } else if (paying.length && regCharged) {
    pay = [`Paid: ${money(only ? regCharged : charged)}${o.paid_at ? ` on ${longDay(o.paid_at)}` : ''}`]
  } else if (paying.length) {
    pay = ['Nothing to pay.']
  }
  const heldNote = wait.some(held) ? `Your payment holds ${first(wait.filter(held))}'s place on the waitlist.${inst.some((i) => i.status === 'due' || i.status === 'failed') ? ' Your remaining payments are paused until they\'re accepted, then pick back up.' : ''} If we're unable to place them, we'll refund everything you've paid for them, in full.` : ''
  const waitNote = wait.some((r) => !r.early && !held(r)) ? `We'll email you if a spot opens up for ${first(wait.filter((r) => !r.early && !held(r)))}. You won't be charged unless you accept it.` : ''
  const earlyNote = wait.some((r) => r.early) ? `${first(wait.filter((r) => r.early))}'s card is saved and won't be charged until their spot is confirmed. We'll email you when that happens.` : ''
  const extra = (c.confirmation || '').trim()
  const ref = o.id.slice(0, 8).toUpperCase()
  const hi = `Hi ${g.firstName || 'there'},`
  const sign = config.leagueName

  const text = [
    hi, intro,
    ...blocks.map((b) => [b.title, `Status: ${b.status}`, ...b.details, ...b.items.map((i) => `${i.name}: ${money(i.cents)}`)].join('\n')),
    pay.length ? ['Payment', ...pay, ...plan.map((p) => `  ${p.label} — ${p.amount} — ${p.note}`), ...(planLink ? [`To pay early or change the card: ${planLink}`] : [])].join('\n') : '',
    heldNote, waitNote, earlyNote, showNotice ? `About the waitlist\n${notice}` : '', extra,
    `Confirmation #${ref}\nQuestions? Just reply to this email.`,
    sign,
  ].filter(Boolean).join('\n\n')

  const P = (s: string, st = '') => `<p style="margin:0 0 14px${st ? `;${st}` : ''}">${s}</p>`
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#14213D;max-width:560px">
${P(esc(hi))}${P(esc(intro))}
${blocks.map((b) => `<div style="border:1px solid #d9dde6;border-radius:8px;padding:12px 14px;margin:0 0 12px">
<div style="font-weight:bold;font-size:16px">${esc(b.title)}</div>
<div style="color:${b.status === 'Registered' ? '#1d7a46' : '#8a5a00'};font-weight:bold;margin:2px 0 6px">${b.status === 'Registered' ? '✓ ' : ''}${esc(b.status)}</div>
${b.details.map((d) => `<div style="font-size:14px;color:#3b4457">${esc(d)}</div>`).join('')}
${b.items.length ? `<table style="border-collapse:collapse;font-size:14px;margin-top:6px;width:100%">${b.items.map((i) => `<tr><td style="padding:2px 0">${esc(i.name)}</td><td style="padding:2px 0;text-align:right">${money(i.cents)}</td></tr>`).join('')}</table>` : ''}
</div>`).join('')}
${pay.length ? `<div style="margin:18px 0 14px"><div style="font-weight:bold;margin-bottom:4px">Payment</div>${pay.map((s) => `<div>${esc(s)}</div>`).join('')}
${plan.length ? `<table style="border-collapse:collapse;font-size:14px;margin-top:6px">${plan.map((p) => `<tr><td style="padding:2px 14px 2px 0">${esc(p.label)}</td><td style="padding:2px 14px 2px 0">${p.amount}</td><td style="padding:2px 0;color:#5d6577">${p.note}</td></tr>`).join('')}</table>` : ''}
${planLink ? `<p style="margin:10px 0 0;font-size:14px"><a href="${esc(planLink)}" style="color:#14213D">Pay early or change the card</a></p>` : ''}</div>` : ''}
${heldNote ? P(esc(heldNote)) : ''}${waitNote ? P(esc(waitNote)) : ''}${showNotice ? `<div style="border-left:3px solid #b4441b;padding:2px 0 2px 12px;margin:0 0 14px"><div style="font-weight:bold;margin-bottom:4px">About the waitlist</div>${noticeHtml(notice)}</div>` : ''}${earlyNote ? P(esc(earlyNote)) : ''}${extra ? extra.split(/\n{2,}/).map((x) => P(esc(x).replace(/\n/g, '<br>'))).join('') : ''}
${P(`Confirmation #${ref}<br>Questions? Just reply to this email.`, 'color:#5d6577;font-size:13px')}
${P(esc(sign))}</div>`
  return { to: g.email, subject, text, html, playerIds: ps.map((r) => r.id) }
}

/**
 * Email the family about any player whose standing hasn't been confirmed yet. Safe to call more than once
 * (the webhook and the thank-you page can both finish an order): players are claimed before sending.
 */
export async function sendConfirmation(orderId: string, actor = 'registration'): Promise<{ sent: boolean; to?: string; error?: string }> {
  if (!mailConfigured()) return { sent: false, error: 'Email is not set up' }
  const claimed = db.transaction(() => {
    const ids = rows(orderId).filter((r) => CONFIRMABLE.includes(r.status) && r.confirmed_status !== r.status)
    for (const r of ids) db.prepare('UPDATE order_players SET confirmed_status = ? WHERE id = ?').run(r.status, r.id)
    return ids
  })()
  if (!claimed.length) return { sent: false }
  const mail = confirmationEmail(orderId, new Set(claimed.map((r) => r.id)))
  if (!mail) return { sent: false }
  const { playerIds: _ids, ...m } = mail
  const r = await sendOrderEmail(orderId, 'confirmation', actor, m)
  if (!r.ok) {
    // Let the next attempt (or an admin resend) try again.
    for (const p of claimed) db.prepare('UPDATE order_players SET confirmed_status = ? WHERE id = ? AND confirmed_status = ?').run(p.confirmed_status, p.id, p.status)
    console.error('[receipts] confirmation failed', orderId, r.error)
    return { sent: false, error: r.error }
  }
  return { sent: true, to: m.to }
}

/** Admin: send the full confirmation again (everyone currently registered or waitlisted). */
export async function resendConfirmation(orderId: string, actor: string): Promise<{ sent: boolean; to?: string; error?: string }> {
  if (!mailConfigured()) return { sent: false, error: 'Email is not set up' }
  const mail = confirmationEmail(orderId)
  if (!mail) return { sent: false, error: 'Nothing to confirm on this registration (no registered or waitlisted players, or no email)' }
  const { playerIds, ...m } = mail
  const r = await sendOrderEmail(orderId, 'confirmation', actor, m)
  if (r.ok) for (const id of playerIds) db.prepare('UPDATE order_players SET confirmed_status = status WHERE id = ?').run(id)
  return r.ok ? { sent: true, to: m.to } : { sent: false, error: r.error }
}

/** Fire-and-forget after a payment: never holds up the webhook or the thank-you page. */
export const confirmLater = (orderId: string) => setImmediate(() => { sendConfirmation(orderId).catch((e) => console.error('[receipts]', e)) })
