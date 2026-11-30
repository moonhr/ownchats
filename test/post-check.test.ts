import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { listCampaigns } from "../src/campaigns";
import { MetaError, type Media } from "../src/meta/client";
import { handleComment } from "../src/pipeline/comments";
import { saveSettings } from "../src/settings";
import { DAY, MINUTE } from "../src/time";
import { BASE, FAN, setupWorld } from "./helpers";

// Everything here is invented: ids, names, captions, links.
type World = Awaited<ReturnType<typeof setupWorld>>;
let w: World;

const NEW_POST = "18000000000000030";
const OLD_POST = "18000000000000031";
const media = (id: string, timestamp: number, caption = "An invented reel. Comment AGENTS and I'll send the list"): Media => ({
  id,
  caption,
  permalink: `https://www.instagram.com/reel/${id}/`,
  timestamp,
  mediaType: "REELS",
});

async function tokens(world: World): Promise<{ read: string; write: string }> {
  const cookie = await world.signIn();
  const make = async (path: string, prefix: RegExp) => {
    const res = await world.fetch(path, { method: "POST", headers: { cookie, origin: BASE, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ do: "new" }) });
    return (await res.text()).match(prefix)![0];
  };
  return { read: await make("/dashboard/settings/api-token", /oc_[A-Za-z0-9_-]+/), write: await make("/dashboard/settings/api-write-token", /ocw_[A-Za-z0-9_-]+/) };
}

let tok: { read: string; write: string };
beforeEach(async () => {
  w = await setupWorld();
  tok = await tokens(w);
});

const check = async (token = tok.write, body?: string) => {
  const res = await w.fetch("/api/posts/check", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
};
const listMediaCalls = () => w.meta.calls.filter((c) => c === "listMedia").length;
const privateReplies = () => w.meta.sent.filter((s) => s.kind === "private_reply");
const waiting = (overrides = {}) => w.campaign({ mediaId: null, mediaLabel: null, nextPostAfter: w.clock.now() - 10 * MINUTE, videoId: "SF-40", ...overrides });
const campaignRow = (id: number) => env.DB.prepare("SELECT media_id, next_post_after FROM campaigns WHERE id = ?").bind(id).first<{ media_id: string | null; next_post_after: number | null }>();

describe("POST /api/posts/check", () => {
  it("needs the write token", async () => {
    expect((await check("nope")).status).toBe(401);
    expect((await check(tok.read)).status).toBe(401);
    expect(listMediaCalls()).toBe(0);
  });

  it("attaches a waiting campaign at once, past the cache, and leaves its early comments to the next Cron run", async () => {
    const id = await waiting();
    w.meta.media = [media(OLD_POST, w.clock.now() - DAY)];
    await w.cron();
    expect(listMediaCalls()).toBe(1);

    // The Reel goes up two minutes later; the Cron would wait for its 10-minute cache.
    w.clock.advance(2 * MINUTE);
    w.meta.media = [media(NEW_POST, w.clock.now() - 30_000), ...w.meta.media];
    const early = w.comment("AGENTS please", FAN, { media: NEW_POST });
    // A comment arriving by webhook would make the Cron look; a poll-only one doesn't, so set it straight in.
    await env.DB.prepare(
      `INSERT INTO comments (id, media_id, from_id, from_username, text, commented_at, received_at, source, status, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'poll', 'skipped', 'no matching campaign')`,
    )
      .bind(early.id, NEW_POST, FAN.id, FAN.username, early.text, early.timestamp, w.clock.now())
      .run();

    const { status, body } = await check(tok.write, "{}");
    expect(status).toBe(200);
    expect(body).toMatchObject({
      read: true,
      reason: null,
      problem: null,
      list_read_at: new Date(w.clock.now()).toISOString(),
      next_read_at: new Date(w.clock.now() + MINUTE).toISOString(),
      attached: [{ campaign_id: id, name: "Agents library", video_id: "SF-40", media_id: NEW_POST, permalink: `https://www.instagram.com/reel/${NEW_POST}/`, early_comments_queued: 1 }],
      still_waiting: [],
    });
    expect(body).not.toHaveProperty("recent_posts");
    // No commenter data in the answer.
    expect(JSON.stringify(body)).not.toContain(FAN.username);
    expect(JSON.stringify(body)).not.toContain(FAN.id);
    expect(await campaignRow(id)).toEqual({ media_id: NEW_POST, next_post_after: null });
    // Nothing is sent from the request: the comment waits as new for the Cron.
    expect(privateReplies()).toHaveLength(0);
    expect(await env.DB.prepare("SELECT status FROM comments WHERE id = ?").bind(early.id).first()).toEqual({ status: "new" });

    w.clock.advance(MINUTE);
    await w.cron();
    expect(privateReplies().map((s) => s.to)).toEqual([early.id]);
    // The Cron found nothing to attach again, and read no post list of its own.
    expect(listMediaCalls()).toBe(2);
    expect(await campaignRow(id)).toEqual({ media_id: NEW_POST, next_post_after: null });
  });

  it("is idempotent: called again, and with the Cron, it attaches once and answers each early comment once", async () => {
    const id = await waiting();
    w.meta.media = [media(NEW_POST, w.clock.now() - MINUTE)];
    const early = w.comment("AGENTS", FAN, { media: NEW_POST });
    await w.sendComment(early);
    expect((await check()).body.attached).toHaveLength(1);
    // The Cron runs in the same minute: nothing waits any more.
    await w.cron();
    w.clock.advance(MINUTE);
    const again = await check();
    expect(again.body).toMatchObject({ read: true, attached: [], still_waiting: [] });
    await w.cron();
    expect(privateReplies().map((s) => s.to)).toEqual([early.id]);
    expect((await campaignRow(id))!.media_id).toBe(NEW_POST);
    const logged = await env.DB.prepare("SELECT COUNT(*) AS n FROM activity WHERE kind = 'api' AND campaign_id = ?").bind(id).first<{ n: number }>();
    expect(logged!.n).toBe(1);
  });

  it("hands the early comments to the campaign, so a Cron run that read the campaigns before the attach still answers them", async () => {
    const id = await waiting();
    w.meta.media = [media(NEW_POST, w.clock.now() - MINUTE)];
    const early = w.comment("AGENTS please", FAN, { media: NEW_POST });
    await w.sendComment(early);
    expect(await env.DB.prepare("SELECT status FROM comments WHERE id = ?").bind(early.id).first()).toEqual({ status: "skipped" });
    // A Cron run already going holds the campaigns as they were: still waiting.
    const ctx = await w.ctx();
    const stale = await listCampaigns(ctx.db);
    expect(stale.find((c) => c.id === id)!.nextPostAfter).not.toBeNull();
    expect((await check()).body.attached).toMatchObject([{ campaign_id: id, early_comments_queued: 1 }]);
    await handleComment(ctx, early.id, stale);
    expect(privateReplies().map((s) => s.to)).toEqual([early.id]);
    expect(await env.DB.prepare("SELECT status, campaign_id FROM comments WHERE id = ?").bind(early.id).first()).toEqual({ status: "done", campaign_id: id });
  });

  it("reads at most once a minute, the Cron's forced reads included, and says when it can read next", async () => {
    await waiting();
    w.meta.media = [media(OLD_POST, w.clock.now() - DAY)];
    expect((await check()).body.read).toBe(true);
    w.clock.advance(30_000);
    const soon = await check();
    expect(soon.body).toMatchObject({ read: false, reason: "too_soon", next_read_at: new Date(w.clock.now() + 30_000).toISOString() });
    expect(soon.body.still_waiting).toHaveLength(1);
    expect(listMediaCalls()).toBe(1);

    // Every 30 seconds for an hour: 60 reads at most, one a minute.
    for (let i = 0; i < 120; i++) {
      w.clock.advance(30_000);
      await check();
    }
    expect(listMediaCalls()).toBeLessThanOrEqual(61);
    expect(listMediaCalls()).toBeGreaterThanOrEqual(59);
  });

  it("when two calls race, only one reads", async () => {
    w.meta.media = [media(OLD_POST, w.clock.now() - DAY)];
    const both = await Promise.all([check(), check()]);
    expect(both.map((r) => r.body.read).sort()).toEqual([false, true]);
    expect(listMediaCalls()).toBe(1);
  });

  it("lists a fresh post in GET /api/posts at once, with no campaign waiting", async () => {
    w.meta.media = [media(NEW_POST, w.clock.now() - MINUTE, "No call to action"), media(OLD_POST, w.clock.now() - 10 * DAY)];
    const { body } = await check();
    expect(body).toMatchObject({ read: true, attached: [], still_waiting: [] });
    const posts = (await (await w.fetch("/api/posts", { headers: { authorization: `Bearer ${tok.read}` } })).json()) as { posts: Array<{ id: string; campaign_ids: number[] }> };
    // Only the last 2 days: older posts come with the hourly listing.
    expect(posts.posts.map((p) => p.id)).toEqual([NEW_POST]);
  });

  it("doesn't read while Meta's limit is near or the reads are paused, and still attaches from the list read last", async () => {
    const id = await waiting();
    w.meta.media = [media(OLD_POST, w.clock.now() - DAY)];
    await w.cron();
    // The Cron read a list that already has the post (the owner posted just before it ran).
    w.clock.advance(2 * MINUTE);
    await saveSettings(env.DB, env.ADMIN_PASSWORD, {
      media_cache: JSON.stringify([media(NEW_POST, w.clock.now() - 90_000)]),
      media_cache_at: String(w.clock.now() - 90_000),
      meta_paused_until: String(w.clock.now() + 5 * MINUTE),
    });
    const calls = listMediaCalls();
    const { body } = await check();
    expect(body).toMatchObject({ read: false, reason: "rate_limited", attached: [{ campaign_id: id, media_id: NEW_POST }] });
    expect(listMediaCalls()).toBe(calls);
  });

  it("says so when Instagram isn't connected, and attaches nothing, as the Cron doesn't", async () => {
    w = await setupWorld({ connected: false });
    tok = await tokens(w);
    const id = await waiting();
    await saveSettings(env.DB, env.ADMIN_PASSWORD, { media_cache: JSON.stringify([media(NEW_POST, w.clock.now() - MINUTE)]), media_cache_at: String(w.clock.now() - 5 * MINUTE) });
    const { status, body } = await check();
    expect(status).toBe(200);
    expect(body).toMatchObject({ read: false, reason: "not_connected", attached: [], still_waiting: [{ campaign_id: id }] });
    expect(w.meta.calls).toHaveLength(0);
    expect((await campaignRow(id))!.media_id).toBeNull();
  });

  it("says why when Meta refuses, records it like the Cron does, and reads again a minute later", async () => {
    await waiting();
    w.meta.failNext("listMedia", new MetaError("Service temporarily unavailable", 503, 2));
    const failed = await check();
    expect(failed.body).toMatchObject({ read: false, reason: "meta_error", attached: [] });
    expect(failed.body.problem).toContain("Service temporarily unavailable");
    expect((await env.DB.prepare("SELECT value FROM settings WHERE key = 'next_post_problem'").first<{ value: string }>())!.value).toContain("Service temporarily unavailable");

    w.clock.advance(30_000);
    expect((await check()).body.reason).toBe("too_soon");
    w.clock.advance(30_000);
    w.meta.media = [media(NEW_POST, w.clock.now() - MINUTE)];
    expect((await check()).body).toMatchObject({ read: true, reason: null, attached: [{ media_id: NEW_POST }] });
    expect(await env.DB.prepare("SELECT value FROM settings WHERE key = 'next_post_problem'").first()).toEqual({ value: "" });
  });

  it("calls a refusal for Meta's rate limit rate_limited, and pauses the background reads", async () => {
    w.meta.failNext("listMedia", new MetaError("Application request limit reached", 403, 4));
    const { body } = await check();
    expect(body).toMatchObject({ read: false, reason: "rate_limited" });
    const paused = await env.DB.prepare("SELECT value FROM settings WHERE key = 'meta_paused_until'").first<{ value: string }>();
    expect(Number(paused!.value)).toBeGreaterThan(w.clock.now());
  });

  it("changes nothing in how often the Cron reads when nobody calls it", async () => {
    await waiting();
    w.meta.media = [media(OLD_POST, w.clock.now() - DAY)];
    for (let i = 0; i < 30; i++) {
      w.clock.advance(MINUTE);
      await w.cron();
    }
    expect(listMediaCalls()).toBe(3);
  });
});
