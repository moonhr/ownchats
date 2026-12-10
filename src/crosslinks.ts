import type { Campaign } from "./campaigns";
import { parseApps, type AppLink } from "./pages/html";

/**
 * Links from a campaign to the same thing in the owner's other apps, read from APP_SWITCHER
 * (env.ts). An entry may carry `video`, an address with `{video}` where the video id goes, and
 * `guide`, an address with `{guide}` where a guide's slug goes, with `guideFrom`, the starts of
 * the campaign links that are guides. OwnChats knows no app or address of its own: with none of
 * these set, a campaign links nowhere.
 */

/** Longest video id or guide slug looked for; anything longer is not one. */
const MAX_KEY = 120;

/** The guide's slug when `url` starts with one of `prefixes`: the next path segment, up to "/", "?" or "#". */
export function guideSlug(url: string, prefixes: string[]): string | null {
  for (const prefix of prefixes) {
    if (!url.startsWith(prefix)) continue;
    const segment = /^[^/?#\s]+/.exec(url.slice(prefix.length))?.[0];
    if (!segment) continue;
    try {
      const slug = decodeURIComponent(segment);
      if (slug.length <= MAX_KEY) return slug;
    } catch {
      // A broken escape is not a slug.
    }
  }
  return null;
}

/** Every `guideFrom` start in the configuration. */
function guidePrefixes(apps: AppLink[] | null): string[] {
  return apps ? apps.flatMap((a) => a.guideFrom) : [];
}

/** The slug of the first of a campaign's links that is a guide, or null. */
export function campaignGuide(campaign: Campaign, apps: AppLink[] | null): string | null {
  const prefixes = guidePrefixes(apps);
  if (!prefixes.length) return null;
  for (const link of campaign.links) {
    const slug = guideSlug(link.url, prefixes);
    if (slug) return slug;
  }
  return null;
}

export interface CrossLink {
  name: string;
  href: string;
}

/** Where this campaign's video and guide live in the other apps, in the order the apps are listed. */
export function crossLinks(campaign: Campaign, config: unknown): CrossLink[] {
  const apps = parseApps(config);
  if (!apps) return [];
  const video = campaign.videoId.trim();
  const guide = campaignGuide(campaign, apps);
  const out: CrossLink[] = [];
  for (const a of apps) {
    if (a.current) continue;
    if (a.video && video) out.push({ name: a.name, href: a.video.replaceAll("{video}", encodeURIComponent(video)) });
    else if (a.guide && guide) out.push({ name: a.name, href: a.guide.replaceAll("{guide}", encodeURIComponent(guide)) });
  }
  return out;
}

/** What the find page was asked for: a video id or a guide slug, or null for anything else. */
export type FindQuery = { video: string } | { guide: string };

export function findQuery(params: URLSearchParams): FindQuery | null {
  const video = params.get("video")?.trim() ?? "";
  const guide = params.get("guide")?.trim() ?? "";
  if (video && guide) return null;
  const key = video || guide;
  if (!key || key.length > MAX_KEY || /[\s<>"]/.test(key)) return null;
  return video ? { video } : { guide };
}

/** The campaigns that match: `video` by video id, `guide` by a link to that guide. */
export function findCampaigns(campaigns: Campaign[], query: FindQuery, config: unknown): Campaign[] {
  if ("video" in query) return campaigns.filter((c) => c.videoId.trim() === query.video);
  const prefixes = guidePrefixes(parseApps(config));
  if (!prefixes.length) return [];
  return campaigns.filter((c) => c.links.some((l) => guideSlug(l.url, prefixes) === query.guide));
}
