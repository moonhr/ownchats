import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { campaignCounts, campaignRecent, campaignResults, listActivity } from "../src/stats";
import { FOLLOW_PAYLOAD_PREFIX, OPEN_PAYLOAD_PREFIX } from "../src/campaigns";
import { MetaError } from "../src/meta/client";
import { refusedSends } from "../src/refused";
import { DAY, HOUR, MINUTE } from "../src/time";
import { BASE, FAN, FAN2, OTHER_POST, REEL, setupWorld } from "./helpers";

// Everything here is invented.

const form = (cookie: string): RequestInit => ({
  method: "POST",
  headers: { cookie, origin: BASE, "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(),
});

describe("a new campaign after the newest one was deleted", () => {
  let w: Awaited<ReturnType<typeof setupWorld>>;
  beforeEach(async () => {
    w = await setupWorld();
  });

  const remove = async (id: number) => w.fetch(`/dashboard/campaigns/${id}/delete`, form(await w.signIn()));
  const successor = () => w.campaign({ name: "Garden guide", keywords: ["GARDEN"], mediaId: OTHER_POST });

  it("gets a number of its own, with none of the log or counts of the deleted one", async () => {
    await w.lead_webhook();
    const old = await w.campaign({ emailMode: "first" });
    await w.sendComment(w.comment("agents", FAN));
    await w.tap(FAN.id, `${OPEN_PAYLOAD_PREFIX}${old}`);
    await w.sendDm(FAN.id, "fan@example.com");
    w.meta.failNext("sendPrivateReply", new MetaError("This person isn't available right now", 400, 551));
    await w.sendComment(w.comment("agents", FAN2));
    const counts = (await campaignCounts(await w.ctx())).get(old)!;
    expect(counts).toMatchObject({ taps: 1, emails: 1, failed: 1 });

    await remove(old);
    const next = await successor();

    expect(next).toBeGreaterThan(old);
    const ctx = await w.ctx();
    expect((await campaignCounts(ctx)).get(next)).toBeUndefined();
    expect((await campaignRecent(ctx)).get(next)).toBeUndefined();
    expect(await listActivity(ctx, { campaignId: next })).toEqual([]);
    const results = await campaignResults(ctx, { id: next, mediaId: OTHER_POST });
    expect(results.month.total).toBe(0);
    expect(results.failures).toEqual([]);
    expect(results.lastDay).toEqual({ dmsSent: 0, taps: 0, emails: 0, links: 0, clicks: 0 });
    // The deleted campaign's email is still in Leads, under its own number and no campaign's name.
    const csv = await env.DB.prepare("SELECT l.campaign_id, c.name FROM leads l LEFT JOIN campaigns c ON c.id = l.campaign_id").first();
    expect(csv).toEqual({ campaign_id: old, name: null });
    // The activity page says the log's campaign is gone.
    const log = await (await w.fetch("/dashboard/activity", { headers: { cookie: await w.signIn() } })).text();
    expect(log).toContain(`deleted campaign ${old}`);
  });

  it("does not send its DM for a comment the deleted campaign was still trying to answer", async () => {
    const old = await w.campaign();
    // Meta refuses for a passing reason, so the comment waits under the old campaign's number.
    w.meta.failNext("sendPrivateReply", new MetaError("Application request limit reached", 403, 4));
    const comment = w.comment("agents", FAN);
    await w.sendComment(comment);
    expect(await env.DB.prepare("SELECT status, campaign_id FROM comments").first()).toEqual({ status: "queued", campaign_id: old });

    await remove(old);
    const next = await successor();
    expect((await refusedSends(await w.ctx(), [next])).get(next)).toBeUndefined();
    w.clock.advance(HOUR);
    await w.cron();

    expect(w.meta.sentTo(comment.id)).toEqual([]);
    expect(await env.DB.prepare("SELECT status, reason, campaign_id FROM comments").first()).toEqual({
      status: "skipped",
      reason: "no matching campaign",
      campaign_id: null,
    });
  });

  it("is not moved on by a button the deleted campaign sent", async () => {
    const old = await w.campaign();
    await w.sendComment(w.comment("agents", FAN));
    await remove(old);
    const next = await successor();
    w.clock.advance(MINUTE);
    await w.sendComment(w.comment("garden", FAN, { media: OTHER_POST }));
    const sent = w.meta.sent.length;

    await w.tap(FAN.id, `${OPEN_PAYLOAD_PREFIX}${old}`);
    await w.tap(FAN.id, `${FOLLOW_PAYLOAD_PREFIX}${old}`);

    expect(w.meta.sent.length).toBe(sent);
    expect(await env.DB.prepare("SELECT campaign_id, state FROM conversations").first()).toEqual({ campaign_id: next, state: "opened" });
    expect((await w.activity()).filter((a) => a.reason === "no conversation for this button")).toHaveLength(2);
  });

  it("never reuses a number, however the campaign is added", async () => {
    const first = await w.campaign();
    await remove(first);
    // Added by hand, straight into the database.
    const row = await env.DB.prepare("INSERT INTO campaigns (name, created_at, updated_at) VALUES ('By hand', 1, 1) RETURNING id").first<{ id: number }>();
    expect(row!.id).toBeGreaterThan(first);
  });
});

/** The database of a copy made before migration 0020, filled in, then brought up to date. */
describe("upgrading a copy that already used a number twice", () => {
  const db = env.UPGRADE_DB;
  const before = () => env.TEST_MIGRATIONS.filter((m) => m.name < "0020");
  const NOW = Date.now();
  /** The campaign that took the deleted one's number, made two days ago. */
  const START = NOW - 2 * DAY;
  /** The deleted campaign's time. */
  const THEN = START - 3 * DAY;

  const run = (sql: string, ...binds: unknown[]) => db.prepare(sql).bind(...binds);
  const rows = async <T = Record<string, unknown>>(sql: string) => (await db.prepare(sql).all<T>()).results;
  const campaign = (id: number, createdAt: number, name = "Invented campaign") =>
    run("INSERT INTO campaigns (id, name, keywords, created_at, updated_at, links, follow_button) VALUES (?, ?, '[\"WORD\"]', ?, ?, '[]', 'Done')", id, name, createdAt, createdAt);
  const activity = (tag: string, campaignId: number, at: number, kind = "tap", outcome = "received", who = "p1", comment: string | null = null) =>
    run("INSERT INTO activity (at, kind, outcome, reason, campaign_id, comment_id, ig_user_id) VALUES (?, ?, ?, ?, ?, ?, ?)", at, kind, outcome, tag, campaignId, comment, who);
  const comment = (id: string, campaignId: number, receivedAt: number, status = "done") =>
    run("INSERT INTO comments (id, media_id, from_id, text, commented_at, received_at, source, status, campaign_id) VALUES (?, 'm', 'p', 'word', ?, ?, 'webhook', ?, ?)", id, receivedAt, receivedAt, status, campaignId);
  const conversation = (campaignId: number, person: string, createdAt: number) =>
    run("INSERT INTO conversations (campaign_id, ig_user_id, trigger, state, created_at, updated_at) VALUES (?, ?, 'comment', 'done', ?, ?)", campaignId, person, createdAt, createdAt);
  const lead = (campaignId: number, person: string, consentedAt: number) =>
    run("INSERT INTO leads (campaign_id, ig_user_id, email, consent_text, consented_at) VALUES (?, ?, ?, 'Invented consent', ?)", campaignId, person, `${person}@example.com`, consentedAt);
  const delivery = (id: string, campaignId: number, createdAt: number) =>
    run("INSERT INTO deliveries (id, event, payload, campaign_id, status, created_at, updated_at) VALUES (?, 'lead.created', '{}', ?, 'failed', ?, ?)", id, campaignId, createdAt, createdAt);
  const link = (id: string, campaignId: number, conversationId: number | null, createdAt: number) =>
    run("INSERT INTO tracked_links (id, conversation_id, campaign_id, link_index, url, created_at) VALUES (?, ?, ?, 0, 'https://example.com', ?)", id, conversationId, campaignId, createdAt);

  /** Drops everything, then builds the schema as it was before 0020. */
  async function oldCopy() {
    const tables = await rows<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'");
    if (tables.length) await db.batch(tables.map((t) => db.prepare(`DROP TABLE ${t.name}`)));
    await applyD1Migrations(db, before());
  }
  const upgrade = () => applyD1Migrations(db, env.TEST_MIGRATIONS);
  const columns = () => rows("SELECT name, type, \"notnull\", dflt_value, pk FROM pragma_table_info('campaigns') ORDER BY cid");
  const nextNumber = async () => (await db.prepare("INSERT INTO campaigns (name, created_at, updated_at) VALUES ('Next', 1, 1) RETURNING id").first<{ id: number }>())!.id;

  beforeEach(oldCopy);

  it("keeps every campaign and column as it was", async () => {
    await db.batch([campaign(1, THEN, "Kept"), campaign(4, START)]);
    const shape = await columns();
    const data = await rows("SELECT * FROM campaigns ORDER BY id");

    // 0020 alone, which makes the table again: later migrations add columns of their own.
    await applyD1Migrations(db, env.TEST_MIGRATIONS.filter((m) => m.name < "0021"));

    expect(await columns()).toEqual(shape);
    expect(await rows("SELECT * FROM campaigns ORDER BY id")).toEqual(data);
    expect(await rows("SELECT name FROM sqlite_master WHERE name IN ('campaigns_before', 'campaign_starts')")).toEqual([]);

    await upgrade();
    expect(await rows("SELECT id, trial, trial_of FROM campaigns ORDER BY id")).toEqual([
      { id: 1, trial: 0, trial_of: "" },
      { id: 4, trial: 0, trial_of: "" },
    ]);
    expect(await nextNumber()).toBe(5);
  });

  it("starts a new copy at 1", async () => {
    await upgrade();
    expect(await nextNumber()).toBe(1);
  });

  it.each([
    ["the log", () => activity("old", 9, THEN)],
    ["a comment", () => comment("c", 9, THEN)],
    ["an email", () => lead(9, "p", THEN)],
    ["a webhook delivery", () => delivery("d", 9, THEN)],
    ["a sent link", () => link("l", 9, null, THEN)],
  ])("does not give out a deleted campaign's number that only %s remembers", async (_what, row) => {
    await db.batch([campaign(2, THEN), row()]);
    await upgrade();
    expect(await nextNumber()).toBe(10);
  });

  it("marks the earlier campaign's rows as a deleted campaign's, and keeps the new one's", async () => {
    const OLD_DELIVERY = "11111111-1111-4111-8111-111111111111";
    const NEW_DELIVERY = "22222222-2222-4222-8222-222222222222";
    await db.batch([
      campaign(3, START),
      // Only the new campaign has conversations: the deleted one's went with it.
      conversation(3, "new-person", START + HOUR),
      conversation(3, "known-email", START + HOUR),
      conversation(3, "came-back", START + HOUR),

      activity("old tap", 3, THEN),
      activity("new tap", 3, START + HOUR),

      comment("old-done", 3, THEN),
      comment("old-waiting", 3, THEN, "queued"),
      activity("old refusal", 3, THEN, "private_reply", "failed", "p", "old-waiting"),
      // Came in before the new campaign, which then handled it: answered from To check, say.
      comment("early-handled", 3, START - HOUR),
      activity("answered from To check", 3, START + HOUR, "private_reply", "sent", "p", "early-handled"),
      comment("new-done", 3, START + HOUR),

      // The earlier campaign's emails: someone the new one never talked to, and someone it did.
      lead(3, "gone-person", THEN),
      lead(3, "came-back", THEN),
      // The new campaign's: saved since it began, and "Email it to me", which keeps the earlier consent's date.
      lead(3, "new-person", START + HOUR),
      lead(3, "known-email", THEN),
      activity("email saved", 3, START + HOUR, "email", "saved", "known-email"),

      delivery(OLD_DELIVERY, 3, THEN),
      delivery(NEW_DELIVERY, 3, START + HOUR),
      // The old delivery's last retry, after the new campaign began.
      run("INSERT INTO activity (at, kind, outcome, reason, campaign_id, detail) VALUES (?, 'lead_webhook', 'failed', 'old retry', 3, ?)", START + HOUR, `${OLD_DELIVERY}, attempt 8 of 8`),
      run("INSERT INTO activity (at, kind, outcome, reason, campaign_id, detail) VALUES (?, 'lead_webhook', 'sent', 'new delivery', 3, ?)", START + HOUR, `${NEW_DELIVERY}, attempt 1 of 8`),

      link("old-link", 3, null, THEN),
      link("new-link", 3, 1, START + HOUR),
    ]);

    await upgrade();

    expect(await rows("SELECT reason, campaign_id FROM activity ORDER BY id")).toEqual([
      { reason: "old tap", campaign_id: -3 },
      { reason: "new tap", campaign_id: 3 },
      { reason: "old refusal", campaign_id: -3 },
      { reason: "answered from To check", campaign_id: 3 },
      { reason: "email saved", campaign_id: 3 },
      { reason: "old retry", campaign_id: -3 },
      { reason: "new delivery", campaign_id: 3 },
    ]);
    expect(await rows("SELECT id, campaign_id FROM comments ORDER BY id")).toEqual([
      { id: "early-handled", campaign_id: 3 },
      { id: "new-done", campaign_id: 3 },
      { id: "old-done", campaign_id: -3 },
      { id: "old-waiting", campaign_id: -3 },
    ]);
    expect(await rows("SELECT ig_user_id, campaign_id FROM leads ORDER BY ig_user_id")).toEqual([
      { ig_user_id: "came-back", campaign_id: -3 },
      { ig_user_id: "gone-person", campaign_id: -3 },
      { ig_user_id: "known-email", campaign_id: 3 },
      { ig_user_id: "new-person", campaign_id: 3 },
    ]);
    expect(await rows("SELECT id, campaign_id FROM deliveries ORDER BY id")).toEqual([
      { id: OLD_DELIVERY, campaign_id: -3 },
      { id: NEW_DELIVERY, campaign_id: 3 },
    ]);
    expect(await rows("SELECT id, campaign_id FROM tracked_links ORDER BY id")).toEqual([
      { id: "new-link", campaign_id: 3 },
      { id: "old-link", campaign_id: -3 },
    ]);
    expect(await nextNumber()).toBe(4);
  });

  it("keeps an email it can't tell apart once the log no longer covers the campaign", async () => {
    const long = NOW - 120 * DAY;
    await db.batch([campaign(3, long), conversation(3, "talked-to", long + HOUR), lead(3, "talked-to", long - DAY), lead(3, "never-talked-to", long - DAY)]);
    await upgrade();
    expect(await rows("SELECT ig_user_id, campaign_id FROM leads ORDER BY ig_user_id")).toEqual([
      { ig_user_id: "never-talked-to", campaign_id: -3 },
      { ig_user_id: "talked-to", campaign_id: 3 },
    ]);
  });

  it("leaves a campaign alone when its creation date is later than its own conversations", async () => {
    await db.batch([campaign(3, START), conversation(3, "p1", THEN), activity("kept", 3, THEN), comment("kept", 3, THEN), lead(3, "p2", THEN)]);
    await upgrade();
    for (const table of ["activity", "comments", "leads"]) expect(await rows(`SELECT campaign_id FROM ${table}`)).toEqual([{ campaign_id: 3 }]);
  });

  it("leaves a deleted campaign's rows as they are while no campaign has its number", async () => {
    await db.batch([campaign(1, THEN), activity("deleted", 2, THEN), lead(2, "p", THEN)]);
    await upgrade();
    expect(await rows("SELECT campaign_id FROM activity")).toEqual([{ campaign_id: 2 }]);
    expect(await rows("SELECT campaign_id FROM leads")).toEqual([{ campaign_id: 2 }]);
    expect(await nextNumber()).toBe(3);
  });
});
