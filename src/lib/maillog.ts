import { db } from '../db.js'
import { sendBatch, type Mail, type Sent } from './mailer.js'

// Every family email tied to a registration is kept as sent, so an admin can open it later.

export interface OrderEmail { id: number; order_id: string; kind: string; to_email: string; subject: string; text: string; html: string; sent_at: string; ok: number; error: string; provider_id: string | null; actor: string }

export function recordOrderEmail(orderId: string, kind: string, actor: string, mail: Mail, r: Sent | undefined) {
  db.prepare(`INSERT INTO order_emails (order_id, kind, to_email, subject, text, html, sent_at, ok, error, provider_id, actor) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(orderId, kind, mail.to, mail.subject, mail.text, mail.html, new Date().toISOString(), r?.ok ? 1 : 0, r?.ok ? '' : r?.error ?? 'Email failed', r?.id ?? null, actor)
}

/** Send one family email for a registration and keep a copy. Never throws for a failed send; returns the outcome. */
export async function sendOrderEmail(orderId: string, kind: string, actor: string, mail: Mail): Promise<Sent> {
  let r: Sent | undefined
  try { [r] = await sendBatch([mail]) } catch (e) { r = { ok: false, id: null, error: e instanceof Error ? e.message : String(e) } }
  recordOrderEmail(orderId, kind, actor, mail, r)
  return r ?? { ok: false, id: null, error: 'Email failed' }
}

export const orderEmails = (orderId: string) => db.prepare('SELECT * FROM order_emails WHERE order_id = ? ORDER BY sent_at DESC, id DESC').all(orderId) as OrderEmail[]
export const orderEmailCounts = (campaignId: string) => new Map((db.prepare(`SELECT e.order_id, COUNT(*) n, SUM(e.kind = 'confirmation' AND e.ok = 1) conf FROM order_emails e JOIN orders o ON o.id = e.order_id
  WHERE o.campaign_id = ? GROUP BY e.order_id`).all(campaignId) as { order_id: string; n: number; conf: number }[]).map((r) => [r.order_id, r]))
