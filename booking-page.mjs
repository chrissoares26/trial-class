import { sessionLabel } from './timetable.mjs';

export const copy = {
  de: {
    title: 'Dein erstes Training', intro: 'Wähle einen Termin für dein kostenloses Probetraining.',
    video: 'Einblick ins Probetraining',
    session: 'Termin', name: 'Name der teilnehmenden Person', email: 'E-Mail für die Bestätigung',
    submit: 'Probetraining buchen', empty: 'Aktuell sind keine Termine verfügbar.',
    participant: 'Teilnehmende Person', adult: 'Volljährig', minor: 'Unter 18 Jahre',
    checkIn: 'Persönlicher Check-in', code: 'Buchungscode für den Check-in vor Ort',
    optOut: 'Optionale E-Mails abbestellen', optedOut: 'Optionale E-Mails abbestellt',
    optOutDetail: 'E-Mails zu Buchungen und Absagen werden weiterhin verschickt.',
    sessionCancelled: 'Termin abgesagt',
    cancel: 'Buchung stornieren', cancelled: 'Buchung storniert', rebook: 'Anderen Termin wählen',
    alreadyRebooked: 'Für diese Buchung wurde bereits ein Ersatztermin gewählt.',
    confirmed: 'Buchung bestätigt', sent: 'Die Bestätigung wurde per E-Mail verschickt.',
    invalid: 'Bitte prüfe deine Angaben und versuche es erneut.',
    unavailable: 'Dieser Termin ist nicht mehr verfügbar. Bitte wähle einen anderen.',
    pending: 'Dein Platz ist reserviert. Die Bestätigung konnte noch nicht verschickt werden.',
    retry: 'Bestätigung erneut senden', back: 'Zur Terminübersicht',
    arrival: 'Der Eingang befindet sich im hohen weißen Gebäude neben BudoFitness. Das Studio liegt im zweiten Stock und ist über eine Treppe erreichbar.',
    clothing: 'Bring saubere Sportkleidung ohne Reißverschlüsse oder harte Teile mit. Auf der Matte trainieren wir barfuß. Für Gi-Training gibt es Leih-Gis.',
  },
  en: {
    title: 'Your first class', intro: 'Choose a session for your free trial.',
    video: 'Trial class introduction',
    session: 'Session', name: 'Participant name', email: 'Email for confirmation',
    submit: 'Book my trial', empty: 'There are no sessions available right now.',
    participant: 'Participant', adult: 'Adult', minor: 'Under 18',
    checkIn: 'Personal check-in', code: 'Booking code for check-in at the gym',
    optOut: 'Unsubscribe from optional trial emails', optedOut: 'Optional emails unsubscribed',
    optOutDetail: 'Booking and cancellation emails will still be sent.',
    sessionCancelled: 'Session cancelled',
    cancel: 'Cancel booking', cancelled: 'Booking cancelled', rebook: 'Choose another session',
    alreadyRebooked: 'A replacement session has already been booked.',
    confirmed: 'Booking confirmed', sent: 'We sent your confirmation by email.',
    invalid: 'Check your details and try again.',
    unavailable: 'This session is no longer available. Please choose another.',
    pending: 'Your spot is reserved. The confirmation email could not be sent yet.',
    retry: 'Retry confirmation email', back: 'Back to sessions',
    arrival: 'Use the entrance to the tall white building next to BudoFitness. The gym is on the second floor, reached by stairs.',
    clothing: 'Bring clean sportswear without zips or hard parts. We train barefoot on the mat. Loan Gis are available for Gi classes.',
  },
};

const address = 'VIBES BJJ · Zimmersmühlenweg 14–18 · 61440 Oberursel';
const escapes = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escape = value => String(value).replace(/[&<>"']/g, char => escapes[char]);
const hidden = (name, value) => `<input type="hidden" name="${name}" value="${escape(value)}">`;

export function bookingPage(language, { sessions = [], values = {}, request, outcome, action = '/', previous, introVideoUrl } = {}) {
  const words = copy[language];
  const title = ['confirmed', 'cancel', 'cancelled', 'optOut', 'optedOut'].includes(outcome) ? words[outcome] : words.title;
  const sessionDetails = values.label ? `<p><strong>${escape(values.label)}</strong></p>` : '';
  let content = `<p>${words.intro}</p>`;
  if (outcome === 'optOut' || outcome === 'optedOut') {
    content = `<p>${words.optOutDetail}</p>${outcome === 'optOut'
      ? `<form method="post" action="${escape(action)}"><button>${words.optOut}</button></form>` : ''}`;
  } else if (outcome === 'cancel') {
    content = `${sessionDetails}<form method="post" action="${escape(action)}"><button>${words.cancel}</button></form>`;
  } else if (outcome === 'cancelled') {
    content = `${sessionDetails}<a href="${escape(action)}/rebook">${words.rebook}</a>`;
  } else if (outcome === 'alreadyRebooked') {
    content = `<p role="status">${words.alreadyRebooked}</p>`;
  } else if (outcome === 'confirmed') {
    content = `<p>${words.sent}</p><p><strong>${escape(values.label)}</strong></p><p>${words.arrival}</p><p>${words.clothing}</p><a href="/?lang=${language}">${words.back}</a>`;
  } else if (outcome === 'pending') {
    content = `<p role="alert">${words.pending}</p><p><strong>${escape(values.label)}</strong></p>
      <form method="post" action="${escape(action)}">${hidden('lang', language)}${hidden('request', request)}
      ${hidden('participantType', values.participant_type ?? 'adult')}${hidden('session', values.session)}${hidden('name', values.name)}${hidden('email', values.email)}
      <button>${words.retry}</button></form>`;
  } else {
    if (outcome) content += `<p class="error" role="alert">${words[outcome]}</p>`;
    if (introVideoUrl && action === '/' && sessions.length) {
      content += `<video controls playsinline preload="none" aria-label="${words.video}" src="${escape(introVideoUrl)}"></video>`;
    }
    content += sessions.length ? `
      <form method="post" action="${escape(action)}">${hidden('lang', language)}${hidden('request', request)}
        <label>${words.session}<select name="session" required>${sessions.map(session =>
          `<option value="${session.id}"${session.id === values.session ? ' selected' : ''}>${escape(sessionLabel(session, language))}</option>`).join('')}</select></label>
        ${previous ? `<p><strong>${escape(previous.name)}</strong></p>` : ''}
        ${previous?.participant_type ? '' : `<label>${words.participant}<select name="participantType">
          <option value="adult">${words.adult}</option>
          <option value="minor"${values.participant_type === 'minor' ? ' selected' : ''}>${words.minor}</option>
        </select></label>`}
        ${previous ? '' : `<label>${words.name}<input name="name" required maxlength="100" value="${escape(values.name ?? '')}"></label>
        <label>${words.email}<input name="email" type="email" autocomplete="email" required maxlength="254" value="${escape(values.email ?? '')}"></label>`}
        <button>${words.submit}</button>
      </form>` : `<p>${words.empty}</p>`;
  }

  return `<!doctype html>
<html lang="${language}">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} | VIBES BJJ</title>
<style>
:root{color-scheme:light;--ink:#172a22;--paper:#f4f1e7;--green:#204a38;--line:#b7c0ad}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font:1.04rem/1.5 "Avenir Next","Trebuchet MS",sans-serif}
header{background:var(--green);color:white;display:flex;justify-content:space-between;align-items:center;padding:1rem clamp(1.25rem,6vw,5rem)}
.brand{font-weight:900;letter-spacing:.15em}
nav{display:flex;gap:1rem}
nav a{color:white}
nav [aria-current]{text-decoration-thickness:3px;text-underline-offset:5px}
main{width:min(72rem,100%);margin:auto;padding:clamp(2rem,7vw,6rem) clamp(1.25rem,6vw,5rem);display:grid;grid-template-columns:1fr 1fr;gap:clamp(1.5rem,5vw,5rem)}
h1{font:500 clamp(3rem,7vw,6.25rem)/.97 Georgia,serif;letter-spacing:-.06em;margin:0}
.booking{border-top:4px solid var(--green);padding-top:1rem}
.booking p:first-child{margin-top:0}
.booking video{display:block;width:100%;aspect-ratio:16/9;background:var(--ink);margin-bottom:1rem}
form{display:grid;gap:1rem}
label{display:grid;gap:.3rem;font-weight:600}
input,select,button{width:100%;font:inherit;padding:.75rem;border:1px solid var(--line);border-radius:0;color:var(--ink);background:#fffdf6}
button{color:white;background:var(--green);border:0;font-weight:700;cursor:pointer;margin-top:.4rem}
button:hover{background:#173729}
:focus-visible{outline:3px solid #aa5020;outline-offset:3px}
a{color:inherit}
footer{border-top:1px solid var(--line);padding:1.25rem clamp(1.25rem,6vw,5rem);font-size:.875rem}
.error{color:#8e2c1e}
@media(max-width:44rem){main{grid-template-columns:1fr}}
</style>
<header><span class="brand">VIBES BJJ</span>${action === '/' ? `<nav aria-label="${language === 'de' ? 'Sprache' : 'Language'}">
<a href="/?lang=de" lang="de" aria-label="Deutsch"${language === 'de' ? ' aria-current="page"' : ''}>DE</a>
<a href="/?lang=en" lang="en" aria-label="English"${language === 'en' ? ' aria-current="page"' : ''}>EN</a>
</nav>` : ''}</header>
<main><h1>${title}</h1><section class="booking">${content}</section></main>
<footer>${address}</footer>
</html>`;
}

export function confirmationEmail(booking, publicOrigin) {
  const words = copy[booking.lang];
  const instructions = [booking.label, address, words.arrival, words.clothing];
  if (booking.check_in_code) {
    if (publicOrigin) instructions.push(`${words.checkIn}\n${publicOrigin}/check-in/${booking.check_in_code}`);
    instructions.push(`${words.code}\n${booking.check_in_code}`);
  }
  if (publicOrigin && booking.cancel_code) {
    instructions.push(`${words.cancel}\n${publicOrigin}/cancel/${booking.cancel_code}`);
  }
  return {
    to: booking.email,
    subject: `VIBES BJJ · ${words.confirmed}`,
    text: instructions.join('\n\n'),
  };
}
