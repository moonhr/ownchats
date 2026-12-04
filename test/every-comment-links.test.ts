import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { FAN, REEL, setupWorld } from "./helpers";

type World = Awaited<ReturnType<typeof setupWorld>>;
let w: World;

beforeEach(async () => {
  w = await setupWorld();
});

const setPermalink = (permalink: string | null) =>
  env.DB.prepare("INSERT INTO media_stats (media_id, fetched_at, permalink) VALUES (?1, 0, ?2) ON CONFLICT(media_id) DO UPDATE SET permalink = ?2")
    .bind(REEL, permalink)
    .run();

const NEW_TAB = `target="_blank" rel="noopener noreferrer"`;

/** One comment from `from` on a campaign, and the campaign's Every comment table under `show`. */
async function everyComment(text: string, from: { id: string; username?: string }, show = "all") {
  const id = await w.campaign();
  const c = w.comment(text, from as { id: string; username: string });
  await w.sendComment(c);
  const cookie = await w.signIn();
  const page = await (await w.fetch(`/dashboard/campaigns/${id}?show=${show}`, { headers: { cookie } })).text();
  const start = page.indexOf(`<h2 id="comments">Every comment</h2>`);
  expect(start).toBeGreaterThan(-1);
  const table = page.slice(start, page.indexOf("Activity log for this campaign", start));
  return { c, table };
}

describe("links in Every comment", () => {
  it("links an answered comment's writer, post and comment, in a new tab", async () => {
    await setPermalink("https://www.instagram.com/reel/XyZ987/");
    const { c, table } = await everyComment("agents", FAN, "answered");
    expect(table).toContain("answered");
    expect(table).toContain(`<a href="https://www.instagram.com/invented_fan/" ${NEW_TAB}>@invented_fan</a>`);
    expect(table).toContain(`<a href="https://www.instagram.com/reel/XyZ987/" ${NEW_TAB}>View post</a>`);
    expect(table).toContain(`<a href="https://www.instagram.com/p/XyZ987/c/${c.id}/" ${NEW_TAB}>View comment</a>`);
  });

  it("links a skipped comment the same way", async () => {
    await setPermalink("https://www.instagram.com/p/Abc_12-3/");
    const { c, table } = await everyComment("what a nice video", FAN, "skipped");
    expect(table).toContain("skipped");
    expect(table).toContain(`>@invented_fan</a>`);
    expect(table).toContain(`<a href="https://www.instagram.com/p/Abc_12-3/c/${c.id}/" ${NEW_TAB}>View comment</a>`);
  });

  it("shows no profile link when the username is unknown, and still links the post", async () => {
    await setPermalink("https://www.instagram.com/p/Abc_12-3/");
    const { c, table } = await everyComment("what a nice video", { id: "900000000000009" });
    expect(table).not.toMatch(/href="https:\/\/www\.instagram\.com\/[^"]*\/" target="_blank" rel="noopener noreferrer">@/);
    expect(table).not.toContain("https://www.instagram.com/undefined/");
    expect(table).toContain(`/p/Abc_12-3/c/${c.id}/`);
  });

  it("shows neither post link when the permalink is missing", async () => {
    await setPermalink(null);
    const { table } = await everyComment("what a nice video", FAN);
    expect(table).toContain(">@invented_fan</a>");
    expect(table).toContain("what a nice video");
    expect(table).not.toContain("View post");
    expect(table).not.toContain("View comment");
  });

  it("shows neither post link when the permalink isn't a post address", async () => {
    await setPermalink("https://www.instagram.com/stories/someone/1/");
    const { table } = await everyComment("what a nice video", FAN);
    expect(table).not.toContain("View post");
  });

  it("encodes and escapes an odd username", async () => {
    const { table } = await everyComment("what a nice video", { id: "900000000000010", username: `odd"<b>&'name x` });
    expect(table).toContain(`href="https://www.instagram.com/odd%22%3Cb%3E%26&#39;name%20x/"`);
    expect(table).toContain(">@odd&quot;&lt;b&gt;&amp;&#39;name x</a>");
    expect(table).not.toContain(`odd"<b>`);
  });
});
