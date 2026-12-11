import { getCampaign, listCampaigns, type Campaign } from "../campaigns";
import { trackingBase } from "../clicks";
import { crossLinks } from "../crosslinks";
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
  campaignRecent,
  COMMENT_DAYS,
  COMMENT_FILTERS,
  listActivity,
  listCampaignComments,
  type CommentFilter,
  type CommentLine,
  type CommentTally,
} from "../stats";
import { activityTable, OUTCOME_LABEL, ageWords, leftShort, askLine, campaignCalls, campaignFacts, campaignSwitch, dayWords, DROP_SWITCHED, healthBanner, KIND_LABEL, shortcutNote, switchedNote, titleBeside, videoMarks } from "./dashboard";
import { fmtCount, fmtTime, html, page, pageHead, plural, raw, redirect, type Html } from "./html";
import { timeZoneOf } from "../time";

const COMMENTS_PER_PAGE = 100;
const MISSED_SHOWN = 50;

/** How far the DM went, for an answered comment. */
const PROGRESS: Record<string, string> = {
  opened: "DM 보냄, 아직 안 누름",
  awaiting_follow: "팔로우 요청함",
  follow_reasked: "팔로우 다시 요청함",
  awaiting_email: "이메일 요청함",
  reasked: "이메일 다시 요청함",
  awaiting_open: "링크 보냄",
  optional_email: "링크 보냄, 이메일 요청함",
  done: "링크 보냄",
};

/** Skip reasons in the words of this page. */
const REASON: Record<string, string> = {
  "no matching campaign": "맞는 키워드 없음",
  "person deleted": "요청으로 삭제됨",
  "ignored on To check": "확인 목록에서 무시함",
  "hidden on To check": "확인 목록에서 인스타그램 숨김",
};

const reason = (r: string | null) => (r ? REASON[r] ?? r : "");
const share = (n: number, of: number) => (of > 0 ? ` (${Math.round((100 * n) / of)}%)` : "");

function caption(media: Media | undefined, c: Campaign): string {
  const text = (media?.caption || c.mediaLabel || "").replace(/\s+/g, " ").trim();
  if (!text) return c.mediaId ? `게시물 ${c.mediaId}` : c.nextPostAfter !== null ? "다음 게시물" : "모든 게시물";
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
    <p>다음 게시물을 기다리는 중이에요. 1분마다 게시물을 확인해서 ${fmtTime(campaign.nextPostAfter, tz, ctx.now())} 이후 처음 올린 게시물${campaign.anyComment ? "" : html` 중 캡션에 "Comment ${campaign.keywords[0] ?? ""}"가 있는 게시물`}에 이 캠페인을 연결해요.
      연결되기 전에 달린 댓글도 연결되면 응답해요${campaign.active ? "" : " (캠페인이 켜져 있다면)"}.</p>
    ${problem
      ? html`<p class="warn small">마지막 확인 실패 (${fmtTime(Number(at), tz, ctx.now())}): ${problem}</p>`
      : checked > campaign.nextPostAfter
        ? html`<p class="muted small">마지막 확인: ${fmtTime(checked, tz, ctx.now())}.</p>`
        : ""}
  </div>`;
}

/** Instagram's numbers for the campaign's post, and how many of its viewers this campaign reached. */
function postNumbers(campaign: Campaign, stats: MediaStats | undefined, dmsSent: number, links: number, tz: string, now: number): Html {
  if (!campaign.mediaId) return html``;
  if (!stats) {
    return html`<p class="muted small">${campaign.active
      ? "이 게시물의 인스타그램 수치(조회수, 도달, 좋아요, 공유, 저장)가 몇 분 안에 여기 표시돼요."
      : "이 게시물의 인스타그램 수치는 캠페인이 켜져 있을 때 읽어요."}</p>`;
  }
  const tiles: Array<[number | undefined, string]> = [
    [stats.views, "조회수"],
    [stats.reach, "도달"],
    [stats.likes, "좋아요"],
    [stats.comments, "댓글"],
    [stats.shares, "공유"],
    [stats.saved, "저장"],
  ];
  const shown = tiles.filter((t): t is [number, string] => t[0] !== undefined);
  const views = stats.views ?? 0;
  const problem =
    stats.problem === MISSING_PERMISSION
      ? html`<div class="card notice"><p>인스타그램이 이 게시물의 수치를 주지 않았어요. Meta 로그인 구성에 <code>instagram_manage_insights</code>가 없어요.
          구성에 추가하고(<a href="/setup#step-3">설정 3단계</a>) 다시 연결을 누르세요(<a href="/setup#step-4">4단계</a>). 몇 분 뒤 수치가 보여요.</p></div>`
      : stats.problem
        ? html`<p class="warn small">이 게시물의 인스타그램 수치를 읽지 못했어요: ${stats.problem}</p>`
        : "";
  return html`${problem}
    ${shown.length ? html`<div class="u-tiles">${shown.map(([n, label]) => html`<div class="u-tile"><span class="u-tl"><span>${label}</span></span><b>${fmtCount(n)}</b></div>`)}</div>` : ""}
    ${stats.updatedAt
      ? html`<p class="muted small"><span title="${fmtTime(stats.updatedAt, tz, now)}">인스타그램 수치, ${ageWords(stats.updatedAt, now)} ${campaign.active ? "업데이트" : "마지막으로 읽음"}</span></p>
        ${views > 0 && dmsSent > 0
          ? html`<details class="u-fold"><summary>DM으로 이어진 조회</summary><p class="hint">조회의 ${ofViews(dmsSent, views)}가 이 캠페인의 DM으로, ${ofViews(links, views)}가 링크로 이어졌어요. 조회수는 게시 이후, DM은 캠페인 시작 이후 기준이에요.</p></details>`
          : ""}`
      : ""}`;
}

function outcome(line: CommentLine, campaign: Campaign, names: Map<number, string>): Html {
  if (line.status === "done") {
    if (line.campaign_id !== campaign.id) {
      const by = line.campaign_id ? names.get(line.campaign_id) : undefined;
      return html`<span class="pill sent">응답함</span> <span class="muted small">${by ?? "다른 캠페인"}에서</span>`;
    }
    // A conversation marked answered by hand is "done" though OwnChats never sent the link, so it isn't called "link sent".
    const step = line.comment_by_hand ? "인스타그램에서 직접" : line.conversation_by_hand ? "DM 보냄, 나머지는 인스타그램에서 직접" : line.state ? PROGRESS[line.state] : "";
    const progress = [step, line.has_email ? "이메일 저장됨" : ""].filter(Boolean).join(", ");
    return html`<span class="pill sent">응답함</span> <span class="muted small">${progress}</span>`;
  }
  if (line.status === "skipped" || line.status === "failed") {
    return html`<span class="pill ${line.status}">${OUTCOME_LABEL[line.status] ?? line.status}</span> <span class="muted small">${reason(line.reason)}</span>`;
  }
  return html`<span class="pill queued">대기 중</span> <span class="muted small">${reason(line.reason)}</span>`;
}

function commentText(line: CommentLine): Html {
  if (!line.text && line.reason === "person deleted") return html`<span class="muted">(요청으로 삭제됨)</span>`;
  const text = line.text.length > 280 ? `${line.text.slice(0, 280)}...` : line.text;
  return html`${line.parent_id ? html`<span class="muted small">답글: </span>` : ""}${text}`;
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
    ? html` <a href="${links.post}" target="_blank" rel="noopener noreferrer">게시물 보기</a> <a href="${links.comment}" target="_blank" rel="noopener noreferrer">댓글 보기</a>`
    : "";
}

/** A narrow ↗ to the comment on Instagram, in a new tab, for the Every comment table; nothing when the post's permalink is missing or doesn't parse. */
function commentArrow(line: CommentLine): Html | string {
  const links = line.text || line.reason !== "person deleted" ? postLinks(line.permalink, line.id) : null;
  return links ? html`<a href="${links.comment}" target="_blank" rel="noopener noreferrer" title="인스타그램에서 댓글 보기" aria-label="인스타그램에서 댓글 보기">↗</a>` : "";
}

function whyMissed(m: MissedComment, campaign: Campaign): string {
  const before = m.beforeStart ? " 캠페인 시작 전에 달린 댓글이에요." : "";
  if (m.why === "close") return `${m.keyword}와 비슷해요.${before}`;
  if (m.why === "long") return `긴 댓글 안에 키워드가 있어서 자동으로 응답하지 않았어요.${before}`;
  if (m.why === "before") return "캠페인 시작 전에 달린 댓글이에요.";
  if (m.beforeStart) return campaign.anyComment ? "캠페인 시작 전에 달린 댓글이에요." : "키워드가 있지만 캠페인 시작 전에 달린 댓글이에요.";
  return campaign.anyComment
    ? "캠페인이 꺼져 있을 때 달린 댓글이에요."
    : "지금은 키워드가 맞아요. 캠페인이 꺼져 있을 때나 이 표기를 추가하기 전에 달렸어요.";
}

/** "Hide all from @x", on a writer's cards when To check lists more than one comment from them, on any campaign. */
function hideAllButton(base: string, m: MissedComment, who: string, here: number, total: number): Html {
  if (total < 2) return html``;
  const elsewhere = total - here;
  const ask = `${who}의 댓글 ${total}개를 인스타그램에서 모두 숨길까요?${elsewhere > 0 ? ` (그중 ${elsewhere}개는 다른 캠페인)` : ""} 작성자 본인 외에는 아무도 못 보고, 작성자에게 알림도 가지 않아요. 아무것도 보내지 않고, 확인 목록에서 빠지며, 집계되지 않아요.`;
  return html`<form method="post" action="${base}/hide-all" data-ask="${ask}" onsubmit="return confirm(this.dataset.ask)">
    <input type="hidden" name="from_id" value="${m.fromId}"><button>${who} 댓글 모두 숨기기</button></form>`;
}

function missedSection(campaign: Campaign, missed: MissedComment[], tz: string, listedByWriter: Map<string, number>, now: number): Html {
  if (!missed.length) return html``;
  const base = `/dashboard/campaigns/${campaign.id}`;
  const action = `${base}/answer`;
  return html`<div class="u-lab"><h2>확인 필요<span> · ${missed.length}</span></h2></div>
    <details class="u-fold"><summary>버튼 설명</summary><p class="hint">건너뛰었지만 이 캠페인이 아직 응답할 수 있는 댓글이에요. 응답을 누르면 평소처럼 DM과 공개 답글을 그 사람에게 한 번 보내요.
      다른 도구가 이미 응답한 댓글이면 Meta가 거부해서 아무것도 가지 않아요. 답장 복사는 그 사람 전용 추적 링크가 담긴 캠페인 메시지를 줘서 인스타그램에 직접 붙여 넣을 수 있게 해요.
      인스타그램에서 직접 답했다면 직접 답함으로 표시하세요. 답할 필요 없으면 무시하세요. 목록에서 빠지고 집계되지 않아요. 스팸이면 숨기세요. 작성자 외에는 안 보이고 작성자에게 알림도 없으며, 무시한 것처럼 목록에서 빠져요. 이 네 가지는 아무것도 보내지 않아요. 같은 계정이 여러 댓글을 달았다면 모두 숨기기로 모든 캠페인의 확인 목록에 있는 그 계정 댓글을 한 번에 숨길 수 있어요. 응답은 줄 오른쪽 버튼이고, 나머지는 "···" 안에 있어요.</p></details>
    ${campaign.active ? "" : html`<p class="warn small">캠페인이 꺼져 있어요. 응답하려면 켜세요.</p>`}
    <ul class="u-card u-list">${missed.slice(0, MISSED_SHOWN).map((m) => {
      const who = m.fromUsername ? `@${m.fromUsername}` : "이 사람";
      const here = missed.filter((o) => o.fromId === m.fromId).length;
      const ask = `${who}에게 이 캠페인 DM을 보낼까요?`;
      const answer = campaign.active
        ? html`<form method="post" action="${action}" data-ask="${ask}" onsubmit="return confirm(this.dataset.ask)">
            <input type="hidden" name="comment_id" value="${m.id}"><button>응답</button></form>`
        : "";
      const copy = html`<form method="post" action="${base}/by-hand" data-ask="${`인스타그램에서 ${who}에게 붙여 넣을 답장(추적 링크 포함)을 받고 직접 답함으로 표시할까요? 아무것도 보내지 않아요.`}" onsubmit="return confirm(this.dataset.ask)">
            <input type="hidden" name="type" value="missed"><input type="hidden" name="id" value="${m.id}"><input type="hidden" name="reply" value="1"><button>답장 복사</button></form>`;
      return html`<li class="u-row"><div class="u-t">
        <b>${writerLink(m.fromUsername, "누군가")} <span class="u-fact" title="${fmtTime(m.commentedAt, tz, now)}">${ageWords(m.commentedAt, now)}, ${leftShort(m.left)}</span></b>
        <p class="u-wrap">${m.text.length > 280 ? `${m.text.slice(0, 280)}...` : m.text}</p>
        <span class="u-st">${whyMissed(m, campaign)}${viewLinks(m.permalink, m.id)}</span>
      </div><div class="u-btns">${answer || copy}${moreMenu(who, html`
          ${campaign.active && m.spelling && !campaign.anyComment
            ? html`<form method="post" action="${action}" data-ask="${`${m.spelling}을 표기로 추가하고 ${who}에게 이 캠페인 DM을 보낼까요?`}" onsubmit="return confirm(this.dataset.ask)">
                <input type="hidden" name="comment_id" value="${m.id}"><input type="hidden" name="spelling" value="${m.spelling}">
                <button>"${m.spelling}" 추가하고 응답</button></form>`
            : ""}
          ${answer ? copy : ""}
          <form method="post" action="${base}/by-hand" data-ask="${`${who}을 직접 답함으로 표시할까요? 아무것도 보내지 않아요.`}" onsubmit="return confirm(this.dataset.ask)">
            <input type="hidden" name="type" value="missed"><input type="hidden" name="id" value="${m.id}"><button>이미 직접 답함</button></form>
          <form method="post" action="${base}/ignore" data-ask="${`${who}의 이 댓글을 무시할까요? 아무것도 보내지 않고, 확인 목록에서 빠지며, 집계되지 않아요.`}" onsubmit="return confirm(this.dataset.ask)">
            <input type="hidden" name="comment_id" value="${m.id}"><button>무시</button></form>
          <form method="post" action="${base}/hide" data-ask="${`${who}의 이 댓글을 인스타그램에서 숨길까요? 작성자 외에는 안 보이고 작성자에게 알림도 없어요. 아무것도 보내지 않고, 확인 목록에서 빠지며, 집계되지 않아요.`}" onsubmit="return confirm(this.dataset.ask)">
            <input type="hidden" name="comment_id" value="${m.id}"><button>숨기기</button></form>
          ${hideAllButton(base, m, who, here, Math.max(here, listedByWriter.get(m.fromId) ?? 0))}`)}</div></li>`;
    })}</ul>
    ${missed.length > MISSED_SHOWN ? html`<p class="muted small">더 오래된 댓글 ${missed.length - MISSED_SHOWN}개가 더 있어요. 이것부터 처리하세요.</p>` : ""}`;
}

/** How long is left of Meta's window for a refused send, short: "14 h left". */
function windowLeft(r: RefusedSend): string {
  return leftShort(r.left);
}

function refusedSection(campaign: Campaign, refused: RefusedSend[], tz: string): Html {
  if (!refused.length) return html``;
  const base = `/dashboard/campaigns/${campaign.id}`;
  return html`<div class="u-lab"><h2>거부된 발송 대기<span> · ${refused.length}</span></h2></div>
    <details class="u-fold"><summary>버튼 설명</summary><p class="hint">인스타그램이 일시적인 이유(대개 호출 한도)로 거부해서 아직 아무것도 받지 못한 사람들이에요.
      가능한 동안 자동으로 다시 시도하고, 보내기를 누르면 지금 한 번 시도해요. 답장 복사는 그 사람 전용 추적 링크가 담긴 메시지를 줘서 인스타그램에 직접 붙여 넣을 수 있게 해요.
      인스타그램에서 직접 답했다면 직접 답함으로 표시하세요. 이 둘은 아무것도 보내지 않아요. 보내기는 줄 오른쪽 버튼이고, 나머지는 "···" 안에 있어요.</p></details>
    ${campaign.active ? "" : html`<p class="warn small">캠페인이 꺼져 있어요. 켜질 때까지 첫 DM은 대기해요.</p>`}
    <ul class="u-card u-list">${refused.slice(0, MISSED_SHOWN).map((r) => {
      const who = r.username ? `@${r.username}` : "이 사람";
      const tries = `지금까지 ${plural(r.attempts, "try", "tries")}`;
      const next = !r.canSend
        ? r.left > 0 && r.type === "comment"
          ? "자동 재시도 전에 거부됐어요. 직접 답해 주세요."
          : "Meta가 허용하는 발송 기간이 끝났어요. 직접 답해 주세요."
        : r.nextAt === null
          ? `재시도를 멈췄어요 (${tries}).`
          : `다음 시도 ${fmtTime(r.nextAt, tz)}, ${tries}.`;
      const canSend = r.canSend && (r.type === "message" || campaign.active);
      const copy = html`<form method="post" action="${base}/by-hand" data-ask="${`인스타그램에서 ${who}에게 붙여 넣을 답장(추적 링크 포함)을 받고 직접 답함으로 표시할까요? 아무것도 보내지 않아요.`}" onsubmit="return confirm(this.dataset.ask)">
            <input type="hidden" name="type" value="${r.type}"><input type="hidden" name="id" value="${r.id}"><input type="hidden" name="reply" value="1"><button>답장 복사</button></form>`;
      return html`<li class="u-row"><div class="u-t">
        <b>${r.username ? `@${r.username}` : "누군가"}${r.canSend ? html` <span class="u-fact">${windowLeft(r)}</span>` : ""}</b>
        <p>${r.what}을 받지 못했어요.</p>
        <span class="u-st">${next}</span>
      </div><div class="u-btns">${canSend
        ? html`<form method="post" action="${base}/send" data-ask="${`${who}에게 ${r.what.replace(/ \(.*\)$/, "")}을 지금 보낼까요?`}" onsubmit="return confirm(this.dataset.ask)">
            <input type="hidden" name="type" value="${r.type}"><input type="hidden" name="id" value="${r.id}"><button>보내기</button></form>`
        : copy}${moreMenu(who, html`${canSend ? copy : ""}
          <form method="post" action="${base}/by-hand" data-ask="${`${who}을 직접 답함으로 표시할까요? 아무것도 보내지 않아요.`}" onsubmit="return confirm(this.dataset.ask)">
            <input type="hidden" name="type" value="${r.type}"><input type="hidden" name="id" value="${r.id}"><button>이미 직접 답함</button></form>`)}</div></li>`;
    })}</ul>`;
}

/** A row's rarer moves, behind its "···": the same forms, each still asking first. */
function moreMenu(who: string, items: Html): Html {
  return html`<details class="more"><summary aria-label="${who} 더 보기" title="더 보기">···</summary><div class="menu">${items}</div></details>`;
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
  deleted: "인스타그램에서 댓글을 더 찾을 수 없어요(아마 삭제됨). 무시를 누르면 목록에서 빠져요",
  permission: "숨기려면 Meta 로그인 구성에 instagram_manage_comments가 필요해요. 추가한 뒤 설정 페이지에서 다시 연결하세요",
  limit: "Meta 호출 한도 또는 장애",
  token: "인스타그램 토큰이 만료되거나 취소됐어요. 설정 페이지에서 다시 연결하세요",
  blocked: APP_BLOCKED_REASON,
  refused: "Meta가 밝힌 이유는 활동 기록에 있어요",
};

/** Why a "Hide all" stopped before the end, and what to do about the rest. */
function stoppedLine(stop: string, left: number): string {
  const rest = `아직 시도 안 한 ${plural(left, "comment")}`;
  if (stop === "budget") return `한 번에 요청할 수 있는 최대치까지 하고 멈췄어요. ${rest}. 나머지는 모두 숨기기를 다시 누르세요.`;
  if (stop === "limit") return `Meta에 다시 요청하지 않고 멈췄어요. ${rest}. 몇 분 뒤 다시 시도하세요.`;
  return `나머지도 같은 이유로 거부될 것 같아 멈췄어요. ${rest}.`;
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
  const who = username ? `@${username}` : "이 사람";
  const lines: string[] = [];
  if (refusedTotal) {
    const why = refused.map((r) => (refused.length > 1 ? `${HIDE_ALL_REFUSED[r.why]} (${r.n})` : HIDE_ALL_REFUSED[r.why])).join("; ");
    lines.push(`Meta가 ${refusedTotal}개를 거부했어요: ${why}. 확인 목록에 남아 있고, Meta 메시지는 활동 기록에 있어요.`);
  }
  if (stop && left) lines.push(stoppedLine(stop, left));
  return html`<div class="card ${refusedTotal || left ? "notice" : ""}">
    <p class="${hid ? "ok" : ""}">${hid
      ? `인스타그램에서 숨김: ${username ? `${who}의 ` : ""}${plural(hid, "comment")}. 아무것도 보내지 않았고 ${username ? who : "작성자"}에게 알림도 가지 않아요.`
      : "숨긴 댓글이 없어요."}</p>
    ${lines.map((l) => html`<p>${l}</p>`)}
    ${still.length
      ? html`<details><summary>하나씩 되돌리기</summary>
          ${still.map(
            (c) => html`<div class="row small"><span class="u-grow u-wrap">${c.text.length > 120 ? `${c.text.slice(0, 120)}...` : c.text}</span>
              <form method="post" action="/dashboard/campaigns/${c.campaignId}/unhide">
                <input type="hidden" name="comment_id" value="${c.id}"><button class="secondary">되돌리기</button></form></div>`,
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
  if (url.searchParams.get("shown")) return html`<div class="card"><p class="ok">인스타그램에 다시 보이고, 확인 목록으로 돌아왔어요.</p></div>`;
  const commentId = url.searchParams.get("hidden");
  const hidden = commentId ? await hiddenFrom(ctx, campaignId, commentId) : null;
  if (!commentId || !hidden) return html``;
  const who = hidden.username ? `@${hidden.username}` : "이 사람";
  return html`<div class="card"><div class="row"><p class="ok u-grow">인스타그램에서 숨겼어요. 아무것도 보내지 않았고 ${who}에게 알림도 가지 않아요.</p>
    <form method="post" action="/dashboard/campaigns/${campaignId}/unhide">
      <input type="hidden" name="comment_id" value="${commentId}"><button class="secondary">되돌리기</button></form></div></div>`;
}

/** The reply to paste after "Copy reply", with the person's own tracked link. */
async function replyNotice(ctx: Ctx, campaignId: number, url: URL): Promise<Html> {
  const id = Number(url.searchParams.get("reply"));
  const reply = Number.isSafeInteger(id) && id > 0 ? await handReply(ctx, campaignId, id) : null;
  if (!reply) return html``;
  return html`<div class="card" id="hand-reply"><p class="ok">${reply.username ? `@${reply.username}` : "이 사람"}을 직접 답함으로 표시했어요. 인스타그램 답장에 이걸 붙여 넣으세요:</p>
    <textarea readonly rows="4">${reply.text}</textarea>
    <p class="row"><button type="button" class="secondary" data-copy="${reply.text}">복사</button>
      <span class="muted small">이 사람 전용 링크라서 클릭하면 DM에서 누른 것처럼 이 캠페인에 집계돼요.</span></p></div>`;
}

/** What the last "Send" did, from the address the form came back to. */
function sendNotice(url: URL): Html {
  const sent = url.searchParams.get("sent");
  if (sent === "1") return html`<div class="card"><p class="ok">보냈어요.</p></div>`;
  if (sent === "0") return html`<div class="card notice"><p>인스타그램이 또 거부했어요. 이유는 활동 기록에 있어요. 가능한 동안 계속 시도해요.</p></div>`;
  if (sent === "byhand" && !url.searchParams.get("reply")) return html`<div class="card"><p class="ok">직접 답함으로 표시했어요. 아무것도 보내지 않았어요.</p></div>`;
  if (url.searchParams.get("ignored")) return html`<div class="card"><p class="ok">무시했어요. 아무것도 보내지 않았어요.</p></div>`;
  if (sent === "none") return html`<div class="card notice"><p>더 이상 대기 중인 게 없어요. 이미 나갔거나 Meta 발송 기간이 끝났어요.</p></div>`;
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
  if (!p) return html`아직 요청한 사람이 없어요.`;
  const byHand = p.answeredByHand ? `, 직접 ${p.answeredByHand}명` : "";
  const waiting = p.waitingOnYou ? html`, <a class="warn" href="#to-check">확인 대기 ${p.waitingOnYou}명</a>` : ", 확인 대기 없음";
  const refused = p.refused.people
    ? ` 인스타그램이 한때 ${plural(p.refused.people, "person", "people")}에게 거부함: 재시도로 받음 ${p.refused.recovered}명, 직접 답함 ${p.refused.answeredByHand}명, 대기 ${p.refused.waiting}명${p.refused.unreached ? `, 닿지 못함 ${p.refused.unreached}명` : ""}.`
    : "";
  return html`<b>요청 ${p.asked}명</b>: 자동 응답 ${p.answeredAutomatically}명${byHand}${waiting}.${refused}`;
}

/** One period's comments in words: "120 comments, 100 answered, 18 skipped, 2 waiting." */
function commentsLine(t: CommentTally): string {
  const parts = [
    `${plural(t.total, "comment")}`,
    `응답 ${t.answered}`,
    ...(t.answeredElsewhere ? [`다른 캠페인이 응답 ${t.answeredElsewhere}`] : []),
    `건너뜀 ${t.skipped}`,
    ...(t.failed ? [`거부 후 미응답 ${t.failed}`] : []),
    ...(t.waiting ? [`대기 ${t.waiting}`] : []),
  ];
  return `${parts.join(", ")}.`;
}

/** The page a campaign opens on: what happened to its comments and DMs. The form is behind Edit. */
export async function campaignResultsPage(ctx: Ctx, id: number, url: URL): Promise<Response> {
  const campaign = await getCampaign(ctx.db, id);
  if (!campaign) return new Response("없는 캠페인이에요", { status: 404 });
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
    key === show
      ? html`<a class="u-tab u-on" aria-current="page" href="${base}?show=${key}#comments">${label}</a>`
      : html`<a class="u-tab" href="${base}?show=${key}#comments">${label}</a>`;
  const lastLine = comments[comments.length - 1];
  const out = crossLinks(campaign, ctx.env.APP_SWITCHER);

  return page(
    campaign.name,
    html`${healthBanner(ctx)}
      ${pageHead(html`${campaign.videoId ? html`<span class="u-id">${campaign.videoId}</span>` : ""}${titleBeside(campaign)}${videoMarks(campaign, all)}`, {
        lead: media?.thumbnailUrl ? html`<span class="u-thumb" aria-hidden="true"><img src="${media.thumbnailUrl}" alt=""></span>` : undefined,
        fact: askLine(campaign),
        buttons: html`${campaignSwitch(campaign, campaign.active ? campaignCalls(campaign, stats?.postedAt ?? null, ctx.now()) : null, "all", "campaign")}<a class="button" href="${base}/edit">수정</a>`,
        below: out.length ? html`${out.map((l) => html`<a class="button" href="${l.href}">${l.name}에서 열기 ›</a>`)}` : undefined,
      })}
      ${url.searchParams.has("switched") ? switchedNote(campaign) : ""}
      ${campaignFacts(campaign, {
        postedAt: stats?.postedAt ?? media?.timestamp ?? null,
        recent: (await campaignRecent(ctx)).get(campaign.id),
        now: ctx.now(),
        tz,
        caption: caption(media, campaign),
        permalink: media?.permalink,
        shortcuts: shortcuts.value ? shortcuts : undefined,
      })}

      ${waitingNotice(ctx, campaign)}
      ${postNumbers(campaign, stats, fc.dmsSent, fc.links, tz, ctx.now())}

      <div id="to-check">${notice}${sendNotice(url)}${await hideNotice(ctx, campaign.id, url)}${await hideAllNotice(ctx, url)}${await replyNotice(ctx, campaign.id, url)}${refusedSection(campaign, refused, tz)}${missedSection(campaign, missed, tz, listedByWriter, ctx.now())}</div>

      <div class="u-lab"><h2>사람</h2></div>
      <p>${peopleLine(people)}</p>
      <table class="figures"><thead><tr><th></th><th class="num">댓글에서</th>${dmColumn ? html`<th class="num">DM에서</th>` : ""}</tr></thead><tbody>
        <tr><td>자동 응답</td>${cell(fc.dmsSent)}${dmColumn ? cell(fd.dmsSent) : ""}</tr>
        ${campaign.openingButton ? html`<tr><td>버튼 누름 또는 답장</td>${cell(fc.opened, fc.dmsSent)}${dmColumn ? html`<td></td>` : ""}</tr>` : ""}
        ${followRows
          ? html`<tr><td>이미 팔로우 중</td>${cell(fc.alreadyFollowed, fc.opened)}${dmColumn ? cell(fd.alreadyFollowed, fd.dmsSent) : ""}</tr>
              <tr><td>팔로우 요청함</td>${cell(fc.askedToFollow, fc.opened)}${dmColumn ? cell(fd.askedToFollow, fd.dmsSent) : ""}</tr>
              <tr><td>요청 후 팔로우</td>${cell(fc.followedAfterAsk, fc.askedToFollow)}${dmColumn ? cell(fd.followedAfterAsk, fd.askedToFollow) : ""}</tr>`
          : ""}
        ${emailRow ? html`<tr><td>이메일 남김</td>${cell(fc.emails, fc.dmsSent)}${dmColumn ? cell(fd.emails, fd.dmsSent) : ""}</tr>` : ""}
        <tr><td>링크 받음</td>${cell(fc.links, fc.dmsSent)}${dmColumn ? cell(fd.links, fd.dmsSent) : ""}</tr>
        ${clickRow ? html`<tr><td>링크 클릭</td>${cell(fc.clicks, fc.links)}${dmColumn ? cell(fd.clicks, fd.links) : ""}</tr>` : ""}
      </tbody></table>
      <details class="u-fold"><summary>집계 방식</summary><p class="hint">캠페인 시작 이후 응답한 모든 사람을 한 번씩 세요.${clickRow ? " 클릭은 어떤 링크를 몇 번 눌렀든 사람당 첫 클릭 한 번만 세고, 링크 미리보기는 세지 않아요. 비율은 링크를 받은 사람 기준이에요." : ""}</p></details>
      <p class="muted small">최근 24시간: ${plural(lastDay.dmsSent, "first DM")}, 버튼 ${plural(lastDay.taps, "tap")}, ${plural(lastDay.emails, "email")},
        보낸 ${plural(lastDay.links, "link")}${clickRow ? `, 처음 클릭한 사람 ${plural(lastDay.clicks, "person", "people")}` : ""}.${results.resent
          ? ` DM으로 키워드를 보내서 링크를 다시 보낸 횟수: ${fmtCount(results.resent)} (최근 90일).`
          : ""}</p>
      <p class="small">${campaign.mediaId
        ? "이 게시물의 댓글"
        : campaign.nextPostAfter !== null
          ? "다음 게시물의 댓글"
          : "모든 게시물에서 키워드가 맞은 댓글"}, 최근 ${COMMENT_DAYS}일: ${commentsLine(results.month)} 최근 24시간: ${commentsLine(results.day)}</p>
      ${results.skipReasons.length
        ? html`<details class="small"><summary>댓글을 건너뛴 이유, 최근 ${COMMENT_DAYS}일</summary>
            <ul>${results.skipReasons.map((r) => html`<li>${reason(r.reason)}: ${r.n}</li>`)}</ul>
            <p><a href="${base}?show=skipped#comments">건너뛴 댓글 보기</a></p></details>`
        : ""}
      ${results.failures.length
        ? html`<details class="small"><summary>인스타그램이 거부한 내역 (시도별)</summary>
            <p class="muted">최근 90일 기록 기준이에요. 한 사람이 여러 번 거부될 수 있고, 아직 기다리는 사람은 확인 목록에 있어요.</p>
            <ul>${results.failures.map(
              (f) => html`<li>${KIND_LABEL[f.kind] ?? f.kind}: ${f.reason}. ${plural(f.n, "time")}, 마지막 ${fmtTime(f.last, tz, ctx.now())}.</li>`,
            )}</ul></details>`
        : ""}

      <div class="u-lab"><h2 id="comments">모든 댓글</h2></div>
      <nav class="u-tabs" aria-label="보기">${tab("all", "전체")}${tab("answered", "응답함")}${tab("skipped", "건너뜀")}${tab("failed", "실패")}</nav>
      ${comments.length === 0
        ? html`<p class="muted">${show === "all" ? "아직 댓글이 없어요." : "없어요."}</p>`
        : html`<table><thead><tr><th>누가, 언제</th><th>댓글</th><th></th><th>결과</th></tr></thead><tbody>
            ${comments.map(
              (line) => html`<tr><td>${writerLink(line.from_username, "")}<br><span class="muted small" title="${fmtTime(line.commented_at, tz, ctx.now())}">${ageWords(line.commented_at, ctx.now())}</span></td>
                <td class="u-wrap">${commentText(line)}</td>
                <td class="u-nw">${commentArrow(line)}</td>
                <td>${outcome(line, campaign, names)}</td></tr>`,
            )}</tbody></table>`}
      ${comments.length === COMMENTS_PER_PAGE && lastLine
        ? html`<p class="row"><a class="button" href="${base}?show=${show}&before=${lastLine.commented_at}#comments">이전</a></p>`
        : ""}

      <details><summary>이 캠페인의 활동 기록</summary>
        <div>${activityTable(activity, new Map([[campaign.id, campaign.name]]), tz, ctx.now())}</div></details>
      <script>${raw(DROP_SWITCHED)}</script>`,
    { nav: "campaigns", apps: ctx.env.APP_SWITCHER },
  );
}
