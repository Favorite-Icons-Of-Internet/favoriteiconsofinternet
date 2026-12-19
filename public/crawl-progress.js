/**
 * <crawl-progress> keeps the server-rendered run summary inside it up to date over a
 * WebSocket. Without JavaScript the summary simply stays as rendered.
 */

/** A length of time. Mirrors span() in src/phases.ts. */
function span(seconds) {
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
  return `${Math.floor(seconds / 3600)} h ${Math.floor((seconds % 3600) / 60)} min`;
}

/**
 * Each phase of a run, in the order of the stage list: where it stands, how long it has
 * taken and how far along it is. Mirrors runPhases() in src/phases.ts.
 */
function runPhases(run) {
  const starts = [run.started_at, run.crawl_started_at, run.build_started_at, run.layout_done_at];
  const current = {
    ingesting: 0,
    crawling: 1,
    building: run.layout_done_at == null ? 2 : 3,
    published: starts.length,
    failed: starts.filter((start) => start != null).length - 1,
  }[run.state];
  const counts = [
    null,
    [run.processed, run.total ?? run.limit],
    null,
    [run.tiles_ready, Math.max(run.tiles_total, 1)],
  ];
  return starts.map((start, i) => {
    const state =
      i < current
        ? 'done'
        : i > current
          ? 'waiting'
          : run.state === 'failed'
            ? 'stopped'
            : 'active';
    const end =
      state === 'active' ? Math.floor(Date.now() / 1000) : (starts[i + 1] ?? run.finished_at);
    const known = state !== 'waiting' && start != null && end != null;
    return { state, seconds: known ? Math.max(end - start, 0) : null, progress: counts[i] };
  });
}
class CrawlProgress extends HTMLElement {
  #socket;
  #retry = 1000;
  #ping;
  #run;
  #tick;

  connectedCallback() {
    this.#connect();
    // The running phase's clock moves between messages.
    this.#tick = setInterval(() => this.#run && this.#stages(this.#run), 1000);
  }

  disconnectedCallback() {
    clearInterval(this.#ping);
    clearInterval(this.#tick);
    this.#socket?.close();
    this.#socket = null;
  }

  #connect() {
    const socket = new WebSocket(
      `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`,
    );
    this.#socket = socket;
    socket.addEventListener('open', () => {
      this.#retry = 1000;
      clearInterval(this.#ping);
      // Answered at the edge without waking the Durable Object.
      this.#ping = setInterval(() => socket.readyState === 1 && socket.send('ping'), 30000);
    });
    socket.addEventListener('message', (event) => {
      if (event.data === 'pong') return;
      const run = JSON.parse(event.data).run;
      if (run) this.#render(run);
    });
    socket.addEventListener('close', () => {
      clearInterval(this.#ping);
      if (this.#socket !== socket) return;
      setTimeout(() => this.isConnected && this.#connect(), this.#retry);
      this.#retry = Math.min(this.#retry * 2, 30000);
    });
  }

  #stages(run) {
    const phases = runPhases(run);
    this.querySelectorAll('[data-stage]').forEach((item, i) => {
      const { state, seconds, progress } = phases[i];
      item.dataset.state = state;
      item.querySelector('.time').textContent = seconds == null ? '—' : span(seconds);
      const bar = item.querySelector('progress');
      const [value, max] =
        state === 'done' ? [1, 1] : state === 'waiting' ? [0, 1] : (progress ?? [null, 1]);
      if (value == null && state === 'active') {
        bar.removeAttribute('value'); // busy, with nothing to count
      } else {
        bar.max = max;
        bar.value = value ?? 0;
      }
    });
  }

  #render(run) {
    this.#run = run;
    this.#stages(run);
    for (const element of this.querySelectorAll('[data-field]')) {
      const field = element.dataset.field;
      if (field === 'started') {
        const started = new Date(run.started_at * 1000).toISOString();
        element.dateTime = started;
        element.textContent = `${started.slice(0, 19).replace('T', ' ')} UTC`;
      } else {
        const value = run[field];
        element.textContent =
          typeof value === 'number'
            ? value.toLocaleString('en-US')
            : (value ?? (field === 'note' ? '' : '—'));
      }
    }
  }
}

customElements.define('crawl-progress', CrawlProgress);
