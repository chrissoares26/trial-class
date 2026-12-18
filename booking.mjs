import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { bookingPage, confirmationEmail } from './booking-page.mjs';
import { sessionLabel, upcomingSessions } from './timetable.mjs';

import { readForm } from './http-form.mjs';
import { ownerRoutes } from './owner.mjs';

import { checkInRoutes } from './check-in.mjs';

const cutoff = 2 * 60 * 60 * 1000;
const languageFor = value => value === 'en' ? 'en' : 'de';
const requestIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function createBookingServer({ databasePath, now = () => new Date(), capacity, sendConfirmation, owners = {}, secureCookies = false, waivers, publicOrigin, gymKey }) {
  if (!Number.isSafeInteger(capacity) || capacity < 1) throw new Error('Capacity must be a positive integer');
  const db = new DatabaseSync(databasePath, { timeout: 5000 });
  db.exec(`
    BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS bookings (
      request TEXT PRIMARY KEY NOT NULL,
      session TEXT NOT NULL,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      lang TEXT NOT NULL,
      label TEXT NOT NULL,
      emailed INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS bookings_session ON bookings(session);
    CREATE TABLE IF NOT EXISTS trial_session_rules (
      session TEXT PRIMARY KEY NOT NULL,
      eligible INTEGER NOT NULL,
      capacity INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS blocked_trial_dates (date TEXT PRIMARY KEY NOT NULL);
  `);
  const columns = new Set(db.prepare('PRAGMA table_info(bookings)').all().map(row => row.name));
  for (const column of ['participant_type', 'class_type', 'check_in_code', 'checked_in_at']) {
    if (!columns.has(column)) db.exec(`ALTER TABLE bookings ADD COLUMN ${column} TEXT`);
  }
  if (!columns.has('entry_source')) db.exec("ALTER TABLE bookings ADD COLUMN entry_source TEXT NOT NULL DEFAULT 'website'");
  if (!columns.has('admitted_at')) db.exec('ALTER TABLE bookings ADD COLUMN admitted_at TEXT');
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS bookings_check_in_code ON bookings(check_in_code);
    CREATE TABLE IF NOT EXISTS signed_waivers (
      booking TEXT PRIMARY KEY NOT NULL REFERENCES bookings(request),
      signer TEXT NOT NULL,
      signer_role TEXT NOT NULL,
      version TEXT NOT NULL,
      lang TEXT NOT NULL,
      wording TEXT NOT NULL,
      signed_at TEXT NOT NULL
    );
    COMMIT;
  `);
  const handleCheckIn = checkInRoutes({ db, waivers, now, gymKey, secureCookies });
  const counts = db.prepare(`
    SELECT session, count(*) AS total FROM bookings
    WHERE entry_source = 'website' OR admitted_at IS NOT NULL GROUP BY session
  `);
  const rules = db.prepare('SELECT * FROM trial_session_rules');
  const blockedDates = db.prepare('SELECT date FROM blocked_trial_dates');
  const handleOwner = ownerRoutes({ db, owners, now, capacity, secureCookies });
  const reserve = db.prepare(`
    INSERT INTO bookings (request, session, name, email, lang, label, participant_type, class_type, check_in_code)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
    WHERE ? < ? - ?
      AND NOT EXISTS (SELECT 1 FROM blocked_trial_dates WHERE date = ?)
      AND coalesce((SELECT eligible FROM trial_session_rules WHERE session = ?), 1) = 1
      AND (SELECT count(*) FROM bookings WHERE session = ? AND (entry_source = 'website' OR admitted_at IS NOT NULL)) <
        coalesce((SELECT capacity FROM trial_session_rules WHERE session = ?), ?)
    ON CONFLICT(request) DO NOTHING
  `);
  const find = db.prepare('SELECT * FROM bookings WHERE request = ?');
  const emailed = db.prepare('UPDATE bookings SET emailed = 1 WHERE request = ?');
  const sending = new Map();

  function availableSessions(instant) {
    const totals = new Map(counts.all().map(row => [row.session, row.total]));
    const bySession = new Map(rules.all().map(rule => [rule.session, rule]));
    const blocked = new Set(blockedDates.all().map(row => row.date));
    return upcomingSessions(instant).filter(session => {
      const rule = bySession.get(session.id);
      return instant.getTime() < session.start - cutoff
        && !blocked.has(session.id.slice(0, 10))
        && (rule?.eligible ?? true)
        && (totals.get(session.id) ?? 0) < (rule?.capacity ?? capacity);
    });
  }

  async function deliver(booking) {
    let delivery = sending.get(booking.request);
    if (!delivery) {
      delivery = Promise.resolve()
        .then(() => sendConfirmation(confirmationEmail(booking, publicOrigin), booking.request))
        .then(() => emailed.run(booking.request))
        .finally(() => sending.delete(booking.request));
      sending.set(booking.request, delivery);
    }
    await delivery;
  }

  const server = createServer(async (req, res) => {
    const page = (status, language, options) => {
      res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(bookingPage(language, options));
    };
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/owner' || url.pathname.startsWith('/owner/')) {
        await handleOwner(req, res, url);
        return;
      }
      if (url.pathname === '/check-in' || url.pathname.startsWith('/check-in/')) {
        await handleCheckIn(req, res, url);
        return;
      }
      if (url.pathname !== '/') {
        res.writeHead(404).end();
        return;
      }
      if (req.method === 'GET') {
        page(200, languageFor(url.searchParams.get('lang')), {
          sessions: availableSessions(now()), request: randomUUID(),
        });
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { Allow: 'GET, POST' }).end();
        return;
      }
      const form = await readForm(req, res);
      if (!form) return;
      const language = languageFor(form.get('lang'));
      const id = form.get('request') ?? '';
      const values = {
        session: form.get('session') ?? '',
        name: form.get('name')?.trim() ?? '',
        email: form.get('email')?.trim() ?? '',
        lang: language,
        participant_type: form.get('participantType') ?? (find.get(id)?.participant_type === null ? 'adult' : ''),
      };
      const retryForm = (status, outcome) => page(status, language, {
        outcome, request: randomUUID(), sessions: availableSessions(now()), values,
      });
      if (!['adult', 'minor'].includes(values.participant_type) || !requestIdPattern.test(id) || !values.name || values.name.length > 100 ||
          values.email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.email)) {
        retryForm(400, 'invalid');
        return;
      }

      const instant = now();
      const session = upcomingSessions(instant).find(candidate => candidate.id === values.session);
      if (session?.children && values.participant_type !== 'minor') {
        retryForm(400, 'invalid');
        return;
      }
      if (session) {
        // A single SQLite write statement checks capacity and reserves the spot atomically.
        reserve.run(id, values.session, values.name, values.email, language,
          sessionLabel(session, language), values.participant_type,
          session.children ? `${session.style} children` : `${session.style} adults`,
          randomBytes(24).toString('hex'), instant.getTime(), session.start, cutoff,
          session.id.slice(0, 10), session.id, session.id, session.id, capacity);
      }
      const booking = find.get(id);
      if (!booking || booking.entry_source !== 'website' || Object.entries(values).some(([field, value]) => (booking[field] ?? (field === 'participant_type' ? 'adult' : null)) !== value)) {
        retryForm(409, 'unavailable');
        return;
      }

      if (!booking.emailed) {
        try {
          await deliver(booking);
        } catch {
          page(503, language, { outcome: 'pending', request: id, values: booking });
          return;
        }
      }
      page(201, language, { outcome: 'confirmed', values: booking });
    } catch {
      res.writeHead(500).end();
    }
  });
  server.once('close', () => db.close());
  return server;
}
