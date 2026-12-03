import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import source from "../assets/ownchats-icon.svg?raw";
import { saveSettings } from "../src/settings";
import { setupWorld } from "./helpers";

type World = Awaited<ReturnType<typeof setupWorld>>;
let w: World;

beforeEach(async () => {
  w = await setupWorld();
});

const MARKED = "invented-own-device-token-123";

/** The page carries the icon once, in its head, as the saved SVG, and its policy lets the browser show it. */
async function hasIcon(res: Response, path: string) {
  expect(res.headers.get("content-type"), path).toContain("text/html");
  const head = (await res.text()).split("</head>")[0]!;
  const links = [...head.matchAll(/<link rel="icon" type="image\/svg\+xml" href="data:image\/svg\+xml,([^"]*)">/g)];
  expect(links, path).toHaveLength(1);
  const data = links[0]![1]!;
  expect(data, path).not.toContain("#");
  expect(decodeURIComponent(data), path).toBe(source.trim());
  const images = (res.headers.get("content-security-policy") ?? "").split(";").find((d) => d.trim().startsWith("img-src"));
  expect(images?.trim().split(/\s+/), path).toContain("data:");
}

describe("the tab's icon", () => {
  it("is on every signed-in page", async () => {
    const cookie = await w.signIn();
    const id = await w.campaign();
    for (const path of ["/setup", "/dashboard", "/dashboard/campaigns/new", `/dashboard/campaigns/${id}`, `/dashboard/campaigns/${id}/edit`, "/dashboard/leads", "/dashboard/activity", "/dashboard/settings"]) {
      const res = await w.fetch(path, { headers: { cookie } });
      expect(res.status, path).toBe(200);
      await hasIcon(res, path);
    }
  });

  it("is on every page that answers without signing in", async () => {
    await saveSettings(env.DB, env.ADMIN_PASSWORD, { own_device_token: MARKED });
    for (const path of ["/login", "/privacy", "/terms", "/data-deletion", "/go/abcdefgh12", `/go/mine/${MARKED}`, "/go/mine/replaced-token-0000000000"]) {
      await hasIcon(await w.fetch(path), path);
    }
  });
});
