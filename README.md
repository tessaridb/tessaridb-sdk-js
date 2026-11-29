# @tessaridb/client

A client for [TessariDB](https://tessaridb.com) in TypeScript, written from the
[protocol specification](https://github.com/tessaridb/tessaridb-protocol) and
nothing else.

> **Status: early.** Both transports are in: the value codec, the connection and
> the query builder on the wire, and the object, file, backup and operational
> routes over HTTP. Each is proven against the shared conformance corpora and
> exercised against a running node — see [What works today](#what-works-today).

```
npm install @tessaridb/client
```

Node.js 22 or newer. Apache-2.0.

## Versions, and what actually has to match

This client's version is **its own** and never tracks the engine's. A fix here
would otherwise force an invented engine release, and an engine release would
force five invented client releases.

What has to match is the **protocol**. This release speaks **protocol 1.4** — the refusal class of minor 3, the
vault frame of minor 2, sent only to a node that announces minor 2 (node `0.17.0-beta` and later), and a feed's
condition and progress frame of minor 4, sent and read only with a node that announces minor 4 (node `0.33.0-beta`
and later) — and
connects to any node of protocol **major 1**, which is checked in the greeting
before anything else is sent — a differing major is refused there rather than
discovered mid-conversation, where it arrives as a decode failure that reads
like corruption. A differing _minor_ is not a refusal: the peer's minor is
reported so a caller can decline to send what an older node cannot read.

**A refusal says what to do next.** From protocol 1.3 every refusal carries a
class — `invalid`, `unauthenticated`, `forbidden`, `throttled`, `elsewhere`,
`retry`, `conflict`, `unavailable` or `internal` — as one byte on the wire and as
`code` in an HTTP error body. It is `refusalClass` on `RefusalError` and `HttpError` — `undefined` from a node before 1.3, which sends words only. Branch on the
class, never on the message: the message is prose and changes between releases.
A class this build does not know reads as `unknown`, which is not retriable.

## What works today

|                                                                                             |                                               |
| ------------------------------------------------------------------------------------------- | --------------------------------------------- |
| value codec — all seventeen types, both directions                                          | **done**, 54/54 corpus vectors                |
| wire connection, greeting, statements, answers                                              | **done**, exercised against a running node    |
| change subscription                                                                         | **done**, exercised against a running node    |
| a feed narrowed by a condition, and its progress                                            | **done**, exercised against a running node    |
| query builder                                                                               | **done**, 38/38 corpus, 26 executed by a node |
| HTTP surface — objects, files, backup, health                                               | **done**, exercised against a running node    |
| session token — §5.8                                                                        | **done**, open once, `Bearer` thereafter      |
| wire over a WebSocket (`GET /wire`) — browsers                                              | **done**, live suite on both transports       |
| following a redirect — §3.12, over TCP                                                      | **done**, against scripted nodes              |
| app surface (ADR-0149) — auth, records builder, spaces, buckets, graphs, series, operations | **done**, exercised against a running node    |
| `/watch`, `/metrics`, `POST /password`                                                      | not yet                                       |

`HEAD` on the file routes is **deliberately** not offered rather than pending. The
node reads the whole object and discards the body, so it costs the server exactly
what a `GET` costs; presenting it as a cheap `exists()` would be an invitation to
call it in a loop.

The codec is usable on its own if you are writing tooling around the wire format:

```ts
import { encodeValue, decodeValue } from '@tessaridb/client';

const bytes = encodeValue({ kind: 'integer', value: 42n });
const back = decodeValue(bytes); // { kind: 'integer', value: 42n }
```

## Following a redirect

A clustered node that cannot run a request names the node that can, in a frame
of its own rather than as an error. A connection made by `connect()` over TCP
follows it inside `execute`: at most three hops, never to an older leadership
than one already followed, and only after `session::context()` there says it is
the node named (node `0.20.0-beta` and later). The session's namespace and
database are selected there first, each only if it is a plain name
(`[A-Za-z_][A-Za-z0-9_]*`). A _settled_ redirect moves the connection to that
node; a _transient_ one answers and leaves it where it was. Each way following
can stop is its own error — `RedirectLoopError`, `StaleRedirectError`,
`WrongNodeError`, `NotFollowableError`. Over a WebSocket, or a carrier you
brought, the redirect is returned as `{ kind: 'elsewhere' }`: the address it
names is a wire address, which a browser cannot dial.

## Writing a statement

The builder covers `SELECT`, `CREATE`, `UPDATE` and `DELETE` over one collection.
Anything else you write as a script and send as one, which is always available.

```ts
import { connect, select, compare } from '@tessaridb/client';

const connection = await connect({ host: '127.0.0.1', port: 9080 });

const { script, parameters } = select('memories')
  .field('body')
  .where(compare('session', 'eq', { kind: 'string', value: 'abc' }))
  .orderBy('created', 'desc')
  .limit(50)
  .render();

// SELECT body FROM memories WHERE session = $p0 ORDER BY created DESC LIMIT 50;
const reply = await connection.execute(script, parameters);
```

On a cluster, two more clauses say **which node may answer** rather than what the
answer holds:

```ts
const { script } = select('orders')
  .staleness('30s') // no node further behind than this may answer
  .answeredBy('LEADER') // and it must be the node that decides writes
  .render();

// SELECT * FROM orders STALENESS 30s ANSWERED BY LEADER;
```

They are separate controls rather than one: a follower at zero lag is _level_, not
authoritative. A bound tighter than the cluster can know about itself is refused
**by the node**, and the refusal names the floor — this client checks the shape of
a span and never its value, because the floor belongs to the cluster.

**A value you pass never reaches the statement text.** Every one becomes a bound
parameter; the text carries the reference and the value travels beside it, encoded.
So a string that spells a statement is stored as a string that spells a statement.

Names are the other half of that, and they are not values — a table or field name
is grammar, so a parameter cannot supply one and it is written into the text
directly. That is safe only because each is checked first, against a deliberately
narrow production (`[A-Za-z_][A-Za-z0-9_]*`), and a string that is not a name is
**refused rather than quoted into acceptance** — quoting would turn your mistake
into a statement that runs and means something else.

```ts
select('memories; DROP COLLECTION memories; --');
// BuilderError: reason 'not-a-name', position 'a table'
```

The rendering itself is fixed by a shared contract rather than by this package, so
the same query built in any client language produces the same text and the same
parameter numbering. That is what the corpus checks, and this client additionally
executes every rendered case against a running node — the only check that reaches
the parser.

## Consuming a topic

A topic's consumer group (`DEFINE GROUP`, engine `0.12.0-beta` or later) hands
each message to one member and forgets it only when it is acknowledged.
`Consumer` reads under a group and calls your function once per message, in
order:

```ts
import { connect, Consumer } from '@tessaridb/client';

const connection = await connect({ host: '127.0.0.1', port: 9080 });
const consumer = new Consumer(connection, {
  namespace: 'app',
  database: 'main',
  topic: 'jobs',
  group: 'workers',
});

// Automatic: resolving acknowledges the message, throwing hands it back at once.
await consumer.runAuto(async (message) => {
  console.log(message.position, message.deliveries, message.value);
});

// Manual: resolve to { kind: 'ack' }, { kind: 'nack', delayMs: 5000 } or
// { kind: 'leave' } for the group's deadline to hand it out again.
await consumer.runManual(async () => ({ kind: 'ack' }));

consumer.stop(); // from anywhere: the running handler finishes, then the loop ends
```

Both modes are **at least once**: make an effect outside the store idempotent,
keyed by the topic, the group and `message.position`. The group, not the
connection, holds the state, so a restarted process carries on where the group
stands, and the group is declared in the store rather than by the consumer. The
behaviour is the protocol repository's `spec/consumer-v1.md`, which every client
follows, and the statements it sends are checked against all 14 cases of
`conformance/consumer-v1.json`.

## Taking work from a queue

A queue (`DEFINE QUEUE`, engine `0.35.0` or later for everything below) hands
each record to one worker under a hold that lapses. A `Queue` claims as a named
worker and settles each record — `done` deletes it, `release` hands it back:

```ts
import { compare, connect, Queue } from '@tessaridb/client';

const connection = await connect({ host: '127.0.0.1', port: 9080 });
const queue = new Queue(connection, {
  namespace: 'app',
  database: 'main',
  queue: 'jobs',
  worker: 'resizer',
  batch: 10,
  // Take only the work this worker can do; values are bound.
  where: compare('kind', 'eq', { kind: 'string', value: 'image' }),
});

// Automatic: resolving marks the record done, throwing hands it back at once.
await queue.runAuto(async (job) => console.log(job.identity, job.attempts));

// Manual: done, release (afterMs needs a NOT BEFORE field), or leave it.
await queue.runManual(() => ({ kind: 'release', afterMs: 5000 }));

// Or one step at a time.
for (const job of await queue.claim(5)) await queue.done(job);
```

Workers on one queue take **different** records: a claim passes over records
another worker's claim is taking. Work is **at least once** — key an outside
effect on the queue and `job.identity`. A record whose attempts are spent goes to
the queue's `DEAD LETTER TO` topic, read with a `Consumer`. The behaviour is
`spec/queue-v1.md`, and `npm test` renders the statements against all 20 cases of
`conformance/queue-v1.json`.

## A space as a cache, a counter and a lock

A space (`DEFINE SPACE`) keeps one value per key with an optional expiry.
`Cache` makes each use one call over a connection you hold — over TCP, or over a
WebSocket in a browser. A ttl is milliseconds:

```ts
import { Cache, connect } from '@tessaridb/client';

const connection = await connect({ host: '127.0.0.1', port: 9080 });
const cache = new Cache(connection, {
  namespace: 'app',
  database: 'main',
  space: 'cache',
});

await cache.set('session:abc', { kind: 'string', value: 'ada' }, { ttlMs: 1_800_000 });
const page = await cache.getOrSet('page:/', 60_000, () => ({
  kind: 'string',
  value: '<html>…',
}));
const hits = await cache.incr('hits');

const lease = await cache.lock('nightly-report', 30_000);
if (lease) {
  // … work, calling lease.extend() before 30 s pass
  await lease.release();
}
```

Two rules the class is built around: **a plain `set` clears an expiry the key
had** — pass `ttlMs` on every write that must keep one — and **a lock is a
lease, not a mutex**: past its ttl another holder may take it. `release` is an
expiring conditional write, never a delete, so a lease that lapsed cannot remove
the next holder's lock. `ttl()` keeps the store's two absences apart:
`expires`, `never` or `absent`. The statements are the protocol repository's
`spec/cache-v1.md`, which every client follows.

A key may also hold a list, a hash, a set of members or a ranking. Each call
is still one statement, atomic per key, and a key that is not there reads as
empty:

```js
const text = (value) => ({ kind: 'string', value });
await cache.listPush('jobs', [text('a'), text('b')]);
const next = await cache.listPop('jobs');
await cache.hashSet('user:1', new Map([['name', text('ada')]]));
await cache.membersAdd('tags', [text('new')]);
await cache.scoresAdd(
  'board',
  new Map([
    ['ada', 3],
    ['bob', 1],
  ]),
);
const top = await cache.scoresRange('board', -3, -1); // the three highest, lowest first
```

## A vault, and its passphrase

A vault (`DEFINE VAULT`) keeps `SECRET` fields encrypted in every copy that is not a
running, unsealed node. The passphrase goes in a frame of its own, never in a
statement, and is in no error this package raises:

```ts
import { Vault, connect, unseal } from '@tessaridb/client';

const conn = await connect({ host: '127.0.0.1', port: 9080 });
await unseal(conn, storePassphrase); // the store's key, for ten minutes

const vault = new Vault(conn, 'app', 'main', 'team');
await vault.write(
  'github',
  new Map([['password', { kind: 'string', value: 'hunter2' }]]),
);
const page = await vault.list({ limit: 100 }); // ids only, never a value
const secret = await vault.reveal('github', ['password']);
```

A vault declared `DEFINE VAULT team PASSPHRASE '…'` opens with its own passphrase
instead, and the store's opens nothing in it: `vault.status()`, `vault.unseal(…)`,
`vault.seal()` and `vault.changePassphrase(…)` act on that vault alone, and
`status().custody` says which kind a vault is. `vault.declare(…)` creates such a
vault with the passphrase sent as a field rather than in a script (a node from
`0.36.1`, protocol minor 6). An unseal lasts the node's period and
then closes by itself; a refusal after a run of wrong passphrases means **wait**, and
is not retried here. The statements and frames are the protocol repository's
`spec/vault-v1.md`.

## Objects, files and health

Everything the wire protocol does not serve is here, and it is a different client
because it is a different surface rather than an alternative to the first one.

```ts
import { HttpClient } from '@tessaridb/client';

const node = new HttpClient({
  host: '127.0.0.1',
  port: 8000,
  credentials: { user: 'app', password: process.env.TESSARIDB_PASSWORD },
});

await node.put('acme', 'app', 'uploads', 'reports/100% done.pdf', bytes);
const back = await node.get('acme', 'app', 'uploads', 'reports/100% done.pdf');
const listing = await node.list('acme', 'app', 'uploads');
const health = await node.health();
```

**The password is spent once.** A node verifies Basic with Argon2id at the OWASP
floor, and HTTP has no connection to hang a session on, so that cost is paid on
_every_ request that carries one. This client opens a session on its first
authenticated call and presents the token after — and when a token stops working,
which it does four different ways that all answer `401`, it signs in again and
retries once, without the caller seeing it.

A client that skipped this would be correct, would pass every test, and would be
slower than the protocol intends by an order of magnitude. Measured against a
debug build over loopback, on a statement that does nothing: **31.5 ms per request
with a password against 14.7 ms with a token.** On a real deployment the gap is
larger, because the work being repeated is the same and the work being avoided is
not.

**`node.script()` takes no parameters, and that is deliberate.** A parameter on
this route is a JSON string carrying _TessariQL source_, not a value — `{"x":"3"}`
is the number 3 and `{"x":"hello"}` is a `400`. Passing a caller's string through
would be a type-confusion hazard that no test written against it would show, so
this client does not build the bridge: a statement with a value in it goes over
the wire, where a parameter is an encoded value and none of this arises.

**A batch of events goes to a series in one transaction** (node `0.14.0-beta`,
§5.9). `append` takes `object` values, renders them as TessariQL source — the one
place this client does, because the route reads nothing else — and answers how
many landed:

```ts
const landed = await node.append('acme', 'metrics', 'readings', [
  {
    kind: 'object',
    fields: new Map([
      ['sensor', { kind: 'string', value: 's1' }],
      ['at', { kind: 'datetime', seconds: 1_790_676_000n, nanos: 0 }],
    ]),
  },
]);
```

The batch lands whole or not at all, and it is sent **once**: it is not idempotent,
so a transport failure after the request left is the caller's to judge. A kind an
event cannot carry — bytes, a range, a non-finite float — throws `NotAnEventError`
before anything is sent.

**A `404` is an answer.** A file that is not there reads as `undefined`, and a
file that exists and is empty reads as zero bytes — these are different facts and
the server draws the line, so this client does not erase it. A listing that comes
back `undefined` means the name is not a bucket; an empty array means the bucket
is there and holds nothing.

## Two transports, and the choice is forced

A node serves two surfaces and neither carries everything. Statements and change
subscriptions go over the **binary wire protocol**, because it carries the store's
full model of seventeen value types. Objects, files, backup and the operational
routes go over **HTTP**, because nothing else serves them.

A caller never picks a transport per call. Routing statements over HTTP would
work, reach every route, and silently narrow every result — JSON carries six types
against the store's seventeen — and nothing at the call site would show what was
lost.

## In a browser

A browser cannot open a TCP socket, so the node also carries the **same wire
protocol** over a WebSocket on its HTTP port, at `GET /wire` (node `0.15.0-beta`
and later). Same frames, same seventeen types, same session — not the HTTP half
and its narrowing.

```ts
import { connect } from '@tessaridb/client/browser';

// The HTTP port, not the wire port.
const connection = await connect({ host: 'db.example', port: 443, secure: true });
await connection.execute('USE NAMESPACE app; USE DATABASE main;');
```

In Node.js the same transport is `connect({ ..., transport: 'websocket' })`; the
default stays TCP. A bundler that honours the `browser` export condition picks the
browser entry from `@tessaridb/client` on its own. The browser entry imports no
Node.js module by any path, and a test walks its import graph to keep it so.

Three things to know first:

- **Credentials go in `connect`, never in a cookie.** The node ignores a browser's
  `Authorization` header and cookies on this route, deliberately: a browser
  attaches both to a WebSocket from _any_ page, so honouring them would let any
  page act as the user. A store with no users declared is open here as it is
  everywhere.
- **`secure: true` is `wss://`** — to a node serving TLS, or to a TLS-terminating
  proxy in front of one that does not. The browser checks the certificate against
  its own store; a page loaded over `https://` cannot open `ws://` at all.
- **A browser cannot stop reading.** Over TCP a subscriber that stops consuming
  fills its socket and the node drops it after 30 seconds; a browser's `WebSocket`
  keeps accepting, so unconsumed changes pile up in the page's memory. Consume
  what you subscribe to.

`test/browser/wire.html` is the manual check that runs this in a real browser.

This package runs on Node.js 22+ and on the runtimes that implement `node:net`,
which today are Deno and Bun, and in any browser with `WebSocket`.

**22 and not 20, for one reason.** A record identity is an `i64`, and
`JSON.parse` reads every number as a double — so an id past 2^53 comes back
changed, with nothing anywhere reporting it. The fix is the parser's source-text
access, which arrived in Node 22. On a runtime without it this client refuses to
read the body rather than reading it wrongly.

## TLS

A node started with a certificate speaks TLS 1.3 on both ports and nothing else,
and a cluster node serves clients in the clear only when its operator chose to
(node `0.21.0-beta` and later).

```ts
import { readFileSync } from 'node:fs';
import { connect, HttpClient } from '@tessaridb/client';

const connection = await connect({
  host: 'db.example',
  port: 9080,
  tls: { ca: readFileSync('ca.pem', 'utf8') }, // or tls: {} for the system's store
});
const http = new HttpClient({ host: 'db.example', port: 8000, secure: true });
```

The wire connection checks the node's certificate chain and that it names the
host — a DNS name, or an IP address against the certificate's IP entries —
including each node a redirect sends it to; there is no option that turns either
check off, and a failed handshake is a `TlsError`, which is not retried. The HTTP
client uses the runtime's `fetch`, which checks against the runtime's own store:
start Node with `NODE_EXTRA_CA_CERTS=ca.pem` to add a private authority to it.
Without TLS, credentials travel in the clear, which belongs on a network you
protect.

## Values

The store's model has seventeen types and two of its distinctions disappear in
every JSON-shaped client. Both are kept here.

`none` and `null` are different — _the field is not present_ versus _the field is
present and holds nothing_. And an integer is an `i64`, carried as a `bigint`,
because a JavaScript number silently loses precision above 2^53, which is well
inside the range the store accepts.

Floating point is a `number`: the bits of a JS double are the bits the protocol
asks for, so `-0` survives and so does the canonical quiet NaN. The one value a
`number` cannot hold is a NaN with a non-canonical payload — JavaScript normalises
it — so such a value would decode to `NaN` and re-encode to the canonical pattern.
No node emits one.

Coordinates are **longitude first**, as RFC 7946 fixes, and are carried as bits
rather than text. The opposite order is the most common bug in geospatial code
precisely because it is silent: a point in Paris becomes a point in the Indian
Ocean, which is a perfectly valid place.

## Conformance

This client is checked against the corpora in the protocol repository, which are
generated by a **second implementation written from the specification alone**.
That matters more than it sounds: a codec that is wrong in the same way on both
sides round-trips perfectly, so a suite written alongside this codec cannot catch
what the corpus catches. Both directions are run — encode to exactly the stated
bytes, and decode to exactly the stated value.

The query corpus is the same idea applied to text: the rendering must be
byte-identical and the parameter numbering must match, so that the same query
built in any client language is the same statement. Cases the contract says a
builder must refuse are asserted as refusals, with the stated reason, and are
never rendered.

Both of those establish only that two implementations of a written document
agree. Neither reaches the node's parser — no client may link it — so the suite
additionally **executes every rendered case against a running node**, which is the
only check that does:

```
TESSARIDB_TEST_NODE=127.0.0.1:47915 npm test
# the same tests over GET /wire — the node's HTTP port
TESSARIDB_TEST_TRANSPORT=websocket TESSARIDB_TEST_NODE=127.0.0.1:47916 npm test
```

Those tests are opt-in and skip loudly when the variable is unset; a suite that
needs a server cannot be the suite that runs on a clean checkout.

```
npm test          # expects ../tessaridb-protocol checked out beside this repo,
                  # or TESSARI_PROTOCOL_CONFORMANCE pointing at the corpus
```

A missing corpus fails loudly rather than skipping: a suite that passes having
found nothing reports coverage it does not have.

## Development

```
npm run check     # typecheck + format + tests
npm run build     # emits dist/ with declarations
```

No runtime dependencies, and that is deliberate — this package handles
credentials, and every dependency is supply-chain surface inside it.

## Licence

Apache-2.0. The engine is licensed separately; the two are distinct decisions.
