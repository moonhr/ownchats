import type { Ctx } from "./context";
import { randomToken } from "./crypto";
import { signedHeaders } from "./leadwebhook";
import { DAY, MINUTE, SECOND } from "./time";

/**
 * The signup check, off unless the owner sets it up in Settings: someone who signs up
 * with their email on the page a DM link led to isn't asked for it again in the DM.
 * The link they open carries a random code in `oc_ref`, the optional email ask waits,
 * and before it goes out OwnChats asks the owner's check address whether that code
 * signed up. The request and the answer are in docs/lead-webhook.md.
 */

/** The query parameter that carries the code to the page. */
export const SIGNUP_PARAM = "oc_ref";
export const SIGNUP_WAIT = { default: 10, min: 1, max: 60 } as const;
/** Anything slower counts as "not signed up", and the ask goes out. */
export const SIGNUP_TIMEOUT = 3 * SECOND;
/** A wait that would cross the end of Meta's 24-hour window ends this long before it, so the Cron still gets there in time. */
export const WINDOW_MARGIN = 5 * MINUTE;

export interface SignupCheck {
  url: string;
  /** The lead webhook's signing secret: the check is signed the same way. */
  secret: string;
  waitMs: number;
  /** Switched on at this time: only people whose conversation started since are covered. */
  since: number;
}

/** The check as set now, or null while it is off: no address, or no signing secret. */
export function signupCheck(ctx: Ctx): SignupCheck | null {
  const url = ctx.settings.signup_check_url;
  const secret = ctx.env.LEAD_WEBHOOK_SECRET || ctx.settings.lead_webhook_secret;
  const since = Number(ctx.settings.signup_check_since);
  if (!url || !secret || !since) return null;
  return { url, secret, waitMs: signupWait(ctx.settings.signup_check_wait) * MINUTE, since };
}

/** The wait in whole minutes, from what is stored or typed: the default when empty or unreadable, kept within bounds. */
export function signupWait(value: string | undefined): number {
  const n = Math.round(Number(value || SIGNUP_WAIT.default));
  return Number.isFinite(n) ? Math.min(SIGNUP_WAIT.max, Math.max(SIGNUP_WAIT.min, n)) : SIGNUP_WAIT.default;
}

/**
 * The code for the link this conversation is opening, made on the first such open and
 * the same afterwards; or null, and the link goes where it always did. A code goes
 * only while a signup can still matter: the optional email ask follows this open or is
 * waiting after it, or the one check after the ask is still to come.
 */
export async function signupRef(ctx: Ctx, conversationId: number): Promise<string | null> {
  const config = signupCheck(ctx);
  if (!config) return null;
  const row = await ctx.db
    .prepare(
      `UPDATE conversations SET signup_ref = COALESCE(signup_ref, ?1)
       WHERE id = ?2 AND created_at >= ?3 AND (signup_ask_at IS NOT NULL OR signup_recheck_at IS NOT NULL
         OR (state = 'awaiting_open' AND last_inbound_at > ?4 AND EXISTS (SELECT 1 FROM campaigns k
           WHERE k.id = conversations.campaign_id AND k.active = 1 AND k.email_mode = 'optional' AND k.optional_prompt <> '')))
       RETURNING signup_ref`,
    )
    // 18 random bytes: 24 characters of the URL-safe alphabet.
    .bind(randomToken(18), conversationId, config.since, ctx.now() - DAY + WINDOW_MARGIN)
    .first<{ signup_ref: string }>();
  return row?.signup_ref ?? null;
}

/** The destination with the code added, the rest of its address as it was. */
export function withSignupRef(destination: string, ref: string): string {
  let url: URL;
  try {
    url = new URL(destination);
  } catch {
    return destination;
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.searchParams.has(SIGNUP_PARAM)) return destination;
  // Appended as text: rewriting through searchParams would re-encode the owner's own parameters.
  const added = `${SIGNUP_PARAM}=${ref}`;
  url.search = url.search ? `${url.search.slice(1)}&${added}` : added;
  return url.href;
}

/** What the check address said. `problem`: no clear answer, which counts as not signed up. */
export type SignupAnswer = { signedUp: true; at: number | null } | { signedUp: false; problem?: string };

/** Asks the check address whether this code signed up: one signed request, never retried. */
export async function askSignup(ctx: Ctx, config: SignupCheck, ref: string): Promise<SignupAnswer> {
  if (!ctx.budget.take()) return { signedUp: false, problem: "too many requests in one run" };
  const body = JSON.stringify({ event: "signup.check", ref });
  try {
    const res = await ctx.fetch(config.url, {
      method: "POST",
      headers: await signedHeaders(config.secret, "signup.check", crypto.randomUUID(), body, ctx.now()),
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(SIGNUP_TIMEOUT),
    });
    if (res.status !== 200) {
      await res.body?.cancel();
      return { signedUp: false, problem: `HTTP ${res.status}` };
    }
    const answer = (await res.json().catch(() => null)) as { signed_up?: unknown; signed_up_at?: unknown } | null;
    if (answer?.signed_up === false) return { signedUp: false };
    if (answer?.signed_up !== true) return { signedUp: false, problem: "unclear answer" };
    const at = typeof answer.signed_up_at === "string" ? Date.parse(answer.signed_up_at) : NaN;
    return { signedUp: true, at: Number.isNaN(at) ? null : at };
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    // The error's own words could quote the address; the log needs only what happened.
    return { signedUp: false, problem: name === "TimeoutError" || name === "AbortError" ? `timed out after ${SIGNUP_TIMEOUT / SECOND} seconds` : "could not connect" };
  }
}
