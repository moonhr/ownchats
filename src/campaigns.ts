import { commentMatch, matchesKeyword, parseKeywords, withoutKeywords, type Strength } from "./match";
import { plainText, type Button, type OutMessage } from "./meta/client";

/**
 * none: link only. optional: the link, plus an optional "reply with your email".
 * first: ask for the email, re-ask once, then send the link either way.
 */
export type EmailMode = "none" | "optional" | "first";
export const EMAIL_MODES: EmailMode[] = ["none", "optional", "first"];

export interface Link {
  label: string;
  url: string;
}

export interface Campaign {
  id: number;
  name: string;
  /** The video this campaign is for, in the owner's own numbering (for example SF-14). Empty: none. */
  videoId: string;
  /** The campaign's post is a Trial Reel. Meta's API doesn't say which posts are, so the owner or their tool does. */
  trial: boolean;
  /** For a trial copy of an earlier video: that video's id, in the same numbering. Empty: none. Set only on a trial. */
  trialOf: string;
  keywords: string[];
  anyComment: boolean;
  /** The one post this campaign watches; null for all posts, or while it waits for the next post. */
  mediaId: string | null;
  mediaLabel: string | null;
  /**
   * Set while the campaign waits for the next post: it then attaches to the first
   * post published after this time (Unix ms). Null once attached, and for every
   * other campaign.
   */
  nextPostAfter: number | null;
  publicReplies: string[];
  /** Index of the public reply used last, so the next one differs. */
  replyCursor: number;
  openingText: string;
  openingButton: string;
  emailMode: EmailMode;
  emailPrompt: string;
  emailReask: string;
  emailThanks: string;
  optionalPrompt: string;
  optionalThanks: string;
  /** Label of the button under the thank-you that opens the privacy page. Empty: no button. */
  optionalThanksButton: string;
  consentText: string;
  /** Sent to the lead webhook as campaign.email_tag, so the owner's email tool can pick the sequence. Empty: none. */
  emailTag: string;
  linkText: string;
  links: Link[];
  /** What the first link leads to, in words, for the lead webhook's email. Empty: none. */
  linkTitle: string;
  /**
   * Before the link (and the email step), ask Meta whether the person follows the
   * account, and ask them to follow first if not. Needs the opening button: Meta
   * only answers once the person has tapped or written.
   */
  followCheck: boolean;
  /** Sent with the follow button when they don't follow. */
  followPrompt: string;
  /** Sent once more when they tap the follow button but still don't follow. */
  followReask: string;
  followButton: string;
  dmKeyword: boolean;
  active: boolean;
  createdAt: number;
  updatedAt: number;
}

interface CampaignRow {
  id: number;
  name: string;
  video_id: string;
  trial: number;
  trial_of: string;
  keywords: string;
  any_comment: number;
  media_id: string | null;
  media_label: string | null;
  next_post_after: number | null;
  public_replies: string;
  reply_cursor: number;
  opening_text: string;
  opening_button: string;
  email_mode: string;
  email_prompt: string;
  email_reask: string;
  email_thanks: string;
  optional_prompt: string;
  optional_thanks: string;
  optional_thanks_button: string;
  consent_text: string;
  email_tag: string;
  link_text: string;
  links: string;
  link_title: string;
  follow_check: number;
  follow_prompt: string;
  follow_reask: string;
  follow_button: string;
  dm_keyword: number;
  active: number;
  created_at: number;
  updated_at: number;
}

function fromRow(r: CampaignRow): Campaign {
  return {
    id: r.id,
    name: r.name,
    videoId: r.video_id ?? "",
    trial: !!r.trial,
    trialOf: r.trial_of ?? "",
    keywords: JSON.parse(r.keywords) as string[],
    anyComment: !!r.any_comment,
    mediaId: r.media_id,
    mediaLabel: r.media_label,
    nextPostAfter: r.next_post_after,
    publicReplies: JSON.parse(r.public_replies) as string[],
    replyCursor: r.reply_cursor,
    openingText: r.opening_text,
    openingButton: r.opening_button,
    emailMode: (EMAIL_MODES as string[]).includes(r.email_mode) ? (r.email_mode as EmailMode) : "none",
    emailPrompt: r.email_prompt,
    emailReask: r.email_reask,
    emailThanks: r.email_thanks,
    optionalPrompt: r.optional_prompt,
    optionalThanks: r.optional_thanks,
    optionalThanksButton: r.optional_thanks_button ?? "",
    consentText: r.consent_text,
    emailTag: r.email_tag,
    linkText: r.link_text,
    links: JSON.parse(r.links) as Link[],
    linkTitle: r.link_title,
    followCheck: !!r.follow_check,
    followPrompt: r.follow_prompt,
    followReask: r.follow_reask,
    followButton: r.follow_button,
    dmKeyword: !!r.dm_keyword,
    active: !!r.active,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** The form's value for "the next post you publish". */
export const NEXT_POST = "next";

/** A campaign on every post: no post chosen, and not waiting for the next one. */
export function onAllPosts(c: Pick<Campaign, "mediaId" | "nextPostAfter">): boolean {
  return c.mediaId === null && c.nextPostAfter === null;
}

/** A post's caption, shortened, as the form lists it and as a campaign keeps it. */
export function postLabel(m: { id: string; caption?: string | null }): string {
  const c = (m.caption || "").replace(/\s+/g, " ").trim();
  return c ? (c.length > 70 ? `${c.slice(0, 70)}...` : c) : `Post ${m.id}`;
}

export async function listCampaigns(db: D1Database, activeOnly = false): Promise<Campaign[]> {
  const sql = activeOnly ? "SELECT * FROM campaigns WHERE active = 1 ORDER BY id" : "SELECT * FROM campaigns ORDER BY id";
  const { results } = await db.prepare(sql).all<CampaignRow>();
  return results.map(fromRow);
}

export async function getCampaign(db: D1Database, id: number): Promise<Campaign | null> {
  const row = await db.prepare("SELECT * FROM campaigns WHERE id = ?").bind(id).first<CampaignRow>();
  return row ? fromRow(row) : null;
}

/** Wording a new campaign starts with, so it works without editing. */
export const DEFAULTS = {
  publicReplies: [
    "보내드렸어요! DM 확인해 주세요. 메시지 요청함에 있을 수도 있어요 💌",
    "방금 DM으로 보냈어요. 안 보이면 메시지 요청함을 확인해 주세요!",
    "전송 완료! DM(또는 메시지 요청함)을 확인해 주세요 🙌",
  ],
  openingText: "{name}님 안녕하세요! 댓글 고마워요. 아래 버튼을 누르면 바로 보내드릴게요.",
  openingButton: "링크 받기",
  emailReask: "음, 이메일 주소가 아닌 것 같아요. 다시 입력해 주실래요? (아무 말이나 보내 주시면 그냥 링크를 보내드릴게요.)",
  emailThanks: "고마워요! 여기 있어요:",
  // The email questions say what people will get and that they can unsubscribe. They
  // don't name the sender: the DM comes from the sender's own account.
  emailPrompt: "이메일 주소를 알려 주세요! 링크는 여기로 보내드리고, 새 소식이 나오면 이메일로도 보내드릴게요. 언제든 수신 거부할 수 있어요.",
  optionalPrompt: "이런 소식 더 받고 싶으세요? 이메일 주소를 답장으로 보내 주시면 새 소식이 나올 때마다 보내드릴게요. 언제든 수신 거부할 수 있어요.",
  optionalThanks: "고마워요, 등록됐어요!",
  optionalThanksButton: "개인정보 처리방침",
  linkText: "여기 있어요:",
  linkLabel: "열기",
  followPrompt: "{name}님, 거의 다 됐어요! 먼저 팔로우하고 버튼을 누르면 보내드릴게요.",
  followReask: "아직 팔로우가 확인되지 않아요. 반영까지 조금 걸릴 수 있어요. 팔로우하고 버튼을 다시 눌러 주세요.",
  followButton: "팔로우했어요",
  // For someone who already gave their email on an earlier campaign: offered in place of the email ask.
  knownEmailOffer: "이것도 이메일로 받아 보실래요? 전에 알려 주신 이메일로 보내드릴게요.",
  knownEmailButton: "이메일로 받기",
  knownEmailThanks: "보냈어요. 메일함을 확인해 주세요.",
};

/**
 * The wording a new campaign starts with where the owner chose their own in
 * Settings ("Defaults for new campaigns"): the message with the link, the first
 * link's button label, the optional email ask, and its thank-you and button. Anything left empty there is
 * OwnChats' own.
 */
export function ownDefaults(s: {
  default_optional_prompt?: string;
  default_optional_thanks?: string;
  default_thanks_button?: string;
  default_link_label?: string;
  default_link_text?: string;
}): { optionalPrompt: string; optionalThanks: string; optionalThanksButton: string; linkLabel: string; linkText: string } {
  return {
    linkText: s.default_link_text || DEFAULTS.linkText,
    optionalPrompt: s.default_optional_prompt || DEFAULTS.optionalPrompt,
    optionalThanks: s.default_optional_thanks || DEFAULTS.optionalThanks,
    optionalThanksButton: s.default_thanks_button || DEFAULTS.optionalThanksButton,
    linkLabel: s.default_link_label || DEFAULTS.linkLabel,
  };
}

/**
 * OwnChats' own privacy page, which shows the sender's name and mailing address
 * from Settings. Null until the Worker's address is known.
 */
export function privacyUrl(s: { base_url?: string }): string | null {
  return s.base_url ? `${s.base_url}/privacy` : null;
}

// Meta's limits: 640 characters of text in a button template, 1000 in a text
// message, up to 3 buttons, and 20 characters per button label.
const MAX_TEMPLATE_TEXT = 640;
const MAX_TEXT = 1000;
const MAX_BUTTON = 20;
const MAX_LINKS = 3;
/** Limits for the owner's own defaults in Settings, the same as a campaign's. */
export const DEFAULT_LIMITS = { linkText: MAX_TEMPLATE_TEXT, optionalPrompt: MAX_TEXT, optionalThanks: MAX_TEMPLATE_TEXT, button: MAX_BUTTON };
const MAX_EMAIL_TAG = 100;
const MAX_LINK_TITLE = 200;
const MAX_VIDEO_ID = 40;
/** A video id: letters, digits, dots, dashes and underscores, starting with a letter or digit ("SF-14"). */
const VIDEO_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/**
 * Room kept for each link in a text message: with click counting on, the link goes
 * out as the Worker's own /go/ address, which may be longer than the link itself.
 */
const TRACKED_URL_ROOM = 100;

export type CampaignInput = Omit<Campaign, "id" | "replyCursor" | "createdAt" | "updatedAt">;

/**
 * Reads the dashboard form. Returns the input and a list of problems, in plain words.
 * Choosing the next post sets `nextPostAfter` to `now`; saving keeps an earlier time
 * if the campaign was already waiting.
 */
export function campaignFromForm(form: FormData, now: number): { input: CampaignInput; errors: string[] } {
  const text = (k: string) => String(form.get(k) ?? "").trim();
  const lines = (k: string) =>
    text(k)
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
  const post = text("media_id");
  const mediaId = post && post !== "all" && post !== NEXT_POST ? post : null;
  const mode = text("email_mode");
  const links: Link[] = [];
  for (let i = 0; i < MAX_LINKS; i++) {
    const url = text(`link_url_${i}`);
    if (url) links.push({ url, label: text(`link_label_${i}`) });
  }
  const input: CampaignInput = {
    name: text("name"),
    videoId: text("video_id"),
    trial: form.get("trial") === "on",
    trialOf: text("trial_of"),
    keywords: parseKeywords(text("keywords")),
    anyComment: form.get("any_comment") === "on",
    mediaId,
    mediaLabel: mediaId ? text("media_label") || null : null,
    nextPostAfter: post === NEXT_POST ? now : null,
    publicReplies: lines("public_replies"),
    openingText: text("opening_text"),
    openingButton: text("opening_button"),
    emailMode: (EMAIL_MODES as string[]).includes(mode) ? (mode as EmailMode) : "none",
    emailPrompt: text("email_prompt"),
    emailReask: text("email_reask"),
    emailThanks: text("email_thanks"),
    optionalPrompt: text("optional_prompt"),
    optionalThanks: text("optional_thanks"),
    optionalThanksButton: text("optional_thanks_button"),
    consentText: text("consent_text"),
    emailTag: text("email_tag"),
    linkText: text("link_text"),
    links,
    linkTitle: text("link_title"),
    followCheck: form.get("follow_check") === "on",
    followPrompt: text("follow_prompt"),
    followReask: text("follow_reask"),
    followButton: text("follow_button"),
    dmKeyword: form.get("dm_keyword") === "on",
    active: form.get("active") === "on",
  };
  return { input, errors: validateCampaign(input) };
}

export function validateCampaign(c: CampaignInput): string[] {
  const errors: string[] = [];
  const longest = (...texts: string[]) => Math.max(...texts.map((t) => fill(t, {}).length));
  if (!c.name) errors.push("캠페인 이름을 입력하세요.");
  if (!c.anyComment && c.keywords.length === 0) errors.push("키워드를 하나 이상 넣거나 \"모든 댓글\"을 켜세요.");
  if (c.anyComment && onAllPosts(c)) errors.push("\"모든 댓글\"은 모든 게시물이 아니라 게시물 하나를 골라야 해요.");

  if (c.links.length === 0) errors.push("보낼 링크를 넣으세요.");
  for (const l of c.links) {
    try {
      const u = new URL(l.url);
      if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error();
    } catch {
      errors.push(`"${l.url}"은 올바른 주소가 아니에요. 링크는 https://로 시작해야 해요`);
    }
    if (l.label.length > MAX_BUTTON) errors.push(`버튼 문구는 ${MAX_BUTTON}자 이하여야 해요 ("${l.label}").`);
  }
  const buttons = usesButtons(c.links);
  if (c.links.some((l) => l.label) && !buttons) errors.push("모든 링크에 버튼 문구를 넣거나, 모두 비우세요 (비우면 링크가 메시지 안에 들어가요).");
  if (buttons && !c.linkText) errors.push("링크 버튼과 함께 보낼 메시지를 쓰세요.");
  const linkLimit = buttons ? MAX_TEMPLATE_TEXT : MAX_TEXT - c.links.reduce((n, l) => n + Math.max(l.url.length, TRACKED_URL_ROOM) + 1, 0);
  const withAsk = linkBody(c, c.linkText, c.emailMode === "optional" ? c.optionalPrompt : "");
  if (longest(withAsk, c.emailMode === "first" ? linkBody(c, c.emailThanks) : "") > linkLimit) {
    const parts = [titleLine(c) && "링크 제목", c.emailMode === "optional" && "이메일 요청 문구"].filter(Boolean).join("와 ");
    errors.push(`링크 메시지는 ${parts ? `${parts} 포함 ` : ""}${linkLimit}자 이하여야 해요.`);
  }

  if (c.openingButton) {
    if (!c.openingText) errors.push("버튼과 함께 보낼 첫 메시지를 쓰세요.");
    if (longest(c.openingText) > MAX_TEMPLATE_TEXT) errors.push(`첫 메시지는 ${MAX_TEMPLATE_TEXT}자 이하여야 해요.`);
    if (c.openingButton.length > MAX_BUTTON) errors.push(`첫 DM 버튼 문구는 ${MAX_BUTTON}자 이하여야 해요.`);
  }
  if (c.emailMode === "first") {
    if (!c.emailPrompt) errors.push("이메일 질문을 쓰고, 무엇을 받게 되는지 적어 주세요.");
    if (!c.emailReask) errors.push("답이 이메일이 아닐 때 보낼 답장을 쓰세요.");
    if (longest(c.emailPrompt, c.emailReask) > MAX_TEXT) errors.push(`이메일 메시지는 ${MAX_TEXT}자 이하여야 해요.`);
  }
  if (c.emailMode === "optional") {
    if (!c.optionalPrompt) errors.push("선택 이메일 요청 문구를 쓰고, 무엇을 받게 되는지 적어 주세요.");
    const thanksLimit = c.optionalThanksButton ? MAX_TEMPLATE_TEXT : MAX_TEXT;
    if (longest(c.optionalPrompt) > MAX_TEXT) errors.push(`이메일 요청 문구는 ${MAX_TEXT}자 이하여야 해요.`);
    if (longest(c.optionalThanks) > thanksLimit) errors.push(`감사 메시지는 ${thanksLimit}자 이하여야 해요.`);
    if (c.optionalThanksButton.length > MAX_BUTTON) errors.push(`감사 메시지 버튼 문구는 ${MAX_BUTTON}자 이하여야 해요.`);
  }
  if (c.followCheck) {
    if (!c.openingButton) {
      errors.push("팔로우 확인에는 첫 DM 버튼이 필요해요. Meta는 상대가 버튼을 누르거나 메시지를 보낸 뒤에만 팔로우 여부를 알려 줘요.");
    }
    if (!c.followPrompt || !c.followReask) errors.push("팔로우 메시지 두 개(요청, 눌렀지만 팔로우 안 했을 때)를 모두 쓰세요.");
    if (longest(c.followPrompt, c.followReask) > MAX_TEMPLATE_TEXT) errors.push(`팔로우 메시지는 ${MAX_TEMPLATE_TEXT}자 이하여야 해요.`);
    if (!c.followButton) errors.push("팔로우 버튼 문구를 넣으세요.");
    if (c.followButton.length > MAX_BUTTON) errors.push(`팔로우 버튼 문구는 ${MAX_BUTTON}자 이하여야 해요.`);
  }
  if (c.publicReplies.some((r) => r.length > 300)) errors.push("공개 답글은 각각 300자 미만이어야 해요.");
  if (c.emailTag.length > MAX_EMAIL_TAG) errors.push(`이메일 태그는 ${MAX_EMAIL_TAG}자 미만이어야 해요.`);
  if (c.videoId.length > MAX_VIDEO_ID) errors.push(`영상 ID는 ${MAX_VIDEO_ID}자 미만이어야 해요.`);
  else if (c.videoId && !VIDEO_ID.test(c.videoId)) errors.push(`영상 ID에는 영문, 숫자, 점, 하이픈, 밑줄만 쓸 수 있어요. 예: SF-14 ("${c.videoId}").`);
  if (c.trialOf) {
    if (c.trialOf.length > MAX_VIDEO_ID) errors.push(`원본 영상 ID는 ${MAX_VIDEO_ID}자 미만이어야 해요.`);
    else if (!VIDEO_ID.test(c.trialOf)) errors.push(`원본 영상 ID에는 영문, 숫자, 점, 하이픈, 밑줄만 쓸 수 있어요. 예: SF-9 ("${c.trialOf}").`);
    else if (c.trialOf.toLowerCase() === c.videoId.toLowerCase()) errors.push("영상이 자기 자신의 체험판일 수는 없어요.");
    if (!c.trial) errors.push("체험판 릴스만 다른 영상의 체험판이 될 수 있어요. \"체험판 릴스\"를 체크하거나 \"원본 영상\"을 비우세요.");
  }
  if (c.linkTitle.length > MAX_LINK_TITLE) errors.push(`링크 제목은 ${MAX_LINK_TITLE}자 미만이어야 해요.`);
  return errors;
}

export async function saveCampaign(db: D1Database, c: CampaignInput, id: number | null, now: number): Promise<number> {
  const values = [
    c.name,
    c.videoId,
    c.trial ? 1 : 0,
    c.trialOf,
    JSON.stringify(c.keywords),
    c.anyComment ? 1 : 0,
    c.mediaId,
    c.mediaLabel,
    JSON.stringify(c.publicReplies),
    c.openingText,
    c.openingButton,
    c.emailMode,
    c.emailPrompt,
    c.emailReask,
    c.emailThanks,
    c.optionalPrompt,
    c.optionalThanks,
    c.optionalThanksButton,
    c.consentText,
    c.emailTag,
    c.linkText,
    JSON.stringify(c.links),
    c.linkTitle,
    c.followCheck ? 1 : 0,
    c.followPrompt,
    c.followReask,
    c.followButton,
    c.dmKeyword ? 1 : 0,
    c.active ? 1 : 0,
  ];
  const columns = `name, video_id, trial, trial_of, keywords, any_comment, media_id, media_label, public_replies, opening_text, opening_button, email_mode,
    email_prompt, email_reask, email_thanks, optional_prompt, optional_thanks, optional_thanks_button, consent_text, email_tag, link_text, links, link_title,
    follow_check, follow_prompt, follow_reask, follow_button, dm_keyword, active`;
  if (id === null) {
    const row = await db
      // reply_cursor -1: no public reply used yet, so any variant can come first.
      .prepare(
        `INSERT INTO campaigns (${columns}, next_post_after, reply_cursor, created_at, updated_at, active_changed_at)
         VALUES (${values.map(() => "?").join(", ")}, ?, -1, ?, ?, ?) RETURNING id`,
      )
      .bind(...values, c.nextPostAfter, now, now, now)
      .first<{ id: number }>();
    return row!.id;
  }
  const sets = columns
    .split(",")
    .map((c) => `${c.trim()} = ?`)
    .join(", ");
  await db
    // A campaign already waiting keeps the time it started waiting, so a post published since still counts.
    // SQLite reads the old row in every SET expression, so `active != ?` compares with the state before the save.
    .prepare(
      `UPDATE campaigns SET ${sets}, next_post_after = CASE WHEN ? IS NULL THEN NULL ELSE COALESCE(next_post_after, ?) END,
       active_changed_at = CASE WHEN active != ? THEN ? ELSE active_changed_at END, updated_at = ? WHERE id = ?`,
    )
    .bind(...values, c.nextPostAfter, c.nextPostAfter, c.active ? 1 : 0, now, now, id)
    .run();
  return id;
}

/**
 * A new name, links, link title, keyword list, video id and Trial Reel marks, through the API. Only these columns (and
 * `updated_at`), like the switch, so it can't undo another edit saved in the dashboard meanwhile.
 */
export async function updateCampaignFromApi(db: D1Database, id: number, c: Pick<CampaignInput, "name" | "links" | "linkTitle" | "keywords" | "videoId" | "trial" | "trialOf">, now: number): Promise<void> {
  await db
    .prepare("UPDATE campaigns SET name = ?1, link_title = ?2, keywords = ?3, video_id = ?4, trial = ?5, trial_of = ?6, links = ?7, updated_at = ?8 WHERE id = ?9")
    .bind(c.name, c.linkTitle, JSON.stringify(c.keywords), c.videoId, c.trial ? 1 : 0, c.trialOf, JSON.stringify(c.links), now, id)
    .run();
}

/** The on/off switch. Only this column, so it can't undo an edit saved in another tab. */
export async function setCampaignActive(db: D1Database, id: number, active: boolean, now: number): Promise<void> {
  // The switch time moves only when the state does, so a second click or an old tab keeps the first time.
  await db
    .prepare("UPDATE campaigns SET active_changed_at = CASE WHEN active != ?1 THEN ?2 ELSE active_changed_at END, active = ?1, updated_at = ?2 WHERE id = ?3")
    .bind(active ? 1 : 0, now, id)
    .run();
}

/**
 * Whether the shortcut keywords from Settings apply to this campaign: a keyword
 * campaign on one post, or waiting for one. A shortcut is shared by every campaign,
 * so it can't tell which link someone wants on its own: on a post it means that
 * post's campaign, and an all-posts campaign would answer it on every post.
 */
export function answersShortcuts(c: Pick<Campaign, "anyComment" | "mediaId" | "nextPostAfter">): boolean {
  return !c.anyComment && !onAllPosts(c);
}

/**
 * A campaign's own keywords, less the shortcuts, even when it lists one itself: what
 * comments are first matched against and what counts as its DM keyword. A shortcut
 * picks out no campaign, so it does neither. Attaching to the next post is the
 * exception and reads every keyword the campaign lists (`postFor`).
 */
export function ownKeywords(c: Pick<Campaign, "keywords">, shortcuts: string[]): string[] {
  return withoutKeywords(c.keywords, shortcuts);
}

/**
 * Whether a comment is one of the shortcut keywords. An emoji shortcut (🙌) counts
 * anywhere in the comment. A word shortcut (SKILL) follows the comment rule, the
 * comment being that word give or take a few words, and must be spelled exactly:
 * a shortcut is a common word shared by every post, so "I still don't get it"
 * must not read as SKILL one letter off, nor "what skill do I need for this?" as
 * asking for the link.
 */
export function shortcutMatch(text: string, shortcuts: string[]): boolean {
  return commentMatch(text, shortcuts) === "exact";
}

/**
 * The campaign a comment belongs to. A keyword campaign takes a comment that is
 * its keyword, give or take a few words, spacing and one letter (the comment rule,
 * `commentMatch`); a longer comment that only mentions it is left for To check.
 * A one-post campaign wins over an all-posts one, and a keyword campaign wins over
 * an any-comment one; then a comment that spells the keyword exactly wins over one
 * a letter off, and then the oldest campaign wins.
 * A campaign waiting for the next post matches nothing until it is attached.
 * Only when no campaign takes the comment this way are the shortcut keywords
 * (`shortcuts`, from Settings) tried (`shortcutMatch`), and then only for a keyword
 * campaign on this very post: so "AGENTS 🙌" still goes to the AGENTS campaign.
 */
export function matchComment(campaigns: Campaign[], mediaId: string, text: string, shortcuts: string[] = []): Campaign | null {
  const on = campaigns.filter((c) => c.active && (c.mediaId === mediaId || onAllPosts(c)));
  const strength = new Map<number, Strength>();
  const candidates = on.filter((c) => {
    if (c.anyComment) return true;
    const s = commentMatch(text, ownKeywords(c, shortcuts));
    if (s) strength.set(c.id, s);
    return s !== null;
  });
  if (!candidates.length && shortcuts.length && shortcutMatch(text, shortcuts)) {
    candidates.push(...on.filter((c) => c.mediaId === mediaId && answersShortcuts(c)));
  }
  const rank = (c: Campaign) => (c.mediaId ? 0 : 2) + (c.anyComment ? 1 : 0);
  const typo = (c: Campaign) => (strength.get(c.id) === "typo" ? 1 : 0);
  candidates.sort((a, b) => rank(a) - rank(b) || typo(a) - typo(b) || a.id - b.id);
  return candidates[0] ?? null;
}

/** The campaign a DM keyword belongs to (any-comment campaigns have no DM keyword, and shortcuts are never one). */
export function matchDm(campaigns: Campaign[], text: string, shortcuts: string[] = []): Campaign | null {
  return campaigns.find((c) => c.active && c.dmKeyword && !c.anyComment && matchesKeyword(text, ownKeywords(c, shortcuts))) ?? null;
}

/** Who a message is for, as far as OwnChats knows. */
export interface Person {
  name?: string | null;
  username?: string | null;
}

/**
 * Fills {name} and {username}. {name} is the person's Instagram name when Meta
 * shares it, otherwise their username; with neither, "there" ("Hey there!").
 */
export function fill(text: string, p: Person): string {
  const username = p.username?.trim() || "";
  const name = p.name?.trim() || username || "there";
  return text.replace(/\{\s*name\s*\}/gi, name).replace(/\{\s*username\s*\}/gi, username || "there");
}

/**
 * opened: first DM with the button sent. awaiting_follow, follow_reasked: asked to
 * follow, once or twice. awaiting_email, reasked: email first. awaiting_open: link
 * sent, the optional email ask follows its first open. optional_email: link sent
 * and email asked for, an email reply still welcome. done: link sent.
 */
export type ConversationState =
  | "opened"
  | "awaiting_follow"
  | "follow_reasked"
  | "awaiting_email"
  | "reasked"
  | "awaiting_open"
  | "optional_email"
  | "done";

/** The states in which the person has the link. */
export const LINK_STATES: ConversationState[] = ["awaiting_open", "optional_email", "done"];

function usesButtons(links: Link[]): boolean {
  return links.length > 0 && links.length <= MAX_LINKS && links.every((l) => l.label);
}

/**
 * The guide's title, on its own line under the link message, so two guides sent to
 * one person never look like one sent twice. Only with a single link: the title
 * names the first link, and would mislabel the others.
 */
function titleLine(c: Pick<Campaign, "links" | "linkTitle">): string {
  return c.links.length === 1 ? c.linkTitle.trim() : "";
}

/** The link message's text: the message, the guide's title on its own line, then anything after it (the email line). */
function linkBody(c: Pick<Campaign, "links" | "linkTitle">, text: string, after = ""): string {
  const head = [text, titleLine(c)].filter(Boolean).join("\n");
  return [head, after].filter(Boolean).join("\n\n");
}

/** The link message: buttons when every link has a label, otherwise the links in the text. */
export function linkMessage(c: Campaign, p: Person, text = c.linkText, after = ""): OutMessage {
  const body = linkBody(c, fill(text, p), fill(after, p));
  if (usesButtons(c.links)) {
    const buttons: Button[] = c.links.map((l) => ({ type: "web_url", title: fill(l.label, p), url: l.url }));
    return { kind: "buttons", text: body, buttons };
  }
  return { kind: "text", text: [body, ...c.links.map((l) => l.url)].filter(Boolean).join("\n") };
}

/**
 * The link. In "link plus optional email" mode the email ask comes with it: as a
 * message of its own once the person opens the link (`askOnOpen`), or, when no
 * second message can follow, as a line under the link.
 */
function linkStep(c: Campaign, p: Person, askOnOpen: boolean): { message: OutMessage; state: ConversationState } {
  if (c.emailMode === "optional") {
    if (askOnOpen) return { message: linkMessage(c, p), state: "awaiting_open" };
    return { message: linkMessage(c, p, c.linkText, c.optionalPrompt), state: "optional_email" };
  }
  return { message: linkMessage(c, p), state: "done" };
}

export const OPEN_PAYLOAD_PREFIX = "OWNCHATS_OPEN:";
export const FOLLOW_PAYLOAD_PREFIX = "OWNCHATS_FOLLOW:";
export const KNOWN_EMAIL_PAYLOAD_PREFIX = "OWNCHATS_EMAIL:";

/**
 * The wording for someone whose email OwnChats already has, from Settings, or
 * OwnChats' own where a field is empty. One wording for every campaign: it is about
 * the person, not the guide.
 */
export function knownEmailTexts(s: { known_email_offer?: string; known_email_button?: string; known_email_thanks?: string }): {
  offer: string;
  button: string;
  thanks: string;
} {
  return {
    offer: s.known_email_offer || DEFAULTS.knownEmailOffer,
    button: s.known_email_button || DEFAULTS.knownEmailButton,
    thanks: s.known_email_thanks || DEFAULTS.knownEmailThanks,
  };
}

/** In place of the email ask, for someone who already gave their email: one tap sends this guide there. */
export function knownEmailOffer(c: Campaign, p: Person, texts: { offer: string; button: string }): OutMessage {
  return {
    kind: "buttons",
    text: fill(texts.offer, p),
    buttons: [{ type: "postback", title: fill(texts.button, p), payload: `${KNOWN_EMAIL_PAYLOAD_PREFIX}${c.id}` }],
  };
}

/** The optional email ask as a message of its own, sent once the person has opened the link. */
export function emailAsk(c: Campaign, p: Person): OutMessage {
  return { kind: "text", text: fill(c.optionalPrompt, p) };
}

/** The reply to an optional email, with a button to the privacy page when the campaign has one. */
export function optionalThanksMessage(c: Campaign, p: Person, privacy: string | null): OutMessage {
  const text = fill(c.optionalThanks, p);
  if (!c.optionalThanksButton || !privacy) return { kind: "text", text };
  return { kind: "buttons", text, buttons: [{ type: "web_url", title: c.optionalThanksButton, url: privacy }] };
}

/**
 * The first DM, and the state it leaves the conversation in. `follows` is what Meta
 * said when the person started by DM; a comment's first DM comes before any check.
 * `askOnOpen`: see afterOpening. Never for a comment's first DM, a private reply,
 * which no second message can follow until the person answers.
 */
export function firstMessage(
  c: Campaign,
  trigger: "comment" | "dm",
  p: Person,
  follows: boolean | null = null,
  askOnOpen = false,
): { message: OutMessage; state: ConversationState } {
  if (trigger === "comment" && c.openingButton) {
    return {
      message: {
        kind: "buttons",
        text: fill(c.openingText, p),
        buttons: [{ type: "postback", title: fill(c.openingButton, p), payload: `${OPEN_PAYLOAD_PREFIX}${c.id}` }],
      },
      state: "opened",
    };
  }
  if (c.followCheck && follows === false) return followAsk(c, p, false);
  return afterOpening(c, p, trigger === "dm" && askOnOpen);
}

/** "Follow me first", with the button that checks again; `again` for the second ask. */
export function followAsk(c: Campaign, p: Person, again: boolean): { message: OutMessage; state: ConversationState } {
  return {
    message: {
      kind: "buttons",
      text: fill(again ? c.followReask : c.followPrompt, p),
      buttons: [{ type: "postback", title: fill(c.followButton, p), payload: `${FOLLOW_PAYLOAD_PREFIX}${c.id}` }],
    },
    state: again ? "follow_reasked" : "awaiting_follow",
  };
}

/**
 * What follows the tap (or the first DM when there is no button). `askOnOpen`: the
 * person has just tapped or written and the link's first open will be seen, so the
 * optional email ask can wait for it.
 */
export function afterOpening(c: Campaign, p: Person, askOnOpen = false): { message: OutMessage; state: ConversationState } {
  if (c.emailMode === "first") return { message: { kind: "text", text: fill(c.emailPrompt, p) }, state: "awaiting_email" };
  return linkStep(c, p, askOnOpen);
}

/** Email first: the link once the email is saved, with the thank-you as its text. */
export function linkAfterEmail(c: Campaign, p: Person): OutMessage {
  return linkMessage(c, p, c.emailThanks || c.linkText);
}

/** The wording saved with a lead: the campaign's consent text, or the question the person answered. */
export function consentFor(c: Campaign): string {
  return c.consentText || (c.emailMode === "optional" ? c.optionalPrompt : c.emailPrompt);
}

/**
 * The first DM without any button, for when Meta refuses a button template in a
 * private reply: the email question, or the link as text.
 */
export function plainFirstMessage(c: Campaign, p: Person): { message: OutMessage; state: ConversationState } {
  const next = afterOpening(c, p);
  return { message: plainText(next.message), state: next.state };
}

/** A public reply variant picked at random, never the same one twice in a row. */
export function pickPublicReply(c: Campaign, random: () => number): { index: number; text: string } | null {
  const n = c.publicReplies.length;
  if (!n) return null;
  let index = Math.floor(random() * n) % n;
  if (n > 1 && index === c.replyCursor) index = (index + 1 + Math.floor(random() * (n - 1))) % n;
  return { index, text: c.publicReplies[index]! };
}
