import type { Ctx } from "./context";
import { safeEqual } from "./crypto";
import { html, page, type Html } from "./pages/html";

/**
 * The owner's own browsers. A link button in a DM carries the same /go/ link for
 * the sender and the recipient, and nothing about a tap says which of them made it,
 * so the owner marks a browser instead: opening the secret link from Settings sets a
 * cookie there, and /go/ links opened with it count nothing (see followLink).
 */

const COOKIE = "ownchats_own_device";
/** The longest a browser is likely to keep a cookie (Chrome caps it at 400 days). */
const KEPT_FOR = 400 * 24 * 60 * 60;

const cookie = (value: string, maxAge: number): string => `${COOKIE}=${value}; Path=/go; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;

/** The Set-Cookie that marks a browser, or keeps it marked. */
export const ownDeviceCookie = (token: string): string => cookie(token, KEPT_FOR);

/** The secret link that marks the browser opening it. Under /go/, which already opens without a sign-in. */
export const ownDeviceUrl = (ctx: Ctx, token: string): string => `${ctx.settings.base_url ?? ""}/go/mine/${token}`;

/** Whether the request comes from a browser marked with the current link. */
export function isOwnDevice(ctx: Ctx, request: Request): boolean {
  const token = ctx.settings.own_device_token;
  if (!token) return false;
  return (request.headers.get("cookie") ?? "").split(";").some((part) => safeEqual(part.trim(), `${COOKIE}=${token}`));
}

function answer(title: string, body: Html, status = 200, setCookie?: string): Response {
  const res = page(title, body);
  if (setCookie) res.headers.set("set-cookie", setCookie);
  return new Response(res.body, { status, headers: res.headers });
}

/**
 * /go/mine/<token>: opening it marks this browser; the button on the page removes
 * the mark. A link that was replaced or turned off does neither.
 */
export async function ownDeviceRoute(ctx: Ctx, request: Request, token: string): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") {
    return new Response("Method not allowed", { status: 405, headers: { allow: "GET, POST" } });
  }
  const current = ctx.settings.own_device_token;
  if (!current || !safeEqual(token, current)) {
    return answer(
      "Link not found",
      html`<h1>This link doesn't work anymore</h1><p>Copy the current one from Settings, Your own devices.</p>`,
      404,
    );
  }
  if (request.method === "POST") {
    return answer(
      "Mark removed",
      html`<h1>Mark removed</h1><p>Links you open in this browser count again.</p><p><a href="/go/mine/${current}">Mark it again</a></p>`,
      200,
      cookie("", 0),
    );
  }
  return answer(
    "Marked as yours",
    html`<h1>This browser is marked as yours</h1>
      <p>Campaign links you open here still lead to the real page. They don't count as a click and send nobody an email ask.</p>
      <p class="hint">The mark covers this browser only. Opening a campaign link renews it. Clearing the browser's data removes it: open this link again.</p>
      <form method="post" action="/go/mine/${current}"><p><button class="secondary">Remove the mark</button></p></form>`,
    200,
    ownDeviceCookie(current),
  );
}
