# Setting up a campaign from a caption

A tool or agent can set up the campaign for the next post without the dashboard. Give it the caption the post will carry, and OwnChats reads the keyword from that caption, so the keyword in the caption and the campaign's keyword can't differ.

It needs the **API write token**: dashboard, Settings, API write token, Create write token. It is shown once and starts with `ocw_`. It creates campaigns, renames them and changes their keywords, checks captions, looks for a new post now ([below](#look-for-a-new-post-now)) and sends test leads to the lead webhook ([lead-webhook.md](lead-webhook.md#send-a-test-lead-through-the-api)), and nothing else. It can't read leads, and the read token (`oc_`) can't create anything. Keep it in your password manager and give it only to the tool that sets up campaigns.

## Check a caption

`POST /api/campaigns/check` saves nothing, and takes either token.

```http
POST /api/campaigns/check
Authorization: Bearer <token>
Content-Type: application/json

{ "caption": "Check your website's SEO with Claude.\n\nComment SEO and I'll send you the guide.", "keywords": ["SEO", "SEOO"] }
```

Send `keywords` for a campaign not created yet, or `campaign_id` to check an existing campaign's keywords.

```json
{
  "keywords": ["SEO", "SEOO"],
  "caption_keywords": ["SEO"],
  "attaches": true,
  "matched_keyword": "SEO",
  "waiting_campaigns_it_would_attach": [],
  "posts_already_up": []
}
```

- `caption_keywords`: what the caption asks people to comment, as written ("Comment SEO" gives `SEO`, "Comment SET UP" gives `SET UP`, "comment 'set up'" gives `set up`). Empty when the caption only mentions a word.
- `attaches`: whether a campaign with these keywords, waiting for the next post, would attach to a post with this caption. It uses the same rule as the Cron: "comment", then the keyword, with only punctuation, emoji or "the word" between.
- `waiting_campaigns_it_would_attach`: campaigns already waiting that this caption would attach. A new campaign for the same post would then answer nobody, since the older campaign wins.
- `posts_already_up`: posts from the last two days with no campaign whose caption asks for these keywords. A waiting campaign only takes posts published after it was created, so if the post is already up, set the campaign on that post in the dashboard instead.

## Create the campaign

`POST /api/campaigns` needs the write token.

```http
POST /api/campaigns
Authorization: Bearer <write token>
Content-Type: application/json

{
  "caption": "Check your website's SEO with Claude.\n\nComment SEO and I'll send you the guide.",
  "spellings": ["SEOO", "S E O"],
  "link": "https://example.com/guides/seo",
  "link_title": "Check your website's SEO with Claude",
  "email_tag": "guideRequested",
  "video_id": "SF-15"
}
```

| Field | Required | Meaning |
|---|---|---|
| `caption` | yes | The caption the post will carry. The keyword is read from it. |
| `keyword` | no | Only when the caption asks for several keywords. It must be one of them. |
| `spellings` | no | Extra spellings, as a list. They don't have to be in the caption. |
| `link` | yes | The link the DM delivers. |
| `link_label` | no | Its button label. Default: the one in Settings, Defaults for new campaigns, or "Open". |
| `link_title` | no | What the link leads to. Shown on its own line under the link message when there is one link, and sent to the lead webhook. |
| `email_tag` | no | Sent to the lead webhook. With one, the campaign asks for an email ("link plus optional email"); without one, it sends the link only. |
| `email_mode` | no | `"none"`, `"optional"` or `"first"`, to choose explicitly. |
| `opening_button` | no | The first DM's button label. Default "Send me the link"; empty string for no button. |
| `video_id` | no | Your id for the video, for example `SF-15`. |
| `trial` | no | `true` when the post will be a Trial Reel. Meta's API doesn't say which posts are trials, so OwnChats only knows what you send. |
| `trial_of` | no | For a trial copy of an earlier video: that video's id, for example `SF-9`. It implies `trial`. |
| `name` | no | Default: the link title (or the keyword), then the video id. |
| `active` | no | Default `true`. |
| `dry_run` | no | `true` checks everything and saves nothing. |

Everything else starts as in the dashboard's "DM with a button, then ask for their email" flow: the default public replies, the first DM, the message with the link, the default email ask and its thank-you (the owner's own from Settings, Defaults for new campaigns, where set). The follow check and the DM keyword are off. All of it can be edited in the dashboard afterwards.

The answer is `201` with the campaign as `GET /api/campaigns` shows it (`counts` and `post` left out) and the caption check. With `dry_run`, it is `200` with `"dry_run": true` and `"id": null`. Read `campaign.warnings` before the post goes up: `email_ask_without_lead_webhook`, for example, means emails would stay in OwnChats.

Refusals, each with `error` in plain words:

- `422`: the caption asks for no keyword, or for several and `keyword` wasn't given, or `keyword` isn't one the caption asks for, or a field is invalid (`errors` lists each one).
- `409`: a campaign with the same `video_id` is already waiting (`campaign_id` names it), or the caption would also attach a campaign that is already waiting.
- `401`: no write token, or the read token.

Every campaign created this way is in the activity log as "API", "Campaign created through the API".

## Change a campaign's name, link title, keywords, video id or trial mark

`POST /api/campaigns/<id>` changes an existing campaign's name, its link title (the dashboard's "What the first link leads to"), its keywords, its video id and its Trial Reel mark, for example when a video's hook changes after its campaign was armed, to add the spellings people type for its keyword, or to say that its post turned out to be a trial. It needs the write token, and changes nothing else on the campaign. Sent with `media_id` alone, the same address attaches a waiting campaign to a post instead (below).

```http
POST /api/campaigns/23
Authorization: Bearer <write token>
Content-Type: application/json

{
  "name": "Turn Claude into a sales machine",
  "link_title": "Turn Claude into a sales machine"
}
```

To have a guide link say which video it was sent for, so the guide page can credit each sign-up to that video, give it the video's id:

```http
POST /api/campaigns/26
Authorization: Bearer <write token>
Content-Type: application/json

{ "link": "https://example.com/guides/garden?video=SF-37" }
```

To add spellings, send only those:

```http
POST /api/campaigns/25
Authorization: Bearer <write token>
Content-Type: application/json

{ "add_keywords": ["SET UP", "SETUPP", "SET-UP"] }
```

| Field | Required | Meaning |
|---|---|---|
| `name` | one of these | The campaign's new name. It can't be empty. |
| `link` | one of these | The address the first link leads to, a full web address as on create. Its button label and any other links stay. DMs sent from then on carry it; nothing already sent changes (below). |
| `link_title` | one of these | What the link leads to. Under 200 characters; an empty string removes the title. |
| `keywords` | one of these | The whole keyword list, replacing the one it has, as a list of strings. |
| `add_keywords` | one of these | Spellings to add to the list it has, as a list of strings. Ones it has already are skipped. |
| `video_id` | one of these | Your id for the video; an empty string removes it. Give an earlier campaign its id so that video's trials link to it. |
| `trial` | one of these | `true` or `false`: whether the post is a Trial Reel. `false` also clears `trial_of`. |
| `trial_of` | one of these | The video id a trial copies; it marks the campaign a trial. An empty string removes it and keeps the mark. |

A field left out keeps its value. Send `keywords` or `add_keywords`, not both. Names, links and titles are trimmed. Keywords are cleaned as the dashboard's keyword field cleans them: trimmed, runs of spaces made one, empty ones dropped, and a repeat dropped whatever its case (`setup` repeats `SETUP`), so the first spelling sent stays. Each keyword matches comments the way the dashboard's do: case doesn't matter, and a space or dash matches any run of spaces and dashes, so `SET UP` already answers "set-up"; extra spellings are still worth adding where people type them. Any other field is refused, so a caller can't believe it changed something it didn't.

A new `link` reaches the people sent the link after the change. With clicks counted, each person's `/go/` link is made the first time they are sent it and then leads to the address it was made with, so a person sent the link before the change keeps the old address. If that same person is sent the link again later, their `/go/` link follows the new address, as it does after a link edit in the dashboard.

The answer is `200` with the campaign as `GET /api/campaigns` shows it (`counts` and `post` left out). Refusals, each with `error` in plain words:

- `404`: no campaign with that id.
- `422`: no field sent, a field that isn't a string (or a list of strings for keywords), an empty name, a link that is empty or not a full web address, a title too long or one that would make the message with the link too long, an empty keyword list, a keyword holding a comma or a line break (send each spelling as its own item), both `keywords` and `add_keywords`, keywords on a campaign that answers any comment, or a field other than these (`errors` lists each one).
- `409`: a `video_id` another campaign is already waiting for the next post with, on a campaign that waits too (`campaign_id` names it).
- `409`: a keyword this call adds is already answered by another active keyword campaign on the same post (the same one post, both waiting for the next post, or both on all posts), either way round: `SET UP` clashes with `SET-UP` and with `SET UP NOW`. `error` names the campaign. The dashboard saves such overlaps and lets the older campaign win; the API refuses them, so an agent can't take another campaign's comments. Your shortcut keywords from Settings are shared by every campaign and never clash, and keywords the campaign already has are never checked.
- `401`: no write token, or the read token.

Each change is in the activity log as "API", with the old and new values.

## Attach a waiting campaign to a post you name

Added 2026-12-08. `POST /api/campaigns/<id>` with `media_id` attaches a campaign that waits for the next post to the post you name, whatever its caption says. It is for a tool that already knows which post is which, for example because the owner pressed "I posted" on that video, so a caption edited on the phone, or one that asks for no keyword, doesn't leave the campaign waiting. It does what the dashboard's "attach" on a flagged post does, with the same checks, and needs the write token.

```http
POST /api/campaigns/41
Authorization: Bearer <write token>
Content-Type: application/json

{ "media_id": "18000000000000030" }
```

Send `media_id` on its own, as a string of digits (the post's Instagram id, as `GET /api/posts` gives it); with any other field the request is refused, so change those in a separate request. The campaign must be on and waiting for the next post, the post must have gone up after the campaign started waiting, and no other campaign may have the post. A post you dismissed on the dashboard as not for a campaign can still be named, and comes off that list. Comments already on the post that the campaign answers go back to be answered by the next Cron run, within a minute, as when the Cron attaches.

If the post isn't in the post list read last (a Reel up a minute ago), the list is read from Instagram once, under the same limits as `POST /api/posts/check`: at most one read a minute, whoever asks, and none while Meta's limit is near. That read also attaches other waiting campaigns whose caption asks for their keyword, as the Cron would.

On success, `200`:

```json
{
  "attached": true,
  "already": false,
  "campaign_id": 41,
  "media_id": "18000000000000030",
  "queued": 2,
  "permalink": "https://www.instagram.com/reel/AbCdEf/",
  "posted_at": "2026-12-08T12:49:02.000Z",
  "message": "Campaign attached to the post. 2 earlier comment(s) go out with the next Cron run, within a minute."
}
```

`queued` is the number of earlier comments sent back to be answered, never who wrote them. A campaign already on that post answers `200` with `"already": true` and `"queued": 0`, and nothing changes, so the call can be repeated safely.

When it doesn't attach, `409`, and nothing changed:

```json
{
  "attached": false,
  "reason": "too_soon",
  "message": "That post isn't in the post list read last, and the list was read less than a minute ago. Send this again after next_read_at.",
  "campaign_id": 41,
  "media_id": "18000000000000030",
  "permalink": null,
  "posted_at": null,
  "waiting_since": "2026-12-08T12:30:00.000Z",
  "campaign_media_id": null,
  "campaign_active": true,
  "held_by_campaign_id": null,
  "next_read_at": "2026-12-08T12:53:10.000Z",
  "problem": null
}
```

| `reason` | Meaning | What to do |
|---|---|---|
| `not_waiting` | The campaign is attached to a post already (`campaign_media_id`), or set to every post. | Nothing, or change it in the dashboard. |
| `campaign_off` | The campaign waits but is off. | Turn it on, then send again. |
| `post_too_old` | The post went up (`posted_at`) before the campaign started waiting (`waiting_since`). | Check the post id. |
| `post_taken` | Another campaign has the post (`held_by_campaign_id`). | Check the post id. |
| `post_not_found` | The post isn't among the account's latest posts, even after reading them just now. | Check the post id. |
| `too_soon` | The post isn't in the list read last, and the list was read less than a minute ago. | Send again after `next_read_at`. |
| `rate_limited` | The post isn't in the list read last, and Meta's limit is near or reached, so it wasn't read. | Send again in a few minutes. |
| `meta_error` | The post isn't in the list read last, and Instagram refused the read (`problem`). | Send again in a minute. |
| `not_connected` | Instagram isn't connected, and the post isn't in the list read last. | Reconnect Instagram. |

Other refusals: `404` for no campaign with that id, `422` for a `media_id` that isn't a string of digits or that comes with other fields, `401` without the write token. Each attach is in the activity log as "API".

## Look for a new post now

`POST /api/posts/check` does at once what the Cron does every minute for a campaign waiting for the next post, reading the post list from Instagram past its 10-minute cache. Call it when the post has just gone up (a tool's "I posted" button, say), and keep calling it every minute or two until the campaign attaches: the post is then attached and listed within a minute or so, instead of up to 10. It needs the write token, since it changes campaigns, and takes no body.

```http
POST /api/posts/check
Authorization: Bearer <write token>
```

```json
{
  "read": true,
  "reason": null,
  "message": "The post list was read from Instagram. Attached campaign 41 (Five agents that run my week).",
  "problem": null,
  "list_read_at": "2026-11-30T12:52:10.000Z",
  "next_read_at": "2026-11-30T12:53:10.000Z",
  "attached": [
    {
      "campaign_id": 41,
      "name": "Five agents that run my week",
      "video_id": "SF-40",
      "media_id": "18000000000000030",
      "permalink": "https://www.instagram.com/reel/AbCdEf/",
      "posted_at": "2026-11-30T12:49:02.000Z",
      "early_comments_queued": 2
    }
  ],
  "still_waiting": []
}
```

- `read`: whether this call read the post list from Instagram. `false` is a normal answer, not an error; `reason` then says why.
- `reason`: `null` when it read, or:
  - `too_soon`: the list was read less than a minute ago, by an earlier call or by the Cron. It reads once a minute at most, however often it is called, and two calls at once can't both read.
  - `rate_limited`: Instagram's rate limit is near (above 90% while a campaign waits, above 70% when none does) or reached, or Meta refused this read for its limit. The Cron keeps looking on its own.
  - `not_connected`: Instagram is not connected. Nothing is read or attached.
  - `meta_error`: Meta refused for another reason; `problem` has its words. The dashboard shows it as the last look for the next post, as when the Cron's look fails.
- `list_read_at`: when the post list used was read; `next_read_at`: the earliest time a call can read again.
- `attached`: the waiting campaigns this call attached to their post, by the Cron's own rule (the first post published since the campaign started waiting whose caption asks for its keyword). Even a call that didn't read attaches from the list read last, which costs no Meta call. `early_comments_queued` counts the comments that reached the post before it attached and that the campaign answers: the next Cron run, within a minute, sends their DMs. Nothing is sent from the call itself, and the answer names no commenter.
- `still_waiting`: the campaigns that still wait for their post.

A read also stores the posts from the last 2 days in the list, so `GET /api/posts` (read token) has a new post at once, whether or not a campaign waits. Older posts come with the hourly listing.

Calling it again changes nothing that is done: a campaign attaches once, whether by this call or by the Cron, and each early comment is answered once. Each attach is in the activity log as "API". When nobody calls it, the Cron reads exactly as before.
