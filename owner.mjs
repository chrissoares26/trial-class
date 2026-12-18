import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readForm } from './http-form.mjs';
import { escape } from './booking-page.mjs';
import { attendanceLabel, outcomeRoutes } from './outcomes.mjs';
import { repeatTrialRoutes } from './repeat-trials.mjs';
import { pilotOutcomeRoutes } from './pilot-outcomes.mjs';
import { oberurselDate, sessionLabel, upcomingSessions } from './timetable.mjs';

const sessionAge = 8 * 60 * 60;
const token = () => randomBytes(32).toString('hex');
const digest = value => createHash('sha256').update(value).digest();
const checked = value => value ? ' checked' : '';

function layout(title, body) {
  return `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} | VIBES BJJ</title>
<style>
*{box-sizing:border-box}
body{margin:0;color:#172a22;background:#f4f1e7;font:1rem/1.5 "Avenir Next","Trebuchet MS",sans-serif}
header{background:#204a38;color:white;padding:1rem clamp(1.25rem,6vw,5rem);font-weight:900;letter-spacing:.15em}
main{max-width:76rem;margin:auto;padding:2rem clamp(1.25rem,5vw,4rem)}
h1{font:500 clamp(2.4rem,5vw,4.4rem)/1 Georgia,serif;margin:1rem 0 2rem;letter-spacing:-.04em}
h2{font:500 1.6rem Georgia,serif;margin:0 0 .75rem}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,19rem),1fr));gap:2rem}
section,.login{border-top:4px solid #204a38;padding-top:1rem}
.login{max-width:26rem}
label{display:block;margin:.75rem 0;font-weight:600}
input:not([type=checkbox]),select,button{padding:.55rem;border:1px solid #b7c0ad;font:inherit;max-width:100%;background:#fffdf6}
input:not([type=checkbox]),select{display:block;width:100%;margin-top:.25rem}
button{color:white;background:#204a38;font-weight:700;cursor:pointer}
a{color:inherit}
li{overflow-wrap:anywhere}
.report-source{margin-top:2rem}
.report-scroll{overflow-x:auto}
.report-scroll table{border-collapse:collapse;width:100%;margin-bottom:1rem}
.report-scroll th,.report-scroll td{padding:.55rem .65rem;border-bottom:1px solid #b7c0ad;text-align:left}
.report-scroll td{font-variant-numeric:tabular-nums}
.report-filter{display:flex;align-items:end;gap:1rem;flex-wrap:wrap;margin-bottom:1rem}
.report-filter label{margin:0}
details{margin:.65rem 0}summary{cursor:pointer}
:focus-visible{outline:3px solid #aa5020;outline-offset:3px}
</style>
<header>VIBES BJJ</header><main><h1>${title}</h1>${body}</main></html>`;
}

function html(res, status, title, body) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Frame-Options': 'DENY',
  }).end(layout(title, body));
}

function redirect(res, location, cookie) {
  const headers = { Location: location, 'Cache-Control': 'no-store' };
  if (cookie) headers['Set-Cookie'] = cookie;
  res.writeHead(303, headers).end();
}

function loginPage(res, status = 200) {
  html(res, status, 'Owner sign-in', `<form class="login" method="post" action="/owner/login">
    ${status === 401 ? '<p role="alert">Sign-in details did not match.</p>' : ''}
    <label>Username<input name="username" autocomplete="username" required></label>
    <label>Password<input name="password" type="password" autocomplete="current-password" required></label>
    <button>Sign in</button></form>`);
}

export function ownerRoutes({ db, owners, now, capacity, secureCookies, cancellations, publicOrigin }) {
  // Production owner passwords are randomly generated secrets, not human-chosen passwords.
  const credentials = new Map(Object.entries(owners).map(([name, password]) => [name, digest(password)]));
  const unknownOwner = randomBytes(32);
  const sessions = new Map();
  const cookieName = secureCookies ? '__Secure-vibes-owner' : 'vibes-owner';
  const cookie = (value, age) => `${cookieName}=${value}; HttpOnly; SameSite=Strict; Path=/owner; Max-Age=${age}${secureCookies ? '; Secure' : ''}`;

  const handlePilotOutcomes = pilotOutcomeRoutes({ db, html, redirect });
  const handleRepeats = repeatTrialRoutes({ db, html, redirect });
  const handleOutcomes = outcomeRoutes({ db, capacity, html, redirect });
  const rules = db.prepare('SELECT * FROM trial_session_rules');
  const blocks = db.prepare('SELECT date FROM blocked_trial_dates ORDER BY date');
  const savedSessions = db.prepare('SELECT session, min(label) AS label FROM bookings GROUP BY session ORDER BY session DESC');
  const closedSessions = db.prepare('SELECT session, label FROM cancelled_sessions ORDER BY session DESC');
  const closedSession = db.prepare('SELECT session FROM cancelled_sessions WHERE session = ?');
  const roster = db.prepare(`
    SELECT bookings.request, bookings.name, bookings.email, bookings.class_type, bookings.checked_in_at,
      bookings.entry_source, bookings.booking_channel, bookings.admitted_at, bookings.cancelled_at, bookings.attendance_status, previous.label AS previous_label,
      signer, signer_role, version, signed_at
    FROM bookings LEFT JOIN signed_waivers ON signed_waivers.booking = bookings.request
    LEFT JOIN bookings AS previous ON previous.request = bookings.replaces_booking
    WHERE bookings.session = ? ORDER BY bookings.name
  `);
  const admitWalkIn = db.prepare(`
    UPDATE bookings SET admitted_at = coalesce(admitted_at, ?)
    WHERE request = ? AND session = ? AND booking_channel = 'gym_qr' AND cancelled_at IS NULL
      AND substr(session, 1, 10) = ?
      AND EXISTS (SELECT 1 FROM signed_waivers WHERE booking = bookings.request)
  `);
  const saveRule = db.prepare(`
    INSERT INTO trial_session_rules (session, eligible, capacity) VALUES (?, ?, ?)
    ON CONFLICT(session) DO UPDATE SET eligible = excluded.eligible, capacity = excluded.capacity
  `);
  const block = db.prepare('INSERT OR IGNORE INTO blocked_trial_dates (date) VALUES (?)');
  const unblock = db.prepare('DELETE FROM blocked_trial_dates WHERE date = ?');

  return async (req, res, url) => {
    const path = url.pathname;
    const instant = now();
    const cookieValue = req.headers.cookie?.split(';').map(pair => pair.trim())
      .find(pair => pair.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
    const auth = [...sessions.values()].find(session => session.id === cookieValue && session.expires > instant.getTime());

    if (path === '/owner/login') {
      if (req.method === 'GET') return auth ? redirect(res, '/owner') : loginPage(res);
      if (req.method !== 'POST') return res.writeHead(405, { Allow: 'GET, POST' }).end();
      if (req.headers['sec-fetch-site'] === 'cross-site') return res.writeHead(403).end();
      const form = await readForm(req, res);
      if (!form) return;
      const username = form.get('username');
      const expected = credentials.get(username);
      const matches = timingSafeEqual(digest(form.get('password') ?? ''), expected ?? unknownOwner);
      if (!expected || !matches) return loginPage(res, 401);

      const id = token();
      sessions.set(username, { id, username, csrf: token(), expires: instant.getTime() + sessionAge * 1000 });
      return redirect(res, '/owner', cookie(id, sessionAge));
    }

    if (!auth) {
      if (req.method === 'GET' && path === '/owner') return redirect(res, '/owner/login');
      return res.writeHead(403).end();
    }

    if (path === '/owner/pilot-outcomes') return handlePilotOutcomes(req, res, { url, auth, instant });
    if (path === '/owner/repeat-trials') return handleRepeats(req, res, auth);
    const outcomeMatch = /^\/owner\/outcomes\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.exec(path);
    if (outcomeMatch) return handleOutcomes(req, res, { match: outcomeMatch, auth, instant });
    const upcoming = upcomingSessions(instant);
    if (req.method === 'GET' && path === '/owner') {
      const bySession = new Map(rules.all().map(row => [row.session, row]));
      const availableOptions = new Map(upcoming.map(session => [session.id, sessionLabel(session, 'en')]));
      const rosterOptions = new Map(availableOptions);
      for (const row of [...savedSessions.all(), ...closedSessions.all()]) {
        if (!rosterOptions.has(row.session)) rosterOptions.set(row.session, row.label);
      }
      const requested = url.searchParams.get('session');
      const selected = rosterOptions.has(requested) ? requested : rosterOptions.keys().next().value;
      const cancelled = selected && closedSession.get(selected);
      const editable = availableOptions.has(selected) && !cancelled;
      const canCancel = editable && publicOrigin && upcoming.some(session => session.id === selected && session.start > instant.getTime());
      const confirmCancellation = url.searchParams.get('cancel') === '1';
      const notices = cancelled && cancellations.status(selected);
      const rule = bySession.get(selected);
      const date = selected?.slice(0, 10) ?? '';
      const blocked = blocks.all().map(row => row.date);
      const csrf = `<input type="hidden" name="csrf" value="${auth.csrf}">`;
      const sessionField = `<input type="hidden" name="session" value="${escape(selected ?? '')}">`;
      const entries = selected ? roster.all(selected) : [];
      html(res, 200, 'Trial sessions', `
        <form method="post" action="/owner/logout">${csrf}<button>Sign out</button></form>
        <p><a href="/owner/repeat-trials">Possible repeat trials</a> · <a href="/owner/pilot-outcomes">Pilot outcomes</a></p>
        <form action="/owner">
          <label>Session<select name="session">${[...rosterOptions].map(([id, label]) =>
            `<option value="${escape(id)}"${id === selected ? ' selected' : ''}>${escape(label)}</option>`).join('')}</select></label>
          <button>View session</button>
        </form>
        <div class="grid">
          <section><h2>Session roster</h2>
            ${cancelled ? `<p><strong>Session cancelled</strong></p>
              <p>Cancellation emails: ${notices.sent} sent, ${notices.pending} pending.</p>
              ${notices.expired ? `<p>${notices.expired} unconfirmed after the retry window. Check Resend before contacting those visitors.</p>` : ''}
              ${notices.pending ? `<form method="post" action="/owner/retry-session-notices">${csrf}${sessionField}
                <button>Retry pending emails</button></form>` : ''}` : ''}
            ${canCancel && confirmCancellation ? `<form method="post" action="/owner/cancel-session">${csrf}${sessionField}
              <p>Cancel this session and email booked visitors a rebooking link?</p><button>Confirm session cancellation</button></form>`
              : canCancel ? `<p><a href="/owner?session=${encodeURIComponent(selected)}&amp;cancel=1">Cancel session</a></p>` : ''}
            ${entries.length ? `<ul>${entries.map(entry =>
              `<li><strong>${escape(entry.name)}</strong> · ${escape(entry.email)}${entry.class_type ? ` · ${escape(entry.class_type)}` : ''}
              ${entry.previous_label ? ` · Rebooked from ${escape(entry.previous_label)} · ${entry.entry_source === 'gym_qr' ? 'Gym QR' : 'Website'}` : ''}
              ${entry.booking_channel === 'gym_qr'
                ? ` · Gym QR · ${entry.admitted_at ? 'Admitted' : 'Awaiting admission'}`
                : entry.checked_in_at ? ' · Checked in' : ''} · ${attendanceLabel(entry)} <a href="/owner/outcomes/${escape(entry.request)}">Manage outcomes</a>
              ${entry.version ? `<br>Waiver ${escape(entry.version)} · ${escape(entry.signer)} (${escape(entry.signer_role)}) · ${escape(entry.signed_at)}` : ''}
              ${entry.booking_channel === 'gym_qr' && entry.version && !entry.cancelled_at && !entry.admitted_at && date === oberurselDate(instant)
                ? `<form method="post" action="/owner/admit-walk-in">${csrf}${sessionField}
                    <button name="booking" value="${escape(entry.request)}">Admit walk-in</button><p>Give first-visit instructions in person.</p></form>` : ''}</li>`).join('')}</ul>` : '<p>No reservations for this session.</p>'}
          </section>
          ${editable ? `<section><h2>Trial availability</h2>
            <form method="post" action="/owner/availability">${csrf}${sessionField}
              <label><input type="checkbox" name="eligible"${checked(rule?.eligible ?? true)}> Accept online trial bookings</label>
              <label>Trial capacity<input type="number" name="capacity" min="1" max="${Number.MAX_SAFE_INTEGER}" value="${rule?.capacity ?? capacity}" required></label>
              <button>Save session</button>
            </form></section>` : ''}
          <section><h2>Blocked dates</h2>
            <form method="post" action="/owner/dates">${csrf}${sessionField}
              <label>Date<input type="date" name="date" value="${escape(date)}" required></label>
              <button name="blocked" value="on">Block date</button>
              <button>Unblock date</button>
            </form>
            ${blocked.length ? `<ul>${blocked.map(day => `<li>${escape(day)}</li>`).join('')}</ul>` : '<p>No dates blocked.</p>'}
          </section>
        </div>`);
      return;
    }

    if (!['/owner/availability', '/owner/dates', '/owner/logout', '/owner/admit-walk-in', '/owner/cancel-session', '/owner/retry-session-notices'].includes(path)) return res.writeHead(404).end();
    if (req.method !== 'POST') return res.writeHead(405, { Allow: 'POST' }).end();
    const form = await readForm(req, res);
    if (!form) return;
    if (form.get('csrf') !== auth.csrf) return res.writeHead(403).end();

    const selected = form.get('session') ?? '';
    if (path === '/owner/availability') {
      const requestedCapacity = Number(form.get('capacity'));
      if (!upcoming.some(session => session.id === selected) ||
          !Number.isSafeInteger(requestedCapacity) || requestedCapacity < 1) {
        return html(res, 400, 'Invalid session or capacity', '<a href="/owner">Back to trial sessions</a>');
      }
      saveRule.run(selected, Number(form.get('eligible') === 'on'), requestedCapacity);
    } else if (path === '/owner/dates') {
      const date = form.get('date') ?? '';
      const parsed = new Date(`${date}T00:00:00Z`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
        return html(res, 400, 'Invalid date', '<a href="/owner">Back to trial sessions</a>');
      }
      (form.get('blocked') === 'on' ? block : unblock).run(date);
    } else if (path === '/owner/admit-walk-in') {
      if (!admitWalkIn.run(instant.toISOString(), form.get('booking') ?? '', selected, oberurselDate(instant)).changes) {
        return html(res, 409, 'Walk-in cannot be admitted', '<p>Choose a walk-in for today with a signed waiver.</p><a href="/owner">Back to trial sessions</a>');
      }
    } else if (path === '/owner/cancel-session' || path === '/owner/retry-session-notices') {
      if (!closedSession.get(selected)) {
        const session = upcoming.find(candidate => candidate.id === selected && candidate.start > instant.getTime());
        if (!session || path !== '/owner/cancel-session' || !publicOrigin) {
          return html(res, 409, 'Session cancellation unavailable', '<a href="/owner">Back to trial sessions</a>');
        }
        cancellations.cancel(selected, sessionLabel(session, 'en'), instant);
      }
      await cancellations.notify(selected);
    } else {
      sessions.delete(auth.username);
      return redirect(res, '/owner/login', cookie('', 0));
    }
    redirect(res, `/owner?session=${encodeURIComponent(selected)}`);
  };
}
