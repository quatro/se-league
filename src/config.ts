import 'dotenv/config'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const env = process.env
export const isProd = env.NODE_ENV === 'production'

export const config = {
  port: Number(env.PORT) || 3050,
  baseUrl: (env.BASE_URL || `http://localhost:${Number(env.PORT) || 3050}`).replace(/\/$/, ''),
  dbPath: env.DB_PATH || path.join(ROOT, 'data', 'league.db'),
  // Admin logins shared with the other league tools (see src/lib/authdb.ts).
  authDbPath: env.AUTH_DB_PATH || path.join(path.dirname(env.DB_PATH || path.join(ROOT, 'data', 'x.db')), 'auth.db'),
  // e.g. .crushworldseries.com, so logging into one league tool logs into all of them.
  cookieDomain: env.COOKIE_DOMAIN || '',
  /** The only people who may hand someone else a sign-in link (copy, email, or invite on add). Empty = nobody (use `pnpm users`). */
  linkSenders: (env.LINK_SENDERS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  leagueName: env.LEAGUE_NAME || 'SE Baseball',
  // For dates families read (a waitlist offer's pay-by deadline). The league is in Lexington, KY.
  timeZone: env.LEAGUE_TIME_ZONE || 'America/New_York',
  // The league site's public URL, for links back from draft rooms on their own hostnames.
  leagueUrl: (env.LEAGUE_URL || '').replace(/\/$/, ''),
  // Hostnames that open straight into one draft room, e.g.
  //   2027majordraft.crushworldseries.com=2027/majors
  draftHosts: Object.fromEntries((env.DRAFT_HOSTS || '').split(',').map((s) => s.trim()).filter(Boolean)
    .map((s) => s.split('=').map((x) => x.trim()) as [string, string])),
  // Outreach email goes through Resend (https://resend.com). With no key, sending is off and admins export the list instead.
  mail: {
    resendApiKey: env.RESEND_API_KEY || '',
    from: env.MAIL_FROM || '',                 // e.g. "SE Baseball <registration@crushworldseries.com>" — a domain verified in Resend
    replyTo: env.MAIL_REPLY_TO || '',          // where parents' replies go
    apiBase: (env.RESEND_API_BASE || 'https://api.resend.com').replace(/\/$/, ''),
  },
  // Outreach texts through Twilio (https://twilio.com). With no account, texting is off and the composer says so.
  sms: {
    accountSid: env.TWILIO_ACCOUNT_SID || '',
    authToken: env.TWILIO_AUTH_TOKEN || '',
    messagingServiceSid: env.TWILIO_MESSAGING_SERVICE_SID || '', // preferred: a Messaging Service (handles STOP and the sender pool)
    from: env.TWILIO_FROM || '',                                   // or a single number, +1XXXXXXXXXX
    apiBase: (env.TWILIO_API_BASE || 'https://api.twilio.com').replace(/\/$/, ''),
    // Texts only go out between these hours, league time (TCPA: not before 8am or after 9pm).
    quietStart: Number(env.SMS_QUIET_START ?? 21), quietEnd: Number(env.SMS_QUIET_END ?? 8),
  },
  stripe: {
    secretKey: env.STRIPE_SECRET_KEY || '',
    webhookSecret: env.STRIPE_WEBHOOK_SECRET || '',
    // The live account, kept beside the test one; an admin switches between them (Registration → Payments).
    liveSecretKey: env.STRIPE_LIVE_SECRET_KEY || '',
    liveWebhookSecret: env.STRIPE_LIVE_WEBHOOK_SECRET || '',
    // Only for local testing against a fake; production always talks to Stripe.
    apiBase: (env.STRIPE_API_BASE || 'https://api.stripe.com').replace(/\/$/, ''),
  },
  sportsengine: {
    token: env.SPORTSENGINE_WEBHOOK_TOKEN || '',
    secret: env.SPORTSENGINE_WEBHOOK_SECRET || '',
    signatureHeader: (env.SPORTSENGINE_SIGNATURE_HEADER || 'x-sportsengine-signature').toLowerCase(),
  },
}
