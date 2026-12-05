import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { OPEN_PAYLOAD_PREFIX } from "../src/campaigns";
import { hmacSha256Hex } from "../src/crypto";
import type { OutMessage } from "../src/meta/client";
import { saveSettings } from "../src/settings";
import { signupWait, withSignupRef } from "../src/signupcheck";
import { campaignCounts } from "../src/stats";
import { DAY, HOUR, MINUTE, SECOND } from "../src/time";
import { BASE, FAN, FAN2, OTHER_POST, setupWorld, WEBHOOK_SECRET } from "./helpers";

type World = Awaited<ReturnType<typeof setupWorld>>;
let w: World;

beforeEach(async () => {
  w = await setupWorld();
});

const CHECK = "https://signups.example.net/ownchats/signup-check";
const BROWSER = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 400.0.0.27.92";
const ASK = /Reply with your email/;

const yes = (at: number) => ({ status: 200, body: JSON.stringify({ signed_up: true, signed_up_at: new Date(at).toISOString() }) });
const no = { status: 200, body: JSON.stringify({ signed_up: false }) };

/** Switches the check on, as saving Settings would, with the lead webhook's secret. */
async function switchOn(w: World, wait = "10", opts: { webhook?: boolean } = {}): Promise<void> {
  if (opts.webhook) await w.lead_webhook();
  await saveSettings(env.DB, env.ADMIN_PASSWORD, { lead_webhook_secret: WEBHOOK_SECRET, signup_check_url: CHECK, signup_check_wait: wait, signup_check_since: String(w.clock.now()) });
}

function urlsIn(m: OutMessage | string): string[] {
  if (typeof m === "string") return [];
  if (m.kind === "buttons") return m.buttons.flatMap((b) => (b.type === "web_url" ? [b.url] : []));
  return m.text.split("\n").filter((l) => l.startsWith("https://"));
}

const textOf = (m: OutMessage | string): string => (typeof m === "string" ? m : m.text);
const texts = (id: string) => w.meta.sentTo(id).map((s) => textOf(s.message));
const asks = (id = FAN.id) => texts(id).filter((t) => ASK.test(t)).length;
const checks = () => w.receiver.received.filter((r) => r.url === CHECK);

/** A comment and a tap: the person gets the link message. Returns its /go/ links. */
async function getLinks(campaign: number, who = FAN, media?: string): Promise<string[]> {
  await w.sendComment(w.comment("agents", who, { media }));
  await w.tap(who.id, `${OPEN_PAYLOAD_PREFIX}${campaign}`);
  return urlsIn(w.meta.sentTo(who.id).at(-1)!.message);
}

const open = (url: string, ua = BROWSER, method = "GET") => w.fetch(new URL(url).pathname, { method, headers: { "user-agent": ua }, redirect: "manual" });
const refOf = (res: Response) => new URL(res.headers.get("location")!).searchParams.get("oc_ref");

async function after(ms: number): Promise<void> {
  w.clock.advance(ms);
  await w.cron();
}

const signupLog = async () => (await w.activity()).filter((a) => a.kind === "signup_check").map((a) => [a.outcome, a.reason]);
const conversation = (who = FAN.id) =>
  env.DB.prepare("SELECT state, signup_ref, signup_ask_at, signup_recheck_at FROM conversations WHERE ig_user_id = ? ORDER BY id LIMIT 1").bind(who).first<Record<string, unknown>>();

describe("with the signup check off", () => {
  it("adds no code and asks at the first open, as before", async () => {
    const id = await w.campaign({ emailMode: "optional" });
    const [link] = await getLinks(id);
    const res = await open(link!);
    expect(res.headers.get("location")).toBe("https://example.com/library");
    expect(asks()).toBe(1);
    await after(2 * HOUR);
    expect(w.receiver.received).toHaveLength(0);
    expect(await conversation()).toEqual({ state: "optional_email", signup_ref: null, signup_ask_at: null, signup_recheck_at: null });
  });

  it("leaves conversations that started before it was switched on as they were", async () => {
    const id = await w.campaign({ emailMode: "optional" });
    const [link] = await getLinks(id);
    w.clock.advance(MINUTE);
    await switchOn(w);
    expect(refOf(await open(link!))).toBeNull();
    expect(asks()).toBe(1);
  });

  it("is off without a signing secret", async () => {
    const id = await w.campaign({ emailMode: "optional" });
    await saveSettings(env.DB, env.ADMIN_PASSWORD, { signup_check_url: CHECK, signup_check_since: String(w.clock.now()) });
    const [link] = await getLinks(id);
    expect(refOf(await open(link!))).toBeNull();
    expect(asks()).toBe(1);
  });
});

describe("the code on the link", () => {
  it("is random per conversation, the same on every open and link, and nobody else's", async () => {
    const id = await w.campaign({ emailMode: "optional", links: [{ label: "Guide", url: "https://example.com/guide?utm=a%20b#start" }, { label: "Bonus", url: "https://example.com/bonus" }] });
    await switchOn(w);
    const fan = await getLinks(id);
    const other = await getLinks(id, FAN2);

    const first = await open(fan[0]!);
    const ref = refOf(first)!;
    expect(ref).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
    expect(first.headers.get("location")).toBe(`https://example.com/guide?utm=a%20b&oc_ref=${ref}#start`);
    for (const url of fan) expect(url).not.toContain(ref);
    expect(refOf(await open(fan[1]!))).toBe(ref);
    expect(refOf(await open(fan[0]!))).toBe(ref);
    expect(refOf(await open(other[0]!))).not.toBe(ref);
  });

  it("goes to no link preview, HEAD request or marked browser, and none of them starts the wait", async () => {
    const id = await w.campaign({ emailMode: "optional" });
    await switchOn(w);
    const [link] = await getLinks(id);
    expect(refOf(await open(link!, "facebookexternalhit/1.1"))).toBeNull();
    expect(refOf(await open(link!, BROWSER, "HEAD"))).toBeNull();
    await saveSettings(env.DB, env.ADMIN_PASSWORD, { own_device_token: "o".repeat(32) });
    const mine = await w.fetch(new URL(link!).pathname, { headers: { "user-agent": BROWSER, cookie: `ownchats_own_device=${"o".repeat(32)}` }, redirect: "manual" });
    expect(refOf(mine)).toBeNull();
    expect(await conversation()).toMatchObject({ state: "awaiting_open", signup_ref: null, signup_ask_at: null });
  });

  it("is added only where the optional ask follows the open", async () => {
    const plain = await w.campaign();
    await switchOn(w);
    const [link] = await getLinks(plain);
    expect(refOf(await open(link!))).toBeNull();

    const first = await w.campaign({ name: "Email first", emailMode: "first", mediaId: OTHER_POST });
    await w.sendComment(w.comment("agents", FAN2, { media: OTHER_POST }));
    await w.tap(FAN2.id, `${OPEN_PAYLOAD_PREFIX}${first}`);
    await w.sendDm(FAN2.id, "person@example.com");
    expect(refOf(await open(urlsIn(w.meta.sentTo(FAN2.id).at(-1)!.message)[0]!))).toBeNull();
    await after(HOUR);
    expect(checks()).toHaveLength(0);
  });

  it("keeps a destination that isn't a web page, or already has one, as it is", () => {
    expect(withSignupRef("mailto:someone@example.com", "abc")).toBe("mailto:someone@example.com");
    expect(withSignupRef("https://example.com/?oc_ref=mine", "abc")).toBe("https://example.com/?oc_ref=mine");
    expect(withSignupRef("https://example.com", "abc")).toBe("https://example.com/?oc_ref=abc");
  });
});

describe("the delayed ask", () => {
  let campaign: number;
  let link: string;
  let ref: string;

  async function opened(wait = "10", opts: { webhook?: boolean } = {}) {
    campaign = await w.campaign({ emailMode: "optional" });
    await switchOn(w, wait, opts);
    link = (await getLinks(campaign))[0]!;
    ref = refOf(await open(link))!;
  }

  it("waits from the first open, then sends a signed check and asks when they didn't sign up", async () => {
    await opened();
    expect(asks()).toBe(0);
    await after(5 * MINUTE);
    // A second open doesn't start the wait again.
    expect(refOf(await open(link))).toBe(ref);
    await after(4 * MINUTE);
    expect(checks()).toHaveLength(0);
    expect(asks()).toBe(0);

    w.receiver.replies.push(no);
    await after(MINUTE);
    expect(asks()).toBe(1);
    expect(checks()).toHaveLength(1);
    const sent = checks()[0]!;
    expect(sent.body).toBe(JSON.stringify({ event: "signup.check", ref }));
    expect(sent.headers["x-ownchats-event"]).toBe("signup.check");
    expect(sent.headers["x-ownchats-delivery"]).toBeTruthy();
    const timestamp = sent.headers["x-ownchats-timestamp"]!;
    expect(timestamp).toBe(String(Math.floor(w.clock.now() / SECOND)));
    expect(sent.headers["x-ownchats-signature"]).toBe(`v1=${await hmacSha256Hex(WEBHOOK_SECRET, `${timestamp}.${sent.body}`)}`);
    expect((await w.activity()).at(-1)).toMatchObject({ kind: "message", outcome: "sent", reason: "email ask after the first open, no page signup 10 min after it" });
    expect(await conversation()).toMatchObject({ state: "optional_email", signup_ask_at: null });
    await after(MINUTE);
    expect(asks()).toBe(1);
  });

  it("isn't sent to someone who signed up on the page, and counts as neither a failure nor an email", async () => {
    await opened();
    w.receiver.replies.push(yes(w.clock.now() + 3 * MINUTE));
    await after(10 * MINUTE);
    expect(asks()).toBe(0);
    expect(await signupLog()).toEqual([["skipped", "no email ask: signed up on the page 3 min after the open"]]);
    expect(await conversation()).toMatchObject({ state: "done", signup_ask_at: null, signup_recheck_at: null });
    const counts = (await campaignCounts(await w.ctx())).get(campaign)!;
    expect(counts).toMatchObject({ failed: 0, emails: 0, linksSent: 1 });
    await after(2 * HOUR);
    expect(checks()).toHaveLength(1);
    expect(refOf(await open(link))).toBeNull();
  });

  for (const [what, reply, problem] of [
    ["a timeout", "timeout", "timed out after 3 seconds"],
    ["no connection", "offline", "could not connect"],
    ["a refused signature", 401, "HTTP 401"],
    ["a server error", 500, "HTTP 500"],
    ["a redirect", 302, "HTTP 302"],
    ["a reply that isn't JSON", { status: 200, body: "ok" }, "unclear answer"],
    ["a yes that isn't a boolean", { status: 200, body: '{"signed_up":"true"}' }, "unclear answer"],
  ] as const) {
    it(`goes out on ${what}`, async () => {
      await opened();
      w.receiver.replies.push(reply);
      await after(10 * MINUTE);
      expect(asks()).toBe(1);
      expect(await signupLog()).toEqual([["skipped", `no answer (${problem}), so the email ask goes out`]]);
      expect((await campaignCounts(await w.ctx())).get(campaign)!.failed).toBe(0);
    });
  }

  it("is checked once more about an hour after the open, and only logged", async () => {
    await opened();
    w.receiver.replies.push(no);
    await after(10 * MINUTE);
    await after(49 * MINUTE);
    expect(checks()).toHaveLength(1);
    // Still on the link, so a signup from a later visit can be seen.
    expect(refOf(await open(link))).toBe(ref);
    const sent = texts(FAN.id).length;
    w.receiver.replies.push(yes(w.clock.now() - 20 * MINUTE));
    await after(MINUTE);
    expect(checks()).toHaveLength(2);
    expect(texts(FAN.id)).toHaveLength(sent);
    expect(await signupLog()).toEqual([["received", "asked, then signed up on the page 39 min after the open"]]);
    await after(2 * HOUR);
    expect(checks()).toHaveLength(2);
    expect(await conversation()).toMatchObject({ state: "optional_email", signup_recheck_at: null });
  });

  it("comes sooner when the wait would cross the end of the 24-hour window", async () => {
    campaign = await w.campaign({ emailMode: "optional" });
    await switchOn(w, "60");
    link = (await getLinks(campaign))[0]!;
    w.clock.advance(DAY - 20 * MINUTE);
    expect(refOf(await open(link))).toBeTruthy();
    await after(14 * MINUTE);
    expect(asks()).toBe(0);
    await after(MINUTE);
    expect(asks()).toBe(1);
  });

  it("goes at once, with no code, when the window is about to close", async () => {
    campaign = await w.campaign({ emailMode: "optional" });
    await switchOn(w);
    link = (await getLinks(campaign))[0]!;
    w.clock.advance(DAY - 2 * MINUTE);
    expect(refOf(await open(link))).toBeNull();
    expect(asks()).toBe(1);
  });

  it("is never sent after the window", async () => {
    await opened();
    await after(DAY + MINUTE);
    expect(asks()).toBe(0);
    expect(checks()).toHaveLength(0);
    expect((await w.activity()).at(-1)).toMatchObject({ kind: "message", outcome: "skipped", reason: "outside Meta's 24-hour window" });
  });

  it("goes out once when two Cron runs meet", async () => {
    await opened();
    w.clock.advance(10 * MINUTE);
    await Promise.all([w.cron(), w.cron()]);
    expect(asks()).toBe(1);
    expect(checks()).toHaveLength(1);
  });

  it("goes out over several runs when many are due at once, within each run's budget", async () => {
    campaign = await w.campaign({ emailMode: "optional" });
    await switchOn(w);
    const fans = Array.from({ length: 12 }, (_, i) => ({ id: `9000000000001${String(i).padStart(2, "0")}`, username: `invented_fan_${i}` }));
    for (const fan of fans) await open((await getLinks(campaign, fan))[0]!);
    w.receiver.replies.push(...fans.map(() => no));
    const asked = () => fans.filter((f) => asks(f.id) === 1).length;
    await after(10 * MINUTE);
    expect(asked()).toBeGreaterThan(0);
    expect(asked()).toBeLessThanOrEqual(5);
    for (let i = 0; i < 10; i++) await after(MINUTE);
    expect(asked()).toBe(fans.length);
    expect(checks()).toHaveLength(fans.length);
  });

  it("goes unchecked if the check was switched off while it waited", async () => {
    await opened();
    const cookie = await w.signIn();
    await w.fetch("/dashboard/settings/signup-check", { method: "POST", headers: { cookie, origin: BASE, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ do: "off" }) });
    await after(10 * MINUTE);
    expect(asks()).toBe(1);
    expect(checks()).toHaveLength(0);
  });

  it("isn't sent for a campaign switched off while it waited", async () => {
    await opened();
    await env.DB.prepare("UPDATE campaigns SET active = 0").run();
    await after(10 * MINUTE);
    expect(asks()).toBe(0);
    expect(checks()).toHaveLength(0);
    expect(await conversation()).toMatchObject({ state: "done", signup_ask_at: null });
  });

  it("offers the known email only to someone who didn't sign up on the page", async () => {
    await opened("10", { webhook: true });
    w.receiver.replies.push(no);
    await after(10 * MINUTE);
    await w.sendDm(FAN.id, "person@example.com");
    const second = await w.campaign({ name: "Second", emailMode: "optional", mediaId: OTHER_POST });
    const third = await w.campaign({ name: "Third", emailMode: "optional", mediaId: "18000000000000003" });
    await open((await getLinks(second, FAN, OTHER_POST))[0]!);
    w.receiver.replies.push(yes(w.clock.now()));
    let sent = texts(FAN.id).length;
    await after(10 * MINUTE);
    expect(texts(FAN.id)).toHaveLength(sent);

    await open((await getLinks(third, FAN, "18000000000000003"))[0]!);
    w.receiver.replies.push(no);
    sent = texts(FAN.id).length;
    await after(10 * MINUTE);
    expect(texts(FAN.id)).toHaveLength(sent + 1);
    expect((await w.activity()).filter((a) => a.kind === "message").at(-1)!.reason).toBe("email it to the known email, offered, no page signup 10 min after it");
  });

  it("is not repeated when another campaign's ask is already waiting", async () => {
    await opened();
    const second = await w.campaign({ name: "Second", emailMode: "optional", mediaId: OTHER_POST });
    w.clock.advance(MINUTE);
    await open((await getLinks(second, FAN, OTHER_POST))[0]!);
    w.receiver.replies.push(no, no);
    await after(9 * MINUTE);
    await after(MINUTE);
    expect(asks()).toBe(1);
    expect((await w.activity()).at(-1)).toMatchObject({ kind: "message", outcome: "skipped", reason: "email ask already waiting from another campaign" });
    // Only the one who was asked is looked at again.
    const rows = (await env.DB.prepare("SELECT signup_recheck_at FROM conversations ORDER BY id").all()).results;
    expect(rows.map((r) => r.signup_recheck_at !== null)).toEqual([true, false]);
  });
});

describe("the setting", () => {
  const form = (cookie: string, data: Record<string, string>): RequestInit => ({
    method: "POST",
    headers: { cookie, origin: BASE, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(data),
  });
  const stored = async () =>
    Object.fromEntries((await env.DB.prepare("SELECT key, value FROM settings WHERE key LIKE 'signup_check%'").all<{ key: string; value: string }>()).results.map((r) => [r.key, r.value]));

  it("is saved with a wait of 1 to 60 minutes, once there is a signing secret", async () => {
    const cookie = await w.signIn();
    const save = (data: Record<string, string>) => w.fetch("/dashboard/settings/signup-check", form(cookie, { do: "save", ...data }));
    expect(await (await save({ url: CHECK, wait: "10" })).text()).toContain("signing secret first");
    await w.lead_webhook();
    expect(await (await save({ url: "http://signups.example.net/check", wait: "10" })).text()).toContain("must start with https://");
    expect(await (await save({ url: CHECK, wait: "61" })).text()).toContain("from 1 to 60");
    expect(await stored()).toEqual({});

    expect((await save({ url: CHECK, wait: "" })).status).toBe(303);
    const since = String(w.clock.now());
    expect(await stored()).toEqual({ signup_check_url: CHECK, signup_check_wait: "10", signup_check_since: since });
    w.clock.advance(HOUR);
    await save({ url: CHECK, wait: "25" });
    expect(await stored()).toMatchObject({ signup_check_wait: "25", signup_check_since: since });
    expect(await (await w.fetch("/privacy")).text()).toContain("whether the code signed up");

    await w.fetch("/dashboard/settings/signup-check", form(cookie, { do: "off" }));
    expect(await stored()).toEqual({ signup_check_since: since });
    expect(await (await w.fetch("/privacy")).text()).not.toContain("whether the code signed up");
  });

  it("keeps the wait within bounds", () => {
    expect([undefined, "", "x", "0", "1", "60", "999"].map(signupWait)).toEqual([10, 10, 10, 1, 1, 60, 60]);
  });
});
