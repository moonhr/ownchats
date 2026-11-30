import type { Ctx } from "./context";
import { saveSettings, type Settings } from "./settings";

/**
 * The owner's own Instagram accounts, the ones they test with (Settings, "Your own
 * accounts"). OwnChats treats them like anyone else and leaves them out of its
 * counts. They are left out when counting, not when writing: adding an account also
 * takes out what it did before, and removing it brings that back.
 */
export interface OwnAccount {
  /** The username, in lower case, without the @. */
  name: string;
  /** The ids Instagram has shown for this name; none until it comments or writes. */
  ids: string[];
}

export const OWN_ACCOUNTS_MAX = 10;
const USERNAME = /^[a-z0-9._]{1,30}$/;

/** A username as typed ("@Name"), as it is kept; null when Instagram would not allow it. */
export function usernameFrom(text: string): string | null {
  const name = text.trim().replace(/^@/, "").toLowerCase();
  return USERNAME.test(name) ? name : null;
}

export function ownAccounts(s: Settings): OwnAccount[] {
  try {
    const saved = s.own_accounts ? (JSON.parse(s.own_accounts) as unknown) : null;
    if (!Array.isArray(saved)) return [];
    return (saved as Array<Partial<OwnAccount>>).flatMap((a) =>
      typeof a?.name === "string" ? [{ name: a.name, ids: Array.isArray(a.ids) ? a.ids.filter((id): id is string => typeof id === "string") : [] }] : [],
    );
  } catch {
    return [];
  }
}

export async function saveOwnAccounts(ctx: Ctx, accounts: OwnAccount[]): Promise<void> {
  const own_accounts = JSON.stringify(accounts);
  await saveSettings(ctx.db, ctx.env.ADMIN_PASSWORD, { own_accounts }, ctx.now());
  ctx.settings.own_accounts = own_accounts;
  ctx.own = undefined;
}

/**
 * Remembers the ids of own accounts as their names turn up: a name saved before the
 * account ever commented has no id yet. Writes only when there is a new one.
 */
export async function noteOwnAccounts(ctx: Ctx, seen: Array<{ username?: string | null; id?: string | null }>): Promise<void> {
  const accounts = ownAccounts(ctx.settings);
  if (!accounts.length) return;
  let found = false;
  for (const { username, id } of seen) {
    if (!username || !id) continue;
    const account = accounts.find((a) => a.name === username.toLowerCase());
    if (!account || account.ids.includes(id)) continue;
    account.ids.push(id);
    found = true;
  }
  if (found) await saveOwnAccounts(ctx, accounts);
}

/** What counts leave out. */
export interface OwnRows {
  /** The accounts' ids, and the other id their conversations know: a comment and a DM can carry different ones. */
  people: string[];
  conversations: number[];
}

/** Read once per invocation; with no own accounts it costs nothing. */
export function ownRows(ctx: Ctx): Promise<OwnRows> {
  return (ctx.own ??= readOwnRows(ctx));
}

async function readOwnRows(ctx: Ctx): Promise<OwnRows> {
  const ids = ownAccounts(ctx.settings).flatMap((a) => a.ids);
  if (!ids.length) return { people: [], conversations: [] };
  // Two lookups, each by its own index.
  const { results } = await ctx.db
    .prepare(
      `SELECT id, ig_user_id, commenter_id FROM conversations WHERE ig_user_id IN (SELECT value FROM json_each(?1))
       UNION SELECT id, ig_user_id, commenter_id FROM conversations WHERE commenter_id IN (SELECT value FROM json_each(?1))`,
    )
    .bind(JSON.stringify(ids))
    .all<{ id: number; ig_user_id: string; commenter_id: string | null }>();
  const people = new Set(ids);
  for (const r of results) {
    people.add(r.ig_user_id);
    if (r.commenter_id) people.add(r.commenter_id);
  }
  return { people: [...people], conversations: results.map((r) => r.id) };
}

/**
 * The condition that leaves these values out of a query (" AND ..."), or nothing.
 * Written into the SQL as one comparison each: D1 counts every lookup into an
 * IN (...) list as a row read, and a comparison on a column the index holds reads
 * nothing more. Paired up as a tree, because D1 refuses an expression nested more
 * than 100 deep, and a plain chain of ANDs nests once per value.
 */
export function without(column: string, values: ReadonlyArray<string | number>): string {
  if (!values.length) return "";
  const literal = (v: string | number) => (typeof v === "number" ? String(Math.trunc(v)) : `'${v.replace(/'/g, "''")}'`);
  return ` AND ${allOf(values.map((v) => `${column} IS NOT ${literal(v)}`))}`;
}

function allOf(conditions: string[]): string {
  if (conditions.length === 1) return conditions[0]!;
  const half = Math.ceil(conditions.length / 2);
  return `(${allOf(conditions.slice(0, half))} AND ${allOf(conditions.slice(half))})`;
}
