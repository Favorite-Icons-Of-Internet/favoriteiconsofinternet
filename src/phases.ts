import type { RunInfo } from './types';

/**
 * The stages a crawl goes through, in order. public/crawl-progress.js carries the same
 * list and the same reading of a run for the live progress display.
 */
export const PHASES = [
  { key: 'list', label: 'Reading the site list', short: 'List' },
  { key: 'crawl', label: 'Crawling sites', short: 'Crawl' },
  { key: 'layout', label: 'Laying out the map', short: 'Layout' },
  { key: 'tiles', label: 'Drawing tiles', short: 'Tiles' },
] as const;

export interface Phase {
  key: (typeof PHASES)[number]['key'];
  label: string;
  short: string;
  /** `stopped`: the crawl failed during this phase. */
  state: 'waiting' | 'active' | 'done' | 'stopped';
  /** When it began; null if it has not begun, or the crawl predates phase timing. */
  start: number | null;
  /** How long it took, or has taken so far; null when `start` is unknown. */
  seconds: number | null;
  /** How far along it is, for phases that count something. */
  progress: { value: number; max: number } | null;
}

/** Each phase of a run: where it stands, when it began and how long it took. */
export function runPhases(run: RunInfo, nowSeconds: number): Phase[] {
  const starts = [run.started_at, run.crawl_started_at, run.build_started_at, run.layout_done_at];
  const reached = starts.filter((start) => start != null).length - 1;
  const current = {
    ingesting: 0,
    crawling: 1,
    building: run.layout_done_at == null ? 2 : 3,
    published: PHASES.length,
    failed: reached,
  }[run.state];
  const counts = [
    null,
    { value: run.processed, max: run.total ?? run.limit },
    null,
    { value: run.tiles_ready, max: Math.max(run.tiles_total, 1) },
  ];
  return PHASES.map((phase, i) => {
    const state =
      i < current
        ? 'done'
        : i > current
          ? 'waiting'
          : run.state === 'failed'
            ? 'stopped'
            : 'active';
    const start = state === 'waiting' ? null : (starts[i] ?? null);
    const end = state === 'active' ? nowSeconds : (starts[i + 1] ?? run.finished_at);
    return {
      ...phase,
      state,
      start,
      seconds: start != null && end != null ? Math.max(end - start, 0) : null,
      progress: counts[i],
    };
  });
}

/** A length of time, exact enough to compare one crawl with another. */
export function span(seconds: number): string {
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
  return `${Math.floor(seconds / 3600)} h ${Math.floor((seconds % 3600) / 60)} min`;
}
