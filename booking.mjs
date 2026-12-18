import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { bookingPage, confirmationEmail } from './booking-page.mjs';
import { sessionLabel, upcomingSessions } from './timetable.mjs';

const cutoff = 2 * 60 * 60 * 1000;
const languageFor = value => value === 'en' ? 'en' : 'de';
const requestIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function createBookingServer({ databasePath, now = () => new Date(), capacity, sendConfirmation }) {
  if (!Number.isSafeInteger(capacity) || capacity < 1) throw new Error('Capacity must be a positive integer');
  const db = new DatabaseSync(databasePath, { timeout: 5000 });
  db.exec(`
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
  `);
  const counts = db.prepare('SELECT session, count(*) AS total FROM bookings GROUP BY session');
  const reserve = db.prepare(`
    INSERT INTO bookings (request, session, name, email, lang, label)
    SELECT ?, ?, ?, ?, ?, ?
    WHERE ? < ? - ?
      AND (SELECT count(*) FROM bookings WHERE session = ?) < ?
    ON CONFLICT(request) DO NOTHING
  `);
  const find = db.prepare('SELECT * FROM bookings WHERE request = ?');
  const emailed = db.prepare('UPDATE bookings SET emailed = 1 WHERE request = ?');
  const sending = new Map();

  function availableSessions(instant) {
    const totals = new Map(counts.all().map(row => [row.session, row.total]));
    return upcomingSessions(instant).filter(session =>
      instant.getTime() < session.start - cutoff && (totals.get(session.id) ?? 0) < capacity);
  }

  async function deliver(booking) {
    let delivery = sending.get(booking.request);
    if (!delivery) {
      delivery = Promise.resolve()
        .then(() => sendConfirmation(confirmationEmail(booking), booking.request))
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
      if (req.headers['content-type']?.split(';')[0] !== 'application/x-www-form-urlencoded') {
        res.writeHead(415).end();
        return;
      }

      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 8192) {
          res.writeHead(413, { Connection: 'close' }).end();
          return;
        }
      }
      const form = new URLSearchParams(body);
      const language = languageFor(form.get('lang'));
      const id = form.get('request') ?? '';
      const values = {
        session: form.get('session') ?? '',
        name: form.get('name')?.trim() ?? '',
        email: form.get('email')?.trim() ?? '',
        lang: language,
      };
      const retryForm = (status, outcome) => page(status, language, {
        outcome, request: randomUUID(), sessions: availableSessions(now()), values,
      });
      if (!requestIdPattern.test(id) || !values.name || values.name.length > 100 ||
          values.email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.email)) {
        retryForm(400, 'invalid');
        return;
      }

      const instant = now();
      const session = upcomingSessions(instant).find(candidate => candidate.id === values.session);
      if (session) {
        // A single SQLite write statement checks capacity and reserves the spot atomically.
        reserve.run(id, values.session, values.name, values.email, language,
          sessionLabel(session, language), instant.getTime(), session.start, cutoff, session.id, capacity);
      }
      const booking = find.get(id);
      if (!booking || Object.entries(values).some(([field, value]) => booking[field] !== value)) {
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
