# Vibes BJJ four-week pilot

## Approval before launch

Record the decision and date for each co-owner in the gym's private launch notes. Use the same notes for rehearsal results and the review dates.

- Obtain the current adult and guardian paper waivers. Both owners approve the German and English digital wording, fields, versions, and signing paths. Configure the approved texts through `APPROVED_WAIVERS_FILE`. Keep health and injury fields out unless the owners have approved a specific requirement and how to handle it.
- Both owners approve which staff can view participant details and signed waivers, how long the records and backups are kept, and who handles access or deletion requests. Keep the approved waiver file, database, backups, and credential values out of the public repository.
- Both owners approve the timetable, trial-eligible sessions, capacity, blocked dates, and the staff handoff for walk-ins. Set up and test each owner's separate sign-in. Check the gym's holiday dates against the rolling booking calendar.
- Both owners approve the German and English booking confirmation, cancellation, rebooking, and optional follow-up copy. Confirm the sender domain and quota in the gym's Resend account. Resend publishes a free transactional allowance of 100 emails per UTC day and 3,000 per month, including inbound email. [Resend account quotas](https://resend.com/docs/knowledge-base/account-quotas-and-limits)
- Agree on the registration-to-attendance cutoff and on excluding off-platform inquiries as inquiries. Record the cutoff in **Pilot outcomes**. A later in-app registration counts once. Use comparable, reliable historical counts if the gym has them. Otherwise record that this pilot supplies the baseline.

## Rehearse on staging

Use a separate SQLite file, synthetic booking details, and test inboxes controlled by the gym. Configure the public HTTPS origin, the two owner accounts, approved waiver versions, the gym QR key, and the verified sender before the owner rehearsal. The local automated rehearsal uses an in-memory database and substitute email delivery.

```sh
node --test --test-name-pattern='an adult signs the German|a guardian retrieves|gym QR walk-ins|private cancellation|owners close a session|owners correct attendance'
```

| Rehearsal | Verify with both owners |
| --- | --- |
| Adult website booking | Book from the German page. Receive confirmation, open the personal link, and sign the adult waiver. Signing alone leaves check-in unset. Check in and confirm attendance from the roster. |
| Parent website booking | Book from the English page for a minor taking an adult class. Scan the printed gym QR, retrieve the booking with its code, and sign as guardian. Verify the participant, class, signer, waiver version, and signing time on the roster. |
| Gym QR walk-in | Scan the same QR without a booking after online booking closes. Register, sign, and ask staff to admit the walk-in. Confirm that the roster shows Gym QR and the attendance remains unresolved until staff confirm it. Give arrival and class instructions in person. |
| Cancellation and rebooking | Open a personal cancellation link, confirm once, and verify that the place returns to availability. Rebook from the link. Cancel a separate staging session from the owner roster and check that all affected test visitors receive localized rebooking emails. |
| Attendance correction | Mark a test entry attended, verify that its trial begins on the session's Oberursel date, then correct it to a no-show or unresolved. Verify the revised trial date, report, and follow-up eligibility. |

Record the build commit, staging origin, rehearsal date, results, and remaining issues in the launch notes. Check the actual inbox and mobile QR scan during this rehearsal.

## Launch

1. Deploy the approved build at the booking HTTPS origin using a persistent SQLite file. Set `BOOKING_PUBLIC_ORIGIN` to that origin and verify the host and language paths on a phone. Keep private participant URLs and the gym QR key out of access logs.
2. If Vibes supplies an approved intro video with captions included in the picture, set `BOOKING_INTRO_VIDEO_URL` to the direct HTTPS media file. Check playback and captions in both booking languages. The video is optional.
3. In the Vibes website editor, repoint the existing German trial CTA to `<booking-origin>/?lang=de` and the English **Free trial** CTA to `<booking-origin>/?lang=en`. Record the previous CTA targets and verify both paths after publishing. [Vibes BJJ English site](https://www.vibesbjj.de/en.php)
4. Place the printed gym QR at check-in and test both booking retrieval and walk-in registration. Record the first and last registration dates of the four-week cohort in Oberursel local time. If intake needs to pause, restore the previous CTA links and close online trial availability. Have front-desk staff pause new walk-in registration and admission while keeping the QR accessible to booked visitors. Keep roster access and existing booking links available.

## Four-week review

1. After four weeks, both owners review the cohort using the recorded registration-date range in **Pilot outcomes**. Resolve possible repeat trials and check unresolved attendance before sharing rates.
2. Record counts, denominators, and rates by website and Gym QR. Review the 14-day second-visit rate first, followed by registration-to-attendance, second visit within the 10-day trial, and 30-day paid membership. Record any workflow issues that explain the results.
3. Review the open-window lists and note the latest observation end date. Treat the four-week readout as provisional for measures with open windows. After the last window closes, refresh the same registration-date range and capture the final rates.
4. Compare with historical counts only when their cohort and definitions are comparable. If there are no comparable counts, save the final pilot figures as the baseline for the next trial cohort. Keep the report summary aggregate and store participant-level details in the owner dashboard.
