import { randomUUID } from 'node:crypto';
import { escape } from './booking-page.mjs';
import { readForm } from './http-form.mjs';
import { oberurselDate } from './timetable.mjs';
import { entrySourceLabel } from './trial-identity.mjs';

const statusLabels = {
  pending: 'Unresolved',
  attended: 'Attended',
  no_show: 'No-show',
  cancelled: 'Cancelled',
};
const localClock = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const calendarDay = 86_400_000;

function validDate(value) {
  const date = new Date(`${value}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(date.getTime()) &&
    date.toISOString().slice(0, 10) === value;
}

function sessionMinute(session) {
  return `${session.slice(0, 10)}T${session.slice(11, 13)}:${session.slice(13, 15)}`;
}

export function attendanceLabel(entry) {
  return statusLabels[entry.cancelled_at ? 'cancelled' : entry.attendance_status];
}

export function outcomeRoutes({ db, capacity, html, redirect }) {
  const identity = db.prepare('SELECT trial FROM booking_trials WHERE booking = ?');
  const history = db.prepare(`
    SELECT bookings.* FROM booking_trials JOIN bookings ON bookings.request = booking_trials.booking
    WHERE booking_trials.trial = ? ORDER BY bookings.session, bookings.request
  `);
  const firstAttendance = db.prepare('SELECT min(visit_at) AS first FROM trial_attendance WHERE trial = ?');
  const closed = db.prepare('SELECT session FROM cancelled_sessions WHERE session = ?');
  const currentCapacity = db.prepare(`
    SELECT count(*) AS booked,
      coalesce((SELECT capacity FROM trial_session_rules WHERE session = ?), ?) AS capacity
    FROM bookings WHERE session = ? AND cancelled_at IS NULL
      AND (booking_channel = 'website' OR admitted_at IS NOT NULL)
  `);
  const updateAttendance = db.prepare('UPDATE bookings SET attendance_status = ?, cancelled_at = ? WHERE request = ?');
  const visits = db.prepare('SELECT id, visit_at FROM return_visits WHERE trial = ? ORDER BY visit_at');
  const addVisit = db.prepare(`
    INSERT INTO return_visits (id, trial, visit_at) VALUES (?, ?, ?)
    ON CONFLICT(trial, visit_at) DO NOTHING
  `);
  const changeVisit = db.prepare('UPDATE OR IGNORE return_visits SET visit_at = ? WHERE id = ? AND trial = ?');
  const removeVisit = db.prepare('DELETE FROM return_visits WHERE id = ? AND trial = ?');
  const membership = db.prepare('SELECT paid_on FROM trial_memberships WHERE trial = ?');
  const setMembership = db.prepare(`
    INSERT INTO trial_memberships (trial, paid_on) VALUES (?, ?)
    ON CONFLICT(trial) DO UPDATE SET paid_on = excluded.paid_on
  `);
  const clearMembership = db.prepare('DELETE FROM trial_memberships WHERE trial = ?');

  return async (req, res, { match, auth, instant }) => {
    const id = match[1];
    const action = match[0];
    const today = oberurselDate(instant);
    const localNow = `${today}T${localClock.format(instant)}`;
    const load = () => {
      const root = identity.get(id)?.trial;
      if (!root) return null;
      const bookings = history.all(root);
      const entry = bookings.find(booking => booking.request === id);
      const originalSource = bookings.find(booking => booking.request === root).entry_source;
      const recorded = visits.all(root);
      const attended = bookings.filter(booking => booking.attendance_status === 'attended' && !booking.cancelled_at)
        .map(booking => sessionMinute(booking.session));
      const { first } = firstAttendance.get(root);
      const cancelledSession = Boolean(closed.get(entry.session));
      const superseded = Boolean(entry.cancelled_at) && bookings.some(booking => booking.replaces_booking === id);
      return { entry, root, recorded, first, attended, cancelledSession, superseded, originalSource, bookings };
    };

    if (req.method === 'GET') {
      const trial = load();
      if (!trial) return res.writeHead(404).end();
      const { entry, root, first, recorded, cancelledSession, superseded, originalSource, bookings } = trial;
      const start = first?.slice(0, 10);
      const startTime = start ? Date.parse(`${start}T00:00:00Z`) : null;
      const end = start && new Date(startTime + 9 * calendarDay).toISOString().slice(0, 10);
      const day = start && (Date.parse(`${today}T00:00:00Z`) - startTime) / calendarDay + 1;
      const trialSummary = start
        ? `Trial dates: <time>${start}</time> to <time>${end}</time>. ${day > 10 ? 'Trial ended.' : `Day ${day} of 10.`}`
        : 'Trial has not started.';
      const member = membership.get(root)?.paid_on;
      const csrf = `<input type="hidden" name="csrf" value="${auth.csrf}">`;
      const selected = entry.cancelled_at ? 'cancelled' : entry.attendance_status;
      const visitForm = (visit, existing) => `<form method="post" action="${action}">
          ${csrf}<input type="hidden" name="visit" value="${visit?.id ?? ''}">
          <label>Date<input name="date" type="date" value="${visit?.visit_at.slice(0, 10) ?? ''}" max="${today}" required></label>
          <label>Local time<input name="time" type="time" value="${visit?.visit_at.slice(11) ?? ''}" required></label>
          <button name="action" value="visit">${existing ? 'Save visit correction' : 'Add return visit'}</button>
          ${existing ? '<button name="action" value="remove-visit" formnovalidate>Remove visit</button>' : ''}
        </form>`;
      return html(res, 200, 'Trial outcomes', `
        <p><a href="/owner?session=${encodeURIComponent(entry.session)}">Back to session roster</a></p>
        <p><strong>${escape(entry.name)}</strong> · ${escape(entry.label)}</p>
        <p>Original entry · ${entrySourceLabel(originalSource)}</p>
        <p>${trialSummary}</p>
        <div class="grid">
          <section><h2>Attendance</h2>
            ${cancelledSession || superseded ? `<p>${cancelledSession ? 'Session cancelled.' : 'Booking replaced by a later reservation.'}</p>`
              : `<form method="post" action="${action}">${csrf}
                <label>Status<select name="status">${Object.entries(statusLabels).map(([status, label]) =>
                  `<option value="${status}"${status === selected ? ' selected' : ''}>${label}</option>`).join('')}</select></label>
                <button name="action" value="attendance">Save attendance</button>
              </form>`}
          </section>
          <section><h2>Visits</h2>
            ${recorded.map(visit => `<p>${visit.visit_at === first ? 'First attendance' : 'Return visit'} · ${visit.visit_at.replace('T', ' ')}</p>${visitForm(visit, true)}`).join('')}
            ${start ? visitForm(null, false) : '<p>Record first attendance to add return visits.</p>'}
          </section>
          <section><h2>Paid membership</h2>
            <p>${member ? `Paid membership since ${member}` : 'No paid membership recorded.'}</p>
            <form method="post" action="${action}">${csrf}
              <label>Paid membership start date<input type="date" name="date" value="${member ?? ''}" max="${today}"></label>
              <button name="action" value="membership">Save membership</button>
            </form>
          </section>
        </div>
        ${bookings.length > 1 ? `<section><h2>Booking history</h2><ul>
          ${bookings.map(booking => `<li><a href="/owner/outcomes/${escape(booking.request)}">${escape(booking.label)}</a>
            · ${entrySourceLabel(booking.entry_source)} · ${attendanceLabel(booking)}</li>`).join('')}
        </ul></section>` : ''}`);
    }

    if (req.method !== 'POST') return res.writeHead(405, { Allow: 'GET, POST' }).end();
    const form = await readForm(req, res);
    if (!form) return;
    if (form.get('csrf') !== auth.csrf) return res.writeHead(403).end();
    const operation = form.get('action');
    const invalid = (status, message) => html(res, status, message, `<a href="${action}">Back to trial outcomes</a>`);
    const date = form.get('date') ?? '';
    const visit = form.get('visit') ?? '';

    // Hold the write lock while reading the booking chain and validating corrections.
    db.exec('BEGIN IMMEDIATE');
    let committed = false;
    try {
      const trial = load();
      if (!trial) return res.writeHead(404).end();
      const { entry, root, first, attended, recorded, cancelledSession, superseded } = trial;
      if (operation === 'attendance') {
        const status = form.get('status');
        if (!Object.hasOwn(statusLabels, status)) return invalid(400, 'Invalid attendance status');
        if (cancelledSession || superseded) return invalid(409, 'Attendance cannot be changed for this booking');
        if ((status === 'attended' || status === 'no_show') && sessionMinute(entry.session) > localNow) {
          return invalid(409, 'This session has not started');
        }
        if (status === 'attended' && entry.booking_channel === 'gym_qr' && !entry.admitted_at) {
          return invalid(409, 'Admit the walk-in before confirming attendance');
        }
        if (status === 'attended' && recorded.some(row => row.visit_at === sessionMinute(entry.session))) {
          return invalid(409, 'This class is already recorded as a visit. Correct or remove that visit first.');
        }
        if (entry.cancelled_at && status !== 'cancelled' && sessionMinute(entry.session) > localNow &&
            (entry.booking_channel === 'website' || entry.admitted_at)) {
          const availability = currentCapacity.get(entry.session, capacity, entry.session);
          if (availability.booked >= availability.capacity) return invalid(409, 'The released slot has been filled');
        }
        updateAttendance.run(status === 'cancelled' ? 'pending' : status,
          status === 'cancelled' ? (entry.cancelled_at ?? instant.toISOString()) : null, id);
      } else if (operation === 'visit') {
        const time = form.get('time') ?? '';
        const visitAt = `${date}T${time}`;
        if (!validDate(date) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time) || visitAt > localNow) {
          return invalid(400, 'Enter a valid visit date and local time');
        }
        if (attended.includes(visitAt)) return invalid(409, 'This class is already recorded on the roster');
        if (visit) {
          if (!recorded.some(row => row.id === visit)) return res.writeHead(404).end();
          if (!changeVisit.run(visitAt, visit, root).changes) return invalid(409, 'A visit is already recorded at that time');
        } else {
          if (!first || visitAt <= first) return invalid(409, 'A return visit must follow first attendance');
          addVisit.run(randomUUID(), root, visitAt);
        }
      } else if (operation === 'remove-visit') {
        if (!removeVisit.run(visit, root).changes) return res.writeHead(404).end();
      } else if (operation === 'membership') {
        if (!date) clearMembership.run(root);
        else if (!validDate(date) || date > today) return invalid(400, 'Enter a valid paid membership start date');
        else setMembership.run(root, date);
      } else {
        return invalid(400, 'Invalid outcome action');
      }
      db.exec('COMMIT');
      committed = true;
      return redirect(res, action);
    } finally {
      if (!committed) db.exec('ROLLBACK');
    }
  };
}
