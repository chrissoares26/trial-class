# Vibes BJJ trial booking

Requires Node.js 24.13 or later. No package installation is needed.

```sh
node --test
node --env-file=.env server.mjs
```

Set `RESEND_API_KEY` and `RESEND_FROM` in the environment or an untracked `.env` file. Use a Resend sender on a verified domain. Open http://localhost:3000 and choose DE or EN. The server sends a real confirmation for each new booking.

The booking page offers the next 14 Oberursel calendar days from the published weekly timetable. Set `TRIAL_CAPACITY` to the approved number of trial visitors per session. The default is one. Review pilot eligibility and holiday dates before accepting public bookings. Ticket 02 adds per-session controls.

SQLite defaults to `bookings.sqlite`. Set `BOOKING_DATABASE` to a persistent file path when hosting so reservations survive restarts, and use the same file for all instances of the booking server. `PORT` defaults to 3000.

If email delivery fails, the visitor keeps their reserved spot and can retry from the response page. The retry uses the same Resend idempotency key.
