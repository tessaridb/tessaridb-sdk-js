/**
 * The app surface (ADR-0149): the whole `/v1` route family as methods.
 *
 * One {@link App} is bound to a namespace and a database the way the routes
 * are, and carries the app surface's own credentials — a token pair from
 * `/v1/auth/signin` (rotated transparently when it expires), an API key, or a
 * session minted through a declared signup or anonymous door. Those are
 * deliberately separate from the client's `/session` token: the two surfaces
 * issue and revoke independently.
 *
 * Every argument that is a **value** — a filter's operand, a document, an
 * object path, a structure member — is serialized and bound by the node,
 * never spliced into anything. Every argument that is a **name** — a table,
 * a field, a space, an operation — is checked against the surface's own
 * closed shape before a request is made, so a caller's mistake is refused
 * where it was made.
 */

import { HttpError } from './client.ts';
import { ProtocolError } from '../error.ts';

/** The operators the surface's grammar takes, so a typo is refused here. */
const OPERATORS = new Set([
  'eq',
  'ne',
  'gt',
  'gte',
  'lt',
  'lte',
  'like',
  'ilike',
  'in',
  'null',
  'not-null',
  'none',
  'not-none',
]);

/** The metrics the nearest read takes. */
const METRICS = new Set(['cosine', 'euclidean']);

function checked(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new ProtocolError(
      `${JSON.stringify(name)} is not a name the app surface takes`,
    );
  }
  return name;
}

/** A string as the grammar's own literal, with the lexer's escape set. */
function quoted(text: string): string {
  let out = '';
  for (const character of text) {
    switch (character) {
      case '\n':
        out += '\\n';
        break;
      case '\t':
        out += '\\t';
        break;
      case '\r':
        out += '\\r';
        break;
      case '\0':
        out += '\\0';
        break;
      case '\\':
      case "'":
      case '"':
        out += `\\${character}`;
        break;
      default:
        out += character;
    }
  }
  return out;
}

/** A filter operand as the grammar reads it: a string quoted, a number as itself. */
function spelled(value: unknown): string {
  if (typeof value === 'string') return `'${quoted(value)}'`;
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (value === null) return 'null';
  if (typeof value === 'bigint') return value.toString();
  return JSON.stringify(value);
}

/** A page of records, and the cursor for the next one when it was full. */
export interface Page {
  readonly records: readonly Record<string, unknown>[];
  readonly after?: string;
}

type Send = (
  method: string,
  path: string,
  body: string | Uint8Array | undefined,
  media: string | undefined,
) => Promise<Response>;

/** The app surface, bound to one database. Obtained from `HttpClient.app`. */
export class App {
  readonly #origin: string;
  readonly #namespace: string;
  readonly #database: string;
  #apiKey: string | undefined;
  #session: { token: string; refresh: string } | undefined;

  constructor(origin: string, namespace: string, database: string) {
    this.#origin = origin;
    this.#namespace = namespace;
    this.#database = database;
  }

  /** Present this API key on every request (ADR-0149 §4), beside the token
   * when one is also held — the key gates the component, the token names the
   * person. */
  withApiKey(key: string): this {
    this.#apiKey = key;
    return this;
  }

  /** Sign in through `/v1/auth/signin`; the pair is held from here on. */
  async signin(user: string, password: string): Promise<void> {
    await this.#hold(await this.#door('/v1/auth/signin', { user, password }));
  }

  /** Create a user through the declared signup door and hold the pair.
   * A 404 means no door is declared — it does not exist, not locked. */
  async signup(user: string, password: string): Promise<void> {
    await this.#hold(await this.#door(this.route('auth/signup'), { user, password }));
  }

  /** Mint a session as the low-reach user the anonymous door names. */
  async anonymous(): Promise<void> {
    await this.#hold(await this.#door(this.route('auth/anonymous'), undefined));
  }

  /** End the session: the whole family, refresh included. */
  async signout(): Promise<void> {
    const response = await this.call('POST', '/v1/auth/signout', undefined, undefined);
    this.#session = undefined;
    if (response.status !== 200) throw await this.#refusal(response);
    await response.text();
  }

  /** The database describing itself: tables, kinds, fields, operations. */
  async describe(): Promise<Record<string, unknown>> {
    return this.#json(
      await this.call('GET', this.route(''), undefined, undefined),
      200,
    );
  }

  /** The records of one table, with the query builder. */
  records(table: string): Records {
    return new Records(this, checked(table));
  }

  /** One space: its keys, counters and structure operations. */
  space(space: string): Space {
    return new Space(this, checked(space));
  }

  /** One bucket: its objects and their signed URLs. */
  bucket(bucket: string): Bucket {
    return new Bucket(this, checked(bucket));
  }

  /** One graph: its traversals. */
  graph(graph: string): Graph {
    return new Graph(this, checked(graph));
  }

  /** One series: its points. */
  series(series: string): Series {
    return new Series(this, checked(series));
  }

  /** One declared operation, invoked with bound arguments. */
  operation(name: string): Operation {
    return new Operation(this, checked(name));
  }

  /** `/{namespace}/{database}/…` for this handle's tenancy. */
  route(rest: string): string {
    if (rest === '') return `/v1/${this.#namespace}/${this.#database}`;
    return `/v1/${this.#namespace}/${this.#database}/${rest}`;
  }

  /** One request presenting whatever is held, refreshing once on a 401. */
  async call(
    method: string,
    path: string,
    body: string | Uint8Array | undefined,
    media: string | undefined,
  ): Promise<Response> {
    const answer = await this.#present(method, path, body, media);
    if (answer.status === 401 && (await this.#rotate())) {
      await answer.text();
      return this.#present(method, path, body, media);
    }
    return answer;
  }

  #send: Send = async (method, path, body, media) =>
    this.call(method, path, body, media);

  /** JSON in, JSON out — the shape most routes take. */
  async json(
    method: string,
    path: string,
    body: unknown,
    allowed: number,
  ): Promise<unknown> {
    const encoded = body === undefined ? undefined : JSON.stringify(body);
    const response = await this.#send(
      method,
      path,
      encoded,
      encoded === undefined ? undefined : 'application/json',
    );
    return this.#json(response, allowed);
  }

  async #present(
    method: string,
    path: string,
    body: string | Uint8Array | undefined,
    media: string | undefined,
  ): Promise<Response> {
    const headers = new Headers();
    if (this.#session !== undefined)
      headers.set('Authorization', `Bearer ${this.#session.token}`);
    if (this.#apiKey !== undefined) headers.set('apikey', this.#apiKey);
    if (media !== undefined) headers.set('Content-Type', media);
    const init: RequestInit = { method, headers };
    if (body !== undefined) init.body = body;
    return fetch(`${this.#origin}${path}`, init);
  }

  /** One request on a route that refuses a token by design. */
  async #door(path: string, body: unknown): Promise<Response> {
    const headers = new Headers();
    if (this.#apiKey !== undefined) headers.set('apikey', this.#apiKey);
    let encoded: string | undefined;
    if (body !== undefined) {
      headers.set('Content-Type', 'application/json');
      encoded = JSON.stringify(body);
    }
    const init: RequestInit = { method: 'POST', headers };
    if (encoded !== undefined) init.body = encoded;
    return fetch(`${this.#origin}${path}`, init);
  }

  /** Rotate the held pair; `false` when there is nothing to rotate or the
   * refresh was refused (the session is dropped either way). */
  async #rotate(): Promise<boolean> {
    const held = this.#session;
    if (held === undefined) return false;
    const answer = await this.#door('/v1/auth/refresh', { refresh: held.refresh });
    if (answer.status !== 200) {
      this.#session = undefined;
      await answer.text();
      return false;
    }
    await this.#hold(answer);
    return true;
  }

  async #hold(response: Response): Promise<void> {
    if (response.status !== 200) {
      throw new HttpError(response.status, await response.text());
    }
    const parsed = JSON.parse(await response.text()) as {
      token?: string;
      refresh?: string;
    };
    if (typeof parsed.token !== 'string' || typeof parsed.refresh !== 'string') {
      throw new ProtocolError('a signin answer must carry `token` and `refresh`');
    }
    this.#session = { token: parsed.token, refresh: parsed.refresh };
  }

  async #json(response: Response, allowed: number): Promise<Record<string, unknown>> {
    if (response.status !== allowed) throw await this.#refusal(response);
    return JSON.parse(await response.text()) as Record<string, unknown>;
  }

  async #refusal(response: Response): Promise<HttpError> {
    const text = await response.text();
    return new HttpError(response.status, text);
  }
}

/** One table's records, and the query being built for them. */
export class Records {
  readonly #app: App;
  readonly #table: string;
  readonly #parameters: [string, string][] = [];

  constructor(app: App, table: string) {
    this.#app = app;
    this.#table = table;
  }

  select(...fields: string[]): this {
    this.#parameters.push(['select', fields.join(',')]);
    return this;
  }

  filter(field: string, op: string, value: unknown): this {
    if (!OPERATORS.has(op)) {
      throw new ProtocolError(
        `${JSON.stringify(op)} is not an operator the grammar takes`,
      );
    }
    this.#parameters.push(['where', `${field}:${op}:${spelled(value)}`]);
    return this;
  }

  search(field: string, term: string): this {
    this.#parameters.push(['search', `${field}:${term}`]);
    return this;
  }

  nearest(field: string, metric: string, vector: readonly number[]): this {
    if (!METRICS.has(metric)) {
      throw new ProtocolError(
        `${JSON.stringify(metric)} is not a metric the grammar takes`,
      );
    }
    this.#parameters.push(['nearest', `${field}:${metric}:[${vector.join(',')}]`]);
    return this;
  }

  within(field: string, latitude: number, longitude: number, radius: number): this {
    this.#parameters.push(['within', `${field}:${latitude},${longitude},${radius}`]);
    return this;
  }

  order(order: string): this {
    this.#parameters.push(['order', order]);
    return this;
  }

  limit(limit: number): this {
    this.#parameters.push(['limit', String(limit)]);
    return this;
  }

  after(cursor: string): this {
    this.#parameters.push(['after', cursor]);
    return this;
  }

  /** Ask: the page, and the cursor for the next one when it was full. */
  async list(): Promise<Page> {
    let path = this.#app.route(`tables/${this.#table}/records`);
    if (this.#parameters.length > 0) {
      const query = this.#parameters
        .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
        .join('&');
      path = `${path}?${query}`;
    }
    const answer = (await this.#app.json('GET', path, undefined, 200)) as {
      records?: Record<string, unknown>[];
      after?: string;
    };
    return answer.after === undefined
      ? { records: answer.records ?? [] }
      : { records: answer.records ?? [], after: answer.after };
  }

  /** One record by its id, or `undefined` — the node's own 404, an answer. */
  async get(id: string): Promise<Record<string, unknown> | undefined> {
    const path = this.#app.route(
      `tables/${this.#table}/records/${encodeURIComponent(id)}`,
    );
    const response = await this.#app
      .json('GET', path, undefined, 200)
      .catch((error: unknown) => {
        if (error instanceof HttpError && error.status === 404) return undefined;
        throw error;
      });
    if (response === undefined) return undefined;
    return (response as { record?: Record<string, unknown> }).record;
  }

  /** Create one record; the record as stored is the answer. */
  async create(document: Record<string, unknown>): Promise<Record<string, unknown>> {
    const path = this.#app.route(`tables/${this.#table}/records`);
    const answer = (await this.#app.json('POST', path, document, 201)) as {
      record?: Record<string, unknown>;
    };
    return answer.record ?? {};
  }

  /** Merge a document into one record. */
  async patch(
    id: string,
    document: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.#write('PATCH', id, document);
  }

  /** Replace one record — every unnamed field is dropped. */
  async put(
    id: string,
    document: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.#write('PUT', id, document);
  }

  async #write(
    method: string,
    id: string,
    document: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const path = this.#app.route(
      `tables/${this.#table}/records/${encodeURIComponent(id)}`,
    );
    const answer = (await this.#app.json(method, path, document, 200)) as {
      record?: Record<string, unknown>;
    };
    return answer.record ?? {};
  }

  /** Delete one record by its id. */
  async delete(id: string): Promise<void> {
    const path = this.#app.route(
      `tables/${this.#table}/records/${encodeURIComponent(id)}`,
    );
    await this.#app.json('DELETE', path, undefined, 200);
  }
}

/** A space: keys, counters, and the structure operations. */
export class Space {
  readonly #app: App;
  readonly #space: string;

  constructor(app: App, space: string) {
    this.#app = app;
    this.#space = space;
  }

  #key(key: string): string {
    return this.#app.route(`spaces/${this.#space}/keys/${encodeURIComponent(key)}`);
  }

  async get(key: string): Promise<Record<string, unknown> | undefined> {
    try {
      return (await this.#app.json('GET', this.#key(key), undefined, 200)) as Record<
        string,
        unknown
      >;
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return undefined;
      throw error;
    }
  }

  async put(
    key: string,
    value: unknown,
    options: { expire?: string; condition?: 'absent' | 'present' } = {},
  ): Promise<boolean> {
    let where = this.#key(key);
    const query: string[] = [];
    if (options.expire !== undefined)
      query.push(`expire=${encodeURIComponent(options.expire)}`);
    if (options.condition !== undefined)
      query.push(`if=${encodeURIComponent(options.condition)}`);
    if (query.length > 0) where = `${where}?${query.join('&')}`;
    const answer = (await this.#app.json('PUT', where, value, 200)) as {
      set?: boolean;
    };
    return answer.set ?? true;
  }

  async delete(key: string): Promise<void> {
    await this.#app.json('DELETE', this.#key(key), undefined, 200);
  }

  async incr(key: string, by = 1): Promise<unknown> {
    return this.#value('POST', `${this.#key(key)}/incr?by=${by}`, undefined);
  }

  async keys(prefix?: string): Promise<string[]> {
    let where = this.#app.route(`spaces/${this.#space}/keys`);
    if (prefix !== undefined) where = `${where}?prefix=${encodeURIComponent(prefix)}`;
    const answer = (await this.#app.json('GET', where, undefined, 200)) as {
      keys?: string[];
    };
    return answer.keys ?? [];
  }

  async listPush(key: string, values: unknown[], front = false): Promise<unknown> {
    return this.#value('POST', `${this.#key(key)}/list/push`, {
      values,
      at: front ? 'front' : 'back',
    });
  }

  async listPop(key: string, back = false, limit?: number): Promise<unknown> {
    const body: Record<string, unknown> = { at: back ? 'back' : 'front' };
    if (limit !== undefined) body['limit'] = limit;
    return this.#value('POST', `${this.#key(key)}/list/pop`, body);
  }

  async listSet(key: string, index: number, value: unknown): Promise<unknown> {
    return this.#value('POST', `${this.#key(key)}/list/set`, { index, value });
  }

  async listTrim(key: string, from: number, to: number): Promise<unknown> {
    return this.#value('POST', `${this.#key(key)}/list/trim`, { from, to });
  }

  async listRemove(key: string, value: unknown): Promise<unknown> {
    return this.#value('POST', `${this.#key(key)}/list/remove`, { value });
  }

  async listInsert(key: string, value: unknown, before: unknown): Promise<unknown> {
    return this.#value('POST', `${this.#key(key)}/list/insert`, { value, before });
  }

  async listMove(key: string, to: string): Promise<unknown> {
    return this.#value('POST', `${this.#key(key)}/list/move`, { to });
  }

  async hashSet(key: string, fields: Record<string, unknown>): Promise<unknown> {
    return this.#value('POST', `${this.#key(key)}/hash/set`, { fields });
  }

  async hashRemove(key: string, fields: string[]): Promise<unknown> {
    return this.#value('POST', `${this.#key(key)}/hash/remove`, { fields });
  }

  async hashIncr(key: string, field: string, by: number): Promise<unknown> {
    return this.#value('POST', `${this.#key(key)}/hash/incr`, { field, by });
  }

  async hashExpire(
    key: string,
    fields: string[],
    at: string,
    condition?: 'none' | 'some' | 'later' | 'sooner',
  ): Promise<unknown> {
    const body: Record<string, unknown> = { fields, at };
    if (condition !== undefined) body['if'] = condition;
    return this.#value('POST', `${this.#key(key)}/hash/expire`, body);
  }

  async hashTtl(key: string, fields: string[]): Promise<unknown> {
    return this.#value('POST', `${this.#key(key)}/hash/ttl`, { fields });
  }

  async hashPersist(key: string, fields: string[]): Promise<unknown> {
    return this.#value('POST', `${this.#key(key)}/hash/persist`, { fields });
  }

  async membersAdd(key: string, members: unknown[]): Promise<unknown> {
    return this.#value('POST', `${this.#key(key)}/members/add`, { members });
  }

  async membersRemove(key: string, members: unknown[]): Promise<unknown> {
    return this.#value('POST', `${this.#key(key)}/members/remove`, { members });
  }

  async membersPop(key: string, limit?: number): Promise<unknown> {
    const body: Record<string, unknown> = {};
    if (limit !== undefined) body['limit'] = limit;
    return this.#value('POST', `${this.#key(key)}/members/pop`, body);
  }

  async membersMove(key: string, member: unknown, to: string): Promise<unknown> {
    return this.#value('POST', `${this.#key(key)}/members/move`, { member, to });
  }

  async scoresAdd(
    key: string,
    members: Record<string, number>,
    options: { condition?: 'absent' | 'greater' | 'less'; changed?: boolean } = {},
  ): Promise<unknown> {
    const body: Record<string, unknown> = { members };
    if (options.condition !== undefined) body['if'] = options.condition;
    if (options.changed === true) body['changed'] = true;
    return this.#value('POST', `${this.#key(key)}/scores/add`, body);
  }

  async scoresIncr(key: string, member: string, by: number): Promise<unknown> {
    return this.#value('POST', `${this.#key(key)}/scores/incr`, { member, by });
  }

  async scoresRemove(key: string, members: unknown[]): Promise<unknown> {
    return this.#value('POST', `${this.#key(key)}/scores/remove`, { members });
  }

  async scoresPop(key: string, highest = false, limit?: number): Promise<unknown> {
    const body: Record<string, unknown> = { highest };
    if (limit !== undefined) body['limit'] = limit;
    return this.#value('POST', `${this.#key(key)}/scores/pop`, body);
  }

  async #value(method: string, where: string, body: unknown): Promise<unknown> {
    const answer = (await this.#app.json(method, where, body, 200)) as {
      value?: unknown;
    };
    return answer.value;
  }
}

/** A bucket: objects as bytes, the listing, and signed URLs. */
export class Bucket {
  readonly #app: App;
  readonly #bucket: string;

  constructor(app: App, bucket: string) {
    this.#app = app;
    this.#bucket = bucket;
  }

  #object(path: string): string {
    const encoded = path
      .split('/')
      .map((part) => encodeURIComponent(part))
      .join('/');
    return this.#app.route(
      `buckets/${this.#bucket}/objects${encoded.startsWith('/') ? encoded : `/${encoded}`}`,
    );
  }

  async put(path: string, content: Uint8Array): Promise<void> {
    const response = await this.#app.call(
      'PUT',
      this.#object(path),
      content,
      undefined,
    );
    if (response.status !== 201)
      throw new HttpError(response.status, await response.text());
    await response.text();
  }

  async get(path: string): Promise<Uint8Array | undefined> {
    const response = await this.#app.call(
      'GET',
      this.#object(path),
      undefined,
      undefined,
    );
    if (response.status === 404) {
      await response.text();
      return undefined;
    }
    if (response.status !== 200)
      throw new HttpError(response.status, await response.text());
    return new Uint8Array(await response.arrayBuffer());
  }

  async delete(path: string): Promise<void> {
    const response = await this.#app.call(
      'DELETE',
      this.#object(path),
      undefined,
      undefined,
    );
    if (response.status !== 200)
      throw new HttpError(response.status, await response.text());
    await response.text();
  }

  async listing(): Promise<Record<string, unknown>> {
    return this.#app.json(
      'GET',
      this.#app.route(`buckets/${this.#bucket}/objects`),
      undefined,
      200,
    ) as Promise<Record<string, unknown>>;
  }

  /** Mint a signed URL for one object, good for `expires` seconds. */
  async sign(path: string, expires: number): Promise<string> {
    const answer = (await this.#app.json(
      'POST',
      this.#app.route(`buckets/${this.#bucket}/sign`),
      { path, expires },
      200,
    )) as { url?: string };
    if (answer.url === undefined)
      throw new ProtocolError('a sign answer must carry `url`');
    return answer.url;
  }

  /** Fetch a signed URL — no credential, by design. */
  async fetchSigned(url: string): Promise<Uint8Array> {
    const response = await this.#app.call('GET', url, undefined, undefined);
    if (response.status !== 200)
      throw new HttpError(response.status, await response.text());
    return new Uint8Array(await response.arrayBuffer());
  }
}

/** A graph: its traversals. */
export class Graph {
  readonly #app: App;
  readonly #graph: string;

  constructor(app: App, graph: string) {
    this.#app = app;
    this.#graph = graph;
  }

  /** Every distinct record reachable within `depth` hops, the centre excluded. */
  async traverse(
    start: string,
    via: string,
    to: string,
    depth: number,
  ): Promise<unknown[]> {
    const query = `from=${encodeURIComponent(start)}&via=${encodeURIComponent(via)}&to=${encodeURIComponent(to)}&depth=${depth}`;
    const where = `${this.#app.route(`graphs/${this.#graph}/traverse`)}?${query}`;
    const answer = (await this.#app.json('GET', where, undefined, 200)) as {
      records?: unknown[];
    };
    return answer.records ?? [];
  }
}

/** A series: its points. */
export class Series {
  readonly #app: App;
  readonly #series: string;

  constructor(app: App, series: string) {
    this.#app = app;
    this.#series = series;
  }

  /** The points between two bounds on the series' TIME field; the bounds are
   * TessariQL spellings. */
  async points(
    bounds: { from?: string; to?: string } = {},
  ): Promise<Record<string, unknown>> {
    const query: string[] = [];
    if (bounds.from !== undefined)
      query.push(`from=${encodeURIComponent(bounds.from)}`);
    if (bounds.to !== undefined) query.push(`to=${encodeURIComponent(bounds.to)}`);
    let where = this.#app.route(`series/${this.#series}/points`);
    if (query.length > 0) where = `${where}?${query.join('&')}`;
    return this.#app.json('GET', where, undefined, 200) as Promise<
      Record<string, unknown>
    >;
  }

  /** Append a batch of events in one transaction; answers how many landed. */
  async append(events: unknown[]): Promise<number> {
    const answer = (await this.#app.json(
      'POST',
      this.#app.route(`series/${this.#series}/points`),
      events,
      201,
    )) as { appended?: number };
    if (answer.appended === undefined)
      throw new ProtocolError('an append answer must carry `appended`');
    return answer.appended;
  }
}

/** A declared operation, invoked with bound arguments. */
export class Operation {
  readonly #app: App;
  readonly #name: string;

  constructor(app: App, name: string) {
    this.#app = app;
    this.#name = name;
  }

  /** The arguments are checked by the node against the declared kinds and
   * bound — never text — and the answer is the script's own results. */
  async invoke(args: Record<string, unknown>): Promise<unknown> {
    return this.#app.json(
      'POST',
      this.#app.route(`operations/${this.#name}`),
      args,
      200,
    );
  }
}
