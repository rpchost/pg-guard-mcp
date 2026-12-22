import type {
  DbConnectionSettings,
  DbSession,
  DbSessionFactory,
  FetchedRows,
} from "../../src/db/index.js";

export interface FakeSessionBehaviour {
  rows?: (string | null)[][];
  columns?: string[];
  /** Origin ids per column. Default: every column reports table 0, column 0 (unknown). */
  fieldOrigins?: { tableId: number; columnId: number }[];
  connectError?: Error;
  executeError?: Error;
  fetchError?: Error;
  rollbackError?: Error;
  hanging?: boolean;
  /** connect never settles until destroy() rejects it. */
  connectHanging?: boolean;
  onFetch?: () => void;
}

/** In-memory DbSession for executor tests. No network is used. */
export class FakeSession implements DbSession {
  readonly settings: DbConnectionSettings;
  readonly password: string | undefined;
  readonly commands: string[] = [];
  fetchCalls: { sql: string; maxRows: number }[] = [];
  destroyed = false;
  closed = false;
  connected = false;
  rollbackCount = 0;
  bytesListener: ((totalBytes: number) => void) | undefined;

  private readonly behaviour: FakeSessionBehaviour;
  private rejectPending: ((error: Error) => void) | undefined;

  constructor(
    settings: DbConnectionSettings,
    password: string | undefined,
    behaviour: FakeSessionBehaviour = {},
  ) {
    this.settings = settings;
    this.password = password;
    this.behaviour = behaviour;
  }

  async connect(): Promise<void> {
    await Promise.resolve();
    if (this.behaviour.connectError !== undefined) throw this.behaviour.connectError;
    if (this.behaviour.connectHanging === true) {
      return new Promise<void>((_resolve, reject) => {
        this.rejectPending = reject;
      });
    }
    this.connected = true;
  }

  async execute(sql: string): Promise<void> {
    await Promise.resolve();
    this.commands.push(sql);
    if (this.behaviour.executeError !== undefined && sql.startsWith("BEGIN")) {
      throw this.behaviour.executeError;
    }
  }

  onBytesReceived(listener: (totalBytes: number) => void): void {
    this.bytesListener = listener;
  }

  async fetchRows(sql: string, maxRows: number): Promise<FetchedRows> {
    this.fetchCalls.push({ sql, maxRows });
    await Promise.resolve();
    this.behaviour.onFetch?.();
    if (this.behaviour.fetchError !== undefined) throw this.behaviour.fetchError;
    if (this.behaviour.hanging === true) {
      return new Promise<FetchedRows>((_resolve, reject) => {
        this.rejectPending = reject;
      });
    }
    const columns = this.behaviour.columns ?? ["id"];
    return {
      rows: this.behaviour.rows ?? [["1"]],
      columns,
      fields: columns.map((name, index) => ({
        name,
        tableId: this.behaviour.fieldOrigins?.[index]?.tableId ?? 0,
        columnId: this.behaviour.fieldOrigins?.[index]?.columnId ?? 0,
      })),
    };
  }

  async rollback(): Promise<void> {
    await Promise.resolve();
    this.rollbackCount += 1;
    this.commands.push("ROLLBACK");
    if (this.behaviour.rollbackError !== undefined) throw this.behaviour.rollbackError;
  }

  async close(): Promise<void> {
    await Promise.resolve();
    this.closed = true;
    if (this.connected && !this.destroyed) this.commands.push("END");
  }

  destroy(): void {
    this.destroyed = true;
    this.rejectPending?.(new Error("connection destroyed"));
  }
}

export class FakeSessionFactory implements DbSessionFactory {
  readonly sessions: FakeSession[] = [];
  readonly behaviour: FakeSessionBehaviour;

  constructor(behaviour: FakeSessionBehaviour = {}) {
    this.behaviour = behaviour;
  }

  create(settings: DbConnectionSettings, password: string | undefined): DbSession {
    const session = new FakeSession(settings, password, this.behaviour);
    this.sessions.push(session);
    return session;
  }
}
