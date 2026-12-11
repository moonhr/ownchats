import {
  answersShortcuts,
  campaignFromForm,
  DEFAULT_LIMITS,
  DEFAULTS,
  fill,
  getCampaign,
  listCampaigns,
  NEXT_POST,
  ownDefaults,
  postLabel,
  saveCampaign,
  setCampaignActive,
  type Campaign,
  type CampaignInput,
  type EmailMode,
} from "../campaigns";

export const EMAIL_MODE_LABEL: Record<EmailMode, string> = { none: "링크만", optional: "링크 + 선택 이메일", first: "이메일 먼저" };

/** The flows a new campaign can start from. Everything they set stays editable in the form. */
export type StartFlow = "link" | "email";
const START_FLOWS: Record<StartFlow, { openingButton: string; emailMode: EmailMode; label: string; hint: string }> = {
  link: { openingButton: "", emailMode: "none", label: "링크를 담은 DM", hint: "첫 DM에 링크를 담아요. 이메일 요청 없음." },
  // The tap brings the link, and the email ask follows once they open it, so nobody has to give an email to get it.
  email: {
    openingButton: DEFAULTS.openingButton,
    emailMode: "optional",
    label: "버튼 DM 후 이메일 요청",
    hint: "첫 DM에 버튼이 있어요. 누르면 링크가 가고, 링크를 열면 이메일을 묻는 메시지가 가요.",
  },
};

export function newCampaignDefaults(settings: Settings, flow: StartFlow): CampaignInput {
  // The owner's own wording from Settings, where they chose one.
  const own = ownDefaults(settings);
  return {
    name: "",
    videoId: "",
    trial: false,
    trialOf: "",
    keywords: [],
    anyComment: false,
    mediaId: null,
    mediaLabel: null,
    nextPostAfter: null,
    publicReplies: DEFAULTS.publicReplies,
    openingText: DEFAULTS.openingText,
    openingButton: START_FLOWS[flow].openingButton,
    emailMode: START_FLOWS[flow].emailMode,
    emailPrompt: DEFAULTS.emailPrompt,
    emailReask: DEFAULTS.emailReask,
    emailThanks: DEFAULTS.emailThanks,
    optionalPrompt: own.optionalPrompt,
    optionalThanks: own.optionalThanks,
    optionalThanksButton: own.optionalThanksButton,
    consentText: "",
    emailTag: "",
    linkText: own.linkText,
    links: [{ label: own.linkLabel, url: "" }],
    linkTitle: "",
    followCheck: false,
    followPrompt: DEFAULTS.followPrompt,
    followReask: DEFAULTS.followReask,
    followButton: DEFAULTS.followButton,
    // Off by default: a keyword that is a common word ("traffic") would answer ordinary DMs.
    dmKeyword: false,
    active: true,
  };
}
import { log, type Ctx } from "../context";
import { findCampaigns, findQuery, type FindQuery } from "../crosslinks";
import { GATE_DEFAULTS, GATE_LIMITS, GATE_PERCENTS, gateConfig, gateResults, type GateArmResults, type GateResults } from "../gate";
import { trackingBase } from "../clicks";
import { SIGNUP_TIMEOUT, SIGNUP_WAIT, signupCheck, signupWait } from "../signupcheck";
import { randomToken, sha256Hex } from "../crypto";
import { leadsCsv, listLeads } from "../export";
import { ALERT_NAME, HEARTBEAT_EVERY, openAlerts, sendTestAlert } from "../alerts";
import { checkTestLead, getDelivery, MIN_SECRET_LENGTH, recentDeliveries, sendTestLead, webhookConfig, type DeliveryRow } from "../leadwebhook";
import { parseKeywords } from "../match";
import type { Media } from "../meta/client";
import { OWN_ACCOUNTS_MAX, ownAccounts, saveOwnAccounts, usernameFrom } from "../own";
import { ownDeviceUrl } from "../owndevice";
import { pollEvery, recentMedia } from "../pipeline/poll";
import { MISSING_PERMISSION, readMediaStats } from "../insights";
import { missedComments, timeLeft, type MissedComment } from "../missed";
import { peopleCounts, refusedPeople, refusedSends, type RefusedPeople, type RefusedSend } from "../refused";
import { BUSY_PERCENT, currentUsage, paused } from "../throttle";
import { attachUntakenPost, dismissUntakenPost, untakenPosts, type UntakenPost } from "../nextpost";
import { deleteSettings, saveSettings, shortcutKeywords, type Settings } from "../settings";
import { CHART_DAYS, campaignRecent, campaignTotals, deletePerson, failuresSince, findPersonByUsername, listActivity, storedAboutPeople, type ActivityRow, type CampaignRecent } from "../stats";
import { copyField, fmtCount, fmtDate, fmtTime, html, page, pageHead, plural, raw, redirect, section, type Html } from "./html";
import { DAY, HOUR, isTimeZone, MINUTE, timeZoneOf } from "../time";

/** Which post a campaign watches, in a few words. */
export function postWords(c: Campaign): string {
  if (c.mediaId) return c.mediaLabel || `게시물 ${c.mediaId}`;
  return c.nextPostAfter !== null ? "다음에 올릴 게시물 (기다리는 중)" : "모든 게시물";
}

/** A campaign's name without the "(SF-14)" the API's default name ends with, where the id is shown right beside it. */
export function titleBeside(c: Pick<Campaign, "name" | "videoId">): string {
  const suffix = ` (${c.videoId})`;
  return c.videoId && c.name.endsWith(suffix) && c.name.length > suffix.length ? c.name.slice(0, -suffix.length) : c.name;
}

/**
 * What stands beside a campaign's name: its video id; for a Trial Reel a "Trial" mark, with the video it copies;
 * and for a video that has trial copies, those. A video id links to its campaign when exactly one has it.
 */
export function videoMarks(c: Campaign, all: Campaign[]): Html {
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const link = (to: Campaign, words: string) => html`<a href="/dashboard/campaigns/${to.id}" title="${to.name}">${words}</a>`;
  const originals = c.trialOf ? all.filter((o) => o.id !== c.id && !o.trial && same(o.videoId, c.trialOf)) : [];
  const original = originals.length === 1 ? originals[0]! : null;
  const copies = !c.trial && c.videoId ? all.filter((t) => t.trial && same(t.trialOf, c.videoId)).sort((a, b) => a.id - b.id) : [];
  return html`${c.trial
    ? html` <span class="pill trial">${c.trialOf ? html`${original ? link(original, c.trialOf) : c.trialOf}의 체험판` : "체험판"}</span>`
    : ""}${copies.length
    ? html` <span class="pill trial">체험판: ${copies.map((t, i) => html`${i ? ", " : ""}${link(t, t.videoId || t.name)}`)}</span>`
    : ""}`;
}

/**
 * What a campaign answers, in a few plain words: "Comment SKILLS on Claude skills pack reel",
 * with its other spellings on hover, and the email ask only when there is one.
 */
export function askLine(c: Campaign): Html {
  const email = c.emailMode === "optional" ? ", 이후 이메일 요청" : c.emailMode === "first" ? ", 이메일 먼저 요청" : "";
  if (c.anyComment || !c.keywords.length) return html`${postWords(c)}의 모든 댓글${email}`;
  const [first, ...more] = c.keywords;
  const others = more.length
    ? html` <span title="함께 응답: ${more.join(", ")}">(+${plural(more.length, "spelling")})</span>`
    : "";
  return html`${postWords(c)}에 <b>${first}</b>${others} 댓글${email}`;
}

/** Whether a campaign answers the shortcut keywords from Settings, in a sentence, or nothing when none are set. */
export function shortcutNote(c: Campaign, shortcuts: string[]): Html {
  if (!shortcuts.length || c.anyComment) return html``;
  const link = html`<a href="/dashboard/settings#shortcuts">단축 키워드</a>`;
  return answersShortcuts(c)
    ? html`${link}에도 응답: ${shortcuts.join(", ")}.`
    : html`${link}(${shortcuts.join(", ")})는 모든 게시물 캠페인에는 적용되지 않아요.`;
}

export function healthBanner(ctx: Ctx): Html {
  const s = ctx.settings;
  const notes: Html[] = [];
  if (!s.access_token || !s.ig_user_id) notes.push(html`아직 인스타그램이 연결되지 않았어요. <a href="/setup">설정 체크리스트</a>를 마무리하세요.`);
  if (s.token_problem) notes.push(html`${s.token_problem} <a href="/setup">설정 열기</a>.`);
  const [at, problem] = (s.last_webhook_problem ?? "").split("|");
  if (problem && Number(at) > Number(s.last_webhook_at ?? 0)) notes.push(html`Meta에서 온 웹훅이 거부됐어요: ${problem}. <a href="/setup">설정</a>에서 앱 시크릿을 확인하세요.`);
  if (!notes.length) return html``;
  return html`<div class="card notice">${notes.map((n) => html`<p>${n}</p>`)}</div>`;
}

/** A problem the Cron saved as "at|detail": what failed, then when and Meta's words in grey. */
function cronProblem(saved: string | undefined, what: string, tz: string): NeedsItem | null {
  const [at, detail] = (saved ?? "").split("|");
  return detail ? { what: html`${what} 실패`, when: html`${fmtTime(Number(at), tz)}: ${detail}` } : null;
}

/** A line under Needs you: the thing first, then its deadline or detail in grey. */
interface NeedsItem {
  what: Html;
  when?: Html | string;
}

/** How close Meta's rate limit is, when near it. A pause after a refusal is the first line of "Needs you" instead. */
function metaLoadLine(ctx: Ctx): Html | string {
  const now = ctx.now();
  if (paused(ctx.load, now)) return "";
  const usage = currentUsage(ctx.load, now);
  if (usage && usage.percent >= BUSY_PERCENT) {
    // A status, not a to-do: the readings per limit are on hover.
    return html`<p class="small status-note" title="Meta 측정값: ${usage.detail}"><span class="dot warn" aria-hidden="true"></span>인스타그램 한도가 ${Math.round(usage.percent)}%예요. 놓친 댓글 확인을 덜 자주 하고, DM은 계속 우선 보내요.</p>`;
  }
  return "";
}

/** A deadline in the short form: "6 d left", "14 h left", "25 min left". */
export function leftShort(ms: number): string {
  if (ms >= DAY) return `${Math.floor(ms / DAY)}일 남음`;
  if (ms >= HOUR) return `${Math.floor(ms / HOUR)}시간 남음`;
  return `${Math.max(1, Math.floor(ms / MINUTE))}분 남음`;
}

/** The soonest deadline among these still inside Meta's window, or nothing when none is. */
function leftWords(list: RefusedSend[]): string {
  const left = Math.min(...list.filter((r) => r.left > 0).map((r) => r.left));
  return Number.isFinite(left) ? leftShort(left) : "";
}

/** What Meta refused in the last 24 hours, for diagnosis: attempts, its code, and what became of the people. */
export interface RefusalHealth {
  attempts: number;
  /** Meta's most frequent error code among them, when the log has one. */
  code: number | null;
  people: RefusedPeople;
  /** Other failures in the log (follow checks, the lead webhook), public replies left out. */
  other: number;
}

async function refusalHealth(ctx: Ctx, campaignIds: number[], refused: Map<number, RefusedSend[]>): Promise<RefusalHealth> {
  const since = ctx.now() - DAY;
  const { results } = await ctx.db
    .prepare("SELECT detail FROM activity WHERE outcome = 'failed' AND kind IN ('private_reply', 'message') AND at > ?")
    .bind(since)
    .all<{ detail: string | null }>();
  const codes = new Map<number, number>();
  for (const r of results) {
    const code = Number(/\bcode (\d+)/.exec(r.detail ?? "")?.[1]);
    if (Number.isFinite(code) && code > 0) codes.set(code, (codes.get(code) ?? 0) + 1);
  }
  const code = [...codes].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  const people: RefusedPeople = { people: 0, recovered: 0, answeredByHand: 0, waiting: 0, unreached: 0 };
  for (const p of (await refusedPeople(ctx, campaignIds, refused, since)).values()) {
    for (const k of Object.keys(people) as Array<keyof RefusedPeople>) people[k] += p[k];
  }
  return { attempts: results.length, code, people, other: Math.max(0, (await failuresSince(ctx, since)) - results.length) };
}

/** Meta's error codes OwnChats can name. */
const CODE_WORDS: Record<number, string> = { 4: "앱 호출 한도", 17: "사용자 호출 한도", 32: "페이지 호출 한도", 613: "호출 한도", 80002: "계정 호출 한도", 2: "장애", 1: "장애" };

/**
 * What Meta refused over the last 24 hours, as history rather than a to-do: one short line on what
 * became of the people, linking to the log, with the attempts and Meta's error code on hover.
 * People still waiting are listed under Needs you, with links, so here they are only counted.
 */
function refusalLine(h: RefusalHealth): Html | string {
  const lines: Html[] = [];
  if (h.attempts) {
    const p = h.people;
    const why = h.code !== null ? `, 대부분 코드 ${h.code}${CODE_WORDS[h.code] ? ` (${CODE_WORDS[h.code]})` : ""}` : "";
    const fates = [
      p.recovered ? `${plural(p.recovered, "person", "people")} 재시도로 받음` : "",
      p.answeredByHand ? `${p.answeredByHand}명 직접 답장함` : "",
      p.waiting ? `${p.waiting}명 아직 기다리는 중` : "",
      p.unreached ? `${p.unreached}명 닿지 못함` : "",
    ].filter(Boolean);
    const detail = `최근 24시간 동안 ${plural(h.attempts, "DM attempt")} 거부됨${why}${fates.length ? `: ${fates.join(", ")}` : ""}.`;
    const open = p.waiting + p.unreached;
    const what = !p.people
      ? `최근 24시간 동안 인스타그램이 ${plural(h.attempts, "DM attempt")}을 거부함`
      : `최근 24시간 인스타그램 한도: ${plural(p.people, "person", "people")} 영향, ${open ? [p.waiting ? `${p.waiting}명 아직 기다리는 중` : "", p.unreached ? `${p.unreached}명 닿지 못함` : ""].filter(Boolean).join(", ") : "모두 답변됨"}`;
    lines.push(html`<a href="/dashboard/activity?show=failed" title="${detail}">${what}</a>`);
  }
  if (h.other) lines.push(html`최근 24시간 동안 <a href="/dashboard/activity?show=failed">${plural(h.other, "other failure")}</a>`);
  return lines.length ? html`<p class="muted small status-note">${lines.map((x, i) => (i ? html`. ${x}` : x))}.</p>` : "";
}

/** Meta's rate limit was reached: until when, with who waits and when the next try is on hover. */
function rateLimitLine(ctx: Ctx, refused: Map<number, RefusedSend[]>, tz: string): NeedsItem {
  const waiting = [...refused.values()].flat();
  const next = Math.min(...waiting.flatMap((r) => (r.nextAt !== null ? [r.nextAt] : [])));
  const until = fmtTime(ctx.load.pausedUntil, tz, ctx.now());
  const who = waiting.length
    ? `Meta가 거부한 DM을 ${plural(waiting.length, "person is", "people are")} 기다리고 있어요. ${Number.isFinite(next)
        ? `${next > ctx.load.pausedUntil + MINUTE ? `${fmtTime(next, tz, ctx.now())}부터 다시 시도해요.` : "일시정지가 끝나면 다시 시도해요."} 더 빨리 보내려면 해당 캠페인을 여세요.`
        : "재시도를 멈췄어요. 해당 캠페인에서 직접 보내세요."}`
    : "기다리는 사람은 없어요. 새 DM은 계속 우선 발송돼요.";
  return {
    what: html`<span class="warn" title="${until}까지 백그라운드 확인을 멈춰요. ${who}">인스타그램 호출 한도 도달</span>`,
    when: `${until}까지 일시정지${waiting.length ? `, ${plural(waiting.length, "person", "people")} 대기 중` : ""}`,
  };
}

/** What the owner should look at, most urgent first: each line says what, links to where to act, and the deadline in grey. */
function needsYou(ctx: Ctx, campaigns: Campaign[], missed: Map<number, MissedComment[]>, refused: Map<number, RefusedSend[]>, tz: string): NeedsItem[] {
  const s = ctx.settings;
  const items: Array<NeedsItem | null> = [];
  // While Meta refuses, one line says so with everyone waiting, above the per-campaign lines that link to them.
  if (paused(ctx.load, ctx.now())) items.push(rateLimitLine(ctx, refused, tz));
  // People who asked and got nothing yet come first: their window runs out. Only people still waiting: anyone answered, by OwnChats or by hand, has left the list.
  for (const c of campaigns) {
    const list = refused.get(c.id);
    if (!list?.length) continue;
    const tapped = list.filter((r) => r.type === "message").length;
    const firstDm = list.filter((r) => r.type === "comment").length;
    const detail = [tapped ? `${plural(tapped, "person", "people")} 버튼을 눌렀지만 못 받음` : "", firstDm ? `${plural(firstDm, "person", "people")} 첫 DM을 못 받음` : ""].filter(Boolean).join("; ");
    items.push({
      what: html`<a href="/dashboard/campaigns/${c.id}#to-check" title="${detail}">${titleBeside(c)}에서 ${plural(list.length, "person", "people")} 대기 중</a>`,
      when: leftWords(list),
    });
  }
  // Each problem is cleared by the next good run, and those runs only happen with work to do.
  if (campaigns.some((c) => c.active && c.nextPostAfter === null)) items.push(cronProblem(s.last_poll_problem, "놓친 댓글 확인", tz));
  if (campaigns.some((c) => c.nextPostAfter !== null)) items.push(cronProblem(s.next_post_problem, "다음 게시물 찾기", tz));
  // Each such post is an entry in the list below, where its choices are; this only points there.
  const untaken = untakenPosts(ctx, campaigns);
  if (untaken.length) {
    items.push({ what: html`<a href="#no-campaign">캠페인 없는 게시물 ${untaken.length}개</a>`, when: `어떤 용도인지 알려 주세요` });
  }
  const toCheck = campaigns.flatMap((c) => {
    const list = missed.get(c.id);
    return list?.length ? [{ c, n: list.length, left: Math.min(...list.map((m) => m.left)) }] : [];
  });
  for (const { c, n, left } of toCheck.sort((a, b) => a.left - b.left)) {
    items.push({ what: html`<a href="/dashboard/campaigns/${c.id}#to-check">${titleBeside(c)}에서 확인할 ${plural(n, "comment")}</a>`, when: leftShort(left) });
  }
  return items.filter((i): i is NeedsItem => i !== null);
}

/** Says the state and changes it. The form sends the state wanted, so a double click or an old tab can't flip it back. */
export function campaignSwitch(c: Campaign, calls: number | null = null, show: Show = "all", from: "list" | "campaign" = "list"): Html {
  const saves = calls === null ? "" : ` 끄면 ${callsWords(calls)}이 줄고, 꺼진 동안 달린 댓글`;
  const ask = `${c.name} 캠페인을 끌까요?${saves || " 꺼진 동안 달린 댓글"}에는 DM이 가지 않아요.`;
  return html`<form class="switch-form" method="post" action="/dashboard/campaigns/${c.id}/switch"${c.active ? html` data-ask="${ask}" onsubmit="return confirm(this.dataset.ask)"` : ""}>
    <input type="hidden" name="active" value="${c.active ? "off" : "on"}">${show !== "all" ? html`<input type="hidden" name="show" value="${show}">` : ""}${from === "campaign" ? html`<input type="hidden" name="from" value="campaign">` : ""}<button class="switch${c.active ? " on" : ""}" role="switch" aria-checked="${c.active ? "true" : "false"}" title="${c.active ? `켜짐${calls === null ? "" : `, ${callsWords(calls)} 사용`}. 누르면 꺼져요.` : "꺼짐. 누르면 켜져요."}">${c.active ? "켜짐" : "꺼짐"}</button></form>`;
}

/** What a switch just did, next to the campaign it changed. */
export function switchedNote(c: Campaign): Html {
  return html`<p class="small ${c.active ? "ok" : "warn"}" role="status">${c.active ? "켜졌어요. 지금부터 새 댓글에 응답해요." : "꺼졌어요. 다시 켤 때까지 새 댓글에 DM이 가지 않아요."}</p>`;
}

/** "Not for a campaign" on a flagged post: stop flagging it. */
export async function dismissPostForm(ctx: Ctx, request: Request): Promise<Response> {
  await dismissUntakenPost(ctx, String((await request.formData()).get("media_id") ?? ""));
  return redirect("/dashboard");
}

/** "Attach" on a post with no campaign: the chosen waiting campaign takes it. */
export async function attachPostForm(ctx: Ctx, request: Request): Promise<Response> {
  const form = await request.formData();
  const campaignId = String(form.get("campaign_id") ?? "");
  await attachUntakenPost(ctx, String(form.get("media_id") ?? ""), /^\d{1,10}$/.test(campaignId) ? Number(campaignId) : NaN);
  return redirect("/dashboard");
}

/**
 * A recent post no campaign has, shown in the list with the campaigns: what it is, and its
 * two choices side by side. Attach offers only the campaigns that were waiting when it went up.
 */
function untakenEntry({ post, waiting }: UntakenPost, now: number, tz: string): Html {
  const asks = waiting.map((c) => (c.anyComment ? `${c.name} (모든 댓글)` : `${c.name} (댓글 ${c.keywords[0] ?? ""})`));
  const why = "지금까지 달린 댓글에도 DM이 가요";
  return html`<li class="u-row untaken" id="post-${post.id}">
    <span class="u-thumb" aria-hidden="true">${post.thumbnailUrl ? html`<img src="${post.thumbnailUrl}" alt="" loading="lazy" onerror="this.remove()">` : ""}</span>
    <div class="u-t">
      <b>${postLabel(post)}</b>
      <span class="u-st" title="${fmtTime(post.timestamp, tz, now)}">게시 ${post.permalink ? html`<a href="${post.permalink}" rel="noopener noreferrer" target="_blank">${ageWords(post.timestamp, now)}</a>` : ageWords(post.timestamp, now)}, 캠페인 없음</span>
      <div class="row choices">
        <form method="post" action="/dashboard/posts/attach" class="row">
          <input type="hidden" name="media_id" value="${post.id}">
          ${waiting.length > 1
            ? html`<select name="campaign_id" aria-label="캠페인">${waiting.map((c, i) => html`<option value="${c.id}">${asks[i]}</option>`)}</select><button title="${why}">연결</button>`
            : html`<input type="hidden" name="campaign_id" value="${waiting[0]!.id}"><button title="${why}">${asks[0]}에 연결</button>`}
        </form>
        <form method="post" action="/dashboard/posts/dismiss"><input type="hidden" name="media_id" value="${post.id}"><button>캠페인용 아님</button></form>
      </div>
    </div></li>`;
}

export async function switchCampaign(ctx: Ctx, request: Request, id: number): Promise<Response> {
  const form = await request.formData();
  const wanted = String(form.get("active") ?? "");
  const show = showFrom(String(form.get("show") ?? ""));
  const filter = show === "all" ? "" : `show=${show}&`;
  // A switch on the campaign's own page stays there.
  const own = form.get("from") === "campaign" ? `/dashboard/campaigns/${id}` : null;
  if (wanted !== "on" && wanted !== "off") return redirect(own ?? `/dashboard${filter ? `?${filter.slice(0, -1)}` : ""}`);
  await setCampaignActive(ctx.db, id, wanted === "on", ctx.now());
  if (own) return redirect(`${own}?switched=1`);
  // Back to the same row, in the same filter, which says what changed; the page's script puts the scroll back where it was.
  return redirect(`/dashboard?${filter}switched=${id}#c-${id}`);
}

/** An age in the short form the owner's other apps use: "just now", "25 min ago", "3 h ago", "2 d ago". */
export function ageWords(ms: number, now: number): string {
  const d = Math.max(0, now - ms);
  if (d < MINUTE) return "방금";
  if (d < HOUR) return `${Math.floor(d / MINUTE)}분 전`;
  if (d < DAY) return `${Math.floor(d / HOUR)}시간 전`;
  return `${Math.floor(d / DAY)}일 전`;
}

/** A count as the list shows it: in full up to 9,999, then 12K and 1.2M. */
export function compact(n: number): string {
  if (n < 10_000) return fmtCount(n);
  if (n < 1_000_000) return n < 100_000 ? `${(n / 10_000).toFixed(1).replace(/\.0$/, "")}만` : `${Math.round(n / 10_000)}만`;
  return `${Math.round(n / 10_000)}만`;
}

/** The list's order: newest post first, whether the campaign is on or off, so a switch never moves a row. */
export function campaignOrder(campaigns: Campaign[], postedAt: (c: Campaign) => number | null): Campaign[] {
  // A campaign waiting for the next post is for the newest post of all; one on all posts dates from its start.
  const key = (c: Campaign) => (c.nextPostAfter !== null ? Infinity : postedAt(c) ?? c.createdAt);
  return [...campaigns].sort((a, b) => key(b) - key(a) || b.createdAt - a.createdAt || b.id - a.id);
}

/** Which campaigns the list shows. "quiet": on, but no matching comment in the last 7 days. */
export type Show = "all" | "on" | "off" | "quiet";
const SHOWS: Show[] = ["all", "on", "off", "quiet"];
const SHOW_LABEL: Record<Show, string> = { all: "전체", on: "켜짐", off: "꺼짐", quiet: "7일간 조용함" };
export function showFrom(value: string | null): Show {
  return SHOWS.includes(value as Show) ? (value as Show) : "all";
}

/** A campaign counts as quiet once it has gone this long without a matching comment. */
const QUIET_AFTER = 7 * DAY;

/**
 * Days since a campaign that is on last matched a comment, once that is a week or more;
 * null otherwise. A campaign still waiting for its post is not quiet, it has no post yet.
 */
export function quietDays(c: Campaign, recent: CampaignRecent | undefined, now: number): number | null {
  if (!c.active || c.nextPostAfter !== null) return null;
  const since = recent?.lastComment?.at ?? c.createdAt;
  return now - since >= QUIET_AFTER ? Math.floor((now - since) / DAY) : null;
}

/**
 * The Meta calls an hour a campaign that is on costs, and turning it off saves: its post's
 * comment checks (pollEvery), every 15 minutes while the post is new. Its post's numbers are
 * read whether or not a campaign watches it, so they don't count. Null for a campaign on
 * all posts or waiting for one, which watches no single post.
 */
export function campaignCalls(c: Campaign, postedAt: number | null, now: number): number | null {
  if (!c.mediaId || c.nextPostAfter !== null) return null;
  return HOUR / Math.max(pollEvery(postedAt, now), MINUTE);
}

/** A day in plain words, in the owner's zone: "today", "yesterday", "3 days ago", then "Nov 2" (with the year when it isn't this one). */
export function dayWords(ms: number, now: number, tz: string): string {
  const day = fmtDate(ms, tz);
  if (day === fmtDate(now, tz)) return "오늘";
  if (day === fmtDate(now - DAY, tz)) return "어제";
  // Whole days between the two dates, so a campaign from 11 pm three days ago reads "3 days ago".
  const days = Math.round((Date.parse(fmtDate(now, tz)) - Date.parse(day)) / DAY);
  if (days > 1 && days < 7) return `${days}일 전`;
  const sameYear = day.slice(0, 4) === fmtDate(now, tz).slice(0, 4);
  return new Intl.DateTimeFormat("ko-KR", { timeZone: tz, month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) }).format(ms);
}

/** "about 1 Meta call an hour", "about 4 Meta calls an hour", "1 Meta call every 3 hours". */
export function callsWords(perHour: number): string {
  if (perHour < 1) return `${Math.round(1 / perHour)}시간마다 Meta 호출 1회`;
  const n = Math.round(perHour);
  return `시간당 Meta 호출 약 ${n}회`;
}

/**
 * First DMs per day over the last 14 days, as small bars the way the owner's other apps draw them:
 * grey, the newest day in ink, on the right. Only the last `live` days are drawn, so a new campaign
 * doesn't read as two weeks of zeros.
 * Nothing is drawn while there is a single day, since one bar says nothing.
 */
export function dmChart(days: number[], live = days.length): Html {
  const shown = days.slice(days.length - Math.max(1, Math.min(live, days.length)));
  if (shown.length < 2) return html``;
  const max = Math.max(1, ...shown);
  const total = shown.reduce((a, b) => a + b, 0);
  const span = shown.length === days.length ? `최근 ${days.length}일` : `${shown.length}일 전 시작 이후`;
  const label = `하루 첫 DM 수, ${span}: ${shown.join(", ")} (총 ${total})`;
  const bars = shown.map((n, i) => {
    const h = Math.max(2, Math.round((n / max) * 24));
    return html`<rect x="${i * 6}" y="${24 - h}" width="4" height="${h}" rx="1"${i === shown.length - 1 ? html` class="now"` : ""}></rect>`;
  });
  const w = shown.length * 6 - 2;
  return html`<svg class="dm-chart" viewBox="0 0 ${w} 24" width="${w}" height="24" role="img" aria-label="${label}"><title>${label}</title>${bars}</svg>`;
}

/** How many of the chart's 24-hour buckets, counted back from now, end after the campaign could first DM. */
export function liveDays(start: number, now: number): number {
  return Math.min(CHART_DAYS, Math.max(1, Math.floor((now - start) / DAY) + 1));
}

/**
 * A campaign's facts, a label and its value on each line: what the owner needs to decide whether it
 * is still worth having on. Ages are short ("3 d ago"), with the exact time on hover.
 */
export function campaignFacts(
  c: Campaign,
  o: { postedAt: number | null; recent: CampaignRecent | undefined; now: number; tz: string; caption: string; permalink?: string; shortcuts?: Html },
): Html {
  const { postedAt, recent, now, tz } = o;
  const last = recent?.lastComment;
  const text = last?.text ? (last.text.length > 60 ? `${last.text.slice(0, 57).trimEnd()}...` : last.text) : "";
  const week = recent?.dmsLastWeek ?? 0;
  const row = (label: string, value: Html | string, id?: string) => html`<div${id ? html` id="${id}"` : ""}><dt>${label}</dt><dd>${value}</dd></div>`;
  return html`<dl class="u-card u-facts">
    ${row("게시물", html`<span class="u-wrap">${o.caption}</span>${o.permalink ? html` <a class="u-nw" href="${o.permalink}" rel="noopener noreferrer" target="_blank">인스타그램에서 열기</a>` : ""}`)}
    ${postedAt ? row("게시", html`<span title="${fmtTime(postedAt, tz, now)}">${ageWords(postedAt, now)}</span>`) : ""}
    ${row("시작", html`<span title="시작 ${fmtTime(c.createdAt, tz, now)}">${dayWords(c.createdAt, now, tz)}</span>`)}
    ${row("마지막 댓글", last
      ? html`<span title="${fmtTime(last.at, tz, now)}">${ageWords(last.at, now)}</span>${text ? html` <span class="muted">"${text}"</span>` : ""}`
      : now - c.createdAt > KEPT_COMMENTS ? "30일간 없음" : "아직 없음")}
    ${row("DM, 7일", html`<span class="dms"><b>${fmtCount(week)}</b>${dmChart(recent?.dmsByDay ?? new Array<number>(CHART_DAYS).fill(0), liveDays(Math.max(c.createdAt, postedAt ?? 0), now))}</span>`)}
    ${o.shortcuts?.value ? row("단축 키워드", o.shortcuts, "shortcuts") : ""}
  </dl>`;
}

/** How long comments are kept, so "no matching comment" can say over what period. */
const KEPT_COMMENTS = 30 * DAY;

/** Drops "switched" from the address, so a reload doesn't confirm the switch again. */
export const DROP_SWITCHED = `try{const u=new URL(location.href);if(u.searchParams.has('switched')){u.searchParams.delete('switched');history.replaceState(null,'',u.pathname+u.search+u.hash)}}catch(_){}`;

/** Keeps the scroll where it was across a switch, so the row stays under the pointer, and drops "switched" from the address. */
const KEEP_SCROLL = `document.addEventListener('submit',e=>{if(!e.defaultPrevented&&e.target.matches('form.switch-form')){try{sessionStorage.setItem('ownchats-y',String(scrollY))}catch(_){}}});
try{const y=sessionStorage.getItem('ownchats-y');if(y!==null){sessionStorage.removeItem('ownchats-y');addEventListener('load',()=>scrollTo(0,Number(y)));}}catch(_){}
${DROP_SWITCHED}`;

/**
 * GET /dashboard/campaigns/find?video=<id> or ?guide=<slug>, for the owner's other apps to link to a
 * campaign without knowing its number. One match opens it; several or none open the list narrowed to them.
 */
export async function findCampaignPage(ctx: Ctx, url: URL): Promise<Response> {
  const query = findQuery(url.searchParams);
  if (!query) return redirect("/dashboard");
  const found = findCampaigns(await listCampaigns(ctx.db), query, ctx.env.APP_SWITCHER);
  if (found.length === 1) return redirect(`/dashboard/campaigns/${found[0]!.id}`);
  const [key, value] = "video" in query ? ["video", query.video] : ["guide", query.guide];
  return redirect(`/dashboard?${key}=${encodeURIComponent(value)}#campaigns`);
}

/** The line over a narrowed list: what was looked for, how many matched, and the way back to all. */
function foundLine(query: FindQuery, n: number): Html {
  const what = "video" in query ? html`<span class="u-id">${query.video}</span>` : html`가이드 ${query.guide}`;
  return html`<p class="u-quiet">${n ? html`${what}: ${plural(n, "campaign")}` : html`${what}에 해당하는 캠페인 없음`} · <a href="/dashboard">전체 보기</a></p>`;
}

export async function dashboardHome(ctx: Ctx, switched: string | null = null, showParam: string | null = null, find: FindQuery | null = null): Promise<Response> {
  const show = find ? "all" : showFrom(showParam);
  const all = await listCampaigns(ctx.db);
  const stats = await readMediaStats(ctx, all.flatMap((c) => (c.mediaId ? [c.mediaId] : [])));
  const postedAt = (c: Campaign) => (c.mediaId ? stats.get(c.mediaId)?.postedAt ?? null : null);
  // Sorted here only: listCampaigns keeps id order, which DM keyword matching relies on.
  const campaigns = campaignOrder(all, postedAt);
  const on = campaigns.filter((c) => c.active);
  const totals = await campaignTotals(ctx);
  const counts = totals.counts;
  const recent = await campaignRecent(ctx);
  const missed = await missedComments(ctx, on);
  const refused = await refusedSends(ctx, campaigns.map((c) => c.id));
  const health = await refusalHealth(ctx, campaigns.map((c) => c.id), refused);
  const people = await peopleCounts(ctx, campaigns.map((c) => c.id), refused, totals.people);
  const noPermission = on.some((c) => c.mediaId && stats.get(c.mediaId)?.problem === MISSING_PERMISSION);
  const s = ctx.settings;
  const tz = timeZoneOf(s);
  const clicksOn = trackingBase(ctx) !== null;
  const banner = healthBanner(ctx);
  const items = needsYou(ctx, campaigns, missed, refused, tz);
  const untaken = untakenPosts(ctx, campaigns);

  const now = ctx.now();
  const matches: Record<Show, (c: Campaign) => boolean> = {
    all: () => true,
    on: (c) => c.active,
    off: (c) => !c.active,
    quiet: (c) => quietDays(c, recent.get(c.id), now) !== null,
  };
  // The row just switched stays in view even when it no longer fits the filter, so the switch visibly did something.
  const found = find ? new Set(findCampaigns(campaigns, find, ctx.env.APP_SWITCHER).map((c) => c.id)) : null;
  const shown = found ? campaigns.filter((c) => found.has(c.id)) : campaigns.filter((c) => matches[show](c) || switched === String(c.id));
  const tabs = html`<nav class="u-tabs" aria-label="보기">${SHOWS.map((f) => {
    const n = campaigns.filter(matches[f]).length;
    const href = `/dashboard${f === "all" ? "" : `?show=${f}`}`;
    const cls = `u-tab${f === show ? " u-on" : ""}${n ? "" : " u-zero"}`;
    return f === show
      ? html`<a class="${cls}" aria-current="page" href="${href}">${SHOW_LABEL[f]} <span class="u-tc">${n}</span></a>`
      : html`<a class="${cls}" href="${href}">${SHOW_LABEL[f]} <span class="u-tc">${n}</span></a>`;
  })}</nav>`;

  /** One line, eight words at most: what the owner most needs to know about the campaign now. */
  const statusLine = (c: Campaign): Html => {
    const r = recent.get(c.id);
    const quiet = quietDays(c, r, now);
    const waitingOnYou = people.get(c.id)?.waitingOnYou ?? 0;
    if (!c.active) {
      return r?.offSince
        ? html`<span class="u-st" title="${fmtTime(r.offSince, tz, ctx.now())}에 꺼짐">${dayWords(r.offSince, now, tz)}부터 꺼짐</span>`
        : html`<span class="u-st">꺼짐</span>`;
    }
    if (waitingOnYou) return html`<span class="u-st u-warn">${plural(waitingOnYou, "person", "people")} 확인 대기 중</span>`;
    if (c.nextPostAfter !== null) return html`<span class="u-st">다음 게시물 기다리는 중</span>`;
    if (quiet !== null) return html`<span class="u-st u-warn">${quiet >= 30 && !r?.lastComment ? "30일 이상" : plural(quiet, "day")} 동안 댓글 없음</span>`;
    if (r?.lastComment) return html`<span class="u-st">마지막 댓글 ${ageWords(r.lastComment.at, now)}</span>`;
    const at = postedAt(c);
    if (at) return html`<span class="u-st">${ageWords(at, now)} 게시, 아직 댓글 없음</span>`;
    return html`<span class="u-st">${c.mediaId ? "아직 댓글 없음" : "모든 게시물, 아직 댓글 없음"}</span>`;
  };

  /** The six counters, compact, only once the campaign has any. */
  const countsLine = (c: Campaign): Html | string => {
    const n = counts.get(c.id);
    const p = people.get(c.id);
    const answered = (p?.answeredAutomatically ?? 0) + (p?.answeredByHand ?? 0);
    const all: Array<[number, string, boolean, string?]> = [
      [p?.asked ?? 0, "요청", true],
      [answered, "응답", true, p?.answeredByHand ? `자동 ${p.answeredAutomatically}, 직접 ${p.answeredByHand}` : undefined],
      [p?.tapped ?? 0, "버튼 누름", !!c.openingButton],
      [n?.linksSent ?? 0, "링크 받음", true],
      [n?.clicks ?? 0, "클릭", clicksOn || !!n?.clicks],
      [n?.emails ?? 0, "이메일 남김", c.emailMode !== "none" || !!n?.emails],
    ];
    const shown = all.filter(([, , on]) => on);
    if (!shown.some(([v]) => v > 0)) return "";
    return html`<span class="u-counts">${shown.map(([v, label, , tip]) => html`<span${tip ? html` title="${tip}"` : ""}><b>${compact(v)}</b> ${label}</span>`)}</span>`;
  };

  const row = (c: Campaign) => {
    // Instagram's cover image for the post: the Reel's first frame unless another cover was chosen. Kept fresh by the hourly post list.
    const cover = c.mediaId ? stats.get(c.mediaId)?.thumbnailUrl : null;
    const toCheck = missed.get(c.id)?.length ?? 0;
    return html`<li class="u-row u-open campaign${c.active ? "" : " u-off"}" id="c-${c.id}">
      ${c.mediaId
        ? html`<span class="u-thumb cover" aria-hidden="true">${cover ? html`<img src="${cover}" alt="" loading="lazy" onerror="this.remove()">` : ""}</span>`
        : html`<span class="u-thumb u-none" aria-hidden="true"></span>`}
      <div class="u-t">
        <b>${c.videoId ? html`<span class="u-id">${c.videoId}</span>` : ""}<a class="u-rl" href="/dashboard/campaigns/${c.id}" title="시작 ${fmtTime(c.createdAt, tz, ctx.now())}">${titleBeside(c)}</a>${c.trial ? html`<span class="u-pill">체험판</span>${c.trialOf ? html` <span class="u-fact">${c.trialOf}의 체험판</span>` : ""}` : ""}${toCheck ? html`<a class="u-chk" href="/dashboard/campaigns/${c.id}#to-check">확인 ${toCheck}</a>` : ""}</b>
        ${statusLine(c)}
        ${countsLine(c)}
        ${switched === String(c.id) ? switchedNote(c) : ""}
      </div>
      ${campaignSwitch(c, c.active ? campaignCalls(c, postedAt(c), now) : null, show)}
    </li>`;
  };

  const connected = s.ig_username
    ? html`<span title="마지막 웹훅: ${fmtTime(Number(s.last_webhook_at), tz, ctx.now()) || "아직 없음"}. 마지막 놓친 댓글 확인: ${fmtTime(Number(s.last_poll_at), tz, ctx.now()) || "아직 없음"}.">인스타그램 @${s.ig_username} 계정에 연결됨.</span>${s.time_zone ? "" : html` 시간은 UTC 기준이에요: <a href="/dashboard/settings#time-zone">시간대 선택</a>.`}`
    : "";

  return page(
    "OwnChats",
    html`${banner}
      ${pageHead("캠페인", { fact: connected, buttons: html`<a class="button primary" href="/dashboard/campaigns/new">새 캠페인</a>` })}
      ${s.ig_username ? html`${metaLoadLine(ctx)}${refusalLine(health)}` : ""}
      ${noPermission ? html`<p class="warn small status-note">조회수를 보려면 <code>instagram_manage_insights</code> 권한이 필요해요. <a href="/setup#step-3">설정에서 추가</a>한 뒤 다시 연결하세요.</p>` : ""}
      ${items.length
        ? section("확인 필요", html`<ul class="u-card u-list">${items.map((i) => html`<li class="u-row"><span class="u-mk u-mk-yours" aria-hidden="true"><i></i></span><span class="u-t"><b>${i.what}</b>${i.when ? html`<span class="u-st">${i.when}</span>` : ""}</span></li>`)}</ul>`, { id: "needs-you", count: items.length })
        : s.ig_username && on.length && !banner.value
          ? html`<p class="u-quiet" id="needs-you">지금 확인할 일이 없어요.</p>`
          : ""}
      ${untaken.length ? section("캠페인 없는 게시물", html`<ul class="u-card u-list">${untaken.map((u) => untakenEntry(u, now, tz))}</ul>`, { id: "no-campaign", count: untaken.length }) : ""}
      ${campaigns.length === 0
        ? html`<p class="u-empty">아직 캠페인이 없어요.</p>`
        : html`<section class="u-sec" id="campaigns">${find ? foundLine(find, shown.length) : tabs}${shown.length
            ? html`<ul class="u-card u-list">${shown.map(row)}</ul>`
            : find
              ? ""
              : html`<p class="u-empty">${show === "quiet" ? "조용한 캠페인이 없어요." : `${SHOW_LABEL[show]} 상태인 캠페인이 없어요.`}</p>`}</section>`}
      <script>${raw(KEEP_SCROLL)}</script>`,
    { nav: "campaigns", apps: ctx.env.APP_SWITCHER },
  );
}

function mediaPicker(media: Media[], current: Campaign | null, tz: string, input?: CampaignInput): Html {
  const v = input ?? current;
  const selected = !v ? "all" : v.nextPostAfter !== null ? NEXT_POST : v.mediaId ?? "all";
  const options = [...media];
  if (selected !== "all" && selected !== NEXT_POST && !options.some((m) => m.id === selected)) {
    options.unshift({ id: selected, caption: input?.mediaLabel ?? current?.mediaLabel ?? "", permalink: "", timestamp: 0, mediaType: "" });
  }
  const waitingSince = current?.nextPostAfter ?? null;
  return html`<label>어떤 게시물?</label>
    <label class="inline"><input type="radio" name="media_id" value="all" ${selected === "all" ? "checked" : ""}> 모든 게시물 (앞으로 올릴 게시물 포함)</label>
    <label class="inline"><input type="radio" name="media_id" value="${NEXT_POST}" ${selected === NEXT_POST ? "checked" : ""} data-label="">
      <span>다음에 올릴 게시물 ${waitingSince !== null ? html`<span class="muted small">${fmtTime(waitingSince, tz)}부터 기다리는 중</span>` : ""}</span></label>
    ${options.map(
      (m) => html`<label class="inline u-postpick"><input type="radio" name="media_id" value="${m.id}" ${selected === m.id ? "checked" : ""} data-label="${postLabel(m)}">
        ${m.thumbnailUrl ? html`<img src="${m.thumbnailUrl}" alt="" width="40" height="40">` : ""}
        <span>${postLabel(m)} <span class="muted small">${m.timestamp ? fmtTime(m.timestamp, tz) : ""}</span></span></label>`,
    )}
    <input type="hidden" name="media_label" value="${input?.mediaLabel ?? current?.mediaLabel ?? ""}">
    <details class="u-fold"><summary>설명</summary><p class="hint">모든 게시물로 하면 다른 데 쓰지 않는 키워드를 쓰세요. 다음 게시물로 하면 올리기 전에 캠페인을 만들어 두세요. 게시 후 1분 안에, 저장 이후 처음 올린 게시물 중 캡션에 키워드를 요청하는 문구("Comment AGENTS" 또는 "댓글에 AGENTS")가 있는 게시물에 연결되고, 그 전에 달린 댓글에도 응답해요. 이미 올렸다면 목록에서 게시물을 고르세요.</p></details>
    <script>document.addEventListener('change',e=>{if(e.target.name==='media_id'){document.querySelector('[name=media_label]').value=e.target.dataset.label||''}})</script>`;
}

async function campaignForm(ctx: Ctx, current: Campaign | null, input?: CampaignInput, errors: string[] = [], flow: StartFlow = "link"): Promise<Response> {
  let media: Media[] = [];
  let mediaProblem = "";
  try {
    // Read fresh, so a post published a minute ago is listed and isn't mistaken for "the next post".
    media = await recentMedia(ctx, true);
  } catch (e) {
    mediaProblem = e instanceof Error ? e.message : String(e);
  }
  const v: CampaignInput = input ?? current ?? newCampaignDefaults(ctx.settings, flow);
  const s = ctx.settings;
  const shortcuts = shortcutKeywords(s);
  const action = current ? `/dashboard/campaigns/${current.id}` : "/dashboard/campaigns/new";
  const checked = (b: boolean) => (b ? "checked" : "");
  const mode = (m: EmailMode, label: string, hint: string) =>
    html`<label class="inline"><input type="radio" name="email_mode" value="${m}" ${checked(v.emailMode === m)}> <span><b>${label}</b> <span class="muted small">${hint}</span></span></label>`;
  const links = [...v.links, { label: "", url: "" }, { label: "", url: "" }, { label: "", url: "" }].slice(0, 3);
  return page(
    current ? `${current.name} 수정` : "새 캠페인",
    html`${pageHead(current ? `${titleBeside(current)} 수정` : "새 캠페인")}
      ${errors.length ? html`<div class="card errors"><ul>${errors.map((e) => html`<li>${e}</li>`)}</ul></div>` : ""}
      <details class="u-fold"><summary>메시지에 이름 넣기</summary><details class="u-fold"><summary>설명</summary><p class="hint">아래 메시지는 모두 직접 수정할 수 있어요. <code>{name}</code>을 쓰면 상대의 인스타그램 이름(Meta가 이름을 안 주면 사용자명)이, <code>{username}</code>을 쓰면 사용자명이 들어가요.</p></details></details>
      ${current || input
        ? ""
        : html`<div class="card"><h3>시작 방식</h3>
            ${(Object.keys(START_FLOWS) as StartFlow[]).map((f) => {
              const { label, hint } = START_FLOWS[f];
              return html`<p>${f === flow ? html`<b>${label}</b>` : html`<a href="/dashboard/campaigns/new?flow=${f}">${label}</a>`} <span class="muted small">${hint}</span></p>`;
            })}
          </div>`}
      <form method="post" action="${action}">
        <div class="card">
          <label for="name">이름</label><input id="name" name="name" type="text" value="${v.name}" placeholder="예: 굿즈 정보 모음" required>
          <label for="video_id">영상 ID (선택)</label><input id="video_id" name="video_id" type="text" value="${v.videoId}" maxlength="40" placeholder="SF-14">
          <details class="u-fold"><summary>설명</summary><p class="hint">이 캠페인이 쓰이는 영상에 직접 붙인 번호예요. <code>GET /api/campaigns</code>에서 <code>video_id</code>로 나가서, 다른 도구가 이름을 읽지 않고도 영상과 캠페인을 연결할 수 있어요.</p></details>
          <label class="inline"><input type="checkbox" name="trial" ${checked(v.trial)}> 체험판 릴스: 팔로워가 아닌 사람에게 먼저 보여 주는 테스트 게시물</label>
          <label for="trial_of">원본 영상 (선택)</label><input id="trial_of" name="trial_of" type="text" value="${v.trialOf}" maxlength="40" placeholder="SF-9">
          <details class="u-fold"><summary>설명</summary><p class="hint">이전 영상의 체험판이라면 그 영상의 ID를 적으세요. 인스타그램은 어떤 게시물이 체험판인지 알려 주지 않아서, 여기나 API로 적은 내용만 보여요.</p></details>
          <label for="keywords">키워드</label><input id="keywords" name="keywords" type="text" value="${v.keywords.join(", ")}" placeholder="AGENTS, AGENT">
          <details class="u-fold"><summary>설명</summary><p class="hint">다른 표기는 쉼표로 구분하세요. 대소문자는 무시하고 단어 전체가 맞아야 해요. AGENTS는 "agents!"와는 맞지만 "agentsmith"와는 안 맞아요. 띄어쓰기는 하이픈과도 맞아서 SET UP은 "set-up"과 맞지만 "setup"과는 안 맞아요.${shortcuts.length
            ? html` 게시물 하나나 다음 게시물 캠페인은 <a href="/dashboard/settings#shortcuts">단축 키워드</a>(${shortcuts.join(", ")})에도 응답하니 여기 따로 넣지 않아도 돼요.`
            : ""}</p></details>
          <label class="inline"><input type="checkbox" name="any_comment" ${checked(v.anyComment)}> 모든 댓글: 키워드와 상관없이 고른 게시물의 모든 댓글에 응답</label>
          ${mediaProblem ? html`<p class="warn small">게시물을 불러오지 못했어요: ${mediaProblem}</p>` : ""}
          ${mediaPicker(media, current, timeZoneOf(ctx.settings), input)}
        </div>
        <div class="card">
          <h3>댓글 아래 공개 답글</h3>
          <label for="public_replies">답글 문구 (한 줄에 하나)</label>
          <textarea id="public_replies" name="public_replies" rows="4">${v.publicReplies.join("\n")}</textarea>
          <details class="u-fold"><summary>설명</summary><p class="hint">매번 무작위로 하나를 고르고, 같은 문구가 연속으로 나가지 않아요. 댓글이 많은 게시물에 똑같은 답글을 반복하면 댓글 기능이 제한될 수 있어요. 비워 두면 공개 답글을 달지 않아요.</p></details>
        </div>
        <div class="card">
          <h3>첫 DM</h3>
          <label for="opening_text">메시지</label><textarea id="opening_text" name="opening_text">${v.openingText}</textarea>
          <label for="opening_button">버튼 문구</label><input id="opening_button" name="opening_button" type="text" value="${v.openingButton}" maxlength="20">
          <details class="u-fold"><summary>설명</summary><p class="hint">인스타그램은 상대가 답하기 전까지 댓글 하나당 DM 한 통만 허용해요. 버튼을 누르면 답한 것으로 쳐서 다음 메시지를 보낼 수 있어요. 버튼 문구를 비우면 다음 단계(링크나 이메일 질문)를 첫 DM으로 보내요.</p></details>
        </div>
        <div class="card">
          <h3>팔로우 확인</h3>
          ${gateConfig(ctx.settings).percent
            ? html`<p class="small">설정의 <a href="/dashboard/settings#follow-gate">팔로우 게이트</a>가 켜져 있어요. 위 버튼이 있는 DM에는 이 확인 대신 그게 적용돼요.</p>`
            : ""}
          <label class="inline"><input type="checkbox" name="follow_check" ${checked(v.followCheck)}> 링크를 받기 전에 팔로우를 요청</label>
          <p class="warn small">권장하지 않아요. Meta <a href="https://transparency.meta.com/policies/community-standards/spam/" rel="noopener noreferrer" target="_blank">스팸 정책</a>은 특정 콘텐츠를 받으려면 팔로우해야 한다고 요구하는 것을 허용하지 않아서 계정이 위험해질 수 있어요.</p>
          <details class="u-fold"><summary>설명</summary><p class="hint">버튼을 누르면 인스타그램에 팔로우 여부를 물어봐요. 팔로우 중이면 링크(또는 이메일 질문)가 가고, 아니면 아래 메시지와 함께 팔로우 후 누를 버튼이 가요. 눌렀는데도 팔로우가 아니면 두 번째 메시지가 가고, 그다음엔 어쨌든 링크를 보내요. 인스타그램이 응답하지 않으면 링크를 보내요. 위 버튼이 있어야 해요. 인스타그램은 상대가 버튼을 누르거나 메시지를 보낸 뒤에만 팔로우 여부를 알려 줘요.</p></details>
          <label for="follow_prompt">팔로우하지 않았을 때</label><textarea id="follow_prompt" name="follow_prompt">${v.followPrompt}</textarea>
          <label for="follow_reask">눌렀는데도 팔로우하지 않았을 때 (한 번만)</label><textarea id="follow_reask" name="follow_reask">${v.followReask}</textarea>
          <label for="follow_button">버튼 문구</label><input id="follow_button" name="follow_button" type="text" value="${v.followButton}" maxlength="20">
        </div>
        <div class="card">
          <h3>링크</h3>
          <label for="link_text">링크와 함께 보낼 메시지</label><textarea id="link_text" name="link_text">${v.linkText}</textarea>
          ${links.map(
            (l, i) => html`<div class="u-linkrow">
              <div><label for="link_url_${i}">${i === 0 ? "링크" : `링크 ${i + 1} (선택)`}</label>
                <input id="link_url_${i}" name="link_url_${i}" type="url" value="${l.url}" placeholder="https://" ${i === 0 ? "required" : ""}></div>
              <div><label for="link_label_${i}">버튼 문구</label>
                <input id="link_label_${i}" name="link_label_${i}" type="text" value="${l.label}" maxlength="20" placeholder="${i === 0 ? DEFAULTS.linkLabel : ""}"></div></div>`,
          )}
          <p class="hint">링크는 세 개까지예요. 버튼 문구가 있으면 메시지 아래 버튼으로 보이고, 모두 비우면 링크가 메시지 안에 들어가요.</p>
          <label for="link_title">첫 번째 링크의 내용 (선택)</label><input id="link_title" name="link_title" type="text" value="${v.linkTitle}" maxlength="200" placeholder="예: 덕질 입문 가이드">
          <details class="u-fold"><summary>설명</summary><p class="hint">링크 대상의 제목이에요. 링크가 하나일 때 링크 메시지 아래 따로 한 줄로 보이고, 새 이메일마다 <a href="/dashboard/settings#webhook">리드 웹훅</a>에 <code>campaign.link_title</code>로, 링크는 <code>campaign.link</code>로 함께 보내져서 이메일에서 이름으로 전달할 수 있어요.</p></details>
        </div>
        <div class="card">
          <h3>이메일</h3>
          ${mode("none", "링크만", "이메일 요청 없음")}
          ${mode("optional", "링크 + 선택 이메일", "링크를 바로 보내고, 링크를 열면 이메일을 남겨 달라는 메시지를 보내요")}
          ${mode("first", "이메일 먼저", "이메일을 묻고 한 번 더 물은 뒤, 어쨌든 링크를 보내요")}
          <h3>링크 + 선택 이메일</h3>
          <label for="optional_prompt">이메일 요청 문구</label><textarea id="optional_prompt" name="optional_prompt">${v.optionalPrompt}</textarea>
          <details class="u-fold"><summary>설명</summary><p class="hint">무엇을 받게 되는지 적어 주세요. 버튼을 누른 지 24시간 안에 처음 링크를 열면 별도 메시지로 가요. 첫 DM에 버튼이 없거나 클릭 집계가 꺼져 있으면 링크 아래에 붙어요. 이메일이 아닌 답장은 그냥 두고 다시 묻지 않아요.</p></details>
          <label for="optional_thanks">이메일 저장 후 답장</label><textarea id="optional_thanks" name="optional_thanks">${v.optionalThanks}</textarea>
          <p class="hint">비워 두면 아무 말도 하지 않아요.</p>
          <label for="optional_thanks_button">그 답장 아래 버튼</label><input id="optional_thanks_button" name="optional_thanks_button" type="text" value="${v.optionalThanksButton}" maxlength="20" placeholder="${DEFAULTS.optionalThanksButton}">
          <p class="hint"><a href="/privacy">개인정보 페이지</a>를 열어요. 비워 두면 버튼이 없어요.</p>
          <h3>이메일 먼저</h3>
          <label for="email_prompt">질문</label><textarea id="email_prompt" name="email_prompt">${v.emailPrompt}</textarea>
          <p class="hint">무엇을 받게 되는지 적어 주세요.</p>
          <label for="email_reask">답이 이메일이 아닐 때 (한 번만)</label><textarea id="email_reask" name="email_reask">${v.emailReask}</textarea>
          <label for="email_thanks">이메일 저장 후 링크와 함께 보낼 메시지</label><textarea id="email_thanks" name="email_thanks">${v.emailThanks}</textarea>
          <p class="hint">비워 두면 위의 링크 메시지를 써요. 두 번째 답도 이메일이 아니면 링크 메시지와 함께 어쨌든 링크를 보내요.</p>
          <details class="u-fold"><summary>설명</summary><p class="hint">스팸 방지 법은 동의 문구에 받을 내용, 보내는 사람, 주소를 찾을 수 있는 곳, 수신 거부 가능 여부를 적도록 요구해요.
            기본 문구에는 받을 내용과 수신 거부 가능 여부가 들어 있어요. 이름이나 주소는 넣지 않아요.
            DM은 내 계정에서 가고, 감사 메시지의 버튼이 <a href="/privacy">개인정보 페이지</a>를 여는데, 거기에 이름과 주소가 보여요
            ${s.sender_name && s.sender_address ? "(설정에 저장된 값)" : html`(<a href="/dashboard/settings#sender">설정</a>에 추가하면)`}.
            나와 구독자가 사는 곳의 규정을 확인하고, 더 필요하면 문구를 보완하세요.</p></details>
          <h3>동의</h3>
          <label for="consent_text">이메일과 함께 저장할 동의 문구</label><textarea id="consent_text" name="consent_text" placeholder="비워 두면 상대가 답한 질문을 저장해요">${v.consentText}</textarea>
          <p class="hint">무엇에 동의했는지 기록으로 모든 리드에 날짜와 함께 저장돼요.</p>
          <label for="email_tag">이메일 태그 (선택)</label><input id="email_tag" name="email_tag" type="text" value="${v.emailTag}" maxlength="100" placeholder="setupGuide">
          <details class="u-fold"><summary>설명</summary><p class="hint">새 이메일마다 <a href="/dashboard/settings#webhook">리드 웹훅</a>에 <code>campaign.email_tag</code>로 함께 보내져서 이메일 도구가 맞는 시퀀스를 시작할 수 있어요. 필요 없으면 비워 두세요.</p></details>
        </div>
        <div class="card">
          <label class="inline"><input type="checkbox" name="dm_keyword" ${checked(v.dmKeyword)}> 누군가 DM으로 키워드를 보내도 응답</label>
          <label class="inline"><input type="checkbox" name="active" ${checked(v.active)}> 캠페인 켜기</label>
          <p class="row"><button class="primary">${current ? "저장" : "캠페인 만들기"}</button><a class="button" href="${current ? `/dashboard/campaigns/${current.id}` : "/dashboard"}">취소</a></p>
        </div>
      </form>
      ${current
        ? html`<form method="post" action="/dashboard/campaigns/${current.id}/delete" onsubmit="return confirm('이 캠페인을 삭제할까요? 모은 이메일은 리드에 남아요.')">
            <button>캠페인 삭제</button></form>`
        : ""}`,
    { nav: "campaigns", apps: ctx.env.APP_SWITCHER },
  );
}

export function newCampaignPage(ctx: Ctx, flow: string | null): Promise<Response> {
  return campaignForm(ctx, null, undefined, [], flow === "email" ? "email" : "link");
}

export async function editCampaignPage(ctx: Ctx, id: number): Promise<Response> {
  const c = await getCampaign(ctx.db, id);
  if (!c) return new Response("없는 캠페인이에요", { status: 404 });
  return campaignForm(ctx, c);
}

export async function saveCampaignForm(ctx: Ctx, request: Request, id: number | null): Promise<Response> {
  const current = id === null ? null : await getCampaign(ctx.db, id);
  if (id !== null && !current) return new Response("없는 캠페인이에요", { status: 404 });
  const { input, errors } = campaignFromForm(await request.formData(), ctx.now());
  if (errors.length) return campaignForm(ctx, current, input, errors);
  const saved = await saveCampaign(ctx.db, input, id, ctx.now());
  return redirect(`/dashboard/campaigns/${saved}`);
}

/**
 * Deletes a campaign and its conversations. Its log, comments, emails and sent links stay
 * under its number, which no later campaign gets (migration 0020), so nothing takes them over.
 */
export async function deleteCampaign(ctx: Ctx, id: number): Promise<Response> {
  await ctx.db.batch([
    // Links already sent keep working; they just count nowhere now.
    ctx.db.prepare("UPDATE tracked_links SET conversation_id = NULL WHERE campaign_id = ?").bind(id),
    ctx.db.prepare("DELETE FROM campaigns WHERE id = ?").bind(id),
    ctx.db.prepare("DELETE FROM conversations WHERE campaign_id = ?").bind(id),
  ]);
  return redirect("/dashboard");
}

/** What each kind of log entry is, in the dashboard's words. */
export const KIND_LABEL: Record<string, string> = {
  comment: "댓글",
  private_reply: "첫 DM",
  public_reply: "공개 답글",
  like: "좋아요",
  tap: "버튼 누름",
  message: "DM",
  email: "이메일",
  link: "링크",
  click: "링크 클릭",
  lead_webhook: "리드 웹훅",
  api: "API",
  follow: "팔로우 확인",
  follow_later: "팔로우 확인 (나중에)",
  signup_check: "가입 확인",
  token: "토큰",
  alert: "알림",
  by_hand: "직접 처리",
  ignored: "무시함",
  hidden: "숨김",
  unhidden: "다시 보임",
};

/** Each log outcome, in Korean. */
export const OUTCOME_LABEL: Record<string, string> = { sent: "보냄", saved: "저장됨", received: "받음", failed: "실패", skipped: "건너뜀", queued: "대기 중" };

/**
 * How the log names a campaign that is gone. A minus sign marks one whose number a later
 * campaign was given, before numbers stopped being reused (migration 0020).
 */
const deletedName = (id: number) => `삭제된 캠페인 ${Math.abs(id)}`;

export function activityTable(rows: ActivityRow[], names: Map<number, string>, tz: string, now?: number): Html {
  if (!rows.length) return html`<p class="u-empty">아직 없어요.</p>`;
  return html`<table><thead><tr><th>시간</th><th>항목</th><th>결과</th><th>누구</th><th>이유</th></tr></thead><tbody>
    ${rows.map(
      (r) => html`<tr><td class="small">${fmtTime(r.at, tz, now)}</td>
        <td>${KIND_LABEL[r.kind] ?? r.kind}${r.campaign_id ? html`<br><span class="muted small">${names.get(r.campaign_id) ?? deletedName(r.campaign_id)}</span>` : ""}</td>
        <td><span class="pill ${r.outcome}">${OUTCOME_LABEL[r.outcome] ?? r.outcome}</span></td>
        <td>${r.username ? `@${r.username}` : ""}</td>
        <td class="small">${r.reason ?? ""}${r.detail ? html`<br><span class="muted">${r.detail}</span>` : ""}</td></tr>`,
    )}</tbody></table>`;
}

export async function activityPage(ctx: Ctx, url: URL): Promise<Response> {
  const filter = url.searchParams.get("show") ?? "matched";
  const before = Number(url.searchParams.get("before")) || undefined;
  const rows = await listActivity(ctx, {
    limit: 100,
    before,
    matchedOnly: filter === "matched",
    outcome: filter === "failed" ? "failed" : undefined,
  });
  const names = new Map((await listCampaigns(ctx.db)).map((c) => [c.id, c.name]));
  const tab = (key: string, label: string) =>
    key === filter
      ? html`<a class="u-tab u-on" aria-current="page" href="/dashboard/activity?show=${key}">${label}</a>`
      : html`<a class="u-tab" href="/dashboard/activity?show=${key}">${label}</a>`;
  const last = rows[rows.length - 1];
  return page(
    "활동",
    html`${healthBanner(ctx)}${pageHead("활동")}
      <nav class="u-tabs" aria-label="보기">${tab("matched", "캠페인 활동")}${tab("failed", "실패")}${tab("all", "전체")}</nav>
      ${activityTable(rows, names, timeZoneOf(ctx.settings), ctx.now())}
      ${rows.length === 100 && last ? html`<p class="row"><a class="button" href="/dashboard/activity?show=${filter}&before=${last.id}">이전</a></p>` : ""}`,
    { nav: "activity", apps: ctx.env.APP_SWITCHER, wide: true },
  );
}

export async function leadsPage(ctx: Ctx, message = ""): Promise<Response> {
  const leads = await listLeads(ctx, { limit: 500 });
  const tz = timeZoneOf(ctx.settings);
  return page(
    "리드",
    html`${pageHead("리드", { fact: html`구글 시트로 보려면 <a href="/dashboard/settings#sheets">설정</a>에서 실시간 링크를 만드세요`, buttons: html`<a class="button" href="/dashboard/leads.csv">CSV 다운로드</a>` })}
      ${message ? html`<div class="card">${message}</div>` : ""}
      ${leads.length === 0
        ? html`<p class="u-empty">아직 이메일이 없어요.</p>`
        : html`<table><thead><tr><th>이메일</th><th>인스타그램</th><th>캠페인</th><th>시간</th><th></th></tr></thead><tbody>
          ${leads.map(
            (l) => html`<tr><td>${l.email}</td><td>${l.username ? `@${l.username}` : ""}</td><td>${l.campaign_name ?? "삭제된 캠페인"}</td>
              <td class="small">${fmtTime(l.consented_at, tz, ctx.now())}</td>
              <td><form method="post" action="/dashboard/people/delete" onsubmit="return confirm('이 사람에 대해 저장된 모든 정보를 삭제할까요?')">
                <input type="hidden" name="ig_user_id" value="${l.ig_user_id}"><button>삭제</button></form></td></tr>`,
          )}</tbody></table>`}
      ${leads.length === 500 ? html`<p class="muted">최신 500개만 보여요. CSV에는 전부 있어요.</p>` : ""}
      <form method="post" action="/dashboard/people/delete" class="card">
        <h3>개인 데이터 삭제</h3>
        <label for="username">인스타그램 사용자명</label><input id="username" name="username" type="text" placeholder="@username">
        <p class="hint">누군가 자기 데이터 삭제를 요청할 때 쓰세요. 먼저 저장된 내용을 보여 주고, 확인하기 전에는 아무것도 지우지 않아요.</p>
        <p class="row"><button>데이터 찾기</button></p>
      </form>`,
    { nav: "leads", apps: ctx.env.APP_SWITCHER },
  );
}

export async function leadsCsvDownload(ctx: Ctx): Promise<Response> {
  return new Response(leadsCsv(await listLeads(ctx)), {
    headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="ownchats-leads.csv"' },
  });
}

export async function deletePersonForm(ctx: Ctx, request: Request): Promise<Response> {
  const form = await request.formData();
  const ids = form.getAll("ig_user_id").map((v) => String(v).trim()).filter(Boolean);
  const username = String(form.get("username") ?? "").trim().replace(/^@/, "").toLowerCase();
  if (ids.length) {
    for (const personId of ids) await deletePerson(ctx, personId);
    return leadsPage(ctx, username ? `@${username}에 대해 저장된 모든 정보를 삭제했어요.` : "그 사람에 대해 저장된 모든 정보를 삭제했어요.");
  }
  // A typed username only finds the person. Deleting takes a second click on what it found, so a typo can't delete someone else.
  if (!username) return leadsPage(ctx, "데이터를 삭제할 사람의 인스타그램 사용자명을 입력하세요.");
  const found = await findPersonByUsername(ctx, username);
  if (!found.length) return leadsPage(ctx, `@${username} 사용자를 찾지 못했어요. 아무것도 삭제하지 않았어요.`);
  return confirmDeletePage(ctx, username, found);
}

async function confirmDeletePage(ctx: Ctx, username: string, ids: string[]): Promise<Response> {
  const s = await storedAboutPeople(ctx, ids);
  return page(
    "개인 데이터 삭제",
    html`${pageHead(html`@${username}의 데이터를 삭제할까요?`)}
      <div class="card">
        <p>@${username}에 대해 저장된 정보:</p>
        <ul>
          <li>${plural(s.leads, "email")}${s.emails.length ? `: ${s.emails.join(", ")}` : ""}</li>
          <li>${plural(s.conversations, "conversation")}</li>
          <li>${plural(s.comments, "comment")}</li>
          <li>${plural(s.logEntries, "log entry", "log entries")}</li>
        </ul>
        <p class="hint">댓글은 다시 응답하지 않도록 ID만 남기고, 나머지는 완전히 지워져요.${s.leads && webhookConfig(ctx)
          ? " 리드 웹훅에 각 이메일이 삭제됐다고 알려서 이메일 도구에서도 지울 수 있어요."
          : ""}</p>
        <form method="post" action="/dashboard/people/delete" class="row">
          <input type="hidden" name="username" value="${username}">
          ${ids.map((id) => html`<input type="hidden" name="ig_user_id" value="${id}">`)}
          <button class="primary">데이터 삭제</button>
          <a class="button" href="/dashboard/leads">취소</a>
        </form>
      </div>`,
    { nav: "leads", apps: ctx.env.APP_SWITCHER },
  );
}

/** Every zone Intl knows, for the Settings list. */
function timeZones(): string[] {
  const zones = Intl.supportedValuesOf("timeZone");
  return zones.includes("UTC") ? zones : ["UTC", ...zones];
}

/** What each Settings form just did, by the ?saved= value its redirect carries. Any other value shows nothing. */
const SAVED_NOTE = {
  export: "새 링크 만듦",
  "export-off": "꺼짐",
  webhook: "저장됨",
  "webhook-off": "꺼짐",
  "signup-check": "저장됨",
  "signup-check-off": "꺼짐",
  alerts: "저장됨",
  "alerts-off": "꺼짐",
  "api-token-off": "취소됨",
  "api-write-token-off": "취소됨",
  clicks: "저장됨",
  "own-device": "새 링크 만듦",
  "own-device-off": "꺼짐",
  "own-accounts": "저장됨",
  likes: "저장됨",
  "follow-gate": "저장됨",
  "time-zone": "저장됨",
  contact: "저장됨",
  defaults: "저장됨",
  shortcuts: "저장됨",
} as const;
type SavedForm = keyof typeof SAVED_NOTE;

/**
 * The word beside a form's button once it has saved. It goes as soon as the form is edited, since
 * what's on screen is then no longer what's saved, and the URL is cleaned so a reload doesn't bring it back.
 */
function savedNote(saved: string | null | undefined, ...forms: SavedForm[]): Html {
  const form = forms.find((f) => f === saved);
  if (!form) return html``;
  return html`<span id="saved-note" class="ok small" role="status">${SAVED_NOTE[form]}</span>
    <script>(()=>{history.replaceState(null,"",location.pathname+location.hash);const n=document.getElementById("saved-note");n.closest("form").addEventListener("input",()=>n.remove(),{once:true})})()</script>`;
}

function ownDevicesCard(ctx: Ctx, note: Html): Html {
  const token = ctx.settings.own_device_token;
  return html`<div class="card" id="own-devices">
    <h3>내 기기</h3>
    <details class="u-fold"><summary>기능</summary><p class="hint">내가 보낸 DM의 링크 버튼은 나와 받은 사람에게 같은 링크예요. 확인하려고 내가 누르면 상대의 첫 클릭으로 집계되고, 선택 이메일 캠페인이면 상대에게 이메일 요청이 가요. 내 브라우저를 표시해 두면 내 클릭은 집계되지 않아요.</p></details>
    ${token
      ? html`${copyField(ownDeviceUrl(ctx, token))}
          <details class="u-fold"><summary>설명</summary><p class="hint">링크를 누르는 브라우저마다 이 링크를 한 번 여세요. 휴대폰 인스타그램이라면 내 다른 계정으로 DM을 보내고, 보낸 메시지에서 누르세요.
            표시된 브라우저도 실제 페이지로 가지만 집계되지 않고 이메일 요청도 안 가요. 캠페인 테스트는 표시되지 않은 브라우저로 하세요.
            이 링크를 연 사람은 누구든 집계에서 빠지니 혼자만 쓰세요. 새 링크를 만들거나 끄면 모든 표시가 사라져요.</p></details>
          <form method="post" action="/dashboard/settings/own-device" class="row"><button class="secondary" name="do" value="new">새 링크</button><button class="danger" name="do" value="off">끄기</button>${note}</form>`
      : html`<form method="post" action="/dashboard/settings/own-device" class="row"><button name="do" value="new">링크 만들기</button>${note}</form>`}
  </div>`;
}

function ownAccountsCard(s: Settings, note: Html, problem: string | undefined, typed: string | undefined): Html {
  const accounts = ownAccounts(s);
  return html`<div class="card" id="own-accounts">
    <h3>내 계정</h3>
    <details class="u-fold"><summary>기능</summary><p class="hint">테스트용 인스타그램 계정이에요. 다른 사람처럼 DM, 팔로우 게이트, 이메일 요청을 받지만 캠페인 숫자, 팔로우 게이트 표, API 집계에서는 빠져요.</p></details>
    <form method="post" action="/dashboard/settings/own-accounts">
      <label for="own_accounts">사용자명 (한 줄에 하나)</label>
      <textarea id="own_accounts" name="own_accounts" rows="3" placeholder="내_다른_계정">${typed ?? accounts.map((a) => a.name).join("\n")}</textarea>
      ${problem ? html`<div class="card errors" role="alert"><p>${problem}</p></div>` : ""}
      ${accounts.length
        ? html`<ul class="small">${accounts.map((a) => html`<li>@${a.name}: ${a.ids.length ? "집계 제외 중" : "아직 활동 없음, 첫 댓글이나 DM부터 제외"}</li>`)}</ul>`
        : ""}
      <details class="u-fold"><summary>설명</summary><p class="hint">이전 활동도 빠지고, 목록에서 지우면 다시 들어가요.
        활동, 댓글, 리드, 실패 목록에는 계속 보이고 리드 웹훅도 이메일을 받아요. 인스타그램 자체 조회수와 댓글 수는 바꿀 수 없어요.</p></details>
      <p class="row"><button>저장</button>${note}</p>
    </form>
  </div>`;
}

function timeZoneCard(saved: string | undefined, note: Html): Html {
  const current = saved && isTimeZone(saved) ? saved : "UTC";
  return html`<div class="card" id="time-zone">
    <h3>시간대</h3>
    <form method="post" action="/dashboard/settings/time-zone">
      <select name="time_zone" aria-label="시간대">${timeZones().map((z) => html`<option${z === current ? " selected" : ""}>${z}</option>`)}</select>
      <p class="hint">이 페이지의 시간은 이 시간대로 보여요. ${saved ? "" : "아직 저장된 값이 없어 UTC로 보여요. 목록은 브라우저 시간대로 맞춰져 있으니 Asia/Seoul인지 확인하고 저장하세요. "}API, CSV, 데이터베이스는 UTC를 유지해요.</p>
      <p class="row"><button>저장</button>${note}</p>
    </form>
    ${saved ? "" : html`<script>(()=>{const z=Intl.DateTimeFormat().resolvedOptions().timeZone,s=document.querySelector('[name=time_zone]');if([...s.options].some(o=>o.value===z))s.value=z})()</script>`}
  </div>`;
}

/** Where the lead webhook's format is documented. */
const WEBHOOK_DOCS = "https://github.com/psabbagh/ownchats/blob/main/docs/lead-webhook.md";

const DELIVERY_PILL: Record<DeliveryRow["status"], string> = { delivered: "sent", pending: "queued", failed: "failed" };

/** What happened to the test lead just sent, in words. */
function testNotice(d: DeliveryRow | null, tz: string): Html {
  if (!d) return html``;
  if (d.status === "delivered") return html`<div class="card"><p class="ok">테스트 리드 전달됨 (${d.last_result}).</p></div>`;
  if (d.status === "failed") {
    return html`<div class="card errors"><p>테스트 리드가 거부됐고 (${d.last_result}) 재시도하지 않아요. URL과, 받는 쪽이 같은 시크릿으로 서명을 확인하는지 점검하세요.</p></div>`;
  }
  if (!d.attempts) return html`<div class="card notice"><p>테스트 리드가 대기 중이고 1분 안에 나가요. 새로고침해서 결과를 확인하세요.</p></div>`;
  return html`<div class="card notice"><p>테스트 리드가 아직 전달되지 않았어요 (${d.last_result}). 실제 리드처럼 ${fmtTime(d.next_attempt_at, tz)}에 다시 시도해요.</p></div>`;
}

function webhookCard(ctx: Ctx, campaigns: Campaign[], deliveries: DeliveryRow[], notes: { error?: string; test?: DeliveryRow | null; saved?: string | null }): Html {
  const s = ctx.settings;
  const tz = timeZoneOf(s);
  const config = webhookConfig(ctx);
  const workerSecret = !!ctx.env.LEAD_WEBHOOK_SECRET;
  const emailCampaigns = campaigns.filter((c) => c.emailMode !== "none");
  const choices = emailCampaigns.length ? emailCampaigns : campaigns;
  return html`<div class="card" id="webhook">
    <h3>리드 웹훅</h3>
    <details class="u-fold"><summary>기능</summary><p class="hint">새 이메일을 정한 주소로 시크릿 서명과 함께 보내서, 이메일 도구(직접, Zapier나 Make, 또는 직접 만든 스크립트)가 요청한 내용을 보낼 수 있게 해요.
      개인 데이터를 삭제하면 그것도 알려서 그쪽 사본도 지워지게 해요. 형식과 서명 확인 방법: <a href="${WEBHOOK_DOCS}" rel="noopener noreferrer" target="_blank">docs/lead-webhook.md</a>.</p></details>
    ${notes.error ? html`<div class="card errors"><p>${notes.error}</p></div>` : ""}
    <form method="post" action="/dashboard/settings/webhook">
      <label for="webhook_url">URL</label><input id="webhook_url" name="url" type="url" value="${s.lead_webhook_url ?? ""}" placeholder="https://">
      <label for="webhook_secret">서명 시크릿</label>
      ${workerSecret
        ? html`<p class="muted small">Worker 시크릿 <code>LEAD_WEBHOOK_SECRET</code>을 사용 중이에요.</p>`
        : html`<input id="webhook_secret" name="secret" type="password" autocomplete="new-password" placeholder="${s.lead_webhook_secret ? "저장됨. 바꾸려면 새로 입력하세요." : `${MIN_SECRET_LENGTH}자 이상`}">`}
      <details class="u-fold"><summary>설명</summary><p class="hint">받는 쪽은 같은 시크릿으로 요청이 나에게서 왔는지 확인해요. 비밀번호 관리자로 길고 무작위인 값을 만들어 보관하세요.
        ${workerSecret ? "" : html`암호화되어 저장돼요. 대신 <code>LEAD_WEBHOOK_SECRET</code>이라는 Worker 시크릿으로 설정할 수도 있어요.`}
        실패한 전달은 하루 정도 재시도하고, 모든 시도는 <a href="/dashboard/activity">활동 기록</a>에 남아요.</p></details>
      <p class="row"><button name="do" value="save">저장</button>${s.lead_webhook_url ? html`<button class="danger" name="do" value="off">끄기</button>` : ""}${savedNote(notes.saved, "webhook", "webhook-off")}</p>
    </form>
    ${config
      ? html`<h3>테스트 리드 보내기</h3>
          ${testNotice(notes.test ?? null, tz)}
          <form method="post" action="/dashboard/settings/test-lead">
            <label for="test_email">이메일</label><input id="test_email" name="email" type="email" required placeholder="이메일 도착을 확인할 내 주소">
            <label for="test_name">이름 (선택)</label><input id="test_name" name="name" type="text" placeholder="비우면 이름 없이 보내요 (인스타그램이 이름을 주지 않을 때처럼)">
            ${choices.length
              ? html`<label for="test_campaign">어느 캠페인에서 온 것처럼</label><select id="test_campaign" name="campaign_id">${choices.map(
                  (c) => html`<option value="${c.id}">${c.name}${c.emailTag ? ` (태그: ${c.emailTag})` : ""}</option>`,
                )}</select>`
              : ""}
            <details class="u-fold"><summary>설명</summary><p class="hint">실제 새 리드와 똑같이 <code>"test": true</code>, 캠페인의 이메일 태그와 동의 문구, 리드 ID 0으로 보내요. 리드에는 저장되지 않아요. 전달, 재시도, 기록도 실제와 같아요.</p></details>
            <p><button>테스트 리드 보내기</button></p>
          </form>`
      : ""}
    ${deliveries.length
      ? html`<h3>최근 전달</h3>
          <div><table><thead><tr><th>시간</th><th>이벤트</th><th>결과</th><th class="num">시도</th><th>마지막 응답</th></tr></thead><tbody>
            ${deliveries.map(
              (d) => html`<tr><td class="small">${fmtTime(d.created_at, tz, ctx.now())}</td><td>${d.test ? "테스트 " : ""}${d.event}</td>
                <td><span class="pill ${DELIVERY_PILL[d.status]}">${OUTCOME_LABEL[DELIVERY_PILL[d.status]]}</span>${d.status === "pending" && d.next_attempt_at ? html`<br><span class="muted small">다음 시도 ${fmtTime(d.next_attempt_at, tz, ctx.now())}</span>` : ""}</td>
                <td class="num">${d.attempts}</td><td class="small">${d.last_result ?? ""}</td></tr>`,
            )}</tbody></table></div>`
      : ""}
  </div>`;
}

/** What happened to the test alert just sent, in words. */
function testAlertNotice(d: DeliveryRow | null, tz: string): Html {
  if (!d) return html``;
  if (d.status === "delivered") return html`<div class="card"><p class="ok">테스트 알림 전달됨 (${d.last_result}). 원하는 곳에 도착했는지 확인하세요.</p></div>`;
  if (d.status === "failed") return html`<div class="card errors"><p>테스트 알림이 거부됐어요 (${d.last_result}). URL을 확인하세요.</p></div>`;
  if (!d.attempts) return html`<div class="card notice"><p>테스트 알림이 대기 중이고 1분 안에 나가요. 새로고침해서 결과를 확인하세요.</p></div>`;
  return html`<div class="card notice"><p>테스트 알림이 아직 전달되지 않았어요 (${d.last_result}). ${fmtTime(d.next_attempt_at, tz)}에 다시 시도해요.</p></div>`;
}

function alertsCard(ctx: Ctx, notes: { error?: string; test?: DeliveryRow | null; saved?: string | null }): Html {
  const s = ctx.settings;
  const tz = timeZoneOf(s);
  const open = openAlerts(ctx);
  const [beatAt, beatProblem] = (s.heartbeat_problem ?? "").split("|");
  return html`<div class="card" id="alerts">
    <h3>알림</h3>
    <details class="u-fold"><summary>기능</summary><p class="hint">확인이 필요할 때 알려 줘요. Meta에서 댓글이나 버튼 누름이 더 이상 들어오지 않을 때, 웹훅 필드 구독이 풀렸을 때, Meta 웹훅이 거부될 때, 인스타그램 토큰이나 연결이 끊겼을 때, 인스타그램이 거부한 DM을 30분 넘게 기다리는 사람이 있을 때, 직접 보내야만 하는 거부된 DM이 있을 때, 캠페인 없이 올라간 게시물이 있을 때, DM 실패가 몰릴 때예요.
      문제가 생길 때 한 번, 해결될 때 한 번 보내고, 계속되면 최대 12시간마다 다시 알려요. 하루 최대 10건이고 누구의 이름도 넣지 않아요.</p></details>
    ${notes.error ? html`<div class="card errors"><p>${notes.error}</p></div>` : ""}
    <form method="post" action="/dashboard/settings/alerts">
      <label for="alert_url">알림 URL</label><input id="alert_url" name="alert_url" type="url" value="${s.alert_url ?? ""}" placeholder="https://ntfy.sh/your-own-random-topic">
      <details class="u-fold"><summary>설명</summary><p class="hint">계정 없이 휴대폰 푸시를 받으려면 ntfy 앱을 설치하고, 아무도 짐작 못 할 긴 이름의 토픽을 구독한 뒤 <code>https://ntfy.sh/</code> 뒤에 그 이름을 붙여 붙여 넣으세요.
        Slack이나 Discord 웹훅 URL도 인식해요. 각 알림을 그 주소로 POST하고 20분 정도 재시도해요.</p></details>
      <label for="alert_format">형식</label>
      <select id="alert_format" name="alert_format">
        <option value="text"${s.alert_format === "json" ? "" : " selected"}>제목이 있는 일반 텍스트 (ntfy와 대부분의 푸시 서비스)</option>
        <option value="json"${s.alert_format === "json" ? " selected" : ""}>JSON (직접 만든 도구)</option>
      </select>
      <label for="heartbeat_url">하트비트 URL (선택)</label><input id="heartbeat_url" name="heartbeat_url" type="url" value="${s.heartbeat_url ?? ""}" placeholder="https://hc-ping.com/...">
      <details class="u-fold"><summary>설명</summary><p class="hint">대기 중인 댓글에 응답하는 확인이 끝나면 ${HEARTBEAT_EVERY / MINUTE}분마다 이 주소에 접속하고, 확인이 실패하면 주소 끝에 /fail을 붙여 접속해요. healthchecks.io 같은 서비스는 접속이 끊기면 알려 줘서, 앱이 멈췄거나 응답할 수 없는 상황처럼 스스로 알릴 수 없는 문제를 잡아 줘요. 그 서비스의 확인 주기를 ${HEARTBEAT_EVERY / MINUTE}분으로 설정하세요.
        ${s.heartbeat_url ? (beatProblem ? html`<span class="warn">마지막 접속 실패 (${fmtTime(Number(beatAt), tz, ctx.now())}): ${beatProblem}.</span>` : s.heartbeat_at ? html`마지막 접속: ${fmtTime(Number(s.heartbeat_at), tz, ctx.now())}.` : "") : ""}</p></details>
      <p class="row"><button name="do" value="save">저장</button>${s.alert_url || s.heartbeat_url ? html`<button class="danger" name="do" value="off">끄기</button>` : ""}${savedNote(notes.saved, "alerts", "alerts-off")}</p>
    </form>
    ${s.alert_url
      ? html`${testAlertNotice(notes.test ?? null, tz)}
          <form method="post" action="/dashboard/settings/test-alert"><button class="secondary">테스트 알림 보내기</button></form>
          <p class="small">${open.length
            ? html`진행 중: ${open.map((a, i) => html`${i ? "; " : ""}${ALERT_NAME[a.key]} (${fmtTime(a.since, tz, ctx.now())}부터)`)}.`
            : html`<span class="ok">진행 중인 알림이 없어요.</span>`}</p>`
      : ""}
  </div>`;
}

/** Checks the alerts form. Returns the values to save, or the problem in words. */
function alertsFromForm(form: FormData): { alert_url: string; heartbeat_url: string; alert_format: string } | { error: string } {
  const out = { alert_url: "", heartbeat_url: "", alert_format: String(form.get("alert_format") ?? "") === "json" ? "json" : "text" };
  for (const [key, what] of [["alert_url", "알림"], ["heartbeat_url", "하트비트"]] as const) {
    const url = String(form.get(key) ?? "").trim();
    if (!url) continue;
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return { error: `${what} 주소를 https://로 시작하는 전체 주소로 입력하세요` };
    }
    if (parsed.protocol !== "https:") return { error: `${what} 주소는 https://로 시작해야 해요.` };
    if (url.length > 500) return { error: `${what} 주소가 너무 길어요.` };
    out[key] = url;
  }
  return out;
}

const GATE_CHOICES: Array<[number, string]> = [
  [0, "끔"],
  [50, "테스트: 절반에게만"],
  [100, "모두"],
];

/** The two halves side by side, with each share beside its number. */
function gateTable(r: GateResults): Html {
  const cell = (n: number, of?: number) => html`<td class="num u-nw">${n}${of ? ` (${Math.round((100 * n) / of)}%)` : ""}</td>`;
  const row = (label: string, value: (a: GateArmResults) => number, of?: (a: GateArmResults) => number) =>
    html`<tr><td>${label}</td>${cell(value(r.gate), of?.(r.gate))}${cell(value(r.open), of?.(r.open))}</tr>`;
  return html`<div><table class="figures"><thead><tr><th></th><th class="num">팔로우 먼저 요청</th><th class="num">요청 없음</th></tr></thead><tbody>
    ${row("버튼 누른 사람", (a) => a.people)}
    ${row("이미 팔로우 중", (a) => a.following, (a) => a.people)}
    ${row("팔로우 안 함", (a) => a.notFollowing, (a) => a.people)}
    ${row("인스타그램 응답 없음 (링크 받음)", (a) => a.unknown, (a) => a.people)}
    ${row("링크 받음", (a) => a.links, (a) => a.people)}
    ${row("클릭함", (a) => a.clicks, (a) => a.people)}
    ${row("이메일 남김", (a) => a.emails, (a) => a.people)}
    ${row("팔로우 안 함, 48시간 후 확인", (a) => a.checked48h)}
    ${row("그때 팔로우 중", (a) => a.followed48h, (a) => a.checked48h)}
    ${row("그때 링크 받음", (a) => a.link48h, (a) => a.checked48h)}
    ${row("팔로우도 링크도 없음", (a) => a.neither48h, (a) => a.checked48h)}
    ${row("그때 인스타그램 응답 없음", (a) => a.unanswered48h)}
    ${row("7일 후 확인", (a) => a.checked7d)}
    ${row("7일 후 팔로우 중", (a) => a.following7d, (a) => a.checked7d)}
    ${row("7일 후 인스타그램 응답 없음", (a) => a.unanswered7d)}
  </tbody></table></div>`;
}

/** The Settings card for the follow gate: off, on half of the people, or on everyone, with its asks and results. */
function gateCard(s: Settings, results: GateResults | null, savedMark: Html, now?: number): Html {
  const cfg = gateConfig(s);
  const tz = timeZoneOf(s);
  return html`<div class="card" id="follow-gate">
    <h3>팔로우 게이트</h3>
    <p class="warn small">권장하지 않아요. Meta <a href="https://transparency.meta.com/policies/community-standards/spam/" rel="noopener noreferrer" target="_blank">스팸 정책</a>은 특정 콘텐츠를 받으려면 팔로우해야 한다고 요구하는 것을 허용하지 않아서 계정이 위험해질 수 있어요.</p>
    <p>${cfg.percent === 100
      ? "모두에게 켜짐: 팔로우하지 않으면 링크 없음."
      : cfg.percent === 50
        ? "절반에게 테스트 중: 팔로우할 때까지 링크를 받지 못해요. 나머지 절반은 평소처럼 받아요."
        : "꺼짐. 캠페인 설정대로 링크를 보내요."}${cfg.percent ? ` ${fmtTime(cfg.since, tz, now)}부터 켜짐.` : ""}</p>
    <form method="post" action="/dashboard/settings/follow-gate">
      <label for="follow_gate_percent">링크 전에 팔로우를 요청할 대상</label>
      <select id="follow_gate_percent" name="follow_gate_percent">${GATE_CHOICES.map(([value, label]) => html`<option value="${value}"${value === cfg.percent ? raw(" selected") : ""}>${label}</option>`)}</select>
      <details class="u-fold"><summary>설명</summary><p class="hint">첫 DM에 버튼이 있는 모든 캠페인(새 캠페인 포함)에 적용되고, 켜져 있는 동안 캠페인 자체 팔로우 확인을 대신해요. 켠 뒤 보내는 DM부터 적용돼요.
        팔로우하지 않은 사람은 아래 요청을 차례로 받고, 이후엔 누를 때마다 마지막 요청을 다시 받아요. 요청 후 5분, 1시간 뒤에 다시 확인해서 그때 팔로우 중이면 링크를 보내요.
        직접 입력한 메시지에는 최대 두 번까지만 요청으로 답해요. 인스타그램이 응답하지 않으면 링크를 보내요. 끄면 기다리던 사람이 다음에 누를 때 링크를 보내요.</p></details>
      <details><summary>요청 문구</summary>
        ${cfg.asks.map((a, i) => {
          const n = i + 1;
          return html`<label for="gate_text_${n}">요청 ${n}${n === cfg.asks.length ? " (반복)" : ""}</label><textarea id="gate_text_${n}" name="gate_text_${n}" maxlength="${GATE_LIMITS.text}">${a.text}</textarea>
            <label for="gate_button_${n}">버튼</label><input id="gate_button_${n}" name="gate_button_${n}" type="text" maxlength="${GATE_LIMITS.button}" value="${a.button}">`;
        })}
        <p class="hint">여기서도 {name}과 {username}을 쓸 수 있어요. 비운 칸은 기본 문구로 돌아가요.</p>
      </details>
      <p class="row"><button>저장</button>${savedMark}</p>
    </form>
    ${results && results.gate.people + results.open.people > 0
      ? html`<h3>${cfg.splitSince
            ? `테스트 결과, ${fmtTime(cfg.splitSince, tz, now)} ~ ${cfg.splitUntil ? fmtTime(cfg.splitUntil, tz, now) : "지금"}`
            : `${fmtTime(cfg.since, tz, now)} 이후 결과`}</h3>${gateTable(results)}
          <p class="muted small">한 사람은 이 기간의 첫 DM 기준으로 한 번만 집계돼요. 이후 확인은 그때 팔로우하지 않은 사람만 대상이고, 인스타그램이 응답하지 않은 확인은 빠져요.${cfg.splitUntil
            ? " 테스트가 끝난 뒤의 확인에는 그 이후 게이트가 요청한 팔로우가 섞일 수 있어요."
            : ""}</p>`
      : ""}
  </div>`;
}

/** The Settings card that turns on liking the comments OwnChats answers, with the same switch as a campaign's. */
function likesCard(s: Settings, savedMark: Html): Html {
  const on = s.like_comments === "on";
  const problem = on && s.like_problem ? s.like_problem.slice(s.like_problem.indexOf("|") + 1) : "";
  return html`<div class="card" id="likes">
    <h3>응답한 댓글에 좋아요</h3>
    <div class="row">
      <form class="switch-form row" method="post" action="/dashboard/settings/likes">
        <input type="hidden" name="do" value="${on ? "off" : "on"}">${savedMark}
        <button class="switch${on ? " on" : ""}" role="switch" aria-checked="${on ? "true" : "false"}" aria-label="응답한 댓글에 좋아요" title="${on ? "켜짐. 누르면 꺼져요." : "꺼짐. 누르면 켜져요."}">${on ? "켜짐" : "꺼짐"}</button>
      </form>
    </div>
    <p>${on
      ? "캠페인이 응답한 댓글에는 DM이 나간 뒤 내 계정으로 좋아요도 눌러요."
      : "캠페인이 응답한 댓글에는 DM과 공개 답글만 가고 좋아요는 누르지 않아요."}</p>
    ${problem
      ? html`<p class="warn small">권한이 없어 Meta가 마지막 좋아요를 거부했어요. Meta 로그인 구성에 <code>instagram_manage_engagement</code>를 추가하고(<a href="/setup#step-3">설정 3단계</a>) 다시 연결을 누르세요. Meta 메시지: ${problem}</p>`
      : ""}
    <details class="u-fold"><summary>설명</summary><p class="hint">Meta 로그인 구성에 <code>instagram_manage_engagement</code>가 필요해요. 추가했다면 <a href="/setup">설정</a>에서 다시 연결을 누르세요.
      Meta는 비공개 계정의 댓글에 좋아요를 허용하지 않아서, 그런 댓글엔 DM과 답글만 가요. 좋아요가 거부돼도 다른 동작은 멈추지 않고 활동 기록에 남아요.</p></details>
  </div>`;
}

export async function settingsPage(ctx: Ctx, fresh: { apiToken?: string; apiWriteToken?: string; webhookError?: string; signupError?: string; testId?: string | null; alertError?: string; alertTestId?: string | null; accountsError?: string; accountsTyped?: string; saved?: string | null } = {}): Promise<Response> {
  const s = ctx.settings;
  const exportUrl = s.export_key ? `${s.base_url}/export/leads.csv?key=${s.export_key}` : "";
  const campaigns = await listCampaigns(ctx.db);
  const deliveries = await recentDeliveries(ctx);
  const test = fresh.testId ? await getDelivery(ctx, fresh.testId) : null;
  // The test's two halves, over the time it ran; with no test yet, everyone since it was switched on.
  const { since: gateSince, splitSince, splitUntil } = gateConfig(s);
  const gate = splitSince ? await gateResults(ctx, splitSince, splitUntil || undefined) : gateSince ? await gateResults(ctx, gateSince) : null;
  const alertTest = fresh.alertTestId ? await getDelivery(ctx, fresh.alertTestId) : null;
  const clicksOn = s.click_tracking !== "off";
  return page(
    "설정",
    html`<h1>설정</h1>
      <div class="card" id="shortcuts">
        <h3>단축 키워드</h3>
        <details class="u-fold"><summary>기능</summary><p class="hint">팔로워들이 "보내 주세요"라는 뜻으로 다는 댓글이에요(예: 🙌). 게시물 하나에 걸린 키워드 캠페인은 자체 키워드와 함께 이것에도 응답해서, 캠페인마다 따로 넣지 않아도 돼요.</p></details>
        <form method="post" action="/dashboard/settings/shortcuts">
          <label for="shortcut_keywords">단축 키워드</label>
          <input id="shortcut_keywords" name="shortcut_keywords" type="text" value="${s.shortcut_keywords ?? ""}" placeholder="🙌">
          <details class="u-fold"><summary>설명</summary><p class="hint">캠페인 키워드처럼 쉼표로 구분하세요. 비우면 사용하지 않아요.
            캠페인 자체 키워드가 있는 댓글은 그 캠페인으로 가요. 모든 게시물 캠페인은 단축 키워드에 응답하지 않아요. 아무 게시물에나 단 🙌에 링크가 가면 안 되니까요.
            다음 게시물을 기다리는 캠페인은 단축 키워드를 자체 키워드로 넣지 않는 한 이걸로 연결되지 않고(캡션에 "Comment"와 키워드가 있어야 해요), DM 키워드로도 치지 않아요.
            이모지는 댓글 어디에 있어도 맞아서 "너무 좋아요 🙌"에도 링크가 가요. 단어는 일반 키워드처럼 그 단어만 쓴 짧은 댓글에서 정확한 표기로만 맞아요.</p></details>
          <p class="row"><button>저장</button>${savedNote(fresh.saved, "shortcuts")}</p>
        </form>
      </div>
      ${likesCard(s, savedNote(fresh.saved, "likes"))}
      ${gateCard(s, gate, savedNote(fresh.saved, "follow-gate"), ctx.now())}
      <div class="card" id="sheets">
        <h3>구글 시트</h3>
        ${exportUrl
          ? html`<p>구글 시트의 A1 칸에 붙여 넣으세요. 대략 한 시간에 한 번 새로고침돼요.</p>
              ${copyField(`=IMPORTDATA("${exportUrl}")`)}
              <p class="hint">이 링크가 있으면 누구나 리드를 볼 수 있어요. 새로 만들면 이전 링크는 막혀요.</p>
              <form method="post" action="/dashboard/settings/export" class="row"><button class="secondary" name="do" value="new">링크 새로 만들기</button><button class="danger" name="do" value="revoke">끄기</button>${savedNote(fresh.saved, "export")}</form>`
          : html`<p>구글 시트가 IMPORTDATA로 읽을 수 있는 비밀 링크를 만들어요.</p>
              <form method="post" action="/dashboard/settings/export" class="row"><button name="do" value="new">링크 만들기</button>${savedNote(fresh.saved, "export-off")}</form>`}
      </div>
      ${webhookCard(ctx, campaigns, deliveries, { error: fresh.webhookError, test, saved: fresh.saved })}
      ${alertsCard(ctx, { error: fresh.alertError, test: alertTest, saved: fresh.saved })}
      <div class="card" id="api-token">
        <h3>API 토큰</h3>
        <p>캠페인과 리드를 읽는 도구용이에요. <code>GET ${s.base_url ?? ""}/api</code>를 참고하세요.</p>
        ${fresh.apiToken
          ? html`<p class="ok">지금 복사하세요. 한 번만 보여요.</p>${copyField(fresh.apiToken)}`
          : html`<p class="muted">${s.api_token_hash ? "토큰이 있어요." : "아직 토큰이 없어요."}</p>`}
        <form method="post" action="/dashboard/settings/api-token" class="row"><button name="do" value="new">${s.api_token_hash ? "토큰 교체" : "토큰 만들기"}</button>
          ${s.api_token_hash ? html`<button class="danger" name="do" value="revoke">취소</button>` : ""}${savedNote(fresh.saved, "api-token-off")}</form>
      </div>
      <div class="card" id="api-write-token">
        <h3>API 쓰기 토큰</h3>
        <details class="u-fold"><summary>기능</summary><p class="hint"><code>POST ${s.base_url ?? ""}/api/campaigns</code>로 다음 게시물 캠페인을 만드는 도구나 에이전트용이에요. 캠페인 만들기, 캡션 확인, 리드 웹훅에 테스트 리드 보내기만 할 수 있어요. 리드는 읽을 수 없고, 위의 API 토큰으로는 아무것도 만들 수 없어요.</p></details>
        ${fresh.apiWriteToken
          ? html`<p class="ok">지금 복사하세요. 한 번만 보여요.</p>${copyField(fresh.apiWriteToken)}`
          : html`<p class="muted">${s.api_write_token_hash ? "쓰기 토큰이 있어요." : "아직 쓰기 토큰이 없어요."}</p>`}
        <form method="post" action="/dashboard/settings/api-write-token" class="row"><button name="do" value="new">${s.api_write_token_hash ? "쓰기 토큰 교체" : "쓰기 토큰 만들기"}</button>
          ${s.api_write_token_hash ? html`<button class="danger" name="do" value="revoke">취소</button>` : ""}${savedNote(fresh.saved, "api-write-token-off")}</form>
      </div>
      <div class="card" id="clicks">
        <h3>링크 클릭</h3>
        <p>${clicksOn
          ? "켜짐. 캠페인 링크가 OwnChats 주소를 거쳐 실제 링크로 연결돼서, 캠페인마다 누가 클릭했는지 셀 수 있어요."
          : "꺼짐. 캠페인 링크가 그대로 나가고 클릭은 집계하지 않아요."}</p>
        <details class="u-fold"><summary>설명</summary><p class="hint">사람마다 무작위 링크를 받고, 링크에 누구인지는 드러나지 않아요. 첫 클릭만 세고 링크 미리보기(인스타그램 포함)는 세지 않아요.
          어느 쪽이든 이미 보낸 링크는 계속 작동해요.</p></details>
        <form method="post" action="/dashboard/settings/clicks" class="row"><button class="secondary" name="do" value="${clicksOn ? "off" : "on"}">${clicksOn ? "클릭 집계 끄기" : "클릭 집계 켜기"}</button>${savedNote(fresh.saved, "clicks")}</form>
      </div>
      ${signupCheckCard(ctx, { error: fresh.signupError, saved: fresh.saved })}
      ${ownDevicesCard(ctx, savedNote(fresh.saved, "own-device", "own-device-off"))}
      ${ownAccountsCard(s, savedNote(fresh.saved, "own-accounts"), fresh.accountsError, fresh.accountsTyped)}
      ${timeZoneCard(s.time_zone, savedNote(fresh.saved, "time-zone"))}
      <div class="card" id="sender">
        <h3>개인정보 페이지에 표시할 내 정보</h3>
        <form method="post" action="/dashboard/settings/contact">
          <label for="sender_name">이름 또는 상호</label>
          <input id="sender_name" name="sender_name" type="text" value="${s.sender_name ?? ""}" placeholder="비우면 인스타그램 아이디를 써요">
          <label for="sender_address">우편 주소</label>
          <textarea id="sender_address" name="sender_address" rows="3" placeholder="사서함이나 우편 대행 주소도 괜찮아요">${s.sender_address ?? ""}</textarea>
          <label for="contact">연락처</label>
          <input id="contact" name="contact" type="text" value="${s.contact ?? ""}" placeholder="이메일 주소 (비우면 내 계정 DM으로 안내)">
          <details class="u-fold"><summary>설명</summary><p class="hint">캠페인 감사 메시지의 버튼이 여는 <a href="/privacy">/privacy</a>와 <a href="/data-deletion">/data-deletion</a>에 보여요.
            캐나다 CASL 같은 스팸 방지 법은 이메일을 요청하는 곳에 이름과 우편 주소를 적도록 요구해요.</p></details>
          <p class="row"><button>저장</button>${savedNote(fresh.saved, "contact")}</p>
        </form>
      </div>
      <div class="card" id="defaults">
        <h3>새 캠페인 기본 문구</h3>
        <p class="muted">대시보드나 API로 새 캠페인을 만들 때 처음 채워질 문구예요. 비우면 회색으로 보이는 기본 문구를 써요.
          기존 캠페인은 직접 수정하기 전까지 원래 문구를 유지해요.</p>
        <form method="post" action="/dashboard/settings/defaults">
          <label for="default_link_text">링크와 함께 보낼 메시지</label>
          <textarea id="default_link_text" name="default_link_text" maxlength="${DEFAULT_LIMITS.linkText}" placeholder="${DEFAULTS.linkText}">${s.default_link_text ?? ""}</textarea>
          <label for="default_link_label">링크 버튼 문구</label>
          <input id="default_link_label" name="default_link_label" type="text" value="${s.default_link_label ?? ""}" maxlength="${DEFAULT_LIMITS.button}" placeholder="${DEFAULTS.linkLabel}">
          <label for="default_optional_prompt">이메일 요청 문구 (링크 + 선택 이메일)</label>
          <textarea id="default_optional_prompt" name="default_optional_prompt" maxlength="${DEFAULT_LIMITS.optionalPrompt}" placeholder="${DEFAULTS.optionalPrompt}">${s.default_optional_prompt ?? ""}</textarea>
          <details class="u-fold"><summary>설명</summary><p class="hint">무엇을 받는지 적고, 이메일로 실제 보내는 것만 약속하세요. "이메일로 보내 드릴게요"라고 하려면 <a href="#webhook">리드 웹훅</a>과 링크를 보내는 이메일이 있어야 해요.</p></details>
          <label for="default_optional_thanks">이메일 저장 후 답장</label>
          <textarea id="default_optional_thanks" name="default_optional_thanks" maxlength="${DEFAULT_LIMITS.optionalThanks}" placeholder="${DEFAULTS.optionalThanks}">${s.default_optional_thanks ?? ""}</textarea>
          <label for="default_thanks_button">그 답장 아래 버튼</label>
          <input id="default_thanks_button" name="default_thanks_button" type="text" value="${s.default_thanks_button ?? ""}" maxlength="${DEFAULT_LIMITS.button}" placeholder="${DEFAULTS.optionalThanksButton}">
          <h4>이미 이메일을 남긴 사람에게</h4>
          <details class="u-fold"><summary>설명</summary><p class="hint">저장하는 즉시 모든 캠페인에서 이메일 요청 대신 보내요. 한 번 누르면 <a href="#webhook">리드 웹훅</a>을 통해 예전에 남긴 이메일로 자료를 보내요. 웹훅이 없으면 아무것도 제안하지 않아요.</p></details>
          <label for="known_email_offer">제안 문구</label>
          <textarea id="known_email_offer" name="known_email_offer" maxlength="${DEFAULT_LIMITS.optionalPrompt}" placeholder="${DEFAULTS.knownEmailOffer}">${s.known_email_offer ?? ""}</textarea>
          <label for="known_email_button">버튼</label>
          <input id="known_email_button" name="known_email_button" type="text" value="${s.known_email_button ?? ""}" maxlength="${DEFAULT_LIMITS.button}" placeholder="${DEFAULTS.knownEmailButton}">
          <label for="known_email_thanks">누른 뒤 답장</label>
          <textarea id="known_email_thanks" name="known_email_thanks" maxlength="${DEFAULT_LIMITS.optionalPrompt}" placeholder="${DEFAULTS.knownEmailThanks}">${s.known_email_thanks ?? ""}</textarea>
          <p class="row"><button>저장</button>${savedNote(fresh.saved, "defaults")}</p>
        </form>
      </div>`,
    { nav: "settings", apps: ctx.env.APP_SWITCHER },
  );
}

function signupCheckCard(ctx: Ctx, notes: { error?: string; saved?: string | null }): Html {
  const s = ctx.settings;
  const url = s.signup_check_url;
  const missing = !url
    ? ""
    : !signupCheck(ctx)
      ? html`지금은 작동하지 않아요. 서명 시크릿이 없어요. <a href="#webhook">리드 웹훅</a>에서 설정하세요.`
      : !trackingBase(ctx)
        ? html`지금은 작동하지 않아요. <a href="#clicks">링크 클릭</a>을 집계하지 않고 있어요.`
        : "";
  return html`<div class="card" id="signup-check">
    <h3>가입 확인</h3>
    <details class="u-fold"><summary>기능</summary><p class="hint">링크가 이메일도 남길 수 있는 페이지로 이어질 때 써요. 처음 연 뒤 선택 이메일 요청을 잠시 기다렸다가, 그 페이지에서 가입한 사람에게는 보내지 않아요.
      선택 기능이고 주소가 비어 있으면 꺼져 있어요. 내 페이지와 서비스 쪽 작업도 필요해요: <a href="${WEBHOOK_DOCS}#signup-check" rel="noopener noreferrer" target="_blank">docs/lead-webhook.md</a>.</p></details>
    ${notes.error ? html`<div class="card errors"><p>${notes.error}</p></div>` : ""}
    ${missing ? html`<div class="card notice"><p>${missing}</p></div>` : ""}
    <form method="post" action="/dashboard/settings/signup-check">
      <label for="signup_url">확인 주소</label><input id="signup_url" name="url" type="url" value="${url ?? ""}" placeholder="https://">
      <label for="signup_wait">요청 전 대기 시간 (분)</label><input id="signup_wait" name="wait" type="number" min="${SIGNUP_WAIT.min}" max="${SIGNUP_WAIT.max}" value="${String(signupWait(s.signup_check_wait))}">
      <details class="u-fold"><summary>설명</summary><p class="hint">요청은 리드 웹훅 시크릿으로 서명돼요. 켜져 있는 동안 "링크 + 선택 이메일" 캠페인의 링크를 이메일 요청 대상자가 열면 <code>oc_ref</code>라는 무작위 코드가 붙어요. 누구인지는 드러나지 않아요.
        켠 뒤 DM이 시작된 사람부터 적용돼요. 주소가 ${String(SIGNUP_TIMEOUT / 1000)}초 안에 명확히 응답하지 않으면 요청을 보내요.</p></details>
      <p class="row"><button name="do" value="save">저장</button>${url ? html`<button class="danger" name="do" value="off">끄기</button>` : ""}${savedNote(notes.saved, "signup-check", "signup-check-off")}</p>
    </form>
  </div>`;
}

/** Checks the signup check's form. Returns the values to save, or the problem in words. */
function signupCheckFromForm(ctx: Ctx, form: FormData): { url: string; wait: string } | { error: string } {
  const url = String(form.get("url") ?? "").trim();
  const typed = String(form.get("wait") ?? "").trim();
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { error: "확인 주소를 https://로 시작하는 전체 주소로 입력하세요" };
  }
  if (parsed.protocol !== "https:") return { error: "확인 주소는 https://로 시작해야 해요" };
  if (url.length > 500) return { error: "주소가 너무 길어요." };
  const wait = Number(typed || SIGNUP_WAIT.default);
  if (!Number.isInteger(wait) || wait < SIGNUP_WAIT.min || wait > SIGNUP_WAIT.max) return { error: `대기 시간은 ${SIGNUP_WAIT.min}~${SIGNUP_WAIT.max} 사이의 정수(분)여야 해요.` };
  if (!ctx.env.LEAD_WEBHOOK_SECRET && !ctx.settings.lead_webhook_secret) return { error: "먼저 리드 웹훅 서명 시크릿을 설정하세요. 확인 요청이 그걸로 서명돼요." };
  return { url, wait: String(wait) };
}

/** Checks the webhook form. Returns the values to save, or the problem in words. */
function webhookFromForm(ctx: Ctx, form: FormData): { url: string; secret?: string } | { error: string } {
  const url = String(form.get("url") ?? "").trim();
  const secret = String(form.get("secret") ?? "").trim();
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { error: "리드를 보낼 주소를 https://로 시작하는 전체 주소로 입력하세요" };
  }
  if (parsed.protocol !== "https:") return { error: "이메일이 암호화되어 전달되도록 웹훅 주소는 https://로 시작해야 해요." };
  if (url.length > 500) return { error: "주소가 너무 길어요." };
  if (secret && secret.length < MIN_SECRET_LENGTH) return { error: `서명 시크릿은 ${MIN_SECRET_LENGTH}자 이상이어야 해요. 비밀번호 관리자의 생성기를 쓰면 좋아요.` };
  if (!secret && !ctx.settings.lead_webhook_secret && !ctx.env.LEAD_WEBHOOK_SECRET) return { error: "받는 쪽이 리드가 나에게서 왔는지 알 수 있도록 서명 시크릿도 정하세요." };
  return { url, secret: secret || undefined };
}

export async function settingsAction(ctx: Ctx, request: Request, what: string): Promise<Response> {
  const form = await request.formData();
  const pw = ctx.env.ADMIN_PASSWORD;
  const action = String(form.get("do") ?? "");
  const saved = (done: SavedForm, card: string) => redirect(`/dashboard/settings?saved=${done}#${card}`);
  if (what === "export") {
    if (action === "revoke") {
      await deleteSettings(ctx.db, ["export_key"]);
      return saved("export-off", "sheets");
    }
    await saveSettings(ctx.db, pw, { export_key: randomToken(24) });
    return saved("export", "sheets");
  }
  if (what === "api-token") {
    if (action === "revoke") {
      await deleteSettings(ctx.db, ["api_token_hash"]);
      return saved("api-token-off", "api-token");
    }
    const token = `oc_${randomToken(24)}`;
    const hash = await sha256Hex(token);
    await saveSettings(ctx.db, pw, { api_token_hash: hash });
    ctx.settings.api_token_hash = hash;
    return settingsPage(ctx, { apiToken: token });
  }
  if (what === "api-write-token") {
    if (action === "revoke") {
      await deleteSettings(ctx.db, ["api_write_token_hash"]);
      return saved("api-write-token-off", "api-write-token");
    }
    const token = `ocw_${randomToken(24)}`;
    const hash = await sha256Hex(token);
    await saveSettings(ctx.db, pw, { api_write_token_hash: hash });
    ctx.settings.api_write_token_hash = hash;
    return settingsPage(ctx, { apiWriteToken: token });
  }
  if (what === "webhook") {
    if (action === "off") {
      await deleteSettings(ctx.db, ["lead_webhook_url", "lead_webhook_secret"]);
      return saved("webhook-off", "webhook");
    }
    const values = webhookFromForm(ctx, form);
    if ("error" in values) return settingsPage(ctx, { webhookError: values.error });
    await saveSettings(ctx.db, pw, { lead_webhook_url: values.url, lead_webhook_secret: values.secret });
    return saved("webhook", "webhook");
  }
  if (what === "signup-check") {
    if (action === "off") {
      // signup_check_since stays, so the Cron still sends the asks that are waiting.
      await deleteSettings(ctx.db, ["signup_check_url", "signup_check_wait"]);
      return saved("signup-check-off", "signup-check");
    }
    const values = signupCheckFromForm(ctx, form);
    if ("error" in values) return settingsPage(ctx, { signupError: values.error });
    // Switched on from off: who it covers counts from now.
    const since = ctx.settings.signup_check_url ? {} : { signup_check_since: String(ctx.now()) };
    await saveSettings(ctx.db, pw, { signup_check_url: values.url, signup_check_wait: values.wait, ...since });
    return saved("signup-check", "signup-check");
  }
  if (what === "test-lead") {
    const checked = await checkTestLead(ctx, {
      email: String(form.get("email") ?? ""),
      name: String(form.get("name") ?? ""),
      campaignId: Number(form.get("campaign_id")) || 0,
    });
    if ("error" in checked) return settingsPage(ctx, { webhookError: checked.error });
    const { id } = await sendTestLead(ctx, checked);
    return redirect(`/dashboard/settings?test=${encodeURIComponent(id)}#webhook`);
  }
  if (what === "alerts") {
    if (action === "off") {
      await deleteSettings(ctx.db, ["alert_url", "alert_format", "alert_state", "alerts_at", "heartbeat_url", "heartbeat_at", "heartbeat_problem", "heartbeat_fail_at", "heartbeat_failed_at"]);
      return saved("alerts-off", "alerts");
    }
    const values = alertsFromForm(form);
    if ("error" in values) return settingsPage(ctx, { alertError: values.error });
    const emptied = (["alert_url", "heartbeat_url"] as const).filter((k) => !values[k]);
    await deleteSettings(ctx.db, [...emptied, ...(values.heartbeat_url ? [] : (["heartbeat_at", "heartbeat_problem"] as const))]);
    await saveSettings(ctx.db, pw, { alert_format: values.alert_format, ...(values.alert_url ? { alert_url: values.alert_url } : {}), ...(values.heartbeat_url ? { heartbeat_url: values.heartbeat_url } : {}) });
    return saved("alerts", "alerts");
  }
  if (what === "test-alert") {
    const sent = await sendTestAlert(ctx);
    if (!sent) return settingsPage(ctx, { alertError: "먼저 알림 URL을 저장하세요." });
    return redirect(`/dashboard/settings?alert_test=${encodeURIComponent(sent.id)}#alerts`);
  }
  if (what === "likes") {
    if (action === "on") await saveSettings(ctx.db, pw, { like_comments: "on" });
    else await deleteSettings(ctx.db, ["like_comments", "like_problem"]);
    return saved("likes", "likes");
  }
  if (what === "follow-gate") {
    const wanted = Number(form.get("follow_gate_percent"));
    const percent = (GATE_PERCENTS as readonly number[]).includes(wanted) ? wanted : 0;
    const asks = GATE_DEFAULTS.map((d, i) => {
      const text = String(form.get(`gate_text_${i + 1}`) ?? "").trim().slice(0, GATE_LIMITS.text);
      const button = String(form.get(`gate_button_${i + 1}`) ?? "").trim().slice(0, GATE_LIMITS.button);
      // Only the owner's own words are kept, so a later change of the defaults reaches the rest.
      return { ...(text && text !== d.text ? { text } : {}), ...(button && button !== d.button ? { button } : {}) };
    });
    const before = gateConfig(ctx.settings);
    // Switched on from off, a new run starts: who it covers counts from now.
    const since = percent && !before.percent ? { follow_gate_since: String(ctx.now()) } : {};
    // The test's results cover the time half of the people were asked, and no longer.
    const starts = percent === 50 && before.percent !== 50;
    const split = {
      ...(starts ? { follow_gate_split_since: String(ctx.now()) } : {}),
      ...(before.percent === 50 && percent !== 50 ? { follow_gate_split_until: String(ctx.now()) } : {}),
    };
    if (starts) await deleteSettings(ctx.db, ["follow_gate_split_until"]);
    if (asks.every((a) => !Object.keys(a).length)) await deleteSettings(ctx.db, ["follow_gate_asks"]);
    await saveSettings(ctx.db, pw, {
      follow_gate_percent: String(percent),
      ...since,
      ...split,
      ...(asks.some((a) => Object.keys(a).length) ? { follow_gate_asks: JSON.stringify(asks) } : {}),
    });
    if (percent !== before.percent) await log(ctx, { kind: "follow", outcome: "saved", reason: `팔로우 게이트: ${GATE_CHOICES.find(([v]) => v === percent)![1]}` });
    return saved("follow-gate", "follow-gate");
  }
  if (what === "clicks") {
    if (action === "off") await saveSettings(ctx.db, pw, { click_tracking: "off" });
    else await deleteSettings(ctx.db, ["click_tracking"]);
    return saved("clicks", "clicks");
  }
  if (what === "own-device") {
    if (action === "off") {
      await deleteSettings(ctx.db, ["own_device_token"]);
      return saved("own-device-off", "own-devices");
    }
    await saveSettings(ctx.db, pw, { own_device_token: randomToken(24) });
    return saved("own-device", "own-devices");
  }
  if (what === "own-accounts") {
    const typed = String(form.get("own_accounts") ?? "");
    const words = typed.split(/[\s,]+/).filter(Boolean);
    const names = [...new Set(words.map(usernameFrom))];
    const bad = words.filter((w) => !usernameFrom(w));
    const problem = bad.length
      ? `인스타그램 사용자명이 아니에요: ${bad.slice(0, 3).join(", ")}`
      : names.length > OWN_ACCOUNTS_MAX
        ? `계정은 최대 ${OWN_ACCOUNTS_MAX}개까지예요.`
        : null;
    if (problem) return settingsPage(ctx, { accountsError: problem, accountsTyped: typed });
    const before = ownAccounts(ctx.settings);
    const accounts = [];
    for (const name of names as string[]) {
      // What OwnChats already holds under this name, plus the ids it had noted: old comments go after 30 days.
      const ids = [...(before.find((a) => a.name === name)?.ids ?? []), ...(await findPersonByUsername(ctx, name))];
      accounts.push({ name, ids: [...new Set(ids)] });
    }
    if (accounts.length) await saveOwnAccounts(ctx, accounts);
    else await deleteSettings(ctx.db, ["own_accounts"]);
    return saved("own-accounts", "own-accounts");
  }
  if (what === "time-zone") {
    const tz = String(form.get("time_zone") ?? "").trim();
    if (!isTimeZone(tz)) return redirect("/dashboard/settings#time-zone");
    await saveSettings(ctx.db, pw, { time_zone: tz });
    return saved("time-zone", "time-zone");
  }
  if (what === "shortcuts") {
    const shortcuts = parseKeywords(String(form.get("shortcut_keywords") ?? "").slice(0, 300));
    if (shortcuts.length) await saveSettings(ctx.db, pw, { shortcut_keywords: shortcuts.join(", ") });
    else await deleteSettings(ctx.db, ["shortcut_keywords"]);
    return saved("shortcuts", "shortcuts");
  }
  if (what === "contact") {
    const field = (k: string, max: number) => String(form.get(k) ?? "").trim().slice(0, max);
    await saveSettings(ctx.db, pw, { contact: field("contact", 200), sender_name: field("sender_name", 100), sender_address: field("sender_address", 300) });
    return saved("contact", "sender");
  }
  if (what === "defaults") {
    const values = {
      default_link_text: String(form.get("default_link_text") ?? "").trim().slice(0, DEFAULT_LIMITS.linkText),
      default_link_label: String(form.get("default_link_label") ?? "").trim().slice(0, DEFAULT_LIMITS.button),
      default_optional_prompt: String(form.get("default_optional_prompt") ?? "").trim().slice(0, DEFAULT_LIMITS.optionalPrompt),
      default_optional_thanks: String(form.get("default_optional_thanks") ?? "").trim().slice(0, DEFAULT_LIMITS.optionalThanks),
      default_thanks_button: String(form.get("default_thanks_button") ?? "").trim().slice(0, DEFAULT_LIMITS.button),
      known_email_offer: String(form.get("known_email_offer") ?? "").trim().slice(0, DEFAULT_LIMITS.optionalPrompt),
      known_email_button: String(form.get("known_email_button") ?? "").trim().slice(0, DEFAULT_LIMITS.button),
      known_email_thanks: String(form.get("known_email_thanks") ?? "").trim().slice(0, DEFAULT_LIMITS.optionalPrompt),
    };
    const keys = Object.keys(values) as Array<keyof typeof values>;
    // An emptied field goes back to OwnChats' own wording.
    await deleteSettings(ctx.db, keys.filter((k) => !values[k]));
    await saveSettings(ctx.db, pw, Object.fromEntries(keys.filter((k) => values[k]).map((k) => [k, values[k]])));
    return saved("defaults", "defaults");
  }
  return new Response("찾을 수 없어요", { status: 404 });
}
