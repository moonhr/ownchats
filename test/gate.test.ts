import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { FOLLOW_PAYLOAD_PREFIX, OPEN_PAYLOAD_PREFIX, type CampaignInput } from "../src/campaigns";
import { GATE_DEFAULTS, gateArm, gateResults } from "../src/gate";
import { MetaError, type OutMessage } from "../src/meta/client";
import { loadSettings, saveSettings } from "../src/settings";
import { DAY, HOUR, MINUTE } from "../src/time";
import { BASE, setupWorld } from "./helpers";

type World = Awaited<ReturnType<typeof setupWorld>>;
let w: World;

beforeEach(async () => {
  w = await setupWorld();
});

/** Invented people, one found for each half of a 50% test. */
async function person(arm: "gate" | "open", skip = 0): Promise<{ id: string; username: string }> {
  for (let i = 100; i < 400; i++) {
    const id = `900000000000${i}`;
    if ((await gateArm(50, id)) === arm && skip-- === 0) return { id, username: `invented_${i}` };
  }
  throw new Error("no id in that half");
}

const switchGate = (percent: number, since = w.clock.now()) =>
  saveSettings(env.DB, env.ADMIN_PASSWORD, { follow_gate_percent: String(percent), follow_gate_since: String(since) });
const campaign = (overrides: Partial<CampaignInput> = {}) => w.campaign({ emailMode: "optional", ...overrides });
const open = (id: number) => `${OPEN_PAYLOAD_PREFIX}${id}`;
const follow = (id: number) => `${FOLLOW_PAYLOAD_PREFIX}${id}`;
const messages = (id: string) => w.meta.sentTo(id).filter((s) => s.kind === "message").map((s) => s.message as OutMessage);
const texts = (id: string) => messages(id).map((m) => m.text);
/** The messages that carry the campaign's link (counted as a /go/ link), not the privacy button. */
const links = (id: string) => messages(id).filter((m) => m.kind === "buttons" && m.buttons.some((b) => b.type === "web_url" && b.url.startsWith(`${BASE}/go/`)));
const row = (id: string) =>
  env.DB.prepare(
    `SELECT state, follows, follow_asked, gate_arm, gate_typed, follows_first, recheck_at, measure_at, follows_48h, link_48h, follows_7d FROM conversations WHERE ig_user_id = ?`,
  )
    .bind(id)
    .first<Record<string, any>>();
const ASK = (n: number) => GATE_DEFAULTS[n - 1]!.text.replace("{name}", "Invented Fan");

/** Comments the keyword and taps the opening button. */
async function commentAndTap(p: { id: string; username: string }, id: number): Promise<void> {
  w.meta.names.set(p.id, "Invented Fan");
  await w.sendComment(w.comment("agents", p));
  await w.tap(p.id, open(id));
}

async function later(ms: number): Promise<void> {
  w.clock.advance(ms);
  await w.cron();
}

/** Opens the link, answers the email ask that follows, and returns the saved lead's email. */
async function emailAfterTheLink(p: { id: string }): Promise<string | undefined> {
  await w.openLink(p.id);
  expect(texts(p.id).at(-1)).toContain("Reply with your email");
  await w.sendDm(p.id, "invented.fan@example.com");
  return (await env.DB.prepare("SELECT email FROM leads WHERE ig_user_id = ?").bind(p.id).first<{ email: string }>())?.email;
}

describe("the halves", () => {
  it("come from the person's id: stable, about even, and nobody leaves the gate when it goes to everyone", async () => {
    const ids = Array.from({ length: 400 }, (_, i) => `9100000000${String(i).padStart(5, "0")}`);
    const half = await Promise.all(ids.map((id) => gateArm(50, id)));
    expect(await Promise.all(ids.map((id) => gateArm(50, id)))).toEqual(half);
    const gated = half.filter((a) => a === "gate").length;
    expect(gated).toBeGreaterThan(160);
    expect(gated).toBeLessThan(240);
    for (const id of ids) expect(await gateArm(100, id)).toBe("gate");
    for (const id of ids.slice(0, 20)) expect(await gateArm(0, id)).toBe("open");
  });
});

describe("the gate half", () => {
  it("sends a follower the link at once, and the email ask still follows the first open", async () => {
    await switchGate(50);
    const p = await person("gate");
    const id = await campaign();
    w.meta.followers.add(p.id);
    await commentAndTap(p, id);
    expect(links(p.id)).toHaveLength(1);
    expect(await row(p.id)).toMatchObject({ gate_arm: "gate", follows_first: 1, follow_asked: 0, state: "awaiting_open", measure_at: null, recheck_at: null });
    expect(await emailAfterTheLink(p)).toBe("invented.fan@example.com");
  });

  it("holds the link, asks in turn and repeats the last ask, for as long as they don't follow", async () => {
    await switchGate(50);
    const p = await person("gate");
    const id = await campaign();
    await commentAndTap(p, id);
    for (let i = 0; i < 6; i++) await w.tap(p.id, follow(id));
    expect(texts(p.id)).toEqual([1, 2, 3, 4, 5, 5, 5].map(ASK));
    expect(messages(p.id).map((m) => (m.kind === "buttons" ? m.buttons[0]!.title : ""))).toEqual([...GATE_DEFAULTS.map((a) => a.button), "Check again", "Check again"]);
    expect(links(p.id)).toHaveLength(0);
    expect(await row(p.id)).toMatchObject({ state: "follow_reasked", follow_asked: 7, follows_first: 0, follows: 0 });
  });

  it("sends the link on the tap after they follow, then asks for the email on the first open", async () => {
    await switchGate(50);
    const p = await person("gate");
    const id = await campaign();
    await commentAndTap(p, id);
    w.meta.followers.add(p.id);
    await w.tap(p.id, follow(id));
    expect(links(p.id)).toHaveLength(1);
    expect(await row(p.id)).toMatchObject({ state: "awaiting_open", follows: 1, follows_first: 0, recheck_at: null });
    expect(await emailAfterTheLink(p)).toBe("invented.fan@example.com");
    await w.tap(p.id, follow(id));
    expect(links(p.id)).toHaveLength(1);
  });

  it("finds a follow 5 minutes after the ask, sends the link once, and the email ask still follows", async () => {
    await switchGate(50);
    const p = await person("gate");
    const id = await campaign();
    await commentAndTap(p, id);
    await later(2 * MINUTE);
    expect(links(p.id)).toHaveLength(0);
    w.meta.followers.add(p.id);
    await later(4 * MINUTE);
    expect(links(p.id)).toHaveLength(1);
    expect((await w.activity()).filter((a) => a.kind === "link").map((a) => a.reason)).toEqual(["followed, found on a recheck"]);
    await later(HOUR);
    await w.tap(p.id, follow(id));
    expect(links(p.id)).toHaveLength(1);
    expect(await emailAfterTheLink(p)).toBe("invented.fan@example.com");
  });

  it("checks again an hour after the ask, and then no more", async () => {
    await switchGate(50);
    const p = await person("gate");
    const id = await campaign();
    await commentAndTap(p, id);
    const asked = w.clock.now();
    await later(6 * MINUTE);
    expect(await row(p.id)).toMatchObject({ recheck_at: asked + HOUR });
    w.meta.followers.add(p.id);
    await later(30 * MINUTE);
    expect(links(p.id)).toHaveLength(0);
    await later(25 * MINUTE);
    expect(links(p.id)).toHaveLength(1);
  });

  it("gives up rechecking after the hour without a follow", async () => {
    await switchGate(50);
    const p = await person("gate");
    const id = await campaign();
    await commentAndTap(p, id);
    await later(6 * MINUTE);
    await later(HOUR);
    expect(await row(p.id)).toMatchObject({ recheck_at: null, state: "awaiting_follow" });
    const checks = w.meta.calls.filter((c) => c === "getFollowStatus").length;
    await later(HOUR);
    expect(w.meta.calls.filter((c) => c === "getFollowStatus")).toHaveLength(checks);
  });

  it("starts the rechecks over from each new ask", async () => {
    await switchGate(50);
    const p = await person("gate");
    const id = await campaign();
    await commentAndTap(p, id);
    w.clock.advance(3 * MINUTE);
    await w.tap(p.id, follow(id));
    expect(await row(p.id)).toMatchObject({ recheck_at: w.clock.now() + 5 * MINUTE });
  });

  it("never sends on a recheck Meta didn't answer; the next tap releases the link", async () => {
    await switchGate(50);
    const p = await person("gate");
    const id = await campaign();
    await commentAndTap(p, id);
    w.meta.failNext("getFollowStatus", new MetaError("An unknown error has occurred.", 500, 1));
    await later(6 * MINUTE);
    expect(links(p.id)).toHaveLength(0);
    w.meta.failNext("getFollowStatus", new MetaError("An unknown error has occurred.", 500, 1));
    await w.tap(p.id, follow(id));
    expect(links(p.id)).toHaveLength(1);
  });

  it("sends the link when the first check fails, and learns the name another way", async () => {
    await switchGate(50);
    const p = await person("gate");
    const id = await campaign({ linkText: "Here you go, {name}:" });
    w.meta.failNext("getFollowStatus", new MetaError("An unknown error has occurred.", 500, 1));
    await commentAndTap(p, id);
    expect(links(p.id)).toHaveLength(1);
    expect(texts(p.id)[0]).toContain("Invented Fan");
    expect(await row(p.id)).toMatchObject({ gate_arm: "gate", follows_first: null, measure_at: null });
  });

  it("sends the link once when a tap and a recheck arrive together", async () => {
    await switchGate(50);
    const p = await person("gate");
    const id = await campaign();
    await commentAndTap(p, id);
    w.meta.followers.add(p.id);
    w.clock.advance(6 * MINUTE);
    await Promise.all([w.cron(), w.tap(p.id, follow(id))]);
    expect(links(p.id)).toHaveLength(1);
  });

  it("answers typed messages with an ask twice at most, and still sends the link to a typed follow", async () => {
    await switchGate(50);
    const p = await person("gate");
    const id = await campaign();
    w.meta.names.set(p.id, "Invented Fan");
    await w.sendComment(w.comment("agents", p));
    for (const text of ["hi", "what is this?", "hello?", "are you there"]) await w.sendDm(p.id, text);
    expect(texts(p.id)).toEqual([ASK(1), ASK(2)]);
    expect(await row(p.id)).toMatchObject({ gate_typed: 2, follow_asked: 2 });
    // A tap is still answered.
    await w.tap(p.id, follow(id));
    expect(texts(p.id)).toHaveLength(3);
    w.meta.followers.add(p.id);
    await w.sendDm(p.id, "done");
    expect(links(p.id)).toHaveLength(1);
  });

  it("takes the words of any gate button, typed days later, as the tap", async () => {
    await switchGate(50);
    const p = await person("gate");
    const id = await campaign();
    await commentAndTap(p, id);
    await later(2 * DAY);
    w.meta.followers.add(p.id);
    await w.sendDm(p.id, "Followed for real");
    expect(links(p.id)).toHaveLength(1);
  });

  it("asks someone who starts by DM keyword before the link", async () => {
    await switchGate(50);
    const p = await person("gate");
    const id = await campaign({ dmKeyword: true });
    w.meta.names.set(p.id, "Invented Fan");
    await w.sendDm(p.id, "agents");
    expect(texts(p.id)).toEqual([ASK(1)]);
    expect(await row(p.id)).toMatchObject({ state: "awaiting_follow", follow_asked: 1, follows: 0, follows_first: 0, gate_arm: "gate" });
    expect((await row(p.id))!.recheck_at).toBe(w.clock.now() + 5 * MINUTE);
    w.meta.followers.add(p.id);
    await w.tap(p.id, follow(id));
    expect(links(p.id)).toHaveLength(1);
  });
});

/** Holds the next DM on its way until released, so something else can happen meanwhile. */
function holdNextSend() {
  const real = w.meta.sendMessage.bind(w.meta);
  let release!: () => void;
  let entered!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const inside = new Promise<void>((r) => (entered = r));
  w.meta.sendMessage = async (to: string, message: OutMessage) => {
    w.meta.sendMessage = real;
    entered();
    await held;
    return real(to, message);
  };
  return { release, inside };
}
const busy = () => new MetaError("An unknown error has occurred.", 500, 1);

describe("a link already on its way", () => {
  it("is not undone by an ask still being sent, so it goes once and the email ask follows", async () => {
    await switchGate(50);
    const p = await person("gate");
    const id = await campaign();
    await commentAndTap(p, id);
    w.clock.advance(6 * MINUTE);
    const slow = holdNextSend();
    const tap = w.tap(p.id, follow(id));
    await slow.inside;
    w.meta.followers.add(p.id);
    await w.cron();
    expect(links(p.id)).toHaveLength(1);
    slow.release();
    await tap;
    expect(await row(p.id)).toMatchObject({ state: "awaiting_open", recheck_at: null });
    await later(6 * MINUTE);
    expect(links(p.id)).toHaveLength(1);
    expect(await emailAfterTheLink(p)).toBe("invented.fan@example.com");
  });

  it("is not undone by a refused ask being retried", async () => {
    await switchGate(50);
    const p = await person("gate");
    const id = await campaign();
    await commentAndTap(p, id);
    w.meta.failNext("sendMessage", busy());
    await w.tap(p.id, follow(id));
    w.clock.advance(3 * MINUTE);
    const slow = holdNextSend();
    const retry = w.cron();
    await slow.inside;
    w.meta.followers.add(p.id);
    await w.tap(p.id, follow(id));
    slow.release();
    await retry;
    expect(await row(p.id)).toMatchObject({ state: "awaiting_open", recheck_at: null });
    await later(HOUR);
    expect(links(p.id)).toHaveLength(1);
    expect(await emailAfterTheLink(p)).toBe("invented.fan@example.com");
  });

  it("is sent, not replaced by an ask, when it was released by a failed check and Meta refused it", async () => {
    await switchGate(50);
    const p = await person("gate");
    const id = await campaign();
    await w.sendComment(w.comment("agents", p));
    w.meta.failNext("getFollowStatus", busy());
    w.meta.failNext("sendMessage", busy());
    await w.tap(p.id, open(id));
    expect(links(p.id)).toHaveLength(0);
    await later(10 * MINUTE);
    await w.tap(p.id, open(id));
    await later(HOUR);
    expect(links(p.id)).toHaveLength(1);
    expect(messages(p.id).some((m) => m.text.includes("followers"))).toBe(false);
  });

  it("goes once when two taps replace a refused try at the same moment", async () => {
    await switchGate(50);
    const p = await person("open");
    const id = await campaign();
    await w.sendComment(w.comment("agents", p));
    w.meta.failNext("sendMessage", new MetaError("Application request limit reached", 403, 4));
    await w.tap(p.id, open(id));
    w.clock.advance(MINUTE / 2);
    const slow = holdNextSend();
    const first = w.tap(p.id, open(id));
    await slow.inside;
    await w.tap(p.id, open(id));
    slow.release();
    await first;
    await later(HOUR);
    expect(links(p.id)).toHaveLength(1);
  });

  it("can still be had after it fails for good with an ask left waiting", async () => {
    await switchGate(50);
    const p = await person("gate");
    const id = await campaign();
    await commentAndTap(p, id);
    w.meta.failNext("sendMessage", busy());
    await w.tap(p.id, follow(id));
    w.meta.followers.add(p.id);
    w.clock.advance(MINUTE / 3);
    w.meta.failNext("sendMessage", new MetaError("this person can't be messaged right now", 400, 551));
    await w.tap(p.id, follow(id));
    expect(links(p.id)).toHaveLength(0);
    await later(10 * MINUTE);
    await w.tap(p.id, follow(id));
    expect(links(p.id)).toHaveLength(1);
  });

  it("is what a tap sends once the gate is off, not a campaign's own follow ask", async () => {
    await switchGate(50);
    const p = await person("open");
    const id = await campaign({ followCheck: true });
    await w.sendComment(w.comment("agents", p));
    w.meta.failNext("sendMessage", busy());
    await w.tap(p.id, open(id));
    w.meta.failNext("sendMessage", new MetaError("this person can't be messaged right now", 400, 551));
    await later(3 * MINUTE);
    await switchGate(0);
    await w.tap(p.id, open(id));
    expect(links(p.id)).toHaveLength(1);
    expect(messages(p.id)).toHaveLength(1);
  });

  it("goes at once on a tap when its next try is far off", async () => {
    await switchGate(50);
    const p = await person("open");
    const id = await campaign();
    await w.sendComment(w.comment("agents", p));
    for (let i = 0; i < 3; i++) w.meta.failNext("sendMessage", busy());
    await w.tap(p.id, open(id));
    await later(2 * MINUTE);
    await later(6 * MINUTE);
    expect(links(p.id)).toHaveLength(0);
    await w.tap(p.id, open(id));
    expect(links(p.id)).toHaveLength(1);
    await later(HOUR);
    expect(links(p.id)).toHaveLength(1);
  });
});

describe("someone the gate is holding", () => {
  it("is answered from the opening button too, and released by it once the gate is off", async () => {
    await switchGate(50);
    const p = await person("gate");
    const id = await campaign();
    await commentAndTap(p, id);
    await w.tap(p.id, open(id));
    expect(texts(p.id)).toHaveLength(2);
    await switchGate(0);
    await w.tap(p.id, open(id));
    expect(links(p.id)).toHaveLength(1);
  });

  it("is released on the next tap when the gate was switched off and on again", async () => {
    await switchGate(50);
    const p = await person("gate");
    const id = await campaign();
    await commentAndTap(p, id);
    w.clock.advance(HOUR);
    await switchGate(50);
    await w.tap(p.id, follow(id));
    expect(links(p.id)).toHaveLength(1);
  });

  it("stops being checked on typed messages an hour after the last ask", async () => {
    await switchGate(50);
    const p = await person("gate");
    const id = await campaign();
    await w.sendComment(w.comment("agents", p));
    for (let i = 0; i < 8; i++) {
      w.clock.advance(50 * MINUTE);
      await w.sendDm(p.id, `just chatting ${i}`);
    }
    expect(messages(p.id)).toHaveLength(2);
    expect(w.meta.calls.filter((c) => c === "getFollowStatus").length).toBeLessThanOrEqual(3);
    expect(id).toBeGreaterThan(0);
  });
});

describe("results", () => {
  it("count each person once, by their first DM", async () => {
    await switchGate(50);
    const p = await person("gate");
    const first = await campaign();
    const second = await campaign({ keywords: ["SECOND"], name: "Second", mediaId: "18000000000000002" });
    await commentAndTap(p, first);
    w.meta.followers.add(p.id);
    await w.tap(p.id, follow(first));
    w.clock.advance(MINUTE);
    await w.sendComment(w.comment("second", p, { media: "18000000000000002" }));
    await w.tap(p.id, open(second));
    expect((await gateResults(await w.ctx(), 0)).gate).toMatchObject({ people: 1, following: 0, notFollowing: 1, links: 1 });
  });

  it("cover only the people first checked in the time asked for", async () => {
    await switchGate(50);
    const early = await person("open");
    const late = await person("open", 1);
    const id = await campaign();
    await commentAndTap(early, id);
    const cut = w.clock.now() + 1;
    w.clock.advance(MINUTE);
    await commentAndTap(late, id);
    expect((await gateResults(await w.ctx(), 0, cut)).open.people).toBe(1);
    expect((await gateResults(await w.ctx(), 0)).open.people).toBe(2);
  });
});

describe("the other half", () => {
  it("gets the link as without the gate, with the follow read in the same call and the email ask intact", async () => {
    await switchGate(50);
    const p = await person("open");
    const id = await campaign();
    await commentAndTap(p, id);
    expect(links(p.id)).toHaveLength(1);
    expect(w.meta.calls.filter((c) => c === "getFollowStatus" || c === "getProfile")).toEqual(["getFollowStatus"]);
    expect(await row(p.id)).toMatchObject({ gate_arm: "open", follows_first: 0, follow_asked: 0, state: "awaiting_open", measure_at: w.clock.now() + 2 * DAY });
    expect(await emailAfterTheLink(p)).toBe("invented.fan@example.com");
  });

  it("is not asked by a campaign's own follow check while the gate is on", async () => {
    await switchGate(50);
    const p = await person("open");
    const id = await campaign({ followCheck: true });
    await commentAndTap(p, id);
    expect(links(p.id)).toHaveLength(1);
  });
});

describe("what the gate leaves alone", () => {
  it("does nothing when off", async () => {
    const p = await person("gate");
    const id = await campaign();
    await commentAndTap(p, id);
    expect(links(p.id)).toHaveLength(1);
    expect(w.meta.calls).not.toContain("getFollowStatus");
    expect(await row(p.id)).toMatchObject({ gate_arm: null });
  });

  it("skips a campaign whose first DM carries the link", async () => {
    await switchGate(100);
    const p = await person("gate");
    await campaign({ openingButton: "" });
    await w.sendComment(w.comment("agents", p));
    expect(w.meta.sent.filter((s) => s.kind === "private_reply")).toHaveLength(1);
    expect(w.meta.calls).not.toContain("getFollowStatus");
  });

  it("skips a DM that went out before it was switched on", async () => {
    const p = await person("gate");
    const id = await campaign();
    await w.sendComment(w.comment("agents", p));
    w.clock.advance(MINUTE);
    await switchGate(100);
    await w.tap(p.id, open(id));
    expect(links(p.id)).toHaveLength(1);
    expect(await row(p.id)).toMatchObject({ gate_arm: null });
  });

  it("releases a waiting person on their next tap once switched off, and not before", async () => {
    await switchGate(50);
    const p = await person("gate");
    const id = await campaign();
    await commentAndTap(p, id);
    await switchGate(0);
    await later(6 * MINUTE);
    expect(links(p.id)).toHaveLength(0);
    expect(await row(p.id)).toMatchObject({ recheck_at: null });
    await w.tap(p.id, follow(id));
    expect(links(p.id)).toHaveLength(1);
  });

  it("asks everyone at 100", async () => {
    await switchGate(100);
    const p = await person("open");
    const id = await campaign();
    await commentAndTap(p, id);
    expect(texts(p.id)).toEqual([ASK(1)]);
  });
});

describe("the later checks", () => {
  it("record who follows and had the link at 48 hours and 7 days, sending nothing", async () => {
    await switchGate(50);
    const stays = await person("gate");
    const gets = await person("open");
    const id = await campaign();
    await commentAndTap(stays, id);
    await commentAndTap(gets, id);
    await later(6 * MINUTE);
    await later(HOUR);
    const sent = w.meta.sent.length;
    w.meta.followers.add(gets.id);
    await later(2 * DAY);
    expect(await row(stays.id)).toMatchObject({ follows_48h: 0, link_48h: 0, follows_7d: null });
    expect(await row(gets.id)).toMatchObject({ follows_48h: 1, link_48h: 1 });
    w.meta.followers.delete(gets.id);
    await later(5 * DAY);
    expect(await row(stays.id)).toMatchObject({ follows_7d: 0, measure_at: null });
    expect(await row(gets.id)).toMatchObject({ follows_7d: 0, measure_at: null, follows: 0 });
    expect(w.meta.sent).toHaveLength(sent);

    const results = await gateResults(await w.ctx(), 0);
    expect(results.gate).toMatchObject({ people: 1, notFollowing: 1, links: 0, checked48h: 1, followed48h: 0, neither48h: 1, checked7d: 1, following7d: 0 });
    expect(results.open).toMatchObject({ people: 1, notFollowing: 1, links: 1, checked48h: 1, followed48h: 1, link48h: 1, neither48h: 0, checked7d: 1 });
  });

  it("try a check Meta doesn't answer three times, then move on and leave it blank", async () => {
    await switchGate(50);
    const p = await person("open");
    const id = await campaign();
    await commentAndTap(p, id);
    await later(2 * DAY - MINUTE);
    for (let i = 0; i < 3; i++) {
      w.meta.failNext("getFollowStatus", new MetaError("User consent is required to access user profile", 400, 230));
      await later(i === 0 ? 2 * MINUTE : 6 * HOUR + MINUTE);
    }
    expect(await row(p.id)).toMatchObject({ follows_48h: null, link_48h: 1 });
    expect((await w.activity()).filter((a) => a.kind === "follow_later" && a.outcome === "skipped")).toHaveLength(3);
    expect((await gateResults(await w.ctx(), 0)).open).toMatchObject({ checked48h: 0, unanswered48h: 1 });
    await later(5 * DAY);
    expect(await row(p.id)).toMatchObject({ follows_7d: 0, measure_at: null });
  });

  it("read only the rows with something due", async () => {
    for (const [column, index] of [
      ["recheck_at", "conversations_recheck"],
      ["measure_at", "conversations_measure"],
    ]) {
      const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN SELECT id FROM conversations WHERE ${column} IS NOT NULL AND ${column} <= ? ORDER BY ${column} LIMIT 3`)
        .bind(w.clock.now())
        .all<{ detail: string }>();
      expect(plan.results.map((r) => r.detail).join(" ")).toContain(index);
    }
  });
});

describe("the gate in Settings", () => {
  const post = (cookie: string, data: Record<string, string>): RequestInit => ({
    method: "POST",
    redirect: "manual",
    headers: { cookie, origin: BASE, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(data),
  });
  const saved = () => loadSettings(env.DB, env.ADMIN_PASSWORD);

  it("is off to start, with the warning and the default asks", async () => {
    const cookie = await w.signIn();
    const page = await (await w.fetch("/dashboard/settings", { headers: { cookie } })).text();
    expect(page).toContain('id="follow-gate"');
    expect(page).toContain("Not recommended.");
    expect(page).toContain('<option value="0" selected>');
    expect(page).toContain("I send this one to followers");
  });

  it("starts a run when switched on, keeps it on the way to everyone, and stores only the owner's own wording", async () => {
    const cookie = await w.signIn();
    const asks = Object.fromEntries(GATE_DEFAULTS.flatMap((a, i) => [[`gate_text_${i + 1}`, a.text], [`gate_button_${i + 1}`, a.button]]));
    await w.fetch("/dashboard/settings/follow-gate", post(cookie, { ...asks, follow_gate_percent: "50", gate_button_1: "Done" }));
    const first = await saved();
    expect(first).toMatchObject({ follow_gate_percent: "50", follow_gate_since: String(w.clock.now()) });
    expect(JSON.parse(first.follow_gate_asks!)).toEqual([{ button: "Done" }, {}, {}, {}, {}]);
    w.clock.advance(DAY);
    await w.fetch("/dashboard/settings/follow-gate", post(cookie, { ...asks, follow_gate_percent: "100" }));
    const second = await saved();
    expect(second).toMatchObject({ follow_gate_percent: "100", follow_gate_since: first.follow_gate_since });
    expect(second.follow_gate_asks).toBeUndefined();
    // The test's results end when the share leaves half, and a new test starts them afresh.
    expect(second).toMatchObject({ follow_gate_split_since: first.follow_gate_since, follow_gate_split_until: String(w.clock.now()) });
    w.clock.advance(DAY);
    await w.fetch("/dashboard/settings/follow-gate", post(cookie, { ...asks, follow_gate_percent: "50" }));
    const third = await saved();
    expect(third).toMatchObject({ follow_gate_split_since: String(w.clock.now()), follow_gate_since: first.follow_gate_since });
    expect(third.follow_gate_split_until).toBeUndefined();
  });

  it("treats any other share as off, shows the results once there are some, and tells the privacy page", async () => {
    const cookie = await w.signIn();
    await w.fetch("/dashboard/settings/follow-gate", post(cookie, { follow_gate_percent: "37" }));
    expect((await saved()).follow_gate_percent).toBe("0");
    await switchGate(50);
    const p = await person("gate");
    const id = await campaign();
    await commentAndTap(p, id);
    const page = await (await w.fetch("/dashboard/settings", { headers: { cookie } })).text();
    expect(page).toContain("Neither followed nor had the link");
    expect(await (await w.fetch("/privacy")).text()).toContain("whether you follow the account");
    const form = await (await w.fetch(`/dashboard/campaigns/${id}/edit`, { headers: { cookie } })).text();
    expect(form).toContain("follow gate</a> in Settings is on");
  });
});
