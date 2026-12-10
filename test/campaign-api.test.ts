import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { OPEN_PAYLOAD_PREFIX } from "../src/campaigns";
import { MetaError, type OutMessage } from "../src/meta/client";
import { captionKeywords } from "../src/newcampaign";
import { saveSettings } from "../src/settings";
import { BASE, FAN, FAN2, setupWorld, WEBHOOK_SECRET } from "./helpers";

// Everything here is invented: ids, names, links.
type World = Awaited<ReturnType<typeof setupWorld>>;
let w: World;
let cookie: string;
let auth: { headers: { authorization: string } };

beforeEach(async () => {
  w = await setupWorld();
  cookie = await w.signIn();
  const page = await (await w.fetch("/dashboard/settings/api-token", form({ do: "new" }))).text();
  auth = { headers: { authorization: `Bearer ${page.match(/oc_[A-Za-z0-9_-]+/)![0]}` } };
});

function form(data: Record<string, string>): RequestInit {
  return { method: "POST", headers: { cookie, origin: BASE, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(data) };
}

async function apiCampaigns(): Promise<Array<Record<string, any>>> {
  return ((await (await w.fetch("/api/campaigns", auth)).json()) as { campaigns: Array<Record<string, any>> }).campaigns;
}

const NEW = { name: "SEO guide", keywords: "SEO", media_id: "all", link_text: "Here:", link_url_0: "https://example.com/seo", email_mode: "none", active: "on" };

describe("video id", () => {
  it("is set on the campaign form, shown on the edit page and served by the API", async () => {
    const res = await w.fetch("/dashboard/campaigns/new", form({ ...NEW, video_id: "SF-14" }));
    expect(res.status).toBe(303);
    expect(await env.DB.prepare("SELECT video_id FROM campaigns").first()).toEqual({ video_id: "SF-14" });
    const edit = await (await w.fetch(`${res.headers.get("location")}/edit`, { headers: { cookie } })).text();
    expect(edit).toContain('name="video_id" type="text" value="SF-14"');
    expect((await apiCampaigns())[0]).toMatchObject({ name: "SEO guide", video_id: "SF-14" });
  });

  it("is null in the API when empty, as on campaigns made before it existed", async () => {
    await w.campaign();
    expect((await apiCampaigns())[0]!.video_id).toBeNull();
  });

  it("refuses an id with spaces or other characters", async () => {
    const res = await w.fetch("/dashboard/campaigns/new", form({ ...NEW, video_id: "SF 14!" }));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("The video id can use letters, digits");
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM campaigns").first()).toEqual({ n: 0 });
  });
});

describe("Trial Reels", () => {
  const dashboard = async (path = "/dashboard") => (await w.fetch(path, { headers: { cookie } })).text();
  const marks = async () => (await env.DB.prepare("SELECT trial, trial_of FROM campaigns ORDER BY id").all()).results;
  let write: { authorization: string; "content-type": string };
  beforeEach(async () => {
    const page = await (await w.fetch("/dashboard/settings/api-write-token", form({ do: "new" }))).text();
    write = { authorization: `Bearer ${page.match(/ocw_[A-Za-z0-9_-]+/)![0]}`, "content-type": "application/json" };
  });
  const post = (path: string, body: unknown) => w.fetch(path, { method: "POST", headers: write, body: JSON.stringify(body) });
  const BODY = { caption: "Plan a garden with Claude.\n\nComment PLANT for the guide.", link: "https://example.com/guides/garden", link_title: "Garden plan", video_id: "SF-37" };

  it("is set on the campaign form, shown on the edit page and served by the API", async () => {
    const res = await w.fetch("/dashboard/campaigns/new", form({ ...NEW, video_id: "SF-37", trial: "on", trial_of: "SF-9" }));
    expect(res.status).toBe(303);
    expect(await marks()).toEqual([{ trial: 1, trial_of: "SF-9" }]);
    const edit = await dashboard(`${res.headers.get("location")}/edit`);
    expect(edit).toContain('name="trial" checked');
    expect(edit).toContain('name="trial_of" type="text" value="SF-9"');
    expect((await apiCampaigns())[0]).toMatchObject({ trial: true, trial_of: "SF-9" });
    expect((await w.fetch(res.headers.get("location")!, form({ ...NEW, video_id: "SF-37" }))).status).toBe(303);
    expect(await marks()).toEqual([{ trial: 0, trial_of: "" }]);
  });

  it("is false and null on a campaign that is no trial", async () => {
    await w.campaign();
    expect((await apiCampaigns())[0]).toMatchObject({ trial: false, trial_of: null });
    expect(await dashboard()).not.toContain('class="u-pill">Trial');
  });

  it("refuses an original without the trial tick, a bad id, and a video as its own trial", async () => {
    for (const [data, message] of [
      [{ trial_of: "SF-9" }, "Only a Trial Reel can be a trial of another video"],
      [{ trial: "on", trial_of: "SF 9!" }, "video id can use letters, digits"],
      [{ trial: "on", video_id: "SF-9", trial_of: "sf-9" }, "A video can&#39;t be a trial of itself."],
    ] as const) {
      const res = await w.fetch("/dashboard/campaigns/new", form({ ...NEW, ...data }));
      expect(res.status).toBe(200);
      expect(await res.text()).toContain(message);
    }
    expect(await marks()).toEqual([]);
  });

  it("shows the trial and its original, each linking to the other on its page, and the trial as a pill in the list", async () => {
    const original = await w.campaign({ name: "Garden plan", videoId: "SF-9" });
    const trial = await w.campaign({ name: "Garden plan guide (SF-37)", videoId: "SF-37", trial: true, trialOf: "sf-9", mediaId: "18000000000000037" });
    await env.DB.prepare("INSERT INTO media_stats (media_id, fetched_at, posted_at) VALUES (?, 0, ?)").bind("18000000000000037", w.clock.now() - 3 * 3600_000).run();
    const trialPage = await dashboard(`/dashboard/campaigns/${trial}`);
    expect(trialPage).toContain(`<span class="pill trial">Trial of <a href="/dashboard/campaigns/${original}" title="Garden plan">sf-9</a></span>`);
    // The id stands before the name, so the name's own "(SF-37)" is left off.
    expect(trialPage).toContain('<span class="u-id">SF-37</span>Garden plan guide <span class="pill trial">');
    expect(trialPage).toMatch(/<dt>Posted<\/dt><dd><span title="[^"]+">3 h ago<\/span><\/dd>/);
    expect(await dashboard(`/dashboard/campaigns/${original}`)).toContain(`<span class="pill trial">Trialled as <a href="/dashboard/campaigns/${trial}" title="Garden plan guide (SF-37)">SF-37</a></span>`);
    // In the list a row opens its page, so the trial is a pill and its original the quiet detail, with no link inside.
    const list = await dashboard();
    expect(list).toContain(`<span class="u-id">SF-37</span><a class="u-rl" href="/dashboard/campaigns/${trial}" title="Started `);
    expect(list).toContain(`">Garden plan guide</a><span class="u-pill">Trial</span>`);
    expect(list).toContain('<span class="u-pill">Trial</span> <span class="u-fact">trial of sf-9</span>');
    expect(list).toContain("Posted 3 h ago, no comment yet");
    expect(list).not.toContain('class="pill trial"');
  });

  it("names an original without linking when no campaign, or more than one, has its id", async () => {
    const lone = await w.campaign({ name: "Trial of nothing", trial: true, trialOf: "SF-1" });
    const idea = await w.campaign({ name: "A new idea", trial: true });
    expect(await dashboard(`/dashboard/campaigns/${lone}`)).toContain('<span class="pill trial">Trial of SF-1</span>');
    expect(await dashboard(`/dashboard/campaigns/${idea}`)).toContain('<span class="pill trial">Trial</span>');
    await w.campaign({ name: "First", videoId: "SF-1" });
    await w.campaign({ name: "Second", videoId: "SF-1" });
    expect(await dashboard(`/dashboard/campaigns/${lone}`)).toContain('<span class="pill trial">Trial of SF-1</span>');
  });

  it("is set by the API when it creates a campaign, where naming the original is enough", async () => {
    expect((await post("/api/campaigns", { ...BODY, trial_of: "SF-9" })).status).toBe(201);
    expect(await marks()).toEqual([{ trial: 1, trial_of: "SF-9" }]);
    for (const body of [{ trial: "yes" }, { trial_of: 9 }, { trial: false, trial_of: "SF-9" }]) {
      expect((await post("/api/campaigns", { ...BODY, caption: "Comment OTHER", video_id: "SF-38", ...body })).status, JSON.stringify(body)).toBe(422);
    }
    expect((await post("/api/campaigns", { ...BODY, caption: "Comment NEWIDEA", video_id: "SF-39", trial: true })).status).toBe(201);
    expect((await marks())[1]).toEqual({ trial: 1, trial_of: "" });
  });

  it("is changed by the API on an existing campaign, and nothing else with it", async () => {
    const id = await w.campaign({ videoId: "SF-37" });
    const row = async () => (await env.DB.prepare("SELECT * FROM campaigns WHERE id = ?").bind(id).first()) as Record<string, unknown>;
    const before = await row();
    const res = await post(`/api/campaigns/${id}`, { trial_of: " SF-9 " });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { campaign: Record<string, unknown> }).campaign).toMatchObject({ trial: true, trial_of: "SF-9" });
    expect(await row()).toEqual({ ...before, trial: 1, trial_of: "SF-9", updated_at: expect.any(Number) });
    expect((await w.activity()).at(-1)).toMatchObject({ kind: "api", reason: expect.stringContaining("marked as a Trial Reel") });
    // A rename leaves the marks, an empty original keeps the trial, and taking the trial off clears both.
    await post(`/api/campaigns/${id}`, { name: "New name" });
    expect(await row()).toMatchObject({ trial: 1, trial_of: "SF-9" });
    await post(`/api/campaigns/${id}`, { trial_of: "" });
    expect(await row()).toMatchObject({ trial: 1, trial_of: "" });
    await post(`/api/campaigns/${id}`, { trial_of: "SF-9" });
    await post(`/api/campaigns/${id}`, { trial: false });
    expect(await row()).toMatchObject({ trial: 0, trial_of: "" });
    for (const body of [{ trial: "no" }, { trial_of: null }, { trial_of: "SF-37" }, { trial: false, trial_of: "SF-9" }]) {
      expect((await post(`/api/campaigns/${id}`, body)).status, JSON.stringify(body)).toBe(422);
    }
    expect(await row()).toMatchObject({ trial: 0, trial_of: "" });
  });

  it("lets the API give an original its video id later, so its trials link to it", async () => {
    const original = await w.campaign({ name: "Garden plan" });
    const copy = await w.campaign({ name: "Trial copy", videoId: "SF-37", trial: true, trialOf: "SF-9" });
    expect((await post(`/api/campaigns/${original}`, { video_id: " SF-9 " })).status).toBe(200);
    expect(await dashboard(`/dashboard/campaigns/${copy}`)).toContain(`Trial of <a href="/dashboard/campaigns/${original}"`);
    expect((await w.activity()).at(-1)).toMatchObject({ kind: "api", reason: expect.stringContaining('video id "" to "SF-9"') });
    for (const body of [{ video_id: 9 }, { video_id: "SF 9!" }]) expect((await post(`/api/campaigns/${original}`, body)).status).toBe(422);
    const waiting = { mediaId: null, mediaLabel: null, nextPostAfter: w.clock.now() };
    const first = await w.campaign({ ...waiting, videoId: "SF-40", keywords: ["ONE"] });
    const second = await w.campaign({ ...waiting, keywords: ["TWO"] });
    const refused = await post(`/api/campaigns/${second}`, { video_id: "sf-40" });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ campaign_id: first });
    expect((await post(`/api/campaigns/${first}`, { video_id: "sf-40" })).status).toBe(200);
  });
});

describe("what the hub checks before a video goes up", () => {
  it("says where each campaign listens, and since when a waiting one waits", async () => {
    await w.campaign({ name: "One post" });
    await w.campaign({ name: "All posts", mediaId: null, mediaLabel: null });
    await w.campaign({ name: "Next post", mediaId: null, mediaLabel: null, nextPostAfter: w.clock.now() });
    const [one, all, next] = await apiCampaigns();
    expect(one).toMatchObject({ attachment: "post", waiting_since: null, waits_for_next_post: false });
    expect(all).toMatchObject({ attachment: "all_posts", waiting_since: null, all_posts: true });
    expect(next).toMatchObject({ attachment: "next_post", waiting_since: "2026-11-04T12:00:00.000Z", waits_for_next_post: true });
  });

  it("says whether a link, its title and an email ask are set, and keeps every earlier field", async () => {
    await w.campaign({ linkTitle: "The library", emailMode: "optional", emailTag: "guideRequested" });
    const c = (await apiCampaigns())[0]!;
    expect(c).toMatchObject({ has_link: true, has_link_title: true, asks_for_email: true, email_tag: "guideRequested", link_title: "The library" });
    for (const k of ["id", "name", "keywords", "any_comment", "media_id", "media_label", "all_posts", "waits_for_next_post", "email_mode", "links", "follow_check", "dm_keyword", "active", "counts", "post"]) {
      expect(c, k).toHaveProperty(k);
    }
  });

  it("warns about the set-ups that fail silently: no email ask, no tag, no title, no lead webhook", async () => {
    await w.campaign({ name: "Tag, no ask", emailTag: "guideRequested" });
    await w.campaign({ name: "Ask, nothing else", emailMode: "optional" });
    await w.campaign({ name: "Off", active: false });
    await w.campaign({ name: "Ready", emailMode: "optional", emailTag: "guideRequested", linkTitle: "The library" });
    const codes = async () => (await apiCampaigns()).map((c) => c.warnings.map((x: { code: string }) => x.code));
    expect(await codes()).toEqual([
      ["email_tag_without_email_ask"],
      ["email_ask_without_tag", "email_ask_without_link_title", "email_ask_without_lead_webhook"],
      ["off"],
      ["email_ask_without_lead_webhook"],
    ]);
    await saveSettings(env.DB, env.ADMIN_PASSWORD, { lead_webhook_url: "https://hooks.example.com/ownchats", lead_webhook_secret: WEBHOOK_SECRET });
    expect((await codes())[3]).toEqual([]);
    const stats = (await (await w.fetch("/api/stats", auth)).json()) as { health: { lead_webhook_configured: boolean } };
    expect(stats.health.lead_webhook_configured).toBe(true);
  });

  it("splits failures into DMs that didn't go out and public replies refused after the DM", async () => {
    const id = await w.campaign();
    w.meta.failNext("replyToComment", new MetaError("Unsupported post request", 400, 100, 33));
    await w.sendComment(w.comment("agents", FAN));
    w.meta.failNext("sendPrivateReply", new MetaError("Unsupported post request", 400, 100, 33));
    await w.sendComment(w.comment("agents", FAN2));
    const c = (await apiCampaigns()).find((x) => x.id === id)!;
    expect(c.counts).toMatchObject({ failed: 2, failedDms: 1, refusedPublicReplies: 1, failedLeadWebhooks: 0, dmsSent: 1 });
  });
});

describe("captionKeywords", () => {
  it("reads the keyword a caption asks for, as written", () => {
    expect(captionKeywords("Check your SEO with Claude.\n\nComment SEO and I'll send the guide")).toEqual(["SEO"]);
    expect(captionKeywords("Comment SET UP below 👇")).toEqual(["SET UP"]);
    expect(captionKeywords("Comment SET-UP")).toEqual(["SET-UP"]);
    expect(captionKeywords("comment 'set up' for the list")).toEqual(["set up"]);
    expect(captionKeywords("Comment the word “AGENTS” 🙌")).toEqual(["AGENTS"]);
    expect(captionKeywords("comment agents for the list")).toEqual(["agents"]);
    expect(captionKeywords("Comment: TRAFFIC. Or comment SEO")).toEqual(["TRAFFIC", "SEO"]);
  });

  it("finds nothing in a caption that only mentions a word, or puts an emoji before a plain word", () => {
    expect(captionKeywords("My agents bring the traffic")).toEqual([]);
    expect(captionKeywords("Comment 🙌 and I'll send it")).toEqual([]);
    expect(captionKeywords("Thanks for every comment!")).toEqual([]);
  });
});

describe("POST /api/campaigns", () => {
  let write: { authorization: string; "content-type": string };
  const CAPTION = "Check your website's SEO with Claude.\n\nComment SEO and I'll send you the guide.";
  const BODY = { caption: CAPTION, spellings: ["SEOO", "S E O", "🙌"], link: "https://example.com/guides/seo", link_title: "Check your website's SEO with Claude", email_tag: "guideRequested", video_id: "SF-15" };

  beforeEach(async () => {
    const page = await (await w.fetch("/dashboard/settings/api-write-token", form({ do: "new" }))).text();
    write = { authorization: `Bearer ${page.match(/ocw_[A-Za-z0-9_-]+/)![0]}`, "content-type": "application/json" };
  });
  const create = (body: unknown, headers: Record<string, string> = write) => w.fetch("/api/campaigns", { method: "POST", headers, body: JSON.stringify(body) });
  const check = (body: unknown, headers: Record<string, string> = write) => w.fetch("/api/campaigns/check", { method: "POST", headers, body: JSON.stringify(body) });

  it("creates a campaign waiting for the next post, with the keyword read from the caption", async () => {
    const res = await create(BODY);
    expect(res.status).toBe(201);
    const { campaign, check: c } = (await res.json()) as { campaign: Record<string, any>; check: Record<string, any> };
    expect(campaign).toMatchObject({
      name: "Check your website's SEO with Claude (SF-15)",
      video_id: "SF-15",
      keywords: ["SEO", "SEOO", "S E O", "🙌"],
      attachment: "next_post",
      waiting_since: "2026-11-04T12:00:00.000Z",
      email_mode: "optional",
      email_tag: "guideRequested",
      opening_button: "Send me the link",
      links: [{ url: "https://example.com/guides/seo", label: "Open" }],
      link_title: "Check your website's SEO with Claude",
      active: true,
      dm_keyword: false,
      follow_check: false,
      warnings: [{ code: "email_ask_without_lead_webhook", message: expect.any(String) }],
    });
    expect(c).toMatchObject({ caption_keywords: ["SEO"], attaches: true, matched_keyword: "SEO", waiting_campaigns_it_would_attach: [], posts_already_up: [] });
    expect((await apiCampaigns())[0]).toMatchObject({ id: campaign.id, attachment: "next_post" });
    expect((await w.activity()).at(-1)).toMatchObject({ kind: "api", outcome: "saved" });
  });

  it("attaches to the post with that caption once it goes up", async () => {
    const { campaign } = (await (await create(BODY)).json()) as { campaign: { id: number } };
    w.clock.advance(60_000);
    w.meta.media = [{ id: "18000000000000030", caption: CAPTION, permalink: "https://www.instagram.com/reel/18000000000000030/", timestamp: w.clock.now(), mediaType: "VIDEO" }];
    await w.cron();
    expect(await env.DB.prepare("SELECT media_id, next_post_after FROM campaigns WHERE id = ?").bind(campaign.id).first()).toEqual({ media_id: "18000000000000030", next_post_after: null });
  });

  it("refuses a keyword the caption doesn't ask for, so the two can't differ", async () => {
    const res = await create({ ...BODY, keyword: "SEOGUIDE" });
    expect(res.status).toBe(422);
    expect(((await res.json()) as { error: string }).error).toContain('doesn\'t ask people to comment "SEOGUIDE"; it asks for "SEO"');
    const none = await create({ ...BODY, caption: "Check your SEO with Claude" });
    expect(((await none.json()) as { error: string }).error).toContain('Add a line such as "Comment SEO"');
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM campaigns").first()).toEqual({ n: 0 });
  });

  it("asks which keyword when the caption asks for several", async () => {
    const res = await create({ ...BODY, caption: "Comment SEO or comment AUDIT" });
    expect(res.status).toBe(422);
    expect((await create({ ...BODY, caption: "Comment SEO or comment AUDIT", keyword: "AUDIT" })).status).toBe(201);
  });

  it("saves nothing on a dry run", async () => {
    const res = await create({ ...BODY, dry_run: true });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ dry_run: true, campaign: { id: null, keywords: ["SEO", "SEOO", "S E O", "🙌"] }, check: { attaches: true } });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM campaigns").first()).toEqual({ n: 0 });
  });

  it("leaves the email ask out when no email tag is given", async () => {
    const { campaign } = (await (await create({ caption: CAPTION, link: "https://example.com/g" })).json()) as { campaign: Record<string, any> };
    expect(campaign).toMatchObject({ name: "SEO", email_mode: "none", email_tag: null, asks_for_email: false, video_id: null });
  });

  it("refuses a second waiting campaign for the same video, or one the same caption would also attach", async () => {
    expect((await create(BODY)).status).toBe(201);
    const again = await create(BODY);
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ campaign_id: expect.any(Number) });
    const clash = await create({ ...BODY, video_id: "SF-16" });
    expect(clash.status).toBe(409);
    expect(((await clash.json()) as { error: string }).error).toContain("would also attach campaign");
  });

  it("needs the write token: the read token can't create, and the write token can't read", async () => {
    expect((await create(BODY, { ...auth.headers, "content-type": "application/json" })).status).toBe(401);
    expect((await create(BODY, { "content-type": "application/json" })).status).toBe(401);
    expect((await w.fetch("/api/campaigns", { headers: { authorization: write.authorization } })).status).toBe(401);
    expect((await w.fetch("/api/leads", { method: "POST", headers: write, body: "{}" })).status).toBe(405);
    await w.fetch("/dashboard/settings/api-write-token", form({ do: "revoke" }));
    expect((await create(BODY)).status).toBe(401);
  });

  it("refuses a body that isn't a JSON object, or a bad field, in plain words", async () => {
    expect((await w.fetch("/api/campaigns", { method: "POST", headers: write, body: "not json" })).status).toBe(400);
    const res = await create({ ...BODY, spellings: "SEOO", link: "example.com" });
    expect(res.status).toBe(422);
    const { errors } = (await res.json()) as { errors: string[] };
    expect(errors).toContain("`spellings` must be a list of strings.");
  });

  describe("check", () => {
    it("says whether a caption attaches a campaign with these keywords, with either token", async () => {
      expect(await (await check({ caption: CAPTION, keywords: ["SEO", "SEOO"] })).json()).toMatchObject({ attaches: true, matched_keyword: "SEO", caption_keywords: ["SEO"] });
      const read = await check({ caption: "Comment SE0 for the guide", keywords: ["SEO"] }, { ...auth.headers, "content-type": "application/json" });
      expect(await read.json()).toMatchObject({ attaches: false, matched_keyword: null, caption_keywords: ["SE0"] });
    });

    it("checks a caption against an existing campaign, and names a post that is already up", async () => {
      const id = await w.campaign({ name: "Waiting", keywords: ["SEO"], mediaId: null, mediaLabel: null, nextPostAfter: w.clock.now() });
      const other = await check({ caption: CAPTION, keywords: ["AUDIT"] });
      expect(await other.json()).toMatchObject({ attaches: false, waiting_campaigns_it_would_attach: [{ id, name: "Waiting", video_id: null }] });
      expect(await (await check({ caption: CAPTION, campaign_id: id })).json()).toMatchObject({ campaign_id: id, attaches: true, waiting_campaigns_it_would_attach: [] });

      await saveSettings(env.DB, env.ADMIN_PASSWORD, {
        media_cache: JSON.stringify([{ id: "18000000000000031", caption: CAPTION, permalink: "https://www.instagram.com/reel/18000000000000031/", timestamp: w.clock.now() - 60_000, mediaType: "VIDEO" }]),
      });
      expect(await (await check({ caption: CAPTION, keywords: ["SEO"] })).json()).toMatchObject({ posts_already_up: [{ id: "18000000000000031" }] });
    });
  });

  describe("rename", () => {
    const rename = (id: number | string, body: unknown, headers: Record<string, string> = write) =>
      w.fetch(`/api/campaigns/${id}`, { method: "POST", headers, body: JSON.stringify(body) });
    const row = async (id: number) => (await env.DB.prepare("SELECT * FROM campaigns WHERE id = ?").bind(id).first()) as Record<string, unknown>;
    const armed = () =>
      w.campaign({ name: "Old hook (SF-30)", videoId: "SF-30", linkTitle: "Old hook", keywords: ["SALES", "🙌"], emailMode: "optional", emailTag: "guideRequested", mediaId: null, mediaLabel: null, nextPostAfter: w.clock.now() });

    it("changes the name and the link title, and nothing else", async () => {
      const id = await armed();
      const before = await row(id);
      w.clock.advance(60_000);
      const res = await rename(id, { name: "Turn Claude into a sales machine", link_title: "Turn Claude into a sales machine" });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { campaign: Record<string, unknown> }).campaign).toMatchObject({ id, name: "Turn Claude into a sales machine", link_title: "Turn Claude into a sales machine", video_id: "SF-30", attachment: "next_post" });
      const after = await row(id);
      expect(after).toEqual({ ...before, name: "Turn Claude into a sales machine", link_title: "Turn Claude into a sales machine", updated_at: w.clock.now() });
      expect((await w.activity()).at(-1)).toMatchObject({ kind: "api", outcome: "saved", reason: expect.stringContaining('to "Turn Claude into a sales machine"') });
    });

    it("changes only the field sent, and an empty link title clears it", async () => {
      const id = await armed();
      expect((await rename(id, { link_title: "New hook" })).status).toBe(200);
      expect(await row(id)).toMatchObject({ name: "Old hook (SF-30)", link_title: "New hook" });
      expect((await rename(id, { name: "  New hook (SF-30) " })).status).toBe(200);
      expect(await row(id)).toMatchObject({ name: "New hook (SF-30)", link_title: "New hook" });
      expect((await rename(id, { link_title: "" })).status).toBe(200);
      expect(await row(id)).toMatchObject({ name: "New hook (SF-30)", link_title: "" });
    });

    it("refuses an unknown id with 404", async () => {
      const res = await rename(9999, { name: "Anything" });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "No campaign with that id." });
    });

    it("validates as the create does, and changes nothing when it refuses", async () => {
      const id = await armed();
      const before = await row(id);
      for (const body of [{}, { name: "" }, { name: 42 }, { link_title: ["x"] }, { link_title: "x".repeat(201) }, { name: "Fine", active: false }]) {
        const res = await rename(id, body);
        expect(res.status, JSON.stringify(body)).toBe(422);
        expect(((await res.json()) as { errors: string[] }).errors.length).toBeGreaterThan(0);
      }
      expect(((await (await rename(id, { link_title: "x".repeat(201) })).json()) as { error: string }).error).toContain("Keep the link's title under 200 characters.");
      expect(((await (await rename(id, { name: "Fine", active: false })).json()) as { error: string }).error).toContain("Only `name`, `link`, `link_title`, `keywords`, `add_keywords`, `video_id`, `trial` and `trial_of`");
      expect((await rename(id, { link_title: "x".repeat(200) })).status).toBe(200);
      expect(await row(id)).toEqual({ ...before, link_title: "x".repeat(200), updated_at: expect.any(Number) });
      expect((await w.fetch(`/api/campaigns/${id}`, { method: "POST", headers: write, body: "not json" })).status).toBe(400);
    });

    it("needs the write token", async () => {
      const id = await armed();
      expect((await rename(id, { name: "New" }, { ...auth.headers, "content-type": "application/json" })).status).toBe(401);
      expect((await rename(id, { name: "New" }, { "content-type": "application/json" })).status).toBe(401);
      expect(await row(id)).toMatchObject({ name: "Old hook (SF-30)" });
    });

    it("is listed in GET /api", async () => {
      const { endpoints } = (await (await w.fetch("/api", auth)).json()) as { endpoints: Record<string, string> };
      expect(endpoints["POST /api/campaigns/<id>"]).toContain("add_keywords");
    });

    describe("keywords", () => {
      const keywordsOf = async (id: number) => JSON.parse(String((await row(id)).keywords)) as string[];
      const onPost = (overrides: Record<string, unknown> = {}) =>
        w.campaign({ name: "New to Claude", keywords: ["SETUP"], mediaId: "post-1", mediaLabel: "Post one", nextPostAfter: null, ...overrides });

      it("adds spellings with add_keywords, keeps the rest of the campaign, and logs old and new", async () => {
        const id = await onPost();
        const before = await row(id);
        w.clock.advance(60_000);
        const res = await rename(id, { add_keywords: ["SET UP", "SETUPP", "SET-UP", "setup", " SET  UP "] });
        expect(res.status).toBe(200);
        expect(((await res.json()) as { campaign: Record<string, unknown> }).campaign).toMatchObject({ id, keywords: ["SETUP", "SET UP", "SETUPP", "SET-UP"] });
        expect(await row(id)).toEqual({ ...before, keywords: JSON.stringify(["SETUP", "SET UP", "SETUPP", "SET-UP"]), updated_at: w.clock.now() });
        expect((await w.activity()).at(-1)).toMatchObject({ kind: "api", outcome: "saved", reason: 'Campaign changed through the API: keywords "SETUP" to "SETUP, SET UP, SETUPP, SET-UP"' });
      });

      it("sets the whole list with keywords, cleaned as the dashboard cleans it", async () => {
        const id = await onPost({ keywords: ["SETUP", "SET UP"] });
        expect((await rename(id, { keywords: [" Guide ", "", "GUIDE", "guidee"] })).status).toBe(200);
        expect(await keywordsOf(id)).toEqual(["Guide", "guidee"]);
      });

      it("a repeat changes nothing and says so in the log", async () => {
        const id = await onPost();
        expect((await rename(id, { add_keywords: ["setup"] })).status).toBe(200);
        expect(await keywordsOf(id)).toEqual(["SETUP"]);
        expect((await w.activity()).at(-1)).toMatchObject({ reason: "Campaign change through the API changed nothing" });
      });

      it("refuses what the dashboard would refuse, and changes nothing", async () => {
        const id = await onPost();
        const any = await w.campaign({ name: "Any comment", anyComment: true, keywords: [], mediaId: "post-9", mediaLabel: "Post nine", nextPostAfter: null });
        for (const [cid, body] of [
          [id, { keywords: [] }],
          [id, { keywords: ["", "  "] }],
          [id, { add_keywords: [] }],
          [id, { keywords: "SETUP, SET UP" }],
          [id, { add_keywords: ["SET UP", 3] }],
          [id, { add_keywords: ["SET UP, SETUPP"] }],
          [id, { keywords: ["A"], add_keywords: ["B"] }],
          [any, { add_keywords: ["SETUP"] }],
        ] as Array<[number, unknown]>) {
          const res = await rename(cid, body);
          expect(res.status, JSON.stringify(body)).toBe(422);
          expect(((await res.json()) as { errors: string[] }).errors.length).toBeGreaterThan(0);
        }
        expect(((await (await rename(id, { keywords: [] })).json()) as { error: string }).error).toContain("Add at least one keyword");
        expect(await keywordsOf(id)).toEqual(["SETUP"]);
      });

      it("refuses with 409 a keyword another active campaign on the same post answers", async () => {
        const id = await onPost();
        const other = await onPost({ name: "Agents guide", keywords: ["AGENTS", "SET UP NOW"] });
        const res = await rename(id, { add_keywords: ["SETUPP", "set-up now"] });
        expect(res.status).toBe(409);
        expect(((await res.json()) as { error: string }).error).toContain(`campaign ${other}`);
        expect(await keywordsOf(id)).toEqual(["SETUP"]);
        expect((await rename(id, { add_keywords: ["AGENT"] })).status).toBe(200);
        expect((await rename(id, { add_keywords: ["agents"] })).status).toBe(409);
      });

      it("ignores campaigns that are off, on another post, or the shortcuts from Settings", async () => {
        await saveSettings(env.DB, env.ADMIN_PASSWORD, { shortcut_keywords: "🙌" });
        const id = await onPost();
        await onPost({ name: "Off", keywords: ["SET UP"], active: false });
        await onPost({ name: "Elsewhere", keywords: ["SETUPP"], mediaId: "post-2", mediaLabel: "Post two" });
        await w.campaign({ name: "Waiting", keywords: ["SET-UP"], mediaId: null, mediaLabel: null, nextPostAfter: w.clock.now() });
        await onPost({ name: "Shortcut too", keywords: ["OTHER", "🙌"] });
        expect((await rename(id, { add_keywords: ["SET UP", "SETUPP", "SET-UP", "🙌"] })).status).toBe(200);
        expect(await keywordsOf(id)).toEqual(["SETUP", "SET UP", "SETUPP", "SET-UP", "🙌"]);
      });

      it("checks two campaigns waiting for the next post against each other", async () => {
        const waiting = { mediaId: null, mediaLabel: null, nextPostAfter: w.clock.now() };
        const id = await onPost(waiting);
        await onPost({ ...waiting, name: "Also waiting", keywords: ["SET UP"] });
        expect((await rename(id, { add_keywords: ["SET-UP"] })).status).toBe(409);
      });

      it("needs the write token", async () => {
        const id = await onPost();
        expect((await rename(id, { add_keywords: ["SET UP"] }, { ...auth.headers, "content-type": "application/json" })).status).toBe(401);
        expect(await keywordsOf(id)).toEqual(["SETUP"]);
      });
    });
  });
});

describe("changing a campaign's link through the API", () => {
  let write: { authorization: string; "content-type": string };
  beforeEach(async () => {
    const page = await (await w.fetch("/dashboard/settings/api-write-token", form({ do: "new" }))).text();
    write = { authorization: `Bearer ${page.match(/ocw_[A-Za-z0-9_-]+/)![0]}`, "content-type": "application/json" };
  });
  const post = (path: string, body: unknown) => w.fetch(path, { method: "POST", headers: write, body: JSON.stringify(body) });
  const row = async (id: number) => (await env.DB.prepare("SELECT * FROM campaigns WHERE id = ?").bind(id).first()) as Record<string, unknown>;
  /** A comment and a tap: the person gets the link message. Returns the URLs its buttons carried. */
  async function linksSentTo(id: number, who: { id: string; username: string }): Promise<string[]> {
    await w.sendComment(w.comment("agents", who));
    await w.tap(who.id, `${OPEN_PAYLOAD_PREFIX}${id}`);
    const m = w.meta.sentTo(who.id).at(-1)!.message as OutMessage;
    return m.kind === "buttons" ? m.buttons.flatMap((b) => (b.type === "web_url" ? [b.url] : [])) : [];
  }

  it("replaces the first link's address, keeping its label, the other links and everything else", async () => {
    const id = await w.campaign({ links: [{ label: "Get the guide", url: "https://example.com/guides/garden" }, { label: "Bonus", url: "https://example.com/bonus" }] });
    const before = await row(id);
    const res = await post(`/api/campaigns/${id}`, { link: " https://example.com/guides/garden?video=SF-37 " });
    expect(res.status).toBe(200);
    const links = [
      { label: "Get the guide", url: "https://example.com/guides/garden?video=SF-37" },
      { label: "Bonus", url: "https://example.com/bonus" },
    ];
    expect(((await res.json()) as { campaign: Record<string, unknown> }).campaign).toMatchObject({ links });
    expect(await row(id)).toEqual({ ...before, links: JSON.stringify(links), updated_at: expect.any(Number) });
    expect((await w.activity()).at(-1)).toMatchObject({
      kind: "api",
      reason: 'Campaign changed through the API: link "https://example.com/guides/garden" to "https://example.com/guides/garden?video=SF-37"',
    });
  });

  it("sends the new link from then on and leaves the links already sent where they lead", async () => {
    const id = await w.campaign({ links: [{ label: "Get the guide", url: "https://example.com/guides/garden" }] });
    const [old] = await linksSentTo(id, FAN);
    expect(await w.realUrl(old!)).toBe("https://example.com/guides/garden");
    expect((await post(`/api/campaigns/${id}`, { link: "https://example.com/guides/garden?video=SF-37" })).status).toBe(200);

    // The person sent the link before the change keeps the address it was made with.
    expect(await w.realUrl(old!)).toBe("https://example.com/guides/garden");
    expect(await env.DB.prepare("SELECT url FROM tracked_links").all()).toMatchObject({ results: [{ url: "https://example.com/guides/garden" }] });

    // A person whose /go/ link is made after the change is sent the new address.
    w.clock.advance(60_000);
    const [fresh] = await linksSentTo(id, FAN2);
    expect(fresh).not.toBe(old);
    expect(await w.realUrl(fresh!)).toBe("https://example.com/guides/garden?video=SF-37");
    expect((await env.DB.prepare("SELECT url FROM tracked_links ORDER BY created_at, rowid").all()).results.map((r) => r.url)).toEqual([
      "https://example.com/guides/garden",
      "https://example.com/guides/garden?video=SF-37",
    ]);
  });

  it("sends the new link without click counting too", async () => {
    await saveSettings(env.DB, env.ADMIN_PASSWORD, { click_tracking: "off" });
    const id = await w.campaign({ links: [{ label: "Get the guide", url: "https://example.com/guides/garden" }] });
    await post(`/api/campaigns/${id}`, { link: "https://example.com/guides/garden?video=SF-37" });
    expect(await linksSentTo(id, FAN)).toEqual(["https://example.com/guides/garden?video=SF-37"]);
  });

  it("refuses an empty link, one that isn't a string, and one that isn't a web address, as a create does", async () => {
    const id = await w.campaign();
    const before = await row(id);
    for (const link of ["", "  ", null, 7, ["https://example.com/a"], "example.com/guide", "ftp://example.com/guide"]) {
      const res = await post(`/api/campaigns/${id}`, { link });
      expect(res.status, JSON.stringify(link)).toBe(422);
    }
    const res = await post(`/api/campaigns/${id}`, { link: "not a link" });
    expect(((await res.json()) as { error: string }).error).toContain('"not a link" is not a full web address');
    expect(await row(id)).toEqual(before);
  });

  it("refuses a link that would make a text message too long", async () => {
    const id = await w.campaign({ openingButton: "", links: [{ label: "", url: "https://example.com/a" }], linkText: "x".repeat(880) });
    const res = await post(`/api/campaigns/${id}`, { link: `https://example.com/${"a".repeat(200)}` });
    expect(res.status).toBe(422);
    expect(((await row(id)).links as string)).toContain('"https://example.com/a"');
  });
});
