import { dirname } from "node:path";
import { privateDirectory, privateWrite, readOptional } from "@apps-of-agents/runtime";

// Connections that outlive a restart. Tokens are stored only as SHA-256 digests. Approvals in
// progress and authorization codes live for minutes and stay in memory.

export interface Grant {
  id: string;
  clientId: string;
  clientName: string;
  app: string;
  resource: string;
  scope: string;
  created: number;
  expires: number;
  revoked: boolean;
  /** When a tool call last succeeded; discovery and listing are not use. */
  lastToolAt?: number;
}

export interface TokenRecord {
  grantId: string;
  expires: number;
  /** Refresh tokens rotate; a second use of one revokes its grant. */
  used?: boolean;
}

export interface StoredState {
  version: 1;
  grants: Record<string, Grant>;
  access: Record<string, TokenRecord>;
  refresh: Record<string, TokenRecord>;
}

const empty = (): StoredState => ({ version: 1, grants: {}, access: {}, refresh: {} });

export class Store {
  private writing: Promise<void> = Promise.resolve();
  private constructor(
    readonly path: string,
    readonly data: StoredState,
  ) {}

  static async open(path: string): Promise<Store> {
    const raw = await readOptional(path);
    if (raw === undefined) return new Store(path, empty());
    let data: StoredState;
    try {
      data = JSON.parse(raw) as StoredState;
    } catch {
      throw new Error(`Cannot read ${path}. Move it away to start with no Claude connections.`);
    }
    if (
      data?.version !== 1 ||
      [data.grants, data.access, data.refresh].some(
        (part) => !part || typeof part !== "object" || Array.isArray(part),
      )
    )
      throw new Error(`Unsupported ${path}. Move it away to start with no Claude connections.`);
    return new Store(path, data);
  }

  /** Drop what has expired, then write the state; writes never overlap. */
  save(now = Date.now()): Promise<void> {
    const { grants, access, refresh } = this.data;
    for (const [id, grant] of Object.entries(grants))
      if (grant.expires <= now || grant.revoked) delete grants[id];
    for (const tokens of [access, refresh])
      for (const [key, record] of Object.entries(tokens))
        if (record.expires <= now || !grants[record.grantId]) delete tokens[key];
    const snapshot = JSON.stringify(this.data, null, 2) + "\n";
    this.writing = this.writing
      .catch(() => undefined)
      .then(async () => {
        await privateDirectory(dirname(this.path));
        await privateWrite(this.path, snapshot);
      });
    return this.writing;
  }
}
