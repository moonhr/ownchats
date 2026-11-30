import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { FOLLOW_PAYLOAD_PREFIX, OPEN_PAYLOAD_PREFIX } from "../src/campaigns";
import { sha256Hex } from "../src/crypto";
import { gateResults } from "../src/gate";
import { MetaError } from "../src/meta/client";
import { ownAccounts, usernameFrom, without } from "../src/own";
import { peopleCounts } from "../src/refused";
import { loadSettings, saveSettings } from "../src/settings";
import { campaignRecent, campaignResults, campaignTotals, listActivity } from "../src/stats";
import { BASE, FAN, REEL, setupWorld } from "./helpers";

type World = Awaited<ReturnType<typeof setupWorld>>;
let w: World;
let id: number;

/** An invented second account of the owner. */
const OWN = { id: "900000000000050", username: "owner.second" };
/** The id its DMs carry, when Meta gives it another than its comments. */
const OWN_DM_ID = "800000000000050";

beforeEach(async () => {
  w = await setupWorld();
  await saveSettings(env.DB, env.ADMIN_PASSWORD, { follow_gate_percent: "100", follow_gate_since: String(w.clock.now()), follow_gate_split_since: String(w.clock.now()) });
  id = await w.campaign({ emailMode: "optional" });
});

/** Saves the list as the owner would, in Settings. */
async function save(typed: string): Promise<Response> {
  const cookie = await w.signIn();
  return w.fetch("/dashboard/settings/own-accounts", {
    method: "POST",
    headers: { cookie, origin: BASE, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ own_accounts: typed }),
    redirect: "manual",
  });
}

const saved = async () => ownAccounts(await loadSettings(env.DB, env.ADMIN_PASSWORD));

/**
 * One person through everything OwnChats counts: a comment answered and one it
 * skips, the tap, the follow ask and the follow, a click, an email, and the keyword
 * by DM for the link again.
 */
async function everything(p: { id: string; username: string }, dmId = p.id): Promise<void> {
  w.meta.usernames.set(dmId, p.username);
  await w.sendComment(w.comment("agents", p));
  await w.sendComment(w.comment("what a nice view", p));
  await w.tap(dmId, `${OPEN_PAYLOAD_PREFIX}${id}`);
  w.meta.followers.add(dmId);
  await w.tap(dmId, `${FOLLOW_PAYLOAD_PREFIX}${id}`);
  await w.openLink(dmId);
  await w.sendDm(dmId, `${p.username.replace(/[^a-z]/g, "")}@example.com`);
  await w.sendDm(dmId, "agents");
}

/** Every number about people OwnChats shows or sends. */
async function numbers() {
  const ctx = await w.ctx();
  const totals = await campaignTotals(ctx);
  const results = await campaignResults(ctx, { id, mediaId: REEL });
  const recent = (await campaignRecent(ctx)).get(id);
  return {
    counts: totals.counts.get(id),
    people: (await peopleCounts(ctx, [id], undefined, totals.people)).get(id),
    peopleReadAgain: (await peopleCounts(ctx, [id])).get(id),
    results,
    byDay: recent?.dmsByDay.join(),
    lastWeek: recent?.dmsLastWeek ?? 0,
    gate: await gateResults(ctx, 0),
  };
}

async function api(path: string): Promise<any> {
  await saveSettings(env.DB, env.ADMIN_PASSWORD, { api_token_hash: await sha256Hex("test-read-token") });
  return (await w.fetch(path, { headers: { authorization: "Bearer test-read-token" } })).json();
}

describe("your own accounts", () => {
  it("are left out of every count, what they did before included, and counted again once removed", async () => {
    await everything(FAN);
    const fanOnly = await numbers();
    const fanOnlyTotals = (await api("/api/stats")).totals;
    expect(fanOnly.counts).toMatchObject({ people: 1, dmsSent: 1, taps: 2, emails: 1, linksSent: 1, clicks: 1 });
    expect(fanOnly.results.resent).toBe(1);
    expect(fanOnly.gate.gate).toMatchObject({ people: 1, notFollowing: 1, links: 1, clicks: 1, emails: 1 });

    await everything(OWN);
    const both = await numbers();
    expect(both.counts).toMatchObject({ people: 2, emails: 2, clicks: 2 });
    expect(both.gate.gate.people).toBe(2);

    expect((await save("@Owner.Second")).status).toBe(303);
    expect(await saved()).toEqual([{ name: "owner.second", ids: [OWN.id] }]);
    expect(await numbers()).toEqual(fanOnly);
    expect((await api("/api/stats")).totals).toEqual(fanOnlyTotals);
    expect((await api("/api/campaigns")).campaigns[0].counts).toMatchObject({ people: 1, emails: 1, asked: 1, tapped: 1, answeredAutomatically: 1 });
    // The log and the leads still show them.
    expect((await listActivity(await w.ctx(), { limit: 200 })).some((r) => r.username === OWN.username)).toBe(true);
    expect((await api("/api/leads")).leads).toHaveLength(2);

    expect((await save("")).status).toBe(303);
    expect(await saved()).toEqual([]);
    expect(await numbers()).toEqual(both);
  });

  it("get everything anyone gets, counted nowhere from their first comment, when listed before it", async () => {
    await w.lead_webhook();
    await everything(FAN);
    const fanOnly = await numbers();
    await save("owner.second");
    expect(await saved()).toEqual([{ name: "owner.second", ids: [] }]);

    await everything(OWN);
    expect(await saved()).toEqual([{ name: "owner.second", ids: [OWN.id] }]);
    // The first DM, the follow ask, the link, the email ask, its thanks and the link again.
    expect(w.meta.sentTo(OWN.id).filter((s) => s.kind === "message").length).toBe(w.meta.sentTo(FAN.id).filter((s) => s.kind === "message").length);
    expect(w.receiver.bodies().map((b) => b.lead.email)).toContain("ownersecond@example.com");
    expect(await numbers()).toEqual(fanOnly);
  });

  it("are known under the id of their DMs too, when it differs from the comment's", async () => {
    await everything(FAN);
    const fanOnly = await numbers();
    await save("owner.second");
    w.meta.messagingIds.set(OWN.id, OWN_DM_ID);
    await everything(OWN, OWN_DM_ID);
    expect(await numbers()).toEqual(fanOnly);
  });

  it("are noted when they only ever write by DM", async () => {
    await save("owner.second");
    w.meta.usernames.set(OWN.id, OWN.username);
    await w.sendDm(OWN.id, "agents");
    expect(await saved()).toEqual([{ name: "owner.second", ids: [OWN.id] }]);
    expect((await numbers()).counts).toBeUndefined();
  });

  it("don't count among the people waiting on you, though To check still has them", async () => {
    await save("owner.second");
    w.meta.failNext("sendPrivateReply", new MetaError("Application request limit reached", 403, 4));
    await w.sendComment(w.comment("agents", OWN));
    const ctx = await w.ctx();
    expect((await peopleCounts(ctx, [id])).get(id)).toMatchObject({ asked: 0, waitingOnYou: 0, refused: { people: 0 } });
    expect((await campaignTotals(ctx)).counts.get(id)?.failed).toBe(1);
  });

  it("refuses a name Instagram wouldn't allow, keeping what was typed and saving nothing", async () => {
    const res = await save("owner.second\nnot-a-name!");
    expect(res.status).toBe(200);
    const page = await res.text();
    expect(page).toContain("Not an Instagram username: not-a-name!");
    expect(page).toContain("owner.second\nnot-a-name!</textarea>");
    expect(await saved()).toEqual([]);
  });

  it("shows each name in Settings, and whether anything was seen from it", async () => {
    await everything(OWN);
    await save("owner.second, never.seen");
    const page = await (await w.fetch("/dashboard/settings", { headers: { cookie: await w.signIn() } })).text();
    expect(page).toContain("@owner.second: left out");
    expect(page).toContain("@never.seen: nothing seen from it yet");
  });
});

describe("usernames and conditions", () => {
  it("takes a username as typed and refuses what isn't one", () => {
    expect(usernameFrom(" @Some_Name.2 ")).toBe("some_name.2");
    for (const bad of ["", "@", "two words", "name!", "a".repeat(31), "o'brien"]) expect(usernameFrom(bad)).toBeNull();
  });

  it("writes nothing for an empty list, and quotes what it writes", async () => {
    expect(without("id", [])).toBe("");
    const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM (SELECT 'a''b' AS v UNION ALL SELECT 'c' UNION ALL SELECT NULL) WHERE 1${without("v", ["a'b"])}`).first<{ n: number }>();
    expect(row?.n).toBe(2);
  });
});
