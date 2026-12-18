import { createBookingServer } from './booking.mjs';
import { readFileSync } from 'node:fs';

const { RESEND_API_KEY, RESEND_FROM, BOOKING_DATABASE = 'bookings.sqlite', PORT = '3000' } = process.env;
if (!RESEND_API_KEY || !RESEND_FROM) throw new Error('Set RESEND_API_KEY and RESEND_FROM before starting');

const localHttp = process.env.OWNER_LOCAL_HTTP === '1';
const publicUrl = new URL(process.env.BOOKING_PUBLIC_ORIGIN ?? (localHttp ? `http://127.0.0.1:${PORT}` : ''));
if (publicUrl.href !== `${publicUrl.origin}/` ||
    (publicUrl.protocol !== 'https:' && !(localHttp && publicUrl.origin === `http://127.0.0.1:${PORT}`))) {
  throw new Error('Set BOOKING_PUBLIC_ORIGIN to the HTTPS origin serving the booking page');
}

const gymKey = process.env.CHECK_IN_GYM_KEY;
if (gymKey && !/^[a-f0-9]{48}$/.test(gymKey)) throw new Error('Generate CHECK_IN_GYM_KEY with openssl rand -hex 24');
const waiverFile = process.env.APPROVED_WAIVERS_FILE;
if (waiverFile && !gymKey) throw new Error('Set CHECK_IN_GYM_KEY to enable the gym waiver flow');
const waivers = waiverFile ? JSON.parse(readFileSync(waiverFile, 'utf8')) : undefined;
if (waiverFile && !['adult', 'guardian'].every(role => ['version', 'de', 'en'].every(field =>
  typeof waivers?.[role]?.[field] === 'string' && waivers[role][field].trim()))) {
  throw new Error('APPROVED_WAIVERS_FILE needs an approved version, de text, and en text for adult and guardian');
}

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
  secureCookies: !localHttp,
  publicOrigin: publicUrl.origin,
  waivers,
  gymKey,
  introVideoUrl: process.env.BOOKING_INTRO_VIDEO_URL,
  followUpIntervalMs: 60_000,
});
server.listen(Number(PORT), localHttp ? '127.0.0.1' : undefined);
