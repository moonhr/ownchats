import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { postLinks, profileUrl } from "../src/missed";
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

/** A campaign with one near miss under To check from `from`, and the campaign's page. */
async function toCheck(from: { id: string; username?: string }) {
  const id = await w.campaign();
  const near = w.comment("could you send me the agnets list", from as { id: string; username: string });
  await w.sendComment(near);
  const cookie = await w.signIn();
  const page = await (await w.fetch(`/dashboard/campaigns/${id}`, { headers: { cookie } })).text();
  const section = page.slice(page.indexOf("To check<span>"));
  return { near, section };
}

describe("links under To check", () => {
  it("links a known writer's name to their Instagram profile, in a new tab", async () => {
    const { section } = await toCheck(FAN);
    expect(section).toContain(`<a href="https://www.instagram.com/invented_fan/" target="_blank" rel="noopener noreferrer">@invented_fan</a>`);
  });

  it("shows no profile link when the username is unknown", async () => {
    const { section } = await toCheck({ id: "900000000000009" });
    expect(section).toContain("<b>Someone <span");
    expect(section).not.toContain("https://www.instagram.com/undefined/");
    expect(section).not.toMatch(/href="https:\/\/www\.instagram\.com\/[^"]*\/" target="_blank" rel="noopener noreferrer">@/);
  });

  it("encodes and escapes an odd username", async () => {
    const { section } = await toCheck({ id: "900000000000010", username: `odd"<b>&'name x` });
    expect(section).toContain(`href="https://www.instagram.com/odd%22%3Cb%3E%26&#39;name%20x/"`);
    expect(section).toContain(">@odd&quot;&lt;b&gt;&amp;&#39;name x</a>");
    expect(section).not.toContain(`odd"<b>`);
  });

  it("links the post and the comment from a /p/ permalink", async () => {
    await setPermalink("https://www.instagram.com/p/Abc_12-3/");
    const { near, section } = await toCheck(FAN);
    expect(section).toContain(`<a href="https://www.instagram.com/p/Abc_12-3/" target="_blank" rel="noopener noreferrer">View post</a>`);
    expect(section).toContain(`<a href="https://www.instagram.com/p/Abc_12-3/c/${near.id}/" target="_blank" rel="noopener noreferrer">View comment</a>`);
  });

  it("links the post and the comment from a /reel/ permalink", async () => {
    await setPermalink("https://www.instagram.com/reel/XyZ987/");
    const { near, section } = await toCheck(FAN);
    expect(section).toContain(`<a href="https://www.instagram.com/reel/XyZ987/" target="_blank" rel="noopener noreferrer">View post</a>`);
    expect(section).toContain(`<a href="https://www.instagram.com/p/XyZ987/c/${near.id}/" target="_blank" rel="noopener noreferrer">View comment</a>`);
  });

  it("shows neither post link when the permalink is missing", async () => {
    await setPermalink(null);
    const { section } = await toCheck(FAN);
    expect(section).toContain("Close to");
    expect(section).not.toContain("View post");
    expect(section).not.toContain("View comment");
  });

  it("shows neither post link when no media_stats row exists", async () => {
    await env.DB.prepare("DELETE FROM media_stats").run();
    const { section } = await toCheck(FAN);
    expect(section).not.toContain("View post");
  });
});

describe("postLinks and profileUrl", () => {
  it("parses /p/, /reel/ and the account-prefixed form, and refuses anything else", () => {
    expect(postLinks("https://www.instagram.com/p/ABC/", "1")).toEqual({ post: "https://www.instagram.com/p/ABC/", comment: "https://www.instagram.com/p/ABC/c/1/" });
    expect(postLinks("https://www.instagram.com/reel/ABC/", "1")?.comment).toBe("https://www.instagram.com/p/ABC/c/1/");
    expect(postLinks("https://instagram.com/someone/reel/ABC/", "1")?.comment).toBe("https://www.instagram.com/p/ABC/c/1/");
    for (const bad of [null, undefined, "", "not a url", "http://www.instagram.com/p/ABC/", "https://evil.example/p/ABC/", "https://www.instagram.com/stories/x/1/", "javascript:alert(1)"]) {
      expect(postLinks(bad, "1")).toBeNull();
    }
    expect(profileUrl(null)).toBeNull();
    expect(profileUrl("a.b_c")).toBe("https://www.instagram.com/a.b_c/");
  });
});
