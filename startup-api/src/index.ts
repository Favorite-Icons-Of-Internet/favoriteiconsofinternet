/**
 * Worker entrypoint: StartupAPI Cloudflare configured for Favorite Icons of Internet.
 * Secrets (SESSION_SECRET, ORIGIN_SECRET) are set on the Worker; variables (ADMIN_IDS)
 * are in wrangler.jsonc.
 */
import { createStartupAPI } from '@startup-api/cloudflare';

// A preview of this Worker is https://<name>.favoriteiconsofinternet.com, and the app's preview
// of the same branch has the same name.
const PREVIEW_HOST = /^([a-z0-9-]+)\.favoriteiconsofinternet\.com$/;

const api = createStartupAPI({
  // In production the app is the ORIGIN service binding, and the request keeps its address.
  // A preview has no binding (one could only reach the deployed app): it fetches the app's
  // preview of the same branch. Only that exact address is built, from the preview's own name.
  origin: ({ url, env }) => {
    const appPreviews = (env as { APP_PREVIEWS?: string }).APP_PREVIEWS;
    if (!appPreviews) return url.origin;
    const match = PREVIEW_HOST.exec(url.hostname);
    return match ? `https://${match[1]}${appPreviews}` : null;
  },

  // Bluesky / AT Protocol login only: it needs no client id or secret
  providers: {
    atproto: { clientName: 'Favorite Icons of Internet' },
  },

  // The site is public. Only the admin pages need a signed-in user; the app then checks
  // that the user is one of ADMIN_IDS. Everything else is passed straight through, with
  // no session lookup and nothing added to the page.
  accessPolicy: {
    rules: [
      { pattern: '/admin', requirement: { mode: 'authenticated' } },
      // Form posts get a 403 rather than a redirect to the login page
      { pattern: '/admin/*', requirement: { mode: 'authenticated' }, on_unauthorized: 'forbidden' },
    ],
    default: { mode: 'bypass' },
    default_on_unauthorized: 'login',
  },
});

export default api.default;
export const { UserDO, AccountDO, SystemDO, CredentialDO } = api;
