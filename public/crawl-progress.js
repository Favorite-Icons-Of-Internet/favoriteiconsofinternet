/**
 * <crawl-progress> keeps the server-rendered run summary inside it up to date over a
 * WebSocket. Without JavaScript the summary simply stays as rendered.
 */
class CrawlProgress extends HTMLElement {
  #socket;
  #retry = 1000;
  #ping;

  connectedCallback() {
    this.#connect();
  }

  disconnectedCallback() {
    clearInterval(this.#ping);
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

  #render(run) {
    for (const element of this.querySelectorAll('[data-field]')) {
      const field = element.dataset.field;
      if (field === 'progress') {
        element.max = run.total ?? run.limit;
        element.value = run.processed;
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
