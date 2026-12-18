import { copy } from './booking-page.mjs';

// Resend retains idempotency keys for 24 hours. Leave margin for transport time.
const retryWindow = 23 * 60 * 60 * 1000;

export function sessionCancellations({ db, now, publicOrigin, sendConfirmation }) {
  const closeSession = db.prepare('INSERT INTO cancelled_sessions (session, label, cancelled_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING');
  const giveRebookingCode = db.prepare(`
    UPDATE bookings SET cancel_code = lower(hex(randomblob(24)))
    WHERE session = ? AND booking_channel = 'website' AND cancelled_at IS NULL AND cancel_code IS NULL
  `);
  const queue = db.prepare(`
    INSERT INTO session_cancellation_notices (booking, origin)
    SELECT request, ? FROM bookings
    WHERE session = ? AND booking_channel = 'website' AND cancelled_at IS NULL
  `);
  const cancelBookings = db.prepare('UPDATE bookings SET cancelled_at = ? WHERE session = ? AND cancelled_at IS NULL');
  const pending = db.prepare(`
    SELECT bookings.*, notices.origin
    FROM session_cancellation_notices AS notices JOIN bookings ON bookings.request = notices.booking
    WHERE bookings.session = ? AND notices.sent_at IS NULL
    ORDER BY bookings.email, bookings.request
  `);
  const beginAttempt = db.prepare(`
    UPDATE session_cancellation_notices SET first_attempt_at = coalesce(first_attempt_at, ?)
    WHERE booking = ? AND sent_at IS NULL AND (first_attempt_at IS NULL OR first_attempt_at > ?)
  `);
  const deliveryStatus = db.prepare(`
    SELECT count(*) FILTER (WHERE sent_at IS NOT NULL) AS sent,
           count(*) FILTER (WHERE sent_at IS NULL AND (first_attempt_at IS NULL OR first_attempt_at > ?)) AS pending,
           count(*) FILTER (WHERE sent_at IS NULL AND first_attempt_at <= ?) AS expired
    FROM session_cancellation_notices JOIN bookings ON bookings.request = booking
    WHERE bookings.session = ?
  `);
  const markSent = db.prepare('UPDATE session_cancellation_notices SET sent_at = ? WHERE booking = ?');
  const inFlight = new Map();

  function cancel(session, label, instant) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const timestamp = instant.toISOString();
      if (closeSession.run(session, label, timestamp).changes) {
        giveRebookingCode.run(session);
        queue.run(publicOrigin, session);
        cancelBookings.run(timestamp, session);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  async function sendPending(session) {
    for (const booking of pending.all(session)) {
      const instant = now().getTime();
      if (!beginAttempt.run(instant, booking.request, instant - retryWindow).changes) continue;
      const words = copy[booking.lang];
      try {
        await sendConfirmation({
          to: booking.email,
          subject: `VIBES BJJ · ${words.sessionCancelled}`,
          text: [words.sessionCancelled, booking.label, words.rebook,
            `${booking.origin}/cancel/${booking.cancel_code}/rebook`].join('\n\n'),
        }, `session-cancelled/${booking.request}`);
      } catch {
        continue;
      }
      markSent.run(now().toISOString(), booking.request);
    }
  }

  function notify(session) {
    if (!inFlight.has(session)) {
      inFlight.set(session, sendPending(session).finally(() => inFlight.delete(session)));
    }
    return inFlight.get(session);
  }

  function status(session) {
    const cutoff = now().getTime() - retryWindow;
    return deliveryStatus.get(cutoff, cutoff, session);
  }

  return { cancel, notify, status };
}
