import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { bookingPage, confirmationEmail } from './booking-page.mjs';
import { oberurselDate, sessionLabel, upcomingSessions } from './timetable.mjs';

import { readForm } from './http-form.mjs';
import { ownerRoutes } from './owner.mjs';

import { checkInRoutes } from './check-in.mjs';
import { sessionCancellations } from './session-cancellation.mjs';
import { migrateTrialIdentity } from './trial-identity.mjs';
import { migrateFollowUps, trialFollowUps } from './trial-follow-ups.mjs';
import { migratePilotOutcomes } from './pilot-outcomes.mjs';

const cutoff = 2 * 60 * 60 * 1000;
const languageFor = value => value === 'en' ? 'en' : 'de';
const requestIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function createBookingServer({
  databasePath, now = () => new Date(), capacity, sendConfirmation, owners = {}, secureCookies = false,
  waivers, publicOrigin, gymKey, followUpIntervalMs = 0, introVideoUrl,
}) {
  if (!Number.isSafeInteger(capacity) || capacity < 1) throw new Error('Capacity must be a positive integer');
  if (introVideoUrl) {
    const video = URL.canParse(introVideoUrl) ? new URL(introVideoUrl) : null;
    if (video?.protocol !== 'https:' || video.username || video.password) {
      throw new Error('BOOKING_INTRO_VIDEO_URL must be an HTTPS URL without embedded credentials');
    }
    introVideoUrl = video.href;
  }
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
  for (const column of ['participant_type', 'class_type', 'check_in_code', 'checked_in_at', 'cancel_code', 'cancelled_at', 'replaces_booking', 'registered_on']) {
    if (!columns.has(column)) db.exec(`ALTER TABLE bookings ADD COLUMN ${column} TEXT`);
  }
  if (!columns.has('entry_source')) db.exec("ALTER TABLE bookings ADD COLUMN entry_source TEXT NOT NULL DEFAULT 'website'");
  if (!columns.has('attendance_status')) db.exec("ALTER TABLE bookings ADD COLUMN attendance_status TEXT NOT NULL DEFAULT 'pending'");
  if (!columns.has('booking_channel')) {
    db.exec("ALTER TABLE bookings ADD COLUMN booking_channel TEXT NOT NULL DEFAULT 'website'");
    db.exec("UPDATE bookings SET booking_channel = 'gym_qr' WHERE entry_source = 'gym_qr'");
  }
  if (!columns.has('admitted_at')) db.exec('ALTER TABLE bookings ADD COLUMN admitted_at TEXT');
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS bookings_check_in_code ON bookings(check_in_code);
    CREATE UNIQUE INDEX IF NOT EXISTS bookings_cancel_code ON bookings(cancel_code);
    CREATE UNIQUE INDEX IF NOT EXISTS bookings_replaces_booking ON bookings(replaces_booking);
    CREATE TABLE IF NOT EXISTS signed_waivers (
      booking TEXT PRIMARY KEY NOT NULL REFERENCES bookings(request),
      signer TEXT NOT NULL,
      signer_role TEXT NOT NULL,
      version TEXT NOT NULL,
      lang TEXT NOT NULL,
      wording TEXT NOT NULL,
      signed_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS cancelled_sessions (
      session TEXT PRIMARY KEY NOT NULL,
      label TEXT NOT NULL,
      cancelled_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS session_cancellation_notices (
      booking TEXT PRIMARY KEY NOT NULL REFERENCES bookings(request),
      origin TEXT NOT NULL,
      first_attempt_at INTEGER,
      sent_at TEXT
    );
    CREATE TABLE IF NOT EXISTS return_visits (
      id TEXT PRIMARY KEY NOT NULL,
      trial TEXT NOT NULL REFERENCES bookings(request),
      visit_at TEXT NOT NULL,
      UNIQUE (trial, visit_at)
    );
    CREATE TABLE IF NOT EXISTS trial_memberships (
      trial TEXT PRIMARY KEY NOT NULL REFERENCES bookings(request),
      paid_on TEXT NOT NULL
    );
  `);
  migrateTrialIdentity(db);
  migrateFollowUps(db);
  migratePilotOutcomes(db);
  db.exec('COMMIT');
  const followUps = trialFollowUps({ db, now, publicOrigin, sendConfirmation });
  const handleCheckIn = checkInRoutes({ db, waivers, now, gymKey, secureCookies });
  const counts = db.prepare(`
    SELECT session, count(*) AS total FROM bookings
    WHERE cancelled_at IS NULL AND (booking_channel = 'website' OR admitted_at IS NOT NULL) GROUP BY session
  `);
  const rules = db.prepare('SELECT * FROM trial_session_rules');
  const blockedDates = db.prepare('SELECT date FROM blocked_trial_dates');
  const cancelledSessions = db.prepare('SELECT session FROM cancelled_sessions');
  const cancellations = sessionCancellations({ db, now, publicOrigin, sendConfirmation });
  const handleOwner = ownerRoutes({ db, owners, now, capacity, secureCookies, cancellations, publicOrigin });
  const reserve = db.prepare(`
    INSERT INTO bookings (request, session, name, email, lang, label, participant_type, class_type, check_in_code,
      cancel_code, entry_source, replaces_booking, registered_on)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
    WHERE ? < ? - ?
      AND (? IS NULL OR EXISTS (
        SELECT 1 FROM bookings AS previous WHERE previous.request = ?
          AND (previous.cancelled_at IS NOT NULL OR previous.attendance_status = 'no_show')
      ))
      AND NOT EXISTS (SELECT 1 FROM blocked_trial_dates WHERE date = ?)
      AND NOT EXISTS (SELECT 1 FROM cancelled_sessions WHERE session = ?)
      AND coalesce((SELECT eligible FROM trial_session_rules WHERE session = ?), 1) = 1
      AND (SELECT count(*) FROM bookings WHERE session = ? AND cancelled_at IS NULL AND (booking_channel = 'website' OR admitted_at IS NOT NULL)) <
        coalesce((SELECT capacity FROM trial_session_rules WHERE session = ?), ?)
    ON CONFLICT DO NOTHING
  `);
  const find = db.prepare('SELECT * FROM bookings WHERE request = ?');
  const findByCancelCode = db.prepare("SELECT * FROM bookings WHERE cancel_code = ?");
  const findReplacement = db.prepare('SELECT * FROM bookings WHERE replaces_booking = ?');
  const cancel = db.prepare('UPDATE bookings SET cancelled_at = ? WHERE request = ? AND cancelled_at IS NULL');
  const emailed = db.prepare('UPDATE bookings SET emailed = 1 WHERE request = ?');
  const sending = new Map();

  function availableSessions(instant) {
    const totals = new Map(counts.all().map(row => [row.session, row.total]));
    const bySession = new Map(rules.all().map(rule => [rule.session, rule]));
    const cancelled = new Set(cancelledSessions.all().map(row => row.session));
    const blocked = new Set(blockedDates.all().map(row => row.date));
    return upcomingSessions(instant).filter(session => {
      const rule = bySession.get(session.id);
      return instant.getTime() < session.start - cutoff
        && !blocked.has(session.id.slice(0, 10))
        && !cancelled.has(session.id)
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
      res.writeHead(status, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Frame-Options': 'DENY',
        'X-Robots-Tag': 'noindex',
      });
      res.end(bookingPage(language, { ...options, introVideoUrl }));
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
      const preferences = /^\/email-preferences\/([a-f0-9]{48})$/.exec(url.pathname);
      if (preferences) return followUps.preferences(req, res, preferences[1], url.searchParams.get('lang'));
      const cancelPath = /^\/cancel\/([a-f0-9]{48})(\/rebook)?$/.exec(url.pathname);
      const previous = cancelPath ? findByCancelCode.get(cancelPath[1]) : undefined;
      if (url.pathname !== '/' && !previous) {
        res.writeHead(404).end();
        return;
      }

      if (previous && !cancelPath[2]) {
        if (previous.booking_channel !== 'website') return res.writeHead(404).end();
        if (req.method === 'POST') {
          if (req.headers['sec-fetch-site'] === 'cross-site') return res.writeHead(403).end();
          cancel.run(now().toISOString(), previous.request);
          res.writeHead(303, { Location: url.pathname, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }).end();
        } else if (req.method === 'GET') {
          page(200, previous.lang, {
            outcome: previous.cancelled_at ? 'cancelled' : 'cancel',
            values: previous,
            action: url.pathname,
          });
        } else {
          res.writeHead(405, { Allow: 'GET, POST' }).end();
        }
        return;
      }

      const replacementOnLink = previous && findReplacement.get(previous.request);
      if (previous && !previous.cancelled_at && previous.attendance_status !== 'no_show' && !replacementOnLink) {
        return res.writeHead(409).end();
      }
      const action = url.pathname;
      const pageLanguage = previous?.lang ?? languageFor(url.searchParams.get('lang'));
      const sessionOptions = () => availableSessions(now()).filter(session =>
        previous?.participant_type !== 'adult' || !session.children);
      if (req.method === 'GET') {
        const replacement = replacementOnLink;
        if (replacement && !replacement.cancelled_at && !replacement.emailed) {
          page(200, pageLanguage, {
            outcome: 'pending', request: replacement.request, values: replacement, action, previous,
          });
          return;
        }
        page(200, pageLanguage, {
          outcome: replacement ? 'alreadyRebooked' : undefined,
          sessions: sessionOptions(), request: randomUUID(), action, previous,
        });
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { Allow: 'GET, POST' }).end();
        return;
      }
      const form = await readForm(req, res);
      if (!form) return;
      const language = previous?.lang ?? languageFor(form.get('lang'));
      const id = form.get('request') ?? '';
      const values = {
        session: form.get('session') ?? '',
        name: previous?.name ?? form.get('name')?.trim() ?? '',
        email: previous?.email ?? form.get('email')?.trim() ?? '',
        lang: language,
        participant_type: previous?.participant_type ?? form.get('participantType') ?? (find.get(id)?.participant_type === null ? 'adult' : ''),
      };
      const retryForm = (status, outcome) => page(status, language, {
        outcome, request: randomUUID(), sessions: sessionOptions(), values, previous, action,
      });
      if (!['adult', 'minor'].includes(values.participant_type) || !requestIdPattern.test(id) || !values.name || values.name.length > 100 ||
          values.email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.email)) {
        retryForm(400, 'invalid');
        return;
      }

      const replacement = previous && findReplacement.get(previous.request);
      if (replacement && replacement.request !== id) {
        page(409, language, { outcome: 'alreadyRebooked', previous, action });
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
          randomBytes(24).toString('hex'), randomBytes(24).toString('hex'),
          previous?.entry_source ?? 'website', previous?.request ?? null, oberurselDate(instant),
          instant.getTime(), session.start, cutoff, previous?.request ?? null, previous?.request ?? null,
          session.id.slice(0, 10), session.id, session.id, session.id, session.id, capacity);
      }
      const booking = find.get(id);
      if (!booking || booking.cancelled_at || booking.booking_channel !== 'website' ||
          booking.replaces_booking !== (previous?.request ?? null) || Object.entries(values).some(([field, value]) => (booking[field] ?? (field === 'participant_type' ? 'adult' : null)) !== value)) {
        retryForm(409, 'unavailable');
        return;
      }

      if (!booking.emailed) {
        try {
          await deliver(booking);
        } catch {
          page(503, language, { outcome: 'pending', request: id, values: booking, action, previous });
          return;
        }
      }
      page(201, language, { outcome: 'confirmed', values: booking });
    } catch {
      res.writeHead(500).end();
    }
  });
  let followUpTimer;
  server.runTrialFollowUps = followUps.run;
  if (followUpIntervalMs > 0) {
    server.once('listening', () => {
      const run = () => followUps.run().catch(error => console.error('Trial email dispatch failed:', error.message));
      followUpTimer = setInterval(run, followUpIntervalMs);
      followUpTimer.unref();
      void run();
    });
  }
  server.once('close', () => {
    clearInterval(followUpTimer);
    void followUps.stop().finally(() => db.close());
  });
  return server;
}
