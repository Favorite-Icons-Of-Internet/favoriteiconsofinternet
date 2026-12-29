// The admin pages are rendered on the server. This script sends the changes their forms describe to
// the admin API, then reloads (or moves on), so the server renders the new state. The one thing it
// loads is more users for a picker, when there are more than the page was rendered with.
// It builds no markup (options are made with textContent) and reads nothing from the page's address.
(() => {
  const API = document.body.dataset.api;
  const FLASH_KEY = 'startupapi-admin-flash';

  function showToast(message) {
    const toast = document.getElementById('toast');
    toast.textContent = message;
    toast.classList.add('shown');
    setTimeout(() => toast.classList.remove('shown'), 3000);
  }

  // Shown after the page that follows a change has loaded.
  function leave(message, next) {
    try {
      sessionStorage.setItem(FLASH_KEY, message);
    } catch {
      // Storage is unavailable: the change still happened, only the note is lost.
    }
    if (next) window.location.assign(next);
    else window.location.reload();
  }

  function send(method, path, body) {
    return fetch(API + path, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  /** The form's named fields as a JSON body; `data-number` fields are sent as numbers. */
  function formBody(form) {
    const body = {};
    let any = false;
    for (const field of form.querySelectorAll('[name]')) {
      if (field.disabled) continue;
      body[field.name] = 'number' in field.dataset ? Number(field.value) : field.value;
      any = true;
    }
    return any ? body : undefined;
  }

  async function submitApiForm(form) {
    if (form.dataset.confirm && !confirm(form.dataset.confirm)) return;
    const res = await send(form.dataset.method, form.dataset.path, formBody(form));
    if (!res.ok) return showToast(form.dataset.failure);
    let next = form.dataset.next;
    if (form.dataset.nextFromId) {
      const { id } = await res.json();
      next = form.dataset.nextFromId + encodeURIComponent(id);
    }
    leave(form.dataset.success, next);
  }

  /** Feature overrides: one request for each box that no longer matches the stored override. */
  async function submitFeaturesForm(form) {
    const changes = [...form.querySelectorAll('input[name="feature"]:not(:disabled)')].filter(
      (box) => box.checked !== (box.dataset.override === '1'),
    );
    const results = await Promise.all(
      changes.map((box) => send(box.checked ? 'PUT' : 'DELETE', `${form.dataset.path}/${encodeURIComponent(box.value)}`)),
    );
    leave(results.every((res) => res.ok) ? form.dataset.success : form.dataset.failure);
  }

  // User pickers: the list the server rendered holds the newest users. Typing searches all of them
  // through the admin API, and "Load more" fetches the next part of a long result.
  const PICKER_PAGE = 50;
  for (const picker of document.querySelectorAll('[data-user-picker]')) {
    const search = picker.querySelector('[data-picker-search]');
    const select = picker.querySelector('select');
    const status = picker.querySelector('[data-picker-status]');
    const moreButton = picker.querySelector('[data-picker-more]');
    let latest = 0;
    // What the server rendered counts: "Load more" continues after it.
    let loaded = select.options.length - 1;
    let timer;

    function addOptions(users) {
      for (const user of users) {
        if ([...select.options].some((option) => option.value === user.id)) continue;
        const option = document.createElement('option');
        option.value = user.id;
        option.textContent = `${user.name || user.id} (${user.email || 'no email'})`;
        select.append(option);
      }
    }

    async function load(offset) {
      const request = ++latest;
      const query = search.value.trim();
      const params = new URLSearchParams({ offset: String(offset), limit: String(PICKER_PAGE) });
      if (query) params.set('q', query);
      let users;
      let more;
      try {
        const res = await fetch(`${API}users?${params}`);
        if (!res.ok) throw new Error('failed');
        users = await res.json();
        more = res.headers.get('X-Has-More') === 'true';
      } catch {
        if (request === latest) status.textContent = 'The search failed. Try again.';
        return;
      }
      // A slower, older answer must not replace a newer one.
      if (request !== latest) return;
      if (offset === 0) {
        // Keep the empty choice and whoever is already picked.
        for (const option of [...select.options]) {
          if (option.value && !option.selected) option.remove();
        }
        loaded = 0;
      }
      addOptions(users);
      loaded += users.length;
      moreButton.hidden = !more;
      if (loaded === 0) status.textContent = 'No users match.';
      else if (more) status.textContent = `The first ${loaded} ${query ? 'matches' : 'users'}. Search further or load more.`;
      else status.textContent = query ? `${loaded} ${loaded === 1 ? 'match' : 'matches'}.` : '';
    }

    search.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(() => load(0), 250);
    });
    // Enter in the search box searches; it must not send the form around it.
    search.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      clearTimeout(timer);
      load(0);
    });
    moreButton.addEventListener('click', () => load(loaded));
    // The server says whether its list was everything; if not, offer the rest.
    if (status.textContent) moreButton.hidden = false;
  }

  let busy = false;
  document.addEventListener('submit', async (event) => {
    const form = event.target;
    const isApi = form.classList.contains('api-form');
    const isFeatures = form.classList.contains('features-form');
    if (!isApi && !isFeatures) return;
    event.preventDefault();
    if (busy) return;
    busy = true;
    try {
      await (isApi ? submitApiForm(form) : submitFeaturesForm(form));
    } catch {
      showToast(form.dataset.failure);
    } finally {
      busy = false;
    }
  });

  document.addEventListener('click', (event) => {
    const opener = event.target.closest('[data-opens]');
    if (opener) return document.getElementById(opener.dataset.opens).showModal();
    const closer = event.target.closest('[data-closes]');
    if (closer) return document.getElementById(closer.dataset.closes).close();
    // A click on the backdrop closes the dialog.
    if (event.target instanceof HTMLDialogElement) {
      const rect = event.target.getBoundingClientRect();
      const inside = rect.top <= event.clientY && event.clientY <= rect.bottom && rect.left <= event.clientX && event.clientX <= rect.right;
      if (!inside) event.target.close();
    }
  });

  // Dates are sent in UTC; show them in the admin's own time zone.
  for (const time of document.querySelectorAll('time[datetime]')) {
    const when = new Date(time.dateTime);
    if (Number.isNaN(when.getTime())) continue;
    time.textContent = time.dataset.format === 'datetime' ? when.toLocaleString() : when.toLocaleDateString();
  }

  let flash = null;
  try {
    flash = sessionStorage.getItem(FLASH_KEY);
    sessionStorage.removeItem(FLASH_KEY);
  } catch {
    // No storage, no note.
  }
  if (flash) showToast(flash);
})();
