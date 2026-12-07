import express, { Router } from 'express'
import { timingSafeEqual } from 'node:crypto'
import { config } from '../config.js'
import { processRegistration, storeRegistration, verifySignature } from '../lib/sportsengine.js'
import { forwardReply } from '../lib/outreach.js'
import { inbound, statusUpdate, validTwilioSignature } from '../lib/sms.js'

export const webhookRouter = Router()

const sameToken = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))

// POST /webhooks/sportsengine/:token
// Raw body so the HMAC is computed over exactly what SportsEngine signed, and
// so the stored delivery is exactly what was signed.
webhookRouter.post('/webhooks/sportsengine/:token', express.raw({ type: '*/*', limit: '1mb' }), (req, res) => {
  const se = config.sportsengine
  if (!se.token) return res.status(503).json({ error: 'webhook not configured' })
  if (!sameToken(String(req.params.token), se.token)) return res.status(404).end()

  const raw: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)
  const signature = req.get(se.signatureHeader) ?? null
  let verified = false
  if (se.secret) {
    verified = verifySignature(raw, signature ?? undefined, se.secret)
    if (!verified) return res.status(401).json({ error: 'bad signature' })
  }
  const text = raw.toString('utf8')
  let payload: unknown
  try { payload = JSON.parse(text) } catch { return res.status(400).json({ error: 'expected JSON' }) }

  // Some senders batch events in an array; treat each as its own registration.
  const batched = Array.isArray(payload)
  const events = batched ? (payload as unknown[]) : [payload]
  const results = events.map((ev) => {
    const { id, duplicate } = storeRegistration('webhook', batched ? JSON.stringify(ev) : text, ev, verified, signature, batched)
    if (duplicate) return { id, duplicate: true }
    try { return { id, ...processRegistration(id) } } catch (e) {
      console.error('[sportsengine] processing failed', id, e)
      return { id, outcome: 'error' }
    }
  })
  res.json({ received: results.length, results: results.map(({ id, outcome }: { id: number; outcome?: string }) => ({ id, outcome })) })
})

// Twilio: a parent's text to the league number, and delivery reports for texts we sent.
// Set the number's (or Messaging Service's) incoming-message webhook to {BASE_URL}/webhooks/twilio/sms.
const twilioForm = express.urlencoded({ extended: false, limit: '100kb' })
const fromTwilio = (req: express.Request) => validTwilioSignature(`${config.baseUrl}${req.originalUrl}`, req.body as Record<string, string>, req.get('x-twilio-signature'))
webhookRouter.post('/webhooks/twilio/sms', twilioForm, (req, res) => {
  if (!fromTwilio(req)) return res.status(403).end()
  const b = req.body as Record<string, string>
  const r = inbound(b.From ?? '', String(b.Body ?? '').slice(0, 2000), b.MessageSid ?? null)
  if (r.kind === 'reply') void forwardReply(r.logId)
  // No auto-reply here: Twilio answers STOP/START itself.
  res.type('text/xml').send('<?xml version="1.0" encoding="UTF-8"?><Response></Response>')
})
webhookRouter.post('/webhooks/twilio/status', twilioForm, (req, res) => {
  if (!fromTwilio(req)) return res.status(403).end()
  const b = req.body as Record<string, string>
  if (b.MessageSid && b.MessageStatus) statusUpdate(b.MessageSid, b.MessageStatus, b.ErrorCode)
  res.status(204).end()
})
