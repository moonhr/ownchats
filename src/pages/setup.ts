import { DEFAULTS, listCampaigns, saveCampaign } from "../campaigns";
import { log, type Ctx } from "../context";
import { randomToken, signValue, verifySigned } from "../crypto";
import { explainError } from "../meta/client";
import { checkApp, exchangeCode, findInstagramAccount, graphBase, GraphMetaClient, loginDialogUrl, WEBHOOK_FIELDS } from "../meta/graph";
import { refreshMediaStatsSoon } from "../insights";
import { deleteSettings, saveSettings } from "../settings";
import { listActivity } from "../stats";
import { MINUTE, timeZoneOf } from "../time";
import { activityTable } from "./dashboard";
import { copyField, fmtTime, html, page, redirect, type Html } from "./html";

export const TEST_KEYWORD = "OWNCHATS";
const TEST_CAMPAIGN = "Setup test";

type StepState = "done" | "todo" | "fail" | "info";

function step(n: number, state: StepState, title: string, body: Html): Html {
  const mark = state === "done" ? "✓" : state === "fail" ? "!" : String(n);
  return html`<section class="card step ${state === "info" ? "" : state}" id="step-${n}"><div class="mark">${mark}</div>
    <div class="body"><h3>${title}</h3>${body}</div></section>`;
}

const isWorkersDev = (address: string) => /\.workers\.dev$/i.test(new URL(address).hostname);

/**
 * The address to keep after an admin page is opened on `visited`. A custom domain
 * stays once it's set: the workers.dev address keeps answering after one is added,
 * and a visit there must not put that address back into people's DMs.
 */
export function baseUrlAfterVisit(current: string | undefined, visited: string): string {
  return current && !isWorkersDev(current) && isWorkersDev(visited) ? current : visited;
}

/** Remembers the deployment's own address, for the values Meta needs and for the Cron. */
export async function rememberBaseUrl(ctx: Ctx, url: URL): Promise<void> {
  // PUBLIC_URL pins it, so a dashboard opened on its own address never moves DM links or Meta's values there.
  const pinned = (ctx.env.PUBLIC_URL ?? "").trim().replace(/\/+$/, "");
  const base = pinned || baseUrlAfterVisit(ctx.settings.base_url, url.origin);
  const updates: Record<string, string> = {};
  if (ctx.settings.base_url !== base) updates.base_url = base;
  if (!ctx.settings.verify_token) updates.verify_token = randomToken(18);
  if (Object.keys(updates).length) {
    await saveSettings(ctx.db, ctx.env.ADMIN_PASSWORD, updates);
    Object.assign(ctx.settings, updates);
  }
}

export async function setupPage(ctx: Ctx, url: URL, message = ""): Promise<Response> {
  await rememberBaseUrl(ctx, url);
  const s = ctx.settings;
  const tz = timeZoneOf(s);
  const base = s.base_url!;
  const appEntered = !!(s.meta_app_id && s.meta_app_secret && s.meta_config_id);
  const connected = !!(s.access_token && s.ig_user_id);
  const verified = !!s.webhook_verified_at;
  const subscribed = (s.subscribed_fields ?? "").split(",").filter(Boolean);
  const allSubscribed = WEBHOOK_FIELDS.every((f) => subscribed.includes(f));
  const published = !!s.published_confirmed_at;
  const [problemAt, problem] = (s.last_webhook_problem ?? "").split("|");
  const webhookProblem = problem && Number(problemAt) > Number(s.last_webhook_at ?? 0) ? problem : "";

  const campaigns = await listCampaigns(ctx.db);
  const test = campaigns.find((c) => c.name === TEST_CAMPAIGN);
  const testRows = test ? await listActivity(ctx, { campaignId: test.id, limit: 20 }) : [];
  const has = (kind: string, outcome: string) => testRows.some((r) => r.kind === kind && r.outcome === outcome);
  const testDone = has("private_reply", "sent") && has("tap", "received") && has("email", "saved") && has("link", "sent");
  const waitingForTest = !!test?.active && !testDone;
  const shortPassword = (ctx.env.ADMIN_PASSWORD ?? "").length < 12;

  const body = html`<h1>OwnChats 연결 설정</h1>
    <p>위에서부터 차례로 진행하세요. 작동이 확인되면 단계가 초록색으로 바뀌어요. 대부분 Meta 대시보드에서 하는 작업이고 한 시간 정도 걸려요.</p>
    ${message ? html`<div class="card notice">${message}</div>` : ""}
    ${shortPassword ? html`<div class="card notice">관리자 비밀번호가 12자보다 짧아요. 비밀번호를 맞히면 누구나 리드를 볼 수 있어요. Cloudflare(Workers &amp; Pages, 이 Worker, Settings, Variables and Secrets)에서 <code>ADMIN_PASSWORD</code>를 바꾸세요. 바꾸면 아래 Meta 값을 다시 입력해야 해요.</div>` : ""}

    ${step(1, "info", "인스타그램 계정 준비", html`
      <ul>
        <li><b>크리에이터</b> 또는 <b>비즈니스</b> 계정이고 <b>공개</b> 계정이어야 해요. 비공개 계정은 Meta가 댓글 알림을 보내지 않아요.</li>
        <li>인스타그램 앱에서 설정 → <b>메시지 및 스토리 답장</b> → <b>메시지 제어</b>(또는 <b>연결된 도구</b>)로 가서 <b>메시지 액세스 허용</b>을 켜세요. 꺼져 있으면 모든 DM이 실패해요.</li>
        <li>ManyChat 같은 다른 도구가 어떤 릴스의 댓글에 응답하고 있다면 그 릴스는 여기서 설정하지 마세요. 같은 댓글에 두 번째 비공개 답장은 실패해요. 그런 도구를 연결한 적이 있다면 Meta Business Suite → 설정 → 고급(또는 통합) → <b>대화 라우팅</b>에서 OwnChats가 시작한 대화를 그 도구가 가져가지 않는지 확인하세요.</li>
      </ul>`)}

    ${step(2, "info", "Meta 비즈니스 포트폴리오 만들기", html`
      <p>Meta는 인스타그램 앱을 만들기 전에 이걸 요구해요. 무료예요. <a href="https://business.facebook.com/" target="_blank" rel="noopener">business.facebook.com</a>에 페이스북으로 로그인해서 내 이름으로 비즈니스 포트폴리오를 만드세요. 그리고 설정 → 계정 → Instagram 계정에서 인스타그램 계정을 추가하세요.</p>`)}

    ${step(3, appEntered ? "done" : "todo", "Meta 앱 만들기", html`
      <ol>
        <li><a href="https://developers.facebook.com/apps/" target="_blank" rel="noopener">developers.facebook.com/apps</a>로 가세요. 처음이라면 개발자로 등록하세요(Meta가 휴대폰과 이메일로 코드를 보내요).</li>
        <li><b>Create app</b>을 누르세요. 이름은 아무거나 괜찮아요(예: "OwnChats 내이름"). 사용 사례는 <b>Manage messaging &amp; content on Instagram</b> 하나만 고르세요. 물어보면 비즈니스 포트폴리오를 선택하세요.</li>
        <li>사용 사례에서 <b>API setup with Unified login</b>을 열고 <b>configuration</b>을 만드세요:
          <ul>
            <li>토큰 유형: <b>System-user access token</b>, 만료 <b>Never</b>.</li>
            <li><b>Instagram Login Compatible</b>이 보이면 체크하세요. 인스타그램으로 로그인할 수 있어요.</li>
            <li>자산: 내 인스타그램 계정만.</li>
            <li>권한: <code>instagram_basic</code>, <code>instagram_manage_comments</code>, <code>instagram_manage_messages</code>, <code>instagram_manage_insights</code>, <code>instagram_manage_engagement</code>. 마지막 두 개는 선택이에요. <code>instagram_manage_insights</code>는 캠페인에 게시물 조회수와 도달을 보여 주고, <code>instagram_manage_engagement</code>는 응답한 댓글에 좋아요를 누를 수 있게 해요(설정에서 켜기). 없어도 나머지는 다 작동해요.</li>
          </ul>
          <b>Configuration ID</b>를 복사하세요.</li>
        <li>같은 configuration에 <code>business_management</code>를 추가하세요. Meta가 그 페이지에서는 숨겨 둬요. 앱에 <b>Facebook Login for Business</b> 제품을 추가하고, <b>Configurations</b>에서 내 configuration의 <b>Edit</b>을 눌러 체크하세요. 없으면 연결은 되는데 인스타그램 계정이 안 보일 수 있어요.</li>
        <li><b>Facebook Login for Business</b> → <b>Settings</b>에서 <b>Valid OAuth Redirect URIs</b>에 이걸 붙여 넣고 저장하세요:</li>
      </ol>
      ${copyField(`${base}/setup/callback`)}
      <ol start="6"><li><b>App settings</b> → <b>Basic</b>에서 <b>App ID</b>와 <b>App secret</b>(Show 클릭)을 복사하세요.</li></ol>
      <form method="post" action="/setup/app">
        <label for="app_id">App ID</label><input id="app_id" name="app_id" type="text" inputmode="numeric" value="${s.meta_app_id ?? ""}" required>
        <label for="app_secret">App secret</label><input id="app_secret" name="app_secret" type="password" placeholder="${s.meta_app_secret ? "저장됨. 바꾸려면 다시 붙여 넣으세요" : ""}" ${s.meta_app_secret ? "" : "required"}>
        <label for="config_id">Configuration ID</label><input id="config_id" name="config_id" type="text" inputmode="numeric" value="${s.meta_config_id ?? ""}" required>
        <p class="hint">App secret은 암호화되어 저장돼요. 저장할 때 Meta에 ID와 시크릿을 확인해요.</p>
        <p><button>저장하고 확인</button></p>
      </form>`)}

    ${step(4, connected ? "done" : appEntered ? "todo" : "info", "인스타그램 연결", connected
      ? html`<p><b>@${s.ig_username}</b>에 연결됨.${s.token_problem ? html` <span class="bad">${s.token_problem}</span>` : ""}</p>
          <p class="row"><a class="button secondary" href="/setup/connect">다시 연결</a></p>`
      : appEntered
        ? html`<p>Meta가 페이스북이나 인스타그램 로그인, 비즈니스 포트폴리오와 인스타그램 계정 선택을 요청해요. 요청하는 권한은 모두 허용하세요.</p>
            <p><a class="button" href="/setup/connect">인스타그램 연결</a></p>
            <details class="small"><summary>연결은 됐는데 인스타그램 계정을 못 찾았나요?</summary>
              <p>먼저 <code>business_management</code>(3단계)와 계정이 비즈니스 포트폴리오에 있는지(2단계) 확인하세요. 그래도 안 되면 인스타그램 계정 ID를 직접 입력하세요. Meta Business Suite → 설정 → 계정 → Instagram 계정 → 내 계정에 있는 긴 숫자예요. 그다음 다시 연결하세요.</p>
              <form method="post" action="/setup/account-id"><input name="ig_account_hint" type="text" inputmode="numeric" value="${s.ig_account_hint ?? ""}" placeholder="17841400000000000"><p><button class="secondary">ID 저장</button></p></form>
            </details>`
        : html`<p class="muted">먼저 3단계를 마치세요.</p>`)}

    ${step(5, verified && allSubscribed ? "done" : connected ? "todo" : "info", "웹훅 켜기", html`
      <p>댓글, DM, 버튼 누름이 생기는 즉시 Meta가 알려 주도록 하는 단계예요. 앱 사용 사례에서 <b>Configure webhooks</b>(Unified login 페이지)를 열고 붙여 넣으세요:</p>
      <p class="small"><b>Callback URL</b></p>${copyField(`${base}/webhook`)}
      <p class="small"><b>Verify token</b></p>${copyField(s.verify_token ?? "")}
      <p><b>Verify and save</b>를 누른 뒤 <code>comments</code>, <code>messages</code>, <code>messaging_postbacks</code> 필드를 구독하세요.</p>
      <ul class="small">
        <li class="${verified ? "ok" : "warn"}">${verified ? `${fmtTime(Number(s.webhook_verified_at), tz, ctx.now())}에 Meta가 콜백을 확인했어요.` : "Meta의 콜백 URL 확인을 기다리는 중이에요."}</li>
        <li class="${allSubscribed ? "ok" : "warn"}">${allSubscribed ? "인스타그램 계정이 앱 웹훅을 구독 중이에요." : connected ? "인스타그램 계정이 아직 구독되지 않았어요." : "먼저 인스타그램을 연결하세요."}</li>
        <li class="${webhookProblem ? "bad" : "muted"}">${webhookProblem ? `마지막 웹훅이 거부됐어요: ${webhookProblem}. 3단계의 App secret을 확인하세요.` : s.last_webhook_at ? `마지막 웹훅 수신: ${fmtTime(Number(s.last_webhook_at), tz, ctx.now())}.` : "아직 받은 웹훅이 없어요."}</li>
      </ul>
      ${connected ? html`<form method="post" action="/setup/subscribe"><button class="secondary">계정 다시 구독</button></form>` : ""}`)}

    ${step(6, published ? "done" : "todo", "앱 게시", html`
      <p>개발 모드에서는 앱에 역할이 있는 사람의 이벤트만 전달돼서 실제 댓글은 무시돼요. <b>App settings</b> → <b>Basic</b>에 아래 세 주소를 붙여 넣고 카테고리를 골라 저장하세요:</p>
      <p class="small"><b>Privacy policy URL</b></p>${copyField(`${base}/privacy`)}
      <p class="small"><b>Terms of service URL</b></p>${copyField(`${base}/terms`)}
      <p class="small"><b>User data deletion</b> (안내 URL)</p>${copyField(`${base}/data-deletion`)}
      <p>그다음 <b>Publish</b>를 열어(또는 App mode를 <b>Live</b>로) 게시하세요. Meta 문서에 따르면 내 계정만 쓰는 앱은 App Review가 필요 없어요. 게시 전에 Business Verification이나 App Review를 요구하면 무엇을 요구했는지 기록해 두세요.</p>
      <details class="small"><summary>게시 전에 테스트하고 싶다면?</summary>
        <p>개발 모드에서도 <b>Instagram tester</b>의 댓글은 들어와요. 앱의 <b>App roles</b> → <b>Roles</b>에서 두 번째 계정을 Instagram tester로 추가하고, 그 계정으로 instagram.com의 설정 → 웹사이트 권한 → 앱 및 웹사이트 → 테스터 초대에서 수락하세요. 진짜 확인은 게시 후 역할 없는 계정의 댓글이에요.</p>
      </details>
      ${published
        ? html`<p class="ok">${fmtTime(Number(s.published_confirmed_at), tz, ctx.now())}에 앱을 게시했다고 표시했어요.</p>`
        : html`<form method="post" action="/setup/published"><button class="secondary">게시했어요</button></form>`}`)}

    ${step(7, testDone ? "done" : connected ? "todo" : "info", "두 번째 계정으로 테스트", html`
      <p>내 계정의 댓글에는 반응하지 않으니, 앱에 역할이 없는 다른 인스타그램 계정(친구 계정이나 내 다른 계정)을 쓰세요.</p>
      ${!test
        ? html`<form method="post" action="/setup/test"><p>모든 게시물에서 키워드 <b>${TEST_KEYWORD}</b>에 반응하는 "${TEST_CAMPAIGN}" 캠페인을 만들어요. 버튼과 이메일 질문이 켜져 있어요.</p><button ${connected ? "" : "disabled"}>테스트 캠페인 만들기</button></form>`
        : html`<ol>
            <li>두 번째 계정으로 아무 게시물에나 <b>${TEST_KEYWORD}</b>라고 댓글을 다세요.</li>
            <li>1분 안에 공개 답글이 달리고, 두 번째 계정의 <b>메시지 요청</b>에 DM이 와요. 버튼을 누르세요.</li>
            <li>이메일 질문에 아무 이메일 주소로 답하세요.</li>
          </ol>
          <ul class="small">
            ${[
              ["댓글 받고 첫 DM 보냄", has("private_reply", "sent")],
              ["공개 답글 달림", has("public_reply", "sent")],
              ["버튼 누름 받음", has("tap", "received")],
              ["이메일 저장됨", has("email", "saved")],
              ["링크 보냄", has("link", "sent")],
            ].map(([label, ok]) => html`<li class="${ok ? "ok" : "muted"}">${ok ? "✓" : "○"} ${label}</li>`)}
          </ul>
          ${testDone ? html`<p class="ok"><b>모두 작동해요.</b> 테스트 캠페인을 끄고 첫 실제 캠페인을 만드세요.</p>` : html`<p class="muted small">기다리는 동안 이 페이지는 10초마다 새로고침돼요.</p>`}
          ${testRows.length ? activityTable(testRows, new Map([[test.id, test.name]]), tz, ctx.now()) : ""}
          ${troubleshooting(testRows.length > 0, verified, published)}
          <form method="post" action="/setup/test" class="row"><button class="secondary" name="do" value="${test.active ? "off" : "on"}">${test.active ? "테스트 캠페인 끄기" : "테스트 캠페인 켜기"}</button></form>`}`)}

    ${step(8, campaigns.some((c) => c.name !== TEST_CAMPAIGN) ? "done" : "info", "첫 캠페인 만들기", html`
      <p>키워드, 릴스(또는 모든 게시물), 링크를 정하세요. <a class="button" href="/dashboard/campaigns/new">새 캠페인</a></p>`)}
  `;
  return page("OwnChats 연결 설정", body, {
    nav: "setup",
    apps: ctx.env.APP_SWITCHER,
    head: waitingForTest ? html`<meta http-equiv="refresh" content="10">` : undefined,
  });
}

function troubleshooting(sawSomething: boolean, verified: boolean, published: boolean): Html {
  return html`<details class="small"><summary>아무 반응이 없나요?</summary><ul>
    ${!verified ? html`<li>Meta가 아직 웹훅을 확인하지 않았어요(5단계).</li>` : ""}
    ${!published ? html`<li>앱이 아직 개발 모드예요(6단계). 역할이 없는 사람은 무시돼요.</li>` : ""}
    <li>내 계정이 아니고 앱 역할도 없는 계정으로 댓글을 다세요. 내 계정의 댓글은 일부러 무시해요.</li>
    <li>1분마다 게시물 댓글도 확인하니, 웹훅이 없어도 2분 정도 안에 댓글이 보여야 해요.</li>
    ${sawSomething ? html`<li>첫 DM이 실패했다면 Meta가 준 이유가 위 표에 있어요. "permission missing"은 보통 인스타그램의 "메시지 액세스 허용"이 꺼져 있다는 뜻이에요(1단계).</li>` : ""}
    <li>DM은 갔는데 버튼 누름이 안 들어오면 <code>messaging_postbacks</code>가 구독됐는지(5단계), 다른 도구가 대화를 가져가지 않는지(1단계) 확인하세요.</li>
  </ul></details>`;
}

export async function saveAppValues(ctx: Ctx, request: Request, url: URL): Promise<Response> {
  const form = await request.formData();
  const appId = String(form.get("app_id") ?? "").trim();
  const secret = String(form.get("app_secret") ?? "").trim() || ctx.settings.meta_app_secret || "";
  const configId = String(form.get("config_id") ?? "").trim();
  if (!/^\d{5,20}$/.test(appId) || !/^\d{5,20}$/.test(configId) || !secret) {
    return setupPage(ctx, url, "App ID와 Configuration ID는 숫자이고, App secret도 필요해요. Meta 대시보드에서 다시 복사하세요.");
  }
  try {
    await checkApp(graphBase(ctx.env), appId, secret);
  } catch (err) {
    return setupPage(ctx, url, `Meta가 App ID와 시크릿을 받아들이지 않았어요: ${explainError(err).detail}`);
  }
  const changedApp = appId !== ctx.settings.meta_app_id;
  await saveSettings(ctx.db, ctx.env.ADMIN_PASSWORD, { meta_app_id: appId, meta_app_secret: secret, meta_config_id: configId });
  if (changedApp) await deleteSettings(ctx.db, ["access_token", "ig_user_id", "ig_username", "subscribed_fields", "webhook_verified_at"]);
  return redirect("/setup#step-4");
}

/** Starts Facebook Login for Business. The state is signed and expires in 10 minutes. */
export async function startConnect(ctx: Ctx): Promise<Response> {
  const s = ctx.settings;
  if (!s.meta_app_id || !s.meta_config_id || !s.base_url) return redirect("/setup#step-3");
  const state = await signValue(ctx.env.ADMIN_PASSWORD!, `connect:${ctx.now() + 10 * MINUTE}`);
  return redirect(loginDialogUrl(s.meta_app_id, s.meta_config_id, `${s.base_url}/setup/callback`, state));
}

export async function finishConnect(ctx: Ctx, url: URL): Promise<Response> {
  const s = ctx.settings;
  const error = url.searchParams.get("error_description") ?? url.searchParams.get("error");
  if (error) return setupPage(ctx, url, `Meta가 연결을 중단했어요: ${error}`);
  const state = await verifySigned(ctx.env.ADMIN_PASSWORD!, url.searchParams.get("state") ?? "");
  if (!state?.startsWith("connect:") || Number(state.slice(8)) < ctx.now()) {
    return setupPage(ctx, url, "연결 링크가 만료됐어요. 인스타그램 연결을 다시 누르세요.");
  }
  const code = url.searchParams.get("code");
  if (!code || !s.meta_app_id || !s.meta_app_secret || !s.base_url) return redirect("/setup#step-3");
  const base = graphBase(ctx.env);
  try {
    const token = await exchangeCode(base, s.meta_app_id, s.meta_app_secret, `${s.base_url}/setup/callback`, code);
    const account = await findInstagramAccount(base, token, s.ig_account_hint || undefined);
    const client = new GraphMetaClient(base, token, account.id, s.meta_app_id, s.meta_app_secret);
    await saveSettings(ctx.db, ctx.env.ADMIN_PASSWORD, {
      access_token: token,
      ig_user_id: account.id,
      ig_username: account.username,
      token_problem: "",
      // The permissions may have changed: the next like says whether it still lacks one.
      like_problem: "",
    });
    Object.assign(ctx.settings, { access_token: token, ig_user_id: account.id, ig_username: account.username });
    ctx.meta = client;
    await refreshMediaStatsSoon(ctx);
    await subscribe(ctx);
    await log(ctx, { kind: "token", outcome: "saved", reason: `connected @${account.username}` });
  } catch (err) {
    return setupPage(ctx, url, `연결 실패: ${explainError(err).detail}. configuration에 3단계의 권한이 있는지, 인스타그램 계정이 비즈니스 포트폴리오에 있는지(2단계) 확인하세요.`);
  }
  return redirect("/setup#step-5");
}

async function subscribe(ctx: Ctx): Promise<string> {
  if (!ctx.meta) return "인스타그램이 연결되지 않았어요.";
  try {
    await ctx.meta.subscribeWebhooks(WEBHOOK_FIELDS);
  } catch (err) {
    return `Meta가 구독을 거부했어요: ${explainError(err).detail}`;
  }
  const fields = await ctx.meta.getSubscribedFields().catch(() => [] as string[]);
  await saveSettings(ctx.db, ctx.env.ADMIN_PASSWORD, { subscribed_fields: fields.join(",") });
  ctx.settings.subscribed_fields = fields.join(",");
  return "";
}

export async function resubscribe(ctx: Ctx, url: URL): Promise<Response> {
  const problem = await subscribe(ctx);
  return problem ? setupPage(ctx, url, problem) : redirect("/setup#step-5");
}

export async function confirmPublished(ctx: Ctx): Promise<Response> {
  await saveSettings(ctx.db, ctx.env.ADMIN_PASSWORD, { published_confirmed_at: String(ctx.now()) });
  return redirect("/setup#step-7");
}

export async function testCampaign(ctx: Ctx, request: Request): Promise<Response> {
  const form = await request.formData();
  const action = String(form.get("do") ?? "create");
  const existing = (await listCampaigns(ctx.db)).find((c) => c.name === TEST_CAMPAIGN);
  if (existing) {
    await ctx.db.prepare("UPDATE campaigns SET active = ?, updated_at = ? WHERE id = ?").bind(action === "on" ? 1 : 0, ctx.now(), existing.id).run();
    return redirect("/setup#step-7");
  }
  await saveCampaign(
    ctx.db,
    {
      name: TEST_CAMPAIGN,
      videoId: "",
      trial: false,
      trialOf: "",
      keywords: [TEST_KEYWORD],
      anyComment: false,
      mediaId: null,
      mediaLabel: null,
      nextPostAfter: null,
      publicReplies: DEFAULTS.publicReplies,
      openingText: "OwnChats 설정 테스트예요. 버튼을 눌러 계속하세요.",
      openingButton: "계속",
      emailMode: "first",
      emailPrompt: "테스트: 아무 이메일 주소로 답장하세요. OwnChats 리드에 저장돼요.",
      emailReask: DEFAULTS.emailReask,
      emailThanks: "{name}님 고마워요, 테스트 완료! 링크는 여기 있어요:",
      optionalPrompt: DEFAULTS.optionalPrompt,
      optionalThanks: DEFAULTS.optionalThanks,
      optionalThanksButton: DEFAULTS.optionalThanksButton,
      consentText: "OwnChats setup test",
      emailTag: "",
      linkText: "테스트 완료! 링크는 여기 있어요:",
      links: [{ label: DEFAULTS.linkLabel, url: "https://github.com/psabbagh/ownchats" }],
      linkTitle: "",
      followCheck: false,
      followPrompt: DEFAULTS.followPrompt,
      followReask: DEFAULTS.followReask,
      followButton: DEFAULTS.followButton,
      dmKeyword: false,
      active: true,
    },
    null,
    ctx.now(),
  );
  return redirect("/setup#step-7");
}


export async function saveAccountHint(ctx: Ctx, request: Request, url: URL): Promise<Response> {
  const hint = String((await request.formData()).get("ig_account_hint") ?? "").trim();
  if (hint && !/^\d{5,25}$/.test(hint)) return setupPage(ctx, url, "인스타그램 계정 ID는 긴 숫자예요.");
  await saveSettings(ctx.db, ctx.env.ADMIN_PASSWORD, { ig_account_hint: hint });
  return redirect("/setup#step-4");
}
