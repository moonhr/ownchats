import { getCampaign, listCampaigns, matchComment, postLabel, type Campaign } from "./campaigns";
import type { Ctx } from "./context";
import { listedStatement } from "./insights";
import { captionAsksFor } from "./match";
import { MetaError, problemDetail, type Media } from "./meta/client";
import { MEDIA_CACHE_TTL, recentMedia } from "./pipeline/poll";
import { saveSettings, shortcutKeywords } from "./settings";
import { backgroundAllowed } from "./throttle";
import { DAY, MINUTE, PRIVATE_REPLY_WINDOW } from "./time";

/**
 * The post a waiting campaign belongs to: the first one published after it started
 * waiting whose caption asks for its keyword ("Comment AGENTS"). The caption is what
 * tells two waiting campaigns apart, and what keeps a keyword used on an old Reel
 * from mattering: only posts published since the campaign was armed count. An
 * any-comment campaign has no keyword to look for, so it takes the first new post.
 * Every keyword the campaign lists counts, a shortcut keyword included when the
 * campaign lists it itself: a Reel may ask for SKILLS while SKILLS is also a shortcut.
 * A shortcut a campaign only shares through Settings never attaches it, since every
 * campaign shares it and it can't tell two waiting campaigns apart.
 */
export function postFor(campaign: Campaign, oldestFirst: Media[]): Media | undefined {
  return oldestFirst.find((m) => m.timestamp > campaign.nextPostAfter! && (campaign.anyComment || captionAsksFor(m.caption ?? "", campaign.keywords)));
}

/** A post that went up while campaigns waited and that none of them attached to. */
export interface UntakenPost {
  post: Media;
  /** The campaigns on that were already waiting when it went up. */
  waiting: Campaign[];
}

/**
 * Posts published since a campaign started waiting that no campaign has: usually a
 * caption without the "Comment KEYWORD" line. Nothing else would show it, because the
 * campaign just keeps waiting and the post's comments match nothing. Reads the list
 * the Cron keeps (10 minutes old at most) while a campaign waits, so a page load calls no one.
 */
export function untakenPosts(ctx: Ctx, campaigns: Campaign[]): UntakenPost[] {
  const on = campaigns.filter((c) => c.active && c.nextPostAfter !== null);
  if (!on.length || !ctx.settings.media_cache) return [];
  const taken = new Set(campaigns.map((c) => c.mediaId));
  const dismissed = new Set(dismissedPosts(ctx));
  return (JSON.parse(ctx.settings.media_cache) as Media[]).flatMap((post) => {
    const waiting = on.filter((c) => post.timestamp > c.nextPostAfter!);
    return waiting.length && !taken.has(post.id) && !dismissed.has(post.id) ? [{ post, waiting }] : [];
  });
}

/** Most posts the owner said were not for a campaign that are remembered; the list only has to outlast the campaigns waiting. */
const DISMISSED_KEPT = 50;

/** The posts the owner said were not for a campaign, so the dashboard stops flagging them. */
export function dismissedPosts(ctx: Ctx): string[] {
  try {
    const parsed = JSON.parse(ctx.settings.untaken_dismissed ?? "[]") as unknown;
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Remembers that a post went up without a campaign on purpose (a question, a post with no
 * guide). Only the warning is affected: a waiting campaign still attaches to the post if its
 * caption is changed to ask for the keyword, and the post is not otherwise marked.
 */
export async function dismissUntakenPost(ctx: Ctx, mediaId: string): Promise<void> {
  if (!/^\d{1,30}$/.test(mediaId)) return;
  const list = [...dismissedPosts(ctx).filter((id) => id !== mediaId), mediaId].slice(-DISMISSED_KEPT);
  ctx.settings.untaken_dismissed = JSON.stringify(list);
  await saveSettings(ctx.db, ctx.env.ADMIN_PASSWORD, { untaken_dismissed: ctx.settings.untaken_dismissed });
}

/**
 * The owner attaches a flagged post to one of the campaigns that were waiting when it went
 * up, from the post's entry on the dashboard. Same end as picking the post in the campaign's
 * form, through the Cron's own attach, so comments already on the post that the campaign
 * answers get their DM too. Only a post still flagged and a campaign it was flagged for are
 * accepted; anything else changes nothing.
 */
export async function attachUntakenPost(ctx: Ctx, mediaId: string, campaignId: number): Promise<boolean> {
  if (!/^\d{1,30}$/.test(mediaId) || !Number.isSafeInteger(campaignId)) return false;
  const untaken = untakenPosts(ctx, await listCampaigns(ctx.db)).find((u) => u.post.id === mediaId);
  const campaign = untaken?.waiting.find((c) => c.id === campaignId);
  if (!untaken || !campaign) return false;
  return (await attach(ctx, campaign, untaken.post)) !== null;
}

/** Why POST /api/campaigns/<id> with `media_id` didn't attach: the campaign's state, the post's, or why the post list couldn't be read. */
export type NamedAttachRefusal = "not_waiting" | "campaign_off" | "post_too_old" | "post_taken" | "post_not_found" | CheckRefusal;

export type NamedAttachResult =
  | { attached: true; already: boolean; post: Media | null; queued: number; check: CheckResult | null }
  | { attached: false; reason: NamedAttachRefusal; campaign: Campaign; post: Media | null; holder: Campaign | null; check: CheckResult | null };

/**
 * A tool names the post a waiting campaign is for (the owner pressed "I posted" on that
 * video), so the caption doesn't have to ask for its keyword. The same guarantees as the
 * dashboard's attach on a flagged post (attachUntakenPost): the campaign is on and waits,
 * the post went up after the wait began, and no other campaign has it; then the Cron's own
 * attach, so the comments already on the post that the campaign answers get their DM.
 *
 * A post not in the list read last (a Reel up a minute ago) has the list read again through
 * checkNewPostsNow, so its once-a-minute limit and Meta's load hold; that read also attaches
 * other waiting campaigns by their caption, as the Cron would have a minute later. A post
 * the owner dismissed as not for a campaign can still be named: the caller says it is.
 */
export async function attachNamedPost(ctx: Ctx, campaign: Campaign, mediaId: string): Promise<NamedAttachResult> {
  const cached = (): Media[] => (ctx.settings.media_cache ? (JSON.parse(ctx.settings.media_cache) as Media[]) : []);
  if (campaign.mediaId === mediaId && campaign.nextPostAfter === null) {
    await undismiss(ctx, mediaId);
    return { attached: true, already: true, post: cached().find((m) => m.id === mediaId) ?? null, queued: 0, check: null };
  }
  const refuse = (reason: NamedAttachRefusal, post: Media | null = null, holder: Campaign | null = null, check: CheckResult | null = null, c = campaign): NamedAttachResult => ({
    attached: false,
    reason,
    campaign: c,
    post,
    holder,
    check,
  });
  if (campaign.nextPostAfter === null) return refuse("not_waiting");
  if (!campaign.active) return refuse("campaign_off");

  let post = cached().find((m) => m.id === mediaId);
  let check: CheckResult | null = null;
  if (!post) {
    check = await checkNewPostsNow(ctx);
    const mine = check.attached.find((a) => a.campaign.id === campaign.id);
    // The read attached it by its caption: to this post, which is what was asked, or to another one.
    if (mine?.post.id === mediaId) {
      await undismiss(ctx, mediaId);
      return { attached: true, already: false, post: mine.post, queued: mine.queued, check };
    }
    if (mine) return refuse("not_waiting", null, null, check, (await getCampaign(ctx.db, campaign.id)) ?? campaign);
    post = cached().find((m) => m.id === mediaId);
    // Not read with no reason given: the minute was claimed but the call budget held the read back, so it can be retried like too_soon.
    if (!post) return refuse(check.read ? "post_not_found" : check.reason ?? "too_soon", null, null, check);
  }
  if (!(post.timestamp > campaign.nextPostAfter)) return refuse("post_too_old", post, null, check);
  const holder = (await listCampaigns(ctx.db)).find((c) => c.mediaId === mediaId && c.id !== campaign.id);
  if (holder) return refuse("post_taken", post, holder, check);

  const queued = await attach(ctx, campaign, post);
  if (queued === null) return refuse("not_waiting", post, null, check, (await getCampaign(ctx.db, campaign.id)) ?? campaign);
  await undismiss(ctx, mediaId);
  return { attached: true, already: false, post, queued, check };
}

/** Takes a post off the owner's not-for-a-campaign list once a campaign is on it. */
async function undismiss(ctx: Ctx, mediaId: string): Promise<void> {
  if (!dismissedPosts(ctx).includes(mediaId)) return;
  ctx.settings.untaken_dismissed = JSON.stringify(dismissedPosts(ctx).filter((id) => id !== mediaId));
  await saveSettings(ctx.db, ctx.env.ADMIN_PASSWORD, { untaken_dismissed: ctx.settings.untaken_dismissed });
}

/**
 * Called by the Cron every minute, before waiting comments are handled: attaches
 * each campaign that waits for the next post to its post (postFor). Comments on
 * that post that came in before, and that the campaign would have answered, go
 * back through the pipeline in the same run, so the minutes between posting and
 * attaching miss nobody. Reads the post list through its 10-minute cache, which
 * costs about 6 Meta calls an hour while a campaign waits; it reads past the cache
 * only when a comment arrived on a post OwnChats has never seen (newPostSeen),
 * which is how a new post shows itself, so a Reel's first commenters still get
 * their DM within a minute or two.
 */
export async function attachNextPosts(ctx: Ctx, campaigns?: Campaign[]): Promise<boolean> {
  if (!ctx.meta) return false;
  const waiting = (campaigns ?? (await listCampaigns(ctx.db))).filter((c) => c.nextPostAfter !== null);
  if (!waiting.length) return false;
  let media: Media[];
  try {
    media = await recentMedia(ctx, (await newPostSeen(ctx)) && backgroundAllowed(ctx.load, ctx.now(), "high"));
  } catch (err) {
    await saveSettings(ctx.db, ctx.env.ADMIN_PASSWORD, { next_post_problem: `${ctx.now()}|${problemDetail(err)}` });
    return false;
  }
  if (ctx.settings.next_post_problem) await saveSettings(ctx.db, ctx.env.ADMIN_PASSWORD, { next_post_problem: "" });
  return (await attachFrom(ctx, waiting, media)).length > 0;
}

/** A waiting campaign attached to its post, and how many comments already on the post went back to be answered. */
export interface Attached {
  campaign: Campaign;
  post: Media;
  queued: number;
}

/** Attaches each waiting campaign whose post is in `media` (postFor), by the Cron's rules. */
async function attachFrom(ctx: Ctx, waiting: Campaign[], media: Media[]): Promise<Attached[]> {
  const oldestFirst = [...media].filter((m) => m.timestamp).sort((a, b) => a.timestamp - b.timestamp);
  const out: Attached[] = [];
  for (const campaign of waiting) {
    const post = postFor(campaign, oldestFirst);
    const queued = post ? await attach(ctx, campaign, post) : null;
    if (post && queued !== null) out.push({ campaign, post, queued });
  }
  return out;
}

/** The shortest time between two reads of the post list forced by POST /api/posts/check, the Cron's own forced reads included. */
export const CHECK_EVERY = MINUTE;
/** Posts younger than this, from the list read, are stored at once in media_stats, so GET /api/posts has them. Older ones come with the hourly listing. */
const LIST_NOW = 2 * DAY;

export type CheckRefusal = "too_soon" | "rate_limited" | "not_connected" | "meta_error";

export interface CheckResult {
  /** True when this call read the post list from Instagram. */
  read: boolean;
  reason: CheckRefusal | null;
  /** Meta's own words when it refused the read. */
  problem: string | null;
  /** When the post list that was used was read, or 0 when there is none. */
  listReadAt: number;
  /** The earliest time a call can read again. */
  nextReadAt: number;
  attached: Attached[];
  stillWaiting: Campaign[];
}

/**
 * POST /api/posts/check: what the Cron does for a campaign waiting for the next post, now,
 * reading the post list past its cache. A tool calls it right after the owner says a post went
 * up, so the post is attached and listed in a minute or less instead of up to ten.
 *
 * At most one read every CHECK_EVERY, counted from the last read, the Cron's included, and
 * claimed in D1 so two calls at once can't both read. A call that doesn't read (too soon,
 * Meta's limit near or a pause, Instagram not connected) still attaches from the list read last,
 * which costs no Meta call. Comments the attach sends back are answered by the next Cron run,
 * as when the Cron attaches; nothing is sent from the request.
 */
export async function checkNewPostsNow(ctx: Ctx): Promise<CheckResult> {
  const now = ctx.now();
  const listAt = () => Number(ctx.settings.media_cache_at ?? 0);
  const cached = (): Media[] => (ctx.settings.media_cache ? (JSON.parse(ctx.settings.media_cache) as Media[]) : []);
  const waiting = (await listCampaigns(ctx.db)).filter((c) => c.nextPostAfter !== null);
  if (!ctx.meta) return { read: false, reason: "not_connected", problem: null, listReadAt: listAt(), nextReadAt: listAt() + CHECK_EVERY, attached: [], stillWaiting: waiting };
  let reason: CheckRefusal | null = null;
  let problem: string | null = null;
  let media: Media[] | null = null;
  // Attaching a waiting campaign is as urgent as the Cron's own look; with none waiting, the
  // read only lists the post sooner, which can wait like the hourly listing.
  if (now - listAt() < CHECK_EVERY) reason = "too_soon";
  else if (!backgroundAllowed(ctx.load, now, waiting.length ? "high" : "low")) reason = "rate_limited";
  else if (!(await claimCheck(ctx, now))) reason = "too_soon";
  else {
    const before = listAt();
    try {
      media = await recentMedia(ctx, true);
      if (listAt() === before) media = null;
      if (ctx.settings.next_post_problem) await saveSettings(ctx.db, ctx.env.ADMIN_PASSWORD, { next_post_problem: "" });
    } catch (err) {
      reason = err instanceof MetaError && err.rateLimited ? "rate_limited" : "meta_error";
      problem = problemDetail(err);
      await saveSettings(ctx.db, ctx.env.ADMIN_PASSWORD, { next_post_problem: `${now}|${problem}` });
    }
  }
  const read = media !== null;
  const list = media ?? cached();
  const attached = waiting.length ? await attachFrom(ctx, waiting, list) : [];
  const recent = list.filter((m) => m.timestamp && now - m.timestamp < LIST_NOW).sort((a, b) => b.timestamp - a.timestamp);
  // Only a fresh read is stored: the list read earlier was stored then, or is in the hourly listing.
  if (read && recent.length) await ctx.db.batch(recent.map((m) => listedStatement(ctx, m, now)));
  const taken = new Set(attached.map((a) => a.campaign.id));
  return {
    read,
    reason,
    problem,
    listReadAt: listAt(),
    nextReadAt: Math.max(listAt(), Number(ctx.settings.post_check_at ?? 0)) + CHECK_EVERY,
    attached,
    stillWaiting: waiting.filter((c) => !taken.has(c.id)),
  };
}

/** Takes this minute's read for one call: false when another call took it within CHECK_EVERY. */
async function claimCheck(ctx: Ctx, now: number): Promise<boolean> {
  const row = await ctx.db
    .prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES ('post_check_at', ?1, ?1)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
       WHERE CAST(settings.value AS INTEGER) <= ?2 RETURNING value`,
    )
    .bind(String(now), now - CHECK_EVERY)
    .first();
  if (row) ctx.settings.post_check_at = String(now);
  return !!row;
}

/**
 * Whether a comment came in, since the post list was last read, on a post that is in
 * neither that list nor the account's hourly post list: a post that just went up.
 * Old posts are in the hourly list, so comments on them never force a read.
 */
async function newPostSeen(ctx: Ctx): Promise<boolean> {
  const cachedAt = Number(ctx.settings.media_cache_at ?? 0);
  if (ctx.now() - cachedAt < MINUTE) return false;
  const known = ctx.settings.media_cache ? (JSON.parse(ctx.settings.media_cache) as Media[]).map((m) => m.id) : [];
  const row = await ctx.db
    .prepare(
      `SELECT 1 AS yes FROM comments WHERE received_at > ?1 AND media_id NOT IN (SELECT value FROM json_each(?2))
         AND media_id NOT IN (SELECT media_id FROM media_stats) LIMIT 1`,
    )
    .bind(Math.max(cachedAt, ctx.now() - MEDIA_CACHE_TTL), JSON.stringify(known))
    .first();
  return !!row;
}

/** Attaches a waiting campaign to its post; the number of earlier comments sent back to be answered, or null when it no longer waited. */
async function attach(ctx: Ctx, campaign: Campaign, post: Media): Promise<number | null> {
  const now = ctx.now();
  // Only if it still waits since the same time: an edit in between wins.
  const done = await ctx.db
    .prepare("UPDATE campaigns SET media_id = ?, media_label = ?, next_post_after = NULL, updated_at = ? WHERE id = ? AND next_post_after = ?")
    .bind(post.id, postLabel(post), now, campaign.id, campaign.nextPostAfter)
    .run();
  if (done.meta.changes !== 1) return null;
  const attached: Campaign = { ...campaign, mediaId: post.id, mediaLabel: postLabel(post), nextPostAfter: null };

  // Comments that reached the post first were skipped as matching no campaign. Those
  // this campaign answers go back as new, already given to it (their keyword was just
  // checked), and the pipeline checks every other rule again. Given to it, so a run that
  // read the campaigns before this attach, and still sees the campaign waiting, answers
  // them too instead of skipping them again.
  const { results } = await ctx.db
    .prepare(
      `SELECT id, text FROM comments
       WHERE media_id = ? AND status = 'skipped' AND reason = 'no matching campaign' AND from_id IS NOT NULL AND commented_at > ?`,
    )
    .bind(post.id, now - PRIVATE_REPLY_WINDOW)
    .all<{ id: string; text: string }>();
  const shortcuts = shortcutKeywords(ctx.settings);
  const early = results.filter((r) => matchComment([attached], post.id, r.text, shortcuts)).map((r) => r.id);
  const [, requeued] = await ctx.db.batch([
    listedStatement(ctx, post, now),
    ctx.db
      .prepare(
        `UPDATE comments SET status = 'new', reason = NULL, campaign_id = ?2, attempts = 0, locked_at = NULL
         WHERE id IN (SELECT value FROM json_each(?1)) AND status = 'skipped' AND reason = 'no matching campaign'`,
      )
      .bind(JSON.stringify(early), campaign.id),
  ]);
  return requeued?.meta.changes ?? 0;
}
