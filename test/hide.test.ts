import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { listCampaigns } from "../src/campaigns";
import { MetaError } from "../src/meta/client";
import { missedComments } from "../src/missed";
import { failuresSince } from "../src/stats";
import { BASE, FAN, FAN2, OTHER_POST, setupWorld } from "./helpers";

type World = Awaited<ReturnType<typeof setupWorld>>;
let w: World;

beforeEach(async () => {
  w = await setupWorld();
});

const post = (cookie: string, path: string, data: Record<string, string>) =>
  w.fetch(path, { method: "POST", headers: { cookie, origin: BASE, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(data) });
const status = async (id: string) => (await env.DB.prepare("SELECT status, reason FROM comments WHERE id = ?").bind(id).first()) as Record<string, unknown>;
const listed = async (campaignId: number) => (await missedComments(await w.ctx(), await listCampaigns(env.DB, true))).get(campaignId)?.map((m) => m.id) ?? [];
const page = async (cookie: string, location: string) => (await w.fetch(location, { headers: { cookie } })).text();

/** A campaign with one near miss under To check, and a signed-in owner. */
async function nearMiss() {
  const id = await w.campaign();
  const near = w.comment("could you send me the agnets list", FAN);
  await w.sendComment(near);
  const cookie = await w.signIn();
  return { id, near, cookie };
}

describe("Hide under To check", () => {
  it("hides the comment on Instagram, takes it off To check, sends nothing and counts nobody", async () => {
    const { id, near, cookie } = await nearMiss();
    await w.sendComment(w.comment("Did the agents list hold up for you after a week of using it?", FAN2));
    const before = await page(cookie, `/dashboard/campaigns/${id}`);
    expect(before).toContain("Hide</button>");
    expect(before).toContain("hidden for everyone but its writer, who isn&#39;t told");

    const res = await post(cookie, `/dashboard/campaigns/${id}/hide`, { comment_id: near.id });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`/dashboard/campaigns/${id}?hidden=${near.id}#to-check`);
    expect(w.meta.hidden.has(near.id)).toBe(true);
    expect(w.meta.sent).toHaveLength(0);
    expect(await status(near.id)).toMatchObject({ status: "skipped", reason: "hidden on To check" });
    expect(await listed(id)).not.toContain(near.id);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM conversations").first()).toEqual({ n: 0 });
    const logged = await env.DB.prepare("SELECT outcome, campaign_id, detail FROM activity WHERE comment_id = ? AND kind = 'hidden'").bind(near.id).first();
    expect(logged).toEqual({ outcome: "saved", campaign_id: id, detail: "no matching campaign" });

    const after = await page(cookie, res.headers.get("location")!);
    expect(after).toContain("Hidden on Instagram. Nothing was sent");
    expect(after).toContain("Undo</button>");
    expect(after).toContain("To check<span> · 1</span>");

    // Gone from the list for good: hiding again, ignoring and answering all find nothing, and Meta isn't asked twice.
    const calls = w.meta.calls.filter((c) => c === "hideComment").length;
    expect((await post(cookie, `/dashboard/campaigns/${id}/hide`, { comment_id: near.id })).headers.get("location")).toContain("problem=gone");
    expect((await post(cookie, `/dashboard/campaigns/${id}/ignore`, { comment_id: near.id })).headers.get("location")).toContain("problem=gone");
    expect((await post(cookie, `/dashboard/campaigns/${id}/answer`, { comment_id: near.id })).headers.get("location")).toContain("problem=gone");
    expect(w.meta.calls.filter((c) => c === "hideComment").length).toBe(calls);
  });

  it("undoes a hide: the comment shows again on Instagram and comes back to To check", async () => {
    const { id, near, cookie } = await nearMiss();
    await post(cookie, `/dashboard/campaigns/${id}/hide`, { comment_id: near.id });
    const res = await post(cookie, `/dashboard/campaigns/${id}/unhide`, { comment_id: near.id });
    expect(res.headers.get("location")).toBe(`/dashboard/campaigns/${id}?shown=1#to-check`);
    expect(w.meta.hidden.has(near.id)).toBe(false);
    expect(await status(near.id)).toMatchObject({ status: "skipped", reason: "no matching campaign" });
    expect(await listed(id)).toEqual([near.id]);
    expect(await page(cookie, res.headers.get("location")!)).toContain("Shown again on Instagram, and back in To check.");
    // Nothing left to undo, and an old link offers no Undo.
    expect((await post(cookie, `/dashboard/campaigns/${id}/unhide`, { comment_id: near.id })).headers.get("location")).toContain("problem=gone");
    expect(await page(cookie, `/dashboard/campaigns/${id}?hidden=${near.id}`)).not.toContain("Undo</button>");
  });

  it("keeps the comment in To check and says why when Meta refuses, without raising the failure count", async () => {
    const { id, near, cookie } = await nearMiss();
    const cases: [MetaError, string, string][] = [
      [new MetaError("(#10) Application does not have permission for this action", 403, 10), "problem=hide_permission", "needs instagram_manage_comments"],
      [new MetaError("(#4) Application request limit reached", 400, 4), "problem=hide_limit", "try again in a few minutes"],
      [new MetaError("Error validating access token", 401, 190), "problem=hide_token", "reconnect on the setup page"],
      [new MetaError("Something Meta has no words for", 400, 1234), "problem=hide_refused", "the activity log has Meta&#39;s reason"],
    ];
    for (const [err, key, words] of cases) {
      w.meta.failNext("hideComment", err);
      const res = await post(cookie, `/dashboard/campaigns/${id}/hide`, { comment_id: near.id });
      expect(res.headers.get("location")).toBe(`/dashboard/campaigns/${id}?${key}#to-check`);
      expect(await page(cookie, res.headers.get("location")!)).toContain(words);
      expect(await status(near.id)).toMatchObject({ status: "skipped", reason: "no matching campaign" });
      expect(await listed(id)).toEqual([near.id]);
    }
    expect(w.meta.hidden.size).toBe(0);
    const refused = await env.DB.prepare("SELECT COUNT(*) AS n FROM activity WHERE kind = 'hidden' AND outcome = 'failed'").first();
    expect(refused).toEqual({ n: cases.length });
    expect(await failuresSince(await w.ctx(), 0)).toBe(0);
    const reasons = await env.DB.prepare("SELECT reason FROM activity WHERE kind = 'hidden' ORDER BY id").all();
    expect(reasons.results.map((r) => r.reason)).toEqual([
      "could not hide: instagram_manage_comments missing from the Meta login configuration",
      "could not hide: Meta rate limit or outage",
      "could not hide: token expired or revoked: reconnect Instagram on /setup",
      "could not hide: Meta refused",
    ]);
  });

  it("says the comment is gone when Instagram no longer has it, and keeps it listed", async () => {
    const { id, near, cookie } = await nearMiss();
    w.meta.comments.delete(near.id);
    const res = await post(cookie, `/dashboard/campaigns/${id}/hide`, { comment_id: near.id });
    expect(res.headers.get("location")).toBe(`/dashboard/campaigns/${id}?problem=hide_deleted#to-check`);
    expect(await page(cookie, res.headers.get("location")!)).toContain("it was probably deleted");
    expect(await status(near.id)).toMatchObject({ status: "skipped", reason: "no matching campaign" });
    expect(await listed(id)).toEqual([near.id]);
  });

  it("hides only comments the campaign itself lists, and asks Meta nothing otherwise", async () => {
    const { near, cookie } = await nearMiss();
    const other = await w.campaign({ name: "Gear", keywords: ["GEAR"], mediaId: OTHER_POST });
    expect((await post(cookie, `/dashboard/campaigns/${other}/hide`, { comment_id: near.id })).headers.get("location")).toContain("problem=gone");
    expect(w.meta.calls).not.toContain("hideComment");
    expect(await status(near.id)).toMatchObject({ reason: "no matching campaign" });
  });

  it("only hides on a signed-in, same-site POST", async () => {
    const { id, near, cookie } = await nearMiss();
    expect((await w.fetch(`/dashboard/campaigns/${id}/hide`, { headers: { cookie } })).status).toBe(404);
    const crossSite = await w.fetch(`/dashboard/campaigns/${id}/hide`, {
      method: "POST",
      headers: { cookie, origin: "https://evil.example", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ comment_id: near.id }),
    });
    expect(crossSite.status).toBe(403);
    const signedOut = await w.fetch(`/dashboard/campaigns/${id}/hide`, {
      method: "POST",
      headers: { origin: BASE, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ comment_id: near.id }),
    });
    expect(signedOut.status).toBe(303);
    expect(w.meta.hidden.size).toBe(0);
  });
});
