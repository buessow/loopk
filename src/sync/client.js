// A client of a Nightscout server's API v3 (or another loopk's): exchanges
// an access token for a JWT (again when it expires), reads with it, and
// reads changes since a time through history. Used to follow a server
// (follower.js) and as a data source (src/data/nightscout). Without a token,
// it reads as the page it runs in is signed in (the browser's worker on
// loopk's own server, public/localworker.js): with the session cookie.

export class NightscoutClient {
  /** @param options { url, token (access token on that server; none: the page's session), pageSize, fetch } */
  constructor ({ url, token, pageSize = 1000, fetch = globalThis.fetch }) {
    this.url = url.replace(/\/$/, '');
    this.token = token;
    this.session = !token;
    // Called as a plain function: browsers refuse fetch called on another object.
    this.fetch = (...args) => fetch(...args);
    this.pageSize = pageSize;
    this.jwt = null;
    // Nightscout supports both precise cursor-in-path history requests and
    // the older Last-Modified-header variant.  Learn which form this server
    // accepts on the first sync.
    this.historyMode = null;
  }

  /** Checks the URL and token: exchanges the token and reads one entry. Throws a readable error. */
  async check () {
    if (this.session) {
      this.access = { sub: null, permissionGroups: [] };
      try {
        await this.get('/api/v3/entries?limit=1&fields=identifier');
      } catch (err) {
        throw new Error(`This sign-in cannot read entries on ${this.url}: ${err.message}`);
      }
      return;
    }
    let res;
    try {
      res = await this.fetch(`${this.url}/api/v2/authorization/request/${encodeURIComponent(this.token)}`);
    } catch (err) {
      throw new Error(`Could not reach ${this.url} (${err.cause?.code || err.message})`);
    }
    if (res.status === 401 || res.status === 403) throw new Error('The server did not accept the access token');
    if (!res.ok) throw new Error(`${this.url} does not look like a Nightscout server (HTTP ${res.status} for the token exchange)`);
    const body = await res.json().catch(() => null);
    if (!body?.token) throw new Error(`${this.url} does not look like a Nightscout server (no token in the reply)`);
    this.jwt = body.token;
    // Who the token is and what it may do there: { sub, permissionGroups }.
    this.access = { sub: body.sub ?? null, permissionGroups: body.permissionGroups ?? [] };
    try {
      await this.get('/api/v3/entries?limit=1&fields=identifier');
    } catch (err) {
      throw new Error(`The access token cannot read entries: ${err.message}`);
    }
  }

  /** Exchanges the access token for a JWT: once for the requests that need one at the same time. */
  authorize () {
    this.authorizing ||= (async () => {
      const res = await this.fetch(`${this.url}/api/v2/authorization/request/${encodeURIComponent(this.token)}`);
      if (!res.ok) throw new Error(`token exchange: HTTP ${res.status}`);
      this.jwt = (await res.json()).token;
    })().finally(() => { this.authorizing = null; });
    return this.authorizing;
  }

  /** What a request carries to be allowed: the JWT, or the page's session cookie. */
  async credentials (headers) {
    if (this.session) return { headers, credentials: 'same-origin' };
    if (!this.jwt) await this.authorize();
    return { headers: { ...headers, Authorization: `Bearer ${this.jwt}` } };
  }

  /** GET with a JWT, exchanging the access token again when it has expired. */
  async get (path, { headers = {} } = {}) {
    const request = async () => this.fetch(this.url + path, await this.credentials(headers));
    let res = await request();
    if (res.status === 401 && !this.session) {
      await this.authorize();
      res = await request();
    }
    if (!res.ok) {
      const detail = await res.json().catch(() => null);
      throw new Error(`${path}: HTTP ${res.status}${detail?.message ? ` (${detail.message})` : ''}`);
    }
    const body = await res.json();
    return body.result ?? body;
  }

  /**
   * Gets incremental changes.  Older Nightscout releases expose only the
   * Last-Modified-header form (and return 400 for /history/:timestamp),
   * whereas modern Nightscout and Loopk accept the precise path cursor.
   */
  async history (collection, cursor) {
    const query = `?limit=${this.pageSize}`;
    if (this.historyMode !== 'header') {
      try {
        const result = await this.get(`/api/v3/${collection}/history/${cursor}${query}`);
        this.historyMode = 'path';
        return result;
      } catch (err) {
        if (!/HTTP 400\b/.test(err.message)) throw err;
        this.historyMode = 'header';
      }
    }
    return this.get(`/api/v3/${collection}/history${query}`, {
      headers: { 'Last-Modified': new Date(cursor).toUTCString() },
    });
  }

  /** POST a document with the JWT; returns the reply's result. */
  post (path, body) {
    return this.send('POST', path, body);
  }

  /** PUT (create or replace) a document with the JWT. */
  put (path, body) {
    return this.send('PUT', path, body);
  }

  async send (method, path, body) {
    const request = async () => this.fetch(this.url + path, {
      method,
      ...await this.credentials({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
    });
    let res = await request();
    if (res.status === 401 && !this.session) {
      await this.authorize();
      res = await request();
    }
    const reply = await res.json().catch(() => null);
    if (!res.ok) throw new Error(`${path}: HTTP ${res.status}${reply?.message ? ` (${reply.message})` : ''}`);
    return reply?.result ?? reply;
  }

  /**
   * Every document of `collection` matching `query` (API v3 search
   * parameters, e.g. { 'date$gte': 0 }), page by page in date order.
   */
  async search (collection, query = {}) {
    const out = [];
    for (let skip = 0; ; skip += this.pageSize) {
      const params = new URLSearchParams({ ...query, sort: 'date', limit: String(this.pageSize), skip: String(skip) });
      const page = await this.get(`/api/v3/${collection}?${params}`);
      out.push(...page);
      if (page.length < this.pageSize) return out;
    }
  }
}
