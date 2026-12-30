// Time that passes only when the test says so, for code that is given its way to wait.
/** Lets all go on that can go on without time passing. */
export const settle = async (): Promise<void> => { for (let turn = 0; turn < 10; turn++) await new Promise((resolve) => setImmediate(resolve)); };

export class Clock {
  now = 0;
  /** Every wait that was asked for, in ms. */
  readonly asked: number[] = [];
  readonly #waiting = new Set<{ at: number; end: () => void }>();

  readonly wait = (ms: number): Promise<void> => new Promise((resolve) => {
    this.asked.push(ms);
    this.#waiting.add({ at: this.now + ms, end: resolve });
  });
  /** Each wait ends at its own time, and what follows from it is done before the next one ends. */
  async pass(ms: number): Promise<void> {
    const until = this.now + ms;
    await settle();
    for (let ended = 1; ; ended++) {
      const next = [...this.#waiting].sort((one, other) => one.at - other.at)[0];
      if (!next || next.at > until) break;
      if (ended > 20_000) throw new Error(`it waited ${ended} times in ${ms} ms`);
      this.#waiting.delete(next);
      this.now = Math.max(this.now, next.at);
      next.end();
      await settle();
    }
    this.now = until;
  }
  /** Lets a second pass at a time until it is so. False when it is not within `most` ms. */
  async until(done: () => boolean, most = 120_000): Promise<boolean> {
    await settle();
    for (let passed = 0; !done() && passed < most; passed += 1_000) await this.pass(1_000);
    return done();
  }
}
