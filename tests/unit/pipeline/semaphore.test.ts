import { describe, expect, it } from "vitest";
import { Semaphore } from "../../../src/pipeline/index.js";

describe("Semaphore", () => {
  it("rejects an invalid limit", () => {
    expect(() => new Semaphore(0)).toThrow(RangeError);
    expect(() => new Semaphore(1.5)).toThrow(RangeError);
  });

  it("hands slots to waiters in order and never exceeds the limit", async () => {
    const slots = new Semaphore(1);
    const first = await slots.acquire(1000);
    expect(first).not.toBeNull();
    expect(slots.activeCount).toBe(1);

    const order: number[] = [];
    const second = slots.acquire(1000).then((release) => {
      order.push(2);
      return release;
    });
    const third = slots.acquire(1000).then((release) => {
      order.push(3);
      return release;
    });
    expect(slots.waitingCount).toBe(2);

    first?.();
    const secondRelease = await second;
    expect(slots.activeCount).toBe(1);
    expect(slots.waitingCount).toBe(1);
    secondRelease?.();
    const thirdRelease = await third;
    expect(order).toEqual([2, 3]);
    thirdRelease?.();
    expect(slots.activeCount).toBe(0);
  });

  it("returns null when the wait times out and frees its place in the queue", async () => {
    const slots = new Semaphore(1);
    const held = await slots.acquire(1000);
    const timedOut = await slots.acquire(5);
    expect(timedOut).toBeNull();
    expect(slots.waitingCount).toBe(0);
    held?.();
    expect(slots.activeCount).toBe(0);
  });
});
