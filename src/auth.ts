import type { Ctx } from "./context";
import { safeEqual, sha256Hex, signValue, verifySigned } from "./crypto";
import { html, page, redirect } from "./pages/html";
import { DAY, MINUTE } from "./time";

const COOKIE = "ownchats_session";
const SESSION_LENGTH = 30 * DAY;
const MAX_FAILURES = 10;
const FAILURE_WINDOW = 15 * MINUTE;

function cookieValue(request: Request, name: string): string | null {
  const header = request.headers.get("cookie") ?? "";
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return null;
}

/** True if the request carries a valid admin session. */
export async function isAdmin(ctx: Ctx, request: Request): Promise<boolean> {
  const password = ctx.env.ADMIN_PASSWORD;
  const cookie = cookieValue(request, COOKIE);
  if (!password || !cookie) return false;
  const value = await verifySigned(password, cookie);
  return value !== null && Number(value) > ctx.now();
}

/** Same-origin check for form posts, on top of the SameSite=Lax cookie. */
export function sameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  return !origin || origin === new URL(request.url).origin;
}

export function loginPage(message = "", next = "/dashboard"): Response {
  return page(
    "OwnChats 로그인",
    html`<h1>로그인</h1>
      ${message ? html`<div class="card errors">${message}</div>` : ""}
      <form method="post" action="/login" class="card">
        <input type="hidden" name="next" value="${next}">
        <label for="password">관리자 비밀번호</label>
        <input id="password" name="password" type="password" autocomplete="current-password" required autofocus>
        <p class="hint">배포할 때 정한 ADMIN_PASSWORD예요.</p>
        <p class="row"><button class="primary">로그인</button></p>
      </form>`,
  );
}

export function noPasswordPage(): Response {
  return page(
    "관리자 비밀번호가 필요해요",
    html`<h1>먼저 관리자 비밀번호를 설정하세요</h1>
      <div class="card notice">
        <p>아직 관리자 비밀번호가 없어서 아무도 로그인할 수 없어요.</p>
        <ol>
          <li>Cloudflare 대시보드에서 <b>Workers &amp; Pages</b> → 이 Worker를 여세요.</li>
          <li><b>Settings</b> → <b>Variables and Secrets</b>에서 <code>ADMIN_PASSWORD</code>라는 시크릿을 추가하세요. 비밀번호 관리자에 보관할 긴 비밀번호를 쓰세요.</li>
          <li>배포한 뒤 이 페이지를 새로고침하세요.</li>
        </ol>
      </div>`,
  );
}

function clientIp(request: Request): string {
  return request.headers.get("cf-connecting-ip") ?? "unknown";
}

export async function handleLogin(ctx: Ctx, request: Request): Promise<Response> {
  const password = ctx.env.ADMIN_PASSWORD;
  if (!password) return noPasswordPage();
  const form = await request.formData();
  const next = String(form.get("next") ?? "/dashboard");
  const safeNext = next.startsWith("/") && !next.startsWith("//") ? next : "/dashboard";
  const ip = clientIp(request);
  const failures = await ctx.db
    .prepare("SELECT COUNT(*) AS n FROM login_attempts WHERE ip = ? AND at > ?")
    .bind(ip, ctx.now() - FAILURE_WINDOW)
    .first<{ n: number }>();
  if ((failures?.n ?? 0) >= MAX_FAILURES) {
    return new Response("비밀번호를 너무 많이 틀렸어요. 15분 뒤 다시 시도하세요.", { status: 429 });
  }
  if (!safeEqual(String(form.get("password") ?? ""), password)) {
    await ctx.db.prepare("INSERT INTO login_attempts (ip, at) VALUES (?, ?)").bind(ip, ctx.now()).run();
    const res = loginPage("비밀번호가 맞지 않아요.", safeNext);
    return new Response(res.body, { status: 401, headers: res.headers });
  }
  const session = await signValue(password, String(ctx.now() + SESSION_LENGTH));
  return redirect(safeNext, {
    "set-cookie": `${COOKIE}=${encodeURIComponent(session)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_LENGTH / 1000}`,
  });
}

/** Clears the password session cookie. */
export const SIGN_OUT_COOKIE = `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;

export function handleLogout(): Response {
  return redirect("/login", { "set-cookie": SIGN_OUT_COOKIE });
}

/**
 * Bearer tokens for /api, each stored as a SHA-256 hash. The read token reads; the
 * write token (`ocw_...`) creates campaigns, checks captions, looks for a new post and sends test leads, and reads nothing.
 * Two tokens, so a tool that only reads can never change what DMs go out, and the
 * agent that sets up campaigns never holds a token that reads leads.
 */
export async function apiAuthorized(ctx: Ctx, request: Request, scope: "read" | "write" = "read"): Promise<boolean> {
  const stored = scope === "write" ? ctx.settings.api_write_token_hash : ctx.settings.api_token_hash;
  const header = request.headers.get("authorization") ?? "";
  if (!stored || !header.startsWith("Bearer ")) return false;
  return safeEqual(await sha256Hex(header.slice(7).trim()), stored);
}
