import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { escape } from './booking-page.mjs';
import { readForm } from './http-form.mjs';

const words = {
  en: {
    title: 'Trial check-in', code: 'Private booking code', find: 'Find my booking',
    hint: 'Use the booking code from your confirmation email.',
    missing: 'Booking not found. Check the code in your confirmation email.',
    guardian: 'A parent or guardian can sign at the gym using the check-in QR code.',
    unavailable: 'The digital waiver is unavailable. Please speak to the team at the gym.',
    signer: 'Full name of signer', consent: 'I agree to the waiver above and sign it electronically.',
    sign: 'Sign waiver', signed: 'Waiver signed', checkIn: 'Check in',
    pending: 'Checked in. Staff will confirm attendance.', invalid: 'Review the waiver and complete the signing fields.',
  },
  de: {
    title: 'Check-in zum Probetraining', code: 'Persönlicher Buchungscode', find: 'Buchung finden',
    hint: 'Nutze den Buchungscode aus deiner Bestätigungs-E-Mail.',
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
article{white-space:pre-wrap;overflow-wrap:anywhere;background:#fffdf6;padding:1rem}button{background:#204a38;color:white;border:0;padding:.65rem 1rem;font:inherit;font-weight:700}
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
  const markCheckIn = db.prepare('UPDATE bookings SET checked_in_at = ? WHERE request = ? AND checked_in_at IS NULL');
  const sign = db.prepare(`
    INSERT INTO signed_waivers (booking, signer, signer_role, version, lang, wording, signed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(booking) DO NOTHING
  `);

  const gymCookie = 'vibes-gym';
  const gymWindow = 30 * 60;
  const gymSignature = (code, expiry) => createHmac('sha256', gymKey).update(`${code}:${expiry}`).digest('hex');
  const validKey = key => gymKey && codePattern.test(key ?? '') &&
    timingSafeEqual(Buffer.from(key, 'hex'), Buffer.from(gymKey, 'hex'));

  return async (req, res, url) => {
    const parts = url.pathname.split('/');
    const code = parts[2];
    let lang = url.searchParams.get('lang') === 'en' ? 'en' : 'de';
    if (url.pathname === '/check-in') {
      if (req.method === 'POST') {
        const form = await readForm(req, res);
        if (!form) return;
        const submitted = form.get('code')?.trim().toLowerCase() ?? '';
        lang = form.get('lang') === 'en' ? 'en' : 'de';
        if (codePattern.test(submitted) && find.get(submitted)) {
          if (!validKey(form.get('venue'))) return redirect(res, `/check-in/${submitted}`);
          const expiry = Math.floor(now().getTime() / 1000) + gymWindow;
          const cookie = `${gymCookie}=${expiry}.${gymSignature(submitted, expiry)}; Path=/check-in; HttpOnly; SameSite=Strict; Max-Age=${gymWindow}${secureCookies ? '; Secure' : ''}`;
          return redirect(res, `/check-in/${submitted}/gym`, cookie);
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
        <button>${copy.find}</button></form>`);
      return;
    }

    const gym = parts.length === 4 && parts[3] === 'gym';
    const booking = codePattern.test(code ?? '') && (parts.length === 3 || gym) ? find.get(code) : null;
    if (!booking) return page(res, 404, lang, `<p>${words[lang].missing}</p>`);
    lang = booking.lang;
    const copy = words[lang];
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
    const canSign = role === 'adult' || gymAccess;
    const details = `<p><strong>${escape(booking.name)}</strong><br>${escape(booking.label)}</p>`;
    if (req.method === 'POST') {
      const form = await readForm(req, res);
      if (!form) return;
      if (form.get('action') === 'check-in') {
        markCheckIn.run(now().toISOString(), booking.request);
      } else if (form.get('action') === 'sign' && canSign && wording &&
                 form.get('version') === waiver.version && form.get('revision') === revision &&
                 form.get('consent') === 'on') {
        const signer = role === 'adult' ? booking.name : form.get('signer')?.trim();
        if (!signer || signer.length > 100) return page(res, 400, lang, `<p>${copy.invalid}</p><a href="${url.pathname}">${copy.title}</a>`);
        sign.run(booking.request, signer, role, waiver.version, lang, wording, now().toISOString());
      } else {
        return page(res, 400, lang, `<p>${copy.invalid}</p><a href="${url.pathname}">${copy.title}</a>`);
      }
      return redirect(res, url.pathname);
    }
    if (req.method !== 'GET') return res.writeHead(405, { Allow: 'GET, POST' }).end();

    let signing = `<p>${copy.unavailable}</p>`;
    if (booking.signed_at) signing = `<p>${copy.signed}</p>`;
    else if (!canSign) signing = `<p>${copy.guardian}</p>`;
    else if (wording) signing = `<form method="post"><input type="hidden" name="action" value="sign">
      <input type="hidden" name="version" value="${escape(waiver.version)}"><input type="hidden" name="revision" value="${revision}">
      <article>${escape(wording)}</article>
      ${role === 'guardian' ? `<label>${copy.signer}<input name="signer" required maxlength="100" autocomplete="name"></label>` : `<p>${copy.signer} · ${escape(booking.name)}</p>`}
      <label><input type="checkbox" name="consent" required> ${copy.consent}</label><button>${copy.sign}</button></form>`;
    const checkIn = booking.checked_in_at
      ? `<p role="status">${copy.pending}</p>`
      : `<form method="post"><button name="action" value="check-in">${copy.checkIn}</button></form>`;
    page(res, 200, lang, details + signing + checkIn);
  };
}
