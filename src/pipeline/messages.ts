import {
  afterOpening,
  consentFor,
  emailAsk,
  fill,
  firstMessage,
  FOLLOW_PAYLOAD_PREFIX,
  followAsk,
  getCampaign,
  KNOWN_EMAIL_PAYLOAD_PREFIX,
  knownEmailOffer,
  knownEmailTexts,
  linkAfterEmail,
  LINK_STATES,
  linkMessage,
  listCampaigns,
  matchDm,
  OPEN_PAYLOAD_PREFIX,
  optionalThanksMessage,
  privacyUrl,
  type Campaign,
  type ConversationState,
  type Person,
} from "../campaigns";
import { trackingBase, trackLinks } from "../clicks";
import { log, logStatement, type Ctx } from "../context";
import { GATE_TYPED_ASKS, gateApplies, gateArm, gateAsk, gateConfig } from "../gate";
import { deliverNow, queueLeadCreated, webhookConfig } from "../leadwebhook";
import { extractEmail, saysExactly } from "../match";
import { explainError, MetaError, sendWithFallback, type OutMessage } from "../meta/client";
import { noteOwnAccounts } from "../own";
import { messagePlan, nextTry, retryLog } from "../retry";
import { shortcutKeywords } from "../settings";
import { askSignup, signupCheck, WINDOW_MARGIN } from "../signupcheck";
import { backgroundAllowed, paused } from "../throttle";
import { DAY, HOUR, MESSAGING_WINDOW, MINUTE } from "../time";
import { claimConversation, getConversation, openConversation, releaseClaim, type Conversation } from "./conversations";

/** A DM or a button tap, as it arrives by webhook. */
export interface InboundEvent {
  mid: string;
  senderId: string;
  /** Unix ms, when the person acted. */
  timestamp: number;
  text?: string;
  postbackPayload?: string;
  isEcho?: boolean;
}

const person = (c: Conversation): Person => ({ name: c.name, username: c.username });

/**
 * Whether the optional email ask can wait for the link's first open: clicks are
 * counted, so the open will be seen. Callers only use it right after the person
 * tapped or wrote, when a second message is allowed.
 */
const askOnOpen = (ctx: Ctx): boolean => trackingBase(ctx) !== null;

/**
 * The DM state machine. It answers something the person just did, or, in the follow
 * gate, a recheck that finds they have followed since; either way every message it
 * sends is inside Meta's 24-hour window.
 */
export async function handleInbound(ctx: Ctx, ev: InboundEvent): Promise<void> {
  if (ev.isEcho || ev.senderId === ctx.settings.ig_user_id) return;
  const fresh = await ctx.db
    .prepare("INSERT INTO inbound (mid, received_at) VALUES (?, ?) ON CONFLICT (mid) DO NOTHING")
    .bind(ev.mid, ctx.now())
    .run();
  if (fresh.meta.changes !== 1) return; // redelivered webhook
  if (!ctx.meta) return;

  if (ev.postbackPayload?.startsWith(OPEN_PAYLOAD_PREFIX)) return handleTap(ctx, ev, OPEN_PAYLOAD_PREFIX);
  if (ev.postbackPayload?.startsWith(FOLLOW_PAYLOAD_PREFIX)) return handleTap(ctx, ev, FOLLOW_PAYLOAD_PREFIX);
  if (ev.postbackPayload?.startsWith(KNOWN_EMAIL_PAYLOAD_PREFIX)) return handleKnownEmailTap(ctx, ev);

  const text = ev.text ?? "";
  // A shared post or Reel, a photo, a voice note or a sticker: no words, so never an
  // answer to anything OwnChats asked, and never a keyword.
  if (!text.trim()) return;
  const open = await openConversation(ctx.db, ev.senderId, ctx.now() - 7 * DAY);
  const campaign = open ? await getCampaign(ctx.db, open.campaign_id) : null;
  if (open && campaign && !tooLateToAnswer(open, text, ev.timestamp)) {
    const buttons =
      open.state === "opened"
        ? [campaign.openingButton]
        : !FOLLOW_STATES.includes(open.state)
          ? null
          : open.gate_arm === "gate"
            ? gateConfig(ctx.settings).asks.map((a) => a.button)
            : [campaign.followButton];
    if (buttons !== null) {
      // They wrote instead of tapping: that counts the same, for either button, when
      // it answers it. Anything else is an ordinary DM to the owner.
      if (answersButton(open, campaign, buttons, shortcutKeywords(ctx.settings), text, ev.timestamp)) {
        await touch(ctx, open, ev.timestamp);
        if (open.state === "opened") return pastOpening(ctx, open, campaign, "reply instead of tap", true);
        if (open.gate_arm === "gate") return gateStep(ctx, open, campaign, "reply instead of tap", true);
        return followStep(ctx, open, campaign, "reply instead of tap");
      }
      await log(ctx, { kind: "tap", outcome: "skipped", reason: "a DM that doesn't answer the button", campaignId: campaign.id, igUserId: open.ig_user_id, username: open.username });
    } else if (open.state !== "optional_email") {
      await touch(ctx, open, ev.timestamp);
      await learnProfile(ctx, open);
      return emailStep(ctx, open, campaign, text);
    } else {
      // Link plus optional email: an email is saved; anything else needs no answer,
      // and may be a keyword for another campaign, handled below.
      const email = extractEmail(text);
      if (email) {
        await touch(ctx, open, ev.timestamp);
        await learnProfile(ctx, open);
        return optionalEmail(ctx, open, campaign, email);
      }
    }
  }

  const keywordCampaign = matchDm(await listCampaigns(ctx.db, true), text, shortcutKeywords(ctx.settings));
  if (!keywordCampaign) return; // an ordinary DM, none of OwnChats' business
  return dmKeyword(ctx, keywordCampaign, ev);
}

const FOLLOW_STATES: ConversationState[] = ["awaiting_follow", "follow_reasked"];
const isFollowState = (state: ConversationState) => FOLLOW_STATES.includes(state);
/** How long after a button any written reply still counts as the tap. */
const REPLY_AS_TAP_WINDOW = HOUR;

/**
 * Whether a message written instead of tapping answers the button: any text within
 * an hour of it, or, at any time, a message that is only the button's words or the
 * campaign's keyword ("Send me the link", "skills!"). Someone who commented and later
 * writes to the owner about something else must not get the link.
 */
function answersButton(conversation: Conversation, campaign: Campaign, buttons: string[], shortcuts: string[], text: string, at: number): boolean {
  // The opening button went out with the first DM; a follow ask is the conversation's latest step.
  // In the gate, from the last ask: each typed message touches the conversation, and
  // someone chatting on must not keep the window open for good.
  const askedAt =
    conversation.state === "opened"
      ? (conversation.first_sent_at ?? conversation.updated_at)
      : conversation.gate_arm === "gate"
        ? (conversation.recheck_from ?? conversation.updated_at)
        : conversation.updated_at;
  if (at - askedAt <= REPLY_AS_TAP_WINDOW) return true;
  return saysExactly(text, [...buttons.map((b) => fill(b, person(conversation))), ...campaign.keywords, ...shortcuts]);
}
const EMAIL_STATES: ConversationState[] = ["awaiting_email", "reasked"];
/** How long after the email question a message with no email in it still counts as the answer. */
const EMAIL_ANSWER_WINDOW = DAY;

/**
 * Someone who never answered the email question may write days later about
 * something else. An email is still an answer; anything else is an ordinary DM.
 */
function tooLateToAnswer(conversation: Conversation, text: string, at: number): boolean {
  return EMAIL_STATES.includes(conversation.state) && at - conversation.updated_at > EMAIL_ANSWER_WINDOW && !extractEmail(text);
}

/** A tap on the opening button, or on "I'm following". */
async function handleTap(ctx: Ctx, ev: InboundEvent, prefix: string): Promise<void> {
  const campaignId = Number(ev.postbackPayload!.slice(prefix.length));
  const campaign = Number.isInteger(campaignId) ? await getCampaign(ctx.db, campaignId) : null;
  const conversation = campaign ? await getConversation(ctx.db, campaign.id, ev.senderId) : null;
  if (!campaign || !conversation) {
    await log(ctx, { kind: "tap", outcome: "skipped", reason: "no conversation for this button", igUserId: ev.senderId });
    return;
  }
  await touch(ctx, conversation, ev.timestamp);
  const who = { campaignId: campaign.id, igUserId: ev.senderId, username: conversation.username };
  const follow = prefix === FOLLOW_PAYLOAD_PREFIX;
  // Someone the gate is holding gets the same answer from either button.
  const held = conversation.gate_arm === "gate" && FOLLOW_STATES.includes(conversation.state);
  if (!held && (follow ? !FOLLOW_STATES.includes(conversation.state) : conversation.state !== "opened")) {
    await log(ctx, { kind: "tap", outcome: "skipped", reason: "button already tapped", ...who });
    return;
  }
  await log(ctx, { kind: "tap", outcome: "received", ...(follow ? { reason: "follow button" } : {}), ...who });
  if (held) return gateStep(ctx, conversation, campaign, follow ? "after the follow tap" : "after the tap");
  if (!follow) return pastOpening(ctx, conversation, campaign, "after the tap");
  await followStep(ctx, conversation, campaign, "after the follow tap");
}

/**
 * The opening button was tapped (or answered): the follow gate when it is on,
 * otherwise the campaign's follow check if it has one, then the link or the email step.
 */
async function pastOpening(ctx: Ctx, conversation: Conversation, campaign: Campaign, reason: string, typed = false): Promise<void> {
  // The gate released the link and Meta has not taken it yet: send it, with no new
  // check, whatever the gate or the campaign says now.
  if (conversation.gate_passed_at) return passGate(ctx, conversation, campaign, reason);
  const gate = gateConfig(ctx.settings);
  if (gateApplies(gate, campaign, conversation.first_sent_at ?? conversation.created_at)) return gateOpening(ctx, conversation, campaign, reason, typed);
  if (campaign.followCheck) return followStep(ctx, conversation, campaign, reason);
  await learnProfile(ctx, conversation);
  return advance(ctx, conversation, campaign, afterOpening(campaign, person(conversation), askOnOpen(ctx)), reason);
}

/**
 * Checks whether the person follows. Following, or when Meta's check fails: on to
 * the link or the email step, since our own error must never block anyone. Not
 * following: "follow me first", then once more, then the link either way.
 */
async function followStep(ctx: Ctx, conversation: Conversation, campaign: Campaign, reason: string): Promise<void> {
  const follows = await checkFollow(ctx, conversation, campaign);
  const asked = conversation.state === "awaiting_follow" ? 1 : conversation.state === "follow_reasked" ? 2 : 0;
  if (follows === false && asked < 2) {
    const next = followAsk(campaign, person(conversation), asked === 1);
    // send() counts the ask in follow_asked once it went out, retried or not.
    await send(ctx, conversation, campaign, next.message, next.state, asked === 1 ? "asked to follow again" : "asked to follow", "message");
    return;
  }
  const why = follows ? reason : follows === null ? "follow check failed" : "link without a follow";
  return advance(ctx, conversation, campaign, afterOpening(campaign, person(conversation), askOnOpen(ctx)), why);
}

/**
 * Asks Meta whether the person follows, and learns their name on the way. Allowed
 * now that they have tapped or written. Null when Meta didn't answer.
 */
async function checkFollow(ctx: Ctx, conversation: Conversation, campaign: Campaign): Promise<boolean | null> {
  const who = { campaignId: campaign.id, igUserId: conversation.ig_user_id, username: conversation.username };
  if (!ctx.budget.take()) {
    await log(ctx, { kind: "follow", outcome: "failed", reason: "too many requests in one run", ...who });
    return null;
  }
  let status: { follows: boolean | null; name: string | null; username: string | null };
  try {
    status = await ctx.meta!.getFollowStatus(conversation.ig_user_id);
  } catch (err) {
    const { reason, detail } = explainError(err);
    await log(ctx, { kind: "follow", outcome: "failed", reason, ...who, detail });
    return null;
  }
  conversation.name ??= status.name ?? "";
  conversation.username ??= status.username;
  await ctx.db.batch([
    ctx.db
      .prepare("UPDATE conversations SET follows = ?, name = COALESCE(name, ?), username = COALESCE(username, ?) WHERE id = ?")
      .bind(status.follows === null ? null : status.follows ? 1 : 0, conversation.name, status.username, conversation.id),
    status.follows === null
      ? logStatement(ctx, { kind: "follow", outcome: "failed", reason: "Meta did not say whether they follow", ...who })
      : logStatement(ctx, { kind: "follow", outcome: "received", reason: status.follows ? "follows" : "not following", ...who }),
  ]);
  await noteOwnAccounts(ctx, [{ username: conversation.username, id: conversation.ig_user_id }]);
  return status.follows;
}

/** States in which the link has not gone out yet and the person can still be sent it by the gate. */
const GATE_WAITING: ConversationState[] = ["opened", "awaiting_follow", "follow_reasked"];

/** The gate's rechecks after an ask, which send the link to someone who followed and didn't tap again. */
const RECHECKS = [5 * MINUTE, HOUR];
/** The later checks, from the first one: they record who follows and send nothing. */
const MEASURE_AT = [2 * DAY, 7 * DAY];

/**
 * The first check of someone in the follow gate: their half, and whether they follow,
 * read once for both halves. The gate half is asked to follow first; the other gets
 * the link, as without the gate.
 */
async function gateOpening(ctx: Ctx, conversation: Conversation, campaign: Campaign, reason: string, typed: boolean): Promise<void> {
  const cfg = gateConfig(ctx.settings);
  const arm = conversation.gate_arm ?? (await gateArm(cfg.percent, conversation.ig_user_id));
  const follows = await checkFollow(ctx, conversation, campaign);
  // A failed check leaves the name unknown too.
  if (follows === null) await learnProfile(ctx, conversation);
  await recordFirstCheck(ctx, conversation, arm, follows);
  if (arm === "gate" && follows === false) return askInGate(ctx, conversation, campaign, typed);
  return passGate(ctx, conversation, campaign, follows === null ? "follow check failed" : reason);
}

/** Their half and what the first check said. Someone not following is checked again later. */
async function recordFirstCheck(ctx: Ctx, conversation: Conversation, arm: "gate" | "open", follows: boolean | null): Promise<void> {
  const now = ctx.now();
  conversation.gate_arm = arm;
  await ctx.db
    .prepare(
      `UPDATE conversations SET gate_arm = ?1, gate_checked_at = COALESCE(gate_checked_at, ?2),
         follows_first = CASE WHEN gate_checked_at IS NULL THEN ?3 ELSE follows_first END,
         measure_at = CASE WHEN gate_checked_at IS NULL THEN ?4 ELSE measure_at END WHERE id = ?5`,
    )
    .bind(arm, now, follows === null ? null : follows ? 1 : 0, follows === false ? now + MEASURE_AT[0]! : null, conversation.id)
    .run();
}

/**
 * A tap (or a reply) from someone the gate asked to follow. Following, or when
 * Meta's check fails, or once the gate no longer covers them (switched off, or off and
 * on again since their DM): the link. Otherwise the next ask; the last one repeats.
 * Typed messages get an ask twice at most, then they are left for the owner to answer.
 */
async function gateStep(ctx: Ctx, conversation: Conversation, campaign: Campaign, reason: string, typed = false): Promise<void> {
  if (conversation.gate_passed_at) return passGate(ctx, conversation, campaign, reason);
  if (!covered(ctx, conversation, campaign)) {
    await learnProfile(ctx, conversation);
    return passGate(ctx, conversation, campaign, "follow gate switched off");
  }
  const follows = await checkFollow(ctx, conversation, campaign);
  if (follows !== false) return passGate(ctx, conversation, campaign, follows ? reason : "follow check failed");
  if (typed && conversation.gate_typed >= GATE_TYPED_ASKS) {
    await log(ctx, { kind: "tap", outcome: "skipped", reason: "typed again without a follow, left for you", campaignId: campaign.id, igUserId: conversation.ig_user_id, username: conversation.username });
    return;
  }
  await askInGate(ctx, conversation, campaign, typed);
}

/** Whether the gate, as set now, still covers a DM it started on. */
function covered(ctx: Ctx, conversation: Conversation, campaign: Campaign): boolean {
  return gateApplies(gateConfig(ctx.settings), campaign, conversation.first_sent_at ?? conversation.created_at);
}

/** Sends the next ask. send() counts it and sets the rechecks, retried or not. */
async function askInGate(ctx: Ctx, conversation: Conversation, campaign: Campaign, typed: boolean): Promise<void> {
  const n = conversation.follow_asked + 1;
  const next = gateAsk(gateConfig(ctx.settings), campaign, person(conversation), n);
  if (typed) await ctx.db.prepare("UPDATE conversations SET gate_typed = gate_typed + 1 WHERE id = ?").bind(conversation.id).run();
  await send(ctx, conversation, campaign, next.message, next.state, n === 1 ? "asked to follow" : "asked to follow again", "message");
}

/**
 * The link (or the email question) for someone in the gate, once. It is taken first,
 * so a tap and a recheck at the same moment can't both send it. Taking it drops
 * whatever was waiting to be sent: an ask, or an earlier try at the link, which a tap
 * replaces when the next one is not about to run. A send that fails for good gives it
 * back, for their next tap.
 */
async function passGate(ctx: Ctx, conversation: Conversation, campaign: Campaign, reason: string): Promise<void> {
  const now = ctx.now();
  const taken = await ctx.db
    .prepare(
      `UPDATE conversations SET gate_passed_at = ?1, recheck_at = NULL, ${CLEAR_PENDING}
       WHERE id = ?2 AND state IN (SELECT value FROM json_each(?3))
         AND (gate_passed_at IS NULL OR (pending_at IS NULL AND gate_passed_at < ?4) OR pending_at > ?5) RETURNING id`,
    )
    .bind(now, conversation.id, JSON.stringify(GATE_WAITING), now - RETRY_LOCK, now + RETRY_LOCK)
    .first();
  if (!taken) {
    await log(ctx, { kind: "tap", outcome: "skipped", reason: "link already on its way", campaignId: campaign.id, igUserId: conversation.ig_user_id, username: conversation.username });
    return;
  }
  const next = afterOpening(campaign, person(conversation), askOnOpen(ctx));
  const sent = await send(ctx, conversation, campaign, next.message, next.state, reason, LINK_STATES.includes(next.state) ? "link" : "message");
  if (!sent) await ctx.db.prepare("UPDATE conversations SET gate_passed_at = NULL WHERE id = ? AND pending_message IS NULL").bind(conversation.id).run();
}

/** The Cron takes at most this many due checks at a time, and keeps them from the next run for a while. */
const CHECK_LOCK = 2 * MINUTE;
/** D1 queries a run must still have to take on a recheck or a later check, so the rest of the run keeps its room. */
const RECHECK_ROOM = 20;
const MEASURE_ROOM = 10;

/**
 * Called by the Cron: checks again those the gate asked to follow, 5 minutes and an
 * hour after the ask, and sends the link to anyone who follows now. Only inside the
 * 24 hours their last tap or message opened, and never on a failed check: they get
 * the link on their next tap.
 */
export async function recheckGated(ctx: Ctx, limit: number): Promise<void> {
  if (!ctx.meta || !backgroundAllowed(ctx.load, ctx.now(), "high") || ctx.budget.queriesLeft < RECHECK_ROOM) return;
  const now = ctx.now();
  const { results } = await ctx.db
    .prepare(
      `UPDATE conversations SET recheck_at = ?1
       WHERE id IN (SELECT id FROM conversations WHERE recheck_at IS NOT NULL AND recheck_at <= ?2 ORDER BY recheck_at LIMIT ?3)
       RETURNING *`,
    )
    .bind(now + CHECK_LOCK, now, limit)
    .all<Conversation>();
  for (const row of results) {
    // Left taken: a later run picks it up.
    if (ctx.budget.left < 2 || ctx.budget.queriesLeft < RECHECK_ROOM) break;
    const campaign = await getCampaign(ctx.db, row.campaign_id);
    const open = row.last_inbound_at !== null && ctx.now() - row.last_inbound_at < MESSAGING_WINDOW;
    const waiting = !!campaign?.active && covered(ctx, row, campaign) && open && !row.gate_passed_at && FOLLOW_STATES.includes(row.state);
    const follows = waiting ? await checkFollow(ctx, row, campaign) : null;
    if (waiting && follows) {
      await passGate(ctx, row, campaign, "followed, found on a recheck");
      continue;
    }
    const from = row.recheck_from ?? now;
    const next = waiting ? (RECHECKS.map((after) => from + after).find((at) => at > ctx.now()) ?? null) : null;
    // An ask sent while this one was checking has set its own rechecks: left as they are.
    await ctx.db.prepare("UPDATE conversations SET recheck_at = ? WHERE id = ? AND recheck_from IS ?").bind(next, row.id, row.recheck_from).run();
  }
}

/** How often a later check Meta didn't answer is tried, and how long apart. */
const MEASURE_TRIES = 3;
const MEASURE_RETRY = 6 * HOUR;

type MeasureRow = Conversation & { gate_checked_at: number | null; measure_stage: number; measure_tries: number };

/**
 * Called by the Cron: records whether those who didn't follow at their first check
 * follow 48 hours and 7 days later, and whether they had the link by 48 hours.
 * Records only: nothing is sent. Held back when Meta's rate limit is near.
 */
export async function measureFollows(ctx: Ctx, limit: number): Promise<void> {
  if (!ctx.meta || !backgroundAllowed(ctx.load, ctx.now(), "low") || ctx.budget.queriesLeft < MEASURE_ROOM) return;
  const now = ctx.now();
  const { results } = await ctx.db
    .prepare(
      `UPDATE conversations SET measure_at = ?1
       WHERE id IN (SELECT id FROM conversations WHERE measure_at IS NOT NULL AND measure_at <= ?2 ORDER BY measure_at LIMIT ?3)
       RETURNING *`,
    )
    .bind(now + CHECK_LOCK, now, limit)
    .all<MeasureRow>();
  for (const row of results) {
    if (ctx.budget.queriesLeft < 2 || !ctx.budget.take()) break;
    const late = row.measure_stage === 0 ? "48 hours" : "7 days";
    let follows: boolean | null = null;
    let problem = "Meta did not say whether they follow";
    let detail: string | null = null;
    try {
      follows = (await ctx.meta.getFollowStatus(row.ig_user_id)).follows;
    } catch (err) {
      ({ reason: problem, detail } = explainError(err));
    }
    const failed = follows === null && row.measure_tries + 1 < MEASURE_TRIES;
    const found = follows === null ? null : follows ? 1 : 0;
    // After the 48-hour check, or giving up on it, comes the 7-day one.
    const seventh = row.gate_checked_at === null ? null : row.gate_checked_at + MEASURE_AT[1]!;
    const update = failed
      ? ctx.db.prepare("UPDATE conversations SET measure_at = ?, measure_tries = measure_tries + 1 WHERE id = ?").bind(ctx.now() + MEASURE_RETRY, row.id)
      : row.measure_stage === 0
        ? ctx.db
            .prepare("UPDATE conversations SET follows_48h = ?, link_48h = ?, measure_stage = 1, measure_tries = 0, measure_at = ? WHERE id = ?")
            .bind(found, LINK_STATES.includes(row.state) ? 1 : 0, seventh, row.id)
        : ctx.db.prepare("UPDATE conversations SET follows_7d = ?, measure_at = NULL WHERE id = ?").bind(found, row.id);
    const who = { campaignId: row.campaign_id, igUserId: row.ig_user_id, username: row.username };
    await ctx.db.batch([
      update,
      logStatement(
        ctx,
        follows === null
          ? // Not "failed": nothing the person was owed went wrong, so the campaign's failures don't count it.
            { kind: "follow_later", outcome: "skipped", reason: `${late}: ${problem}`, ...who, detail }
          : { kind: "follow_later", outcome: "received", reason: `${late}: ${follows ? "follows" : "not following"}`, ...who },
      ),
    ]);
  }
}

/** An email the person gave before, with the wording they agreed to and when. */
interface KnownEmail {
  email: string;
  consent_text: string;
  consented_at: number;
}

/**
 * Saves the email with its consent wording, and queues it for the lead webhook.
 * Returns the delivery id, if any. `earlier`: the consent they gave on another
 * campaign, kept as is when this guide goes to an email they gave before.
 */
async function saveLead(ctx: Ctx, conversation: Conversation, campaign: Campaign, email: string, earlier?: KnownEmail): Promise<string | null> {
  const who = { campaignId: campaign.id, igUserId: conversation.ig_user_id, username: conversation.username };
  const consent = earlier?.consent_text ?? fill(consentFor(campaign), person(conversation));
  const consentedAt = earlier?.consented_at ?? ctx.now();
  const now = ctx.now();
  const [saved] = await ctx.db.batch<{ id: number }>([
    ctx.db
      .prepare(
        `INSERT INTO leads (campaign_id, ig_user_id, username, email, consent_text, consented_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (campaign_id, ig_user_id) DO UPDATE SET email = excluded.email, username = excluded.username,
           consent_text = excluded.consent_text, consented_at = excluded.consented_at RETURNING id`,
      )
      .bind(campaign.id, conversation.ig_user_id, conversation.username, email, consent, consentedAt),
    logStatement(ctx, { kind: "email", outcome: "saved", ...who }),
  ]);
  const leadId = saved?.results[0]?.id;
  if (!leadId) return null;
  // The name only when Meta shared one: an empty name is "Meta had none", never the username.
  return queueLeadCreated(
    ctx,
    { id: leadId, email, name: conversation.name || null, createdAt: now, campaign, consentText: consent, consentedAt },
    { conversationId: conversation.id, igUserId: conversation.ig_user_id, username: conversation.username },
  );
}

/** Email first: save a valid email and send the link; otherwise re-ask once, then send the link anyway. */
async function emailStep(ctx: Ctx, conversation: Conversation, campaign: Campaign, text: string): Promise<void> {
  const p = person(conversation);
  const email = extractEmail(text);
  if (email) {
    const delivery = await saveLead(ctx, conversation, campaign, email);
    await advance(ctx, conversation, campaign, { message: linkAfterEmail(campaign, p), state: "done" }, "after the email");
    // After the DM, so the person's link never waits on the webhook.
    await deliverNow(ctx, delivery);
    return;
  }
  if (conversation.state === "awaiting_email") {
    return advance(ctx, conversation, campaign, { message: { kind: "text", text: fill(campaign.emailReask, p) }, state: "reasked" }, "re-ask");
  }
  await log(ctx, { kind: "email", outcome: "skipped", reason: "no email after the re-ask", campaignId: campaign.id, igUserId: conversation.ig_user_id, username: conversation.username });
  return advance(ctx, conversation, campaign, { message: linkMessage(campaign, p), state: "done" }, "link without an email");
}

/**
 * Link plus optional email: save it, and thank them if the campaign has a thank-you.
 * The email also answers every other campaign of theirs waiting on one (one ask
 * covers several guides, see askAfterOpen), so each guide reaches their inbox; the
 * thank-you goes once.
 */
async function optionalEmail(ctx: Ctx, conversation: Conversation, campaign: Campaign, email: string): Promise<void> {
  const deliveries = [await saveLead(ctx, conversation, campaign, email), ...(await answerOthersWaiting(ctx, conversation, email))];
  if (campaign.optionalThanks) {
    await send(ctx, conversation, campaign, optionalThanksMessage(campaign, person(conversation), privacyUrl(ctx.settings)), "done", "thank-you", "message");
  } else {
    await ctx.db.prepare("UPDATE conversations SET state = 'done', updated_at = ? WHERE id = ?").bind(ctx.now(), conversation.id).run();
  }
  for (const delivery of deliveries) await deliverNow(ctx, delivery);
}

/** Saves the email for the person's other campaigns waiting on one, and closes them. Returns their deliveries. */
async function answerOthersWaiting(ctx: Ctx, conversation: Conversation, email: string, earlier?: KnownEmail): Promise<Array<string | null>> {
  const deliveries: Array<string | null> = [];
  const { results: others } = await ctx.db
    .prepare(
      `SELECT c.* FROM conversations c JOIN campaigns k ON k.id = c.campaign_id
       WHERE c.ig_user_id = ? AND c.id != ? AND c.state = 'optional_email' AND c.updated_at >= ? AND k.active = 1 ORDER BY c.id`,
    )
    .bind(conversation.ig_user_id, conversation.id, ctx.now() - 7 * DAY)
    .all<Conversation>();
  for (const other of others) {
    const otherCampaign = await getCampaign(ctx.db, other.campaign_id);
    if (!otherCampaign) continue;
    other.name ??= conversation.name;
    deliveries.push(await saveLead(ctx, other, otherCampaign, email, earlier));
    await ctx.db.prepare("UPDATE conversations SET state = 'done', updated_at = ? WHERE id = ?").bind(ctx.now(), other.id).run();
  }
  return deliveries;
}

/** The email this person gave most recently, on any campaign, or null. */
function knownEmail(ctx: Ctx, igUserId: string): Promise<KnownEmail | null> {
  return ctx.db
    .prepare("SELECT email, consent_text, consented_at FROM leads WHERE ig_user_id = ? ORDER BY consented_at DESC, id DESC LIMIT 1")
    .bind(igUserId)
    .first<KnownEmail>();
}

/**
 * A tap on "Email it to me": this guide goes to the email they gave before, under
 * the consent they gave then, and so does any other guide of theirs waiting on an
 * email. A short reply confirms it, with nothing after.
 */
async function handleKnownEmailTap(ctx: Ctx, ev: InboundEvent): Promise<void> {
  const campaignId = Number(ev.postbackPayload!.slice(KNOWN_EMAIL_PAYLOAD_PREFIX.length));
  const campaign = Number.isInteger(campaignId) ? await getCampaign(ctx.db, campaignId) : null;
  const conversation = campaign ? await getConversation(ctx.db, campaign.id, ev.senderId) : null;
  if (!campaign || !conversation) {
    await log(ctx, { kind: "tap", outcome: "skipped", reason: "no conversation for this button", igUserId: ev.senderId });
    return;
  }
  await touch(ctx, conversation, ev.timestamp);
  const who = { campaignId: campaign.id, igUserId: ev.senderId, username: conversation.username };
  if (conversation.state !== "optional_email") {
    await log(ctx, { kind: "tap", outcome: "skipped", reason: "button already tapped", ...who });
    return;
  }
  const known = await knownEmail(ctx, ev.senderId);
  if (!known) {
    // Deleted since the offer went out: nothing to send it to.
    await log(ctx, { kind: "tap", outcome: "skipped", reason: "no email on file any more", ...who });
    return;
  }
  await log(ctx, { kind: "tap", outcome: "received", reason: "email it to me", ...who });
  const deliveries = [await saveLead(ctx, conversation, campaign, known.email, known), ...(await answerOthersWaiting(ctx, conversation, known.email, known))];
  const thanks = fill(knownEmailTexts(ctx.settings).thanks, person(conversation));
  await send(ctx, conversation, campaign, { kind: "text", text: thanks }, "done", "sent to the email they gave before", "message");
  for (const delivery of deliveries) await deliverNow(ctx, delivery);
}

/**
 * Whether the last thing OwnChats sent this person is an email ask from another
 * campaign, sent within the last day and still unanswered: then a second ask would
 * only repeat it. Their email, when it comes, answers both (optionalEmail).
 */
async function emailAskWaiting(ctx: Ctx, conversation: Conversation): Promise<boolean> {
  const latest = await ctx.db
    .prepare(
      `SELECT c.state, c.updated_at, (SELECT MAX(COALESCE(last_inbound_at, 0)) FROM conversations WHERE ig_user_id = ?1) AS last_in
       FROM conversations c WHERE c.ig_user_id = ?1 AND c.id != ?2 ORDER BY c.updated_at DESC, c.id DESC LIMIT 1`,
    )
    .bind(conversation.ig_user_id, conversation.id)
    .first<{ state: ConversationState; updated_at: number; last_in: number }>();
  return (
    latest?.state === "optional_email" &&
    latest.updated_at > conversation.updated_at && // after this campaign's link, so the ask was the last message
    latest.updated_at > latest.last_in && // nothing from them since
    ctx.now() - latest.updated_at < DAY
  );
}

/**
 * The person opened their link for the first time: the optional email ask, if
 * their conversation was waiting for that. Once per conversation, and only inside
 * the 24-hour window their tap or message opened; later, nothing is sent. With the
 * signup check on and a code on the link they opened, it waits for the Cron instead
 * (sendWaitingAsks).
 */
export async function askAfterOpen(ctx: Ctx, conversationId: number): Promise<void> {
  if (!ctx.meta) return;
  if (await holdAsk(ctx, conversationId)) return;
  // Taken out of awaiting_open first, so a second link opened at the same moment can't ask twice.
  // One whose ask is waiting is the Cron's.
  const conversation = await ctx.db
    .prepare("UPDATE conversations SET state = 'done' WHERE id = ? AND state = 'awaiting_open' AND signup_ask_at IS NULL RETURNING *")
    .bind(conversationId)
    .first<Conversation>();
  if (!conversation) return;
  const campaign = await getCampaign(ctx.db, conversation.campaign_id);
  if (!campaign || !asksAfterOpen(campaign)) return;
  await askNow(ctx, conversation, campaign, "");
}

const asksAfterOpen = (c: Campaign): boolean => c.active && c.emailMode === "optional" && !!c.optionalPrompt;

/**
 * The ask itself, for a conversation just taken out of awaiting_open. `after` ends the
 * log's reason. Returns whether this person was asked (or offered their known email),
 * sent now or waiting on a retry.
 */
async function askNow(ctx: Ctx, conversation: Conversation, campaign: Campaign, after: string): Promise<boolean> {
  if (await emailAskWaiting(ctx, conversation)) {
    // Waiting on the same email as the ask already in their thread.
    await ctx.db.batch([
      ctx.db.prepare("UPDATE conversations SET state = 'optional_email' WHERE id = ?").bind(conversation.id),
      logStatement(ctx, { kind: "message", outcome: "skipped", reason: "email ask already waiting from another campaign", campaignId: campaign.id, igUserId: conversation.ig_user_id, username: conversation.username }),
    ]);
    return false;
  }
  if (await knownEmail(ctx, conversation.ig_user_id)) {
    // They gave their email on an earlier campaign: asking for it again reads as a
    // fault. One tap sends this guide there instead. Without the lead webhook no email
    // would follow, so nothing is offered: they are already on the list.
    if (!webhookConfig(ctx)) {
      await log(ctx, { kind: "message", outcome: "skipped", reason: "email already known, no lead webhook to send it", campaignId: campaign.id, igUserId: conversation.ig_user_id, username: conversation.username });
      return false;
    }
    const offer = knownEmailOffer(campaign, person(conversation), knownEmailTexts(ctx.settings));
    await send(ctx, conversation, campaign, offer, "optional_email", `email it to the known email, offered${after}`, "message");
    return true;
  }
  await send(ctx, conversation, campaign, emailAsk(campaign, person(conversation)), "optional_email", `email ask after the first open${after}`, "message");
  return true;
}

/**
 * With the signup check on: leaves the email ask for the Cron, the set wait after
 * this open, sooner if the wait would cross the end of the 24-hour window. Only for a
 * conversation whose link just got a code (signupRef). Returns whether it waits.
 */
async function holdAsk(ctx: Ctx, conversationId: number): Promise<boolean> {
  const config = signupCheck(ctx);
  if (!config) return false;
  const held = await ctx.db
    .prepare(
      `UPDATE conversations SET signup_opened_at = ?1, signup_ask_at = MIN(?1 + ?2, last_inbound_at + ?3)
       WHERE id = ?4 AND state = 'awaiting_open' AND signup_ref IS NOT NULL AND signup_ask_at IS NULL AND last_inbound_at + ?3 > ?1 RETURNING id`,
    )
    .bind(ctx.now(), config.waitMs, MESSAGING_WINDOW - WINDOW_MARGIN, conversationId)
    .first();
  return held !== null;
}

type SignupRow = Conversation & { signup_ref: string | null; signup_opened_at: number | null };

/** D1 queries a run must still have to take on a waiting ask, or the check after one: an ask takes about 8, and the rest of the run keeps its room. */
const SIGNUP_ASK_ROOM = 20;
const SIGNUP_RECHECK_ROOM = 6;
/** The one check after an ask comes this long after the open, and no sooner than this after the ask. */
const SIGNUP_RECHECK_AFTER_OPEN = HOUR;
const SIGNUP_RECHECK_AFTER_ASK = 10 * MINUTE;

const minutes = (ms: number): string => `${Math.max(0, Math.round(ms / MINUTE))} min`;

/**
 * Called by the Cron: the email asks whose wait is over, at most `limit`. Each is
 * taken first, so two runs can't send it twice, and one this run has no room for
 * stays taken for a later run. While Meta has paused the app they wait, as retries do.
 */
export async function sendWaitingAsks(ctx: Ctx, limit: number): Promise<void> {
  // Never switched on: nothing can be waiting, so nothing is read.
  if (!ctx.meta || !ctx.settings.signup_check_since || paused(ctx.load, ctx.now())) return;
  // Each takes two requests: the check and the DM.
  const room = () => ctx.budget.left >= 2 && ctx.budget.queriesLeft >= SIGNUP_ASK_ROOM;
  if (!room()) return;
  const now = ctx.now();
  const { results } = await ctx.db
    .prepare(
      `UPDATE conversations SET signup_ask_at = ?1
       WHERE id IN (SELECT id FROM conversations WHERE signup_ask_at IS NOT NULL AND signup_ask_at <= ?2 ORDER BY signup_ask_at LIMIT ?3)
       RETURNING *`,
    )
    .bind(now + CHECK_LOCK, now, limit)
    .all<SignupRow>();
  for (const row of results) {
    if (!room()) break;
    await sendWaitingAsk(ctx, row);
  }
}

/**
 * One waiting ask: not sent to someone who signed up on the page their link led to,
 * and otherwise sent as it would have been at the open. A check with no clear answer
 * counts as not signed up. With the check switched off since, it is sent unchecked.
 */
async function sendWaitingAsk(ctx: Ctx, row: SignupRow): Promise<void> {
  const campaign = await getCampaign(ctx.db, row.campaign_id);
  if (row.state !== "awaiting_open" || !campaign || !asksAfterOpen(campaign)) {
    // Nothing to ask any more.
    await ctx.db.prepare("UPDATE conversations SET signup_ask_at = NULL, state = CASE WHEN state = 'awaiting_open' THEN 'done' ELSE state END WHERE id = ?").bind(row.id).run();
    return;
  }
  const who = { campaignId: campaign.id, igUserId: row.ig_user_id, username: row.username };
  const opened = row.signup_opened_at ?? ctx.now();
  const inWindow = ctx.now() <= (row.last_inbound_at ?? 0) + MESSAGING_WINDOW;
  const config = signupCheck(ctx);
  const answer = config && row.signup_ref && inWindow ? await askSignup(ctx, config, row.signup_ref) : null;
  // Taken out of awaiting_open only now, so a run cut off during the check leaves the ask for a later one.
  const conversation = await ctx.db
    .prepare("UPDATE conversations SET state = 'done', signup_ask_at = NULL WHERE id = ? AND state = 'awaiting_open' RETURNING *")
    .bind(row.id)
    .first<Conversation>();
  if (!conversation) return;
  if (answer?.signedUp) {
    const when = answer.at === null ? `, found ${minutes(ctx.now() - opened)} after the open` : ` ${minutes(answer.at - opened)} after the open`;
    // Neither a failure nor an email of ours: the signup is the page's.
    await log(ctx, { kind: "signup_check", outcome: "skipped", reason: `no email ask: signed up on the page${when}`, ...who });
    return;
  }
  if (answer?.problem) await log(ctx, { kind: "signup_check", outcome: "skipped", reason: `no answer (${answer.problem}), so the email ask goes out`, ...who });
  const after = !answer ? "" : answer.problem ? ", signup check unanswered" : `, no page signup ${minutes(ctx.now() - opened)} after it`;
  if (!(await askNow(ctx, conversation, campaign, after)) || !answer) return;
  // Only if the ask went out or waits on a retry.
  await ctx.db
    .prepare("UPDATE conversations SET signup_recheck_at = ? WHERE id = ? AND (state = 'optional_email' OR pending_message IS NOT NULL)")
    .bind(Math.max(opened + SIGNUP_RECHECK_AFTER_OPEN, ctx.now() + SIGNUP_RECHECK_AFTER_ASK), conversation.id)
    .run();
}

/**
 * Called by the Cron: about an hour after the open, checks once more whether someone
 * who was asked signed up on the page after all, to tune the wait by. Records only.
 */
export async function recheckSignups(ctx: Ctx, limit: number): Promise<void> {
  const room = () => ctx.budget.left >= 1 && ctx.budget.queriesLeft >= SIGNUP_RECHECK_ROOM;
  if (!ctx.settings.signup_check_since || !room()) return;
  const now = ctx.now();
  const { results } = await ctx.db
    .prepare(
      `UPDATE conversations SET signup_recheck_at = ?1
       WHERE id IN (SELECT id FROM conversations WHERE signup_recheck_at IS NOT NULL AND signup_recheck_at <= ?2 ORDER BY signup_recheck_at LIMIT ?3)
       RETURNING *`,
    )
    .bind(now + CHECK_LOCK, now, limit)
    .all<SignupRow>();
  const config = signupCheck(ctx);
  for (const row of results) {
    if (!room()) break;
    const answer = config && row.signup_ref ? await askSignup(ctx, config, row.signup_ref) : null;
    const clear = ctx.db.prepare("UPDATE conversations SET signup_recheck_at = NULL WHERE id = ?").bind(row.id);
    if (!answer) {
      await clear.run();
      continue;
    }
    const opened = row.signup_opened_at ?? ctx.now();
    const reason = answer.signedUp
      ? `asked, then signed up on the page${answer.at === null ? `, found ${minutes(ctx.now() - opened)}` : ` ${minutes(answer.at - opened)}`} after the open`
      : answer.problem
        ? `asked, later check got no answer (${answer.problem})`
        : `asked, no page signup ${minutes(ctx.now() - opened)} after the open`;
    await ctx.db.batch([
      clear,
      logStatement(ctx, { kind: "signup_check", outcome: answer.signedUp || !answer.problem ? "received" : "skipped", reason, campaignId: row.campaign_id, igUserId: row.ig_user_id, username: row.username }),
    ]);
  }
}

async function dmKeyword(ctx: Ctx, campaign: Campaign, ev: InboundEvent): Promise<void> {
  const existing = await getConversation(ctx.db, campaign.id, ev.senderId);
  if (existing) {
    // They asked again by DM; sending the link once more is what they want.
    if (LINK_STATES.includes(existing.state)) {
      await touch(ctx, existing, ev.timestamp);
      await send(ctx, existing, campaign, linkMessage(campaign, person(existing)), existing.state, "link sent again on request", "link");
    }
    return;
  }
  // They wrote first, so Meta already answers whether they follow: the check needs no button here.
  const gate = gateConfig(ctx.settings);
  const arm = gateApplies(gate, campaign, ctx.now()) ? await gateArm(gate.percent, ev.senderId) : null;
  let profile: Person = {};
  let follows: boolean | null = null;
  if (ctx.budget.take()) {
    if (campaign.followCheck || arm) {
      const status = await ctx.meta!.getFollowStatus(ev.senderId).catch(() => null);
      if (status) ({ follows, ...profile } = status);
    } else {
      profile = await ctx.meta!.getProfile(ev.senderId).catch(() => ({}));
    }
  }
  await noteOwnAccounts(ctx, [{ username: profile.username, id: ev.senderId }]);
  const first =
    arm === "gate" && follows === false
      ? gateAsk(gate, campaign, profile, 1)
      : // The gate, while on, replaces the campaign's own check.
        firstMessage(arm ? { ...campaign, followCheck: false } : campaign, "dm", profile, follows, askOnOpen(ctx));
  const claimed = await claimConversation(ctx.db, {
    campaignId: campaign.id,
    igUserId: ev.senderId,
    commenterId: null,
    username: profile.username ?? null,
    trigger: "dm",
    commentId: null,
    state: first.state,
    lastInboundAt: ev.timestamp,
    now: ctx.now(),
  });
  if (claimed === null) return;
  const conversation: Conversation = {
    id: claimed,
    campaign_id: campaign.id,
    ig_user_id: ev.senderId,
    commenter_id: null,
    username: profile.username ?? null,
    name: profile.name ?? "",
    trigger: "dm",
    comment_id: null,
    state: first.state,
    first_sent_at: null,
    last_inbound_at: ev.timestamp,
    follow_asked: 0,
    follows: null,
    gate_arm: null,
    gate_typed: 0,
    recheck_from: null,
    gate_passed_at: null,
    created_at: ctx.now(),
    updated_at: ctx.now(),
  };
  if (profile.name) await ctx.db.prepare("UPDATE conversations SET name = ? WHERE id = ?").bind(profile.name, claimed).run();
  // Before the send, which counts an ask and sets its rechecks by the half.
  if (arm) await recordFirstCheck(ctx, conversation, arm, follows);
  const asked = first.state === "awaiting_follow";
  const reason = asked ? "DM keyword, asked to follow" : "DM keyword";
  const ok = await send(ctx, conversation, campaign, first.message, first.state, reason, LINK_STATES.includes(first.state) ? "link" : "message", { firstSent: true });
  if (!ok) return releaseClaim(ctx.db, conversation.id);
  if (follows !== null) {
    // In the gate, send() counted the ask already.
    const count = arm ? "" : ", follow_asked = ?3";
    await ctx.db.prepare(`UPDATE conversations SET follows = ?1${count} WHERE id = ?2`).bind(...(arm ? [follows ? 1 : 0, claimed] : [follows ? 1 : 0, claimed, asked ? 1 : 0])).run();
  }
}

/**
 * Asks Meta once for the person's name, for {name}. Allowed now that they have
 * tapped or written. An empty string records that Meta had none.
 */
async function learnProfile(ctx: Ctx, conversation: Conversation): Promise<void> {
  if (conversation.name !== null || !ctx.budget.take()) return;
  const profile = await ctx.meta!.getProfile(conversation.ig_user_id).catch(() => ({ name: null, username: null }));
  conversation.name = profile.name ?? "";
  conversation.username ??= profile.username;
  await ctx.db
    .prepare("UPDATE conversations SET name = ?, username = COALESCE(username, ?) WHERE id = ?")
    .bind(conversation.name, profile.username, conversation.id)
    .run();
  await noteOwnAccounts(ctx, [{ username: conversation.username, id: conversation.ig_user_id }]);
}

function advance(
  ctx: Ctx,
  conversation: Conversation,
  campaign: Campaign,
  next: { message: OutMessage; state: ConversationState },
  reason: string,
): Promise<void> {
  const kind = LINK_STATES.includes(next.state) ? "link" : "message";
  return send(ctx, conversation, campaign, next.message, next.state, reason, kind).then(() => undefined);
}

/** Logged when a message is not retried any more: the owner can still send it from To check. */
export const MESSAGE_GAVE_UP_REASON = "Meta rate limit or outage, stopped retrying: send it from To check";

const CLEAR_PENDING =
  "pending_message = NULL, pending_state = NULL, pending_reason = NULL, pending_kind = NULL, pending_attempts = 0, pending_at = NULL, pending_since = NULL";

/**
 * Sends a follow-up and moves the conversation on. Refuses outside the 24-hour
 * window that the person's last tap or message opened. If Meta rejects a button
 * template, the same content goes again as plain text. If Meta refuses for a passing
 * reason (a rate limit, an outage), or the run has no room left, what was due is kept
 * on the conversation and the Cron sends it later, on the schedule in retry.ts, never past
 * Meta's 24 hours; `attempt` is how many times it was already tried. A first DM by DM keyword is not kept: its
 * claim is released, and the person can write again.
 */
async function send(
  ctx: Ctx,
  conversation: Conversation,
  campaign: Campaign,
  message: OutMessage,
  state: ConversationState,
  reason: string,
  kind: "link" | "message",
  opts: { firstSent?: boolean; attempt?: number; since?: number } = {},
): Promise<boolean> {
  const who = { campaignId: campaign.id, igUserId: conversation.ig_user_id, username: conversation.username };
  const opened = conversation.last_inbound_at;
  const windowEnds = (opened ?? 0) + MESSAGING_WINDOW;
  if (opened === null || ctx.now() > windowEnds) {
    if (opts.attempt !== undefined) await ctx.db.prepare(`UPDATE conversations SET ${CLEAR_PENDING} WHERE id = ?`).bind(conversation.id).run();
    await log(ctx, { kind: "message", outcome: "skipped", reason: "outside Meta's 24-hour window", ...who });
    return false;
  }
  const since = opts.since ?? ctx.now();
  // A follow ask can still be on its way when a tap or a recheck sends the link: it
  // then writes nothing over it, neither its state nor a retry of its own.
  const stillWaiting = isFollowState(state) ? " AND state IN ('opened', 'awaiting_follow', 'follow_reasked') AND gate_passed_at IS NULL" : "";
  const keep = (attempts: number, nextAt: number | null, refusedSince: number | null) =>
    ctx.db
      .prepare(
        `UPDATE conversations SET pending_message = ?, pending_state = ?, pending_reason = ?, pending_kind = ?, pending_attempts = ?, pending_at = ?,
           pending_since = ? WHERE id = ?${stillWaiting}`,
      )
      .bind(JSON.stringify(message), state, reason, kind, attempts, nextAt, refusedSince, conversation.id);
  if (!ctx.budget.take()) {
    // No room in this run: the next one sends it, with no attempt counted.
    if (opts.firstSent) await log(ctx, { kind: "message", outcome: "failed", reason: "too many requests in one run", ...who });
    else if (opts.attempt === undefined) await ctx.db.batch([keep(0, ctx.now(), null), logStatement(ctx, { kind: "message", outcome: "queued", reason: "waiting for the next run", ...who })]);
    return false;
  }
  // The campaign's links go out as /go/ links, so a click can be counted.
  const out = await trackLinks(ctx, conversation.id, campaign, message);
  try {
    await sendWithFallback((m) => ctx.meta!.sendMessage(conversation.ig_user_id, m), out);
  } catch (err) {
    const { reason: why, detail } = explainError(err);
    if (!(err instanceof MetaError && err.transient) || opts.firstSent) {
      const clear = opts.attempt !== undefined ? [ctx.db.prepare(`UPDATE conversations SET ${CLEAR_PENDING} WHERE id = ?${stillWaiting}`).bind(conversation.id)] : [];
      await ctx.db.batch([...clear, logStatement(ctx, { kind: "message", outcome: "failed", reason: why, ...who, detail })]);
      return false;
    }
    const attempts = (opts.attempt ?? 0) + 1;
    const plan = messagePlan(since, opened);
    const next = nextTry(ctx, plan, attempts - 1);
    await ctx.db.batch([
      keep(attempts, next?.at ?? null, since),
      logStatement(ctx, { kind: "message", outcome: "failed", reason: retryLog(ctx, attempts - 1, next, plan.times.length), ...who, detail }),
    ]);
    return false;
  }
  const now = ctx.now();
  const followAsked = state === "awaiting_follow" ? 1 : state === "follow_reasked" ? 2 : null;
  await ctx.db.batch([
    opts.firstSent
      ? ctx.db
          .prepare(`UPDATE conversations SET state = ?, first_sent_at = ?, updated_at = ?, ${CLEAR_PENDING} WHERE id = ?`)
          .bind(state, now, now, conversation.id)
      : ctx.db.prepare(`UPDATE conversations SET state = ?, updated_at = ?, ${CLEAR_PENDING} WHERE id = ?${stillWaiting}`).bind(state, now, conversation.id),
    // In the follow gate each ask adds one, and starts the rechecks from now; a
    // campaign's own check has two asks, told apart by the state.
    ...(followAsked === null
      ? []
      : conversation.gate_arm === "gate"
        ? [
            ctx.db
              .prepare(`UPDATE conversations SET follow_asked = follow_asked + 1, recheck_from = ?1, recheck_at = ?2 WHERE id = ?3${stillWaiting}`)
              .bind(now, now + RECHECKS[0]!, conversation.id),
          ]
        : [ctx.db.prepare(`UPDATE conversations SET follow_asked = ? WHERE id = ?${stillWaiting}`).bind(followAsked, conversation.id)]),
    logStatement(ctx, { kind, outcome: "sent", reason, ...who }),
  ]);
  conversation.state = state;
  return true;
}

/** A conversation with a message waiting after a refusal, as the Cron and To check read it. */
type PendingRow = Conversation & {
  pending_message: string;
  pending_state: ConversationState;
  pending_reason: string;
  pending_kind: "link" | "message";
  pending_attempts: number;
  pending_since: number | null;
};

/** Sends a waiting message once more, through send(), counting the attempt. */
async function sendPending(ctx: Ctx, row: PendingRow): Promise<boolean> {
  const campaign = await getCampaign(ctx.db, row.campaign_id);
  let message: OutMessage | null = null;
  try {
    message = JSON.parse(row.pending_message) as OutMessage;
  } catch {
    // Unreadable: nothing to send.
  }
  if (!campaign || !message) {
    await ctx.db.prepare(`UPDATE conversations SET ${CLEAR_PENDING} WHERE id = ?`).bind(row.id).run();
    return false;
  }
  // The Cron reads several waiting messages at once: a follow ask is read again before
  // it goes, in case a tap has sent the link since.
  if (isFollowState(row.pending_state)) {
    const still = await ctx.db.prepare("SELECT 1 FROM conversations WHERE id = ? AND pending_message = ? AND gate_passed_at IS NULL").bind(row.id, row.pending_message).first();
    if (!still) return false;
  }
  // A tap on a campaign switched off since still gets its answer, as a live tap would.
  return send(ctx, row, campaign, message, row.pending_state, row.pending_reason, row.pending_kind, { attempt: row.pending_attempts, since: row.pending_since ?? undefined });
}

/** How long a retry the Cron took is kept from another Cron run. */
const RETRY_LOCK = 2 * MINUTE;

/**
 * Called by the Cron: sends the messages Meta refused that are due again, at most
 * `limit`. Each is taken first (its next try moved a little later), so two runs
 * can't send it twice.
 */
export async function retryPendingMessages(ctx: Ctx, limit: number): Promise<void> {
  // While Meta has paused the app, retries wait for the pause to end.
  if (!ctx.meta || limit <= 0 || paused(ctx.load, ctx.now())) return;
  const now = ctx.now();
  const { results } = await ctx.db
    .prepare(
      `UPDATE conversations SET pending_at = ?1
       WHERE id IN (SELECT id FROM conversations WHERE pending_at IS NOT NULL AND pending_at <= ?2 AND pending_message IS NOT NULL ORDER BY pending_at LIMIT ?3)
       RETURNING *`,
    )
    .bind(now + RETRY_LOCK, now, limit)
    .all<PendingRow>();
  for (const row of results) {
    if (ctx.budget.left < 1 || ctx.budget.queriesLeft < 8) break;
    await sendPending(ctx, row);
  }
}

/**
 * The owner's "Send" under To check: sends a message Meta refused now, whether the
 * Cron is still retrying it or stopped. Only one still waiting and still inside Meta's
 * 24-hour window. Returns whether it went out, or null when nothing was waiting.
 */
export async function sendPendingNow(ctx: Ctx, campaignId: number, conversationId: number): Promise<boolean | null> {
  if (!ctx.meta) return null;
  const row = await ctx.db
    .prepare(
      // Kept from the Cron while this click sends it; a refusal sets the next try again.
      `UPDATE conversations SET pending_at = ? WHERE id = ? AND campaign_id = ? AND pending_message IS NOT NULL RETURNING *`,
    )
    .bind(ctx.now() + RETRY_LOCK, conversationId, campaignId)
    .first<PendingRow>();
  if (!row) return null;
  return sendPending(ctx, row);
}

/** Records the person's latest tap or message: the start of a new 24-hour window. */
async function touch(ctx: Ctx, conversation: Conversation, at: number): Promise<void> {
  conversation.last_inbound_at = Math.max(conversation.last_inbound_at ?? 0, at);
  await ctx.db
    .prepare("UPDATE conversations SET last_inbound_at = ?, updated_at = ? WHERE id = ?")
    .bind(conversation.last_inbound_at, ctx.now(), conversation.id)
    .run();
}
