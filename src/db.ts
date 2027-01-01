import Database from 'better-sqlite3'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { config } from './config.js'

mkdirSync(path.dirname(config.dbPath), { recursive: true })
export const db = new Database(config.dbPath)
db.pragma('journal_mode = WAL')
db.pragma('foreign_keys = ON')

// The league, season by season.
//
//   kids         one row per child, forever (name, birthdate, SportsEngine id)
//   seasons      2026, 2027, ... — finishing one rolls it into the next
//   divisions    per season: Wee Ball ... Majors, with seats = teams x roster
//   teams        per season and division, with that season's record
//   enrollments  a kid in a season: division, team, status, how they got there
//   drafts       per season and division: standard (like Majors) or blind (T-Ball)
//   picks        a draft pick puts an enrollment on a team
//
// A kid's history is simply their enrollments across seasons.
db.exec(`
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL            -- JSON
);

CREATE TABLE IF NOT EXISTS seasons (
  id          TEXT PRIMARY KEY,                 -- '2027'
  year        INTEGER NOT NULL UNIQUE,
  status      TEXT NOT NULL DEFAULT 'planning' CHECK (status IN ('planning','active','complete')),
  age_cutoff  TEXT NOT NULL DEFAULT '04-30',    -- league age = age on this MM-DD of the season year
  warn_at     INTEGER NOT NULL DEFAULT 4,       -- open seats at or below this = "closing soon"
  rolled_from TEXT REFERENCES seasons(id),
  notes       TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS kids (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  name_key      TEXT NOT NULL,
  birthdate     TEXT,
  se_profile_id TEXT,
  notes         TEXT NOT NULL DEFAULT '',
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS kids_name_key ON kids(name_key);
CREATE UNIQUE INDEX IF NOT EXISTS kids_se_profile ON kids(se_profile_id) WHERE se_profile_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS divisions (
  id          TEXT PRIMARY KEY,
  season_id   TEXT NOT NULL REFERENCES seasons(id) ON DELETE CASCADE,
  key         TEXT NOT NULL,                  -- stable across seasons: 'majors'
  name        TEXT NOT NULL,
  sort        INTEGER NOT NULL DEFAULT 0,
  teams       INTEGER NOT NULL DEFAULT 0,     -- planned team count (from fields + coaches)
  roster_size INTEGER NOT NULL DEFAULT 12,
  coaches     INTEGER,
  min_age     INTEGER,
  max_age     INTEGER,
  se_match    TEXT NOT NULL DEFAULT '',       -- comma-separated words matched against the SE program name
  group_key   TEXT NOT NULL DEFAULT '',       -- divisions sharing one registration program (Majors + Minors = '10-12')
  keep_teams  INTEGER NOT NULL DEFAULT 0,     -- 1 = last season's players return to the same team
  closed      INTEGER NOT NULL DEFAULT 0,
  notes       TEXT NOT NULL DEFAULT '',
  UNIQUE (season_id, key)
);

CREATE TABLE IF NOT EXISTS teams (
  id          TEXT PRIMARY KEY,
  season_id   TEXT NOT NULL REFERENCES seasons(id) ON DELETE CASCADE,
  division_id TEXT NOT NULL REFERENCES divisions(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  color       TEXT NOT NULL DEFAULT '#14213D',
  fg          TEXT NOT NULL DEFAULT '#FFFFFF',
  draft_order INTEGER NOT NULL DEFAULT 0,
  wins        INTEGER,
  losses      INTEGER,
  ties        INTEGER,
  coach       TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS teams_division ON teams(division_id);

CREATE TABLE IF NOT EXISTS enrollments (
  id                 TEXT PRIMARY KEY,
  season_id          TEXT NOT NULL REFERENCES seasons(id) ON DELETE CASCADE,
  kid_id             TEXT NOT NULL REFERENCES kids(id) ON DELETE CASCADE,
  division_id        TEXT REFERENCES divisions(id) ON DELETE SET NULL,
  team_id            TEXT REFERENCES teams(id) ON DELETE SET NULL,   -- team before any draft pick (returners)
  returning_team_id  TEXT REFERENCES teams(id) ON DELETE SET NULL,   -- the team a returner goes back to
  age                INTEGER,             -- league age this season when there's no birthdate
  returner           INTEGER NOT NULL DEFAULT 0,
  status             TEXT NOT NULL,
  status_locked      INTEGER NOT NULL DEFAULT 0,
  division_locked    INTEGER NOT NULL DEFAULT 0,   -- 1 = an admin placed them; registrations never move them
  tryout             INTEGER NOT NULL DEFAULT 0,   -- trying out for the group's first draft (Majors)
  draft_id           TEXT REFERENCES drafts(id) ON DELETE SET NULL,  -- draft pool they are in, if any
  rank               INTEGER,             -- evaluation rank for the draft
  prior              TEXT NOT NULL DEFAULT '',     -- "Majors · Reds (2026)"
  notes              TEXT NOT NULL DEFAULT '',
  se_program         TEXT,
  se_registration_id TEXT,
  registered_at      TEXT,
  created_at         TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at         TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (season_id, kid_id)
);
CREATE INDEX IF NOT EXISTS enrollments_division ON enrollments(division_id);
CREATE INDEX IF NOT EXISTS enrollments_draft ON enrollments(draft_id);

CREATE TABLE IF NOT EXISTS drafts (
  id          TEXT PRIMARY KEY,
  season_id   TEXT NOT NULL REFERENCES seasons(id) ON DELETE CASCADE,
  division_id TEXT NOT NULL UNIQUE REFERENCES divisions(id) ON DELETE CASCADE,
  key         TEXT NOT NULL,                   -- same as the division key
  format      TEXT NOT NULL DEFAULT 'standard' CHECK (format IN ('standard','blind')),
  mode        TEXT NOT NULL DEFAULT 'straight' CHECK (mode IN ('straight','snake')),
  swap        TEXT NOT NULL DEFAULT '["",""]', -- coin-flip pair that swaps every other round
  next_id     TEXT REFERENCES drafts(id) ON DELETE SET NULL,  -- undrafted kids move here when this closes
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  clock_start INTEGER,
  started_at  INTEGER,
  closed_at   TEXT,
  UNIQUE (season_id, key)
);

CREATE TABLE IF NOT EXISTS picks (
  draft_id      TEXT NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
  slot_key      TEXT NOT NULL,                 -- "{round}-{teamId}"
  n             INTEGER NOT NULL,
  round         INTEGER NOT NULL,
  team_id       TEXT NOT NULL REFERENCES teams(id),
  enrollment_id TEXT NOT NULL UNIQUE REFERENCES enrollments(id) ON DELETE CASCADE,
  at            INTEGER NOT NULL,
  took_ms       INTEGER,
  actor         TEXT,
  PRIMARY KEY (draft_id, slot_key)
);

-- Blind (T-Ball style) drafts: each kid in the pool gets a hidden number.
CREATE TABLE IF NOT EXISTS blind_numbers (
  draft_id      TEXT NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
  number        INTEGER NOT NULL,
  enrollment_id TEXT NOT NULL UNIQUE REFERENCES enrollments(id) ON DELETE CASCADE,
  PRIMARY KEY (draft_id, number)
);

-- Where a kid actually ended up: a pick wins over the pre-draft placement.
CREATE VIEW IF NOT EXISTS placements AS
  SELECT e.*,
         COALESCE(d.division_id, e.division_id) AS eff_division_id,
         COALESCE(p.team_id, e.team_id)         AS eff_team_id,
         p.draft_id AS picked_in, p.n AS pick_n, p.round AS pick_round
  FROM enrollments e
  LEFT JOIN picks p  ON p.enrollment_id = e.id
  LEFT JOIN drafts d ON d.id = p.draft_id;

-- Every SportsEngine delivery (and CSV import row), stored before processing.
CREATE TABLE IF NOT EXISTS registrations (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  received_at        TEXT NOT NULL DEFAULT (datetime('now')),
  source             TEXT NOT NULL,
  event_id           TEXT,
  event_type         TEXT,
  verified           INTEGER NOT NULL DEFAULT 0,
  raw                TEXT NOT NULL,
  signature          TEXT,
  batched            INTEGER NOT NULL DEFAULT 0,
  first_name         TEXT,
  last_name          TEXT,
  birthdate          TEXT,
  reg_year           INTEGER,
  program            TEXT,
  se_profile_id      TEXT,
  se_registration_id TEXT,
  season_id          TEXT REFERENCES seasons(id) ON DELETE SET NULL,
  outcome            TEXT NOT NULL DEFAULT 'pending',
  kid_id             TEXT REFERENCES kids(id) ON DELETE SET NULL,
  enrollment_id      TEXT REFERENCES enrollments(id) ON DELETE SET NULL,
  division_id        TEXT REFERENCES divisions(id) ON DELETE SET NULL,
  note               TEXT NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX IF NOT EXISTS registrations_event ON registrations(event_id) WHERE event_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS audit (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  at        TEXT NOT NULL DEFAULT (datetime('now')),
  actor     TEXT NOT NULL,
  action    TEXT NOT NULL,
  season_id TEXT,
  kid_id    TEXT,
  detail    TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS audit_kid ON audit(kid_id);

-- Registration campaigns: our own signup + Stripe checkout ("2027 Spring",
-- a summer team, a fall league...). Each has programs (usually a season's
-- divisions), priced items, and extra questions, all built in admin.
CREATE TABLE IF NOT EXISTS campaigns (
  id           TEXT PRIMARY KEY,
  slug         TEXT NOT NULL UNIQUE,         -- /register/<slug>
  name         TEXT NOT NULL,
  season_id    TEXT REFERENCES seasons(id) ON DELETE SET NULL,
  status       TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','open','closed')),
  opens_at     TEXT,                         -- optional ISO timestamps
  closes_at    TEXT,
  intro        TEXT NOT NULL DEFAULT '',     -- shown at the top of the form
  confirmation TEXT NOT NULL DEFAULT '',     -- shown after payment
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

-- What a family can sign a kid up for. A league program points at a season
-- division (Majors + Minors share one program pointing at Minors, the home of
-- the 10–12 pool); a standalone one (a summer team) has its own ages and cap.
CREATE TABLE IF NOT EXISTS offerings (
  id          TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  division_id TEXT REFERENCES divisions(id) ON DELETE SET NULL,
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  min_age     INTEGER,
  max_age     INTEGER,
  capacity    INTEGER,                        -- standalone only; league programs use division seats
  waitlist    INTEGER NOT NULL DEFAULT 1,     -- 1 = free waitlist when full, 0 = hide when full
  sort        INTEGER NOT NULL DEFAULT 0,
  active      INTEGER NOT NULL DEFAULT 1
);

-- Priced items charged per kid: the registration fee, value cards, a volunteer buyout...
CREATE TABLE IF NOT EXISTS items (
  id          TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
  required    INTEGER NOT NULL DEFAULT 0,
  max_qty     INTEGER NOT NULL DEFAULT 1,     -- >1 lets families buy several (value cards)
  offering_ids TEXT NOT NULL DEFAULT '[]',    -- JSON; empty = every program
  tag         TEXT NOT NULL DEFAULT '',       -- e.g. 'volunteer-exempt', copied onto what the kid bought
  sort        INTEGER NOT NULL DEFAULT 0,
  active      INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS questions (
  id           TEXT PRIMARY KEY,
  campaign_id  TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  scope        TEXT NOT NULL DEFAULT 'player' CHECK (scope IN ('player','family')),
  label        TEXT NOT NULL,
  help         TEXT NOT NULL DEFAULT '',
  type         TEXT NOT NULL CHECK (type IN ('text','textarea','number','date','yesno','select','multi','agreement')),
  options      TEXT NOT NULL DEFAULT '[]',    -- JSON list for select / multi
  required     INTEGER NOT NULL DEFAULT 0,
  offering_ids TEXT NOT NULL DEFAULT '[]',
  sort         INTEGER NOT NULL DEFAULT 0,
  active       INTEGER NOT NULL DEFAULT 1
);

-- One checkout. Stays 'pending' until Stripe confirms payment.
CREATE TABLE IF NOT EXISTS orders (
  id                TEXT PRIMARY KEY,
  campaign_id       TEXT NOT NULL REFERENCES campaigns(id),
  status            TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','waitlisted','cancelled','refunded','held')),
  guardian          TEXT NOT NULL,            -- JSON: name, email, phone, address
  answers           TEXT NOT NULL DEFAULT '{}',
  total_cents       INTEGER NOT NULL DEFAULT 0,
  stripe_session_id TEXT,
  stripe_payment_id TEXT,
  stripe_mode       TEXT,                     -- 'test' | 'live'
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  paid_at           TEXT,
  se_synced_at      TEXT,                     -- marked once entered into SportsEngine
  admin_notes       TEXT NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX IF NOT EXISTS orders_session ON orders(stripe_session_id) WHERE stripe_session_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS order_players (
  id            TEXT PRIMARY KEY,
  order_id      TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  first_name    TEXT NOT NULL,
  last_name     TEXT NOT NULL,
  birthdate     TEXT NOT NULL,
  gender        TEXT NOT NULL DEFAULT '',
  offering_id   TEXT NOT NULL REFERENCES offerings(id),
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','registered','waitlisted','offered','cancelled','held')),
  answers       TEXT NOT NULL DEFAULT '{}',
  kid_id        TEXT REFERENCES kids(id) ON DELETE SET NULL,
  enrollment_id TEXT REFERENCES enrollments(id) ON DELETE SET NULL,
  offer_session_id TEXT                       -- Stripe session for a waitlist spot being offered
);

CREATE TABLE IF NOT EXISTS order_lines (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id        TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  order_player_id TEXT NOT NULL REFERENCES order_players(id) ON DELETE CASCADE,
  item_id         TEXT REFERENCES items(id) ON DELETE SET NULL,
  name            TEXT NOT NULL,
  tag             TEXT NOT NULL DEFAULT '',
  unit_cents      INTEGER NOT NULL,
  qty             INTEGER NOT NULL,
  charged         INTEGER NOT NULL DEFAULT 1   -- 0 = waitlisted kid, not charged yet
);
`)

// Parents and guardians, per kid, kept across seasons. Pasted from a contact
// list, typed in by an admin, or learned from every paid registration.
db.exec(`
CREATE TABLE IF NOT EXISTS contacts (
  id         TEXT PRIMARY KEY,
  kid_id     TEXT NOT NULL REFERENCES kids(id) ON DELETE CASCADE,
  name       TEXT NOT NULL DEFAULT '',
  email      TEXT NOT NULL DEFAULT '',     -- lower-cased
  phone      TEXT NOT NULL DEFAULT '',
  relation   TEXT NOT NULL DEFAULT '',     -- Mother, Father, Guardian...
  source     TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('import','registration','manual')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS contacts_kid ON contacts(kid_id);
CREATE UNIQUE INDEX IF NOT EXISTS contacts_kid_email ON contacts(kid_id, email) WHERE email <> '';

-- Outreach: an email asking returning families to register early. One
-- message per parent email address, covering all of their kids, with a
-- personal link that pre-fills the registration form.
CREATE TABLE IF NOT EXISTS outreach (
  id          TEXT PRIMARY KEY,
  season_id   TEXT NOT NULL REFERENCES seasons(id) ON DELETE CASCADE,
  campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  subject     TEXT NOT NULL,
  body        TEXT NOT NULL,
  filter      TEXT NOT NULL DEFAULT '{}',   -- JSON: divisionIds, statuses
  created_by  TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS outreach_messages (
  id          TEXT PRIMARY KEY,
  outreach_id TEXT NOT NULL REFERENCES outreach(id) ON DELETE CASCADE,
  email       TEXT NOT NULL,
  name        TEXT NOT NULL DEFAULT '',
  kid_ids     TEXT NOT NULL DEFAULT '[]',   -- JSON
  token       TEXT NOT NULL UNIQUE,         -- the personal registration link
  status      TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','failed','exported')),
  provider_id TEXT,
  error       TEXT NOT NULL DEFAULT '',
  sent_at     TEXT,
  clicked_at  TEXT,
  UNIQUE (outreach_id, email)
);
`)

// Columns added after a table first shipped.
function addColumn(table: string, column: string, ddl: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
  if (cols.some((c) => c.name === column)) return false
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`)
  return true
}
// What the family said about last year's player: a kid id (yes, that's them),
// 'new' (no, not them), or '' (no one matched).
addColumn('order_players', 'prior_match', `TEXT NOT NULL DEFAULT ''`)
// 1 = only asked of players new to the league; skipped once a family confirms last season's player.
addColumn('questions', 'new_only', `INTEGER NOT NULL DEFAULT 0`)
// Whether a program takes registrations: 'open' (waitlist once seats run out), 'waitlist' (an admin
// says it's full whatever the count) or 'closed' (hidden). Replaces the old active/waitlist flags.
if (addColumn('offerings', 'reg_mode', `TEXT NOT NULL DEFAULT 'open' CHECK (reg_mode IN ('open','waitlist','closed'))`))
  db.exec(`UPDATE offerings SET reg_mode = 'closed' WHERE active = 0`)
// A waitlist spot offered to a family: their personal pay link and the deadline to use it.
addColumn('order_players', 'offer_token', 'TEXT')
// Per-program limits (2026-11-16): a program's capacity is the number of NEW players this registration takes; when it fills,
// when_full decides between a waitlist and stopping. A returner expected back in the program holds their seat (held_seat = 1):
// they always get in and don't use a spot.
addColumn('offerings', 'when_full', `TEXT NOT NULL DEFAULT 'waitlist' CHECK (when_full IN ('waitlist','close'))`)
addColumn('order_players', 'held_seat', `INTEGER NOT NULL DEFAULT 0`)
// Interest check (2026-11-16): outreach can ask "is your player coming back?" with one-click answers instead of
// inviting a registration; the family's answer lives on the season enrollment.
// Interest-check follow-ups go to the same message (same personal link, "Re:" subject): how many, and when last.
addColumn('outreach_messages', 'reminders', `INTEGER NOT NULL DEFAULT 0`)
addColumn('outreach_messages', 'reminded_at', `TEXT`)
// Returners-only window: returning players register from returners_open_at; everyone else signs up early
// (card saved, nothing charged) and is charged and registered once it opens to everyone (opens_at).
addColumn('campaigns', 'returners_open_at', `TEXT`)
addColumn('campaigns', 'early_auto', `INTEGER NOT NULL DEFAULT 1`) // 1 = accept early sign-ups automatically on opening day
addColumn('order_players', 'early', `INTEGER NOT NULL DEFAULT 0`)   // signed up during the returners-only window
addColumn('order_players', 'early_error', `TEXT NOT NULL DEFAULT ''`)
addColumn('order_players', 'early_attempts', `INTEGER NOT NULL DEFAULT 0`)
addColumn('order_players', 'charge_id', `TEXT`)                     // the Stripe payment for this player alone (an early sign-up charged later)
// 'held' (a player waiting on their family to save a card before joining the line) on orders and their players. SQLite can't change a CHECK in
// place: rebuild the table with the new list (the standard copy-and-rename), keeping its indexes.
function widenCheck(table: string, from: string, to: string) {
  const row = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table) as { sql: string } | undefined
  if (!row || row.sql.includes(to)) return
  if (!row.sql.includes(from)) throw new Error(`${table}: expected ${from} in its schema`)
  const idx = (db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL`).all(table) as { sql: string }[]).map((r) => r.sql)
  const tmp = `${table}__widen`
  const create = row.sql.replace(new RegExp(`^CREATE TABLE\\s+("?)${table}\\1`), `CREATE TABLE ${tmp}`).replace(from, to)
  if (!create.startsWith(`CREATE TABLE ${tmp}`)) throw new Error(`${table}: couldn't rewrite its schema`)
  db.pragma('foreign_keys = OFF')
  try {
    db.transaction(() => {
      db.exec(create)
      db.exec(`INSERT INTO ${tmp} SELECT * FROM ${table}`)
      db.exec(`DROP TABLE ${table}`)
      db.exec(`ALTER TABLE ${tmp} RENAME TO ${table}`)
      for (const s of idx) db.exec(s)
      const bad = db.pragma('foreign_key_check') as unknown[]
      if (bad.length) throw new Error(`${table}: foreign key check failed after rebuild`)
    })()
  } finally { db.pragma('foreign_keys = ON') }
}
widenCheck('orders', `'cancelled','refunded')`, `'cancelled','refunded','held')`)
widenCheck('order_players', `'offered','cancelled')`, `'offered','cancelled','held')`)
// Boy / Girl, from the family's own registration — so next year's form fills it in. Rosters never carried it.
if (addColumn('kids', 'gender', `TEXT NOT NULL DEFAULT ''`))
  db.exec(`UPDATE kids SET gender = (SELECT op.gender FROM order_players op JOIN orders o ON o.id = op.order_id
    WHERE op.kid_id = kids.id AND op.gender IN ('Boy','Girl') ORDER BY o.created_at DESC LIMIT 1)
    WHERE EXISTS (SELECT 1 FROM order_players op WHERE op.kid_id = kids.id AND op.gender IN ('Boy','Girl'))`)
// Texting (2026-12-07): an outreach goes by email, text or both. A family row may have an email, a phone, or both.
addColumn('outreach', 'channel', `TEXT NOT NULL DEFAULT 'email' CHECK (channel IN ('email','text','both'))`)
addColumn('outreach', 'sms_body', `TEXT NOT NULL DEFAULT ''`)
if (!(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'outreach_messages'").get() as { sql: string }).sql.includes('sms_status')) {
  // Rebuild: phone-only families have no email, so (outreach, email) can't be unique any more — and email status gains 'none'.
  db.pragma('foreign_keys = OFF')
  try {
    db.transaction(() => {
      const cols = (db.prepare('PRAGMA table_info(outreach_messages)').all() as { name: string }[]).map((c) => c.name).join(', ')
      db.exec(`ALTER TABLE outreach_messages RENAME TO outreach_messages_old`)
      db.exec(`CREATE TABLE outreach_messages (
        id          TEXT PRIMARY KEY,
        outreach_id TEXT NOT NULL REFERENCES outreach(id) ON DELETE CASCADE,
        email       TEXT NOT NULL DEFAULT '',
        name        TEXT NOT NULL DEFAULT '',
        kid_ids     TEXT NOT NULL DEFAULT '[]',
        token       TEXT NOT NULL UNIQUE,
        status      TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','failed','exported','none')),
        provider_id TEXT,
        error       TEXT NOT NULL DEFAULT '',
        sent_at     TEXT,
        clicked_at  TEXT,
        reminders   INTEGER NOT NULL DEFAULT 0,
        reminded_at TEXT,
        phone       TEXT NOT NULL DEFAULT '',   -- E.164, '' = not texted
        sms_status  TEXT NOT NULL DEFAULT 'none' CHECK (sms_status IN ('none','queued','sent','delivered','failed','opted_out','exported')),
        sms_sid     TEXT,
        sms_error   TEXT NOT NULL DEFAULT '',
        sms_sent_at TEXT
      )`)
      db.exec(`INSERT INTO outreach_messages (${cols}) SELECT ${cols} FROM outreach_messages_old`)
      db.exec(`DROP TABLE outreach_messages_old`)
    })()
  } finally { db.pragma('foreign_keys = ON') }
}
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS outreach_messages_email ON outreach_messages(outreach_id, email) WHERE email <> ''`)
db.exec(`CREATE INDEX IF NOT EXISTS outreach_messages_phone ON outreach_messages(phone) WHERE phone <> ''`)
db.exec(`CREATE INDEX IF NOT EXISTS outreach_messages_sid ON outreach_messages(sms_sid) WHERE sms_sid IS NOT NULL`)
// Every text in or out: replies from parents show up in Outreach (and are forwarded to the reply-to inbox).
db.exec(`CREATE TABLE IF NOT EXISTS sms_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  at         TEXT NOT NULL DEFAULT (datetime('now')),
  direction  TEXT NOT NULL CHECK (direction IN ('in','out')),
  phone      TEXT NOT NULL,
  body       TEXT NOT NULL DEFAULT '',
  sid        TEXT,
  message_id TEXT,                         -- the outreach_messages row it belongs to, if any
  status     TEXT NOT NULL DEFAULT '',
  read_at    TEXT
)`)
db.exec(`CREATE INDEX IF NOT EXISTS sms_log_phone ON sms_log(phone, at)`)
// Parents who texted STOP (or whose carrier said so). Never texted again until they text START.
db.exec(`CREATE TABLE IF NOT EXISTS sms_optouts (phone TEXT PRIMARY KEY, at TEXT NOT NULL DEFAULT (datetime('now')), source TEXT NOT NULL DEFAULT '')`)
addColumn('outreach', 'kind', `TEXT NOT NULL DEFAULT 'register' CHECK (kind IN ('register','interest'))`)
addColumn('enrollments', 'intent', `TEXT NOT NULL DEFAULT '' CHECK (intent IN ('','yes','no','unsure'))`)
addColumn('enrollments', 'intent_at', 'TEXT')
// Who gave the answer: a family's own word ('family') outweighs a coach passing it on ('coach') or the league ('league').
addColumn('enrollments', 'intent_by', `TEXT NOT NULL DEFAULT ''`)
db.exec(`UPDATE enrollments SET intent_by = 'family' WHERE intent <> '' AND intent_by = '' AND EXISTS
  (SELECT 1 FROM audit a WHERE a.season_id = enrollments.season_id AND a.kid_id = enrollments.kid_id AND a.action = 'interest_answered' AND a.actor LIKE 'family:%')`)
// Returner protection: when a division's buffer (open seats less returners still to register and the waitlist)
// falls to protect_at or below, new players go to the waitlist. NULL = off.
addColumn('offerings', 'protect_at', 'INTEGER')
// Registration type: the annual spring league gets the returner machinery (held seats, protection, interest checks);
// summer and fall registrations are simple sign-ups. Existing registrations tied to a season are the spring league.
if (addColumn('campaigns', 'kind', `TEXT NOT NULL DEFAULT 'standard' CHECK (kind IN ('spring','standard'))`))
  db.prepare(`UPDATE campaigns SET kind = 'spring' WHERE season_id IS NOT NULL`).run()
// The line (2026-11-19): when a spring division's seats are spoken for, new families wait in line with a card saved
// (line_card) and the admin lets them in, guided by anticipated churn — the share of returners still expected who
// won't be back ({up, stay, div: {divisionId: {up, stay}}}, percents). Spring programs protect returners' seats.
addColumn('campaigns', 'line_card', `INTEGER NOT NULL DEFAULT 1`)
// Day-one seats: count the returners we anticipate won't return as open, so new families get in right away
// (up to that many) instead of waiting in line while returners register.
addColumn('campaigns', 'churn_seats', `INTEGER NOT NULL DEFAULT 0`)
addColumn('campaigns', 'line_message', `TEXT NOT NULL DEFAULT ''`) // what families in line are told ('' = the default)
if (addColumn('campaigns', 'churn', `TEXT NOT NULL DEFAULT '{}'`))
  db.exec(`UPDATE offerings SET protect_at = 0 WHERE protect_at IS NULL AND campaign_id IN (SELECT id FROM campaigns WHERE kind = 'spring')`)
addColumn('order_players', 'offer_expires_at', 'TEXT')
// Coaches (2026-11-17): each team's coach can be emailed when a player registers for their division, and signs in
// with this address to see their division's players. notify_coaches turns those emails off for a division.
addColumn('teams', 'coach_email', `TEXT NOT NULL DEFAULT ''`)
addColumn('teams', 'coach_phone', `TEXT NOT NULL DEFAULT ''`)
addColumn('divisions', 'notify_coaches', 'INTEGER NOT NULL DEFAULT 1')
// A sibling pick: set in advance in a team's chosen round so siblings play together; the draft skips that slot.
addColumn('picks', 'sibling', 'INTEGER NOT NULL DEFAULT 0')
// Linked players: two kids who must play on the same team share a link_id for the season; drafting one drafts both.
addColumn('enrollments', 'link_id', 'TEXT')

// Payment plans: the league's own interest-free installments, charged to the card saved at checkout.
addColumn('campaigns', 'plan_installments', 'INTEGER NOT NULL DEFAULT 0') // 0 = no plan; else total payments, the first at checkout
addColumn('campaigns', 'plan_final_date', 'TEXT')                         // YYYY-MM-DD: the last payment is due by then
addColumn('campaigns', 'plan_min_cents', 'INTEGER NOT NULL DEFAULT 0')    // offer a plan only on totals at least this much
addColumn('campaigns', 'plan_down_steps', "TEXT NOT NULL DEFAULT ''")     // JSON [{from: YYYY-MM-DD, cents}]: the per-player minimum from that date on (later sign-ups pay more up front)
addColumn('campaigns', 'plan_down_cents', 'INTEGER NOT NULL DEFAULT 0')   // >0: pay at least this per player at checkout, the rest monthly until plan_final_date (earlier sign-ups get more payments)
addColumn('orders', 'plan', 'INTEGER NOT NULL DEFAULT 0')
addColumn('orders', 'stripe_customer_id', 'TEXT')
addColumn('orders', 'stripe_pm_id', 'TEXT')
addColumn('orders', 'card_label', `TEXT NOT NULL DEFAULT ''`)
addColumn('orders', 'pay_token', 'TEXT')
addColumn('orders', 'last_reminder_at', 'TEXT')
db.exec(`CREATE TABLE IF NOT EXISTS installments (
  id               TEXT PRIMARY KEY,
  order_id         TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  seq              INTEGER NOT NULL,
  due_date         TEXT NOT NULL,                  -- YYYY-MM-DD, league time zone
  amount_cents     INTEGER NOT NULL,
  status           TEXT NOT NULL DEFAULT 'due' CHECK (status IN ('due','paid','failed','waived','void')),
  paid_at          TEXT,
  method           TEXT NOT NULL DEFAULT '',       -- card (at checkout) | auto | link | cash | check | other
  stripe_payment_id TEXT,
  attempts         INTEGER NOT NULL DEFAULT 0,     -- automatic charge attempts
  last_attempt_at  TEXT,
  next_attempt_at  TEXT,
  last_error       TEXT NOT NULL DEFAULT '',
  reminded_at      TEXT,                           -- the "coming up" email
  note             TEXT NOT NULL DEFAULT '',
  UNIQUE (order_id, seq)
)`)
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS orders_pay_token ON orders(pay_token) WHERE pay_token IS NOT NULL`)
// Collections history per order: every email, text, call, charge and note, automatic or by hand.
db.exec(`CREATE TABLE IF NOT EXISTS collection_log (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  at       TEXT NOT NULL,
  channel  TEXT NOT NULL CHECK (channel IN ('email','text','call','note','charge','payment')),
  kind     TEXT NOT NULL DEFAULT '',        -- upcoming | failed | reminder | custom | declined | charged | recorded | waived | moved ...
  subject  TEXT NOT NULL DEFAULT '',
  body     TEXT NOT NULL DEFAULT '',
  actor    TEXT NOT NULL DEFAULT '',
  ok       INTEGER NOT NULL DEFAULT 1,
  error    TEXT NOT NULL DEFAULT ''
)`)
db.exec(`CREATE INDEX IF NOT EXISTS collection_log_order ON collection_log(order_id, at)`)

// Family look-up on the registration form: a parent types their email, gets a 6-digit code, and their
// returning players are filled in. Codes and the short-lived session they unlock (hashes only).
db.exec(`CREATE TABLE IF NOT EXISTS family_codes (
  id         TEXT PRIMARY KEY,
  email      TEXT NOT NULL,
  code_hash  TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0,
  used       INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`)
db.exec(`CREATE INDEX IF NOT EXISTS family_codes_email ON family_codes(email, created_at)`)
db.exec(`CREATE TABLE IF NOT EXISTS family_tokens (
  token_hash TEXT PRIMARY KEY,
  email      TEXT NOT NULL,
  expires_at TEXT NOT NULL
)`)
// "Expected" became "Anticipated": nobody has answered yet — it's our assumption every returner comes back.
db.exec(`UPDATE enrollments SET status = 'Anticipated' WHERE status = 'Expected'`)

// Schedule: fields and cages (league-wide), and each division's game days and time slots per season.
db.exec(`CREATE TABLE IF NOT EXISTS sched_resources (
  id    TEXT PRIMARY KEY,
  name  TEXT NOT NULL,
  kind  TEXT NOT NULL DEFAULT 'field' CHECK (kind IN ('field','cage')),
  sort  INTEGER NOT NULL DEFAULT 0
)`)
{
  const seed = db.prepare('INSERT OR IGNORE INTO sched_resources (id, name, kind, sort) VALUES (?, ?, ?, ?)')
  ;([['major-field', 'Major Field', 'field'], ['minor-field', 'Minor Field', 'field'], ['rookie-field', 'Rookie Field', 'field'], ['tball-field', 'T-Ball Field', 'field'],
    ['major-cage', 'Major Cage', 'cage'], ['minor-cage', 'Minor Cage', 'cage'], ['soggy-bottom', 'Soggy Bottom', 'cage']] as const)
    .forEach(([id, name, kind], i) => seed.run(id, name, kind, i + 1))
}
db.exec(`CREATE TABLE IF NOT EXISTS sched_plans (
  id             TEXT PRIMARY KEY,
  season_id      TEXT NOT NULL REFERENCES seasons(id) ON DELETE CASCADE,
  division_id    TEXT NOT NULL UNIQUE REFERENCES divisions(id) ON DELETE CASCADE,
  games_per_team INTEGER NOT NULL,
  playoff_teams  INTEGER NOT NULL DEFAULT 0,          -- single elimination: 8 = quarterfinals, semifinals, final
  resource_id    TEXT NOT NULL REFERENCES sched_resources(id),  -- the field new games go on
  notes          TEXT NOT NULL DEFAULT '',
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
)`)
// A division's own weeknight game times (JSON [[start, end], …]); empty = the league standard.
if (!(db.prepare('PRAGMA table_info(sched_plans)').all() as { name: string }[]).some((c) => c.name === 'weeknight')) db.exec(`ALTER TABLE sched_plans ADD COLUMN weeknight TEXT NOT NULL DEFAULT ''`)
db.exec(`CREATE TABLE IF NOT EXISTS sched_slots (
  id          TEXT PRIMARY KEY,
  plan_id     TEXT NOT NULL REFERENCES sched_plans(id) ON DELETE CASCADE,
  resource_id TEXT NOT NULL REFERENCES sched_resources(id),
  date        TEXT NOT NULL,                      -- YYYY-MM-DD
  start       TEXT NOT NULL,                      -- HH:MM
  end         TEXT NOT NULL,
  kind        TEXT NOT NULL DEFAULT 'league' CHECK (kind IN ('league','r16','qf','sf','final')),
  note        TEXT NOT NULL DEFAULT ''
)`)
// 16-team brackets: older databases only allowed qf/sf/final — rebuild the table to allow a round of 16.
if (!(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'sched_slots'").get() as { sql: string }).sql.includes("'r16'")) {
  db.transaction(() => {
    db.exec(`ALTER TABLE sched_slots RENAME TO sched_slots_old`)
    db.exec(`CREATE TABLE sched_slots (
      id          TEXT PRIMARY KEY,
      plan_id     TEXT NOT NULL REFERENCES sched_plans(id) ON DELETE CASCADE,
      resource_id TEXT NOT NULL REFERENCES sched_resources(id),
      date        TEXT NOT NULL,
      start       TEXT NOT NULL,
      end         TEXT NOT NULL,
      kind        TEXT NOT NULL DEFAULT 'league' CHECK (kind IN ('league','r16','qf','sf','final')),
      note        TEXT NOT NULL DEFAULT ''
    )`)
    db.exec(`INSERT INTO sched_slots SELECT * FROM sched_slots_old`)
    db.exec(`DROP TABLE sched_slots_old`)
  })()
}
db.exec(`CREATE INDEX IF NOT EXISTS sched_slots_plan ON sched_slots(plan_id, date, start)`)
db.exec(`CREATE INDEX IF NOT EXISTS sched_slots_field ON sched_slots(resource_id, date)`)
db.exec(`CREATE TABLE IF NOT EXISTS sched_days (
  plan_id TEXT NOT NULL REFERENCES sched_plans(id) ON DELETE CASCADE,
  date    TEXT NOT NULL,
  kind    TEXT NOT NULL CHECK (kind IN ('off','rain','note')),
  label   TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (plan_id, date)
)`)

// Every email sent to a registering family, exactly as sent (confirmations, waitlist offers, payment-plan
// emails), so the league can open any registration and see what the family received.
db.exec(`CREATE TABLE IF NOT EXISTS order_emails (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id    TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL,                  -- confirmation | offer | declined | upcoming | failed | reminder | custom
  to_email    TEXT NOT NULL,
  subject     TEXT NOT NULL,
  text        TEXT NOT NULL,
  html        TEXT NOT NULL,
  sent_at     TEXT NOT NULL,
  ok          INTEGER NOT NULL,
  error       TEXT NOT NULL DEFAULT '',
  provider_id TEXT,                           -- Resend's id
  actor       TEXT NOT NULL DEFAULT ''
)`)
db.exec(`CREATE INDEX IF NOT EXISTS order_emails_order ON order_emails(order_id, sent_at)`)
// The status a player's confirmation email covered (registered / waitlisted): a new one goes out when it changes.
addColumn('order_players', 'confirmed_status', 'TEXT')
// What new families are told before they pay (spring league: they may end up on a waitlist). Empty = no notice.
addColumn('campaigns', 'new_notice', `TEXT NOT NULL DEFAULT ''`)
// The league can put a paid player on its waitlist after the fact (new players, once returners are counted):
// 'waitlist' pauses their family's plan payments until they're accepted; 'not_placed' = refunded and out.
addColumn('order_players', 'league_hold', `TEXT NOT NULL DEFAULT ''`)
addColumn('order_players', 'refunded_cents', 'INTEGER NOT NULL DEFAULT 0')
// Waitlist with a deposit: a player who goes onto the waitlist pays at least the plan minimum to hold their place
// (more if the family likes); they're placed on hold (league_hold) and refunded in full if not placed.
addColumn('campaigns', 'line_deposit', 'INTEGER NOT NULL DEFAULT 0')
// A player the league must never contact a family about again (e.g. a child who has passed away): no outreach,
// reminders, registration pre-fill, sibling offers, coach rosters or roll-over. The reason is for admins only.
addColumn('kids', 'no_contact', `TEXT NOT NULL DEFAULT ''`)
// Payment-plan price lock: this returner keeps the campaign's starting per-player minimum after it steps up (families waiting on assistance).
addColumn('enrollments', 'plan_lock', `INTEGER NOT NULL DEFAULT 0`)
// What each coach wants emailed (by email). No row = the defaults: every registration and waitlist join,
// in their own division and its partner (Majors + Minors).
db.exec(`CREATE TABLE IF NOT EXISTS coach_prefs (
  email      TEXT PRIMARY KEY,
  regs       TEXT NOT NULL DEFAULT 'each' CHECK (regs IN ('each','daily','off')),
  waitlist   INTEGER NOT NULL DEFAULT 1,
  partner    INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_by TEXT NOT NULL DEFAULT ''
)`)
// Registrations waiting for a coach's once-a-day summary.
db.exec(`CREATE TABLE IF NOT EXISTS coach_digest (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  email      TEXT NOT NULL,
  season_id  TEXT NOT NULL,
  day        TEXT NOT NULL,             -- league date it was queued
  waiting    INTEGER NOT NULL DEFAULT 0,
  name       TEXT NOT NULL,
  division   TEXT NOT NULL,
  facts      TEXT NOT NULL DEFAULT '',
  coach_name TEXT NOT NULL DEFAULT '',
  teams      TEXT NOT NULL DEFAULT '',
  sent_at    TEXT
)`)
db.exec(`CREATE INDEX IF NOT EXISTS coach_digest_open ON coach_digest(sent_at, day)`)
// Fayette County registration assistance: players the city approved for a season. They pay only the
// fees tagged 'assist-pays' (LFUCG); the rest is covered. A new player is added by name alone and
// recognised when their family registers them.
db.exec(`CREATE TABLE IF NOT EXISTS assistance (
  id          TEXT PRIMARY KEY,
  season_id   TEXT NOT NULL REFERENCES seasons(id),
  kid_id      TEXT NOT NULL REFERENCES kids(id) ON DELETE CASCADE,
  approved_at TEXT NOT NULL DEFAULT (datetime('now')),
  approved_by TEXT NOT NULL DEFAULT '',
  note        TEXT NOT NULL DEFAULT '',
  UNIQUE (season_id, kid_id)
)`)
addColumn('order_players', 'assisted', `INTEGER NOT NULL DEFAULT 0`)
