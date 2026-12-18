import { randomBytes } from 'node:crypto';
import { bookingPage } from './booking-page.mjs';
import { oberurselDate } from './timetable.mjs';
import { repeatTrialCandidates } from './trial-identity.mjs';

const retryDelay = 60_000;
const retryWindow = 23 * 60 * 60 * 1000;
const clock = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const messages = {
  de: {
    first: 'Danke für dein erstes Training',
    firstBody: 'Schön, dass du zum Probetraining da warst. Wenn du wiederkommen möchtest, hilft dir das Team gerne bei der Wahl des nächsten Trainings.',
    noShow: 'Wähle einen neuen Termin für dein Probetraining',
    noShowBody: 'Falls du dein erstes Training nachholen möchtest, kannst du hier einen neuen Termin wählen.',
    optOut: 'Optionale E-Mails abbestellen',
  },
  en: {
    first: 'Thanks for coming to your first class',
    firstBody: 'Thanks for joining us for a trial class. If you’d like to come back, ask the team about choosing your next class.',
    noShow: 'Choose a new trial session',
    noShowBody: 'If you’d still like to try your first class, use this link to choose another session.',
    optOut: 'Unsubscribe from optional trial emails',
  },
};

export function migrateFollowUps(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS trial_email_preferences (
      recipient TEXT PRIMARY KEY NOT NULL,
      code TEXT UNIQUE NOT NULL,
      opted_out_at TEXT
    );
    CREATE TABLE IF NOT EXISTS trial_email_delivery (
      trial TEXT NOT NULL REFERENCES trial_groups(root),
      kind TEXT NOT NULL,
      trigger_booking TEXT NOT NULL REFERENCES bookings(request),
      payload TEXT NOT NULL,
      first_attempt_at INTEGER NOT NULL,
      last_attempt_at INTEGER NOT NULL,
      sent_at TEXT,
      PRIMARY KEY (trial, kind)
    );
  `);
}

export function trialFollowUps({ db, now, publicOrigin, sendConfirmation }) {
  const { candidates } = repeatTrialCandidates(db);
  const roots = db.prepare('SELECT root FROM trial_groups WHERE merged_into IS NULL ORDER BY registration_order');
  const currentTrial = db.prepare('SELECT * FROM trial_groups WHERE root = ? AND merged_into IS NULL');
  const booking = db.prepare('SELECT * FROM bookings WHERE request = ?');
  const delivered = db.prepare(`
    SELECT delivery.* FROM trial_email_delivery AS delivery JOIN booking_trials AS identity ON identity.booking = delivery.trial
    WHERE identity.trial = ? AND delivery.kind = ?
    ORDER BY delivery.sent_at IS NULL, delivery.first_attempt_at
  `);
  const first = db.prepare('SELECT min(visit_at) AS time FROM trial_attendance WHERE trial = ?');
  const attendedAt = db.prepare(`
    SELECT bookings.* FROM booking_trials JOIN bookings ON bookings.request = booking_trials.booking
    WHERE trial = ? AND attendance_status = 'attended' AND cancelled_at IS NULL
      AND substr(session, 1, 10) || 'T' || substr(session, 12, 2) || ':' || substr(session, 14, 2) = ?
    ORDER BY bookings.rowid LIMIT 1
  `);
  const noShow = db.prepare(`
    SELECT bookings.* FROM booking_trials JOIN bookings ON bookings.request = booking_trials.booking
    WHERE trial = ? AND attendance_status = 'no_show' AND cancelled_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM bookings AS replacement
        WHERE replacement.replaces_booking = bookings.request)
    ORDER BY session, bookings.rowid LIMIT 1
  `);
  const membership = db.prepare('SELECT 1 FROM trial_memberships WHERE trial = ?');
  const preference = db.prepare('SELECT * FROM trial_email_preferences WHERE recipient = ?');
  const preferenceByCode = db.prepare('SELECT * FROM trial_email_preferences WHERE code = ?');
  const createPreference = db.prepare('INSERT INTO trial_email_preferences (recipient, code) VALUES (?, ?)');
  const optOut = db.prepare('UPDATE trial_email_preferences SET opted_out_at = coalesce(opted_out_at, ?) WHERE code = ?');
  const addCancelCode = db.prepare('UPDATE bookings SET cancel_code = ? WHERE request = ? AND cancel_code IS NULL');
  const insert = db.prepare(`
    INSERT INTO trial_email_delivery (trial, kind, trigger_booking, payload, first_attempt_at, last_attempt_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const retry = db.prepare('UPDATE trial_email_delivery SET last_attempt_at = ? WHERE trial = ? AND kind = ?');
  const markSent = db.prepare('UPDATE trial_email_delivery SET sent_at = ? WHERE trial = ? AND kind = ?');
  let active;
  let stopping = false;

  function claim(root) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const delivery = selectDelivery(root);
      db.exec('COMMIT');
      return delivery;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function selectDelivery(root) {
    const instant = now();
    const localNow = `${oberurselDate(instant)}T${clock.format(instant)}`;
    const timestamp = instant.getTime();
    if (!currentTrial.get(root) || membership.get(root) ||
        candidates().some(pair => pair.some(entry => entry.root === root))) return;

    const firstAttendance = first.get(root).time;
    let trigger;
    let kind;
    let sendDate;
    if (firstAttendance) {
      sendDate = new Date(Date.parse(`${firstAttendance.slice(0, 10)}T00:00:00Z`) + 86_400_000)
        .toISOString().slice(0, 10);
      if (localNow < `${sendDate}T09:00`) return;
      kind = 'first';
      trigger = attendedAt.get(root, firstAttendance) ?? booking.get(root);
    } else {
      kind = 'noShow';
      trigger = noShow.get(root);
    }
    if (!trigger) return;
    const recipient = trigger.email.trim().toLowerCase();
    let pref = preference.get(recipient);
    if (pref?.opted_out_at) return;

    const earlier = delivered.all(root, kind);
    if (earlier.some(item => item.sent_at)) return;
    if (earlier.length) {
      // An ambiguous prior send shares its original key and payload across a merge.
      // If that payload is no longer applicable, do not risk sending a second message.
      const delivery = earlier[0];
      if (delivery.trigger_booking !== trigger.request || timestamp - delivery.first_attempt_at >= retryWindow ||
          timestamp - delivery.last_attempt_at < retryDelay) return;
      retry.run(timestamp, delivery.trial, kind);
      return delivery;
    }
    if (sendDate && sendDate !== localNow.slice(0, 10)) return;

    if (!pref) {
      const code = randomBytes(24).toString('hex');
      createPreference.run(recipient, code);
      pref = { code };
    }
    const words = messages[trigger.lang];
    const text = [kind === 'first' ? words.firstBody : words.noShowBody];
    if (kind === 'noShow') {
      const code = trigger.cancel_code ?? randomBytes(24).toString('hex');
      if (!trigger.cancel_code) addCancelCode.run(code, trigger.request);
      text.push(`${publicOrigin}/cancel/${code}/rebook`);
    }
    text.push(`${words.optOut}\n${publicOrigin}/email-preferences/${pref.code}?lang=${trigger.lang}`);
    const payload = JSON.stringify({
      to: trigger.email,
      subject: `VIBES BJJ · ${words[kind]}`,
      text: text.join('\n\n'),
    });
    insert.run(root, kind, trigger.request, payload, timestamp, timestamp);
    return { trial: root, kind, payload };
  }

  async function dispatch() {
    for (const { root } of roots.all()) {
      if (stopping) break;
      const delivery = claim(root);
      if (!delivery) continue;
      try {
        await sendConfirmation(JSON.parse(delivery.payload), `trial-follow-up/${delivery.kind}/${delivery.trial}`);
      } catch {
        continue;
      }
      markSent.run(now().toISOString(), delivery.trial, delivery.kind);
    }
  }

  function run() {
    if (stopping || !publicOrigin) return Promise.resolve();
    active ??= dispatch().finally(() => { active = undefined; });
    return active;
  }

  function stop() {
    stopping = true;
    return active?.catch(() => {}) ?? Promise.resolve();
  }

  function preferences(req, res, code, requestedLanguage) {
    const pref = preferenceByCode.get(code);
    if (!pref) return res.writeHead(404).end();
    if (req.method !== 'GET' && req.method !== 'POST') return res.writeHead(405, { Allow: 'GET, POST' }).end();
    if (req.method === 'POST' && req.headers['sec-fetch-site'] === 'cross-site') return res.writeHead(403).end();
    if (req.method === 'POST') optOut.run(now().toISOString(), code);
    const language = requestedLanguage === 'en' ? 'en' : 'de';
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', 'X-Robots-Tag': 'noindex',
    });
    res.end(bookingPage(language, {
      outcome: pref.opted_out_at || req.method === 'POST' ? 'optedOut' : 'optOut',
      action: `/email-preferences/${code}?lang=${language}`,
    }));
  }

  return { run, stop, preferences };
}
