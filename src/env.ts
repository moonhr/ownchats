export interface Env {
  DB: D1Database;
  /** Chosen on the Deploy to Cloudflare screen. Signs sessions and encrypts stored secrets, so it stays even behind Cloudflare Access. */
  ADMIN_PASSWORD?: string;
  /**
   * The lead webhook's signing secret, if the owner keeps it as a Worker secret
   * rather than entering it in Settings. It wins over the one in Settings.
   */
  LEAD_WEBHOOK_SECRET?: string;
  /**
   * Optional Cloudflare Access sign-in: the team's address (https://<team>.cloudflareaccess.com)
   * and the Access app's audience tag. With both set, the dashboard opens only with Access's
   * signed token and there is no password page. Empty or missing: the password sign-in.
   */
  ACCESS_TEAM?: string;
  ACCESS_AUD?: string;
  /**
   * Optional: the address for everything public (DM links, Meta's webhook, the privacy page), for a
   * copy whose dashboard has an address of its own. Set, it is the remembered address whatever address
   * a page is opened on. Empty or missing: OwnChats remembers the address its pages are opened on.
   */
  PUBLIC_URL?: string;
  /**
   * Optional: the owner's other apps, for the switcher under the name top left. A JSON list, in the
   * order shown, of { "mark": "O", "name": "OwnChats", "line": "Comment to DM", "href": "https://...",
   * "current": true }, with exactly one entry marked current (this copy, which links to "/"). Given as
   * a JSON string or, in wrangler.jsonc "vars", as the list itself. Empty, missing or not valid: the
   * name alone, linking home.
   *
   * Another app's entry may also link a campaign to the same thing there (src/crosslinks.ts), each
   * optional, and a mistake in one drops only that link:
   * - "video": its page for a video, with {video} where the campaign's video id goes, for example
   *   "https://videos.example.com/videos/{video}".
   * - "guide": its page for a guide, with {guide} where the slug goes, and "guideFrom": the starts of
   *   campaign links that are guides, for example ["https://example.com/guides/"]. The slug is the
   *   link's next path segment.
   * A campaign's page then shows "Open in <name> ›", and /dashboard/campaigns/find?video=<id> or
   * ?guide=<slug> finds the campaign for the other apps to link to.
   */
  APP_SWITCHER?: string | unknown[];
  /** Override for the Graph API host, for tests or a proxy. Defaults to https://graph.facebook.com */
  META_GRAPH_BASE?: string;
}
