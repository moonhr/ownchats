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
      "링크를 찾을 수 없어요",
      html`<h1>더 이상 작동하지 않는 링크예요</h1><p>설정 → 내 기기에서 현재 링크를 복사하세요.</p>`,
      404,
    );
  }
  if (request.method === "POST") {
    return answer(
      "표시 해제됨",
      html`<h1>표시를 해제했어요</h1><p>이 브라우저에서 여는 링크가 다시 집계돼요.</p><p><a href="/go/mine/${current}">다시 표시하기</a></p>`,
      200,
      cookie("", 0),
    );
  }
  return answer(
    "내 기기로 표시됨",
    html`<h1>이 브라우저를 내 기기로 표시했어요</h1>
      <p>여기서 여는 캠페인 링크도 실제 페이지로 가지만, 클릭으로 집계되지 않고 이메일 요청도 보내지 않아요.</p>
      <p class="hint">이 브라우저에만 적용돼요. 캠페인 링크를 열면 갱신되고, 브라우저 데이터를 지우면 사라지니 그때는 이 링크를 다시 여세요.</p>
      <form method="post" action="/go/mine/${current}"><p><button class="secondary">표시 해제</button></p></form>`,
    200,
    ownDeviceCookie(current),
  );
}
