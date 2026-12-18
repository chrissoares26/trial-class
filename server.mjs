import { createBookingServer } from './booking.mjs';

const { RESEND_API_KEY, RESEND_FROM, BOOKING_DATABASE = 'bookings.sqlite', PORT = '3000' } = process.env;
if (!RESEND_API_KEY || !RESEND_FROM) throw new Error('Set RESEND_API_KEY and RESEND_FROM before starting');

async function sendConfirmation(email, bookingId) {
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${RESEND_API_KEY}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': `trial-booking/${bookingId}`,
    },
    body: JSON.stringify({ ...email, to: [email.to], from: RESEND_FROM }),
    signal: AbortSignal.timeout(10_000),
  });
  await response.body?.cancel().catch(() => {});
  if (!response.ok) throw new Error(`Resend returned HTTP ${response.status}`);
}

process.umask(0o077);
const server = createBookingServer({
  databasePath: BOOKING_DATABASE,
  capacity: Number(process.env.TRIAL_CAPACITY ?? '1'),
  sendConfirmation,
});
server.listen(Number(PORT));
