import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { listCampaigns } from "../src/campaigns";
import { MetaError } from "../src/meta/client";
import { hideAllMissed, missedComments } from "../src/missed";
import { failuresSince } from "../src/stats";
import { BASE, FAN, FAN2, OTHER_POST, setupWorld } from "./helpers";

type World = Awaited<ReturnType<typeof setupWorld>>;
let w: World;

beforeEach(async () => {
  w = await setupWorld();
});

const post = (cookie: string, path: string, data: Record<string, string>) =>
  w.fetch(path, { method: "POST", headers: { cookie, origin: BASE, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(data) });
const reason = async (id: string) => ((await env.DB.prepare("SELECT reason FROM comments WHERE id = ?").bind(id).first()) as { reason: string }).reason;
const listed = async (campaignId: number) => (await missedComments(await w.ctx(), await listCampaigns(env.DB))).get(campaignId)?.map((m) => m.id) ?? [];
const page = async (cookie: string, location: string) => (await w.fetch(location, { headers: { cookie } })).text();
const hideCalls = () => w.meta.calls.filter((c) => c === "hideComment").length;
const SPAMMER = FAN;

/** A campaign with `n` spam comments from one account under To check, oldest first, and one real comment from someone else. */
async function spam(n: number) {
  const id = await w.campaign();
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const c = w.comment(`Make your agents text sound human, try humanizer${i} dot example`, SPAMMER, { ago: (n - i) * 60_000 });
    await w.sendComment(c);
    ids.push(c.id);
  }
  const real = w.comment("could you send me the agnets list", FAN2);
  await w.sendComment(real);
  const cookie = await w.signIn();
  return { id, ids, real: real.id, cookie };
}

describe("Hide all from one account under To check", () => {
  it("hides every comment from the account that To check lists, on every campaign, in one batch, and offers Undo for each", async () => {
    const { id, ids, real, cookie } = await spam(3);
    const other = await w.campaign({ name: "Gear", keywords: ["GEAR"], mediaId: OTHER_POST });
    const there = w.comment("Make your gear text sound human, try humanizer dot example", SPAMMER, { media: OTHER_POST });
    await w.sendComment(there);
    expect(await listed(other)).toEqual([there.id]);

    const before = await page(cookie, `/dashboard/campaigns/${id}`);
    expect(before.split("Hide all from @invented_fan</button>")).toHaveLength(4);
    expect(before).not.toContain("Hide all from @another_invented_fan");
    expect(before).toContain("Hide all 4 comments from @invented_fan on Instagram, 1 of them under other campaigns? They are hidden for everyone but their writer");

    const res = await post(cookie, `/dashboard/campaigns/${id}/hide-all`, { from_id: SPAMMER.id });
    expect(res.status).toBe(303);
    const location = res.headers.get("location")!;
    expect(location).toMatch(new RegExp(`^/dashboard/campaigns/${id}\\?hidden_from=${SPAMMER.id}&since=\\d+&hid=4#to-check$`));
    for (const c of [...ids, there.id]) {
      expect(w.meta.hidden.has(c)).toBe(true);
      expect(await reason(c)).toBe("hidden on To check");
    }
    expect(w.meta.sent).toHaveLength(0);
    expect(await listed(id)).toEqual([real]);
    expect(await listed(other)).toEqual([]);
    const logged = await env.DB.prepare("SELECT comment_id, campaign_id, outcome, detail FROM activity WHERE kind = 'hidden' ORDER BY id").all();
    expect(logged.results).toEqual([
      ...ids.map((c) => ({ comment_id: c, campaign_id: id, outcome: "saved", detail: "no matching campaign" })),
      { comment_id: there.id, campaign_id: other, outcome: "saved", detail: "no matching campaign" },
    ]);

    const after = await page(cookie, location);
    expect(after).toContain("Hidden on Instagram: 4 comments from @invented_fan. Nothing was sent, and @invented_fan isn&#39;t told.");
    expect(after.split("Undo</button>")).toHaveLength(5);
    expect(after).toContain(`action="/dashboard/campaigns/${other}/unhide"`);

    // Each comment's own Undo still works after a bulk hide.
    const undo = await post(cookie, `/dashboard/campaigns/${id}/unhide`, { comment_id: ids[1]! });
    expect(undo.headers.get("location")).toBe(`/dashboard/campaigns/${id}?shown=1#to-check`);
    expect(w.meta.hidden.has(ids[1]!)).toBe(false);
    expect(await listed(id)).toContain(ids[1]);
    expect((await page(cookie, location)).split("Undo</button>")).toHaveLength(4);
    // Hidden again, it still gets one Undo, not one per hide.
    await post(cookie, `/dashboard/campaigns/${id}/hide`, { comment_id: ids[1]! });
    expect((await page(cookie, location)).split("Undo</button>")).toHaveLength(5);
  });

  it("keeps D1 to a fixed number of queries however many comments it hides", async () => {
    const { id } = await spam(12);
    const ctx = await w.ctx();
    const start = ctx.budget.queries;
    const result = await hideAllMissed(ctx, id, SPAMMER.id);
    expect(result).toMatchObject({ hidden: 12, refused: {}, stop: null, left: 0 });
    expect(ctx.budget.queries - start).toBeLessThanOrEqual(4);
    expect(ctx.budget.used).toBe(12);
  });

  it("stops at the request's own limit on Meta calls and says how many are left", async () => {
    const { id } = await spam(3);
    const ctx = await w.ctx();
    ctx.budget.used = ctx.budget.limit - 2;
    const result = await hideAllMissed(ctx, id, SPAMMER.id);
    expect(result).toMatchObject({ hidden: 2, stop: "budget", left: 1 });
    expect(hideCalls()).toBe(2);
  });

  it("goes on past a comment Meta refuses, keeps it listed, and counts it", async () => {
    const { id, ids, real, cookie } = await spam(3);
    w.meta.comments.delete(ids[1]!);
    const res = await post(cookie, `/dashboard/campaigns/${id}/hide-all`, { from_id: SPAMMER.id });
    const location = res.headers.get("location")!;
    expect(location).toContain("&hid=2&refused=deleted%3A1#to-check");
    expect(location).not.toContain("stop=");
    expect(hideCalls()).toBe(3);
    expect(w.meta.hidden.has(ids[0]!)).toBe(true);
    expect(w.meta.hidden.has(ids[2]!)).toBe(true);
    expect(await reason(ids[1]!)).toBe("no matching campaign");
    expect((await listed(id)).sort()).toEqual([ids[1]!, real].sort());
    const failed = await env.DB.prepare("SELECT comment_id, reason FROM activity WHERE kind = 'hidden' AND outcome = 'failed'").all();
    expect(failed.results).toEqual([{ comment_id: ids[1], reason: "could not hide: comment not found, probably deleted" }]);
    expect(await failuresSince(await w.ctx(), 0)).toBe(0);

    const after = await page(cookie, location);
    expect(after).toContain("Hidden on Instagram: 2 comments from @invented_fan.");
    expect(after).toContain("Meta refused 1: Instagram can&#39;t find the comment any more, probably deleted, and Ignore takes it off the list. It stays under To check");
    expect(after).not.toContain("Stopped");
  });

  it("stops at the first rate-limit refusal rather than ask Meta again, and says how many are left", async () => {
    const { id, ids, cookie } = await spam(4);
    const real = w.meta.hideComment.bind(w.meta);
    let n = 0;
    w.meta.hideComment = async (commentId: string, hide: boolean) => {
      if (++n === 2) {
        w.meta.calls.push("hideComment");
        throw new MetaError("(#4) Application request limit reached", 400, 4);
      }
      return real(commentId, hide);
    };
    const res = await post(cookie, `/dashboard/campaigns/${id}/hide-all`, { from_id: SPAMMER.id });
    const location = res.headers.get("location")!;
    expect(location).toContain("&hid=1&refused=limit%3A1&stop=limit&left=2#to-check");
    expect(hideCalls()).toBe(2);
    expect(w.meta.hidden.has(ids[0]!)).toBe(true);
    for (const c of ids.slice(1)) expect(await reason(c)).toBe("no matching campaign");
    const after = await page(cookie, location);
    expect(after).toContain("Hidden on Instagram: 1 comment from @invented_fan.");
    expect(after).toContain("Meta refused 1: Meta&#39;s rate limit or an outage.");
    expect(after).toContain("Stopped there rather than ask Meta again: 2 comments not tried yet. Try again in a few minutes.");

    // Pressed again once Meta answers, it hides the rest.
    const again = await post(cookie, `/dashboard/campaigns/${id}/hide-all`, { from_id: SPAMMER.id });
    expect(again.headers.get("location")).toContain("&hid=3#to-check");
    for (const c of ids) expect(w.meta.hidden.has(c)).toBe(true);
  });

  it("shows no Hide all for an account with a single comment listed, and asks Meta nothing for an account with none", async () => {
    const id = await w.campaign();
    await w.sendComment(w.comment("could you send me the agnets list", FAN));
    await w.sendComment(w.comment("Did the agents list hold up for you after a week of using it?", FAN2));
    const cookie = await w.signIn();
    const html = await page(cookie, `/dashboard/campaigns/${id}`);
    expect(html).toContain("Hide</button>");
    expect(html).not.toContain("/hide-all");
    const res = await post(cookie, `/dashboard/campaigns/${id}/hide-all`, { from_id: "900000000000999" });
    expect(res.headers.get("location")).toBe(`/dashboard/campaigns/${id}?problem=gone#to-check`);
    expect(w.meta.calls).not.toContain("hideComment");
  });

  it("only hides on a signed-in, same-site POST", async () => {
    const { id } = await spam(2);
    expect((await w.fetch(`/dashboard/campaigns/${id}/hide-all`, { headers: { cookie: await w.signIn() } })).status).toBe(404);
    const crossSite = await w.fetch(`/dashboard/campaigns/${id}/hide-all`, {
      method: "POST",
      headers: { cookie: await w.signIn(), origin: "https://evil.example", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ from_id: SPAMMER.id }),
    });
    expect(crossSite.status).toBe(403);
    const signedOut = await w.fetch(`/dashboard/campaigns/${id}/hide-all`, {
      method: "POST",
      headers: { origin: BASE, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ from_id: SPAMMER.id }),
    });
    expect(signedOut.status).toBe(303);
    expect(w.meta.hidden.size).toBe(0);
  });
});
