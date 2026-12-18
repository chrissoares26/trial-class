import { escape } from './booking-page.mjs';
import { readForm } from './http-form.mjs';
import { entrySourceLabel } from './trial-identity.mjs';

const normalizedName = name => name.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
const matchKey = trial => JSON.stringify([normalizedName(trial.name), trial.email.trim().toLowerCase()]);
const pairKey = (first, second) => JSON.stringify([first, second].sort());

export function repeatTrialRoutes({ db, html, redirect }) {
  const active = db.prepare(`
    SELECT root, registration_order, name, email, entry_source, label
    FROM trial_groups JOIN bookings ON bookings.request = root
    WHERE merged_into IS NULL ORDER BY registration_order
  `);
  const separate = db.prepare(`
    SELECT coalesce(a.merged_into, a.root) AS first, coalesce(b.merged_into, b.root) AS second
    FROM separate_trials
    JOIN trial_groups AS a ON a.root = separate_trials.first
    JOIN trial_groups AS b ON b.root = separate_trials.second
  `);
  const canonical = db.prepare('SELECT coalesce(merged_into, root) AS root FROM trial_groups WHERE root = ?');
  const keepSeparate = db.prepare('INSERT OR IGNORE INTO separate_trials (first, second) VALUES (?, ?)');
  const mergeGroups = db.prepare('UPDATE trial_groups SET merged_into = ? WHERE root = ? OR merged_into = ?');
  const moveVisits = db.prepare('UPDATE OR IGNORE return_visits SET trial = ? WHERE trial = ?');
  const removeVisits = db.prepare('DELETE FROM return_visits WHERE trial = ?');
  const moveMembership = db.prepare(`
    INSERT INTO trial_memberships (trial, paid_on) SELECT ?, paid_on FROM trial_memberships WHERE trial = ?
    ON CONFLICT(trial) DO UPDATE SET paid_on = min(trial_memberships.paid_on, excluded.paid_on)
  `);
  const removeMembership = db.prepare('DELETE FROM trial_memberships WHERE trial = ?');
  const ignoredPairs = () => new Set(separate.all().map(row => pairKey(row.first, row.second)));

  function candidates() {
    const groups = new Map();
    const ignored = ignoredPairs();
    const pairs = [];
    for (const trial of active.all()) {
      const key = matchKey(trial);
      const earlier = groups.get(key) ?? [];
      for (const other of earlier) {
        if (!ignored.has(pairKey(other.root, trial.root))) pairs.push([other, trial]);
      }
      earlier.push(trial);
      groups.set(key, earlier);
    }
    return pairs;
  }

  return async (req, res, auth) => {
    const path = '/owner/repeat-trials';
    if (req.method === 'GET') {
      const pairs = candidates();
      const describe = trial => `<li><a href="/owner/outcomes/${escape(trial.root)}">${escape(trial.name)}</a>
        · ${escape(trial.email)} · ${entrySourceLabel(trial.entry_source)} · ${escape(trial.label)}</li>`;
      return html(res, 200, 'Possible repeat trials', `
        <p><a href="/owner">Back to session roster</a></p>
        ${pairs.length ? pairs.map(([first, second]) => `<section>
          <ul>${describe(first)}${describe(second)}</ul>
          <form method="post" action="${path}">
            <input type="hidden" name="csrf" value="${auth.csrf}">
            <input type="hidden" name="first" value="${escape(first.root)}">
            <input type="hidden" name="second" value="${escape(second.root)}">
            <button name="action" value="merge">Merge into first registration</button>
            <button name="action" value="separate">Keep separate</button>
          </form>
        </section>`).join('') : '<p>No possible repeat trials to review.</p>'}`);
    }

    if (req.method !== 'POST') return res.writeHead(405, { Allow: 'GET, POST' }).end();
    const form = await readForm(req, res);
    if (!form) return;
    if (form.get('csrf') !== auth.csrf) return res.writeHead(403).end();
    const first = form.get('first') ?? '';
    const second = form.get('second') ?? '';
    const action = form.get('action');
    if (!['merge', 'separate'].includes(action) || first === second) return res.writeHead(400).end();

    db.exec('BEGIN IMMEDIATE');
    let committed = false;
    try {
      const firstTrial = canonical.get(first);
      const secondTrial = canonical.get(second);
      if (!firstTrial || !secondTrial) return res.writeHead(404).end();
      const sameTrial = firstTrial.root === secondTrial.root;
      const ignored = ignoredPairs().has(pairKey(first, second));
      if ((action === 'merge' && sameTrial) || (action === 'separate' && ignored && !sameTrial)) {
        return redirect(res, path);
      }
      const pair = candidates().find(([older, newer]) => pairKey(older.root, newer.root) === pairKey(first, second));
      if (!pair) {
        return html(res, 409, 'Review this match again', `<p><a href="${path}">Back to possible repeat trials</a></p>`);
      }
      const [original, duplicate] = pair;
      if (action === 'separate') {
        keepSeparate.run(original.root, duplicate.root);
      } else {
        moveVisits.run(original.root, duplicate.root);
        removeVisits.run(duplicate.root);
        moveMembership.run(original.root, duplicate.root);
        removeMembership.run(duplicate.root);
        mergeGroups.run(original.root, duplicate.root, duplicate.root);
      }
      db.exec('COMMIT');
      committed = true;
      return redirect(res, path);
    } finally {
      if (!committed) db.exec('ROLLBACK');
    }
  };
}
