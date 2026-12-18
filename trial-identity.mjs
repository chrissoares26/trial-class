export function migrateTrialIdentity(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS trial_groups (
      registration_order INTEGER PRIMARY KEY,
      root TEXT UNIQUE NOT NULL REFERENCES bookings(request),
      merged_into TEXT REFERENCES trial_groups(root)
    );
    CREATE INDEX IF NOT EXISTS trial_groups_merge_target ON trial_groups(merged_into);

    INSERT OR IGNORE INTO trial_groups (root)
    SELECT request FROM bookings WHERE replaces_booking IS NULL ORDER BY rowid;

    CREATE TRIGGER IF NOT EXISTS register_trial_group
    AFTER INSERT ON bookings WHEN new.replaces_booking IS NULL
    BEGIN
      INSERT INTO trial_groups (root) VALUES (new.request);
    END;

    CREATE TABLE IF NOT EXISTS separate_trials (
      first TEXT NOT NULL REFERENCES trial_groups(root),
      second TEXT NOT NULL REFERENCES trial_groups(root),
      PRIMARY KEY (first, second)
    );

    CREATE VIEW IF NOT EXISTS booking_trials AS
    WITH RECURSIVE booking_roots (booking, root) AS (
      SELECT root, root FROM trial_groups
      UNION ALL
      SELECT next.request, previous.root
      FROM bookings AS next JOIN booking_roots AS previous ON next.replaces_booking = previous.booking
    )
    SELECT booking_roots.booking, coalesce(trial_groups.merged_into, trial_groups.root) AS trial
    FROM booking_roots JOIN trial_groups USING (root);

    CREATE VIEW IF NOT EXISTS trial_attendance AS
    SELECT booking_trials.trial,
      substr(session, 1, 10) || 'T' || substr(session, 12, 2) || ':' || substr(session, 14, 2) AS visit_at
    FROM booking_trials JOIN bookings ON bookings.request = booking_trials.booking
    WHERE attendance_status = 'attended' AND cancelled_at IS NULL
    UNION
    SELECT trial, visit_at FROM return_visits;
  `);
}

export const entrySourceLabel = source => source === 'gym_qr' ? 'Gym QR' : 'Website';

const normalizedName = name => name.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
const matchKey = trial => JSON.stringify([normalizedName(trial.name), trial.email.trim().toLowerCase()]);
export const pairKey = (first, second) => JSON.stringify([first, second].sort());

export function repeatTrialCandidates(db) {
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

  return { candidates, ignoredPairs };
}
