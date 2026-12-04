import { answersShortcuts, getCampaign, listCampaigns, onAllPosts, ownKeywords, type Campaign } from "./campaigns";
import { log, logStatement, type Ctx } from "./context";
import { APP_BLOCKED_REASON, explainError, explainHideError, type HideRefusal } from "./meta/client";
import { CommentText, KeywordSet, matchesKeyword, parseKeywords } from "./match";
import { handleComment } from "./pipeline/comments";
import { shortcutKeywords } from "./settings";
import { DAY, HOUR, PRIVATE_REPLY_WINDOW } from "./time";

/**
 * Comments a campaign could still answer by hand: skipped, but close to its
 * keyword, naming it in a longer comment, matching it now, or written before the campaign started. Only these
 * two skip reasons qualify: OwnChats never sent a private reply for them, so
 * answering one can't be a second reply from OwnChats.
 */
const ANSWERABLE = ["no matching campaign", "written before the campaign started"];
const NO_MATCH = ANSWERABLE[0]!;
/** The skip reason of a comment the owner chose to leave unanswered: it leaves To check and counts nowhere. */
export const IGNORED = "ignored on To check";
/**
 * The skip reason of a comment the owner hid on Instagram from To check: like IGNORED, it leaves
 * To check and counts nowhere. Hiding never happens on its own, only on the owner's click.
 */
export const HIDDEN = "hidden on To check";
/** The list and its count look at this many recent skipped comments at most. */
const SCAN_LIMIT = 500;
/** Too close to the end of Meta's window to be worth a click. */
const MIN_LEFT = 60_000;

export type MissedWhy = "close" | "long" | "matches" | "before";

export interface MissedComment {
  id: string;
  text: string;
  /** The writer's Instagram id: what "Hide all" goes by, since a username can be missing. */
  fromId: string;
  fromUsername: string | null;
  commentedAt: number;
  /** The comment's skip reason, kept in the log of a hide for its Undo. */
  skipReason: string;
  why: MissedWhy;
  /** For "close": the keyword it came close to, and the spelling to add, if one makes sense. */
  keyword: string | null;
  spelling: string | null;
  /** Also written before the campaign started. */
  beforeStart: boolean;
  /** Milliseconds left in Meta's 7-day window. */
  left: number;
  /** The post's Instagram address as OwnChats stored it (media_stats), or null when it never read one. */
  permalink: string | null;
}

interface Candidate {
  id: string;
  text: string;
  from_id: string;
  from_username: string | null;
  commented_at: number;
  reason: string;
  campaign_id: number | null;
  media_id: string;
  permalink?: string | null;
}

/** A writer's Instagram profile, or null when the username is unknown. */
export function profileUrl(username: string | null): string | null {
  return username ? `https://www.instagram.com/${encodeURIComponent(username)}/` : null;
}

/**
 * The post and the comment on Instagram, from the post's stored permalink and the comment's
 * Graph API id. Null, so neither link is shown, when the permalink is missing or isn't an
 * Instagram post or Reel address. The comment address (/p/<shortcode>/c/<id>/) is the one
 * Instagram's app shares; Meta doesn't document it for Graph API comment ids.
 */
export function postLinks(permalink: string | null | undefined, commentId: string): { post: string; comment: string } | null {
  if (!permalink) return null;
  let url: URL;
  try {
    url = new URL(permalink);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || !/^(www\.)?instagram\.com$/.test(url.hostname)) return null;
  const m = /^\/(?:[A-Za-z0-9._]+\/)?(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)\/?$/.exec(url.pathname);
  if (!m) return null;
  return { post: url.href, comment: `https://www.instagram.com/p/${m[1]}/c/${encodeURIComponent(commentId)}/` };
}

/** What is left of Meta's 7-day window for one comment. */
export function timeLeft(ms: number): string {
  if (ms >= 2 * DAY) return `${Math.floor(ms / DAY)} days left to answer`;
  if (ms >= DAY) return "1 day left to answer";
  if (ms >= 2 * HOUR) return `${Math.floor(ms / HOUR)} hours left to answer`;
  return "less than 2 hours left to answer";
}

function onItsPosts(c: Candidate, campaign: Campaign): boolean {
  return c.media_id === campaign.mediaId || onAllPosts(campaign);
}

/**
 * Why a skipped comment is worth answering for this campaign, or null. The
 * comment's text is read once per request (`read`), and the campaign's keywords
 * prepared once (`keywords`, its own; `shortcuts`, from Settings, or null where
 * they don't apply), because this runs for every candidate and every campaign on
 * each dashboard load, inside the free plan's 10 ms of CPU.
 */
function judge(
  c: Candidate,
  read: (c: Candidate) => CommentText,
  campaign: Campaign,
  keywords: KeywordSet,
  shortcuts: KeywordSet | null,
): Pick<MissedComment, "why" | "keyword" | "spelling"> | null {
  if (c.reason !== NO_MATCH) return c.campaign_id === campaign.id ? { why: "before", keyword: null, spelling: null } : null;
  if (!onItsPosts(c, campaign)) return null;
  // It matched no active campaign when it came in. It may match now: the campaign was off, or the spelling or shortcut is new.
  if (campaign.anyComment || keywords.matches(read(c)) || shortcuts?.matchesExactly(read(c))) return { why: "matches", keyword: null, spelling: null };
  // It names the keyword or a shortcut, in a comment too long to be answered by itself: "So now I have to read instead of listen?"
  if (keywords.contains(read(c)) || shortcuts?.contains(read(c))) return { why: "long", keyword: null, spelling: null };
  // Near misses are looked for against the campaign's own keywords only: a spelling is added to the campaign.
  const near = keywords.closeTo(read(c));
  return near ? { why: "close", keyword: near.keyword, spelling: near.spelling } : null;
}

const ORDER: Record<MissedWhy, number> = { close: 0, long: 0, matches: 1, before: 2 };

/**
 * The comments to check, per campaign: near misses first, then comments that
 * match now, then those written before the campaign started. Leaves out people
 * who already got the campaign's DM, and comments Meta no longer lets anyone answer.
 */
export async function missedComments(ctx: Ctx, campaigns: Campaign[], fromIds?: string[]): Promise<Map<number, MissedComment[]>> {
  const out = new Map<number, MissedComment[]>();
  if (!campaigns.length) return out;
  const since = ctx.now() - PRIVATE_REPLY_WINDOW + MIN_LEFT;
  // Only comments these campaigns could answer: written before one of them started,
  // or matching no campaign on a post one of them watches.
  const ids = JSON.stringify(campaigns.map((c) => c.id));
  const allPosts = campaigns.some(onAllPosts) ? 1 : 0;
  const posts = JSON.stringify(campaigns.flatMap((c) => (c.mediaId ? [c.mediaId] : [])));
  const filter = `status = 'skipped' AND from_id IS NOT NULL AND commented_at > ?1 AND (
      (reason = 'written before the campaign started' AND campaign_id IN (SELECT value FROM json_each(?2)))
      OR (reason = 'no matching campaign' AND (?3 = 1 OR media_id IN (SELECT value FROM json_each(?4)))))
      AND (?5 IS NULL OR from_id IN (SELECT value FROM json_each(?5)))`;
  const binds = [since, ids, allPosts, posts, fromIds ? JSON.stringify(fromIds) : null];
  const [candidates, people] = await ctx.db.batch<Record<string, unknown>>([
    ctx.db
      .prepare(
        `SELECT id, text, from_id, from_username, commented_at, reason, campaign_id, media_id,
           (SELECT permalink FROM media_stats WHERE media_stats.media_id = comments.media_id) AS permalink FROM comments
         WHERE ${filter} ORDER BY commented_at DESC LIMIT ${SCAN_LIMIT}`,
      )
      .bind(...binds),
    ctx.db
      .prepare(
        `SELECT campaign_id, ig_user_id, commenter_id FROM conversations
         WHERE ig_user_id IN (SELECT from_id FROM comments WHERE ${filter}) OR commenter_id IN (SELECT from_id FROM comments WHERE ${filter})`,
      )
      .bind(...binds),
  ]);
  const answered = new Set<string>();
  for (const p of people!.results) {
    answered.add(`${p.campaign_id}:${p.ig_user_id}`);
    if (p.commenter_id) answered.add(`${p.campaign_id}:${p.commenter_id}`);
  }
  const rows = candidates!.results as unknown as Candidate[];
  const texts = new Map<string, CommentText>();
  const read = (c: Candidate) => {
    let t = texts.get(c.id);
    if (!t) texts.set(c.id, (t = new CommentText(c.text)));
    return t;
  };
  const shortcutList = shortcutKeywords(ctx.settings);
  const shortcuts = shortcutList.length ? new KeywordSet(shortcutList) : null;
  for (const campaign of campaigns) {
    const list: MissedComment[] = [];
    const keywords = new KeywordSet(ownKeywords(campaign, shortcutList));
    for (const c of rows) {
      if (answered.has(`${campaign.id}:${c.from_id}`)) continue;
      const verdict = judge(c, read, campaign, keywords, answersShortcuts(campaign) ? shortcuts : null);
      if (!verdict) continue;
      list.push({
        id: c.id,
        text: c.text,
        fromId: c.from_id,
        fromUsername: c.from_username,
        commentedAt: c.commented_at,
        skipReason: c.reason,
        ...verdict,
        beforeStart: c.commented_at < campaign.createdAt,
        left: c.commented_at + PRIVATE_REPLY_WINDOW - ctx.now(),
        permalink: c.permalink ?? null,
      });
    }
    list.sort((a, b) => ORDER[a.why] - ORDER[b.why] || b.commentedAt - a.commentedAt);
    if (list.length) out.set(campaign.id, list);
  }
  return out;
}

export type AnswerProblem = "offline" | "off" | "gone" | "window" | "already" | "spelling";

/** Why "Answer" did nothing, in the dashboard's words. */
export const ANSWER_PROBLEM: Record<AnswerProblem, string> = {
  offline: "Instagram is not connected, so nothing can be sent. Reconnect on the setup page.",
  off: "Switch the campaign on first, then answer.",
  gone: "That comment can't be answered from here any more: it was answered, deleted, or isn't on this campaign's post.",
  window: "Meta no longer allows a DM for that comment: it is more than 7 days old.",
  already: "That person already got this campaign's DM.",
  spelling: "That spelling doesn't match the comment, so it wasn't added.",
};

/**
 * The owner's "Answer" (and "Add spelling and answer"): hands one skipped comment
 * to this campaign and runs it through the comment pipeline now. The pipeline
 * keeps every rule: one DM per person per campaign, Meta's 7-day window, and the
 * one private reply per comment, which Meta enforces too. The update only
 * succeeds once, so a second click sends nothing.
 */
export async function answerMissed(
  ctx: Ctx,
  campaignId: number,
  commentId: string,
  spelling: string,
): Promise<{ problem: AnswerProblem } | { status: string }> {
  if (!ctx.meta) return { problem: "offline" };
  const campaign = await getCampaign(ctx.db, campaignId);
  if (!campaign) return { problem: "gone" };
  if (!campaign.active) return { problem: "off" };
  const row = await ctx.db
    .prepare(
      `SELECT id, text, from_id, from_username, commented_at, reason, campaign_id, media_id FROM comments
       WHERE id = ? AND status = 'skipped' AND from_id IS NOT NULL AND reason IN (${ANSWERABLE.map(() => "?").join(", ")})`,
    )
    .bind(commentId, ...ANSWERABLE)
    .first<Candidate>();
  if (!row) return { problem: "gone" };
  if (row.reason === NO_MATCH ? !onItsPosts(row, campaign) : row.campaign_id !== campaign.id) return { problem: "gone" };
  if (ctx.now() - row.commented_at > PRIVATE_REPLY_WINDOW - MIN_LEFT) return { problem: "window" };
  const person = await ctx.db
    .prepare("SELECT 1 AS yes FROM conversations WHERE campaign_id = ?1 AND (ig_user_id = ?2 OR commenter_id = ?2) LIMIT 1")
    .bind(campaign.id, row.from_id)
    .first();
  if (person) return { problem: "already" };

  if (spelling) {
    const added = parseKeywords(spelling);
    if (campaign.anyComment || added.length !== 1 || added[0]!.length > 40 || !matchesKeyword(row.text, added)) return { problem: "spelling" };
    const keywords = parseKeywords([...campaign.keywords, added[0]!].join(", "));
    await ctx.db.prepare("UPDATE campaigns SET keywords = ?, updated_at = ? WHERE id = ?").bind(JSON.stringify(keywords), ctx.now(), campaign.id).run();
  }

  // Only a comment still skipped is handed over, so two clicks can't queue it twice.
  const handed = await ctx.db
    .prepare(
      `UPDATE comments SET status = 'new', reason = NULL, campaign_id = ?, attempts = 0, locked_at = NULL
       WHERE id = ? AND status = 'skipped' AND reason IN (${ANSWERABLE.map(() => "?").join(", ")})`,
    )
    .bind(campaign.id, row.id, ...ANSWERABLE)
    .run();
  if (handed.meta.changes !== 1) return { problem: "gone" };
  await handleComment(ctx, row.id);
  const after = await ctx.db.prepare("SELECT status FROM comments WHERE id = ?").bind(row.id).first<{ status: string }>();
  return { status: after?.status ?? "new" };
}

/**
 * For the owner's "Already answered by hand" on a comment under To check: takes one
 * skipped comment this campaign could still answer, marks it done and answered by hand
 * for this campaign, and returns it. Null when it can't be marked (already marked or
 * answered, or not this campaign's). Works with the campaign off and Instagram
 * disconnected, since nothing is sent. The caller records the conversation and log.
 */
export async function claimMissedByHand(
  ctx: Ctx,
  campaignId: number,
  commentId: string,
): Promise<{ id: string; from_id: string; from_username: string | null } | null> {
  const campaign = await getCampaign(ctx.db, campaignId);
  if (!campaign) return null;
  const row = await ctx.db
    .prepare(
      `SELECT id, text, from_id, from_username, commented_at, reason, campaign_id, media_id FROM comments
       WHERE id = ? AND status = 'skipped' AND from_id IS NOT NULL AND answered_by_hand_at IS NULL AND reason IN (${ANSWERABLE.map(() => "?").join(", ")})`,
    )
    .bind(commentId, ...ANSWERABLE)
    .first<Candidate>();
  if (!row) return null;
  if (row.reason === NO_MATCH ? !onItsPosts(row, campaign) : row.campaign_id !== campaign.id) return null;
  return ctx.db
    .prepare(
      `UPDATE comments SET status = 'done', reason = 'answered by hand', campaign_id = ?1, answered_by_hand_at = ?2, locked_at = NULL
       WHERE id = ?3 AND status = 'skipped' AND answered_by_hand_at IS NULL AND reason IN (SELECT value FROM json_each(?4))
       RETURNING id, from_id, from_username`,
    )
    .bind(campaign.id, ctx.now(), row.id, JSON.stringify(ANSWERABLE))
    .first<{ id: string; from_id: string; from_username: string | null }>();
}

/**
 * "Ignore" under To check: the comment stays skipped, under a reason that no list or count looks for,
 * so it leaves To check for good. Nothing is sent and nobody is counted as asked or answered.
 * Returns false when the comment isn't one this campaign lists (gone, answered, or not its own).
 */
export async function ignoreMissed(ctx: Ctx, campaignId: number, commentId: string): Promise<boolean> {
  const campaign = await getCampaign(ctx.db, campaignId);
  if (!campaign) return false;
  const row = await ctx.db
    .prepare(
      `SELECT id, text, from_id, from_username, commented_at, reason, campaign_id, media_id FROM comments
       WHERE id = ? AND status = 'skipped' AND answered_by_hand_at IS NULL AND reason IN (${ANSWERABLE.map(() => "?").join(", ")})`,
    )
    .bind(commentId, ...ANSWERABLE)
    .first<Candidate>();
  if (!row) return false;
  if (row.reason === NO_MATCH ? !onItsPosts(row, campaign) : row.campaign_id !== campaign.id) return false;
  const [updated] = await ctx.db.batch([
    ctx.db
      .prepare(`UPDATE comments SET reason = ?1 WHERE id = ?2 AND status = 'skipped' AND reason IN (SELECT value FROM json_each(?3))`)
      .bind(IGNORED, row.id, JSON.stringify(ANSWERABLE)),
    logStatement(ctx, { kind: "ignored", outcome: "saved", reason: IGNORED, campaignId: campaign.id, commentId: row.id, igUserId: row.from_id, username: row.from_username }),
  ]);
  return (updated?.meta.changes ?? 0) > 0;
}

export type HideProblem = `hide_${HideRefusal | "offline"}`;

/** Why "Hide" (or its Undo) did nothing, in the dashboard's words. Each ends with what stayed as it was. */
export const HIDE_PROBLEM: Record<HideProblem, string> = {
  hide_offline: "Instagram is not connected, so nothing can be hidden. Reconnect on the setup page. Nothing changed.",
  hide_deleted: "Instagram can't find that comment any more: it was probably deleted. Nothing changed here; Ignore takes it off the list.",
  hide_permission:
    "Meta refused: hiding a comment needs instagram_manage_comments in your Meta login configuration. Add it, then reconnect on the setup page. Nothing changed.",
  hide_limit: "Meta's rate limit or an outage refused it. Nothing changed: try again in a few minutes.",
  hide_token: "Instagram's token expired or was revoked: reconnect on the setup page, then try again. Nothing changed.",
  hide_blocked: `${APP_BLOCKED_REASON}. Nothing changed.`,
  hide_refused: "Meta refused it; the activity log has Meta's reason. Nothing changed.",
};

/** A refused hide in the activity log's words, beside Meta's own. Never "will retry": nothing retries a button. */
const HIDE_LOGGED: Record<HideRefusal, string> = {
  deleted: "comment not found, probably deleted",
  permission: "instagram_manage_comments missing from the Meta login configuration",
  limit: "Meta rate limit or outage",
  token: "token expired or revoked: reconnect Instagram on /setup",
  blocked: APP_BLOCKED_REASON,
  refused: "Meta refused",
};

const CANDIDATE = "SELECT id, text, from_id, from_username, commented_at, reason, campaign_id, media_id FROM comments";

/**
 * "Hide" under To check: hides the comment on Instagram, for everyone but its writer, who
 * isn't told. Only once Meta agrees does the comment leave To check, under HIDDEN, which no
 * list or count looks for. Nothing is sent and nobody is counted. The log entry keeps the
 * comment's skip reason before, for Undo. Works with the campaign off.
 */
export async function hideMissed(ctx: Ctx, campaignId: number, commentId: string): Promise<{ problem: HideProblem | "gone" } | { ok: true }> {
  const campaign = await getCampaign(ctx.db, campaignId);
  if (!campaign) return { problem: "gone" };
  const row = await ctx.db
    .prepare(`${CANDIDATE} WHERE id = ? AND status = 'skipped' AND answered_by_hand_at IS NULL AND reason IN (${ANSWERABLE.map(() => "?").join(", ")})`)
    .bind(commentId, ...ANSWERABLE)
    .first<Candidate>();
  if (!row) return { problem: "gone" };
  if (row.reason === NO_MATCH ? !onItsPosts(row, campaign) : row.campaign_id !== campaign.id) return { problem: "gone" };
  if (!ctx.meta) return { problem: "hide_offline" };
  const entry = { kind: "hidden", campaignId: campaign.id, commentId: row.id, igUserId: row.from_id, username: row.from_username } as const;
  try {
    await ctx.meta.hideComment(row.id, true);
  } catch (err) {
    const refusal = explainHideError(err);
    await log(ctx, { ...entry, outcome: "failed", reason: `could not hide: ${HIDE_LOGGED[refusal]}`, detail: explainError(err).detail });
    return { problem: `hide_${refusal}` };
  }
  await ctx.db.batch([
    ctx.db
      .prepare(`UPDATE comments SET reason = ?1 WHERE id = ?2 AND status = 'skipped' AND reason IN (SELECT value FROM json_each(?3))`)
      .bind(HIDDEN, row.id, JSON.stringify(ANSWERABLE)),
    logStatement(ctx, { ...entry, outcome: "saved", reason: HIDDEN, detail: row.reason }),
  ]);
  return { ok: true };
}

/** Refusals after which "Hide all" stops: they hold for the whole account, so the next comment would be refused the same way. */
const STOPS_HIDE_ALL: ReadonlySet<HideRefusal> = new Set(["limit", "token", "blocked", "permission"]);
/** Meta calls one press of "Hide all" spends at most, inside the invocation's budget of 45. */
export const HIDE_ALL_MAX = 40;

export interface HideAllResult {
  hidden: number;
  /** Comments Meta refused, by why. They stay listed. */
  refused: Partial<Record<HideRefusal, number>>;
  /** Why the run stopped early: an account-wide refusal, or the request's own limit ("budget"). Null when every comment was tried. */
  stop: HideRefusal | "budget" | null;
  /** Comments listed but not tried, because the run stopped. */
  left: number;
  /** When the run started: the notice finds the comments it hid from here, for their Undo. */
  since: number;
}

/** Every comment from this writer that To check lists, on any campaign, each once with the campaign its hide is logged under. */
async function listedFrom(ctx: Ctx, campaignId: number, fromId: string): Promise<{ m: MissedComment; campaignId: number }[]> {
  const lists = await missedComments(ctx, await listCampaigns(ctx.db), [fromId]);
  const found = new Map<string, { m: MissedComment; campaignId: number }>();
  // Logged under this page's campaign where it lists the comment, so Undo here finds it; else under the first that does.
  for (const m of lists.get(campaignId) ?? []) found.set(m.id, { m, campaignId });
  for (const [id, list] of lists) for (const m of list) if (!found.has(m.id)) found.set(m.id, { m, campaignId: id });
  return [...found.values()].filter((x) => x.m.fromId === fromId).sort((a, b) => a.m.commentedAt - b.m.commentedAt || (a.m.id < b.m.id ? -1 : 1));
}

/**
 * "Hide all from @x" under To check: hides, one after another, every comment from one writer
 * that To check lists on any campaign, as "Hide" does for one. A comment Meta refuses stays
 * listed and is counted; a refusal that holds for the whole account (rate limit, token,
 * permission, blocked app) stops the run, as does the request's own limit on Meta calls. The
 * comments and the log are written in one batch at the end, one log entry per comment tried.
 */
export async function hideAllMissed(ctx: Ctx, campaignId: number, fromId: string): Promise<{ problem: "gone" | "hide_offline" } | HideAllResult> {
  const campaign = await getCampaign(ctx.db, campaignId);
  if (!campaign || !fromId) return { problem: "gone" };
  if (!ctx.meta) return { problem: "hide_offline" };
  const queue = await listedFrom(ctx, campaign.id, fromId);
  if (!queue.length) return { problem: "gone" };
  const since = ctx.now();
  const statements: D1PreparedStatement[] = [];
  const result: HideAllResult = { hidden: 0, refused: {}, stop: null, left: 0, since };
  let tried = 0;
  for (const { m, campaignId: logged } of queue) {
    if (tried >= HIDE_ALL_MAX || !ctx.budget.take()) {
      result.stop = "budget";
      break;
    }
    tried++;
    const entry = { kind: "hidden", campaignId: logged, commentId: m.id, igUserId: fromId, username: m.fromUsername } as const;
    try {
      await ctx.meta.hideComment(m.id, true);
    } catch (err) {
      const refusal = explainHideError(err);
      result.refused[refusal] = (result.refused[refusal] ?? 0) + 1;
      statements.push(logStatement(ctx, { ...entry, outcome: "failed", reason: `could not hide: ${HIDE_LOGGED[refusal]}`, detail: explainError(err).detail }));
      if (STOPS_HIDE_ALL.has(refusal)) {
        result.stop = refusal;
        break;
      }
      continue;
    }
    result.hidden++;
    statements.push(
      ctx.db
        .prepare(`UPDATE comments SET reason = ?1 WHERE id = ?2 AND status = 'skipped' AND reason IN (SELECT value FROM json_each(?3))`)
        .bind(HIDDEN, m.id, JSON.stringify(ANSWERABLE)),
      logStatement(ctx, { ...entry, outcome: "saved", reason: HIDDEN, detail: m.skipReason }),
    );
  }
  result.left = queue.length - tried;
  if (statements.length) await ctx.db.batch(statements);
  return result;
}

/** The comments a "Hide all" run hid from this writer that are still hidden, with the campaign each Undo goes to. */
export async function hiddenSince(ctx: Ctx, fromId: string, since: number): Promise<{ id: string; text: string; username: string | null; campaignId: number }[]> {
  const { results } = await ctx.db
    .prepare(
      `SELECT c.id, c.text, c.from_username AS username,
         (SELECT a.campaign_id FROM activity a WHERE a.comment_id = c.id AND a.kind = 'hidden' AND a.outcome = 'saved' ORDER BY a.at DESC, a.id DESC LIMIT 1) AS campaignId
       FROM comments c
       WHERE c.status = 'skipped' AND c.reason = ?3
         AND c.id IN (SELECT comment_id FROM activity WHERE kind = 'hidden' AND outcome = 'saved' AND ig_user_id = ?1 AND at >= ?2)
       ORDER BY c.commented_at, c.id LIMIT ${HIDE_ALL_MAX}`,
    )
    .bind(fromId, since, HIDDEN)
    .all<{ id: string; text: string; username: string | null; campaignId: number }>();
  return results;
}

/** Whether this comment is hidden from this campaign's To check, so its Undo can be offered. */
export async function hiddenFrom(ctx: Ctx, campaignId: number, commentId: string): Promise<{ username: string | null; before: string } | null> {
  const row = await ctx.db
    .prepare(
      `SELECT c.from_username AS username, a.detail AS before FROM comments c
       JOIN activity a ON a.comment_id = c.id AND a.kind = 'hidden' AND a.outcome = 'saved' AND a.campaign_id = ?1
       WHERE c.id = ?2 AND c.status = 'skipped' AND c.reason = ?3
       ORDER BY a.at DESC, a.id DESC LIMIT 1`,
    )
    .bind(campaignId, commentId, HIDDEN)
    .first<{ username: string | null; before: string | null }>();
  return row?.before && ANSWERABLE.includes(row.before) ? { username: row.username, before: row.before } : null;
}

/**
 * Undo of "Hide": shows the comment again on Instagram, then puts it back in To check under
 * the skip reason it had before. "gone" when there is nothing to undo.
 */
export async function unhideMissed(ctx: Ctx, campaignId: number, commentId: string): Promise<{ problem: HideProblem | "gone" } | { ok: true }> {
  const hidden = await hiddenFrom(ctx, campaignId, commentId);
  if (!hidden) return { problem: "gone" };
  if (!ctx.meta) return { problem: "hide_offline" };
  const entry = { kind: "unhidden", campaignId, commentId, username: hidden.username } as const;
  try {
    await ctx.meta.hideComment(commentId, false);
  } catch (err) {
    const refusal = explainHideError(err);
    await log(ctx, { ...entry, outcome: "failed", reason: `could not show again: ${HIDE_LOGGED[refusal]}`, detail: explainError(err).detail });
    return { problem: `hide_${refusal}` };
  }
  await ctx.db.batch([
    ctx.db.prepare("UPDATE comments SET reason = ?1 WHERE id = ?2 AND status = 'skipped' AND reason = ?3").bind(hidden.before, commentId, HIDDEN),
    logStatement(ctx, { ...entry, outcome: "saved", reason: "shown again, back in To check" }),
  ]);
  return { ok: true };
}

/** The outcome of an answer, read back from the comment, in the dashboard's words. */
export async function answerOutcome(ctx: Ctx, commentId: string): Promise<{ ok: boolean; text: string } | null> {
  const row = await ctx.db
    .prepare("SELECT status, reason, from_username FROM comments WHERE id = ?")
    .bind(commentId)
    .first<{ status: string; reason: string | null; from_username: string | null }>();
  if (!row) return null;
  const who = row.from_username ? `@${row.from_username}` : "them";
  switch (row.status) {
    case "done":
      return { ok: true, text: `Answered: the DM went to ${who}, and the public reply is posted.` };
    case "failed": {
      // A refusal OwnChats has no words for: show Meta's own, which the activity log kept.
      const known = row.reason && row.reason !== "Meta refused" && row.reason !== "error" ? row.reason : null;
      const said = known
        ? null
        : await ctx.db
            .prepare("SELECT detail FROM activity WHERE comment_id = ? AND kind = 'private_reply' AND outcome = 'failed' ORDER BY at DESC, id DESC LIMIT 1")
            .bind(commentId)
            .first<{ detail: string | null }>();
      const why = known ?? (said?.detail ? `Meta said "${said.detail}"` : "Meta gave no reason");
      return { ok: false, text: `The DM to ${who} did not go out: ${why}. Nothing was sent.` };
    }
    case "skipped":
      return { ok: false, text: `Not answered: ${row.reason ?? "no reason given"}.` };
    default:
      return { ok: true, text: `On its way: ${row.reason ?? "it goes out within a minute"}.` };
  }
}
