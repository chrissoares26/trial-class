import { escape } from './booking-page.mjs';
import { readForm } from './http-form.mjs';
import { oberurselDate } from './timetable.mjs';
import { entrySourceLabel, repeatTrialCandidates } from './trial-identity.mjs';

const dayMs = 86_400_000;
const maxCutoff = 365;
const percent = new Intl.NumberFormat('en', { style: 'percent', maximumFractionDigits: 1 });
const registrationLabel = 'Registration to first attendance';
const windowedMetrics = [
  { label: 'Second visit within the 10-day trial', days: 9, event: 'second' },
  { label: 'Second visit within 14 days', days: 14, event: 'second', primary: true },
  { label: 'Paid membership within 30 days', days: 30, event: 'paid_on' },
];

function calendarDay(value) {
  const ms = Date.parse(`${value}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().slice(0, 10) === value ? ms : null;
}

function endDate(start, days) {
  return new Date(calendarDay(start) + days * dayMs).toISOString().slice(0, 10);
}

function measure(trials, today, { label, days, start, event, primary }) {
  const result = { label, primary, eligible: 0, successes: 0, open: [] };
  for (const trial of trials) {
    const begins = trial[start];
    if (!begins) continue;
    const ends = endDate(begins, days);
    if (today <= ends) {
      result.open.push({ trial, ends });
      continue;
    }
    result.eligible++;
    const outcome = trial[event];
    if (outcome && outcome >= begins && outcome <= ends) result.successes++;
  }
  return result;
}

function table(source, trials, today, definition) {
  const registration = definition
    ? measure(trials, today, { label: registrationLabel, days: definition.cutoff, start: 'registered_on', event: 'first' })
    : {
        label: registrationLabel, eligible: trials.length,
        successes: trials.filter(trial => trial.first).length, open: [], provisional: true,
      };
  const metrics = [registration, ...windowedMetrics.map(metric => measure(trials, today, { ...metric, start: 'first' }))];
  const unknown = trials.filter(trial => !trial.registered_on).length;
  return `<section class="report-source"><h2>${entrySourceLabel(source)}</h2>
    <p>${trials.length} ${trials.length === 1 ? 'participant' : 'participants'} in cohort</p>
    <div class="report-scroll"><table aria-label="${entrySourceLabel(source)} outcomes">
      <thead><tr><th scope="col">Measure</th><th scope="col">Outcomes</th><th scope="col">Participants counted</th><th scope="col">Rate</th><th scope="col">Open windows</th></tr></thead>
      <tbody>
      ${metrics.map(({ label, eligible, successes, open, provisional, primary }) => `<tr><th scope="row">${label}${primary ? ' (primary)' : ''}${provisional ? ' (observed to date)' : ''}</th><td>${successes}</td><td>${eligible}</td><td>${eligible ? percent.format(successes / eligible) : '—'}</td><td>${provisional ? '—' : open.length}</td></tr>`).join('\n')}
      </tbody>
    </table></div>
    ${definition && unknown ? `<p>${unknown} with unknown registration dates excluded from the registration rate.</p>` : ''}
    ${metrics.filter(metric => metric.open.length).map(metric => `<details>
      <summary>${metric.label} · ${metric.open.length} open</summary>
      <ul>${metric.open.map(({ trial, ends }) => `<li><a href="/owner/outcomes/${escape(trial.root)}">${escape(trial.name)}</a> · through <time>${ends}</time></li>`).join('')}</ul>
    </details>`).join('')}
  </section>`;
}

export function migratePilotOutcomes(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pilot_reporting_definition (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      cutoff INTEGER NOT NULL,
      confirmed_by TEXT NOT NULL,
      confirmed_at TEXT NOT NULL
    );
  `);
}

export function pilotOutcomeRoutes({ db, html, redirect }) {
  const { candidates } = repeatTrialCandidates(db);
  const dataset = db.prepare(`
    WITH numbered_visits AS (
      SELECT trial, visit_at, row_number() OVER (PARTITION BY trial ORDER BY visit_at) AS visit_number
      FROM trial_attendance
    ), visits AS (
      SELECT trial, max(substr(visit_at, 1, 10)) FILTER (WHERE visit_number = 1) AS first,
        max(substr(visit_at, 1, 10)) FILTER (WHERE visit_number = 2) AS second
      FROM numbered_visits WHERE visit_number <= 2 GROUP BY trial
    )
    SELECT groups.root, bookings.name, bookings.entry_source, bookings.registered_on,
      visits.first, visits.second, trial_memberships.paid_on
    FROM trial_groups AS groups
    JOIN bookings ON bookings.request = groups.root
    LEFT JOIN visits ON visits.trial = groups.root
    LEFT JOIN trial_memberships ON trial_memberships.trial = groups.root
    WHERE groups.merged_into IS NULL ORDER BY groups.registration_order
  `);
  const getDefinition = db.prepare('SELECT cutoff FROM pilot_reporting_definition WHERE id = 1');
  const saveDefinition = db.prepare(`
    INSERT INTO pilot_reporting_definition (id, cutoff, confirmed_by, confirmed_at) VALUES (1, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET cutoff = excluded.cutoff,
      confirmed_by = excluded.confirmed_by, confirmed_at = excluded.confirmed_at
  `);

  return async (req, res, { url, auth, instant }) => {
    const path = '/owner/pilot-outcomes';
    const today = oberurselDate(instant);
    if (req.method === 'POST') {
      const form = await readForm(req, res);
      if (!form) return;
      if (form.get('csrf') !== auth.csrf) return res.writeHead(403).end();
      const cutoff = Number(form.get('cutoff'));
      if (form.get('confirm') !== 'on' || !Number.isInteger(cutoff) || cutoff < 1 || cutoff > maxCutoff) {
        return html(res, 400, 'Confirm the registration reporting definition',
          `<p>Choose a cutoff between 1 and ${maxCutoff} calendar days and confirm how off-platform inquiries are treated.</p><a href="${path}">Back to pilot outcomes</a>`);
      }
      saveDefinition.run(cutoff, auth.username, instant.toISOString());
      return redirect(res, path + url.search);
    }
    if (req.method !== 'GET') return res.writeHead(405, { Allow: 'GET, POST' }).end();

    const from = url.searchParams.get('from') ?? '';
    const to = url.searchParams.get('to') ?? '';
    if ((from && calendarDay(from) === null) || (to && calendarDay(to) === null) || (from && to && from > to)) {
      return html(res, 400, 'Invalid registration date range', `<a href="${path}">Back to pilot outcomes</a>`);
    }
    let trials, definition, unresolved;
    db.exec('BEGIN');
    try {
      trials = dataset.all();
      definition = getDefinition.get();
      unresolved = new Set(candidates().flatMap(pair => pair.map(trial => trial.root)));
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    const cohort = trials.filter(trial => (!from && !to) || (trial.registered_on &&
      (!from || trial.registered_on >= from) && (!to || trial.registered_on <= to)));
    const unknownOutsideCohort = (from || to) ? trials.filter(trial => !trial.registered_on).length : 0;
    const needsReview = cohort.some(trial => unresolved.has(trial.root));
    return html(res, 200, 'Pilot outcomes', `
      <p><a href="/owner">Back to session roster</a></p>
      <p>As of <time>${today}</time> in Oberursel. Final rates count only participants whose observation window has closed.</p>
      ${needsReview ? '<p>Review <a href="/owner/repeat-trials">possible repeat trials</a> before publishing rates. Unresolved records appear separately.</p>' : ''}
      <form class="report-filter" action="${path}">
        <label>Registered from<input type="date" name="from" value="${escape(from)}"></label>
        <label>Registered through<input type="date" name="to" value="${escape(to)}"></label>
        <button>Apply date range</button>
      </form>
      ${unknownOutsideCohort ? `<p>${unknownOutsideCohort} with unknown registration dates excluded from this date range.</p>` : ''}
      <details${definition ? '' : ' open'}>
        <summary>Registration reporting definition</summary>
        ${definition ? `<p>Confirmed cutoff: ${definition.cutoff} calendar days after registration.</p>`
          : '<p>Before publishing, confirm how off-platform inquiries are handled and choose a cutoff. Registration figures are provisional until then.</p>'}
        <form method="post" action="${path}${escape(url.search)}">
          <input type="hidden" name="csrf" value="${auth.csrf}">
          <label>Calendar days after registration<input type="number" name="cutoff" min="1" max="${maxCutoff}" value="${definition?.cutoff ?? ''}" required></label>
          <label><input type="checkbox" name="confirm" required> Count recorded registrations only. Exclude off-platform inquiries as inquiries, including when a visitor later registers.</label>
          <button>Confirm definition</button>
        </form>
      </details>
      ${['website', 'gym_qr'].map(source => table(source, cohort.filter(trial => trial.entry_source === source), today, definition)).join('')}
    `);
  };
}
