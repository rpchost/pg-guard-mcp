/** Counting semaphore with a FIFO wait queue and a wait timeout (source plan L2). */

export type Release = () => void;

interface Waiter {
  readonly resolve: (release: Release | null) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export class Semaphore {
  private active = 0;
  private readonly waiters: Waiter[] = [];

  constructor(private readonly limit: number) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new RangeError("semaphore limit must be a positive integer");
    }
  }

  get activeCount(): number {
    return this.active;
  }

  get waitingCount(): number {
    return this.waiters.length;
  }

  /** Take a slot, or wait up to `timeoutMs`. Returns null when the wait times out. */
  acquire(timeoutMs: number): Promise<Release | null> {
    if (this.active < this.limit) {
      this.active += 1;
      return Promise.resolve(() => {
        this.release();
      });
    }
    return new Promise<Release | null>((resolve) => {
      const waiter: Waiter = {
        resolve,
        timer: setTimeout(() => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          resolve(null);
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  private release(): void {
    const next = this.waiters.shift();
    if (next !== undefined) {
      clearTimeout(next.timer);
      // The slot passes directly to the next waiter, so `active` does not change.
      next.resolve(() => {
        this.release();
      });
      return;
    }
    this.active -= 1;
  }
}
