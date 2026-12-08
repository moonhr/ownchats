import { peopleCounts } from "./refused";
import { health } from "./alerts";
import { apiAuthorized } from "./auth";
import { getCampaign, listCampaigns, onAllPosts, ownDefaults, ownKeywords, saveCampaign, updateCampaignFromApi, validateCampaign, type Campaign } from "./campaigns";
import { matchesKeyword, parseKeywords } from "./match";
import { log, type Ctx } from "./context";
import { listLeads } from "./export";
import { checkTestLead, getDelivery, sendTestLead, webhookConfig } from "./leadwebhook";
import { campaignFromRequest, checkCaption, waitingWithVideoId, type NewCampaignRequest } from "./newcampaign";
import { attachmentOf, campaignWarnings } from "./readiness";
import { listAccountDays, listPosts, readMediaStats, type MediaStats } from "./insights";
import { attachNamedPost, checkNewPostsNow, type CheckRefusal, type NamedAttachRefusal } from "./nextpost";
import type { Media } from "./meta/client";
import { shortcutKeywords } from "./settings";
import { saveMetaLoad } from "./throttle";
import { campaignCounts, campaignTotals, listActivity } from "./stats";
import { iso } from "./time";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

/** Instagram's lifetime numbers for a campaign's post, as last read; null until read. Watch time and skip rate are for Reels only. */
function postJson(m: MediaStats | undefined) {
  if (!m?.updatedAt) return null;
  return {
    views: m.views ?? null,
    reach: m.reach ?? null,
    likes: m.likes ?? null,
    comments: m.comments ?? null,
    shares: m.shares ?? null,
    saves: m.saved ?? null,
    reposts: m.reposts ?? null,
    avg_watch_time_ms: m.avgWatchTimeMs ?? null,
    skip_rate_percent: m.skipRatePercent ?? null,
    updated_at: iso(m.updatedAt),
  };
}

function campaignJson(c: Campaign, leadWebhookOn: boolean) {
  return {
    id: c.id,
    name: c.name,
    video_id: c.videoId || null,
    trial: c.trial,
    trial_of: c.trialOf || null,
    keywords: c.keywords,
    any_comment: c.anyComment,
    media_id: c.mediaId,
    media_label: c.mediaLabel,
    all_posts: onAllPosts(c),
    waits_for_next_post: c.nextPostAfter !== null,
    email_mode: c.emailMode,
    email_tag: c.emailTag || null,
    opening_button: c.openingButton || null,
    links: c.links,
    link_title: c.linkTitle || null,
    follow_check: c.followCheck,
    dm_keyword: c.dmKeyword,
    active: c.active,
    created_at: iso(c.createdAt),
    updated_at: iso(c.updatedAt),
    attachment: attachmentOf(c),
    waiting_since: c.nextPostAfter !== null ? iso(c.nextPostAfter) : null,
    asks_for_email: c.emailMode !== "none",
    has_link: c.links.length > 0,
    has_link_title: !!c.linkTitle,
    warnings: campaignWarnings(c, leadWebhookOn),
  };
}

function parseSince(v: string | null): number | undefined {
  if (!v) return undefined;
  const t = Date.parse(v);
  return Number.isNaN(t) ? undefined : t;
}

/**
 * Read-only JSON for integrations (a knowledge base, a newsletter sync, a script).
 * Every request needs `Authorization: Bearer <token>` from Settings.
 */
/** Requests bigger than this are refused before parsing: a campaign is a few kilobytes. */
const MAX_BODY = 32 * 1024;

async function readBody(request: Request): Promise<Record<string, unknown> | string> {
  const raw = await request.text();
  if (raw.length > MAX_BODY) return "The request body is too large.";
  try {
    const body = JSON.parse(raw) as unknown;
    return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : "Send a JSON object.";
  } catch {
    return "Send a JSON object, with Content-Type: application/json.";
  }
}

/**
 * The write side: POST /api/campaigns creates a campaign that waits for the next
 * post, from that post's caption; POST /api/campaigns/check says whether a caption
 * would attach a campaign, and saves nothing. Creating needs the write token;
 * checking takes either token, since it shows nothing the read token can't.
 */
const TEST_LEAD_STATUS = { no_webhook: 409, bad_email: 422, no_campaign: 404 } as const;

/**
 * POST /api/test-lead: what Settings, "Send a test lead" does. Sends a lead marked
 * as a test to the lead webhook, through the same checks and code, and answers
 * with what the receiver said, so a script can check the chain end to end.
 */
async function testLead(ctx: Ctx, body: Record<string, unknown>): Promise<Response> {
  if (body.email !== undefined && typeof body.email !== "string") return json({ error: "Send `email` as a string." }, 400);
  if (body.name !== undefined && body.name !== null && typeof body.name !== "string") return json({ error: "Send `name` as a string." }, 400);
  const campaignId = body.campaign_id === undefined || body.campaign_id === null ? null : Number(body.campaign_id);
  if (campaignId !== null && !(Number.isInteger(campaignId) && campaignId > 0)) return json({ error: "Send `campaign_id` as a campaign's id, or leave it out." }, 400);
  const checked = await checkTestLead(ctx, { email: (body.email as string | undefined) ?? "", name: body.name as string | null | undefined, campaignId });
  if ("error" in checked) return json({ error: checked.error, problem: checked.problem }, TEST_LEAD_STATUS[checked.problem]);
  const { id, attempt } = await sendTestLead(ctx, checked);
  const d = (await getDelivery(ctx, id))!;
  const message =
    d.status === "delivered"
      ? `Test lead delivered (${d.last_result}).`
      : d.status === "failed"
        ? `The test lead was refused (${d.last_result}) and won't be retried.`
        : attempt
          ? `The test lead didn't get through yet (${d.last_result}). OwnChats tries again at ${iso(d.next_attempt_at!)}, as it would for a real lead.`
          : "The test lead is queued and goes out within a minute.";
  return json({
    delivery_id: id,
    status: d.status,
    message,
    http_status: attempt?.status || null,
    result: attempt?.result ?? null,
    reply: attempt?.reply || null,
    attempts: d.attempts,
    next_attempt_at: d.status === "pending" && d.next_attempt_at ? iso(d.next_attempt_at) : null,
    campaign_id: checked.campaign.id || null,
  });
}

const CHECK_MESSAGE: Record<CheckRefusal, string> = {
  too_soon: "The post list was read less than a minute ago, so it wasn't read again. Waiting campaigns were checked against that list.",
  rate_limited: "Instagram's rate limit is near or reached, so the post list wasn't read. Waiting campaigns were checked against the list read last; the Cron keeps looking every minute.",
  not_connected: "Instagram is not connected, so nothing was read.",
  meta_error: "Instagram refused to list the posts. Waiting campaigns were checked against the list read last.",
};

/**
 * POST /api/posts/check: look for a new post now (nextpost.ts, checkNewPostsNow). Says
 * whether it read, why not, and what it attached, with no commenter data: the number of
 * comments sent back to be answered, never who wrote them.
 */
async function checkPosts(ctx: Ctx): Promise<Response> {
  const r = await checkNewPostsNow(ctx);
  // The usage Meta reported on this read, for the Cron to go by.
  await saveMetaLoad(ctx.db, ctx.env.ADMIN_PASSWORD, ctx.load);
  for (const a of r.attached) {
    await log(ctx, { kind: "api", outcome: "saved", reason: `Campaign attached to its post by POST /api/posts/check, ${a.queued} earlier comment(s) queued for the next run`, campaignId: a.campaign.id });
  }
  const attachedText = r.attached.length ? ` Attached ${r.attached.map((a) => `campaign ${a.campaign.id} (${a.campaign.name})`).join(", ")}.` : "";
  return json({
    read: r.read,
    reason: r.reason,
    message: (r.reason ? CHECK_MESSAGE[r.reason] : "The post list was read from Instagram.") + attachedText,
    problem: r.problem,
    list_read_at: r.listReadAt ? iso(r.listReadAt) : null,
    next_read_at: iso(r.nextReadAt),
    attached: r.attached.map((a) => ({
      campaign_id: a.campaign.id,
      name: a.campaign.name,
      video_id: a.campaign.videoId || null,
      media_id: a.post.id,
      permalink: a.post.permalink || null,
      posted_at: a.post.timestamp ? iso(a.post.timestamp) : null,
      early_comments_queued: a.queued,
    })),
    still_waiting: r.stillWaiting.map((c) => ({ campaign_id: c.id, name: c.name, video_id: c.videoId || null, waiting_since: iso(c.nextPostAfter!) })),
  });
}

const EDITABLE = ["name", "link", "link_title", "keywords", "add_keywords", "video_id", "trial", "trial_of"];
const EDITABLE_WORDS = "`name`, `link`, `link_title`, `keywords`, `add_keywords`, `video_id`, `trial` and `trial_of`";

/** Whether two campaigns listen on the same post: the same one post, both waiting for the next post, or both on every post. */
function samePost(a: Campaign, b: Campaign): boolean {
  if (a.nextPostAfter !== null || b.nextPostAfter !== null) return a.nextPostAfter !== null && b.nextPostAfter !== null;
  return a.mediaId === b.mediaId;
}

/**
 * The added keywords another active keyword campaign on the same post already answers,
 * either way round ("SET UP" in "SET UP NOW", or the reverse), so a comment would go to
 * the other campaign or be fought over. The shortcuts from Settings are shared on purpose
 * and never count.
 */
function keywordClashes(c: Campaign, added: string[], campaigns: Campaign[], shortcuts: string[]): string[] {
  const out: string[] = [];
  const mine = ownKeywords({ keywords: added }, shortcuts);
  for (const other of campaigns) {
    if (other.id === c.id || !other.active || other.anyComment || !samePost(c, other)) continue;
    const theirs = ownKeywords(other, shortcuts);
    for (const k of mine) {
      const hit = theirs.find((t) => matchesKeyword(k, [t]) || matchesKeyword(t, [k]));
      if (hit) out.push(`"${k}" is already answered by campaign ${other.id} (${other.name}) on the same post, as "${hit}".`);
    }
  }
  return out;
}

/** A keyword list as the API sends it, cleaned the way the dashboard's keyword field is: trimmed, spaces joined, empties and repeats (in any case) dropped. */
function keywordList(value: unknown, field: string, errors: string[]): string[] | null {
  if (value === undefined) return null;
  if (!Array.isArray(value) || value.some((k) => typeof k !== "string")) {
    errors.push(`\`${field}\` must be a list of strings.`);
    return null;
  }
  const commas = value.filter((k) => /[,\n]/.test(k));
  if (commas.length) errors.push(`A keyword can't hold a comma or a line break, which separate keywords in the dashboard (${commas.map((k) => JSON.stringify(k)).join(", ")}). Send each spelling as its own item.`);
  return parseKeywords(value.join(","));
}

/**
 * POST /api/campaigns/<id>: a new name, link, link title, keywords, video id or Trial Reel marks for an existing campaign,
 * so the tool that names a video after its hook can follow a later change of hook, an
 * agent can add the spellings a campaign should also answer, and a post found to be a trial can say so. Nothing else on the campaign
 * changes; the rest stays a dashboard edit. `link` replaces the first link's address and keeps its button label and the
 * other links, so a guide link can carry the video it was sent for (`?video=SF-22`). DMs sent from then on carry it; a
 * /go/ link already sent keeps leading where it did, until that same person is sent the link again.
 */
async function editFromApi(ctx: Ctx, id: number, body: Record<string, unknown>): Promise<Response> {
  const c = await getCampaign(ctx.db, id);
  if (!c) return json({ error: "No campaign with that id." }, 404);
  const errors: string[] = [];
  const other = Object.keys(body).filter((k) => !EDITABLE.includes(k));
  if (other.length) errors.push(`Only ${EDITABLE_WORDS} can be changed here; send \`media_id\` on its own to attach a waiting campaign to a post; edit the rest in the dashboard (${other.map((k) => `\`${k}\``).join(", ")}).`);
  if (EDITABLE.every((k) => body[k] === undefined)) errors.push("Send `name`, `link`, `link_title`, `keywords`, `add_keywords`, `video_id`, `trial` or `trial_of`.");
  if (body.name !== undefined && typeof body.name !== "string") errors.push("`name` must be a string.");
  // As the create: a string, trimmed, not empty; whether it is a web address is validateCampaign's check below.
  if (body.link !== undefined && (typeof body.link !== "string" || !body.link.trim())) errors.push("`link` must be the full web address to send, like https://example.com/guide.");
  if (body.link_title !== undefined && typeof body.link_title !== "string") errors.push("`link_title` must be a string (empty for no title).");
  if (body.video_id !== undefined && typeof body.video_id !== "string") errors.push("`video_id` must be a string (empty for none).");
  if (body.trial !== undefined && typeof body.trial !== "boolean") errors.push("`trial` must be true or false.");
  if (body.trial_of !== undefined && typeof body.trial_of !== "string") errors.push("`trial_of` must be a string (empty for none).");
  const trialOf = typeof body.trial_of === "string" ? body.trial_of.trim() : null;
  if (body.trial === false && trialOf) errors.push("`trial_of` names the video a trial copies, so it can't go with `trial` false.");
  if (body.keywords !== undefined && body.add_keywords !== undefined) errors.push("Send `keywords` (the whole list) or `add_keywords` (spellings to add), not both.");
  const set = keywordList(body.keywords, "keywords", errors);
  const add = keywordList(body.add_keywords, "add_keywords", errors);
  if ((set || add) && c.anyComment) errors.push("This campaign answers any comment, so it has no keywords to change. Edit it in the dashboard.");
  if (add && !add.length) errors.push("`add_keywords` holds no keyword.");
  if (errors.length) return json({ error: errors.join(" "), errors }, 422);
  const keywords = set ?? (add ? parseKeywords([...c.keywords, ...add].join(",")) : c.keywords);
  const link = typeof body.link === "string" ? body.link.trim() : null;
  // The first link's address changes; its label and the other links stay. A campaign with no link yet gets one with the default label, as a create does.
  const links = link === null ? c.links : [c.links[0] ? { ...c.links[0], url: link } : { url: link, label: ownDefaults(ctx.settings).linkLabel }, ...c.links.slice(1)];
  const next = {
    ...c,
    name: typeof body.name === "string" ? body.name.trim() : c.name,
    links,
    linkTitle: typeof body.link_title === "string" ? body.link_title.trim() : c.linkTitle,
    keywords,
    videoId: typeof body.video_id === "string" ? body.video_id.trim() : c.videoId,
    // Naming the original marks the campaign a trial; taking the mark off clears the original with it.
    trial: trialOf ? true : typeof body.trial === "boolean" ? body.trial : c.trial,
    trialOf: body.trial === false ? "" : trialOf ?? c.trialOf,
  };
  // The same checks as the form and the create, but only the ones this change causes: a
  // campaign the dashboard saved with a problem of its own can still be changed.
  const before = new Set(validateCampaign(c));
  const caused = validateCampaign(next).filter((e) => !before.has(e));
  // Only keywords this call adds can clash: what the campaign already answers stays as it is.
  const had = new Set(c.keywords);
  const added = keywords.filter((k) => !had.has(k));
  if (caused.length) return json({ error: caused.join(" "), errors: caused }, 422);
  const clashes = added.length ? keywordClashes(c, added, await listCampaigns(ctx.db, true), shortcutKeywords(ctx.settings)) : [];
  if (clashes.length) return json({ error: clashes.join(" "), errors: clashes }, 409);
  // As the create does: no second campaign waiting for the next post under one video id.
  if (next.nextPostAfter !== null && next.videoId.toLowerCase() !== c.videoId.toLowerCase()) {
    const same = waitingWithVideoId(await listCampaigns(ctx.db), next.videoId);
    if (same) return json({ error: `Campaign ${same.id} (${same.name}) already waits for the next post with video id ${next.videoId}.`, campaign_id: same.id }, 409);
  }
  await updateCampaignFromApi(ctx.db, id, next, ctx.now());
  const changes = [
    next.name !== c.name && `name "${c.name}" to "${next.name}"`,
    next.links[0]?.url !== c.links[0]?.url && `link "${c.links[0]?.url ?? ""}" to "${next.links[0]?.url}"`,
    next.linkTitle !== c.linkTitle && `link title "${c.linkTitle}" to "${next.linkTitle}"`,
    JSON.stringify(next.keywords) !== JSON.stringify(c.keywords) && `keywords "${c.keywords.join(", ")}" to "${next.keywords.join(", ")}"`,
    next.videoId !== c.videoId && `video id "${c.videoId}" to "${next.videoId}"`,
    next.trial !== c.trial && (next.trial ? "marked as a Trial Reel" : "no longer marked as a Trial Reel"),
    next.trialOf !== c.trialOf && `trial of "${c.trialOf}" to "${next.trialOf}"`,
  ].filter(Boolean);
  await log(ctx, { kind: "api", outcome: "saved", reason: changes.length ? `Campaign changed through the API: ${changes.join(", ")}` : "Campaign change through the API changed nothing", campaignId: id });
  return json({ campaign: campaignJson((await getCampaign(ctx.db, id))!, !!webhookConfig(ctx)) });
}

const ATTACH_MESSAGE: Record<NamedAttachRefusal, string> = {
  not_waiting: "This campaign doesn't wait for the next post: it is attached to a post already, or set to every post. Nothing changed.",
  campaign_off: "This campaign is off, so it wasn't attached. Turn it on in the dashboard, then send this again.",
  post_too_old: "That post went up before this campaign started waiting for the next post, so it can't be the post it waits for. Nothing changed.",
  post_taken: "Another campaign already has that post. Nothing changed.",
  post_not_found: "That post isn't among the account's latest posts, even after reading them from Instagram just now. Check the post's id.",
  too_soon: "That post isn't in the post list read last, and the list was read less than a minute ago. Send this again after next_read_at.",
  rate_limited: "That post isn't in the post list read last, and Instagram's rate limit is near or reached, so the list wasn't read. Send this again in a few minutes.",
  not_connected: "Instagram is not connected, so the post list can't be read.",
  meta_error: "That post isn't in the post list read last, and Instagram refused to list the posts. Send this again in a minute.",
};

/**
 * POST /api/campaigns/<id> with `media_id`: attach a campaign that waits for the next post to
 * the post the caller names (nextpost.ts, attachNamedPost), for a tool that knows which post is
 * which without the caption saying so. Its own request: sent with any other field, it is refused.
 * Answers 200 when the campaign is on that post (`already` when it was before this call), and 409
 * with a `reason` when not, never a silent false. No commenter data: only how many earlier
 * comments went back to be answered by the next Cron run.
 */
async function attachFromApi(ctx: Ctx, id: number, body: Record<string, unknown>): Promise<Response> {
  const c = await getCampaign(ctx.db, id);
  if (!c) return json({ error: "No campaign with that id." }, 404);
  const others = Object.keys(body).filter((k) => k !== "media_id");
  if (others.length) return json({ error: `Send \`media_id\` on its own; change ${others.map((k) => `\`${k}\``).join(", ")} in a separate request.` }, 422);
  const mediaId = body.media_id;
  if (typeof mediaId !== "string" || !/^\d{1,30}$/.test(mediaId)) return json({ error: "Send `media_id` as the post's Instagram id, a string of digits." }, 422);

  const r = await attachNamedPost(ctx, c, mediaId);
  if (r.check) {
    await saveMetaLoad(ctx.db, ctx.env.ADMIN_PASSWORD, ctx.load);
    // What the read attached by caption, this campaign included when it went to the named post.
    for (const a of r.check.attached) {
      await log(ctx, { kind: "api", outcome: "saved", reason: `Campaign attached to its post by POST /api/campaigns/${id} reading the post list, ${a.queued} earlier comment(s) queued for the next run`, campaignId: a.campaign.id });
    }
  }
  const postFields = (p: Media | null) => ({ permalink: p?.permalink || null, posted_at: p?.timestamp ? iso(p.timestamp) : null });
  if (r.attached) {
    const byRead = !!r.check?.attached.some((a) => a.campaign.id === id);
    if (!r.already && !byRead) {
      await log(ctx, { kind: "api", outcome: "saved", reason: `Campaign attached to post ${mediaId} by POST /api/campaigns/${id}, ${r.queued} earlier comment(s) queued for the next run`, campaignId: id });
    }
    return json({
      attached: true,
      already: r.already,
      campaign_id: id,
      media_id: mediaId,
      queued: r.queued,
      ...postFields(r.post),
      message: r.already ? "The campaign was already on that post. Nothing changed." : `Campaign attached to the post. ${r.queued} earlier comment(s) go out with the next Cron run, within a minute.`,
    });
  }
  const current = r.campaign;
  return json(
    {
      attached: false,
      reason: r.reason,
      message: ATTACH_MESSAGE[r.reason],
      campaign_id: id,
      media_id: mediaId,
      ...postFields(r.post),
      waiting_since: current.nextPostAfter !== null ? iso(current.nextPostAfter) : null,
      campaign_media_id: current.mediaId,
      campaign_active: current.active,
      held_by_campaign_id: r.holder?.id ?? null,
      next_read_at: r.check ? iso(r.check.nextReadAt) : null,
      problem: r.check?.problem ?? null,
    },
    409,
  );
}

async function handleWrite(ctx: Ctx, request: Request, path: string): Promise<Response> {
  const editId = /^\/api\/campaigns\/(\d+)$/.exec(path)?.[1];
  if (path !== "/api/campaigns" && path !== "/api/campaigns/check" && path !== "/api/test-lead" && path !== "/api/posts/check" && !editId) {
    return json({ error: "Only POST /api/campaigns, POST /api/campaigns/<id>, POST /api/campaigns/check, POST /api/posts/check and POST /api/test-lead take a POST. GET /api lists the rest." }, 405);
  }
  const write = await apiAuthorized(ctx, request, "write");
  if (!write && !(path === "/api/campaigns/check" && (await apiAuthorized(ctx, request, "read")))) {
    return json({ error: "Send Authorization: Bearer <write token>. Create one in the dashboard under Settings, API write token." }, 401);
  }
  // Takes no body: an empty one or any JSON object is fine.
  if (path === "/api/posts/check") return checkPosts(ctx);
  const body = await readBody(request);
  if (typeof body === "string") return json({ error: body }, 400);

  if (path === "/api/test-lead") return testLead(ctx, body);
  if (editId && body.media_id !== undefined) return attachFromApi(ctx, Number(editId), body);
  if (editId) return editFromApi(ctx, Number(editId), body);

  if (path === "/api/campaigns/check") {
    const caption = typeof body.caption === "string" ? body.caption : "";
    if (!caption.trim()) return json({ error: "Send the post's caption as `caption`." }, 400);
    const given = Array.isArray(body.keywords) ? body.keywords.filter((k): k is string => typeof k === "string") : null;
    if (body.campaign_id !== undefined) {
      const c = await getCampaign(ctx.db, Number(body.campaign_id));
      if (!c) return json({ error: "No campaign with that id." }, 404);
      return json({ campaign_id: c.id, keywords: c.keywords, ...(await checkCaption(ctx, caption, c.keywords, c.id)) });
    }
    const keywords = given ?? [];
    return json({ keywords, ...(await checkCaption(ctx, caption, keywords)) });
  }

  const { input, caption, errors } = campaignFromRequest(ctx, body as NewCampaignRequest);
  if (!input) return json({ error: errors.join(" "), errors }, 422);
  const check = await checkCaption(ctx, caption, input.keywords);
  const campaigns = await listCampaigns(ctx.db);
  const same = waitingWithVideoId(campaigns, input.videoId);
  if (same) {
    return json({ error: `Campaign ${same.id} (${same.name}) already waits for the next post with video id ${input.videoId}. Edit it in the dashboard instead.`, campaign_id: same.id }, 409);
  }
  if (check.waiting_campaigns_it_would_attach.length) {
    const names = check.waiting_campaigns_it_would_attach.map((c) => `${c.id} (${c.name})`).join(", ");
    return json(
      { error: `This caption would also attach campaign ${names}, which waits already, so the new one would answer nobody. Use another keyword, or edit that campaign.`, check },
      409,
    );
  }
  const leadWebhookOn = !!webhookConfig(ctx);
  const preview = { ...input, id: 0, replyCursor: -1, createdAt: ctx.now(), updatedAt: ctx.now() };
  if (body.dry_run === true) {
    return json({ dry_run: true, campaign: { ...campaignJson(preview, leadWebhookOn), id: null }, check });
  }
  const id = await saveCampaign(ctx.db, input, null, ctx.now());
  await log(ctx, { kind: "api", outcome: "saved", reason: `Campaign created through the API, waiting for the next post`, campaignId: id });
  const saved = (await getCampaign(ctx.db, id))!;
  return json({ campaign: campaignJson(saved, leadWebhookOn), check }, 201);
}

export async function handleApi(ctx: Ctx, request: Request, url: URL): Promise<Response> {
  if (request.method === "POST") return handleWrite(ctx, request, url.pathname.replace(/\/+$/, ""));
  if (request.method !== "GET") return json({ error: "Use GET, or POST to create a campaign or send a test lead." }, 405);
  if (!(await apiAuthorized(ctx, request))) {
    return json({ error: "Send Authorization: Bearer <token>. Create a token in the dashboard under Settings." }, 401);
  }
  const path = url.pathname.replace(/\/+$/, "");
  const limit = Math.min(Number(url.searchParams.get("limit")) || 100, 1000);

  if (path === "/api") {
    return json({
      endpoints: {
        "GET /api/campaigns": "campaigns with their counts (clicks: people who clicked a link; people counted once: asked, answeredAutomatically, answeredByHand, tapped, waitingOnYou, and refused {people, recovered, answeredByHand, waiting, unreached}; failed, failedDms, refusedPublicReplies and failedLeadWebhooks count attempts, for diagnosis), their post's views, and what would stop them working (warnings), with the shortcut keywords from Settings that every keyword campaign on one post also answers. Every count of people, here and in /api/stats, leaves out your own accounts from Settings",
        "GET /api/leads?campaign_id=&since=ISO-8601&limit=": "emails collected, newest first",
        "GET /api/activity?campaign_id=&outcome=sent|skipped|failed&limit=": "what happened and why, newest first, with Meta's error code in detail",
        "GET /api/posts?since=ISO-8601&limit=": "the account's posts from the last 90 days with Instagram's numbers, newest first; Reels also carry avg_watch_time_ms and skip_rate_percent (views skipped within 3 seconds, 0 to 100)",
        "GET /api/account": "follower, following and post counts, read from Meta every 5 minutes (less often while Meta's rate limit is near); updated_at is the last read, problem says why it failed",
        "GET /api/account/days?since=YYYY-MM-DD&limit=": "the account's reach (split by followers, non-followers and unknown) and its follows and unfollows for each of Meta's days, which run midnight to midnight Pacific time, newest first; a day can change for 48 hours after it ends",
        "GET /api/stats": "totals and connection health",
        "GET /api/health": "for a watcher outside OwnChats: ok, the owner alerts open now (key, name, title, message saying what to do, since) and checked_at, when the Cron last checked for them; with no alert URL set it checks on each call instead",
        "POST /api/campaigns": "write token: create a campaign that waits for the next post, from its caption (dry_run: true saves nothing)",
        "POST /api/campaigns/<id>": "write token: change an existing campaign's name, link (the first link's address, keeping its button label and any other links; DMs sent from then on carry it, links already sent are left alone), link_title (what the first link leads to), keywords, video_id or Trial Reel marks, and nothing else (media_id alone attaches it to a post, below); send name, link and link_title as strings, keywords as the whole list, or add_keywords to add spellings to it, trial as true or false, and trial_of as the video id a trial copies (empty for none)",
        "POST /api/campaigns/<id> with media_id": "write token: attach a campaign that waits for the next post to the post you name (media_id, a string of digits, sent on its own), whatever its caption says; reads the post list once if the post isn't in it yet (at most once a minute). 200 { attached: true, already, media_id, queued } (queued: earlier comments the next Cron run answers), or 409 { attached: false, reason, message }, reason one of not_waiting, campaign_off, post_too_old, post_taken (held_by_campaign_id), post_not_found, too_soon (retry after next_read_at), rate_limited, not_connected, meta_error",
        "POST /api/campaigns/check": "either token: whether a caption would attach a campaign with these keywords (or campaign_id), and what else it would touch",
        "POST /api/posts/check": "write token: look for a new post now, past the 10-minute cache, at most one read a minute: attaches campaigns waiting for the next post (their earlier comments are answered by the next Cron run) and lists the last 2 days' posts in GET /api/posts (read token) at once; says whether it read (read, reason: too_soon, rate_limited, not_connected or meta_error), what it attached and what still waits, and next_read_at",
        "POST /api/test-lead": "write token: send a lead marked as a test to the lead webhook, as Settings does (email, optional name and campaign_id), and see what the receiver answered",
      },
    });
  }
  if (path === "/api/campaigns") {
    const totals = await campaignTotals(ctx);
    const counts = totals.counts;
    const campaigns = await listCampaigns(ctx.db);
    const people = await peopleCounts(ctx, campaigns.map((c) => c.id), undefined, totals.people);
    const stats = await readMediaStats(ctx, campaigns.flatMap((c) => (c.mediaId ? [c.mediaId] : [])));
    return json({
      campaigns: campaigns.map((c) => ({ ...campaignJson(c, !!webhookConfig(ctx)), counts: counts.has(c.id) || people.has(c.id) ? { ...counts.get(c.id), ...people.get(c.id) } : null, post: postJson(c.mediaId ? stats.get(c.mediaId) : undefined) })),
      shortcut_keywords: shortcutKeywords(ctx.settings),
    });
  }
  if (path === "/api/leads") {
    const leads = await listLeads(ctx, {
      campaignId: Number(url.searchParams.get("campaign_id")) || undefined,
      since: parseSince(url.searchParams.get("since")),
      limit,
    });
    return json({
      leads: leads.map((l) => ({
        id: l.id,
        email: l.email,
        instagram_username: l.username,
        campaign_id: l.campaign_id,
        campaign: l.campaign_name,
        consented_at: iso(l.consented_at),
        consent_text: l.consent_text,
      })),
    });
  }
  if (path === "/api/activity") {
    const rows = await listActivity(ctx, {
      limit,
      campaignId: Number(url.searchParams.get("campaign_id")) || undefined,
      outcome: url.searchParams.get("outcome") ?? undefined,
    });
    return json({
      activity: rows.map((r) => ({
        at: iso(r.at),
        kind: r.kind,
        outcome: r.outcome,
        reason: r.reason,
        campaign_id: r.campaign_id,
        instagram_username: r.username,
        comment_id: r.comment_id,
        // Meta's own message and codes for a refusal ("Application request limit reached (HTTP 403, code 4)"), or the comment's text for a skipped comment.
        detail: r.detail,
      })),
    });
  }
  if (path === "/api/posts") {
    const posts = await listPosts(ctx, { since: parseSince(url.searchParams.get("since")), limit });
    const byPost = new Map<string, number[]>();
    for (const c of await listCampaigns(ctx.db)) if (c.mediaId) byPost.set(c.mediaId, [...(byPost.get(c.mediaId) ?? []), c.id]);
    return json({
      posts: posts.map((p) => ({
        id: p.mediaId,
        caption: p.caption,
        permalink: p.permalink,
        posted_at: iso(p.postedAt ?? 0) || null,
        media_type: p.mediaType,
        thumbnail_url: p.thumbnailUrl,
        views: p.views ?? null,
        reach: p.reach ?? null,
        likes: p.likes ?? null,
        comments: p.comments ?? null,
        shares: p.shares ?? null,
        saves: p.saved ?? null,
        reposts: p.reposts ?? null,
        avg_watch_time_ms: p.avgWatchTimeMs ?? null,
        skip_rate_percent: p.skipRatePercent ?? null,
        numbers_updated_at: p.updatedAt ? iso(p.updatedAt) : null,
        numbers_problem: p.problem,
        campaign_ids: byPost.get(p.mediaId) ?? [],
      })),
    });
  }
  if (path === "/api/health") return json(await health(ctx));
  if (path === "/api/account") {
    const s = ctx.settings;
    const count = (v: string | undefined) => (v === undefined || v === "" ? null : Number(v));
    return json({
      instagram_username: s.ig_username ?? null,
      followers: count(s.followers_count),
      follows: count(s.follows_count),
      media_count: count(s.media_count),
      updated_at: Number(s.account_stats_at) ? iso(Number(s.account_stats_at)) : null,
      problem: s.account_problem || null,
    });
  }
  if (path === "/api/account/days") {
    const since = url.searchParams.get("since") ?? "";
    if (since && !/^\d{4}-\d{2}-\d{2}$/.test(since)) return json({ error: "Send since as a date, YYYY-MM-DD." }, 400);
    const days = await listAccountDays(ctx, { since: since || undefined, limit });
    return json({
      time_zone: "America/Los_Angeles",
      days: days.map((d) => ({
        day: d.day,
        reach: d.reach,
        reach_followers: d.reachFollowers,
        reach_non_followers: d.reachNonFollowers,
        reach_unknown: d.reachUnknown,
        follows: d.follows,
        unfollows: d.unfollows,
        updated_at: d.updatedAt ? iso(d.updatedAt) : null,
        problem: d.problem,
      })),
    });
  }
  if (path === "/api/stats") {
    const counts = [...(await campaignCounts(ctx)).values()];
    const total = (k: "people" | "dmsSent" | "taps" | "emails" | "linksSent" | "clicks") => counts.reduce((n, c) => n + c[k], 0);
    const s = ctx.settings;
    return json({
      totals: {
        people: total("people"),
        dms_sent: total("dmsSent"),
        taps: total("taps"),
        emails: total("emails"),
        links_sent: total("linksSent"),
        clicks: total("clicks"),
      },
      health: {
        instagram_connected: !!(s.access_token && s.ig_user_id),
        instagram_username: s.ig_username ?? null,
        last_webhook_at: iso(Number(s.last_webhook_at)) || null,
        last_poll_at: iso(Number(s.last_poll_at)) || null,
        token_expires_at: Number(s.token_expires_at) ? iso(Number(s.token_expires_at)) : null,
        token_problem: s.token_problem || null,
        lead_webhook_configured: !!webhookConfig(ctx),
      },
    });
  }
  return json({ error: "Unknown endpoint. GET /api lists them." }, 404);
}
