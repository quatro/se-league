import { createHmac, timingSafeEqual } from 'node:crypto'
import { config } from '../config.js'
import { db } from '../db.js'

// Outreach texts through Twilio's REST API (no SDK). Replies and STOPs come back to /webhooks/twilio.

export const smsConfigured = () => !!(config.sms.accountSid && config.sms.authToken && (config.sms.messagingServiceSid || config.sms.from))
export interface SmsSent { ok: boolean; sid: string | null; error: string; optedOut?: boolean }

/** A US number as +1XXXXXXXXXX, or '' if it isn't one. */
export function e164(raw: string | null | undefined): string {
  const d = String(raw ?? '').replace(/\D/g, '')
  if (d.length === 10 && /^[2-9]/.test(d)) return `+1${d}`
  if (d.length === 11 && d.startsWith('1') && /^[2-9]/.test(d.slice(1))) return `+${d}`
  return ''
}
/** (859) 555-0123 */
export const prettyPhone = (p: string) => { const d = p.replace(/\D/g, '').slice(-10); return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : p }

export const isOptedOut = (phone: string) => !!db.prepare('SELECT 1 FROM sms_optouts WHERE phone = ?').get(phone)
export function optOut(phone: string, source: string) { db.prepare('INSERT OR IGNORE INTO sms_optouts (phone, source) VALUES (?, ?)').run(phone, source) }
export function optIn(phone: string) { db.prepare('DELETE FROM sms_optouts WHERE phone = ?').run(phone) }

/** How a text is billed: GSM-7 fits 160 characters (153 per part when split); anything else (emoji, curly quotes) 70 (67). */
const GSM = /^[@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&'()*+,\-./0-9:;<=>?¡A-ZÄÖÑÜ§¿a-zäöñüà^{}\\[~\]|€]*$/
export function segments(text: string) {
  const gsm = GSM.test(text), n = [...text].length + (gsm ? (text.match(/[\^{}\\[~\]|€]/g)?.length ?? 0) : 0)
  const one = gsm ? 160 : 70, many = gsm ? 153 : 67
  return { chars: n, gsm, segments: n <= one ? 1 : Math.ceil(n / many) }
}
/** Typographic characters that turn a 1-part text into 3: swap them for plain ones. */
export const plainText = (s: string) => s.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[—–]/g, '-').replace(/…/g, '...').replace(/ /g, ' ')

/** No texts in the evening or early morning, league time. */
export function quietHours(now = new Date()): boolean {
  const h = Number(new Intl.DateTimeFormat('en-US', { timeZone: config.timeZone, hour: 'numeric', hourCycle: 'h23' }).format(now))
  const { quietStart: s, quietEnd: e } = config.sms
  return s > e ? h >= s || h < e : h >= s && h < e
}

/** Send one text. Never throws; an opted-out number comes back with optedOut (and is remembered). */
export async function sendSms(to: string, body: string, messageId: string | null = null): Promise<SmsSent> {
  if (!smsConfigured()) return { ok: false, sid: null, error: 'Texting is not set up (TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_MESSAGING_SERVICE_SID)' }
  if (isOptedOut(to)) return { ok: false, sid: null, error: 'Opted out (texted STOP)', optedOut: true }
  const s = config.sms
  const form = new URLSearchParams({ To: to, Body: body, ...(s.messagingServiceSid ? { MessagingServiceSid: s.messagingServiceSid } : { From: s.from }) })
  if (/^https:/.test(config.baseUrl)) form.set('StatusCallback', `${config.baseUrl}/webhooks/twilio/status`)
  try {
    const res = await fetch(`${s.apiBase}/2010-04-01/Accounts/${encodeURIComponent(s.accountSid)}/Messages.json`, {
      method: 'POST',
      headers: { Authorization: `Basic ${Buffer.from(`${s.accountSid}:${s.authToken}`).toString('base64')}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form, signal: AbortSignal.timeout(20_000),
    })
    const out = (await res.json().catch(() => null)) as { sid?: string; code?: number; message?: string } | null
    if (!res.ok) {
      // 21610: the person replied STOP to this sender. 21211/21614: not a valid (mobile) number.
      if (out?.code === 21610) { optOut(to, 'twilio'); return { ok: false, sid: null, error: 'Opted out (texted STOP)', optedOut: true } }
      const error = out?.code === 21614 || out?.code === 21211 ? 'Not a mobile number' : `Twilio ${res.status}${out?.code ? ` (${out.code})` : ''}: ${(out?.message ?? '').slice(0, 200)}`
      return { ok: false, sid: null, error }
    }
    db.prepare(`INSERT INTO sms_log (direction, phone, body, sid, message_id, status) VALUES ('out', ?, ?, ?, ?, 'sent')`).run(to, body, out?.sid ?? null, messageId)
    return { ok: true, sid: out?.sid ?? null, error: '' }
  } catch (e) {
    return { ok: false, sid: null, error: e instanceof Error ? e.message : String(e) }
  }
}

/** Send many, a few at a time (Twilio queues them at the number's rate). */
export async function sendMany<T>(items: T[], fn: (x: T) => Promise<void>, width = 5) {
  for (let i = 0; i < items.length; i += width) await Promise.all(items.slice(i, i + width).map(fn))
}

/** Twilio signs each webhook: HMAC-SHA1 over the full URL plus every POST field (sorted by name, name+value). */
export function validTwilioSignature(url: string, params: Record<string, string>, signature: string | undefined): boolean {
  if (!signature || !config.sms.authToken) return false
  const data = url + Object.keys(params).sort().map((k) => k + params[k]).join('')
  const want = createHmac('sha1', config.sms.authToken).update(data).digest('base64')
  return want.length === signature.length && timingSafeEqual(Buffer.from(want), Buffer.from(signature))
}

const STOP = /^\s*(stop|stopall|unsubscribe|cancel|end|quit|revoke|optout)\s*[.!]?\s*$/i
const START = /^\s*(start|unstop|yes)\s*[.!]?\s*$/i
/** A parent's text to the league number: STOP / START, or a reply to keep (and pass on). Returns what to do with it. */
export function inbound(from: string, body: string, sid: string | null): { kind: 'stop' | 'start' | 'reply'; logId: number; messageId: string | null } {
  const phone = e164(from) || from
  const kind = STOP.test(body) ? 'stop' : START.test(body) && isOptedOut(phone) ? 'start' : 'reply'
  if (kind === 'stop') optOut(phone, 'reply')
  if (kind === 'start') optIn(phone)
  // Which family: the latest outreach text to this number.
  const m = db.prepare(`SELECT id FROM outreach_messages WHERE phone = ? AND sms_status IN ('sent','delivered','failed') ORDER BY sms_sent_at DESC LIMIT 1`).get(phone) as { id: string } | undefined
  const r = db.prepare(`INSERT INTO sms_log (direction, phone, body, sid, message_id, status, read_at) VALUES ('in', ?, ?, ?, ?, ?, ?)`)
    .run(phone, body, sid, m?.id ?? null, kind, kind === 'reply' ? null : new Date().toISOString())
  return { kind, logId: Number(r.lastInsertRowid), messageId: m?.id ?? null }
}

/** Twilio's delivery report for a text we sent. */
export function statusUpdate(sid: string, status: string, code?: string) {
  const final = status === 'delivered' ? 'delivered' : ['failed', 'undelivered'].includes(status) ? 'failed' : null
  db.prepare('UPDATE sms_log SET status = ? WHERE sid = ?').run(status, sid)
  if (!final) return
  const m = db.prepare('SELECT phone FROM outreach_messages WHERE sms_sid = ?').get(sid) as { phone: string } | undefined
  if (code === '21610' && m) optOut(m.phone, 'carrier')
  const why = code === '30003' ? 'Phone unreachable' : code === '30004' ? 'Blocked by the recipient' : code === '30005' ? 'Unknown number' : code === '30006' ? 'Landline — can’t get texts'
    : code === '30007' ? 'Filtered by the carrier' : code === '21610' ? 'Opted out (texted STOP)' : code ? `Carrier error ${code}` : 'Not delivered'
  db.prepare(`UPDATE outreach_messages SET sms_status = ?, sms_error = ? WHERE sms_sid = ?`).run(code === '21610' ? 'opted_out' : final, final === 'failed' ? why : '', sid)
}
