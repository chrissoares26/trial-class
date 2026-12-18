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
  return { url, emails };
}

async function form(url, language) {
  const page = await fetch(`${url}/?lang=${language}`);
  const html = await page.text();
  return new URLSearchParams({
    lang: language,
    request: html.match(/name="request" value="([^"]+)"/)[1],
    session: '2026-12-21-1800',
    name: 'Taylor Example',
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
