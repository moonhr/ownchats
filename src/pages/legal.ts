import { trackingBase } from "../clicks";
import type { Ctx } from "../context";
import { signupCheck } from "../signupcheck";
import { webhookConfig } from "../leadwebhook";
import { html, page } from "./html";

/**
 * The pages Meta requires before an app can be published, served by OwnChats
 * itself so nobody needs a website. They describe what this deployment does.
 */
function owner(ctx: Ctx) {
  const handle = ctx.settings.ig_username ? `@${ctx.settings.ig_username}` : "이 서비스를 운영하는 인스타그램 계정";
  const contact = ctx.settings.contact || (ctx.settings.ig_username ? `인스타그램 @${ctx.settings.ig_username} DM` : "인스타그램 계정 DM");
  return { handle, contact };
}

/**
 * Also the page the default email questions link to as "who I am and my address":
 * anti-spam laws such as Canada's CASL ask for the sender's name and a mailing address.
 */
export function privacyPage(ctx: Ctx): Response {
  const { handle, contact } = owner(ctx);
  const s = ctx.settings;
  const name = s.sender_name || handle;
  const address = (s.sender_address ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  const emailTool = webhookConfig(ctx) !== null;
  const clicks = trackingBase(ctx) !== null;
  const gate = !!s.follow_gate_since;
  const signups = clicks && signupCheck(ctx) !== null;
  return page(
    "개인정보 처리방침",
    html`<h1>개인정보 처리방침</h1>
      <h2 id="sender">운영자</h2>
      <p>${name}${s.sender_name && s.ig_username ? html` (인스타그램 ${handle})` : ""}${address.map((l) => html`<br>${l}`)}<br>연락처: ${contact}</p>
      <p>이메일 수신은 이메일 안의 링크나 ${contact}(으)로 연락해 언제든 거부할 수 있어요.</p>
      <h2>서비스 소개</h2>
      <p>이 서비스는 ${handle}을(를) 대신해 인스타그램 자동 답글과 메시지를 보내요. 오픈소스 소프트웨어 OwnChats를 이용해 ${handle}의 Cloudflare 계정에서 운영돼요. 이 페이지는 어떤 정보를 저장하는지 설명해요.</p>
      <h2>수집하는 정보</h2>
      <ul>
        <li>캠페인이 진행 중인 게시물에 댓글을 달 때: 인스타그램 사용자명, Meta가 이 서비스에 주는 인스타그램 범위 ID, 댓글 내용과 시간.</li>
        <li>계정에 메시지를 보내거나 메시지 속 버튼을 누를 때: 같은 ID와 보낸 내용. 답장하는 데만 써요.</li>
        <li>메시지로 이메일 주소를 직접 알려 줄 때: 주소, 답한 질문의 문구, 시간.</li>
        ${gate ? html`<li>메시지 속 버튼을 누르거나 메시지를 보낼 때: 그 시점의 팔로우 여부, 팔로우하지 않았다면 2일과 7일 뒤 다시 확인한 여부.</li>` : ""}
        ${clicks ? html`<li>메시지 속 링크를 열 때: 처음 연 시간. 링크에는 누구인지 드러나지 않고 메시지마다 고유해요.${signups ? ` 연결된 페이지에 무작위 코드가 붙을 수 있어요. 그 페이지에서 이메일로 가입하면 이 서비스가 다시 묻지 않도록, ${handle}의 시스템에 그 코드로 가입했는지 확인해요.` : ""}</li>` : ""}
      </ul>
      <h2>이용 목적</h2>
      <p>댓글에 답하고, 요청한 자료를 보내고, 이메일을 알려 준 경우 질문에서 안내한 내용을 보내기 위해서예요. 판매하지 않아요. 데이터는 Meta(인스타그램)가 처리하고 서비스를 호스팅하는 Cloudflare에 저장돼요.${emailTool
        ? ` 이메일을 알려 주면 인스타그램 이름, 동의한 문구와 함께 ${handle}이(가) 이메일을 보내는 데 쓰는 이메일 서비스로 전달되고, 삭제를 요청하면 그곳에서도 삭제돼요.`
        : " 다른 누구와도 공유하지 않아요."}</p>
      <h2>보관 기간</h2>
      <p>댓글과 메시지 기록은 90일 뒤 삭제돼요. 이메일 주소는 삭제를 요청하거나 ${handle}이(가) 삭제할 때까지 보관해요.</p>
      <h2>이용자의 권리</h2>
      <p>언제든 내 정보를 열람하거나 삭제를 요청할 수 있어요. <a href="/data-deletion">데이터 삭제 방법</a>을 보거나 ${contact}(으)로 연락하세요.</p>`,
  );
}

export function dataDeletionPage(ctx: Ctx): Response {
  const { handle, contact } = owner(ctx);
  return page(
    "데이터 삭제",
    html`<h1>데이터 삭제 방법</h1>
      <p>${handle}이(가) 운영하는 이 서비스는 인스타그램 사용자명과 ID, 계정에 남긴 댓글과 메시지, 알려 준 경우 이메일 주소를 저장해요.</p>
      <p>모두 삭제하려면 ${contact}(으)로 인스타그램 사용자명과 함께 데이터 삭제를 요청하세요. 저장된 모든 정보가 보통 며칠 안에 삭제되고, 완료되면 답장을 드려요.${webhookConfig(ctx)
        ? " 이메일을 알려 줬다면 전달된 이메일 서비스에도 삭제를 요청해요."
        : ""} 다시 응답하거나 저장하지 않도록 댓글 ID만 다른 정보 없이 최대 30일 보관해요.</p>
      <p>인스타그램 설정 → 앱 및 웹사이트에서 이 서비스의 접근 권한을 직접 없앨 수도 있어요.</p>`,
  );
}

export function termsPage(ctx: Ctx): Response {
  const { handle } = owner(ctx);
  return page(
    "이용약관",
    html`<h1>이용약관</h1>
      <p>이 서비스는 키워드로 댓글을 달거나 계정에 메시지를 보내면 ${handle}을(를) 대신해 자동 답글과 메시지를 보내요. 있는 그대로 제공되며, 메시지 전달을 보장하지 않아요.</p>
      <p>이용하면 댓글과 메시지가 <a href="/privacy">개인정보 처리방침</a>에 설명된 대로 처리되는 데 동의하는 것으로 봐요.</p>`,
  );
}
