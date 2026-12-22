import { mkdir, open, readFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname } from "node:path";

/** One line sink for the audit writer. The file sink is the real one; tests use memory. */
export interface AuditSink {
  append(line: string): Promise<void>;
}

/** The audit log cannot be read or written. Callers must fail closed. */
export class AuditIoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuditIoError";
  }
}

/**
 * Append-only JSON Lines file.
 * No fsync per record: the write is handed to the OS, so a host crash can lose the tail.
 * The chain and the checkpoints are the detection mechanism for that, and this limit is documented.
 */
export class FileAuditSink implements AuditSink {
  private constructor(private readonly handle: FileHandle) {}

  static async open(path: string): Promise<FileAuditSink> {
    const directory = dirname(path);
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const handle = await open(path, "a", 0o600);
      return new FileAuditSink(handle);
    } catch {
      throw new AuditIoError("cannot open the audit log for append");
    }
  }

  async append(line: string): Promise<void> {
    try {
      await this.handle.write(line, undefined, "utf8");
    } catch {
      throw new AuditIoError("cannot write to the audit log");
    }
  }

  async close(): Promise<void> {
    await this.handle.close();
  }
}

export async function readAuditFile(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch {
    throw new AuditIoError("cannot read the audit log file");
  }
}
