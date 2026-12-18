import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { escape } from './booking-page.mjs';
import { readForm } from './http-form.mjs';
import { oberurselDate, sessionLabel, upcomingSessions } from './timetable.mjs';

const words = {
  en: {
    walkIn: 'Register as a walk-in', session: 'Session', name: 'Participant name', email: 'Contact email',
    adult: 'Adult', minor: 'Under 18', participant: 'Age group', choose: 'Choose an age group',
    noSessions: 'There are no sessions for walk-ins today. Please speak to the team.',
    invalidWalkIn: 'Check the participant details and select a suitable session for today.',
    awaiting: 'Please see the team at the gym. They’ll confirm your spot and explain what to do next.',
    resumeWalkIn: 'To reopen this registration, scan the gym QR code again, choose Find my booking, and enter this private code.',
    admitted: 'The team has admitted you to this session.',
    title: 'Trial check-in', code: 'Private booking code', find: 'Find my booking',
    hint: 'Use the booking code from your confirmation email.',
    cancelled: 'This booking was cancelled.',
    missing: 'Booking not found. Check the code in your confirmation email.',
    guardian: 'A parent or guardian can sign at the gym using the check-in QR code.',
    unavailable: 'The digital waiver is unavailable. Please speak to the team at the gym.',
    signer: 'Full name of signer', consent: 'I agree to the waiver above and sign it electronically.',
    sign: 'Sign waiver', signed: 'Waiver signed', checkIn: 'Check in',
    pending: 'Checked in. Staff will confirm attendance.', invalid: 'Review the waiver and complete the signing fields.',
  },
  de: {
    walkIn: 'Ohne Buchung anmelden', session: 'Termin', name: 'Name der teilnehmenden Person', email: 'Kontakt-E-Mail',
    adult: 'Volljährig', minor: 'Unter 18 Jahre', participant: 'Altersgruppe', choose: 'Altersgruppe auswählen',
    noSessions: 'Heute sind keine Termine für spontane Besuche verfügbar. Bitte sprich das Team an.',
    invalidWalkIn: 'Prüfe die Angaben und wähle einen passenden Termin für heute.',
    awaiting: 'Bitte melde dich beim Team im Studio. Es bestätigt deinen Platz und erklärt dir den Ablauf.',
    resumeWalkIn: 'Scanne den QR-Code im Studio erneut, wähle Buchung finden und gib diesen persönlichen Code ein, um deine Anmeldung erneut zu öffnen.',
    admitted: 'Das Team hat dich für diesen Termin zugelassen.',
    title: 'Check-in zum Probetraining', code: 'Persönlicher Buchungscode', find: 'Buchung finden',
    hint: 'Nutze den Buchungscode aus deiner Bestätigungs-E-Mail.',
    cancelled: 'Diese Buchung wurde storniert.',
    missing: 'Buchung nicht gefunden. Prüfe den Code in deiner Bestätigungs-E-Mail.',
    guardian: 'Ein Elternteil oder eine sorgeberechtigte Person kann vor Ort über den Check-in-QR-Code unterschreiben.',
    unavailable: 'Die digitale Verzichtserklärung ist nicht verfügbar. Bitte sprich das Team im Studio an.',
    signer: 'Vollständiger Name der unterschreibenden Person', consent: 'Ich stimme der obigen Erklärung zu und unterschreibe sie elektronisch.',
    sign: 'Erklärung unterschreiben', signed: 'Erklärung unterschrieben', checkIn: 'Einchecken',
    pending: 'Eingecheckt. Das Team bestätigt die Teilnahme vor Ort.', invalid: 'Lies die Erklärung und fülle die Felder zur Unterschrift aus.',
  },
};
const codePattern = /^[a-f0-9]{48}$/;

function page(res, status, lang, body) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'X-Robots-Tag': 'noindex',
  }).end(`<!doctype html><html lang="${lang}"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${words[lang].title} | VIBES BJJ</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f4f1e7;color:#172a22;font:1rem/1.55 "Avenir Next","Trebuchet MS",sans-serif}
header{background:#204a38;color:white;padding:1rem max(1.25rem,calc((100% - 44rem)/2));font-weight:900;letter-spacing:.15em}
main{width:min(44rem, calc(100% - 2.5rem));margin:2.5rem auto}h1{font:500 clamp(2.4rem,8vw,4.5rem)/1 Georgia,serif;letter-spacing:-.04em}
a{color:inherit}nav{display:flex;gap:1rem}form{border-top:2px solid #204a38;padding:1rem 0}label{display:block;margin:.75rem 0}
input:not([type=checkbox]){display:block;width:100%;margin-top:.25rem;padding:.65rem;background:#fffdf6;border:1px solid #b7c0ad;font:inherit}
code{overflow-wrap:anywhere}article{white-space:pre-wrap;overflow-wrap:anywhere;background:#fffdf6;padding:1rem}button{background:#204a38;color:white;border:0;padding:.65rem 1rem;font:inherit;font-weight:700}
:focus-visible{outline:3px solid #aa5020;outline-offset:3px}
</style><header>VIBES BJJ</header><main><h1>${words[lang].title}</h1>${body}</main></html>`);
}

function redirect(res, location, cookie) {
  const headers = { Location: location, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };
  if (cookie) headers['Set-Cookie'] = cookie;
  res.writeHead(303, headers).end();
}

export function checkInRoutes({ db, waivers, now, gymKey, secureCookies }) {
  const find = db.prepare(`
    SELECT bookings.*, signed_waivers.signed_at
    FROM bookings LEFT JOIN signed_waivers ON signed_waivers.booking = bookings.request
    WHERE check_in_code = ?
  `);
  const cancelled = db.prepare('SELECT session FROM cancelled_sessions');
  const register = db.prepare(`
    INSERT INTO bookings (request, session, name, email, lang, label, participant_type, class_type, check_in_code, entry_source, booking_channel, registered_on)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 'gym_qr', 'gym_qr', ?
    WHERE NOT EXISTS (SELECT 1 FROM cancelled_sessions WHERE session = ?)
    ON CONFLICT(request) DO NOTHING
  `);
  const registered = db.prepare("SELECT * FROM bookings WHERE request = ? AND booking_channel = 'gym_qr'");
  const markCheckIn = db.prepare('UPDATE bookings SET checked_in_at = ? WHERE request = ? AND checked_in_at IS NULL AND cancelled_at IS NULL');
  const sign = db.prepare(`
    INSERT INTO signed_waivers (booking, signer, signer_role, version, lang, wording, signed_at)
    SELECT ?, ?, ?, ?, ?, ?, ? WHERE
      EXISTS (SELECT 1 FROM bookings WHERE request = ? AND cancelled_at IS NULL)
    ON CONFLICT(booking) DO NOTHING
  `);

  const gymCookie = 'vibes-gym';
  const gymWindow = 30 * 60;
  const gymSignature = (code, expiry) => createHmac('sha256', gymKey).update(`${code}:${expiry}`).digest('hex');
  const validKey = key => gymKey && codePattern.test(key ?? '') &&
    timingSafeEqual(Buffer.from(key, 'hex'), Buffer.from(gymKey, 'hex'));

  function gymCookieFor(code) {
    const expiry = Math.floor(now().getTime() / 1000) + gymWindow;
    return `${gymCookie}=${expiry}.${gymSignature(code, expiry)}; Path=/check-in; HttpOnly; SameSite=Strict; Max-Age=${gymWindow}${secureCookies ? '; Secure' : ''}`;
  }

  return async (req, res, url) => {
    const parts = url.pathname.split('/');
    const code = parts[2];
    let lang = url.searchParams.get('lang') === 'en' ? 'en' : 'de';
    if (url.pathname === '/check-in/walk-in') {
      if (!validKey(url.searchParams.get('venue'))) return res.writeHead(403).end();
      const copy = words[lang];
      const instant = now();
      const today = oberurselDate(instant);
      const closed = new Set(cancelled.all().map(row => row.session));
      const sessions = upcomingSessions(instant).filter(session => session.id.startsWith(today) && !closed.has(session.id));
      const formPage = (status, values = {}) => {
        const request = randomUUID();
        const { session: selected, name = '', email = '', participantType } = values;
        page(res, status, lang, `
          ${status === 400 ? `<p role="alert">${copy.invalidWalkIn}</p>` : ''}
          ${sessions.length ? `<form method="post">
            <input type="hidden" name="request" value="${request}">
            <label>${copy.session}<select name="session" required>${sessions.map(session =>
              `<option value="${session.id}"${session.id === selected ? ' selected' : ''}>${escape(sessionLabel(session, lang))}</option>`).join('')}</select></label>
            <label>${copy.participant}<select name="participantType" required>
              <option value="">${copy.choose}</option>
              <option value="adult"${participantType === 'adult' ? ' selected' : ''}>${copy.adult}</option>
              <option value="minor"${participantType === 'minor' ? ' selected' : ''}>${copy.minor}</option>
            </select></label>
            <label>${copy.name}<input name="name" value="${escape(name)}" required maxlength="100"></label>
            <label>${copy.email}<input name="email" type="email" value="${escape(email)}" required maxlength="254"></label>
            <button>${copy.walkIn}</button>
          </form>` : `<p>${copy.noSessions}</p>`}`);
      };
      if (req.method === 'GET') return formPage(200);
      if (req.method !== 'POST') return res.writeHead(405, { Allow: 'GET, POST' }).end();
      const form = await readForm(req, res);
      if (!form) return;
      const request = form.get('request') ?? '';
      const values = {
        session: form.get('session'),
        name: form.get('name')?.trim() ?? '',
        email: form.get('email')?.trim() ?? '',
        participantType: form.get('participantType'),
      };
      const { name, email, participantType } = values;
      const session = sessions.find(candidate => candidate.id === values.session);
      if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(request) ||
          !session || !['adult', 'minor'].includes(participantType) ||
          (session.children && participantType !== 'minor') || !name || name.length > 100 ||
          email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return formPage(400, values);
      register.run(request, session.id, name, email, lang, sessionLabel(session, lang), participantType,
        `${session.style} ${session.children ? 'children' : 'adults'}`, randomBytes(24).toString('hex'), today, session.id);
      const booking = registered.get(request);
      if (!booking || booking.session !== session.id || booking.name !== name || booking.email !== email ||
          booking.participant_type !== participantType || booking.lang !== lang) return formPage(400, values);
      return redirect(res, `/check-in/${booking.check_in_code}/gym`, gymCookieFor(booking.check_in_code));
    }
    if (url.pathname === '/check-in') {
      if (req.method === 'POST') {
        const form = await readForm(req, res);
        if (!form) return;
        const submitted = form.get('code')?.trim().toLowerCase() ?? '';
        lang = form.get('lang') === 'en' ? 'en' : 'de';
        if (codePattern.test(submitted) && find.get(submitted)) {
          if (!validKey(form.get('venue'))) return redirect(res, `/check-in/${submitted}`);
          return redirect(res, `/check-in/${submitted}/gym`, gymCookieFor(submitted));
        }
        page(res, 404, lang, `<p role="alert">${words[lang].missing}</p><a href="/check-in?lang=${lang}${validKey(form.get('venue')) ? `&amp;venue=${form.get('venue')}` : ''}">${words[lang].find}</a>`);
        return;
      }
      if (req.method !== 'GET') return res.writeHead(405, { Allow: 'GET, POST' }).end();
      const copy = words[lang];
      const venue = url.searchParams.get('venue');
      const venueQuery = validKey(venue) ? `&amp;venue=${venue}` : '';
      const venueField = validKey(venue) ? `<input type="hidden" name="venue" value="${venue}">` : '';
      page(res, 200, lang, `<nav><a href="?lang=de${venueQuery}" lang="de">Deutsch</a><a href="?lang=en${venueQuery}" lang="en">English</a></nav>
        <p>${copy.hint}</p><form method="post">${venueField}<input type="hidden" name="lang" value="${lang}">
        <label>${copy.code}<input name="code" required maxlength="48" autocomplete="off" spellcheck="false"></label>
        <button>${copy.find}</button></form>
        ${venueField ? `<p><a href="/check-in/walk-in?lang=${lang}${venueQuery}">${copy.walkIn}</a></p>` : ''}`);
      return;
    }

    const gym = parts.length === 4 && parts[3] === 'gym';
    const booking = codePattern.test(code ?? '') && (parts.length === 3 || gym) ? find.get(code) : null;
    if (!booking) return page(res, 404, lang, `<p>${words[lang].missing}</p>`);
    lang = booking.lang;
    const copy = words[lang];
    if (booking.cancelled_at) return page(res, 410, lang, `<p>${copy.cancelled}</p>`);
    const role = booking.participant_type === 'minor' ? 'guardian' : 'adult';
    const waiver = waivers?.[role];
    const wording = waiver?.[lang];
    const revision = wording && createHash('sha256').update(JSON.stringify([waiver.version, wording])).digest('hex');
    const proof = req.headers.cookie?.split(';').map(pair => pair.trim())
      .find(pair => pair.startsWith(`${gymCookie}=`))?.slice(gymCookie.length + 1);
    const [expiry, signature] = proof?.split('.') ?? [];
    const gymAccess = gym && gymKey && /^\d{10}$/.test(expiry ?? '') && /^[a-f0-9]{64}$/.test(signature ?? '') &&
      Number(expiry) > now().getTime() / 1000 &&
      timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(gymSignature(code, expiry), 'hex'));
    const walkIn = booking.booking_channel === 'gym_qr';
    const canSign = gymAccess || (!walkIn && role === 'adult');
    const details = `<p><strong>${escape(booking.name)}</strong><br>${escape(booking.label)}</p>`;
    if (req.method === 'POST') {
      const form = await readForm(req, res);
      if (!form) return;
      if (form.get('action') === 'check-in' && !walkIn) {
        markCheckIn.run(now().toISOString(), booking.request);
      } else if (form.get('action') === 'sign' && canSign && wording &&
                 form.get('version') === waiver.version && form.get('revision') === revision &&
                 form.get('consent') === 'on') {
        const signer = role === 'adult' ? booking.name : form.get('signer')?.trim();
        if (!signer || signer.length > 100) return page(res, 400, lang, `<p>${copy.invalid}</p><a href="${url.pathname}">${copy.title}</a>`);
        sign.run(booking.request, signer, role, waiver.version, lang, wording, now().toISOString(), booking.request);
      } else {
        return page(res, 400, lang, `<p>${copy.invalid}</p><a href="${url.pathname}">${copy.title}</a>`);
      }
      return redirect(res, url.pathname);
    }
    if (req.method !== 'GET') return res.writeHead(405, { Allow: 'GET, POST' }).end();

    let signing = `<p>${copy.unavailable}</p>`;
    if (booking.signed_at) signing = `<p>${copy.signed}</p>`;
    else if (!canSign) signing = walkIn ? '' : `<p>${copy.guardian}</p>`;
    else if (wording) signing = `<form method="post"><input type="hidden" name="action" value="sign">
      <input type="hidden" name="version" value="${escape(waiver.version)}"><input type="hidden" name="revision" value="${revision}">
      <article>${escape(wording)}</article>
      ${role === 'guardian' ? `<label>${copy.signer}<input name="signer" required maxlength="100" autocomplete="name"></label>` : `<p>${copy.signer} · ${escape(booking.name)}</p>`}
      <label><input type="checkbox" name="consent" required> ${copy.consent}</label><button>${copy.sign}</button></form>`;
    const checkIn = walkIn
      ? `<p role="status">${booking.admitted_at ? copy.admitted : copy.awaiting}</p>`
      : booking.checked_in_at
      ? `<p role="status">${copy.pending}</p>`
      : `<form method="post"><button name="action" value="check-in">${copy.checkIn}</button></form>`;
    const resume = walkIn && !booking.signed_at
      ? `<p>${copy.resumeWalkIn}</p><p><code>${code}</code></p>`
      : '';
    page(res, 200, lang, details + signing + checkIn + resume);
  };
}
