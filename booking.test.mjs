import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { createBookingServer } from './booking.mjs';

async function start(t, options = {}) {
  const emails = [];
  const server = createBookingServer({
    databasePath: ':memory:',
    now: () => new Date('2026-12-21T14:59:59Z'),
    capacity: 1,
    sendConfirmation: async (email) => { emails.push(email); },
    ...options,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, emails, runFollowUps: server.runTrialFollowUps };
}

async function form(url, language) {
  const page = await fetch(`${url}/?lang=${language}`);
  const html = await page.text();
  return new URLSearchParams({
    lang: language,
    request: html.match(/name="request" value="([^"]+)"/)[1],
    session: '2026-12-21-1800',
    name: 'Taylor Example',
    participantType: 'adult',
    email: 'taylor@example.com',
  });
}

function book(url, body) {
  return fetch(url, { method: 'POST', body });
}

test('German booking confirms a published class and emails arrival and clothing instructions', async t => {
  const { url, emails } = await start(t);
  const response = await book(url, await form(url, 'de'));
  assert.equal(response.status, 201);
  assert.match(await response.text(), /Buchung bestätigt/);
  assert.equal(emails[0].to, 'taylor@example.com');
  assert.match(emails[0].text, /Zimmersmühlenweg/);
  assert.match(emails[0].text, /Sportkleidung/);
  assert.match(emails[0].text, /18:00/);
});

test('two visitors competing for the final spot receive one booking and one localized conflict', async t => {
  const { url, emails } = await start(t);
  const first = await form(url, 'en');
  const second = await form(url, 'en');
  second.set('email', 'other@example.com');
  const responses = await Promise.all([book(url, first), book(url, second)]);
  assert.deepEqual(responses.map(response => response.status).sort(), [201, 409]);
  assert.match(await responses.find(response => response.status === 409).text(), /no longer available/);
  assert.equal(emails.length, 1);
  assert.match(emails[0].subject, /Booking confirmed/);
  assert.match(emails[0].text, /clean sportswear/);
  assert.doesNotMatch(await (await fetch(url)).text(), /value="2026-12-21-1800"/);
});

test('a session closes exactly two hours before start, even with a previously loaded form', async t => {
  let instant = new Date('2026-12-21T14:59:59Z');
  const { url, emails } = await start(t, { now: () => instant });
  const body = await form(url, 'en');
  instant = new Date('2026-12-21T15:00:00Z');
  assert.equal((await book(url, body)).status, 409);
  assert.doesNotMatch(await (await fetch(url)).text(), /value="2026-12-21-1800"/);
  assert.equal(emails.length, 0);
});

test('retrying a failed confirmation retains one booking and reuses the delivery key', async t => {
  const keys = [];
  const { url } = await start(t, {
    sendConfirmation: async (_message, key) => {
      keys.push(key);
      if (keys.length === 1) throw new Error('Temporary failure');
    },
  });
  const body = await form(url, 'en');
  const initial = await book(url, body);
  assert.equal(initial.status, 503);
  assert.match(await initial.text(), /Your spot is reserved/);
  assert.equal((await book(url, await form(url, 'en'))).status, 409);
  assert.equal((await book(url, body)).status, 201);
  assert.equal((await book(url, body)).status, 201);
  assert.deepEqual(keys, [body.get('request'), body.get('request')]);
});

test('published children’s class and local start times appear across the spring clock change', async t => {
  const { url, emails } = await start(t, { now: () => new Date('2026-03-27T23:00:00Z') });
  const page = await (await fetch(`${url}/?lang=en`)).text();
  assert.match(page, /value="2026-04-01-1700"[^>]*>[^<]*17:00 · Gi Children/);
  const body = await form(url, 'en');
  body.set('session', '2026-03-30-0700');
  assert.equal((await book(url, body)).status, 201);
  assert.match(emails[0].text, /07:00 · Gi Adults/);
});

async function signIn(url, username) {
  const response = await fetch(`${url}/owner/login`, {
    method: 'POST', redirect: 'manual',
    body: new URLSearchParams({ username, password: `test-secret-for-${username}` }),
  });
  assert.equal(response.status, 303);
  return response.headers.get('set-cookie').split(';')[0];
}

test('both owners can manage the same roster while visitors cannot access it', async t => {
  const { url } = await start(t, {
    owners: { alex: 'test-secret-for-alex', sam: 'test-secret-for-sam' },
  });
  assert.equal((await fetch(`${url}/owner`, { redirect: 'manual' })).status, 303);
  assert.equal((await fetch(`${url}/owner/availability`, { method: 'POST' })).status, 403);
  const stale = await form(url, 'en');
  const alex = await signIn(url, 'alex');
  const sam = await signIn(url, 'sam');
  const denied = await fetch(`${url}/owner/login`, {
    method: 'POST', redirect: 'manual',
    body: new URLSearchParams({ username: 'alex', password: 'test-secret-for-sam' }),
  });
  assert.equal(denied.status, 401);
  assert.equal(denied.headers.get('set-cookie'), null);
  const missingCsrf = await fetch(`${url}/owner/dates`, {
    method: 'POST', headers: { cookie: alex },
    body: new URLSearchParams({ date: '2026-12-21', blocked: 'on' }),
  });
  assert.equal(missingCsrf.status, 403);
  async function dashboard(cookie) {
    return (await fetch(`${url}/owner?session=2026-12-21-1800`, { headers: { cookie } })).text();
  }
  async function change(cookie, path, values) {
    const csrf = (await dashboard(cookie)).match(/name="csrf" value="([^"]+)"/)[1];
    return fetch(`${url}/owner/${path}`, {
      method: 'POST', redirect: 'manual', headers: { cookie },
      body: new URLSearchParams({ ...values, csrf }),
    });
  }
  const session = stale.get('session');
  assert.equal((await change(alex, 'availability', { session, capacity: '2' })).status, 303);
  assert.equal((await book(url, stale)).status, 409);
  assert.equal((await change(sam, 'availability', { session, capacity: '2', eligible: 'on' })).status, 303);
  assert.equal((await change(alex, 'dates', { date: '2026-12-21', blocked: 'on' })).status, 303);
  assert.doesNotMatch(await (await fetch(url)).text(), /2026-12-21-1800/);
  assert.equal((await book(url, stale)).status, 409);
  assert.equal((await change(sam, 'dates', { date: '2026-12-21' })).status, 303);
  assert.equal((await book(url, stale)).status, 201);
  const second = await form(url, 'en');
  second.set('name', 'Second Participant');
  assert.equal((await book(url, second)).status, 201);
  assert.equal((await book(url, await form(url, 'en'))).status, 409);
  for (const cookie of [alex, sam]) {
    const roster = await dashboard(cookie);
    assert.match(roster, /Taylor Example/);
    assert.match(roster, /Second Participant/);
    assert.match(roster, /Unresolved/);
  }
  assert.doesNotMatch(await (await fetch(url)).text(), /Taylor Example/);
});

const gymKey = 'a'.repeat(48);
const waivers = {
  adult: { version: 'test-adult-1', de: 'Testtext Erwachsene', en: 'Adult test wording' },
  guardian: { version: 'test-guardian-1', de: 'Testtext Sorgeberechtigte', en: 'Guardian test wording' },
};

test('a guardian retrieves a teenager’s adult-class booking, signs at check-in, and remains pending attendance', async t => {
  const { url, emails } = await start(t, {
    owners: { alex: 'test-secret-for-alex' },
    waivers,
    gymKey,
    publicOrigin: 'https://trials.example.com',
  });
  const body = await form(url, 'en');
  body.set('participantType', 'minor');
  assert.equal((await book(url, body)).status, 201);
  const link = new URL(emails[0].text.match(/https:\/\/trials\.example\.com\/check-in\/[a-f0-9]+/)[0]);
  const code = link.pathname.split('/').at(-1);
  const online = await (await fetch(url + link.pathname)).text();
  assert.match(online, /Taylor Example/);
  assert.doesNotMatch(online, /Guardian test wording/);
  assert.equal((await fetch(`${url}/check-in`, {
    method: 'POST', body: new URLSearchParams({ code: '0'.repeat(48), lang: 'en' }),
  })).status, 404);
  const lookup = await fetch(`${url}/check-in`, {
    method: 'POST', redirect: 'manual', body: new URLSearchParams({ code, lang: 'en', venue: gymKey }),
  });
  assert.equal(lookup.status, 303);
  const gymPath = lookup.headers.get('location');
  assert.doesNotMatch(await (await fetch(url + gymPath)).text(), /Guardian test wording/);
  const cookie = lookup.headers.get('set-cookie').split(';')[0];
  const waiverPage = await (await fetch(url + gymPath, { headers: { cookie } })).text();
  assert.match(waiverPage, /Guardian test wording/);
  const revision = waiverPage.match(/name="revision" value="([^"]+)"/)[1];
  const signed = await fetch(url + gymPath, {
    method: 'POST', redirect: 'manual', headers: { cookie },
    body: new URLSearchParams({ action: 'sign', signer: 'Morgan Example', consent: 'on', version: 'test-guardian-1', revision }),
  });
  assert.equal(signed.status, 303);
  assert.equal((await fetch(url + gymPath, {
    method: 'POST', redirect: 'manual', body: new URLSearchParams({ action: 'check-in' }),
  })).status, 303);
  const roster = await (await fetch(`${url}/owner?session=2026-12-21-1800`, {
    headers: { cookie: await signIn(url, 'alex') },
  })).text();
  assert.match(roster, /Gi adults|NoGi adults/i);
  assert.match(roster, /Morgan Example/);
  assert.match(roster, /test-guardian-1/);
  assert.match(roster, /Checked in · Unresolved/);
});

test('an adult signs the German waiver online without checking in', async t => {
  const { url, emails } = await start(t, { waivers, publicOrigin: 'https://trials.example.com' });
  assert.equal((await book(url, await form(url, 'de'))).status, 201);
  const path = emails[0].text.match(/https:\/\/trials\.example\.com(\/check-in\/[a-f0-9]+)/)[1];
  const waiverPage = await (await fetch(url + path)).text();
  assert.match(waiverPage, /Testtext Erwachsene/);
  const revision = waiverPage.match(/name="revision" value="([^"]+)"/)[1];
  const signed = await fetch(url + path, {
    method: 'POST', redirect: 'manual',
    body: new URLSearchParams({ action: 'sign', consent: 'on', version: 'test-adult-1', revision }),
  });
  assert.equal(signed.status, 303);
  const after = await (await fetch(url + path)).text();
  assert.match(after, /Erklärung unterschrieben/);
  assert.match(after, /Einchecken/);
  assert.doesNotMatch(after, /Eingecheckt/);
});

test('gym QR walk-ins sign waivers and only staff can admit them after online booking closes', async t => {
  let instant = new Date('2026-12-21T14:59:59Z');
  const { url, emails, runFollowUps } = await start(t, {
    now: () => instant,
    owners: { alex: 'test-secret-for-alex' },
    gymKey,
    publicOrigin: 'https://trials.example.com',
    waivers,
  });
  const session = '2026-12-21-1800';
  assert.equal((await book(url, await form(url, 'en'))).status, 201);
  instant = new Date('2026-12-21T15:30:00Z');
  const qr = `${url}/check-in?lang=en&venue=${gymKey}`;
  const qrPage = await (await fetch(qr)).text();
  assert.match(qrPage, /Find my booking/);
  const registerUrl = url + qrPage.match(/href="([^"]+)">Register as a walk-in/)[1].replaceAll('&amp;', '&');
  const ownerCookie = await signIn(url, 'alex');
  const dashboard = async () => (await fetch(`${url}/owner?session=${session}`, { headers: { cookie: ownerCookie } })).text();
  const admit = (id, csrf, cookie) => fetch(`${url}/owner/admit-walk-in`, {
    method: 'POST', redirect: 'manual', headers: cookie ? { cookie } : {},
    body: new URLSearchParams({ session, booking: id, csrf }),
  });
  assert.doesNotMatch(await (await fetch(url)).text(), new RegExp(session));
  const outcomes = [];
  for (const [participantType, name, version, wording] of [
    ['adult', 'Adult Walk-in', 'test-adult-1', 'Adult test wording'],
    ['minor', 'Teen Walk-in', 'test-guardian-1', 'Guardian test wording'],
  ]) {
    const registration = await (await fetch(registerUrl)).text();
    const id = registration.match(/name="request" value="([^"]+)"/)[1];
    const response = await fetch(registerUrl, {
      method: 'POST', redirect: 'manual',
      body: new URLSearchParams({ request: id, session, name, participantType, email: 'family@example.com' }),
    });
    assert.equal(response.status, 303);
    const location = response.headers.get('location');
    let cookie = response.headers.get('set-cookie').split(';')[0];
    if (participantType === 'adult') {
      instant = new Date('2026-12-21T16:01:00Z');
      const expired = await (await fetch(url + location, { headers: { cookie } })).text();
      assert.doesNotMatch(expired, /Adult test wording/);
      const code = expired.match(/<code>([a-f0-9]{48})<\/code>/)[1];
      const resume = await fetch(qr, {
        method: 'POST', redirect: 'manual', body: new URLSearchParams({ code, lang: 'en', venue: gymKey }),
      });
      assert.equal(resume.headers.get('location'), location);
      cookie = resume.headers.get('set-cookie').split(';')[0];
    }
    const signing = await (await fetch(url + location, { headers: { cookie } })).text();
    assert.match(signing, new RegExp(wording));
    const csrf = (await dashboard()).match(/name="csrf" value="([^"]+)"/)[1];
    assert.equal((await admit(id, csrf)).status, 403);
    assert.equal((await admit(id, csrf, ownerCookie)).status, 409);
    const revision = signing.match(/name="revision" value="([^"]+)"/)[1];
    assert.equal((await fetch(url + location, {
      method: 'POST', redirect: 'manual', headers: { cookie },
      body: new URLSearchParams({ action: 'sign', consent: 'on', version, revision, signer: 'Guardian Example' }),
    })).status, 303);
    assert.equal((await admit(id, csrf, ownerCookie)).status, 303);
    outcomes.push({ id, csrf });
    const roster = await dashboard();
    assert.match(roster, /Taylor Example/);
    assert.match(roster, new RegExp(`${name}[^]*Gym QR[^]*Admitted[^]*Unresolved`));
  }
  assert.equal(emails.length, 1);
  assert.equal(emails[0].to, 'taylor@example.com');
  instant = new Date('2026-12-21T17:15:00Z');
  for (const [index, { id, csrf }] of outcomes.entries()) {
    assert.equal((await fetch(`${url}/owner/outcomes/${id}`, {
      method: 'POST', redirect: 'manual', headers: { cookie: ownerCookie },
      body: new URLSearchParams({ action: 'attendance', status: index === 0 ? 'attended' : 'no_show', csrf }),
    })).status, 303);
  }
  await runFollowUps();
  assert.match(emails[1].subject, /new trial session/i);
  const rebook = url + emails[1].text.match(/\/cancel\/[a-f0-9]{48}\/rebook/)[0];
  const html = await fetch(rebook).then(response => response.text());
  const request = html.match(/name="request" value="([^"]+)"/)[1];
  assert.equal((await fetch(rebook, {
    method: 'POST', body: new URLSearchParams({ request, session: '2026-12-23-1800' }),
  })).status, 201);
  const replacement = await fetch(`${url}/owner/outcomes/${request}`, { headers: { cookie: ownerCookie } })
    .then(response => response.text());
  assert.match(replacement, /Original entry · Gym QR/);
  instant = new Date('2026-12-22T08:00:00Z');
  await runFollowUps();
  assert.equal(emails.length, 4);
  assert.match(emails[3].subject, /Thanks for coming/);
  assert.equal(emails[3].to, 'family@example.com');
  const reportCookie = await signIn(url, 'alex');
  const report = await fetch(`${url}/owner/pilot-outcomes`, { headers: { cookie: reportCookie } })
    .then(response => response.text());
  assert.match(report, /<h2>Website<\/h2>\s*<p>1 participant in cohort/);
  assert.match(report, /<h2>Gym QR<\/h2>\s*<p>2 participants in cohort/);
  assert.match(report.slice(report.indexOf('<h2>Gym QR</h2>')),
    /Second visit within 14 days \(primary\)<\/th><td>0<\/td><td>0<\/td><td>—<\/td><td>1<\/td>/);
});

test('private cancellation safely frees one slot and rebooking keeps one linked reservation', async t => {
  const { url, emails } = await start(t, {
    publicOrigin: 'https://trials.example.com',
    owners: { alex: 'test-secret-for-alex' },
  });
  const original = await form(url, 'en');
  assert.equal((await book(url, original)).status, 201);
  const links = emails[0].text.match(/\/cancel\/[a-f0-9]{48}/g);
  const checkInPath = emails[0].text.match(/\/check-in\/[a-f0-9]{48}/)[0];
  assert.equal(links.length, 1);
  const cancel = url + links[0];
  const sibling = await form(url, 'en');
  sibling.set('session', '2026-12-21-1930');
  sibling.set('name', 'Second Participant');
  assert.equal((await book(url, sibling)).status, 201);

  assert.equal((await fetch(cancel)).status, 200);
  assert.equal((await book(url, await form(url, 'en'))).status, 409);
  assert.equal((await fetch(`${url}/cancel/${'0'.repeat(48)}`, { method: 'POST' })).status, 404);
  const cancelBooking = () => fetch(cancel, { method: 'POST', redirect: 'manual' });
  assert.equal((await cancelBooking()).status, 303);
  assert.equal((await cancelBooking()).status, 303);
  assert.equal((await book(url, original)).status, 409);
  assert.equal((await fetch(url + checkInPath)).status, 410);

  const replacementVisitor = await form(url, 'en');
  assert.equal((await book(url, replacementVisitor)).status, 201);
  assert.equal((await cancelBooking()).status, 303);
  const nextVisitor = await form(url, 'en');
  assert.equal((await book(url, nextVisitor)).status, 409);
  nextVisitor.set('session', sibling.get('session'));
  assert.equal((await book(url, nextVisitor)).status, 409);

  const cancelledPage = await (await fetch(cancel)).text();
  const rebook = url + cancelledPage.match(/href="([^"]+)">Choose another session/)[1];
  const rebookPage = await (await fetch(rebook)).text();
  const rebookRequest = rebookPage.match(/name="request" value="([^"]+)"/)[1];
  const secondRequest = (await (await fetch(rebook)).text()).match(/name="request" value="([^"]+)"/)[1];
  function changeReservation(session, request) {
    return fetch(rebook, { method: 'POST', body: new URLSearchParams({
      session, request,
      name: 'Tampered participant', email: 'wrong@example.com',
    }) });
  }
  const attempts = await Promise.all([
    changeReservation('2026-12-23-1800', rebookRequest),
    changeReservation('2026-12-23-1930', secondRequest),
  ]);
  assert.deepEqual(attempts.map(response => response.status).sort(), [201, 409]);
  const winningSession = attempts[0].status === 201 ? '2026-12-23-1800' : '2026-12-23-1930';
  assert.match(emails.at(-1).text, /\/cancel\/[a-f0-9]{48}/);
  assert.equal(emails.at(-1).to, 'taylor@example.com');

  const cookie = await signIn(url, 'alex');
  const moved = await (await fetch(`${url}/owner?session=${winningSession}`, { headers: { cookie } })).text();
  assert.match(moved, /Taylor Example[^]*Rebooked from[^]*Website/);
  const cancelled = await (await fetch(`${url}/owner?session=2026-12-21-1800`, { headers: { cookie } })).text();
  assert.match(cancelled, /Taylor Example[^]*Cancelled/);
});

test('the original rebooking link recovers a failed replacement email', async t => {
  const deliveries = [];
  const { url } = await start(t, {
    publicOrigin: 'https://trials.example.com',
    sendConfirmation: async (email, key) => {
      deliveries.push({ email, key });
      if (deliveries.length === 2) throw new Error('Temporary failure');
    },
  });
  assert.equal((await book(url, await form(url, 'en'))).status, 201);
  const cancel = url + deliveries[0].email.text.match(/\/cancel\/[a-f0-9]{48}/)[0];
  await fetch(cancel, { method: 'POST' });
  const rebook = `${cancel}/rebook`;
  const requestId = async () => (await (await fetch(rebook)).text()).match(/name="request" value="([^"]+)"/)[1];
  const request = await requestId();
  const body = new URLSearchParams({ request, session: '2026-12-23-1800' });
  assert.equal((await fetch(rebook, { method: 'POST', body })).status, 503);
  assert.equal(await requestId(), request);
  assert.equal((await fetch(rebook, { method: 'POST', body })).status, 201);
  assert.equal(deliveries[1].key, deliveries[2].key);
});

test('owners close a session, notify affected bookings in their language, and retry only failed deliveries', async t => {
  const deliveries = [];
  const { url } = await start(t, {
    capacity: 4, publicOrigin: 'https://trials.example.com', gymKey,
    owners: { alex: 'test-secret-for-alex' },
    sendConfirmation: async (email, key) => {
      deliveries.push({ ...email, key });
      if (email.to === 'b@example.com' && /Session cancelled/.test(email.subject) &&
          deliveries.filter(entry => entry.key === key).length === 1) throw new Error('Temporary failure');
    },
  });
  const session = '2026-12-21-1800';
  const gymRegistration = `${url}/check-in/walk-in?lang=en&venue=${gymKey}`;
  assert.match(await (await fetch(gymRegistration)).text(), new RegExp(session));
  for (const [language, email] of [['de', 'a@example.com'], ['en', 'b@example.com'], ['en', 'c@example.com']]) {
    const body = await form(url, language);
    body.set('email', email);
    assert.equal((await book(url, body)).status, 201);
  }
  const cancelledIndividually = deliveries.at(-1).text.match(/\/cancel\/[a-f0-9]{48}/)[0];
  await fetch(url + cancelledIndividually, { method: 'POST' });
  const stale = await form(url, 'en');
  const cookie = await signIn(url, 'alex');
  const dashboard = async () => (await fetch(`${url}/owner?session=${session}`, { headers: { cookie } })).text();
  const csrf = (await dashboard()).match(/name="csrf" value="([^"]+)"/)[1];
  const cancel = (ownerCookie = cookie, action = 'cancel-session') => fetch(`${url}/owner/${action}`, {
    method: 'POST', redirect: 'manual', headers: { cookie: ownerCookie },
    body: new URLSearchParams({ session, csrf }),
  });
  assert.equal((await cancel('')).status, 403);
  assert.equal((await cancel()).status, 303);
  assert.equal((await book(url, stale)).status, 409);
  assert.doesNotMatch(await (await fetch(url)).text(), new RegExp(session));
  assert.doesNotMatch(await (await fetch(gymRegistration)).text(), new RegExp(session));
  assert.match(await dashboard(), /Session cancelled/);
  assert.match(await dashboard(), /1 pending/);
  assert.equal((await cancel(cookie, 'retry-session-notices')).status, 303);
  assert.equal((await cancel()).status, 303);
  const notices = deliveries.slice(3);
  assert.equal(notices.length, 3);
  assert.equal(notices.filter(email => email.to === 'a@example.com').length, 1);
  assert.ok(notices.every(email => email.to !== 'c@example.com'));
  assert.match(notices[0].subject, /Termin abgesagt/);
  assert.match(notices[1].subject, /Session cancelled/);
  assert.equal(notices[1].key, notices[2].key);
  assert.match(await dashboard(), /0 pending/);
  const rebook = url + notices[0].text.match(/\/cancel\/[a-f0-9]{48}\/rebook/)[0];
  const page = await (await fetch(rebook)).text();
  assert.match(page, /lang="de"/);
  const request = page.match(/name="request" value="([^"]+)"/)[1];
  assert.equal((await fetch(rebook, {
    method: 'POST', body: new URLSearchParams({ request, session: '2026-12-21-1930' }),
  })).status, 201);
  assert.equal(deliveries.at(-1).to, 'a@example.com');
});

test('owners see unconfirmed session notices after the provider retry window closes', async t => {
  let instant = new Date('2026-12-21T14:59:59Z');
  let attempts = 0;
  const { url } = await start(t, {
    now: () => instant, publicOrigin: 'https://trials.example.com',
    owners: { alex: 'test-secret-for-alex' },
    sendConfirmation: async (_message, key) => {
      if (key.startsWith('session-cancelled/')) {
        attempts++;
        throw new Error('Unconfirmed delivery');
      }
    },
  });
  const session = '2026-12-21-1800';
  assert.equal((await book(url, await form(url, 'en'))).status, 201);
  let cookie = await signIn(url, 'alex');
  const dashboard = async () => (await fetch(`${url}/owner?session=${session}`, { headers: { cookie } })).text();
  const post = async action => fetch(`${url}/owner/${action}`, {
    method: 'POST', redirect: 'manual', headers: { cookie },
    body: new URLSearchParams({ session, csrf: (await dashboard()).match(/name="csrf" value="([^"]+)"/)[1] }),
  });
  assert.equal((await post('cancel-session')).status, 303);
  instant = new Date('2026-12-22T14:59:59Z');
  cookie = await signIn(url, 'alex');
  assert.match(await dashboard(), /1 unconfirmed after the retry window/);
  assert.equal((await post('retry-session-notices')).status, 303);
  assert.equal(attempts, 1);
});

test('owners correct attendance and independently record returns and paid membership across local trial days', async t => {
  let instant = new Date('2026-03-26T12:00:00Z');
  const { url } = await start(t, {
    now: () => instant, owners: { alex: 'test-secret-for-alex' },
  });
  const session = '2026-03-27-1800';
  const booking = await form(url, 'en');
  booking.set('session', session);
  assert.equal((await book(url, booking)).status, 201);
  instant = new Date('2026-03-27T19:00:00Z');
  let cookie = await signIn(url, 'alex');
  const roster = async () => (await fetch(`${url}/owner?session=${session}`, { headers: { cookie } })).text();
  const outcomePath = (await roster()).match(/href="([^"]+)">Manage outcomes/)[1];
  const outcomes = async () => (await fetch(url + outcomePath, { headers: { cookie } })).text();
  const save = async values => fetch(url + outcomePath, {
    method: 'POST', redirect: 'manual', headers: { cookie },
    body: new URLSearchParams({ ...values, csrf: (await outcomes()).match(/name="csrf" value="([^"]+)"/)[1] }),
  });
  assert.match(await roster(), /Unresolved/);
  assert.equal((await fetch(url + outcomePath, { method: 'POST' })).status, 403);
  assert.equal((await save({ action: 'attendance', status: 'no_show' })).status, 303);
  assert.match(await roster(), /No-show/);
  assert.equal((await save({ action: 'attendance', status: 'attended' })).status, 303);
  assert.match(await roster(), /Attended/);
  assert.match(await outcomes(), /2026-03-27[^]*2026-04-05/);
  assert.match(await outcomes(), /Day 1 of 10/);
  instant = new Date('2026-03-27T23:30:00Z');
  assert.match(await outcomes(), /Day 2 of 10/);

  instant = new Date('2026-04-05T20:00:00Z');
  cookie = await signIn(url, 'alex');
  assert.match(await outcomes(), /Day 10 of 10/);
  assert.equal((await save({ action: 'visit', visit: '', date: '2026-04-02', time: '18:00' })).status, 303);
  assert.equal((await save({ action: 'membership', date: '2026-04-05' })).status, 303);
  const updated = await outcomes();
  assert.match(updated, /2026-04-02/);
  assert.match(updated, /Paid membership since 2026-04-05/);
  const visit = updated.match(/name="visit" value="([a-f0-9-]{36})"/)[1];
  assert.equal((await save({ action: 'visit', visit, date: '2026-04-03', time: '18:00' })).status, 303);
  assert.equal((await save({ action: 'attendance', status: 'no_show' })).status, 303);
  assert.match(await outcomes(), /2026-04-03[^]*2026-04-12/);
  assert.match(await outcomes(), /Paid membership since 2026-04-05/);
  assert.equal((await save({ action: 'remove-visit', visit })).status, 303);
  assert.match(await outcomes(), /Trial has not started/);
  assert.equal((await save({ action: 'membership', date: '' })).status, 303);
  assert.match(await outcomes(), /No paid membership recorded/);
  assert.equal((await save({ action: 'attendance', status: 'cancelled' })).status, 303);
  assert.match(await roster(), /Cancelled/);
  assert.equal((await save({ action: 'attendance', status: 'pending' })).status, 303);
  assert.match(await roster(), /Unresolved/);
});

test('owners merge a website and QR repeat trial without merging a sibling on the same email', async t => {
  let instant = new Date('2026-12-21T14:00:00Z');
  const { url } = await start(t, {
    now: () => instant, capacity: 4, owners: { alex: 'test-secret-for-alex' }, gymKey, waivers,
  });
  const first = await form(url, 'en');
  first.set('participantType', 'minor');
  first.set('name', ' Taylor Example ');
  assert.equal((await book(url, first)).status, 201);
  const sibling = await form(url, 'en');
  sibling.set('participantType', 'minor');
  sibling.set('name', 'Sibling Example');
  assert.equal((await book(url, sibling)).status, 201);

  instant = new Date('2026-12-23T16:30:00Z');
  const registerUrl = `${url}/check-in/walk-in?lang=en&venue=${gymKey}`;
  const registration = await (await fetch(registerUrl)).text();
  const walkIn = registration.match(/name="request" value="([^"]+)"/)[1];
  const response = await fetch(registerUrl, {
    method: 'POST', redirect: 'manual',
    body: new URLSearchParams({
      request: walkIn, session: '2026-12-23-1800', name: 'TAYLOR   EXAMPLE',
      participantType: 'minor', email: 'TAYLOR@example.com',
    }),
  });
  assert.equal(response.status, 303);
  const cookie = await signIn(url, 'alex');
  const roster = await (await fetch(`${url}/owner?session=${first.get('session')}`, { headers: { cookie } })).text();
  assert.match(roster, /Possible repeat trials/);
  const repeats = `${url}/owner/repeat-trials`;
  assert.equal((await fetch(repeats, { redirect: 'manual' })).status, 403);
  const repeatPage = () => fetch(repeats, { headers: { cookie } }).then(result => result.text());
  const flagged = await repeatPage();
  assert.match(flagged, /Taylor Example/);
  assert.match(flagged, /Gym QR/);
  assert.doesNotMatch(flagged, /Sibling Example/);
  async function saveOutcome(id, values) {
    const path = `${url}/owner/outcomes/${id}`;
    const html = await (await fetch(path, { headers: { cookie } })).text();
    return fetch(path, {
      method: 'POST', redirect: 'manual', headers: { cookie },
      body: new URLSearchParams({ ...values, csrf: html.match(/name="csrf" value="([^"]+)"/)[1] }),
    });
  }
  assert.equal((await saveOutcome(first.get('request'), { action: 'attendance', status: 'attended' })).status, 303);
  assert.equal((await saveOutcome(first.get('request'), { action: 'visit', date: '2026-12-23', time: '10:00' })).status, 303);
  assert.equal((await saveOutcome(walkIn, { action: 'membership', date: '2026-12-23' })).status, 303);
  const merge = () => fetch(repeats, {
    method: 'POST', redirect: 'manual', headers: { cookie },
    body: new URLSearchParams({
      action: 'merge', first: first.get('request'), second: walkIn,
      csrf: flagged.match(/name="csrf" value="([^"]+)"/)[1],
    }),
  });
  assert.equal((await merge()).status, 303);
  assert.equal((await merge()).status, 303);
  assert.match(await repeatPage(), /No possible repeat trials/);

  for (const id of [first.get('request'), walkIn]) {
    const detail = await (await fetch(`${url}/owner/outcomes/${id}`, { headers: { cookie } })).text();
    assert.match(detail, /Original entry · Website/);
    assert.match(detail, /Booking history[^]*Website[^]*Gym QR/);
    assert.match(detail, /2026-12-21[^]*2026-12-30/);
    assert.match(detail, /Return visit · 2026-12-23 10:00/);
    assert.match(detail, /Paid membership since 2026-12-23/);
  }
  const siblingPage = await (await fetch(`${url}/owner/outcomes/${sibling.get('request')}`, { headers: { cookie } })).text();
  assert.match(siblingPage, /Trial has not started/);
  assert.match(siblingPage, /No paid membership recorded/);
  const report = await fetch(`${url}/owner/pilot-outcomes`, { headers: { cookie } }).then(response => response.text());
  assert.match(report, /<h2>Website<\/h2>\s*<p>2 participants in cohort/);
  assert.match(report, /<h2>Gym QR<\/h2>\s*<p>0 participants in cohort/);
});

test('owners can dismiss a matching name and email and leave both trial records separate', async t => {
  const { url } = await start(t, { capacity: 2, owners: { alex: 'test-secret-for-alex' } });
  const first = await form(url, 'en');
  const second = await form(url, 'en');
  assert.equal((await book(url, first)).status, 201);
  assert.equal((await book(url, second)).status, 201);
  const cookie = await signIn(url, 'alex');
  const path = `${url}/owner/repeat-trials`;
  const review = await (await fetch(path, { headers: { cookie } })).text();
  const csrf = review.match(/name="csrf" value="([^"]+)"/)[1];
  async function resolve(action) {
    return fetch(path, {
      method: 'POST', redirect: 'manual', headers: { cookie },
      body: new URLSearchParams({ first: first.get('request'), second: second.get('request'), csrf, action }),
    });
  }
  assert.equal((await resolve('separate')).status, 303);
  assert.equal((await resolve('merge')).status, 409);
  assert.match(await (await fetch(path, { headers: { cookie } })).text(), /No possible repeat trials/);
  const secondOutcome = await (await fetch(`${url}/owner/outcomes/${second.get('request')}`, { headers: { cookie } })).text();
  assert.doesNotMatch(secondOutcome, /Booking history/);
});

test('trial emails use local next-day timing and opt-outs leave booking confirmations enabled', async t => {
  let instant = new Date('2026-03-26T12:00:00Z');
  const { url, emails, runFollowUps } = await start(t, {
    now: () => instant, capacity: 4, publicOrigin: 'https://trials.example.com',
    owners: { alex: 'test-secret-for-alex' },
  });
  const session = '2026-03-27-1800';
  const registrations = [];
  for (const [lang, name, email] of [
    ['de', 'First Attendee', 'attendee@example.com'],
    ['en', 'Missed Trial', 'missed@example.com'],
  ]) {
    const body = await form(url, lang);
    body.set('session', session);
    body.set('name', name);
    body.set('email', email);
    assert.equal((await book(url, body)).status, 201);
    registrations.push(body);
  }
  async function mark(body, status) {
    const cookie = await signIn(url, 'alex');
    const page = `${url}/owner/outcomes/${body.get('request')}`;
    const html = await fetch(page, { headers: { cookie } }).then(response => response.text());
    return fetch(page, {
      method: 'POST', redirect: 'manual', headers: { cookie },
      body: new URLSearchParams({ action: 'attendance', status, csrf: html.match(/name="csrf" value="([^"]+)"/)[1] }),
    });
  }
  instant = new Date('2026-03-27T18:30:00Z');
  assert.equal((await mark(registrations[0], 'attended')).status, 303);
  assert.equal((await mark(registrations[1], 'no_show')).status, 303);
  await runFollowUps();
  assert.equal(emails.length, 3);
  assert.match(emails[2].subject, /new trial session/i);
  const rebook = url + emails[2].text.match(/\/cancel\/[a-f0-9]{48}\/rebook/)[0];
  const rebookHtml = await fetch(rebook).then(response => response.text());
  const request = rebookHtml.match(/name="request" value="([^"]+)"/)[1];
  assert.equal((await fetch(rebook, {
    method: 'POST', body: new URLSearchParams({ request, session: '2026-03-30-1800' }),
  })).status, 201);

  instant = new Date('2026-03-28T07:59:59Z');
  await runFollowUps();
  assert.equal(emails.length, 4);
  instant = new Date('2026-03-28T08:00:00Z');
  await Promise.all([runFollowUps(), runFollowUps()]);
  assert.equal(emails.length, 5);
  assert.match(emails[4].subject, /Danke.*Training/i);
  const optOut = url + emails[4].text.match(/\/email-preferences\/[a-f0-9]{48}/)[0];
  assert.equal((await fetch(optOut)).status, 200);
  assert.equal((await fetch(optOut, { method: 'POST' })).status, 200);
  const later = await form(url, 'de');
  later.set('session', '2026-03-30-1930');
  later.set('email', 'ATTENDEE@example.com');
  assert.equal((await book(url, later)).status, 201);
  instant = new Date('2026-03-30T19:00:00Z');
  assert.equal((await mark(later, 'no_show')).status, 303);
  await runFollowUps();
  assert.equal(emails.length, 6);
});

test('the trial email worker rechecks attendance and conversion and retries with the original delivery key', async t => {
  let instant = new Date('2026-03-26T12:00:00Z');
  const attempts = [];
  const { url, runFollowUps } = await start(t, {
    now: () => instant, capacity: 6, publicOrigin: 'https://trials.example.com',
    owners: { alex: 'test-secret-for-alex' },
    sendConfirmation: async (email, key) => {
      if (!key.startsWith('trial-follow-up/')) return;
      attempts.push({ email, key });
      if (attempts.length === 1) throw new Error('Unconfirmed attempt');
    },
  });
  const session = '2026-03-27-1800';
  const bookings = [];
  for (const [name, email] of [
    ['Retry Trial', 'retry@example.com'],
    ['Corrected Trial', 'corrected@example.com'],
    ['Converted Trial', 'converted@example.com'],
    ['Repeat Trial', 'repeat@example.com'],
    ['Repeat Trial', 'repeat@example.com'],
  ]) {
    const body = await form(url, 'en');
    body.set('session', session);
    body.set('name', name);
    body.set('email', email);
    assert.equal((await book(url, body)).status, 201);
    bookings.push(body.get('request'));
  }

  instant = new Date('2026-03-27T18:30:00Z');
  let cookie = await signIn(url, 'alex');
  async function save(id, values) {
    const path = `${url}/owner/outcomes/${id}`;
    const html = await fetch(path, { headers: { cookie } }).then(response => response.text());
    return fetch(path, {
      method: 'POST', redirect: 'manual', headers: { cookie },
      body: new URLSearchParams({ ...values, csrf: html.match(/name="csrf" value="([^"]+)"/)[1] }),
    });
  }
  for (const id of bookings) {
    assert.equal((await save(id, { action: 'attendance', status: 'attended' })).status, 303);
  }
  assert.equal((await save(bookings[1], { action: 'attendance', status: 'pending' })).status, 303);
  assert.equal((await save(bookings[2], { action: 'membership', date: '2026-03-27' })).status, 303);
  instant = new Date('2026-03-28T08:00:00Z');
  await runFollowUps();
  await runFollowUps();
  assert.equal(attempts.length, 1);
  instant = new Date('2026-03-28T08:01:00Z');
  await runFollowUps();
  await runFollowUps();
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].email.to, 'retry@example.com');
  assert.deepEqual(attempts[0], attempts[1]);

  cookie = await signIn(url, 'alex');
  const review = `${url}/owner/repeat-trials`;
  const reviewHtml = await fetch(review, { headers: { cookie } }).then(response => response.text());
  assert.equal((await fetch(review, {
    method: 'POST', redirect: 'manual', headers: { cookie },
    body: new URLSearchParams({
      action: 'merge', first: bookings[3], second: bookings[4],
      csrf: reviewHtml.match(/name="csrf" value="([^"]+)"/)[1],
    }),
  })).status, 303);
  await runFollowUps();
  await runFollowUps();
  assert.equal(attempts.length, 3);
  assert.equal(attempts[2].email.to, 'repeat@example.com');
});

test('pilot report counts only completed Oberursel windows and updates after outcome corrections', async t => {
  let instant = new Date('2026-03-26T12:00:00Z');
  const { url } = await start(t, {
    now: () => instant, capacity: 6, owners: { alex: 'test-secret-for-alex' },
  });
  const fixtures = [];
  for (const [name, email, session] of [
    ['Day Ten', 'ten@example.com', '2026-03-27-1800'],
    ['Day Fourteen', 'fourteen@example.com', '2026-03-27-1800'],
    ['No Attendance', 'none@example.com', '2026-03-27-1800'],
  ]) {
    const body = await form(url, 'en');
    body.set('name', name);
    body.set('email', email);
    body.set('session', session);
    assert.equal((await book(url, body)).status, 201);
    fixtures.push(body.get('request'));
  }
  instant = new Date('2026-04-23T12:00:00Z');
  const recent = await form(url, 'en');
  recent.set('name', 'Recent Success');
  recent.set('email', 'recent@example.com');
  recent.set('session', '2026-04-24-1800');
  assert.equal((await book(url, recent)).status, 201);

  instant = new Date('2026-04-27T18:00:00Z');
  const cookie = await signIn(url, 'alex');
  async function save(id, values) {
    const path = `${url}/owner/outcomes/${id}`;
    const html = await fetch(path, { headers: { cookie } }).then(response => response.text());
    return fetch(path, {
      method: 'POST', redirect: 'manual', headers: { cookie },
      body: new URLSearchParams({ ...values, csrf: html.match(/name="csrf" value="([^"]+)"/)[1] }),
    });
  }
  for (const id of [fixtures[0], fixtures[1], recent.get('request')]) {
    assert.equal((await save(id, { action: 'attendance', status: 'attended' })).status, 303);
  }
  for (const [id, date] of [[fixtures[0], '2026-04-05'], [fixtures[1], '2026-04-10'], [recent.get('request'), '2026-04-27']]) {
    assert.equal((await save(id, { action: 'visit', date, time: '18:00' })).status, 303);
  }
  assert.equal((await save(fixtures[0], { action: 'membership', date: '2026-04-26' })).status, 303);
  assert.equal((await save(fixtures[1], { action: 'membership', date: '2026-04-27' })).status, 303);
  assert.equal((await save(recent.get('request'), { action: 'membership', date: '2026-04-27' })).status, 303);

  const report = `${url}/owner/pilot-outcomes`;
  assert.equal((await fetch(report)).status, 403);
  const read = query => fetch(report + (query ?? ''), { headers: { cookie } }).then(response => response.text());
  const provisional = await read();
  assert.match(provisional, /Before publishing/);
  const csrf = provisional.match(/name="csrf" value="([^"]+)"/)[1];
  assert.equal((await fetch(report, {
    method: 'POST', redirect: 'manual', headers: { cookie },
    body: new URLSearchParams({ csrf, cutoff: '7', confirm: 'on' }),
  })).status, 303);

  function row(html, metric, values) {
    const start = html.indexOf('<h2>Website</h2>');
    const end = html.indexOf('<h2>Gym QR</h2>');
    const website = html.slice(start, end);
    assert.ok(website.includes(metric), metric);
    const line = website.split('\n').find(line => line.includes(metric));
    assert.deepEqual([...line.matchAll(/<td>([^<]*)<\/td>/g)].map(match => match[1]), values);
  }
  const final = await read();
  row(final, 'Registration to first attendance', ['2', '3', '66.7%', '1']);
  row(final, 'Second visit within the 10-day trial', ['1', '2', '50%', '1']);
  row(final, 'Second visit within 14 days', ['2', '2', '100%', '1']);
  row(final, 'Paid membership within 30 days', ['1', '2', '50%', '1']);

  const march = await read('?from=2026-03-26&to=2026-03-26');
  row(march, 'Second visit within 14 days', ['2', '2', '100%', '0']);
  assert.equal((await save(fixtures[0], { action: 'membership', date: '' })).status, 303);
  row(await read(), 'Paid membership within 30 days', ['0', '2', '0%', '1']);
  assert.equal((await save(fixtures[1], { action: 'attendance', status: 'no_show' })).status, 303);
  row(await read(), 'Second visit within 14 days', ['1', '2', '50%', '1']);
});

test('only the booking form shows the configured intro video in both visitor languages', async t => {
  const { url } = await start(t, { introVideoUrl: 'https://media.example.com/vibes-intro.mp4?version=1&locale=both' });
  for (const [lang, heading] of [['de', 'Einblick ins Probetraining'], ['en', 'Trial class introduction']]) {
    const page = await fetch(`${url}/?lang=${lang}`).then(response => response.text());
    assert.match(page, new RegExp(`<video[^>]+aria-label="${heading}"`));
    assert.match(page, /src="https:\/\/media\.example\.com\/vibes-intro\.mp4\?version=1&amp;locale=both"/);
    assert.ok(page.indexOf('<video') < page.indexOf('<form'));
  }
  assert.equal((await book(url, await form(url, 'en'))).status, 201);
  const checkIn = await fetch(`${url}/check-in`).then(response => response.text());
  assert.doesNotMatch(checkIn, /<video/);
});

test('the booking page works without an optional video and rejects an insecure configured URL', async t => {
  const { url } = await start(t);
  const page = await fetch(url).then(response => response.text());
  assert.match(page, /<form/);
  assert.doesNotMatch(page, /<video/);
  assert.throws(() => createBookingServer({
    databasePath: ':memory:', capacity: 1, sendConfirmation: async () => {},
    introVideoUrl: 'http://media.example.com/vibes-intro.mp4',
  }), /HTTPS/);
});
