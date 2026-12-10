import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { brand, parseApps } from "../src/pages/html";
import { setupWorld } from "./helpers";

// Invented apps on invented addresses.
const APPS = [
  { mark: "N", name: "Notes Place", line: "Notes and drafts", href: "https://notes.example/" },
  { mark: "O", name: "OwnChats", line: "Comment to DM", href: "https://chats.example/", current: true },
  { mark: "L", name: "List Place", line: "Lists and people", href: "https://lists.example/" },
];

const settable = env as unknown as { APP_SWITCHER?: unknown };

describe("the app switcher", () => {
  let cookie: string;
  let w: Awaited<ReturnType<typeof setupWorld>>;

  beforeEach(async () => {
    w = await setupWorld();
    cookie = await w.signIn();
  });
  afterEach(() => {
    delete settable.APP_SWITCHER;
  });

  const top = async (path = "/dashboard") => {
    const page = await (await w.fetch(path, { headers: { cookie } })).text();
    return /<header class="top">.*?<\/header>/s.exec(page)?.[0] ?? "";
  };

  it("shows the plain name, linking home, while no apps are set", async () => {
    const bar = await top();
    expect(bar).toContain(`<a class="brand" href="/" title="Home">OwnChats</a>`);
    expect(bar).not.toContain(`<details class="apps"`);
  });

  it("opens the apps in their order, this one ticked and linking home, the others in the same tab", async () => {
    settable.APP_SWITCHER = JSON.stringify(APPS);
    for (const path of ["/dashboard", "/dashboard/leads", "/dashboard/activity", "/dashboard/settings", "/setup"]) {
      const bar = await top(path);
      expect(bar).toContain(`<details class="apps"><summary aria-label="OwnChats: switch app"`);
      const links = [...bar.matchAll(/<div class="menu">(.*?)<\/div><\/details>/gs)][0]![1]!;
      const items = [...links.matchAll(/<a ([^>]*)>.*?<b>(.*?)<\/b><small>(.*?)<\/small>/g)].map((m) => [m[1], m[2], m[3]]);
      expect(items).toEqual([
        [`href="https://notes.example/"`, "Notes Place", "Notes and drafts"],
        [`href="/" aria-current="page"`, "OwnChats", "Comment to DM"],
        [`href="https://lists.example/"`, "List Place", "Lists and people"],
      ]);
      expect(links).not.toContain("target=");
      expect(links.match(/class="tick"/g)).toHaveLength(1);
      // The rest of the bar stays as it was.
      expect(bar).toContain(`<nav class="tabs" aria-label="Main">`);
      expect(bar).toContain(`href="/setup"`);
      expect(bar).toContain(`<form method="post" action="/logout"><button>Sign out</button></form>`);
    }
  });

  it("takes the list itself, as wrangler.jsonc vars give it", async () => {
    settable.APP_SWITCHER = APPS;
    expect(await top()).toContain(`<details class="apps">`);
  });

  it("falls back to the plain name when the list is not valid", () => {
    const plain = `<a class="brand" href="/" title="Home">OwnChats</a>`;
    const bad: unknown[] = [
      undefined,
      "",
      "not json",
      "{}",
      [APPS[1]],
      APPS.map((a) => ({ ...a, current: false })),
      APPS.map((a) => ({ ...a, current: true })),
      [APPS[0], APPS[1], { ...APPS[2], href: "javascript:alert(1)" }],
      [APPS[0], { ...APPS[1], mark: "" }],
    ];
    for (const value of bad) expect(brand(parseApps(value)).value).toBe(plain);
  });

  it("escapes what the list says", () => {
    const apps = parseApps([{ ...APPS[0], name: "<b>x</b>" }, APPS[1]]);
    expect(brand(apps).value).toContain("&lt;b&gt;x&lt;/b&gt;");
  });
});
