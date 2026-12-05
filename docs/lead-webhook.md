# The lead webhook

OwnChats can send each new email it saves to a web address you choose, so your email tool can send what the person asked for. It knows nothing about any particular tool. Point it at your tool's incoming webhook, at Zapier or Make, or at a small script of your own that checks the signature and calls your tool's API.

Set it up in the dashboard under **Settings, Lead webhook**: the URL, and a signing secret of at least 16 characters (make it with a password manager and keep it there). The secret can instead be a Worker secret named `LEAD_WEBHOOK_SECRET`, which then wins over the one in Settings. **Send a test lead** posts a lead marked as a test to the address you type, so you can check the whole chain, through to the email arriving, without anyone commenting. A script or agent can do the same with `POST /api/test-lead` (see below).

## When it sends

- **`lead.created`**: each time a campaign saves an email. If the same person gives another email for the same campaign, it is sent again with the new address and the same lead id.
- **`lead.deleted`**: for each of a person's emails when their data is deleted from the dashboard, so the copy in your tool can go too. A `lead.created` for them that was still waiting to be retried is cancelled.

Only emails saved after the webhook is set up are sent. Earlier ones are on the Leads page and in the CSV.

## The request

```http
POST <your URL>
Content-Type: application/json
User-Agent: OwnChats-Webhook/1
X-OwnChats-Event: lead.created
X-OwnChats-Delivery: 9b2e6c1e-4f0a-4c8e-9d1b-2f7a5e3c8a10
X-OwnChats-Timestamp: 1762524204
X-OwnChats-Signature: v1=<hex HMAC-SHA256 of "<timestamp>.<raw body>", keyed with the secret>
```

A new lead:

```json
{
  "event": "lead.created",
  "delivery_id": "9b2e6c1e-4f0a-4c8e-9d1b-2f7a5e3c8a10",
  "sent_at": "2026-11-07T14:03:24.000Z",
  "test": false,
  "lead": {
    "id": 42,
    "email": "person@example.com",
    "name": "Sam",
    "created_at": "2026-11-07T14:03:22.000Z"
  },
  "campaign": {
    "id": 3,
    "name": "SETUP",
    "email_tag": "setupGuide",
    "link": "https://ownchats.example.workers.dev/go/Xq3bT0vN8kLmR2sA",
    "link_title": "Turn YouTube videos into Claude skills",
    "destination": "https://example.com/guides/claude-skills"
  },
  "consent": {
    "wording": "Want more like this? Reply with your email and I'll send you my next ones as they come out. Unsubscribe anytime.",
    "given_at": "2026-11-07T14:03:22.000Z",
    "channel": "instagram_dm"
  }
}
```

A deletion:

```json
{
  "event": "lead.deleted",
  "delivery_id": "0f3c5a7e-2b1d-4e8f-a6c9-7d4b2e1f3a58",
  "sent_at": "2026-11-09T10:15:00.000Z",
  "test": false,
  "lead": { "id": 42, "email": "person@example.com" }
}
```

The fields:

- `delivery_id`: new for each event, and the same on every retry of it. Use it to ignore a repeat, for example as an idempotency key with your email tool.
- `sent_at`, `created_at`, `given_at`: ISO 8601 times in UTC.
- `test`: `true` only for leads sent with **Send a test lead**. Those have `lead.id` 0 and aren't saved in OwnChats; otherwise they are built exactly like a real lead, with the chosen campaign's name, email tag, link title and consent wording, and a `/go/` link of their own that leads to the campaign's link and counts no click. Treat them as real if you want to see the email arrive.
- `lead.id`: the lead's number in OwnChats, the `id` that `GET /api/leads` serves. No other lead is given it, even after this one is deleted, so you can match a `lead.deleted` to your copy by it. Someone who gives an email again after being deleted is a new lead, with a new id. Before the 2026-11-30 update, the next lead could take the id of a deleted newest one. The update leaves ids already given twice as they are, and the id of a lead deleted before it can still be given once more if it was higher than every id OwnChats still held.
- `lead.name`: the person's Instagram name when Meta shared one, otherwise `null`. Never their username, and never a stand-in like "there", so your email can fall back to its own greeting.
- `campaign.id`: the campaign's number, which no later campaign is given, even after this one is deleted.
- `campaign.email_tag`: the campaign's optional **Email tag** (campaign form, Email section), for picking which sequence or email to send. `null` when empty.
- `campaign.link`: the campaign's first link as the DM sends it to this person. With click counting on (the default), it is their own `/go/` link on your OwnChats address, which leads to the real link, so a click from your email counts like one from the DM; with counting off, the link itself. Put it in the email as it is. Email security scanners that open links before the person does may count as their click. `null` only for a test lead with no campaign.
- `campaign.link_title`: what that link leads to, in words, from the campaign's optional **What the first link leads to** field (campaign form, Link section), for example "Turn YouTube videos into Claude skills". `null` when empty. With `link`, it lets one email template deliver every campaign's guide by name, with nothing to configure on the receiving side.
- `campaign.destination`: the campaign's first link as you configured it, the same for every person, where `link` leads (for example `https://example.com/guides/claude-skills`). `link` may be a `/go/` tracking link that names nothing; `destination` says which page the lead asked for, so the receiver can identify a guide by its address, which stays put when its title is reworded. Read it, never open it: opening `link` instead would count a click. `null` only for a test lead with no campaign.
- `consent.wording`: the exact line the person answered (or the campaign's consent wording, if it has one), and `given_at` when they answered it. When someone who already gave their email taps "Email it to me" on a later campaign, the lead carries the wording and time of that earlier consent, so `given_at` can be older than `lead.created_at`. Keep both if your tool can: they are your proof of consent.

New fields may be added; existing ones won't change.

## Send a test lead through the API

`POST /api/test-lead` does what **Send a test lead** in Settings does, through the same checks and the same code, so a script or agent can check the whole chain without the dashboard. It needs the API write token (`ocw_`, Settings, API write token); the read token can't send anything.

```http
POST /api/test-lead
Authorization: Bearer ocw_...
Content-Type: application/json

{ "email": "you@example.com", "name": "Sam", "campaign_id": 12 }
```

| Field | Required | |
|---|---|---|
| `email` | yes | One email address, where the test lead goes. |
| `name` | no | Sent as `lead.name`. |
| `campaign_id` | no | Builds the lead with this campaign's name, email tag, link and consent wording. Without it, a stand-in campaign named "Test" with no tag or link. |

OwnChats sends it at once and answers `200` with what the receiver said:

```json
{
  "delivery_id": "0b7e6a54-2f0c-4c55-9a0e-3d1c2b4a5f60",
  "status": "delivered",
  "message": "Test lead delivered (HTTP 200).",
  "http_status": 200,
  "result": "HTTP 200",
  "reply": "ok",
  "attempts": 1,
  "next_attempt_at": null,
  "campaign_id": 12
}
```

- `status`: `delivered` (a 2xx reply), `pending` (it will be retried like a real lead, at `next_attempt_at`), or `failed` (refused, not retried).
- `http_status`, `result`, `reply`: the receiver's HTTP status, the result in words (`HTTP 502`, or `timed out after 10 seconds`), and the first 200 characters of its reply. `null` when no attempt could be made yet; the Cron then sends it within a minute, and `status` is `pending`.
- `delivery_id` is the `delivery_id` in the request body and the `X-OwnChats-Delivery` header, so you can find it in your receiver's logs.

Refusals, each with `error` in plain words and `problem` as a code:

- `409`, `no_webhook`: the webhook's URL or secret isn't set.
- `422`, `bad_email`: `email` is missing or isn't one well-formed address.
- `404`, `no_campaign`: no campaign has that `campaign_id`.
- `400`: a field has the wrong type, or the body isn't a JSON object.
- `401`: no write token, or the read token.

A `delivered` status means your receiver accepted the request. Whether the email then arrives is up to your email tool, so check the inbox too.

## Checking the signature

Compute the HMAC-SHA256 of the timestamp header, a full stop, and the raw request body exactly as received, keyed with your secret, in lowercase hex. Compare it with the signature header, after `v1=`, in constant time. Refuse the request if they differ, or if the timestamp is more than 5 minutes away from your clock. The timestamp and signature are made fresh on each attempt, so a retry passes this check.

On Cloudflare Workers, for example:

```js
export default {
  async fetch(request, env) {
    const body = await request.text();
    const timestamp = request.headers.get("x-ownchats-timestamp") ?? "";
    const signature = request.headers.get("x-ownchats-signature") ?? "";
    if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return new Response("stale", { status: 401 });
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.OWNCHATS_WEBHOOK_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${body}`));
    const expected = "v1=" + [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
    const a = new TextEncoder().encode(signature);
    const b = new TextEncoder().encode(expected);
    if (a.length !== b.length || !crypto.subtle.timingSafeEqual(a, b)) return new Response("bad signature", { status: 401 });

    const event = JSON.parse(body);
    // event.event is "lead.created" or "lead.deleted". Call your email tool here,
    // passing event.delivery_id as its idempotency key if it takes one.
    return new Response("ok");
  },
};
```

Zapier and Make can receive the webhook too, but checking the signature there takes extra steps. Without the check, anyone who learns the URL can post fake leads to it.

## Signup check

Optional, and off until you set it up under **Settings, Signup check**. It is for a link that leads to a page of yours with its own email box, so that someone who signs up there isn't asked for their email again in the DM. It works on campaigns with "link plus optional email", with click counting on.

Three things have to happen:

1. When a person who is due the email ask opens their link, OwnChats adds `oc_ref=<code>` to the address it sends them on to. The code is random, 16 to 64 characters of `A-Z a-z 0-9 _ -` (`^[A-Za-z0-9_-]{16,64}$`), one per conversation, and names nobody. It is added to every link of that campaign they open.
2. Your page keeps the code for the visit and sends it along with a signup, and your service stores it with that signup. Drop a missing or malformed value rather than refuse the signup, keep the code only as long as you need it (a few hours is plenty), and keep it out of analytics and logs.
3. OwnChats waits (10 minutes after the first open unless you set another wait, from 1 to 60), then asks your check address:

```http
POST <your check address>
Content-Type: application/json
User-Agent: OwnChats-Webhook/1
X-OwnChats-Event: signup.check
X-OwnChats-Delivery: 5d0f2a9c-7b1e-4c3a-8f62-1e9d4b7a2c05
X-OwnChats-Timestamp: 1762524804
X-OwnChats-Signature: v1=<hex HMAC-SHA256 of "<timestamp>.<raw body>", keyed with the secret>

{"event":"signup.check","ref":"q7Vn2Lr9XcK4mTbE8sYwP1aZ"}
```

It is signed with the lead webhook's secret, in the same headers, so check it as in [Checking the signature](#checking-the-signature). Answer `200` with one of:

```json
{ "signed_up": true, "signed_up_at": "2026-11-07T14:12:03.000Z" }
```

```json
{ "signed_up": false }
```

Answer `true` only for a signup you actually took with that code. Put nothing about the person in the answer: OwnChats needs only these fields. Refuse a bad signature with `401` and a bad body with `400`.

- `signed_up: true`: no email ask, and no offer to send the guide to an email they gave before. The activity log notes how long after the open they signed up (`signed_up_at`).
- Anything else, including no answer within 3 seconds, another status, a redirect or a body OwnChats can't read: the ask goes out as usual. There are no retries.
- Someone who was asked is checked once more about an hour after the first open. That answer is only logged, to help you choose the wait.

The ask never goes out past Meta's 24-hour window: a wait that would cross its end is cut short. It covers people whose DM started after you switched the check on; switched off while asks are waiting, they are sent without a check.

## Replies and retries

- **2xx**: delivered.
- **429, any 5xx, a timeout (10 seconds) or no connection**: tried again after 1 minute, 5 minutes, 15 minutes, 1 hour, 3 hours, 6 hours and 12 hours, so 8 attempts over about 22 hours, then given up.
- **Any other reply** (another 4xx, or a redirect, which isn't followed): given up at once. Fix the URL or the receiver; the lead is still on the Leads page.

Every attempt is in the dashboard's activity log, as "Lead webhook", with the delivery id and the start of your reply. Settings lists the recent deliveries. What a delivery carried is wiped once it is delivered or given up; the lead itself stays in Leads until you delete it.
