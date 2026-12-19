/**
 * Adds up where a queue job's waiting time goes, for one log line per job.
 *
 * The Workers clock only moves while a job waits on something outside it (a fetch, R2, the
 * catalog), so these are waiting times. Time spent computing (decoding, encoding) reads as
 * zero here; Cloudflare reports each job's CPU time separately.
 */
export class Timing {
  readonly #started = Date.now();
  readonly #steps: Record<string, { n: number; ms: number; max: number }> = {};

  /** Times one awaited step. Steps with the same name are added together. */
  async step<T>(name: string, work: () => Promise<T>): Promise<T> {
    const from = Date.now();
    try {
      return await work();
    } finally {
      const took = Date.now() - from;
      const step = (this.#steps[name] ??= { n: 0, ms: 0, max: 0 });
      step.n++;
      step.ms += took;
      step.max = Math.max(step.max, took);
    }
  }

  /** `total_ms` is the job from start to now; each step gives its count, sum and slowest. */
  report(): Record<string, unknown> {
    return { total_ms: Date.now() - this.#started, steps: this.#steps };
  }
}
