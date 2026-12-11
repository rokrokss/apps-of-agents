import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Grant, Store } from "./state.js";

// Single-owner OAuth 2.1 for the Claude connector, after KakaoTalk Bridge's: PKCE, an exact
// resource per app, consent approved on the owner's own computer, and rotating refresh tokens.
// Claude's hosted apps register with their CIMD document. There is no dynamic registration.

/** Claude's hosted apps (claude.ai, Desktop, mobile) share this client metadata document. */
export const CLAUDE_CLIENT = "https://claude.ai/oauth/mcp-oauth-client-metadata";
// client_id → the host every redirect must be on, and the name shown to the owner.
const CIMD_CLIENTS: Record<string, { host: string; name: string }> = {
  [CLAUDE_CLIENT]: { host: "claude.ai", name: "Claude" },
};
export const SCOPE = "mcp";
const APPROVAL_TTL = 10 * 60_000;
const CODE_TTL = 2 * 60_000;
const ACCESS_TTL = 30 * 60_000;
const GRANT_TTL = 30 * 86_400_000;
const MAX_PENDING = 20;

export class AuthError extends Error {
  constructor(
    readonly reason = "invalid_request",
    readonly status = 400,
  ) {
    super(reason);
  }
}

export const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const secret = () => randomBytes(32).toString("base64url");
function same(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export type FetchDocument = (url: string) => Promise<{ status: number; body: string }>;

/** Fetch an allowlisted client document. Redirects are failures, never followed. */
export const fetchDocument: FetchDocument = async (url) => {
  const response = await fetch(url, {
    redirect: "manual",
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(10_000),
  });
  const body = await response.text();
  if (body.length > 65_536) throw new Error("Client document too large.");
  return { status: response.status, body };
};

/** An origin for the CSP form-action of an already validated https redirect. */
export function redirectOrigin(uri: string): string {
  const url = new URL(uri);
  if (url.protocol !== "https:" || !/^[a-z0-9.-]+$/i.test(url.hostname))
    throw new AuthError("invalid_redirect_uri");
  return url.origin;
}

export interface OAuthApp {
  id: string;
  name: string;
}
interface Client {
  clientId: string;
  name: string;
  redirectUris: string[];
  expires: number;
}
export interface Approval {
  id: string;
  cookie: string;
  app: OAuthApp;
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  state: string;
  resource: string;
  scope: string;
  /** Shown on the consent page and matched by the owner before approving. */
  code: string;
  status: "pending" | "approved" | "denied";
  expires: number;
}
interface AuthCode {
  clientId: string;
  clientName: string;
  app: string;
  redirectUri: string;
  codeChallenge: string;
  resource: string;
  scope: string;
  expires: number;
}

export class OAuth {
  private readonly clients = new Map<string, Client>();
  /** In-progress approvals by ticket digest. */
  private readonly approvals = new Map<string, Approval>();
  private readonly codes = new Map<string, AuthCode>();
  private readonly rates = new Map<string, number[]>();

  constructor(
    readonly publicUrl: string,
    readonly apps: OAuthApp[],
    private readonly store: Store,
    private readonly fetcher: FetchDocument = fetchDocument,
    private readonly now: () => number = Date.now,
  ) {}

  resource(app: string): string {
    return `${this.publicUrl}/${app}/mcp`;
  }
  resourceMetadataUrl(app: string): string {
    return `${this.publicUrl}/.well-known/oauth-protected-resource/${app}/mcp`;
  }
  challenge(app: string): string {
    return `Bearer resource_metadata="${this.resourceMetadataUrl(app)}", scope="${SCOPE}"`;
  }
  metadata() {
    const base = this.publicUrl;
    return {
      issuer: base,
      authorization_endpoint: `${base}/authorize`,
      token_endpoint: `${base}/token`,
      revocation_endpoint: `${base}/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
      authorization_response_iss_parameter_supported: true,
      client_id_metadata_document_supported: true,
      scopes_supported: [SCOPE],
    };
  }
  resourceMetadata(app: OAuthApp) {
    return {
      resource: this.resource(app.id),
      authorization_servers: [this.publicUrl],
      scopes_supported: [SCOPE],
      bearer_methods_supported: ["header"],
      resource_name: `${app.name} (apps of agents)`,
    };
  }

  private rate(operation: string, count: number, period = 60_000): void {
    const now = this.now();
    const recent = (this.rates.get(operation) ?? []).filter((time) => time > now - period);
    if (recent.length >= count) throw new AuthError("slow_down", 429);
    recent.push(now);
    this.rates.set(operation, recent);
  }

  private async client(clientId: unknown): Promise<Client> {
    if (typeof clientId !== "string") throw new AuthError("invalid_client", 401);
    const cached = this.clients.get(clientId);
    if (cached && cached.expires > this.now()) return cached;
    // Only documented CIMD endpoints, each with redirects on its own host. A failed fetch
    // never widens what redirects are accepted.
    const known = CIMD_CLIENTS[clientId];
    if (!known) throw new AuthError("invalid_client", 401);
    try {
      const { status, body } = await this.fetcher(clientId);
      const doc = JSON.parse(body) as Record<string, unknown>;
      const redirects = doc.redirect_uris;
      const methods = (doc.token_endpoint_auth_methods_supported as unknown[] | undefined) ?? [
        doc.token_endpoint_auth_method ?? "none",
      ];
      if (
        status !== 200 ||
        doc.client_id !== clientId ||
        !Array.isArray(redirects) ||
        !redirects.length ||
        !Array.isArray(methods) ||
        !methods.includes("none")
      )
        throw new Error();
      for (const uri of redirects) {
        const url = new URL(String(uri));
        if (
          url.protocol !== "https:" ||
          url.hostname !== known.host ||
          url.port ||
          url.username ||
          url.password ||
          url.hash
        )
          throw new Error();
      }
      const client = {
        clientId,
        name: known.name,
        redirectUris: redirects as string[],
        expires: this.now() + 3_600_000,
      };
      this.clients.set(clientId, client);
      return client;
    } catch {
      throw new AuthError("invalid_client", 401);
    }
  }

  private sweep(): void {
    const now = this.now();
    for (const [key, approval] of this.approvals)
      if (approval.expires <= now) this.approvals.delete(key);
    for (const [key, code] of this.codes) if (code.expires <= now) this.codes.delete(key);
  }

  /** Start a consent request; the owner approves its code on their own computer. */
  async authorize(query: URLSearchParams) {
    this.rate("authorize", 30);
    for (const key of new Set(query.keys()))
      if (query.getAll(key).length !== 1) throw new AuthError();
    const client = await this.client(query.get("client_id"));
    const redirectUri = query.get("redirect_uri") ?? "";
    if (!client.redirectUris.includes(redirectUri) || query.get("response_type") !== "code")
      throw new AuthError();
    const app = this.apps.find((app) => this.resource(app.id) === query.get("resource"));
    if (!app) throw new AuthError("invalid_target");
    const scope = query.get("scope") || SCOPE;
    if (scope.split(" ").some((part) => part !== SCOPE)) throw new AuthError("invalid_scope");
    const challenge = query.get("code_challenge") ?? "";
    if (query.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(challenge))
      throw new AuthError();
    const state = query.get("state") ?? "";
    if (state.length > 4096) throw new AuthError();
    this.sweep();
    if (this.approvals.size >= MAX_PENDING) throw new AuthError("slow_down", 429);
    const ticket = secret();
    const cookie = secret();
    const code = randomBytes(4).toString("hex").toUpperCase();
    const approval: Approval = {
      id: randomBytes(8).toString("hex"),
      cookie: digest(cookie),
      app,
      clientId: client.clientId,
      clientName: client.name,
      redirectUri,
      codeChallenge: challenge,
      state,
      resource: this.resource(app.id),
      scope: SCOPE,
      code: `${code.slice(0, 4)}-${code.slice(4)}`,
      status: "pending",
      expires: this.now() + APPROVAL_TTL,
    };
    this.approvals.set(digest(ticket), approval);
    return { approval, ticket, cookie, redirectOrigin: redirectOrigin(redirectUri) };
  }

  private approval(ticket: string, cookie: string | undefined, origin: string | undefined) {
    if (origin !== this.publicUrl) throw new AuthError("invalid_origin", 403);
    const approval = this.approvals.get(digest(ticket));
    if (!approval || approval.expires <= this.now() || !same(approval.cookie, digest(cookie ?? "")))
      throw new AuthError("invalid_approval", 403);
    return approval;
  }

  approvalStatus(ticket: string, cookie: string | undefined, origin: string | undefined) {
    this.rate("approval_status", 180);
    return { status: this.approval(ticket, cookie, origin).status };
  }

  /** Finish an approved (or denied) request: the location to send the browser back to. */
  finish(ticket: string, cookie: string | undefined, origin: string | undefined): string {
    this.rate("finish", 10);
    const approval = this.approval(ticket, cookie, origin);
    if (approval.status === "pending") throw new AuthError("approval_required", 403);
    this.approvals.delete(digest(ticket));
    let result: Record<string, string>;
    if (approval.status === "denied") result = { error: "access_denied" };
    else {
      const code = secret();
      this.codes.set(digest(code), {
        clientId: approval.clientId,
        clientName: approval.clientName,
        app: approval.app.id,
        redirectUri: approval.redirectUri,
        codeChallenge: approval.codeChallenge,
        resource: approval.resource,
        scope: approval.scope,
        expires: this.now() + CODE_TTL,
      });
      result = { code };
    }
    const query = new URLSearchParams({ ...result, state: approval.state, iss: this.publicUrl });
    return `${approval.redirectUri}${approval.redirectUri.includes("?") ? "&" : "?"}${query}`;
  }

  async token(form: URLSearchParams) {
    this.rate("token", 120);
    if (form.get("client_secret") || form.get("client_assertion"))
      throw new AuthError("invalid_client", 401);
    const client = await this.client(form.get("client_id"));
    const resource = form.get("resource");
    const store = this.store.data;
    let grantId: string;
    let grant: Grant;
    if (form.get("grant_type") === "authorization_code") {
      const key = digest(form.get("code") ?? "");
      const record = this.codes.get(key);
      this.codes.delete(key);
      const verifier = form.get("code_verifier") ?? "";
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      if (
        !record ||
        record.expires <= this.now() ||
        record.clientId !== client.clientId ||
        form.get("redirect_uri") !== record.redirectUri ||
        (resource !== null && resource !== record.resource) ||
        !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) ||
        !same(challenge, record.codeChallenge)
      )
        throw new AuthError("invalid_grant");
      grantId = randomBytes(24).toString("hex");
      grant = {
        id: grantId,
        clientId: client.clientId,
        clientName: record.clientName,
        app: record.app,
        resource: record.resource,
        scope: record.scope,
        created: this.now(),
        expires: this.now() + GRANT_TTL,
        revoked: false,
      };
      store.grants[grantId] = grant;
    } else if (form.get("grant_type") === "refresh_token") {
      const key = digest(form.get("refresh_token") ?? "");
      const record = store.refresh[key];
      const found = record ? store.grants[record.grantId] : undefined;
      if (
        !record ||
        !found ||
        found.revoked ||
        found.clientId !== client.clientId ||
        record.expires <= this.now() ||
        found.expires <= this.now() ||
        (resource !== null && resource !== found.resource) ||
        !this.apps.some((app) => this.resource(app.id) === found.resource)
      )
        throw new AuthError("invalid_grant");
      if (record.used) {
        // A rotated refresh token came back: someone else may hold it. End the connection.
        found.revoked = true;
        await this.store.save(this.now());
        throw new AuthError("invalid_grant");
      }
      if (form.get("scope") && form.get("scope") !== found.scope)
        throw new AuthError("invalid_scope");
      record.used = true;
      grantId = record.grantId;
      grant = found;
    } else throw new AuthError("unsupported_grant_type");
    const access = secret();
    const refresh = secret();
    store.access[digest(access)] = { grantId, expires: this.now() + ACCESS_TTL };
    store.refresh[digest(refresh)] = { grantId, expires: grant.expires, used: false };
    await this.store.save(this.now());
    return {
      access_token: access,
      refresh_token: refresh,
      token_type: "Bearer",
      expires_in: ACCESS_TTL / 1000,
      scope: grant.scope,
    };
  }

  async revoke(form: URLSearchParams): Promise<void> {
    this.rate("revoke", 30);
    const client = await this.client(form.get("client_id"));
    const key = digest(form.get("token") ?? "");
    const record = this.store.data.refresh[key] ?? this.store.data.access[key];
    const grant = record ? this.store.data.grants[record.grantId] : undefined;
    if (grant && grant.clientId === client.clientId) {
      grant.revoked = true;
      await this.store.save(this.now());
    }
  }

  /** The active grant behind a bearer token, for one app's MCP endpoint only. */
  principal(authorization: string | undefined, app: string): Grant {
    if (!authorization?.startsWith("Bearer ")) throw new AuthError("invalid_token", 401);
    const record = this.store.data.access[digest(authorization.slice(7))];
    const grant = record ? this.store.data.grants[record.grantId] : undefined;
    if (
      !record ||
      record.expires <= this.now() ||
      !grant ||
      grant.revoked ||
      grant.expires <= this.now() ||
      grant.app !== app ||
      grant.resource !== this.resource(app)
    )
      throw new AuthError("invalid_token", 401);
    return grant;
  }

  async recordUse(grant: Grant): Promise<void> {
    grant.lastToolAt = this.now();
    await this.store.save(this.now());
  }

  // The owner's side, reached only through the connector's private listener.

  pending() {
    this.sweep();
    return [...this.approvals.values()]
      .filter((approval) => approval.status === "pending")
      .map((approval) => ({
        id: approval.id,
        code: approval.code,
        app: approval.app.id,
        appName: approval.app.name,
        client: approval.clientName,
        clientId: approval.clientId,
        redirectOrigin: redirectOrigin(approval.redirectUri),
        expires: new Date(approval.expires).toISOString(),
      }));
  }

  decide(id: string, decision: "approve" | "deny") {
    this.sweep();
    const approval = [...this.approvals.values()].find(
      (item) => item.id === id && item.status === "pending",
    );
    if (!approval) throw new AuthError("approval_not_found", 404);
    approval.status = decision === "approve" ? "approved" : "denied";
    return { id, status: approval.status };
  }

  connections() {
    const now = this.now();
    return Object.values(this.store.data.grants)
      .filter((grant) => !grant.revoked && grant.expires > now)
      .map((grant) => ({
        id: grant.id.slice(0, 12),
        app: grant.app,
        client: grant.clientName,
        created: new Date(grant.created).toISOString(),
        expires: new Date(grant.expires).toISOString(),
        lastToolAt: grant.lastToolAt ? new Date(grant.lastToolAt).toISOString() : undefined,
        // The public URL or apps changed since; it no longer works until reconnected.
        current: this.apps.some((app) => this.resource(app.id) === grant.resource),
      }));
  }

  async disconnect(id: string) {
    const grant = Object.values(this.store.data.grants).find(
      (item) => !item.revoked && item.id.startsWith(id) && id.length >= 12,
    );
    if (!grant) throw new AuthError("connection_not_found", 404);
    grant.revoked = true;
    await this.store.save(this.now());
    return { id, disconnected: true };
  }
}
