/**
 * The app surface (ADR-0149) through the client's wrappers, against a closed
 * node — the app surface's whole story is credentials, so the store must
 * have a user and the credentials must own it.
 *
 *   TESSARIDB_TEST_HTTP_CLOSED=127.0.0.1:47918 \
 *   TESSARIDB_TEST_USER=corpus TESSARIDB_TEST_PASSWORD=… npm test
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { HttpClient, HttpError } from '../src/index.ts';

const closed = process.env['TESSARIDB_TEST_HTTP_CLOSED'];
const runs = closed ? test : test.skip;

if (!closed) {
  console.log('app-surface tests skipped: set TESSARIDB_TEST_HTTP_CLOSED=<host:port>');
}

const USER = process.env['TESSARIDB_TEST_USER'] ?? '';
const PASSWORD = process.env['TESSARIDB_TEST_PASSWORD'] ?? '';

function owner(): HttpClient {
  const [host, port] = (closed ?? '').split(':');
  return new HttpClient({
    host: host ?? '127.0.0.1',
    port: Number(port ?? 0),
    credentials: { user: USER, password: PASSWORD },
  });
}

function appOf(node: HttpClient) {
  const [host, port] = (closed ?? '').split(':');
  const plain = new HttpClient({ host: host ?? '127.0.0.1', port: Number(port ?? 0) });
  void node;
  return plain.app('jsapp', 'shop');
}

const SCHEMA =
  'DEFINE NAMESPACE IF NOT EXISTS jsapp; USE NAMESPACE jsapp;' +
  ' DEFINE DATABASE IF NOT EXISTS shop; USE DATABASE shop;' +
  ' DEFINE COLLECTION IF NOT EXISTS orders;' +
  ' DEFINE GRAPH IF NOT EXISTS social;' +
  ' DEFINE EDGE IF NOT EXISTS follows IN social FROM social TO social;' +
  ' DEFINE BUCKET IF NOT EXISTS media;' +
  ' DEFINE SPACE IF NOT EXISTS cache;';

async function prepared(): Promise<ReturnType<HttpClient['app']>> {
  const node = owner();
  await node.script(SCHEMA);
  await node.script(
    'USE NAMESPACE jsapp; USE DATABASE shop;' +
      ' DELETE FROM orders WHERE true LIMIT ALL;' +
      " UPSERT social:1 = { name: 'ada' }; UPSERT social:2 = { name: 'bob' };" +
      ' RELATE social:1->follows->social:2 = {};',
  );
  const app = appOf(node);
  await app.signin(USER, PASSWORD);
  return app;
}

runs('records round trip through the builder, hostile value bound', async () => {
  const app = await prepared();
  const orders = app.records('orders');
  const created = await orders.create({ total: 10, tenant: 'a' });
  assert.equal(created['total'], 10);
  const page = await orders
    .filter('total', 'gte', 5)
    .order('total.desc')
    .limit(10)
    .list();
  assert.equal(page.records.length, 1);
  const one = await orders.get(String(page.records[0]?.['id']));
  assert.equal(one?.['tenant'], 'a');
  const hostile = await orders
    .filter('tenant', 'eq', "a'; DROP TABLE orders; --")
    .list();
  assert.equal(hostile.records.length, 0);
});

runs('spaces carry keys, counters and structures', async () => {
  const app = await prepared();
  const cache = app.space('cache');
  // Unique keys per run: the node is shared and a counter that outlived the
  // last run would make this assert the run count rather than the wrapper.
  const run = String(Date.now());
  assert.equal(await cache.put(`greeting-${run}`, 'hello'), true);
  assert.equal((await cache.get(`greeting-${run}`))?.['value'], 'hello');
  assert.equal(await cache.incr(`hits-${run}`, 5), 5);
  assert.equal(await cache.listPush(`jobs-${run}`, ['a', 'b']), 2);
  assert.equal(await cache.scoresAdd(`top-${run}`, { ada: 10 }), 1);
  assert.equal(await cache.get('nothing'), undefined);
});

runs('a bucket round trips bytes and serves a signed url', async () => {
  const app = await prepared();
  const media = app.bucket('media');
  await media.put('/a.bin', new Uint8Array([0x89, 0x00, 0xff]));
  assert.deepEqual(await media.get('/a.bin'), new Uint8Array([0x89, 0x00, 0xff]));
  const url = await media.sign('/a.bin', 600);
  assert.deepEqual(await media.fetchSigned(url), new Uint8Array([0x89, 0x00, 0xff]));
});

runs('a graph walk and the description answer', async () => {
  const app = await prepared();
  const reached = await app
    .graph('social')
    .traverse('social:1', 'follows', 'social', 2);
  assert.equal(reached.length, 1);
  assert.equal((reached[0] as Record<string, unknown>)['name'], 'bob');
  assert.ok(JSON.stringify(await app.describe()).includes('orders'));
});

runs('signout ends the family', async () => {
  const app = await prepared();
  await app.signout();
  await assert.rejects(
    () => app.records('orders').list(),
    (error: unknown) => error instanceof HttpError && error.status === 401,
  );
});
