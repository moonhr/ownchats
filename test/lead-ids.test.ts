import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { OPEN_PAYLOAD_PREFIX } from "../src/campaigns";
import { BASE, FAN, FAN2, setupWorld } from "./helpers";

// Everything here is invented.

describe("a new lead after the newest one was deleted", () => {
  let w: Awaited<ReturnType<typeof setupWorld>>;
  let campaign: number;
  beforeEach(async () => {
    w = await setupWorld();
    await w.lead_webhook();
    campaign = await w.campaign({ emailMode: "first" });
  });

  async function giveEmail(who: typeof FAN, email: string) {
    await w.sendComment(w.comment("agents", who));
    await w.tap(who.id, `${OPEN_PAYLOAD_PREFIX}${campaign}`);
    await w.sendDm(who.id, email);
  }
  const deletePerson = async (who: typeof FAN) =>
    w.fetch("/dashboard/people/delete", {
      method: "POST",
      headers: { cookie: await w.signIn(), origin: BASE, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ig_user_id: who.id }),
    });
  const leads = async () => (await env.DB.prepare("SELECT id, email FROM leads ORDER BY id").all<{ id: number; email: string }>()).results;
  /** What the receiver was told: the event, and the lead it names. */
  const told = () => w.receiver.bodies().map((b) => [b.event, b.lead.id, b.lead.email]);

  it("gets an id of its own, so the webhook never names two people by one", async () => {
    await giveEmail(FAN, "fan@example.com");
    const first = (await leads())[0]!.id;
    await deletePerson(FAN);
    await giveEmail(FAN2, "other@example.com");
    const second = (await leads())[0]!.id;

    expect(second).toBeGreaterThan(first);
    expect(told()).toEqual([
      ["lead.created", first, "fan@example.com"],
      ["lead.deleted", first, "fan@example.com"],
      ["lead.created", second, "other@example.com"],
    ]);
  });

  it("never reuses an id, however the lead is added", async () => {
    await giveEmail(FAN, "fan@example.com");
    const first = (await leads())[0]!.id;
    await deletePerson(FAN);
    // Added by hand, straight into the database.
    const row = await env.DB.prepare(
      "INSERT INTO leads (campaign_id, ig_user_id, email, consent_text, consented_at) VALUES (?, 'by-hand', 'hand@example.com', 'ok', 1) RETURNING id",
    )
      .bind(campaign)
      .first<{ id: number }>();
    expect(row!.id).toBeGreaterThan(first);
  });

  it("keeps a person's id when they give the same campaign another email", async () => {
    await giveEmail(FAN, "fan@example.com");
    const id = (await leads())[0]!.id;
    // Waiting for an email again, so the next one is saved over the first.
    await env.DB.prepare("UPDATE conversations SET state = 'awaiting_email'").run();
    await w.sendDm(FAN.id, "new@example.com");

    expect(await leads()).toEqual([{ id, email: "new@example.com" }]);
    expect(told()).toEqual([
      ["lead.created", id, "fan@example.com"],
      ["lead.created", id, "new@example.com"],
    ]);
  });
});

/** The database of a copy made before migration 0021, filled in, then brought up to date. */
describe("upgrading a copy to lead ids that are never reused", () => {
  const db = env.UPGRADE_DB;
  const run = (sql: string, ...binds: unknown[]) => db.prepare(sql).bind(...binds);
  const rows = async <T = Record<string, unknown>>(sql: string) => (await db.prepare(sql).all<T>()).results;
  const lead = (id: number, campaignId = 1, username: string | null = "invented_name") =>
    run(
      "INSERT INTO leads (id, campaign_id, ig_user_id, username, email, consent_text, consented_at) VALUES (?, ?, ?, ?, ?, 'Invented consent', ?)",
      id,
      campaignId,
      `person-${id}`,
      username,
      `person${id}@example.com`,
      1000 + id,
    );
  const delivery = (id: string, event: string, payload: string, status = "pending") =>
    run("INSERT INTO deliveries (id, event, payload, status, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)", id, event, payload, status);
  const names = (leadId: number) => JSON.stringify({ lead: { id: leadId, email: "gone@example.com" } });
  const nextId = async () =>
    (await db.prepare("INSERT INTO leads (campaign_id, ig_user_id, email, consent_text, consented_at) VALUES (1, 'next', 'next@example.com', 'ok', 1) RETURNING id").first<{ id: number }>())!.id;

  /** The leads table as SQLite holds it: columns, indexes, and the statements that made them, comments and spacing aside. */
  async function shape() {
    const sql = await rows<{ name: string; sql: string | null }>("SELECT name, sql FROM sqlite_master WHERE tbl_name = 'leads' ORDER BY name");
    return {
      columns: await rows("SELECT name, type, \"notnull\", dflt_value, pk FROM pragma_table_info('leads') ORDER BY cid"),
      indexes: await rows(
        "SELECT i.name, i.\"unique\", i.origin, c.seqno, c.name AS column_name FROM pragma_index_list('leads') i JOIN pragma_index_info(i.name) c ORDER BY i.name, c.seqno",
      ),
      statements: sql.map((r) => ({ name: r.name, sql: r.sql?.replace(/--.*$/gm, "").replace(/\s+/g, " ").trim() ?? null })),
    };
  }

  /** Drops everything, then builds the schema as it was before 0021. */
  beforeEach(async () => {
    const tables = await rows<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'");
    if (tables.length) await db.batch(tables.map((t) => db.prepare(`DROP TABLE ${t.name}`)));
    await applyD1Migrations(
      db,
      env.TEST_MIGRATIONS.filter((m) => m.name < "0021"),
    );
  });
  const upgrade = () => applyD1Migrations(db, env.TEST_MIGRATIONS);

  it("keeps every lead, column, constraint and index as it was", async () => {
    // A gap in the ids, no username, and a lead 0020 marked as a deleted campaign's.
    await db.batch([lead(1), lead(4, -3, null)]);
    const before = await shape();
    const data = await rows("SELECT * FROM leads ORDER BY id");

    await upgrade();

    const after = await shape();
    expect(after.columns).toEqual(before.columns);
    expect(after.indexes).toEqual(before.indexes);
    // The one difference.
    expect(after.statements.map((s) => ({ ...s, sql: s.sql?.replace(" AUTOINCREMENT", "") ?? null }))).toEqual(before.statements);
    expect(after.statements.find((s) => s.name === "leads")!.sql).toContain("id INTEGER PRIMARY KEY AUTOINCREMENT,");
    expect(after.indexes.map((i) => i.name)).toContain("leads_time");
    expect(await rows("SELECT * FROM leads ORDER BY id")).toEqual(data);
    expect(await rows("SELECT name FROM sqlite_master WHERE name = 'leads_before'")).toEqual([]);
    const again = run("INSERT INTO leads (campaign_id, ig_user_id, email, consent_text, consented_at) VALUES (1, 'person-1', 'again@example.com', 'ok', 1)");
    await expect(again.run()).rejects.toThrow(/UNIQUE constraint failed: leads\.campaign_id, leads\.ig_user_id/);
  });

  it("starts a new copy at 1", async () => {
    await upgrade();
    expect(await nextId()).toBe(1);
  });

  it.each(["lead.created", "lead.deleted"])("does not give out an id that only a waiting %s still names", async (event) => {
    await db.batch([lead(2), delivery("d", event, names(9))]);
    await upgrade();
    // Nothing was added to the leads on the way.
    expect(await rows("SELECT id FROM leads")).toEqual([{ id: 2 }]);
    expect(await nextId()).toBe(10);
  });

  it("remembers a waiting deletion when no lead is left", async () => {
    await db.batch([delivery("d", "lead.deleted", names(7))]);
    await upgrade();
    expect(await rows("SELECT id FROM leads")).toEqual([]);
    expect(await nextId()).toBe(8);
  });

  it("numbers on from the highest lead left when no delivery names a higher one", async () => {
    await db.batch([lead(1), lead(4), delivery("d", "lead.deleted", names(2))]);
    await upgrade();
    expect(await nextId()).toBe(5);
  });

  it("reads past deliveries that name no lead", async () => {
    await db.batch([
      lead(3),
      delivery("settled", "lead.created", "{}", "delivered"),
      delivery("test", "lead.created", names(0)),
      delivery("alert", "alert", JSON.stringify({ title: "Invented alert" })),
      delivery("by-hand", "lead.deleted", "not JSON", "failed"),
    ]);
    await upgrade();
    expect(await rows("SELECT id FROM leads")).toEqual([{ id: 3 }]);
    expect(await nextId()).toBe(4);
  });
});
