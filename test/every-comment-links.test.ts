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
const arrow = (href: string) => `<a href="${href}" ${NEW_TAB} title="View comment on Instagram" aria-label="View comment on Instagram">↗</a>`;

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
  it("links an answered comment's writer and the comment, in a new tab, with no post link on the row", async () => {
    await setPermalink("https://www.instagram.com/reel/XyZ987/");
    const { c, table } = await everyComment("agents", FAN, "answered");
    expect(table).toContain("answered");
    expect(table).toContain(`<a href="https://www.instagram.com/invented_fan/" ${NEW_TAB}>@invented_fan</a>`);
    expect(table).toContain(arrow(`https://www.instagram.com/p/XyZ987/c/${c.id}/`));
    expect(table).not.toContain("View post");
    expect(table).not.toContain("https://www.instagram.com/reel/XyZ987/\"");
  });

  it("links a skipped comment the same way", async () => {
    await setPermalink("https://www.instagram.com/p/Abc_12-3/");
    const { c, table } = await everyComment("what a nice video", FAN, "skipped");
    expect(table).toContain("skipped");
    expect(table).toContain(`>@invented_fan</a>`);
    expect(table).toContain(arrow(`https://www.instagram.com/p/Abc_12-3/c/${c.id}/`));
    // The arrow sits in its own column right after the comment, before what happened.
    const comment = table.indexOf("what a nice video</td>");
    const at = table.indexOf("↗");
    expect(comment).toBeGreaterThan(-1);
    expect(at).toBeGreaterThan(comment);
    expect(table.indexOf(`<span class="pill skipped">`)).toBeGreaterThan(at);
    expect(table).toContain("<th>Comment</th><th></th><th>What happened</th>");
  });

  it("shows no profile link when the username is unknown, and still links the comment", async () => {
    await setPermalink("https://www.instagram.com/p/Abc_12-3/");
    const { c, table } = await everyComment("what a nice video", { id: "900000000000009" });
    expect(table).not.toMatch(/href="https:\/\/www\.instagram\.com\/[^"]*\/" target="_blank" rel="noopener noreferrer">@/);
    expect(table).not.toContain("https://www.instagram.com/undefined/");
    expect(table).toContain(`/p/Abc_12-3/c/${c.id}/`);
  });

  it("shows no comment link when the permalink is missing", async () => {
    await setPermalink(null);
    const { table } = await everyComment("what a nice video", FAN);
    expect(table).toContain(">@invented_fan</a>");
    expect(table).toContain("what a nice video");
    expect(table).not.toContain("↗");
  });

  it("shows no comment link when the permalink isn't a post address", async () => {
    await setPermalink("https://www.instagram.com/stories/someone/1/");
    const { table } = await everyComment("what a nice video", FAN);
    expect(table).not.toContain("↗");
  });

  it("encodes and escapes an odd username", async () => {
    const { table } = await everyComment("what a nice video", { id: "900000000000010", username: `odd"<b>&'name x` });
    expect(table).toContain(`href="https://www.instagram.com/odd%22%3Cb%3E%26&#39;name%20x/"`);
    expect(table).toContain(">@odd&quot;&lt;b&gt;&amp;&#39;name x</a>");
    expect(table).not.toContain(`odd"<b>`);
  });
});
