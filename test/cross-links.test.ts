import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findQuery, guideSlug } from "../src/crosslinks";
import { parseApps } from "../src/pages/html";
import { setupWorld } from "./helpers";

// Invented apps on invented addresses.
const VIDEOS = { mark: "V", name: "Video Place", line: "Videos", href: "https://videos.example/", video: "https://videos.example/videos/{video}" };
const HERE = { mark: "O", name: "OwnChats", line: "Comment to DM", current: true };
const GUIDES = {
  mark: "G",
  name: "Guide Place",
  line: "Guides",
  href: "https://guides.example/",
  guide: "https://guides.example/guides/view?g={guide}",
  guideFrom: ["https://go.example/ig/", "https://site.example/resources/"],
};
const APPS = [VIDEOS, HERE, GUIDES];

const settable = env as unknown as { APP_SWITCHER?: unknown };
const guideLink = (slug: string) => [{ label: "", url: `https://go.example/ig/${slug}?video=SF-1` }];

describe("reading a guide's slug from a campaign link", () => {
  const starts = GUIDES.guideFrom;
  it("takes the path segment after a known start", () => {
    expect(guideSlug("https://go.example/ig/notes-pack?video=SF-3", starts)).toBe("notes-pack");
    expect(guideSlug("https://go.example/ig/notes-pack", starts)).toBe("notes-pack");
    expect(guideSlug("https://site.example/resources/notes-pack/", starts)).toBe("notes-pack");
    expect(guideSlug("https://site.example/resources/notes-pack#top", starts)).toBe("notes-pack");
  });
  it("finds none in other links", () => {
    expect(guideSlug("https://go.example/other/notes-pack", starts)).toBeNull();
    expect(guideSlug("https://go.example/ig/", starts)).toBeNull();
    expect(guideSlug("https://go.example/ig/?x=1", starts)).toBeNull();
    expect(guideSlug("https://go.example/ig/%E0%A4%A", starts)).toBeNull();
    expect(guideSlug("https://go.example/ig/notes-pack", [])).toBeNull();
  });
});

describe("the find query", () => {
  const q = (s: string) => findQuery(new URLSearchParams(s));
  it("takes one video id or one guide slug", () => {
    expect(q("video=SF-4")).toEqual({ video: "SF-4" });
    expect(q("video=%20SF-4%20")).toEqual({ video: "SF-4" });
    expect(q("guide=notes-pack")).toEqual({ guide: "notes-pack" });
  });
  it("refuses anything else", () => {
    for (const bad of ["", "video=", "guide=%20", "video=SF-4&guide=notes", `video=${"x".repeat(121)}`, "video=a%20b", "guide=%3Cb%3E", "other=1"]) expect(q(bad)).toBeNull();
  });
});

describe("the cross-app configuration", () => {
  it("keeps the switcher when a link template is wrong, and drops only that link", () => {
    const apps = parseApps([{ ...VIDEOS, video: "http://videos.example/{video}" }, HERE, { ...GUIDES, guide: "https://guides.example/no-placeholder", guideFrom: ["javascript:x", 4] }]);
    expect(apps).not.toBeNull();
    expect(apps![0]!.video).toBeUndefined();
    expect(apps![2]!.guide).toBeUndefined();
    expect(apps![2]!.guideFrom).toEqual([]);
  });
});

describe("finding a campaign from another app", () => {
  let cookie: string;
  let w: Awaited<ReturnType<typeof setupWorld>>;

  beforeEach(async () => {
    w = await setupWorld();
    cookie = await w.signIn();
    settable.APP_SWITCHER = JSON.stringify(APPS);
  });
  afterEach(() => {
    delete settable.APP_SWITCHER;
  });

  const find = async (query: string) => {
    const res = await w.fetch(`/dashboard/campaigns/find?${query}`, { headers: { cookie }, redirect: "manual" });
    expect(res.status).toBe(303);
    return res.headers.get("location");
  };
  const list = async (path: string) => (await w.fetch(path, { headers: { cookie } })).text();
  const rows = (page: string) => [...page.matchAll(/<li class="u-row u-open campaign[^"]*" id="c-(\d+)"/g)].map((m) => Number(m[1]));

  it("opens the one campaign for a video", async () => {
    const id = await w.campaign({ name: "Notes", videoId: "SF-4" });
    await w.campaign({ name: "Other", videoId: "SF-40" });
    expect(await find("video=SF-4")).toBe(`/dashboard/campaigns/${id}`);
  });

  it("opens the one campaign whose link goes to a guide", async () => {
    await w.campaign({ name: "Other", links: guideLink("other-pack") });
    const id = await w.campaign({ name: "Notes", links: [{ label: "", url: "https://site.example/resources/notes-pack" }] });
    expect(await find("guide=notes-pack")).toBe(`/dashboard/campaigns/${id}`);
  });

  it("narrows the list to several matches", async () => {
    const a = await w.campaign({ name: "Notes", videoId: "SF-4" });
    const b = await w.campaign({ name: "Notes again", videoId: "SF-4", active: false });
    await w.campaign({ name: "Other", videoId: "SF-5" });
    const to = await find("video=SF-4");
    expect(to).toBe("/dashboard?video=SF-4#campaigns");
    const page = await list(to!);
    expect(rows(page).sort()).toEqual([a, b].sort());
    expect(page).toContain(`2 campaigns for <span class="u-id">SF-4</span> · <a href="/dashboard">Show all</a>`);
  });

  it("says so when nothing matches", async () => {
    await w.campaign({ name: "Other", videoId: "SF-5", links: guideLink("other-pack") });
    expect(await find("guide=notes-pack")).toBe("/dashboard?guide=notes-pack#campaigns");
    const page = await list("/dashboard?guide=notes-pack");
    expect(rows(page)).toEqual([]);
    expect(page).toContain("No campaign for guide notes-pack");
  });

  it("finds no guide without the configuration, and sends bad input to the plain list", async () => {
    await w.campaign({ name: "Notes", links: guideLink("notes-pack") });
    delete settable.APP_SWITCHER;
    expect(await find("guide=notes-pack")).toBe("/dashboard?guide=notes-pack#campaigns");
    expect(await find("video=")).toBe("/dashboard");
    expect(await find("video=SF-4&guide=notes-pack")).toBe("/dashboard");
    expect(await find("")).toBe("/dashboard");
  });

  it("needs the admin session", async () => {
    const res = await w.fetch("/dashboard/campaigns/find?video=SF-4", { redirect: "manual" });
    expect(res.status).not.toBe(200);
    expect(res.headers.get("location") ?? "").not.toContain("/dashboard/campaigns/");
  });

  describe("on a campaign's page", () => {
    const head = async (id: number) => /<div class="u-head">.*?<\/div><\/div>/s.exec(await list(`/dashboard/campaigns/${id}`))?.[0] ?? "";

    it("shows both buttons on their own line under the head's buttons, in the switcher's order, opening in the same tab", async () => {
      const id = await w.campaign({ name: "Notes", videoId: "SF-4", links: guideLink("notes-pack") });
      const h = await head(id);
      expect(h).toContain(`<a class="button" href="https://videos.example/videos/SF-4">Open in Video Place ›</a>`);
      expect(h).toContain(`<a class="button" href="https://guides.example/guides/view?g=notes-pack">Open in Guide Place ›</a>`);
      expect(h).not.toContain("target=");
      const below = /<div class="u-btns u-below">(.*?)<\/div>/s.exec(h)?.[1] ?? "";
      expect([...below.matchAll(/Open in ([^<]*) ›/g)].map((m) => m[1])).toEqual(["Video Place", "Guide Place"]);
      expect(/<div class="u-btns">(.*?)<\/div>/s.exec(h)?.[1]).not.toContain("Open in");
    });

    it("shows no video button without a video id, and no guide button for a link that is no guide", async () => {
      const id = await w.campaign({ name: "Notes", videoId: "", links: [{ label: "", url: "https://example.com/library" }] });
      expect(await head(id)).not.toContain("Open in");
    });

    it("shows nothing without the configuration", async () => {
      const id = await w.campaign({ name: "Notes", videoId: "SF-4", links: guideLink("notes-pack") });
      delete settable.APP_SWITCHER;
      expect(await head(id)).not.toContain("Open in");
      settable.APP_SWITCHER = JSON.stringify([{ ...VIDEOS, video: undefined }, HERE, { ...GUIDES, guide: undefined }]);
      expect(await head(id)).not.toContain("Open in");
    });

    it("escapes what goes into an address", async () => {
      const id = await w.campaign({ name: "Notes", videoId: "SF 4/x" });
      expect(await head(id)).toContain(`href="https://videos.example/videos/SF%204%2Fx"`);
    });
  });
});
