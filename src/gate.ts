import { FOLLOW_PAYLOAD_PREFIX, fill, type Campaign, type ConversationState, type Person } from "./campaigns";
import type { Ctx } from "./context";
import { sha256Hex } from "./crypto";
import type { OutMessage } from "./meta/client";
import { ownRows, without } from "./own";
import type { Settings } from "./settings";

/**
 * The follow gate: no link until the person follows. One setting for the whole
 * account, off unless the owner turns it on, tried on half of the people or on
 * everyone. It covers every campaign with a button in the first DM and, while on,
 * replaces the campaign's own follow check. The pipeline is in pipeline/messages.ts.
 */

/** The share of people asked to follow before the link: nobody (off), half (the test), everyone. */
export const GATE_PERCENTS = [0, 50, 100] as const;

export interface GateAsk {
  text: string;
  button: string;
}

/** The asks, in order. The last repeats on every later tap that still shows no follow. */
export const GATE_DEFAULTS: GateAsk[] = [
  { text: "Almost there, {name}! I send this one to followers. Follow me, then tap below and it's yours.", button: "I'm following" },
  { text: "I can't see your follow yet. Instagram can take a few seconds, so give it a moment and tap again.", button: "Check again" },
  { text: "Still not showing 🤔 Tap my name at the top of this chat, hit Follow, then come back here.", button: "OK, done now" },
  { text: "Your guide is ready and waiting. The Follow button is the only thing between you two 😄", button: "Followed for real" },
  { text: "I'm still not seeing it. Once Instagram says you follow, one tap here sends your guide.", button: "Check again" },
];

export const GATE_LIMITS = { text: 640, button: 20 };

/** A typed message is answered with an ask this many times at most; after that it is left for the owner. */
export const GATE_TYPED_ASKS = 2;

export interface GateConfig {
  percent: number;
  /** When it was last switched on: only DMs that started since are part of it. */
  since: number;
  /** When the last test on half of the people started, and ended (0 while it runs). */
  splitSince: number;
  splitUntil: number;
  asks: GateAsk[];
}

/** The gate as set in Settings. An empty field goes back to OwnChats' own wording. */
export function gateConfig(s: Settings): GateConfig {
  const percent = Number(s.follow_gate_percent ?? 0);
  let own: Array<Partial<GateAsk>> = [];
  try {
    const saved = s.follow_gate_asks ? (JSON.parse(s.follow_gate_asks) as unknown) : null;
    if (Array.isArray(saved)) own = saved as Array<Partial<GateAsk>>;
  } catch {
    // Unreadable: the defaults.
  }
  return {
    percent: (GATE_PERCENTS as readonly number[]).includes(percent) ? percent : 0,
    since: Number(s.follow_gate_since ?? 0) || 0,
    splitSince: Number(s.follow_gate_split_since ?? 0) || 0,
    splitUntil: Number(s.follow_gate_split_until ?? 0) || 0,
    asks: GATE_DEFAULTS.map((d, i) => ({ text: own[i]?.text || d.text, button: own[i]?.button || d.button })),
  };
}

/**
 * Which half a person is in. It follows from their id alone, so one person is treated
 * the same on every campaign, and going from half to everyone moves nobody out of the
 * gate.
 */
export async function gateArm(percent: number, igUserId: string): Promise<"gate" | "open"> {
  const bucket = parseInt((await sha256Hex(`follow-gate:${igUserId}`)).slice(0, 8), 16) % 100;
  return bucket < percent ? "gate" : "open";
}

/**
 * Whether the gate decides what happens to this DM: it is on, the campaign has a
 * button (Meta only says whether someone follows after they tap or write), and the
 * DM started after it was switched on, so nobody promised the link beforehand is
 * held back.
 */
export function gateApplies(cfg: GateConfig, campaign: Campaign, startedAt: number): boolean {
  return cfg.percent > 0 && !!campaign.openingButton && startedAt >= cfg.since;
}

/** The nth ask (from 1), with the button that checks again; past the last, the last again. */
export function gateAsk(cfg: GateConfig, campaign: Campaign, p: Person, n: number): { message: OutMessage; state: ConversationState } {
  const ask = cfg.asks[Math.min(Math.max(n, 1), cfg.asks.length) - 1]!;
  // Cut after filling: a long name must not make Meta refuse the button.
  return {
    message: {
      kind: "buttons",
      text: fill(ask.text, p).slice(0, GATE_LIMITS.text),
      buttons: [{ type: "postback", title: fill(ask.button, p).slice(0, GATE_LIMITS.button), payload: `${FOLLOW_PAYLOAD_PREFIX}${campaign.id}` }],
    },
    state: n <= 1 ? "awaiting_follow" : "follow_reasked",
  };
}

/** One half's numbers, each person once. The later ones count people who didn't follow at their first check. */
export interface GateArmResults {
  /** People checked at their tap or first DM, as their first such DM found them. */
  people: number;
  following: number;
  notFollowing: number;
  /** Meta didn't answer the first check: they got the link. */
  unknown: number;
  /** Of everyone checked: have the link, opened it, gave an email. */
  links: number;
  clicks: number;
  emails: number;
  /** Of those not following at first, checked again 48 hours later. */
  checked48h: number;
  followed48h: number;
  link48h: number;
  /** Neither followed nor had the link 48 hours later. */
  neither48h: number;
  /** Instagram didn't answer the 48-hour check, in three tries. */
  unanswered48h: number;
  checked7d: number;
  following7d: number;
  unanswered7d: number;
}

export interface GateResults {
  gate: GateArmResults;
  open: GateArmResults;
}

/**
 * The two halves side by side, for people first checked between `from` and `until`.
 * One row per person, their first such DM: halves follow people, so counting DMs would
 * count someone who comments twice twice, and a follow won on one DM as already there
 * on the next. The owner's own accounts are in neither half's numbers.
 */
export async function gateResults(ctx: Ctx, from: number, until = Number.MAX_SAFE_INTEGER): Promise<GateResults> {
  const own = await ownRows(ctx);
  const { results } = await ctx.db
    .prepare(
      `WITH firsts AS (
         SELECT id, ROW_NUMBER() OVER (PARTITION BY ig_user_id ORDER BY gate_checked_at, id) AS n
         FROM conversations WHERE gate_arm IS NOT NULL AND gate_checked_at >= ?1 AND gate_checked_at < ?2${without("ig_user_id", own.people)})
       SELECT v.gate_arm AS arm, COUNT(*) AS people, SUM(v.follows_first = 1) AS following, SUM(v.follows_first = 0) AS notFollowing,
         SUM(v.follows_first IS NULL) AS unknown,
         SUM(v.state IN ('done', 'optional_email', 'awaiting_open')) AS links,
         SUM(EXISTS (SELECT 1 FROM tracked_links t WHERE t.conversation_id = v.id AND t.first_clicked_at IS NOT NULL)) AS clicks,
         SUM(EXISTS (SELECT 1 FROM leads l WHERE l.campaign_id = v.campaign_id AND l.ig_user_id = v.ig_user_id)) AS emails,
         SUM(v.follows_first = 0 AND v.follows_48h IS NOT NULL) AS checked48h,
         SUM(v.follows_first = 0 AND v.follows_48h = 1) AS followed48h,
         SUM(v.follows_first = 0 AND v.follows_48h IS NOT NULL AND v.link_48h = 1) AS link48h,
         SUM(v.follows_first = 0 AND v.follows_48h = 0 AND v.link_48h = 0) AS neither48h,
         SUM(v.follows_first = 0 AND v.link_48h IS NOT NULL AND v.follows_48h IS NULL) AS unanswered48h,
         SUM(v.follows_first = 0 AND v.follows_7d IS NOT NULL) AS checked7d,
         SUM(v.follows_first = 0 AND v.follows_7d = 1) AS following7d,
         SUM(v.follows_first = 0 AND v.measure_stage = 1 AND v.measure_at IS NULL AND v.follows_7d IS NULL) AS unanswered7d
       FROM firsts f JOIN conversations v ON v.id = f.id WHERE f.n = 1 GROUP BY v.gate_arm`,
    )
    .bind(from, until)
    .all<Record<string, unknown>>();
  const arm = (name: "gate" | "open"): GateArmResults => {
    const r = results.find((x) => x.arm === name) ?? {};
    const n = (k: string) => Number(r[k] ?? 0);
    return {
      people: n("people"),
      following: n("following"),
      notFollowing: n("notFollowing"),
      unknown: n("unknown"),
      links: n("links"),
      clicks: n("clicks"),
      emails: n("emails"),
      checked48h: n("checked48h"),
      followed48h: n("followed48h"),
      link48h: n("link48h"),
      neither48h: n("neither48h"),
      unanswered48h: n("unanswered48h"),
      checked7d: n("checked7d"),
      following7d: n("following7d"),
      unanswered7d: n("unanswered7d"),
    };
  };
  return { gate: arm("gate"), open: arm("open") };
}
