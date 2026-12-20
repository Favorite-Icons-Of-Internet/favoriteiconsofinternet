/**
 * <icon-map> enhances the server-rendered grid of tile images:
 *
 * - every icon becomes a real link (an image-map <area>) with a popover naming the site;
 * - the popover also shows the site's title, its social preview image, and every icon it
 *   has had with the date each was introduced;
 * - on maps too big to send as HTML, the tiles left out are added as they scroll
 *   into view.
 *
 * <site-search> is the search box: it suggests sites as you type, then centres the chosen
 * one, opens its popover and records it in the URL hash, so the link can be shared.
 *
 * Tiles run in rank order, left to right and top to bottom, as many across as the window
 * is wide. Without JavaScript the top of the map is still a plain grid of images.
 */

const day = (seconds) => new Date(seconds * 1000).toISOString().slice(0, 10);

/** How long a mouse must stay on an icon before the popover opens for it. */
const SWITCH_MS = 150;
/** How long an open popover outlasts the pointer leaving its icon, to let it be reached. */
const LEAVE_MS = 250;

class IconMap extends HTMLElement {
  #grid;
  #icon;
  #cell;
  #tile;
  #count; // tiles on the whole map
  #cols; // tiles across, which follows the window's width
  #tileBase;
  #detailsBase;
  #popover;
  #anchor; // sits over the icon the popover describes
  #shown = null; // the <area> the popover describes
  #dismissed = null; // an <area> the reader just closed the popover on
  #closedAt = null; // where the pointer was when the close button was pressed
  #mouse = false; // whether the pointer last seen over the map was a mouse
  #intent = 0; // timer for the popover's next move or closing
  #showing = 0; // counts openings, so a slow answer for an earlier one is dropped
  #details = new Map(); // details file name → promise of its contents
  #manifest = null;
  #placed = new Map(); // tile number → <img>
  #areas = new WeakMap(); // <img> → promise of its links

  connectedCallback() {
    this.#grid = Number(this.getAttribute('grid')) || 10;
    this.#icon = Number(this.getAttribute('icon')) || 32;
    const border = Number(this.getAttribute('border')) || 0;
    this.#cell = this.#icon + border * 2;
    this.#tile = this.#cell * this.#grid;
    this.#count = Number(this.getAttribute('tiles')) || 0;
    this.#tileBase = this.getAttribute('tile-base') || '/tiles/';
    this.#detailsBase = this.getAttribute('details-base') || '/details/';

    this.#anchor = document.createElement('span');
    this.#anchor.className = 'icon-anchor';
    this.#anchor.hidden = true;
    this.#anchor.style.width = this.#anchor.style.height = `${this.#icon}px`;
    this.append(this.#anchor);

    this.#popover = document.createElement('div');
    this.#popover.className = 'icon-popover';
    this.#popover.popover = 'auto';
    this.append(this.#popover);

    // "load" does not bubble, so listen in the capture phase.
    this.addEventListener('load', (event) => this.#addAreas(event.target), true);
    // The page lists its tiles in order from the first.
    this.querySelectorAll('img[data-tile]').forEach((img, n) => {
      this.#placed.set(n, img);
      if (img.complete && img.naturalWidth) this.#addAreas(img);
    });
    this.#arrange();
    addEventListener('resize', () => this.#arrange());

    this.addEventListener('focusin', (event) => this.#onEnter(event.target, true));
    this.addEventListener('pointerover', (event) => {
      this.#mouse = event.pointerType === 'mouse';
    });
    // Says when the pointer is on an icon, so the styles can show a hand over the tile:
    // not every browser takes the cursor from an image map's own links.
    this.addEventListener('mouseover', (event) =>
      this.classList.toggle('on-icon', event.target instanceof HTMLAreaElement),
    );
    this.addEventListener('mouseover', (event) => {
      // Closing the popover uncovers an icon under the pointer, which some browsers report
      // as the pointer entering it. Nothing opens until the pointer has really moved.
      if (this.#closedAt?.x === event.clientX && this.#closedAt.y === event.clientY) return;
      this.#closedAt = null;
      this.#onEnter(event.target, false);
    });
    this.addEventListener('mouseout', (event) => this.#onLeave(event));
    // The pointer may rest on the popover, to use the links in it.
    this.#popover.addEventListener('mouseover', () => clearTimeout(this.#intent));
    this.#popover.addEventListener('mouseout', (event) => {
      if (this.#popover.contains(event.relatedTarget) || this.#locked()) return;
      if (event.relatedTarget instanceof HTMLAreaElement) return; // its own mouseover decides
      this.#later(() => this.#popover.hidePopover(), LEAVE_MS);
    });
    this.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && this.#shown === document.activeElement)
        this.#dismissed = this.#shown;
    });
    this.#popover.addEventListener('click', (event) => {
      if (!event.target.closest('button')) return;
      event.preventDefault();
      this.#closedAt = { x: event.clientX, y: event.clientY };
      clearTimeout(this.#intent);
      this.#dismissed = this.#shown;
      this.#shown?.focus();
      this.#popover.hidePopover();
    });
    let pointing = false;
    const point = () => {
      if (pointing || !this.#shown) return;
      pointing = true;
      requestAnimationFrame(() => {
        pointing = false;
        this.#point();
      });
    };
    addEventListener('scroll', point, { passive: true });
    addEventListener('resize', point);
    new ResizeObserver(point).observe(this.#popover);
    this.#popover.addEventListener('toggle', (event) => {
      if (event.newState !== 'closed') return;
      this.#shown = null;
      this.#anchor.hidden = true;
    });

    if (this.hasAttribute('manifest')) this.#virtualise();
  }

  // ---- Links ------------------------------------------------------------------------

  /** Builds a tile's links once; later calls wait for the same work. */
  #addAreas(img) {
    if (!(img instanceof HTMLImageElement) || !img.dataset.tile) return Promise.resolve();
    if (!this.#areas.has(img)) this.#areas.set(img, this.#buildAreas(img));
    return this.#areas.get(img);
  }

  async #buildAreas(img) {
    const name = `map-${img.dataset.tile}`;
    img.useMap = `#${name}`;
    let hosts;
    try {
      hosts = await (await fetch(`${this.#tileBase}${img.dataset.tile}.json`)).json();
    } catch {
      img.useMap = '';
      this.#areas.delete(img);
      return;
    }
    const map = document.createElement('map');
    map.name = name;
    hosts.forEach((entry, index) => {
      if (entry === null) return; // an empty cell
      const host = entry;
      const left = (index % this.#grid) * this.#cell + (this.#cell - this.#icon) / 2;
      const top = Math.floor(index / this.#grid) * this.#cell + (this.#cell - this.#icon) / 2;
      const area = document.createElement('area');
      area.shape = 'rect';
      area.coords = `${left},${top},${left + this.#icon},${top + this.#icon}`;
      area.href = host.includes('://') ? host : `https://${host}`;
      area.alt = host.replace(/^www\./, '');
      area.dataset.host = host;
      area.dataset.cell = index;
      area.dataset.left = left;
      area.dataset.top = top;
      map.append(area);
    });
    img.after(map);
  }

  // ---- Popover ----------------------------------------------------------------------

  #locked() {
    // Keyboard focus pins the popover to the focused icon; hovering elsewhere does not move it.
    return (
      this.#shown &&
      this.#shown === document.activeElement &&
      this.#popover.matches(':popover-open')
    );
  }

  #onEnter(area, focused) {
    if (!(area instanceof HTMLAreaElement)) return;
    if (this.#dismissed === area) {
      if (!focused) this.#dismissed = null;
      return;
    }
    if (!focused && this.#locked()) return;
    // Firefox reports the pointer entering the same icon again as it moves across it.
    if (this.#shown === area && this.#popover.matches(':popover-open'))
      return clearTimeout(this.#intent);
    // A mouse may only be crossing this icon, perhaps on its way to the open popover: the
    // popover comes once the pointer has stayed a moment. A tap or the keyboard gets it at once.
    if (!focused && this.#mouse) return this.#later(() => this.#show(area), SWITCH_MS);
    clearTimeout(this.#intent);
    this.#show(area);
  }

  #onLeave(event) {
    if (!(event.target instanceof HTMLAreaElement)) return;
    if (this.#popover.contains(event.relatedTarget) || this.#locked()) return;
    this.#later(() => this.#popover.hidePopover(), LEAVE_MS);
  }

  /** One pending change to the popover at a time; a newer one replaces it. */
  #later(work, ms) {
    clearTimeout(this.#intent);
    this.#intent = setTimeout(() => {
      if (!this.#locked()) work();
    }, ms);
  }

  #show(area) {
    const img = this.querySelector(`img[usemap="#${area.parentNode.name}"]`);
    if (!img) return;
    const left = Number(area.dataset.left);
    const top = Number(area.dataset.top);

    const sprite = document.createElement('span');
    sprite.className = 'sprite';
    const scale = 16 / this.#icon;
    sprite.style.background = `url("${img.currentSrc || img.src}") ${-left * scale}px ${-top * scale}px / ${this.#tile * scale}px auto no-repeat`;
    const name = this.#link(area, 'name');
    name.textContent = name.title = area.alt;
    const close = document.createElement('button');
    close.className = 'close';
    close.setAttribute('aria-label', 'Close');
    close.textContent = '×';
    const current = document.createElement('div');
    current.className = 'current';
    current.append(sprite, name);

    // A small triangle from the popover to the icon; #point() says which side it is on.
    const pointer = document.createElement('span');
    pointer.className = 'pointer';
    this.#popover.replaceChildren(pointer, close, current);
    this.#shown = area;
    this.#moveAnchor(area);
    this.#anchor.hidden = false;
    this.#popover.showPopover();
    this.#point();
    this.#showDetails(area, img, ++this.#showing);
  }

  /**
   * A link to the icon's site, for a part of the popover. The icon itself is the link a
   * keyboard reaches, so these stay out of the tab order.
   */
  #link(area, className) {
    const link = document.createElement('a');
    link.className = className;
    link.href = area.href;
    link.tabIndex = -1;
    return link;
  }

  /** The popover is placed by CSS anchor positioning, against this marker over the icon. */
  #moveAnchor(area) {
    const img = this.querySelector(`img[usemap="#${area.parentNode.name}"]`);
    if (!img) return;
    this.#anchor.style.left = `${img.offsetLeft + Number(area.dataset.left)}px`;
    this.#anchor.style.top = `${img.offsetTop + Number(area.dataset.top)}px`;
  }

  /**
   * Records which side of the icon the popover ended up on, so the pointer can be drawn
   * between them. CSS chooses the side (below, else above, else beside) and may change it
   * as the page scrolls or the popover grows.
   */
  #point() {
    if (!this.#popover.matches(':popover-open')) return;
    const popover = this.#popover.getBoundingClientRect();
    const icon = this.#anchor.getBoundingClientRect();
    this.#popover.dataset.side =
      popover.top >= icon.bottom
        ? 'below'
        : popover.bottom <= icon.top
          ? 'above'
          : popover.left >= icon.right
            ? 'right'
            : 'left';
  }

  /**
   * Adds the site's title, preview image and icon history once the pointer has settled.
   * They come from one static file per tile, fetched the first time one of its icons is
   * opened.
   */
  async #showDetails(area, img, ticket) {
    const file = img.dataset.details;
    if (!file) return;
    // A short pause, so sweeping the pointer across the map does not fetch every tile's file.
    if (!this.#details.has(file)) await new Promise((resolve) => setTimeout(resolve, 250));
    if (ticket !== this.#showing) return;
    if (!this.#details.has(file)) {
      this.#details.set(
        file,
        fetch(`${this.#detailsBase}${file}.json`)
          .then((response) => (response.ok ? response.json() : []))
          .catch(() => []),
      );
    }
    const cell = (await this.#details.get(file))[Number(area.dataset.cell)];
    const site = cell && {
      title: cell[0],
      preview: cell[1],
      history: cell[2].map(([icon, first, last]) => ({
        icon,
        first_seen: first,
        last_seen: last,
        current: last === null,
      })),
    };
    // Only the newest opening fills the popover, or its details would be added twice.
    if (ticket !== this.#showing || !site) return;

    if (site.title) {
      const title = this.#link(area, 'title');
      title.textContent = title.title = site.title;
      this.#popover.append(title);
    }
    if (site.preview) {
      // Shown straight from the site: only the URL is stored. No referrer is sent.
      const preview = document.createElement('img');
      preview.className = 'preview';
      preview.alt = '';
      preview.referrerPolicy = 'no-referrer';
      // The picture says nothing the name beside it does not, so it is a link for pointers only.
      const link = this.#link(area, 'preview-link');
      link.setAttribute('aria-hidden', 'true');
      preview.addEventListener('error', () => link.remove());
      preview.src = site.preview;
      link.append(preview);
      this.#popover.append(link);
    }
    if (site.history.length > 0) {
      const list = document.createElement('ol');
      list.setAttribute('aria-label', `Icons ${area.alt} has used, oldest first`);
      for (const entry of site.history) {
        const item = document.createElement('li');
        if (entry.current) item.setAttribute('aria-current', 'true');
        const img = document.createElement('img');
        img.src = `/icons/${entry.icon}.png`;
        img.width = img.height = 32;
        img.alt = entry.current ? 'Current icon' : 'Earlier icon';
        const introduced = document.createElement('time');
        introduced.dateTime = day(entry.first_seen);
        introduced.textContent = day(entry.first_seen);
        item.title = entry.current
          ? `Introduced ${day(entry.first_seen)}, still in use`
          : `Introduced ${day(entry.first_seen)}, last seen ${day(entry.last_seen)}`;
        item.append(img, introduced);
        list.append(item);
      }
      this.#popover.append(list);
    }
  }

  // ---- Tiles beyond the server-rendered centre --------------------------------------

  async #virtualise() {
    try {
      this.#manifest = (await (await fetch(this.getAttribute('manifest'))).json()).tiles;
    } catch {
      return;
    }
    let queued = false;
    const update = () => {
      queued = false;
      this.#fill();
    };
    addEventListener(
      'scroll',
      () => {
        if (!queued) {
          queued = true;
          requestAnimationFrame(update);
        }
      },
      { passive: true },
    );
    addEventListener('resize', update);
    this.#fill();
  }

  /**
   * Gives every tile its place for the current window width. Tiles sent with the page
   * already flow into these places by themselves; tiles added later need to be told, and
   * the map needs its full height so the page can be scrolled to them.
   */
  #arrange() {
    const cols = Math.max(1, Math.round(this.clientWidth / this.#tile));
    if (cols === this.#cols) return;
    this.#cols = cols;
    this.style.minHeight = `${Math.ceil(this.#count / cols) * this.#tile}px`;
    for (const [n, img] of this.#placed) img.style.gridArea = this.#gridArea(n);
    if (this.#shown) {
      // The icon being shown has moved with its tile: follow it.
      this.#moveAnchor(this.#shown);
      this.#anchor.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    }
    if (this.#manifest) this.#fill();
  }

  #fill() {
    const rect = this.getBoundingClientRect();
    const margin = this.#tile; // one tile beyond each edge of the window
    const rows = Math.ceil(this.#count / this.#cols);
    // Grid lines (0-based, from the map's top-left) within a tile of the window
    const first = (edge) => Math.max(Math.floor((-edge - margin) / this.#tile), 0);
    const last = (edge, size, count) =>
      Math.min(Math.floor((-edge + size + margin) / this.#tile), count - 1);
    const fragment = document.createDocumentFragment();
    for (let y = first(rect.top); y <= last(rect.top, innerHeight, rows); y++) {
      for (let x = first(rect.left); x <= last(rect.left, innerWidth, this.#cols); x++) {
        const n = y * this.#cols + x;
        if (this.#placed.has(n)) continue;
        const tile = this.#manifest[n];
        if (tile) fragment.append(this.#createTile(n, tile[0], tile[1]));
      }
    }
    this.append(fragment);
  }

  #gridArea(n) {
    return `${Math.floor(n / this.#cols) + 1}/${(n % this.#cols) + 1}`;
  }

  #createTile(n, sig, details) {
    const img = document.createElement('img');
    img.dataset.tile = sig;
    img.dataset.details = details;
    img.width = img.height = this.#tile;
    img.alt = '';
    img.style.gridArea = this.#gridArea(n);
    img.src = `${this.#tileBase}${sig}.avif`;
    this.#placed.set(n, img);
    return img;
  }

  // ---- Going to a site --------------------------------------------------------------

  /**
   * Brings a site as near the centre of the screen as the map's edges allow, and opens its
   * popover. `result` comes from /api/search.
   * Returns false if the site is not where the search said (the map has since changed).
   */
  async show(result) {
    if (!(result.idx >= 0 && result.idx < this.#count)) return false;
    let img = this.#placed.get(result.idx);
    if (!img) {
      img = this.#createTile(result.idx, result.sig, result.dsig);
      this.append(img);
    }
    await this.#addAreas(img);
    const area = [...(img.nextElementSibling?.children ?? [])].find(
      (a) => a.dataset.host === result.host,
    );
    if (!area) return false;
    const rect = img.getBoundingClientRect();
    const centre = this.#icon / 2;
    scrollTo({
      left: scrollX + rect.left + Number(area.dataset.left) + centre - innerWidth / 2,
      top: scrollY + rect.top + Number(area.dataset.top) + centre - innerHeight / 2,
      behavior: 'instant',
    });
    this.#dismissed = null;
    // Focus pins the popover, exactly as if the reader had tabbed to the icon.
    area.focus({ preventScroll: true });
    if (this.#shown !== area) this.#show(area);
    return true;
  }
}

customElements.define('icon-map', IconMap);

class SiteSearch extends HTMLElement {
  #input;
  #options;
  #status;
  #results = [];
  #latest = 0;
  #timer;
  /** False from an Enter keypress until a submit or a picked suggestion answers it. */
  #answered = true;

  connectedCallback() {
    this.#input = this.querySelector('input');
    this.#options = this.querySelector('datalist');
    this.#status = this.querySelector('output');
    this.hidden = false;

    this.#input.addEventListener('input', (event) => {
      this.#answered = true;
      if (this.#input.value === '') this.#forget();
      // Picking a suggestion fires "input" without a typed character.
      const picked = this.#results.find((result) => result.domain === this.#input.value);
      if (picked && event.inputType !== 'insertText') return this.#go(picked);
      clearTimeout(this.#timer);
      this.#timer = setTimeout(() => this.#suggest(), 150);
    });
    this.querySelector('form').addEventListener('submit', (event) => {
      event.preventDefault();
      this.#submit();
    });
    // Safari swallows Enter while its list of suggestions is open: nothing is picked and
    // the form is not submitted. If Enter led to neither, search for what was typed.
    this.#input.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || event.isComposing) return;
      this.#answered = false;
      setTimeout(() => this.#answered || this.#submit(), 50);
    });
    addEventListener('hashchange', () => this.#fromHash());
    customElements.whenDefined('icon-map').then(() => this.#fromHash());
  }

  async #submit() {
    this.#answered = true;
    clearTimeout(this.#timer);
    const results = await this.#search(this.#input.value);
    if (results.length > 0) this.#go(results[0]);
    else this.#status.value = `No site matching ${this.#input.value} is on the map.`;
  }

  async #search(text) {
    const query = text.trim().toLowerCase();
    if (!query) return [];
    try {
      const response = await fetch(
        `/api/search?q=${encodeURIComponent(query)}&crawl=${this.getAttribute('crawl') ?? ''}`,
      );
      return response.ok ? await response.json() : [];
    } catch {
      return [];
    }
  }

  async #suggest() {
    const ticket = ++this.#latest;
    const results = await this.#search(this.#input.value);
    if (ticket !== this.#latest) return; // a newer keystroke is already being answered
    this.#results = results;
    this.#options.replaceChildren(
      ...results.map((result) =>
        Object.assign(document.createElement('option'), { value: result.domain }),
      ),
    );
  }

  async #go(result) {
    this.#latest++;
    this.#input.value = result.domain;
    this.#options.replaceChildren();
    const shown = await document.querySelector('icon-map')?.show(result);
    this.#status.value = shown
      ? `Showing ${result.domain}.`
      : `${result.domain} could not be shown.`;
    if (shown && decodeURIComponent(location.hash.slice(1)) !== result.domain) {
      history.replaceState(null, '', `#${encodeURIComponent(result.domain)}`);
    }
  }

  /** The box was emptied: the address no longer names a site. */
  #forget() {
    this.#status.value = '';
    history.scrollRestoration = 'auto';
    if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  }

  /** A link such as /#example.com opens on that site with the box filled in. */
  async #fromHash() {
    const domain = decodeURIComponent(location.hash.slice(1)).trim().toLowerCase();
    // The address says where to scroll; on a reload the browser would otherwise put the
    // page back where it was, after we have moved it to the site.
    history.scrollRestoration = domain ? 'manual' : 'auto';
    if (!domain || domain === this.#input.value) return;
    this.#input.value = domain;
    const match = (await this.#search(domain)).find((result) => result.domain === domain);
    if (match) this.#go(match);
    else this.#status.value = `${domain} is not on the map.`;
  }
}

customElements.define('site-search', SiteSearch);
