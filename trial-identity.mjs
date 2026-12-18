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
