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
 * An audit file holds SQL text, which can contain personal data, and the chain itself.
 * Refuse group or world write bits and world read bits on POSIX.
 */
export function auditFileModeViolation(mode: number, platform: NodeJS.Platform): string | null {
  if (platform === "win32") return null;
  if ((mode & 0o022) !== 0) {
    return "audit log must not be group- or world-writable (chmod 600 or 640)";
  }
  if ((mode & 0o004) !== 0) {
    return "audit log must not be world-readable (chmod 600 or 640)";
  }
  return null;
}

/**
 * Append-only JSON Lines file.
 * No fsync per record: the write is handed to the OS, so a host crash can lose the tail.
 * The chain and the checkpoints are the detection mechanism for that, and this limit is documented.
 */
export class FileAuditSink implements AuditSink {
  private constructor(private readonly handle: FileHandle) {}

  static async open(
    path: string,
    platform: NodeJS.Platform = process.platform,
  ): Promise<FileAuditSink> {
    const directory = dirname(path);
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
    } catch {
      throw new AuditIoError("cannot open the audit log for append");
    }
    let handle: FileHandle;
    try {
      handle = await open(path, "a", 0o600);
    } catch {
      throw new AuditIoError("cannot open the audit log for append");
    }
    try {
      // Check the mode on the open handle (fstat), so a path swap cannot change the file.
      const info = await handle.stat();
      const violation = auditFileModeViolation(info.mode, platform);
      if (violation !== null) {
        throw new AuditIoError(`audit log refused: ${violation}`);
      }
    } catch (error) {
      try {
        await handle.close();
      } catch {
        // The mode check result is the error to report.
      }
      if (error instanceof AuditIoError) throw error;
      throw new AuditIoError("cannot open the audit log for append");
    }
    return new FileAuditSink(handle);
  }

  async append(line: string): Promise<void> {
    // A regular file write can be short (for example on a full disk). Write the rest or fail:
    // a half-written record must not be treated as an appended record.
    const data = Buffer.from(line, "utf8");
    let offset = 0;
    try {
      while (offset < data.length) {
        const { bytesWritten } = await this.handle.write(data, offset, data.length - offset, null);
        if (bytesWritten <= 0) throw new AuditIoError("cannot write to the audit log");
        offset += bytesWritten;
      }
    } catch (error) {
      if (error instanceof AuditIoError) throw error;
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
