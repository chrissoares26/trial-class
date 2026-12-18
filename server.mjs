import { createBookingServer } from './booking.mjs';

const { RESEND_API_KEY, RESEND_FROM, BOOKING_DATABASE = 'bookings.sqlite', PORT = '3000' } = process.env;
if (!RESEND_API_KEY || !RESEND_FROM) throw new Error('Set RESEND_API_KEY and RESEND_FROM before starting');

const { OWNER_1_USERNAME, OWNER_1_PASSWORD, OWNER_2_USERNAME, OWNER_2_PASSWORD } = process.env;
const ownerSettings = [OWNER_1_USERNAME, OWNER_1_PASSWORD, OWNER_2_USERNAME, OWNER_2_PASSWORD];
const owners = Object.create(null);
if (ownerSettings.some(value => value !== undefined)) {
  if (ownerSettings.some(value => !value?.trim()) ||
      OWNER_1_USERNAME === OWNER_2_USERNAME ||
      OWNER_1_PASSWORD === OWNER_2_PASSWORD ||
      [OWNER_1_PASSWORD, OWNER_2_PASSWORD].some(password => password.length < 24)) {
    throw new Error('Configure two distinct owner usernames and two distinct generated passwords of at least 24 characters');
  }
  Object.assign(owners, Object.fromEntries([
    [OWNER_1_USERNAME, OWNER_1_PASSWORD], [OWNER_2_USERNAME, OWNER_2_PASSWORD],
  ]));
}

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
  owners,
  secureCookies: process.env.OWNER_LOCAL_HTTP !== '1',
});
server.listen(Number(PORT), process.env.OWNER_LOCAL_HTTP === '1' ? '127.0.0.1' : undefined);
