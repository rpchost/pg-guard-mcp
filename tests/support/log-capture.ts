import type { LogStream } from "../../src/logging/index.js";

/** Destination for log lines in tests. Keeps each chunk and parses JSON lines. */
export class MemoryLogStream implements LogStream {
  readonly lines: string[] = [];
  fail = false;

  write(text: string): void {
    if (this.fail) throw new Error("log stream failed");
    this.lines.push(text);
  }

  records(): Record<string, unknown>[] {
    const records: Record<string, unknown>[] = [];
    for (const chunk of this.lines) {
      for (const line of chunk.split("\n")) {
        if (line.length === 0) continue;
        records.push(JSON.parse(line) as Record<string, unknown>);
      }
    }
    return records;
  }
}
