import { getCampaign, listCampaigns, type Campaign } from "../campaigns";
import { trackingBase } from "../clicks";
import type { Ctx } from "../context";
import { APP_BLOCKED_REASON, type HideRefusal, type Media } from "../meta/client";
import { MISSING_PERMISSION, readMediaStats, type MediaStats } from "../insights";
import {
  ANSWER_PROBLEM,
  answerMissed,
  answerOutcome,
  HIDE_PROBLEM,
  hiddenFrom,
  hiddenSince,
  hideAllMissed,
  hideMissed,
  ignoreMissed,
  missedComments,
  postLinks,
  profileUrl,
  timeLeft,
  unhideMissed,
  type AnswerProblem,
  type HideProblem,
  type MissedComment,
} from "../missed";
import { recentMedia } from "../pipeline/poll";
import { handReply, markAnsweredByHand, peopleCounts, refusedSends, sendRefused, type PeopleCounts, type RefusedSend } from "../refused";
import { shortcutKeywords } from "../settings";
import {
  campaignResults,
  COMMENT_DAYS,
  COMMENT_FILTERS,
  listActivity,
  listCampaignComments,
  type CommentFilter,
  type CommentLine,
  type CommentTally,
} from "../stats";
import { activityTable, campaignCalls, campaignSwitch, DROP_SWITCHED, EMAIL_MODE_LABEL, healthBanner, KIND_LABEL, shortcutNote, switchedNote, titleBeside, videoMarks } from "./dashboard";
import { fmtCount, fmtTime, html, page, plural, raw, redirect, type Html } from "./html";
import { timeZoneOf } from "../time";

const COMMENTS_PER_PAGE = 100;
const MISSED_SHOWN = 50;

/** How far the DM went, for an answered comment. */
const PROGRESS: Record<string, string> = {
  opened: "DM sent, no tap yet",
  awaiting_follow: "asked to follow",
  follow_reasked: "asked to follow again",
  awaiting_email: "asked for their email",
  reasked: "asked for their email again",
  awaiting_open: "link sent",
  optional_email: "link sent, asked for their email",
  done: "link sent",
};

/** Skip reasons in the words of this page. */
const REASON: Record<string, string> = {
  "no matching campaign": "no keyword matched",
  "person deleted": "deleted on request",
  "ignored on To check": "ignored on To check",
  "hidden on To check": "hidden on Instagram from To check",
};

const reason = (r: string | null) => (r ? REASON[r] ?? r : "");
const share = (n: number, of: number) => (of > 0 ? ` (${Math.round((100 * n) / of)}%)` : "");

function caption(media: Media | undefined, c: Campaign): string {
  const text = (media?.caption || c.mediaLabel || "").replace(/\s+/g, " ").trim();
  if (!text) return c.mediaId ? `Post ${c.mediaId}` : c.nextPostAfter !== null ? "Your next post" : "All posts";
  return text.length > 140 ? `${text.slice(0, 140)}...` : text;
}

/** A share of views. Most are well under 1%, so those keep two significant digits: 0.048%. */
function ofViews(n: number, views: number): string {
  const p = (100 * n) / views;
  if (p === 0) return "0%";
  if (p < 1) return `${Number(p.toPrecision(2))}%`;
  return `${p < 10 ? p.toFixed(1) : Math.round(p)}%`;
}

/** For a campaign waiting for the next post: what happens, and whether the checks work. */
function waitingNotice(ctx: Ctx, campaign: Campaign): Html {
  const tz = timeZoneOf(ctx.settings);
  if (campaign.nextPostAfter === null) return html``;
  const [at, problem] = (ctx.settings.next_post_problem ?? "").split("|");
  const checked = Number(ctx.settings.media_cache_at ?? 0);
  return html`<div class="card notice">
    <p>Waiting for your next post. OwnChats looks at your posts every minute and attaches this campaign to the first one you publish after
      ${fmtTime(campaign.nextPostAfter, tz)}${campaign.anyComment ? "" : html` whose caption says "Comment ${campaign.keywords[0] ?? ""}"`}.
      Comments that arrive before it attaches are answered once it does${campaign.active ? "" : ", if the campaign is on"}.</p>
    ${problem
      ? html`<p class="warn small">The last check failed (${fmtTime(Number(at), tz)}): ${problem}</p>`
      : checked > campaign.nextPostAfter
        ? html`<p class="muted small">Last check: ${fmtTime(checked, tz)}.</p>`
        : ""}
  </div>`;
}

/** Instagram's numbers for the campaign's post, and how many of its viewers this campaign reached. */
function postNumbers(campaign: Campaign, stats: MediaStats | undefined, dmsSent: number, links: number, tz: string): Html {
  if (!campaign.mediaId) return html``;
  if (!stats) {
    return html`<p class="muted small">${campaign.active
      ? "Instagram's numbers for this post (views, reach, likes, shares, saves) appear here within a few minutes."
      : "Instagram's numbers for this post are read while the campaign is on."}</p>`;
  }
  const tiles: Array<[number | undefined, string]> = [
    [stats.views, "views"],
    [stats.reach, "reached"],
    [stats.likes, "likes"],
    [stats.comments, "comments"],
    [stats.shares, "shares"],
    [stats.saved, "saves"],
  ];
  const shown = tiles.filter((t): t is [number, string] => t[0] !== undefined);
  const views = stats.views ?? 0;
  const problem =
    stats.problem === MISSING_PERMISSION
      ? html`<div class="card notice"><p>Instagram didn't share this post's numbers: your Meta login configuration doesn't include <code>instagram_manage_insights</code>.
          Add it to the configuration (<a href="/setup#step-3">setup, step 3</a>), then click Reconnect (<a href="/setup#step-4">step 4</a>). The numbers appear a few minutes later.</p></div>`
      : stats.problem
        ? html`<p class="warn small">Could not read Instagram's numbers for this post: ${stats.problem}</p>`
        : "";
  return html`${problem}
    ${shown.length ? html`<div class="stats small">${shown.map(([n, label]) => html`<div><b>${fmtCount(n)}</b>${label}</div>`)}</div>` : ""}
    ${stats.updatedAt
      ? html`<p class="muted small">${views > 0 && dmsSent > 0
          ? `${ofViews(dmsSent, views)} of views led to a DM from this campaign, and ${ofViews(links, views)} to the link. `
          : ""}Views count since the post went up, DMs since the campaign started. From Instagram, ${campaign.active ? "updated" : "last read"} ${fmtTime(stats.updatedAt, tz)}.</p>`
      : ""}`;
}

function outcome(line: CommentLine, campaign: Campaign, names: Map<number, string>): Html {
  if (line.status === "done") {
    if (line.campaign_id !== campaign.id) {
      const by = line.campaign_id ? names.get(line.campaign_id) : undefined;
      return html`<span class="pill sent">answered</span> <span class="muted small">by ${by ?? "another campaign"}</span>`;
    }
    // A conversation marked answered by hand is "done" though OwnChats never sent the link, so it isn't called "link sent".
    const step = line.comment_by_hand ? "by you, in Instagram" : line.conversation_by_hand ? "DM sent, rest by you in Instagram" : line.state ? PROGRESS[line.state] : "";
    const progress = [step, line.has_email ? "email saved" : ""].filter(Boolean).join(", ");
    return html`<span class="pill sent">answered</span> <span class="muted small">${progress}</span>`;
  }
  if (line.status === "skipped" || line.status === "failed") {
    return html`<span class="pill ${line.status}">${line.status}</span> <span class="muted small">${reason(line.reason)}</span>`;
  }
  return html`<span class="pill queued">waiting</span> <span class="muted small">${reason(line.reason)}</span>`;
}

function commentText(line: CommentLine): Html {
  if (!line.text && line.reason === "person deleted") return html`<span class="muted">(deleted on request)</span>`;
  const text = line.text.length > 280 ? `${line.text.slice(0, 280)}...` : line.text;
  return html`${line.parent_id ? html`<span class="muted small">reply: </span>` : ""}${text}`;
}

/** The writer's @name, linked to their Instagram profile in a new tab; `unknown` when the username isn't known. */
function writerLink(username: string | null, unknown: string): Html | string {
  const profile = profileUrl(username);
  return profile ? html`<a href="${profile}" target="_blank" rel="noopener noreferrer">@${username}</a>` : unknown;
}

/** View post and View comment, in a new tab, each after a space; nothing when the post's permalink is missing or doesn't parse. */
function viewLinks(permalink: string | null, commentId: string): Html | string {
  const links = postLinks(permalink, commentId);
  return links
    ? html` <a href="${links.post}" target="_blank" rel="noopener noreferrer">View post</a> <a href="${links.comment}" target="_blank" rel="noopener noreferrer">View comment</a>`
    : "";
}

/** A narrow ↗ to the comment on Instagram, in a new tab, for the Every comment table; nothing when the post's permalink is missing or doesn't parse. */
function commentArrow(line: CommentLine): Html | string {
  const links = line.text || line.reason !== "person deleted" ? postLinks(line.permalink, line.id) : null;
  return links ? html`<a href="${links.comment}" target="_blank" rel="noopener noreferrer" title="View comment on Instagram" aria-label="View comment on Instagram">↗</a>` : "";
}

function whyMissed(m: MissedComment, campaign: Campaign): string {
  const before = m.beforeStart ? ", and was written before the campaign started" : "";
  if (m.why === "close") return `Close to ${m.keyword}${before}.`;
  if (m.why === "long") return `Has the keyword in a longer comment, so it wasn't answered by itself${before}.`;
  if (m.why === "before") return "Written before the campaign started.";
  if (m.beforeStart) return campaign.anyComment ? "Written before the campaign started." : "Has the keyword, but was written before the campaign started.";
  return campaign.anyComment
    ? "Came in while the campaign was off."
    : "Has the keyword now: it came in while the campaign was off, or before this spelling was added.";
}

/** "Hide all from @x", on a writer's cards when To check lists more than one comment from them, on any campaign. */
function hideAllButton(base: string, m: MissedComment, who: string, here: number, total: number): Html {
  if (total < 2) return html``;
  const elsewhere = total - here;
  const ask = `Hide all ${total} comments from ${who} on Instagram${elsewhere > 0 ? `, ${elsewhere} of them under other campaigns` : ""}? They are hidden for everyone but their writer, who isn't told. Nothing is sent, they leave To check, and nobody is counted.`;
  return html`<form method="post" action="${base}/hide-all" data-ask="${ask}" onsubmit="return confirm(this.dataset.ask)">
    <input type="hidden" name="from_id" value="${m.fromId}"><button class="secondary">Hide all from ${who}</button></form>`;
}

function missedSection(campaign: Campaign, missed: MissedComment[], tz: string, listedByWriter: Map<string, number>): Html {
  if (!missed.length) return html``;
  const base = `/dashboard/campaigns/${campaign.id}`;
  const action = `${base}/answer`;
  return html`<h2>To check (${missed.length})</h2>
    <p class="muted small">Skipped comments this campaign can still answer. Answering sends its usual DM and public reply, once, to that one person.
      If another tool already answered a comment, Meta refuses and nothing is sent. Copy reply gives you the campaign's message, with a tracked link for that person, to paste in Instagram yourself.
      Answered them yourself in Instagram? Mark them answered by hand. Not worth answering? Ignore it: it leaves the list and counts nowhere. Spam? Hide it: Instagram hides it for everyone but its writer, who isn't told, and it leaves the list like an ignored one. These four send nothing. When the same account left several comments, Hide all from it hides every one of them that To check lists, on any campaign, after one confirm.</p>
    ${campaign.active ? "" : html`<p class="warn small">The campaign is off. Switch it on to answer these from OwnChats.</p>`}
    ${missed.slice(0, MISSED_SHOWN).map((m) => {
      const who = m.fromUsername ? `@${m.fromUsername}` : "this person";
      const here = missed.filter((o) => o.fromId === m.fromId).length;
      const ask = `Send this campaign's DM to ${who}?`;
      return html`<div class="card">
        <p style="margin:0"><b>${writerLink(m.fromUsername, "Someone")}</b> <span class="muted small">${fmtTime(m.commentedAt, tz)}, ${timeLeft(m.left)}</span></p>
        <p style="margin:4px 0;overflow-wrap:anywhere">${m.text.length > 280 ? `${m.text.slice(0, 280)}...` : m.text}</p>
        <p class="muted small" style="margin:0">${whyMissed(m, campaign)}${viewLinks(m.permalink, m.id)}</p>
        <div class="row" style="margin-top:8px">
          ${campaign.active
            ? html`<form method="post" action="${action}" data-ask="${ask}" onsubmit="return confirm(this.dataset.ask)">
                <input type="hidden" name="comment_id" value="${m.id}"><button>Answer</button></form>
              ${m.spelling && !campaign.anyComment
                ? html`<form method="post" action="${action}" data-ask="${`Add ${m.spelling} as a spelling and send this campaign's DM to ${who}?`}" onsubmit="return confirm(this.dataset.ask)">
                    <input type="hidden" name="comment_id" value="${m.id}"><input type="hidden" name="spelling" value="${m.spelling}">
                    <button class="secondary">Add "${m.spelling}" and answer</button></form>`
                : ""}`
            : ""}
          <form method="post" action="${base}/by-hand" data-ask="${`Get a reply to paste to ${who} in Instagram, with your tracked link, and mark them answered by hand? Nothing is sent.`}" onsubmit="return confirm(this.dataset.ask)">
            <input type="hidden" name="type" value="missed"><input type="hidden" name="id" value="${m.id}"><input type="hidden" name="reply" value="1"><button class="secondary">Copy reply</button></form>
          <form method="post" action="${base}/by-hand" data-ask="${`Mark ${who} as answered by hand? Nothing is sent.`}" onsubmit="return confirm(this.dataset.ask)">
            <input type="hidden" name="type" value="missed"><input type="hidden" name="id" value="${m.id}"><button class="secondary">Already answered by hand</button></form>
          <form method="post" action="${base}/ignore" data-ask="${`Ignore this comment from ${who}? Nothing is sent, it leaves To check, and nobody is counted.`}" onsubmit="return confirm(this.dataset.ask)">
            <input type="hidden" name="comment_id" value="${m.id}"><button class="secondary">Ignore</button></form>
          <form method="post" action="${base}/hide" data-ask="${`Hide this comment from ${who} on Instagram? It is hidden for everyone but its writer, who isn't told. Nothing is sent, it leaves To check, and nobody is counted.`}" onsubmit="return confirm(this.dataset.ask)">
            <input type="hidden" name="comment_id" value="${m.id}"><button class="secondary">Hide</button></form>
          ${hideAllButton(base, m, who, here, Math.max(here, listedByWriter.get(m.fromId) ?? 0))}
        </div>
      </div>`;
    })}
    ${missed.length > MISSED_SHOWN ? html`<p class="muted small">And ${missed.length - MISSED_SHOWN} more, older ones. Answer these first.</p>` : ""}`;
}

/** How long is left of Meta's window for a refused send, in words. */
function windowLeft(r: RefusedSend): string {
  if (r.type === "comment") return timeLeft(r.left).replace("to answer", "to send");
  const hours = Math.floor(r.left / 3_600_000);
  return hours >= 2 ? `${hours} hours left to send` : `${Math.max(1, Math.floor(r.left / 60_000))} minutes left to send`;
}

function refusedSection(campaign: Campaign, refused: RefusedSend[], tz: string): Html {
  if (!refused.length) return html``;
  const base = `/dashboard/campaigns/${campaign.id}`;
  return html`<h2>Waiting on a refused send (${refused.length})</h2>
    <p class="muted small">Instagram refused these for a passing reason, usually its rate limit, and nothing reached the person yet.
      OwnChats tries again on its own while it can; Send tries now, once. Copy reply gives you the message, with a tracked link for that person, to paste in Instagram yourself.
      Answered them yourself in Instagram? Mark them answered by hand. Neither sends anything.</p>
    ${campaign.active ? "" : html`<p class="warn small">The campaign is off. First DMs wait until it is on; messages after a tap can still be sent.</p>`}
    ${refused.slice(0, MISSED_SHOWN).map((r) => {
      const who = r.username ? `@${r.username}` : "this person";
      const tries = `${plural(r.attempts, "try", "tries")} so far`;
      const next = !r.canSend
        ? r.left > 0 && r.type === "comment"
          ? "Refused before OwnChats retried on its own: answer by hand."
          : "Meta's window for OwnChats to send this has closed: answer by hand."
        : r.nextAt === null
          ? `OwnChats stopped retrying after ${tries}.`
          : `Next try ${fmtTime(r.nextAt, tz)} (${tries}).`;
      const canSend = r.canSend && (r.type === "message" || campaign.active);
      return html`<div class="card">
        <p style="margin:0"><b>${r.username ? `@${r.username}` : "Someone"}</b>${r.canSend ? html` <span class="muted small">${windowLeft(r)}</span>` : ""}</p>
        <p style="margin:4px 0">Didn't get ${r.what}.</p>
        <p class="muted small" style="margin:0">${next}</p>
        <div class="row" style="margin-top:8px">
          ${canSend
            ? html`<form method="post" action="${base}/send" data-ask="${`Send ${r.what.replace(/ \(.*\)$/, "")} to ${who} now?`}" onsubmit="return confirm(this.dataset.ask)">
                <input type="hidden" name="type" value="${r.type}"><input type="hidden" name="id" value="${r.id}"><button>Send</button></form>`
            : ""}
          <form method="post" action="${base}/by-hand" data-ask="${`Get a reply to paste to ${who} in Instagram, with your tracked link, and mark them answered by hand? Nothing is sent.`}" onsubmit="return confirm(this.dataset.ask)">
            <input type="hidden" name="type" value="${r.type}"><input type="hidden" name="id" value="${r.id}"><input type="hidden" name="reply" value="1"><button class="secondary">Copy reply</button></form>
          <form method="post" action="${base}/by-hand" data-ask="${`Mark ${who} as answered by hand? Nothing is sent.`}" onsubmit="return confirm(this.dataset.ask)">
            <input type="hidden" name="type" value="${r.type}"><input type="hidden" name="id" value="${r.id}"><button class="secondary">Already answered by hand</button></form>
        </div>
      </div>`;
    })}`;
}

/** The "Answered by hand" button: marks the person, sends nothing. */
export async function answeredByHandForm(ctx: Ctx, request: Request, id: number): Promise<Response> {
  const form = await request.formData();
  const conversationId = await markAnsweredByHand(ctx, id, String(form.get("type") ?? ""), String(form.get("id") ?? "").trim());
  if (conversationId === null) return redirect(`/dashboard/campaigns/${id}?sent=none#to-check`);
  return redirect(`/dashboard/campaigns/${id}?sent=byhand${form.get("reply") ? `&reply=${conversationId}` : ""}#to-check`);
}

/** The "Ignore" button under To check: sends nothing, counts nobody. */
export async function ignoreMissedForm(ctx: Ctx, request: Request, id: number): Promise<Response> {
  const form = await request.formData();
  const ok = await ignoreMissed(ctx, id, String(form.get("comment_id") ?? "").trim());
  return redirect(`/dashboard/campaigns/${id}?${ok ? "ignored=1" : "problem=gone"}#to-check`);
}

/** The "Hide" button under To check: hides the comment on Instagram on the owner's click only. Sends nothing, counts nobody. */
export async function hideMissedForm(ctx: Ctx, request: Request, id: number): Promise<Response> {
  const form = await request.formData();
  const commentId = String(form.get("comment_id") ?? "").trim();
  const result = await hideMissed(ctx, id, commentId);
  return redirect(`/dashboard/campaigns/${id}?${"problem" in result ? `problem=${result.problem}` : `hidden=${encodeURIComponent(commentId)}`}#to-check`);
}

/** "Hide all from @x" under To check: hides every comment To check lists from one writer, on the owner's click only. */
export async function hideAllMissedForm(ctx: Ctx, request: Request, id: number): Promise<Response> {
  const form = await request.formData();
  const fromId = String(form.get("from_id") ?? "").trim();
  const result = await hideAllMissed(ctx, id, fromId);
  const base = `/dashboard/campaigns/${id}`;
  if ("problem" in result) return redirect(`${base}?problem=${result.problem}#to-check`);
  const q = new URLSearchParams({ hidden_from: fromId, since: String(result.since), hid: String(result.hidden) });
  const refused = Object.entries(result.refused).map(([why, n]) => `${why}:${n}`);
  if (refused.length) q.set("refused", refused.join(","));
  if (result.stop && result.left > 0) {
    q.set("stop", result.stop);
    q.set("left", String(result.left));
  }
  return redirect(`${base}?${q}#to-check`);
}

/** Why Meta refused some comments of a "Hide all", in the dashboard's words. */
const HIDE_ALL_REFUSED: Record<HideRefusal, string> = {
  deleted: "Instagram can't find the comment any more, probably deleted, and Ignore takes it off the list",
  permission: "hiding needs instagram_manage_comments in your Meta login configuration: add it, then reconnect on the setup page",
  limit: "Meta's rate limit or an outage",
  token: "Instagram's token expired or was revoked: reconnect on the setup page",
  blocked: APP_BLOCKED_REASON,
  refused: "the activity log has Meta's reason",
};

/** Why a "Hide all" stopped before the end, and what to do about the rest. */
function stoppedLine(stop: string, left: number): string {
  const rest = `${plural(left, "comment")} not tried yet`;
  if (stop === "budget") return `Stopped after the most one press asks Instagram for: ${rest}. Press Hide all again for the rest.`;
  if (stop === "limit") return `Stopped there rather than ask Meta again: ${rest}. Try again in a few minutes.`;
  return `Stopped there, since the rest would be refused the same way: ${rest}.`;
}

/** What the last "Hide all" did: how many were hidden, refused and left, with an Undo for each comment still hidden. */
async function hideAllNotice(ctx: Ctx, url: URL): Promise<Html> {
  const fromId = url.searchParams.get("hidden_from");
  const since = Number(url.searchParams.get("since"));
  if (!fromId || !Number.isSafeInteger(since)) return html``;
  const hid = Math.max(0, Number(url.searchParams.get("hid")) || 0);
  const refused = (url.searchParams.get("refused") ?? "")
    .split(",")
    .map((part) => part.split(":"))
    .filter((p): p is [HideRefusal, string] => p.length === 2 && Object.hasOwn(HIDE_ALL_REFUSED, p[0]!) && Number(p[1]) > 0)
    .map(([why, n]) => ({ why, n: Number(n) }));
  const refusedTotal = refused.reduce((sum, r) => sum + r.n, 0);
  const stop = url.searchParams.get("stop");
  const left = Math.max(0, Number(url.searchParams.get("left")) || 0);
  const still = await hiddenSince(ctx, fromId, since);
  const username = still[0]?.username ?? null;
  const who = username ? `@${username}` : "this person";
  const lines: string[] = [];
  if (refusedTotal) {
    const why = refused.map((r) => (refused.length > 1 ? `${HIDE_ALL_REFUSED[r.why]} (${r.n})` : HIDE_ALL_REFUSED[r.why])).join("; ");
    lines.push(`Meta refused ${refusedTotal}: ${why}. ${refusedTotal === 1 ? "It stays" : "They stay"} under To check, and the activity log has Meta's words.`);
  }
  if (stop && left) lines.push(stoppedLine(stop, left));
  return html`<div class="card ${refusedTotal || left ? "notice" : ""}">
    <p class="${hid ? "ok" : ""}" style="margin:0">${hid
      ? `Hidden on Instagram: ${plural(hid, "comment")}${username ? ` from ${who}` : ""}. Nothing was sent, and ${username ? who : "their writer"} isn't told.`
      : "Nothing was hidden."}</p>
    ${lines.map((l) => html`<p style="margin:6px 0 0">${l}</p>`)}
    ${still.length
      ? html`<details style="margin-top:6px"><summary class="small">Undo one of them</summary>
          ${still.map(
            (c) => html`<div class="row small" style="margin-top:4px"><span style="flex:1;overflow-wrap:anywhere">${c.text.length > 120 ? `${c.text.slice(0, 120)}...` : c.text}</span>
              <form method="post" action="/dashboard/campaigns/${c.campaignId}/unhide">
                <input type="hidden" name="comment_id" value="${c.id}"><button class="secondary">Undo</button></form></div>`,
          )}</details>`
      : ""}</div>`;
}

/** Undo of "Hide": shows the comment again on Instagram and puts it back in To check. */
export async function unhideMissedForm(ctx: Ctx, request: Request, id: number): Promise<Response> {
  const form = await request.formData();
  const result = await unhideMissed(ctx, id, String(form.get("comment_id") ?? "").trim());
  return redirect(`/dashboard/campaigns/${id}?${"problem" in result ? `problem=${result.problem}` : "shown=1"}#to-check`);
}

/** What the last "Hide" did, with its Undo while the comment is still hidden from this campaign. */
async function hideNotice(ctx: Ctx, campaignId: number, url: URL): Promise<Html> {
  if (url.searchParams.get("shown")) return html`<div class="card"><p class="ok">Shown again on Instagram, and back in To check.</p></div>`;
  const commentId = url.searchParams.get("hidden");
  const hidden = commentId ? await hiddenFrom(ctx, campaignId, commentId) : null;
  if (!commentId || !hidden) return html``;
  const who = hidden.username ? `@${hidden.username}` : "this person";
  return html`<div class="card"><div class="row"><p class="ok" style="margin:0">Hidden on Instagram. Nothing was sent, and ${who} isn't told.</p>
    <form method="post" action="/dashboard/campaigns/${campaignId}/unhide">
      <input type="hidden" name="comment_id" value="${commentId}"><button class="secondary">Undo</button></form></div></div>`;
}

/** The reply to paste after "Copy reply", with the person's own tracked link. */
async function replyNotice(ctx: Ctx, campaignId: number, url: URL): Promise<Html> {
  const id = Number(url.searchParams.get("reply"));
  const reply = Number.isSafeInteger(id) && id > 0 ? await handReply(ctx, campaignId, id) : null;
  if (!reply) return html``;
  return html`<div class="card" id="hand-reply"><p class="ok">Marked ${reply.username ? `@${reply.username}` : "them"} as answered by hand. Paste this in your Instagram reply:</p>
    <textarea readonly rows="4" style="margin:6px 0">${reply.text}</textarea>
    <p class="row"><button type="button" class="secondary" data-copy="${reply.text}">Copy</button>
      <span class="muted small">The link is theirs, so a click on it counts on this campaign like one from a DM.</span></p></div>`;
}

/** What the last "Send" did, from the address the form came back to. */
function sendNotice(url: URL): Html {
  const sent = url.searchParams.get("sent");
  if (sent === "1") return html`<div class="card"><p class="ok">Sent.</p></div>`;
  if (sent === "0") return html`<div class="card notice"><p>Instagram refused it again; the activity log has Meta's reason. OwnChats keeps trying while it can.</p></div>`;
  if (sent === "byhand" && !url.searchParams.get("reply")) return html`<div class="card"><p class="ok">Marked as answered by hand. Nothing was sent.</p></div>`;
  if (url.searchParams.get("ignored")) return html`<div class="card"><p class="ok">Ignored. Nothing was sent.</p></div>`;
  if (sent === "none") return html`<div class="card notice"><p>Nothing was waiting there any more: it went out, or Meta's window for it closed.</p></div>`;
  return html``;
}

/** The "Send" button on a refused send: only ever on the owner's click. */
export async function sendRefusedForm(ctx: Ctx, request: Request, id: number): Promise<Response> {
  const form = await request.formData();
  const result = await sendRefused(ctx, id, String(form.get("type") ?? ""), String(form.get("id") ?? "").trim());
  return redirect(`/dashboard/campaigns/${id}?sent=${result === null ? "none" : result ? "1" : "0"}#to-check`);
}

/** What the last "Answer" did, from the address the form came back to. */
async function answerNotice(ctx: Ctx, url: URL): Promise<Html> {
  const problem = url.searchParams.get("problem") as AnswerProblem | null;
  if (problem && Object.hasOwn(ANSWER_PROBLEM, problem)) return html`<div class="card notice"><p>${ANSWER_PROBLEM[problem]}</p></div>`;
  if (problem && Object.hasOwn(HIDE_PROBLEM, problem)) return html`<div class="card notice"><p>${HIDE_PROBLEM[problem as unknown as HideProblem]}</p></div>`;
  const answered = url.searchParams.get("answered");
  const outcome = answered ? await answerOutcome(ctx, answered) : null;
  if (!outcome) return html``;
  return html`<div class="card ${outcome.ok ? "" : "notice"}"><p class="${outcome.ok ? "ok" : ""}">${outcome.text}</p></div>`;
}

/** The "Answer" and "Add spelling and answer" buttons: only ever on the owner's click. */
export async function answerMissedForm(ctx: Ctx, request: Request, id: number): Promise<Response> {
  const form = await request.formData();
  const commentId = String(form.get("comment_id") ?? "").trim();
  const spelling = String(form.get("spelling") ?? "").trim();
  const base = `/dashboard/campaigns/${id}`;
  if (!commentId) return redirect(`${base}?problem=gone#to-check`);
  const result = await answerMissed(ctx, id, commentId, spelling);
  if ("problem" in result) return redirect(`${base}?problem=${result.problem}#to-check`);
  return redirect(`${base}?answered=${encodeURIComponent(commentId)}#to-check`);
}

/**
 * How many comments To check lists from each writer shown, on any campaign, each comment once,
 * for "Hide all". One more scan, of these writers' comments only, and none when nothing is listed.
 */
async function countByWriter(ctx: Ctx, all: Campaign[], shown: MissedComment[]): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  const writers = [...new Set(shown.map((m) => m.fromId))];
  if (!writers.length) return counts;
  const lists = await missedComments(ctx, all, writers);
  const seen = new Set<string>();
  for (const list of lists.values()) {
    for (const m of list) {
      if (seen.has(m.id)) continue;
      seen.add(m.id);
      counts.set(m.fromId, (counts.get(m.fromId) ?? 0) + 1);
    }
  }
  return counts;
}

/** "190 asked: 174 answered by OwnChats, 16 by hand, none waiting on you." */
function peopleLine(p: PeopleCounts | undefined): Html {
  if (!p) return html`Nobody has asked yet.`;
  const byHand = p.answeredByHand ? `, ${p.answeredByHand} by hand` : "";
  const waiting = p.waitingOnYou ? html`, <a class="warn" href="#to-check">${p.waitingOnYou} waiting on you</a>` : ", none waiting on you";
  const refused = p.refused.people
    ? ` Instagram refused ${plural(p.refused.people, "person", "people")} at some point: ${p.refused.recovered} got it on a retry, ${p.refused.answeredByHand} answered by hand, ${p.refused.waiting} waiting${p.refused.unreached ? `, ${p.refused.unreached} not reached` : ""}.`
    : "";
  return html`<b>${p.asked} asked</b>: ${p.answeredAutomatically} answered by OwnChats${byHand}${waiting}.${refused}`;
}

/** One period's comments in words: "120 comments, 100 answered, 18 skipped, 2 waiting." */
function commentsLine(t: CommentTally): string {
  const parts = [
    `${plural(t.total, "comment")}`,
    `${t.answered} answered`,
    ...(t.answeredElsewhere ? [`${t.answeredElsewhere} answered by another campaign`] : []),
    `${t.skipped} skipped`,
    ...(t.failed ? [`${t.failed} not answered after a refusal`] : []),
    ...(t.waiting ? [`${t.waiting} waiting`] : []),
  ];
  return `${parts.join(", ")}.`;
}

/** The page a campaign opens on: what happened to its comments and DMs. The form is behind Edit. */
export async function campaignResultsPage(ctx: Ctx, id: number, url: URL): Promise<Response> {
  const campaign = await getCampaign(ctx.db, id);
  if (!campaign) return new Response("No such campaign", { status: 404 });
  const show = (COMMENT_FILTERS as string[]).includes(url.searchParams.get("show") ?? "") ? (url.searchParams.get("show") as CommentFilter) : "all";
  const before = Number(url.searchParams.get("before")) || undefined;

  let media: Media | undefined;
  if (campaign.mediaId) {
    try {
      media = (await recentMedia(ctx)).find((m) => m.id === campaign.mediaId);
    } catch {
      // The page works without the thumbnail.
    }
  }
  const notice = await answerNotice(ctx, url);
  const missed = (await missedComments(ctx, [campaign])).get(campaign.id) ?? [];
  const all = await listCampaigns(ctx.db);
  const listedByWriter = await countByWriter(ctx, all, missed.slice(0, MISSED_SHOWN));
  const refusedAll = await refusedSends(ctx, [campaign.id]);
  const refused = refusedAll.get(campaign.id) ?? [];
  const people = (await peopleCounts(ctx, [campaign.id], refusedAll)).get(campaign.id);
  const results = await campaignResults(ctx, campaign);
  const comments = await listCampaignComments(ctx, campaign, { show, before, limit: COMMENTS_PER_PAGE });
  const names = new Map(all.map((c) => [c.id, c.name]));
  const activity = await listActivity(ctx, { campaignId: campaign.id, limit: 50 });
  const stats = campaign.mediaId ? (await readMediaStats(ctx, [campaign.mediaId])).get(campaign.mediaId) : undefined;

  const base = `/dashboard/campaigns/${campaign.id}`;
  const tz = timeZoneOf(ctx.settings);
  const shortcuts = shortcutNote(campaign, shortcutKeywords(ctx.settings));
  const { fromComments: fc, fromDms: fd, lastDay } = results;
  const dmColumn = campaign.dmKeyword || fd.dmsSent > 0;
  const emailRow = campaign.emailMode !== "none" || fc.emails > 0 || fd.emails > 0;
  const clickRow = trackingBase(ctx) !== null || fc.clicks > 0 || fd.clicks > 0;
  const followRows = campaign.followCheck || fc.askedToFollow + fd.askedToFollow + fc.alreadyFollowed + fd.alreadyFollowed > 0;
  const cell = (n: number, of?: number) => html`<td class="num">${n}${of === undefined ? "" : share(n, of)}</td>`;
  const tab = (key: CommentFilter, label: string) =>
    key === show ? html`<b>${label}</b>` : html`<a href="${base}?show=${key}#comments">${label}</a>`;
  const lastLine = comments[comments.length - 1];

  return page(
    campaign.name,
    html`${healthBanner(ctx)}
      <div class="row"><h1 style="flex:1">${titleBeside(campaign)}${videoMarks(campaign, all)}</h1>
        ${campaignSwitch(campaign, campaign.active ? campaignCalls(campaign, stats?.postedAt ?? null, ctx.now()) : null, "all", "campaign")}
        <a class="button secondary" href="${base}/edit">Edit</a></div>
      ${url.searchParams.has("switched") ? switchedNote(campaign) : ""}
      <div class="card row" style="align-items:flex-start;flex-wrap:nowrap">
        ${media?.thumbnailUrl ? html`<img src="${media.thumbnailUrl}" alt="" width="64" height="64" style="flex:none;object-fit:cover;border-radius:6px">` : ""}
        <div style="min-width:0">
          <p style="margin:0">${caption(media, campaign)}</p>
          <p class="muted small" style="margin:4px 0 0">${campaign.anyComment ? "Any comment" : `Keyword: ${campaign.keywords.join(", ")}`},
            ${EMAIL_MODE_LABEL[campaign.emailMode]}. Started ${fmtTime(campaign.createdAt, tz)}.
            ${media?.timestamp ? html`Posted ${fmtTime(media.timestamp, tz)}.` : ""}
            ${media?.permalink ? html`<a href="${media.permalink}" rel="noopener noreferrer" target="_blank">Open on Instagram</a>` : ""}</p>
          ${shortcuts.value ? html`<p class="muted small" id="shortcuts" style="margin:4px 0 0">${shortcuts}</p>` : ""}
        </div>
      </div>

      ${waitingNotice(ctx, campaign)}
      ${postNumbers(campaign, stats, fc.dmsSent, fc.links, tz)}

      <div id="to-check">${notice}${sendNotice(url)}${await hideNotice(ctx, campaign.id, url)}${await hideAllNotice(ctx, url)}${await replyNotice(ctx, campaign.id, url)}${refusedSection(campaign, refused, tz)}${missedSection(campaign, missed, tz, listedByWriter)}</div>

      <h2>People</h2>
      <p>${peopleLine(people)}</p>
      <p class="muted small">Everyone this campaign answered since it started, each person once.</p>
      <table class="figures"><thead><tr><th></th><th class="num">From comments</th>${dmColumn ? html`<th class="num">From DMs</th>` : ""}</tr></thead><tbody>
        <tr><td>Answered by OwnChats</td>${cell(fc.dmsSent)}${dmColumn ? cell(fd.dmsSent) : ""}</tr>
        ${campaign.openingButton ? html`<tr><td>Tapped the button or replied</td>${cell(fc.opened, fc.dmsSent)}${dmColumn ? html`<td></td>` : ""}</tr>` : ""}
        ${followRows
          ? html`<tr><td>Already followed you</td>${cell(fc.alreadyFollowed, fc.opened)}${dmColumn ? cell(fd.alreadyFollowed, fd.dmsSent) : ""}</tr>
              <tr><td>Asked to follow</td>${cell(fc.askedToFollow, fc.opened)}${dmColumn ? cell(fd.askedToFollow, fd.dmsSent) : ""}</tr>
              <tr><td>Followed after the ask</td>${cell(fc.followedAfterAsk, fc.askedToFollow)}${dmColumn ? cell(fd.followedAfterAsk, fd.askedToFollow) : ""}</tr>`
          : ""}
        ${emailRow ? html`<tr><td>Gave their email</td>${cell(fc.emails, fc.dmsSent)}${dmColumn ? cell(fd.emails, fd.dmsSent) : ""}</tr>` : ""}
        <tr><td>Got the link</td>${cell(fc.links, fc.dmsSent)}${dmColumn ? cell(fd.links, fd.dmsSent) : ""}</tr>
        ${clickRow ? html`<tr><td>Clicked a link</td>${cell(fc.clicks, fc.links)}${dmColumn ? cell(fd.clicks, fd.links) : ""}</tr>` : ""}
      </tbody></table>
      ${clickRow ? html`<p class="muted small">Each person's first click counts once, whichever link and however often; link previews don't count. The share is of the people who got the link.</p>` : ""}
      <p class="muted small">Last 24 hours: ${plural(lastDay.dmsSent, "first DM")}, ${plural(lastDay.taps, "tap")}, ${plural(lastDay.emails, "email")},
        ${plural(lastDay.links, "link")} sent${clickRow ? `, ${plural(lastDay.clicks, "person", "people")} clicked for the first time` : ""}.${results.resent
          ? ` ${plural(results.resent, "link was", "links were")} sent again because someone sent the keyword by DM (last 90 days).`
          : ""}</p>
      <p class="small">${campaign.mediaId
        ? "Comments on this post"
        : campaign.nextPostAfter !== null
          ? "Comments on your next post"
          : "Comments that matched its keyword, on any post"}, last ${COMMENT_DAYS} days: ${commentsLine(results.month)} Last 24 hours: ${commentsLine(results.day)}</p>
      ${results.skipReasons.length
        ? html`<details class="small"><summary>Why comments were skipped, last ${COMMENT_DAYS} days</summary>
            <ul style="margin-top:4px">${results.skipReasons.map((r) => html`<li>${reason(r.reason)}: ${r.n}</li>`)}</ul>
            <p><a href="${base}?show=skipped#comments">See the skipped comments</a></p></details>`
        : ""}
      ${results.failures.length
        ? html`<details class="small" style="margin-top:8px"><summary>What Instagram refused, attempt by attempt (for diagnosis)</summary>
            <p class="muted">From the last 90 days of the log. One person can be refused many times; who still waits is under To check.</p>
            <ul>${results.failures.map(
              (f) => html`<li>${KIND_LABEL[f.kind] ?? f.kind}: ${f.reason}. ${plural(f.n, "time")}, last ${fmtTime(f.last, tz)}.</li>`,
            )}</ul></details>`
        : ""}

      <h2 id="comments">Every comment</h2>
      <p class="row small">${tab("all", "All")} ${tab("answered", "Answered")} ${tab("skipped", "Skipped")} ${tab("failed", "Failed")}</p>
      ${comments.length === 0
        ? html`<p class="muted">${show === "all" ? "No comments yet." : "None."}</p>`
        : html`<table><thead><tr><th>Who, when</th><th>Comment</th><th>What happened</th><th></th></tr></thead><tbody>
            ${comments.map(
              (line) => html`<tr><td>${writerLink(line.from_username, "")}<br><span class="muted small">${fmtTime(line.commented_at, tz)}</span></td>
                <td style="overflow-wrap:anywhere">${commentText(line)}</td>
                <td>${outcome(line, campaign, names)}</td>
                <td style="width:1%;white-space:nowrap">${commentArrow(line)}</td></tr>`,
            )}</tbody></table>`}
      ${comments.length === COMMENTS_PER_PAGE && lastLine
        ? html`<p><a href="${base}?show=${show}&before=${lastLine.commented_at}#comments">Older</a></p>`
        : ""}

      <details style="margin-top:28px"><summary>Activity log for this campaign</summary>
        <div style="overflow-x:auto">${activityTable(activity, new Map([[campaign.id, campaign.name]]), tz)}</div></details>
      <script>${raw(DROP_SWITCHED)}</script>`,
    { nav: "campaigns", apps: ctx.env.APP_SWITCHER },
  );
}
