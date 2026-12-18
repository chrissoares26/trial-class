# Vibes BJJ trial booking

Requires Node.js 24.13 or later. No package installation is needed.

```sh
node --test
node --env-file=.env server.mjs
```

Set `RESEND_API_KEY` and `RESEND_FROM` in the environment or an untracked `.env` file. Use a Resend sender on a verified domain. Open http://localhost:3000 and choose DE or EN. The server sends a real confirmation for each new booking.

The booking page offers the next 14 Oberursel calendar days from the published weekly timetable. Set `TRIAL_CAPACITY` to the default number of trial visitors per session. The default is one.

## Owner dashboard

Set `OWNER_1_USERNAME`, `OWNER_1_PASSWORD`, `OWNER_2_USERNAME`, and `OWNER_2_PASSWORD` in the server environment. Generate a separate password for each owner with `openssl rand -hex 24`. Without owner credentials, owner sign-in is disabled.

Open `/owner` to view each session's roster, change trial eligibility or capacity for an individual session, or block and unblock a date. Review pilot eligibility and holiday dates before accepting public bookings. Existing bookings remain visible if availability changes.

Serve the dashboard over HTTPS so the secure session cookie is available. For local testing over HTTP only, set `OWNER_LOCAL_HTTP=1`; this binds the server to `127.0.0.1`. Owner sessions expire after eight hours or on server restart.

SQLite defaults to `bookings.sqlite`. Set `BOOKING_DATABASE` to a persistent file path when hosting so reservations survive restarts, and use the same file for all instances of the booking server. `PORT` defaults to 3000.

If email delivery fails, the visitor keeps their reserved spot and can retry from the response page. The retry uses the same Resend idempotency key.
