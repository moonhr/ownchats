import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { getCampaign } from "../src/campaigns";
import { MetaError, type Media } from "../src/meta/client";
import { attachNamedPost } from "../src/nextpost";
import { saveSettings } from "../src/settings";
import { DAY, MINUTE } from "../src/time";
import { BASE, FAN, setupWorld } from "./helpers";

// Everything here is invented: ids, names, captions, links.
type World = Awaited<ReturnType<typeof setupWorld>>;
let w: World;

const NEW_POST = "18000000000000040";
const OLD_POST = "18000000000000041";
const OTHER_POST = "18000000000000042";
const NO_ASK = "An invented reel with no call to action";
const media = (id: string, timestamp: number, caption = NO_ASK): Media => ({
  id,
  caption,
  permalink: `https://www.instagram.com/reel/${id}/`,
  timestamp,
  mediaType: "REELS",
});

let write: string;
beforeEach(async () => {
  w = await setupWorld();
  const cookie = await w.signIn();
  const res = await w.fetch("/dashboard/settings/api-write-token", { method: "POST", headers: { cookie, origin: BASE, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ do: "new" }) });
  write = (await res.text()).match(/ocw_[A-Za-z0-9_-]+/)![0];
});

const attachTo = async (id: number, body: unknown) => {
  const res = await w.fetch(`/api/campaigns/${id}`, { method: "POST", headers: { authorization: `Bearer ${write}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
};
const listMediaCalls = () => w.meta.calls.filter((c) => c === "listMedia").length;
const waiting = (overrides = {}) => w.campaign({ mediaId: null, mediaLabel: null, nextPostAfter: w.clock.now() - 10 * MINUTE, videoId: "SF-40", ...overrides });
const campaignRow = (id: number) => env.DB.prepare("SELECT media_id, next_post_after FROM campaigns WHERE id = ?").bind(id).first<{ media_id: string | null; next_post_after: number | null }>();
const cache = (list: Media[], at = w.clock.now()) => saveSettings(env.DB, env.ADMIN_PASSWORD, { media_cache: JSON.stringify(list), media_cache_at: String(at) });
const setting = async (key: string) => (await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<{ value: string }>())?.value;
const earlyComment = async (mediaId: string, text = "AGENTS please") => {
  const c = w.comment(text, FAN, { media: mediaId });
  await env.DB.prepare(
    `INSERT INTO comments (id, media_id, from_id, from_username, text, commented_at, received_at, source, status, reason)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'poll', 'skipped', 'no matching campaign')`,
  )
    .bind(c.id, mediaId, FAN.id, FAN.username, c.text, c.timestamp, w.clock.now())
    .run();
  return c;
};

describe("POST /api/campaigns/<id> with media_id", () => {
  it("attaches a waiting campaign to a cached post whose caption asks for nothing, and requeues its early comments", async () => {
    const id = await waiting();
    await cache([media(NEW_POST, w.clock.now() - 2 * MINUTE)]);
    const early = await earlyComment(NEW_POST);
    const { status, body } = await attachTo(id, { media_id: NEW_POST });
    expect(status).toBe(200);
    expect(body).toMatchObject({ attached: true, already: false, campaign_id: id, media_id: NEW_POST, queued: 1, permalink: `https://www.instagram.com/reel/${NEW_POST}/` });
    expect(JSON.stringify(body)).not.toContain(FAN.username);
    // The post was cached: no Meta call.
    expect(listMediaCalls()).toBe(0);
    expect(await campaignRow(id)).toEqual({ media_id: NEW_POST, next_post_after: null });
    expect(await env.DB.prepare("SELECT status, campaign_id FROM comments WHERE id = ?").bind(early.id).first()).toEqual({ status: "new", campaign_id: id });
    const logged = await env.DB.prepare("SELECT reason FROM activity WHERE kind = 'api' AND campaign_id = ?").bind(id).all<{ reason: string }>();
    expect(logged.results.map((r) => r.reason)).toEqual([expect.stringContaining(`attached to post ${NEW_POST}`)]);

    // The next Cron run answers the early comment.
    w.clock.advance(MINUTE);
    await w.cron();
    expect(w.meta.sent.filter((s) => s.kind === "private_reply").map((s) => s.to)).toEqual([early.id]);
  });

  it("answers already: true for the post it is on, and changes nothing", async () => {
    const id = await waiting();
    await cache([media(NEW_POST, w.clock.now() - 2 * MINUTE)]);
    expect((await attachTo(id, { media_id: NEW_POST })).status).toBe(200);
    const { status, body } = await attachTo(id, { media_id: NEW_POST });
    expect(status).toBe(200);
    expect(body).toMatchObject({ attached: true, already: true, media_id: NEW_POST, queued: 0 });
    const logged = await env.DB.prepare("SELECT COUNT(*) AS n FROM activity WHERE kind = 'api' AND campaign_id = ?").bind(id).first<{ n: number }>();
    expect(logged!.n).toBe(1);
  });

  it("reads the post list when the post isn't cached yet", async () => {
    const id = await waiting();
    await cache([media(OLD_POST, w.clock.now() - DAY)], w.clock.now() - 5 * MINUTE);
    w.meta.media = [media(NEW_POST, w.clock.now() - 30_000), media(OLD_POST, w.clock.now() - DAY)];
    const { status, body } = await attachTo(id, { media_id: NEW_POST });
    expect(status).toBe(200);
    expect(body).toMatchObject({ attached: true, already: false, media_id: NEW_POST });
    expect(listMediaCalls()).toBe(1);
    expect((await campaignRow(id))!.media_id).toBe(NEW_POST);
  });

  it("answers too_soon with next_read_at when the post isn't cached and the list was just read", async () => {
    const id = await waiting();
    await cache([media(OLD_POST, w.clock.now() - DAY)], w.clock.now() - 20_000);
    w.meta.media = [media(NEW_POST, w.clock.now() - 10_000)];
    const { status, body } = await attachTo(id, { media_id: NEW_POST });
    expect(status).toBe(409);
    expect(body).toMatchObject({ attached: false, reason: "too_soon", next_read_at: new Date(w.clock.now() + 40_000).toISOString() });
    expect(body.message).toContain("next_read_at");
    expect(listMediaCalls()).toBe(0);
    expect((await campaignRow(id))!.media_id).toBeNull();

    // Retried after next_read_at, it reads and attaches.
    w.clock.advance(40_000);
    expect((await attachTo(id, { media_id: NEW_POST })).body).toMatchObject({ attached: true, media_id: NEW_POST });
  });

  it("answers post_not_found when the post isn't in the list even after reading it", async () => {
    const id = await waiting();
    w.meta.media = [media(OLD_POST, w.clock.now() - DAY)];
    const { status, body } = await attachTo(id, { media_id: NEW_POST });
    expect(status).toBe(409);
    expect(body).toMatchObject({ attached: false, reason: "post_not_found" });
    expect(listMediaCalls()).toBe(1);
  });

  it("answers meta_error when Instagram refuses the read", async () => {
    const id = await waiting();
    w.meta.failNext("listMedia", new MetaError("Service temporarily unavailable", 503, 2));
    const { status, body } = await attachTo(id, { media_id: NEW_POST });
    expect(status).toBe(409);
    expect(body).toMatchObject({ attached: false, reason: "meta_error" });
    expect(body.problem).toContain("Service temporarily unavailable");
  });

  it("answers rate_limited when the post isn't cached and Meta's reads are paused", async () => {
    const id = await waiting();
    await cache([media(OLD_POST, w.clock.now() - DAY)], w.clock.now() - 5 * MINUTE);
    await saveSettings(env.DB, env.ADMIN_PASSWORD, { meta_paused_until: String(w.clock.now() + 5 * MINUTE) });
    w.meta.media = [media(NEW_POST, w.clock.now() - 30_000)];
    const { status, body } = await attachTo(id, { media_id: NEW_POST });
    expect(status).toBe(409);
    expect(body).toMatchObject({ attached: false, reason: "rate_limited" });
    expect(listMediaCalls()).toBe(0);
  });

  it("answers too_soon, not post_not_found, when the minute was claimed but the call budget held the read back", async () => {
    const id = await waiting();
    await cache([media(OLD_POST, w.clock.now() - DAY)], w.clock.now() - 5 * MINUTE);
    w.meta.media = [media(NEW_POST, w.clock.now() - 30_000)];
    const ctx = await w.ctx();
    while (ctx.budget.take());
    const r = await attachNamedPost(ctx, (await getCampaign(env.DB, id))!, NEW_POST);
    expect(r).toMatchObject({ attached: false, reason: "too_soon" });
    expect(listMediaCalls()).toBe(0);
  });

  it("answers not_connected when Instagram isn't connected and the post isn't cached", async () => {
    w = await setupWorld({ connected: false });
    const cookie = await w.signIn();
    const res = await w.fetch("/dashboard/settings/api-write-token", { method: "POST", headers: { cookie, origin: BASE, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ do: "new" }) });
    write = (await res.text()).match(/ocw_[A-Za-z0-9_-]+/)![0];
    const id = await waiting();
    const { status, body } = await attachTo(id, { media_id: NEW_POST });
    expect(status).toBe(409);
    expect(body).toMatchObject({ attached: false, reason: "not_connected" });
    expect(w.meta.calls).toHaveLength(0);
  });

  it("takes the post off the dismissed list when the read it needed attached the campaign there by caption", async () => {
    const id = await waiting();
    await saveSettings(env.DB, env.ADMIN_PASSWORD, { untaken_dismissed: JSON.stringify([NEW_POST]) });
    w.meta.media = [media(NEW_POST, w.clock.now() - MINUTE, "Comment AGENTS and I'll send it")];
    const { status, body } = await attachTo(id, { media_id: NEW_POST });
    expect(status).toBe(200);
    expect(body).toMatchObject({ attached: true, already: false, media_id: NEW_POST });
    expect(JSON.parse((await setting("untaken_dismissed"))!)).toEqual([]);
  });

  it("answers post_too_old for a post that went up before the wait began", async () => {
    const id = await waiting();
    await cache([media(OLD_POST, w.clock.now() - DAY)]);
    const { status, body } = await attachTo(id, { media_id: OLD_POST });
    expect(status).toBe(409);
    expect(body).toMatchObject({ attached: false, reason: "post_too_old", posted_at: new Date(w.clock.now() - DAY).toISOString() });
    expect(body.waiting_since).toBeTruthy();
    expect((await campaignRow(id))!.media_id).toBeNull();
  });

  it("answers post_taken when another campaign holds the post", async () => {
    const holder = await w.campaign({ mediaId: NEW_POST, keywords: ["OTHER"], videoId: "SF-39" });
    const id = await waiting();
    await cache([media(NEW_POST, w.clock.now() - 2 * MINUTE)]);
    const { status, body } = await attachTo(id, { media_id: NEW_POST });
    expect(status).toBe(409);
    expect(body).toMatchObject({ attached: false, reason: "post_taken", held_by_campaign_id: holder });
    expect((await campaignRow(id))!.media_id).toBeNull();
  });

  it("answers not_waiting for a campaign attached to another post", async () => {
    const id = await w.campaign({ mediaId: OTHER_POST });
    await cache([media(NEW_POST, w.clock.now() - 2 * MINUTE)]);
    const { status, body } = await attachTo(id, { media_id: NEW_POST });
    expect(status).toBe(409);
    expect(body).toMatchObject({ attached: false, reason: "not_waiting", campaign_media_id: OTHER_POST });
    expect((await campaignRow(id))!.media_id).toBe(OTHER_POST);
  });

  it("answers not_waiting when the read it needed attached the campaign by its caption to another post", async () => {
    const id = await waiting();
    w.meta.media = [media(OTHER_POST, w.clock.now() - MINUTE, "Comment AGENTS and I'll send it")];
    const { status, body } = await attachTo(id, { media_id: NEW_POST });
    expect(status).toBe(409);
    expect(body).toMatchObject({ attached: false, reason: "not_waiting", campaign_media_id: OTHER_POST });
  });

  it("answers campaign_off for a waiting campaign that is off", async () => {
    const id = await waiting({ active: false });
    await cache([media(NEW_POST, w.clock.now() - 2 * MINUTE)]);
    const { status, body } = await attachTo(id, { media_id: NEW_POST });
    expect(status).toBe(409);
    expect(body).toMatchObject({ attached: false, reason: "campaign_off", campaign_active: false });
    expect((await campaignRow(id))!.media_id).toBeNull();
  });

  it("attaches a post the owner dismissed, and takes it off the dismissed list", async () => {
    const id = await waiting();
    await cache([media(NEW_POST, w.clock.now() - 2 * MINUTE)]);
    await saveSettings(env.DB, env.ADMIN_PASSWORD, { untaken_dismissed: JSON.stringify([OLD_POST, NEW_POST]) });
    const { status, body } = await attachTo(id, { media_id: NEW_POST });
    expect(status).toBe(200);
    expect(body).toMatchObject({ attached: true, media_id: NEW_POST });
    expect(JSON.parse((await setting("untaken_dismissed"))!)).toEqual([OLD_POST]);
  });

  it("refuses media_id with other fields, or not as a string of digits", async () => {
    const id = await waiting();
    expect((await attachTo(id, { media_id: NEW_POST, name: "x" })).status).toBe(422);
    expect((await attachTo(id, { media_id: 18000000000000040 })).status).toBe(422);
    expect((await attachTo(id, { media_id: "abc" })).status).toBe(422);
    expect((await attachTo(9999, { media_id: NEW_POST })).status).toBe(404);
    expect((await campaignRow(id))!.media_id).toBeNull();
  });

  it("needs the write token", async () => {
    const id = await waiting();
    const res = await w.fetch(`/api/campaigns/${id}`, { method: "POST", headers: { authorization: "Bearer nope", "content-type": "application/json" }, body: JSON.stringify({ media_id: NEW_POST }) });
    expect(res.status).toBe(401);
  });
});
