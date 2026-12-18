# Vibes BJJ trial booking

Requires Node.js 24.13 or later. No package installation is needed.

```sh
node --test
node --env-file=.env server.mjs
```

Set `RESEND_API_KEY` and `RESEND_FROM` in the environment or an untracked `.env` file. Use a Resend sender on a verified domain. For a local run set `OWNER_LOCAL_HTTP=1` and open http://127.0.0.1:3000. For a hosted run set `BOOKING_PUBLIC_ORIGIN` to the public HTTPS origin so the personal check-in links work. The server sends a real confirmation for each new booking.

The booking page offers the next 14 Oberursel calendar days from the published weekly timetable. Set `TRIAL_CAPACITY` to the default number of trial visitors per session. The default is one.

See the [pilot launch and review runbook](docs/pilot-launch.md) for owner approvals, staging rehearsal, the website and gym QR handoff, and the four-week readout. An optional Vibes-supplied intro video can be configured through `BOOKING_INTRO_VIDEO_URL`, a direct HTTPS media URL.

## Owner dashboard

Set `OWNER_1_USERNAME`, `OWNER_1_PASSWORD`, `OWNER_2_USERNAME`, and `OWNER_2_PASSWORD` in the server environment. Generate a separate password for each owner with `openssl rand -hex 24`. Without owner credentials, owner sign-in is disabled.

Open `/owner` to view each session's roster, change trial eligibility or capacity for an individual session, or block and unblock a date. Review pilot eligibility and holiday dates before accepting public bookings. Existing bookings remain visible if availability changes.

Serve the dashboard over HTTPS so the secure session cookie is available. For local testing over HTTP only, set `OWNER_LOCAL_HTTP=1`; this binds the server to `127.0.0.1`. Owner sessions expire after eight hours or on server restart.

SQLite defaults to `bookings.sqlite`. Set `BOOKING_DATABASE` to a persistent file path when hosting so reservations survive restarts, and use the same file for all instances of the booking server. `PORT` defaults to 3000.

If email delivery fails, the visitor keeps their reserved spot and can retry from the response page. The retry uses the same Resend idempotency key.

## Cancellation and rebooking

New website confirmations include a private cancellation link. Opening it shows the booked session and a confirmation button. Confirming releases the place and offers a replacement session using the same participant details. Each cancellation can lead to one replacement, which receives its own confirmation and private links. Owners can still see the cancelled booking on the original roster, and the replacement points back to it. Earlier confirmation emails do not contain a cancellation link. Keep cancellation links out of access logs alongside check-in links.

## Check-in and waivers

Set `CHECK_IN_GYM_KEY` to a generated value from `openssl rand -hex 24` and point the gym QR code at `/check-in?venue=<CHECK_IN_GYM_KEY>` on the booking origin. Guardian signing requires the gym QR link plus the private booking code; the gym signing session lasts 30 minutes. Keep the gym QR displayed at the gym and out of public web pages and access logs. Visitors can open the private link in their confirmation or enter its booking code after scanning the gym QR. The code grants access to that booking, so share it only with the participant or their guardian and keep it out of access logs. Older reservations keep their roster entries and do not have a check-in code from their original confirmation.

Set `APPROVED_WAIVERS_FILE` to a JSON file with top-level `adult` and `guardian` records. Each record requires a `version` identifier and the full owner-approved plain text under `de` and `en`. Use a new version identifier when approved wording changes. Signing stays unavailable until the file is configured. Each signature preserves the wording shown, its language and version, the signer and role, and the signing time. Check-in remains separate from staff-confirmed attendance.

The same gym QR page lets walk-ins register for a published session on the current Oberursel date. Owners see them alongside website bookings and can admit them after the appropriate waiver is signed. The online cutoff and online availability rules apply to website reservations. Staff decide whether the session is suitable and has room for a walk-in. An admitted walk-in counts toward capacity for any later online reservations. Staff give walk-ins first-visit instructions in person.

Owners can cancel a session before it starts from the session roster. Session cancellation closes online reservations and walk-in registration for that session. Active website bookings receive a cancellation email in their booking language with a private rebooking link. For walk-ins already at the gym, inform them in person.

The roster shows sent and pending cancellation emails. Retry pending emails from the roster after a delivery error. The retry window lasts 23 hours from the first attempt so retries stay within Resend's 24-hour idempotency window. After that, check Resend for unconfirmed deliveries before contacting those visitors.

## Attendance and trial outcomes

Open **Manage outcomes** on a roster entry to mark attendance, a no-show, or a cancellation, or to return the entry to unresolved. Owners can correct individual outcomes. A cancelled session or a booking already replaced through rebooking stays cancelled.

The earliest confirmed visit is day one of the ten-day trial in Oberursel. If an owner corrects the first attendance, the next confirmed visit, if any, becomes day one. Record return visits with their local date and time. Set or clear the paid membership start date independently. The same trial outcomes remain visible across linked bookings.

## Repeat trial review

Open **Possible repeat trials** in the owner dashboard to compare registrations with the same participant name and contact email, ignoring case and extra spaces in names. A shared email alone does not group siblings. Confirm the match to merge the trial histories or choose **Keep separate** if they are different participants.

A merge keeps the original registration's entry source and combines recorded visits. If both histories have paid membership dates, the earlier date is kept and can be corrected from **Manage outcomes**. Bookings and signed waivers remain on their respective sessions, and a merge does not release reserved places. Resolve any excess reservation separately from the roster.

## Trial follow-ups

The hosted server checks once a minute for optional trial email. The first-visit follow-up becomes due at 09:00 Oberursel time on the next calendar day. New follow-ups are sent only on that day. A no-show can receive one rebooking invitation before their first attendance. Both messages use the triggering booking's language.

Possible repeat trials wait for owner review before new optional emails go out. Attendance corrections and paid membership are checked before each attempt. The unsubscribe link opts the contact email address out of optional trial email, including when siblings share that address. Booking and cancellation emails still go out.

Failed optional sends can retry once a minute for up to 23 hours from the first attempt with the same Resend idempotency key and payload. The worker does not resend a confirmed delivery or retry an ambiguous attempt whose triggering booking is no longer applicable.

## Pilot outcomes

Open **Pilot outcomes** in the owner dashboard. Filter by original registration dates to review the four-week pilot cohort. Each resolved trial counts once and keeps its first entry source. Review possible repeat trials before publishing rates.

The primary measure is the second-visit rate within 14 calendar days of first attendance. The 10-day trial includes first attendance as day one. The 14-day and 30-day windows include their last calendar date. A window is complete on the following local date, so even early successes stay out of final counts and rates while their windows are open. Expand an open-window list to see the participant and the last day of observation.

Before publishing, confirm the registration-to-attendance cutoff in the dashboard and agree that the denominator includes recorded registrations only. Off-platform inquiries are excluded as inquiries, and later in-app registrations count once. Before confirmation, the registration row shows observed figures to date. Older records lack original registration dates and are excluded from that metric after confirmation and from date-filtered cohorts. They remain available for the other measures in the unfiltered report.
