/** HTML built with a tagged template that escapes every interpolated value. */
export class Html {
  constructor(readonly value: string) {}
  toString(): string {
    return this.value;
  }
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function render(v: unknown): string {
  if (v instanceof Html) return v.value;
  if (Array.isArray(v)) return v.map(render).join("");
  if (v === null || v === undefined || v === false) return "";
  return escapeHtml(String(v));
}

export function html(strings: TemplateStringsArray, ...values: unknown[]): Html {
  let out = strings[0]!;
  values.forEach((v, i) => {
    out += render(v) + strings[i + 1]!;
  });
  return new Html(out);
}

/** 12345 as "12,345". */
export const fmtCount = (n: number): string => n.toLocaleString("ko-KR");

/** English count words, as Korean: the noun (if any) and its counter. "comment" gives "댓글 3개". */
const KO_COUNT: Record<string, [string, string]> = {
  comment: ["댓글", "개"],
  person: ["", "명"],
  "person is": ["", "명이"],
  "DM attempt": ["DM 시도", "건"],
  "other failure": ["기타 실패", "건"],
  campaign: ["캠페인", "개"],
  spelling: ["표기", "개"],
  day: ["", "일"],
  email: ["이메일", "개"],
  conversation: ["대화", "개"],
  "log entry": ["기록", "개"],
  try: ["", "번 시도"],
  tap: ["누름", "회"],
  link: ["링크", "개"],
  "first DM": ["첫 DM", "건"],
  time: ["", "번"],
};

/** "댓글 1개", "3명". Words without a Korean entry keep the English form. */
export const plural = (n: number, one: string, many = `${one}s`): string => {
  const ko = KO_COUNT[one];
  if (ko) return `${ko[0] ? `${ko[0]} ` : ""}${fmtCount(n)}${ko[1]}`;
  return `${n} ${n === 1 ? one : many}`;
};

/** Trusted markup only. */
export function raw(s: string): Html {
  return new Html(s);
}

// System fonts only: the page's content policy loads nothing else.
const MONO = `ui-monospace,"SF Mono",SFMono-Regular,Menlo,monospace`;

/**
 * The look, shared with the owner's other apps (docs/ui-rules.md): their tokens, light and dark, their
 * type scale (26 page name, 22 tile number, 17 section title, 15 row, 13 status and button, 12 label;
 * weights 400, 650, 750), spaces of 4, 8, 12, 16 and 24, and corners of 12 on a card, 8 on a button or
 * a field. Every colour, size and space lives here, never in a page. Teal means "running on its own":
 * an active campaign's switch, and the O of the app switcher.
 */
const STYLE = `
:root{color-scheme:light dark;--sheet:#f6f4ee;--card:#fff;--card2:#ebe8df;--line:#e2dfd5;--ln2:#b3afa2;--ink:#1b1a17;--ink2:#48463f;--ink3:#6b685e;--pencil:#b84218;--teal:#0b7561;--amber:#915c00;--bad:#b3261e;--band:rgba(27,26,23,.11);--up:#3b6d11}
@media (prefers-color-scheme:dark){:root{--sheet:#100f0d;--card:#1b1a17;--card2:#2a2925;--line:#2e2d28;--ln2:#57554d;--ink:#f5f3ed;--ink2:#c2bfb5;--ink3:#9c998f;--pencil:#ff7a4d;--teal:#5ccdb5;--amber:#f2b33d;--bad:#f87171;--band:rgba(245,243,237,.14);--up:#97c459}}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--sheet);color:var(--ink);font:15px/1.35 -apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",system-ui,sans-serif;-webkit-font-smoothing:antialiased;font-variant-numeric:tabular-nums}
b,strong,th{font-weight:650}h1,h2,h3,p{margin:0}p+p{margin-top:8px}ul{margin:8px 0;padding-left:24px}li+li{margin-top:4px}
a{color:inherit;text-decoration:underline;text-underline-offset:3px;text-decoration-thickness:1px}a:hover{text-decoration-thickness:2px}
code,.mono{font-family:${MONO};font-size:12px}
:focus-visible{outline:2px solid var(--ink);outline-offset:2px;border-radius:4px}
@media (prefers-reduced-motion:reduce){*{transition:none!important;animation:none!important}}

main{max-width:804px;margin:0 auto;padding:24px 24px 48px}
body.nav main{max-width:1148px;padding:24px 24px 48px}body.nav main:not(.wide)>*{max-width:756px}
@media (max-width:899.98px){body.nav main{padding:16px 16px calc(84px + env(safe-area-inset-bottom))}}
@media (max-width:520px){main{padding:16px 16px 48px}}

/* The top bar: the app's name opening the switcher, tabs for places, "···" for Setup, Settings and Sign out. */
header.top{display:flex;align-items:center;gap:24px;height:56px;padding:0 24px;border-bottom:1px solid var(--line)}
header.top .brand{font-size:15px;font-weight:750;letter-spacing:-.01em;color:var(--ink);text-decoration:none;white-space:nowrap}
header.top nav.tabs{display:flex;gap:4px}header.top nav.tabs a{padding:7px 12px;border-radius:8px;font-size:13px;color:var(--ink2);text-decoration:none}
header.top nav.tabs a:hover{background:var(--card2);color:var(--ink)}header.top nav.tabs a[aria-current]{background:var(--card2);color:var(--ink);font-weight:650}
header.top .gr{flex:1}
nav.foot{display:none}
@media (max-width:899.98px){header.top{height:auto;min-height:56px;padding:4px 8px 4px 16px;gap:8px}header.top nav.tabs{display:none}
nav.foot{position:fixed;left:0;right:0;bottom:0;z-index:5;display:flex;justify-content:space-evenly;border-top:1px solid var(--line);background:var(--sheet);padding-bottom:env(safe-area-inset-bottom)}
nav.foot a{flex:1 1 0;display:flex;align-items:center;justify-content:center;min-height:52px;font-size:12px;color:var(--ink3);text-decoration:none}nav.foot a[aria-current]{color:var(--ink);font-weight:650}}

.apps{position:relative;flex:none}.apps>summary{display:flex;align-items:center;gap:8px;min-height:36px;padding:0 8px 0 4px;margin-left:-4px;border-radius:8px;list-style:none;cursor:pointer;font-size:15px;font-weight:750;letter-spacing:-.01em;color:var(--ink);white-space:nowrap}
.apps>summary::-webkit-details-marker{display:none}.apps>summary:hover,.apps[open]>summary{background:var(--card2)}
.apps .am{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;flex:none;border-radius:8px;background:var(--card2);color:var(--ink2);font-size:13px;font-weight:750}.apps .am.on{background:var(--teal);color:var(--sheet)}
.apps svg{width:16px;height:16px;flex:none;fill:none;stroke:var(--ink3);stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}.apps[open] .chev{transform:rotate(180deg)}.apps .tick{stroke:var(--teal);margin-left:auto}
.apps .menu{position:absolute;left:0;top:calc(100% + 4px);z-index:6;width:280px;max-width:calc(100vw - 24px);background:var(--card);border:1px solid var(--line);border-radius:12px;padding:4px;box-shadow:0 8px 24px var(--band)}
.apps .menu a{display:flex;align-items:center;gap:12px;min-height:44px;padding:8px 12px;border-radius:8px;color:var(--ink);text-decoration:none}.apps .menu a:hover,.apps .menu a[aria-current]{background:var(--card2)}
.apps .al{display:flex;flex-direction:column}.apps .al b{font-size:15px;font-weight:650}.apps .al small{font-size:13px;color:var(--ink3)}
@media (max-width:899.98px){.apps .an,.apps .chev{display:none}.apps>summary{min-width:44px;min-height:44px;justify-content:center;padding:0;margin:0}}

.more{position:relative;flex:none}.more>summary{display:flex;align-items:center;justify-content:center;min-width:36px;min-height:36px;padding:0 8px;border-radius:8px;list-style:none;cursor:pointer;font-size:17px;font-weight:750;letter-spacing:1px;color:var(--ink2)}
.more>summary::-webkit-details-marker{display:none}.more>summary:hover,.more[open]>summary,.more:has([aria-current])>summary{background:var(--card2);color:var(--ink)}
.more .menu{position:absolute;right:0;top:calc(100% + 4px);z-index:6;min-width:180px;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:4px;box-shadow:0 8px 24px var(--band)}
.more .menu a,.more .menu button{display:flex;align-items:center;justify-content:flex-start;width:100%;min-height:36px;padding:8px 12px;border:0;border-radius:8px;background:none;color:var(--ink);font:inherit;font-size:15px;font-weight:400;text-align:left;text-decoration:none;cursor:pointer;white-space:nowrap}
.more .menu a:hover,.more .menu button:hover,.more .menu a[aria-current]{background:var(--card2)}.more .menu a[aria-current]{font-weight:650}.more .menu form{margin:0}
@media (max-width:899.98px){.more>summary{min-width:44px;min-height:44px}.more .menu a,.more .menu button{min-height:44px}}

/* The page head: its name, one small fact, and its buttons at the right. */
.u-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 16px;margin:0 0 24px;min-height:36px}
.u-hn{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 12px;min-width:0}
.u-head h1,h1{font-size:26px;font-weight:750;letter-spacing:-.02em;line-height:1.15;overflow-wrap:anywhere}h1{margin:0 0 24px}.u-head h1{margin:0}
.u-head .u-thumb{align-self:center}.u-head:has(>.u-thumb)>.u-hn{flex:1 1 200px}.u-head:has(>.u-thumb)>.u-hn>.u-fact{flex-basis:100%}
.u-fact{font-size:13px;color:var(--ink3)}.u-btns{display:flex;flex-wrap:wrap;align-items:center;gap:8px}.u-head>.u-btns{margin-left:auto}.u-head>.u-btns.u-below{flex-basis:100%;margin-left:0}
h2{font-size:17px;font-weight:650;margin:32px 0 12px}h3{font-size:15px;font-weight:650;margin:0 0 8px}

/* A section: its label above in small capitals, the count after a dot, then one card. */
.u-sec{margin:0 0 24px}.u-lab{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;margin:24px 4px 8px}.u-sec>.u-lab:first-child,.u-sec>.u-tabs+.u-lab{margin-top:0}
.u-lab h2{flex:1 0 auto;margin:0;font-size:12px;font-weight:650;color:var(--ink3);text-transform:uppercase;letter-spacing:.05em}.u-hint{font-size:13px;color:var(--ink3)}
.u-card,.card{background:var(--card);border:1px solid var(--line);border-radius:12px}.u-card{overflow:hidden}.u-pad,.card{padding:16px}
.card{position:relative;margin:0 0 24px}.card>h3:first-child{position:absolute;left:4px;top:-28px;font-size:12px;font-weight:650;color:var(--ink3);text-transform:uppercase;letter-spacing:.05em;white-space:nowrap}
.card:has(>h3:first-child){margin-top:40px}.card .card{margin:12px 0 0}.card.notice{border-color:var(--amber)}.card.errors{border-color:var(--bad)}.card.errors li,.card.errors p{color:var(--bad);font-weight:650}
.card>:last-child{margin-bottom:0}.card h3:not(:first-child){margin-top:16px}

/* Rows: a picture or mark, a title with one status line, and one thing at the right. The whole row opens its page. */
.u-list{list-style:none;margin:0;padding:0}.u-row{position:relative;display:flex;align-items:center;gap:12px;min-height:56px;padding:8px 16px;border-top:1px solid var(--line);margin:0}.u-row:first-child{border-top:0}
.u-row.u-open{isolation:isolate}.u-row.u-open:hover::before{content:"";position:absolute;inset:4px 8px;z-index:-1;border-radius:8px;background:var(--band)}
.u-t{flex:1;min-width:0}.u-t>b{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;font-size:15px;font-weight:650}
.u-rl{color:inherit;text-decoration:none}.u-rl::after{content:"";position:absolute;inset:0}.u-rl:hover{text-decoration:underline}
.u-row .u-btn,.u-row form,.u-row .u-chk,.u-row button{position:relative;z-index:1;flex:none}
.u-t>b .u-fact{font-weight:400}.u-st{display:block;font-size:13px;color:var(--ink3)}.u-st.u-warn{color:var(--amber)}.u-st b{color:var(--ink2);font-weight:650}
.u-id{font-family:${MONO};font-size:12px;font-weight:400;color:var(--ink3);margin-right:8px}
.u-row.u-off .u-t>b{color:var(--ink3);font-weight:400}.u-row.u-off .u-thumb{opacity:.5}
.u-thumb{flex:none;display:block;width:36px;height:64px;border-radius:8px;overflow:hidden;background:var(--card2)}.u-thumb img{display:block;width:100%;height:100%;object-fit:cover}.u-thumb.u-none{background:none}@media (max-width:520px){.u-thumb.u-none{display:none}}
.u-go{flex:none;color:var(--ink3);font-size:17px}
.u-counts{display:flex;flex-wrap:wrap;gap:0 12px;margin-top:4px;font-size:13px;color:var(--ink3)}.u-counts b{color:var(--ink);font-weight:650}
.u-chk{display:inline-block;padding:0 8px;border:1px solid var(--amber);border-radius:999px;font-size:12px;font-weight:650;line-height:20px;color:var(--amber);text-decoration:none;white-space:nowrap;vertical-align:1px;margin-left:8px}.u-chk:hover{background:var(--band)}@media (max-width:520px){.u-chk{position:relative}.u-chk::after{content:"";position:absolute;inset:-11px -4px}}
.u-mk{flex:none;width:24px;height:24px;display:inline-grid;place-items:center}.u-mk i{box-sizing:border-box;width:14px;height:14px;border-radius:50%}.u-mk-yours i{border:2px solid var(--pencil)}.u-mk-failed i{background:var(--bad)}.u-mk-warn i{border:2px solid var(--amber)}
.u-empty{margin:0 0 16px;font-size:15px;color:var(--ink3)}.u-card .u-empty{margin:0;padding:12px 16px}
.u-quiet{margin:0 0 16px;font-size:13px;color:var(--ink3)}

/* Tabs: a name and its count, the chosen one underlined in ink. */
.u-tabs{display:flex;gap:24px;overflow-x:auto;scrollbar-width:none;white-space:nowrap;box-shadow:inset 0 -1px 0 var(--line);margin:0 0 16px}.u-tabs::-webkit-scrollbar{display:none}
.u-tab{flex:none;display:inline-flex;align-items:center;gap:4px;height:36px;border-bottom:2px solid transparent;color:var(--ink2);text-decoration:none;font-size:15px;line-height:1}.u-tab:hover{color:var(--ink);text-decoration:none}
.u-tc{font-size:13px;color:var(--ink3)}.u-tab.u-zero{color:var(--ink3)}.u-tab.u-on{color:var(--ink);border-bottom-color:var(--ink)}
@media (max-width:520px){.u-tab{height:44px}}

/* Buttons: one filled in ink per view, every other outlined. 36 high, 44 on a phone. */
button,.button,.u-btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:36px;padding:0 12px;border-radius:8px;border:1px solid var(--ln2);background:none;color:var(--ink);font:inherit;font-size:13px;font-weight:650;line-height:1.2;white-space:nowrap;text-decoration:none;cursor:pointer;vertical-align:middle}
button:hover,.button:hover,.u-btn:hover{background:var(--card2);text-decoration:none}button:disabled{color:var(--ink3);border-color:var(--line);cursor:default;background:none}
.primary,.u-filled{background:var(--ink);border-color:var(--ink);color:var(--sheet)}.primary:hover,.u-filled:hover{background:var(--ink2);border-color:var(--ink2)}
@media (max-width:520px){button,.button,.u-btn{min-height:44px}}
form{margin:0}form.row,p.row,.row{display:flex;flex-wrap:wrap;gap:8px 12px;align-items:center}.row>h1,.row>h3{flex:1 1 auto}
p.row,form.row{margin-top:12px}
main>p:not(.status-note):not(.u-quiet):not(.u-empty){margin:0 0 16px}
@media (max-width:520px){form.card>p.row>button.primary{flex:1 1 100%}}

/* The switch on a campaign: teal while it runs on its own. */
button.switch{position:relative;width:44px;min-height:28px;height:28px;padding:0;border:0;border-radius:999px;background:var(--ln2);font-size:0;color:transparent;flex:none}
button.switch::before{content:"";position:absolute;top:4px;left:4px;width:20px;height:20px;border-radius:50%;background:var(--card);transition:transform .15s}
button.switch::after{content:"";position:absolute;inset:-8px 0}button.switch.on{background:var(--teal)}button.switch.on::before{transform:translateX(16px)}button.switch:hover{background:var(--ink3)}button.switch.on:hover{background:var(--teal)}
@media (max-width:520px){form.switch-form{display:flex;align-items:center;min-height:44px}}

/* Fields: the label over it, 15 (16 on a phone so the page does not zoom). */
input[type=text],input[type=password],input[type=url],input[type=email],input[type=number],textarea,select{font:inherit;font-size:15px;width:100%;min-height:36px;padding:7px 8px;border:1px solid var(--line);border-radius:8px;background:var(--sheet);color:var(--ink)}
@media (max-width:520px){input[type=text],input[type=password],input[type=url],input[type=email],input[type=number],textarea,select{font-size:16px;min-height:44px}}
textarea{min-height:80px;line-height:1.4}select{width:auto;max-width:100%}
label{display:block;margin:16px 0 4px;font-size:13px;font-weight:650}
.card>label:first-child,form.card>label:first-child,form.card>input[type=hidden]:first-child+label{margin-top:0}
label.inline{display:flex;gap:8px;align-items:flex-start;margin:8px 0;font-size:15px;font-weight:400}label.inline input{margin:3px 0 0;accent-color:var(--ink)}
input[type=checkbox],input[type=radio]{width:16px;height:16px;flex:none;accent-color:var(--ink)}
@media (max-width:520px){label.inline{min-height:44px;align-items:center}label.inline input{margin:0}}
.hint{font-size:13px;color:var(--ink3);margin:4px 0 0}

.muted{color:var(--ink3)}.small{font-size:13px}.ok{color:var(--up)}.bad{color:var(--bad)}.warn{color:var(--amber)}

/* Folds: one line with the down arrow. */
details>summary{cursor:pointer}details.u-fold{margin:12px 0}details.u-fold>summary,main details:not(.apps):not(.more)>summary{display:flex;align-items:center;gap:8px;min-height:36px;list-style:none;font-size:13px;font-weight:650;color:var(--ink2)}
main details:not(.apps):not(.more)>summary::-webkit-details-marker{display:none}
main details:not(.apps):not(.more)>summary::after{content:"";width:8px;height:8px;margin:0 4px 4px auto;border:solid var(--ink3);border-width:0 1.8px 1.8px 0;transform:rotate(45deg);transition:transform .15s;flex:none}
main details[open]:not(.apps):not(.more)>summary::after{transform:rotate(-135deg);margin-bottom:-4px}
@media (max-width:520px){main details:not(.apps):not(.more)>summary{min-height:44px}}
details.u-fold>.hint,details.u-fold>p{margin-top:4px}

/* Tables: a card of rows, the columns named once; scrolling sideways on a phone. */
table{width:100%;border-collapse:separate;border-spacing:0;font-size:15px;background:var(--card);border:1px solid var(--line);border-radius:12px;overflow:hidden}
th,td{text-align:left;padding:8px;border-bottom:1px solid var(--line);vertical-align:top}th{font-size:12px;font-weight:650;color:var(--ink3);white-space:nowrap;vertical-align:bottom}
tbody tr:last-child td{border-bottom:0}th:first-child,td:first-child{padding-left:16px}th:last-child,td:last-child{padding-right:16px}
td.num,th.num{text-align:right}table.figures{max-width:480px}
@media (max-width:520px){table{display:block;overflow-x:auto}}

.pill,.u-pill{display:inline-block;padding:0 8px;border:1px solid var(--ln2);border-radius:999px;font-size:12px;font-weight:400;line-height:20px;color:var(--ink3);white-space:nowrap;vertical-align:1px}
.u-t .u-pill{margin-left:8px}.u-t>b>.u-fact{white-space:nowrap}
.pill.sent,.pill.saved,.pill.received{color:var(--up);border-color:var(--up)}.pill.failed{color:var(--bad);border-color:var(--bad)}.pill.skipped,.pill.queued{color:var(--ink3)}
.pill.off{color:var(--ink3)}.pill.quiet{color:var(--amber);border-color:var(--amber)}

/* Setup's steps: a mark per step, done in green, his to do in orange, failed in red. */
.step{display:flex;gap:12px}.step .mark{flex:none;width:24px;height:24px;border-radius:50%;display:grid;place-items:center;font-size:12px;font-weight:750;border:2px solid var(--ln2);color:var(--ink3)}
.step.done .mark{border-color:var(--up);background:var(--up);color:var(--card)}.step.todo .mark{border-color:var(--pencil);color:var(--pencil)}.step.fail .mark{border-color:var(--bad);background:var(--bad);color:var(--card)}
.step .body{flex:1;min-width:0}.step .body>h3{font-size:17px;margin:0 0 8px}section.card.step{margin:0 0 12px}
.copy{display:flex;gap:8px;margin:8px 0;align-items:center}.copy code{flex:1;min-width:0;overflow-x:auto;white-space:nowrap;padding:8px;border:1px solid var(--line);border-radius:8px;background:var(--sheet)}
.choices{margin:8px 0 0}.choices select{min-height:36px}

.dms{display:inline-flex;align-items:flex-end;gap:12px}.dm-chart{fill:var(--ln2)}.dm-chart rect.now{fill:var(--ink)}
.status-note{margin:-12px 0 16px;font-size:13px;color:var(--ink3)}.status-note a{color:inherit}.dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:8px;vertical-align:1px;background:var(--ink3)}.dot.warn{background:var(--amber)}
/* Tiles: a label, then one number. The same width, filling the row. */
.u-tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(104px,1fr));gap:8px;margin:0 0 8px}
.u-tile{display:flex;flex-direction:column;gap:4px;padding:12px;border:1px solid var(--line);border-radius:12px;background:var(--card);min-width:0}
.u-tl{display:flex;justify-content:space-between;gap:8px;font-size:12px;color:var(--ink3)}.u-tl span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.u-tile b{font-size:22px;font-weight:750;letter-spacing:-.02em;line-height:1.15}
/* Facts: a label and its value, a line each. */
.u-facts{margin:0 0 16px}.u-facts>div{display:grid;grid-template-columns:120px minmax(0,1fr);gap:4px 16px;padding:8px 16px;border-top:1px solid var(--line)}.u-facts>div:first-child{border-top:0}
.u-facts dt{font-size:13px;color:var(--ink3)}.u-facts dd{margin:0;font-size:15px;overflow-wrap:anywhere}.u-facts dd .u-fact{margin-left:4px}
@media (max-width:520px){.u-facts>div{grid-template-columns:1fr;gap:0}}
.u-card:has(details.more[open]){overflow:visible}.u-row .more{position:relative;z-index:2}.u-row>.u-btns{flex:none;position:relative;z-index:1}
.facts{margin:0 0 24px;font-size:13px;color:var(--ink3)}.facts p+p{margin-top:4px}.facts b{color:var(--ink2)}
.u-gap{margin-top:12px}.u-grow{flex:1 1 auto;min-width:0}.u-wrap{overflow-wrap:anywhere}.u-nw{white-space:nowrap;width:1%}
.u-linkrow{display:flex;flex-wrap:wrap;gap:0 12px;align-items:flex-end}.u-linkrow>div{flex:2 1 220px}.u-linkrow>div+div{flex:1 1 140px}
.u-postpick img{width:40px;height:40px;object-fit:cover;border-radius:8px;flex:none}
`;

// Escape or a press outside closes the app switcher and the "···" menu.
const MENUS_SCRIPT = `const shutMenus=k=>document.querySelectorAll('details.apps[open],details.more[open]').forEach(d=>{if(!k||!d.contains(k))d.open=false});document.addEventListener('click',e=>shutMenus(e.target));addEventListener('keydown',e=>{if(e.key==='Escape')shutMenus(null)});`;

const COPY_SCRIPT = `document.addEventListener('click',e=>{const b=e.target.closest('[data-copy]');if(!b)return;navigator.clipboard.writeText(b.getAttribute('data-copy')).then(()=>{const t=b.textContent;b.textContent='복사됨';setTimeout(()=>b.textContent=t,1200)})});`;

/** A section of the signed-in pages; the header marks the one being shown. */
export type Section = "campaigns" | "leads" | "activity" | "settings" | "setup";

/** The places, as tabs in the top bar and in the foot menu on a phone. Setup and Settings sit in the "···" menu. */
const SECTIONS: [Section, string, string][] = [
  ["campaigns", "/dashboard", "캠페인"],
  ["leads", "/dashboard/leads", "리드"],
  ["activity", "/dashboard/activity", "활동"],
];

function navLink(section: Section, href: string, label: string, current: Section): Html {
  return section === current ? html`<a aria-current="page" href="${href}">${label}</a>` : html`<a href="${href}">${label}</a>`;
}

/**
 * The tab's icon, two overlapping rings, from `assets/ownchats-icon.svg`. Inline as a data address,
 * so it needs no route (nor an open path behind Cloudflare Access) and fits the page's `img-src https: data:`.
 */
const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#009A8B"/><stop offset="1" stop-color="#007B6E"/></linearGradient></defs><rect width="120" height="120" rx="27" fill="url(#g)"/><circle cx="49" cy="53" r="23" fill="none" stroke="#fff" stroke-width="10"/><circle cx="71" cy="67" r="23" fill="none" stroke="#fff" stroke-width="10"/></svg>`;
const FAVICON = raw(`<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,${encodeURIComponent(FAVICON_SVG)}">`);

/** One line of the app switcher; `current` is this copy, which links home. */
export interface AppLink {
  mark: string;
  name: string;
  line: string;
  href: string;
  current: boolean;
  /** Where a video's page is, with {video} for its id. Only on another app. */
  video?: string;
  /** Where a guide's page is, with {guide} for its slug. Only on another app. */
  guide?: string;
  /** The starts of campaign links that are guides; the slug is the path segment after one. */
  guideFrom: string[];
}

const HTTPS = /^https:\/\/[^\s"<>]+$/;

/** An optional address template: kept when it is https and holds its placeholder, else dropped on its own. */
function template(value: unknown, placeholder: string): string | undefined {
  return typeof value === "string" && HTTPS.test(value) && value.includes(placeholder) ? value : undefined;
}

/**
 * The owner's apps from APP_SWITCHER (env.ts), or null when it is missing or not valid, so a
 * mistake there shows the plain name rather than a broken menu.
 */
export function parseApps(value: unknown): AppLink[] | null {
  let list = value;
  if (typeof list === "string") {
    if (!list.trim()) return null;
    try {
      list = JSON.parse(list);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(list) || list.length < 2) return null;
  const apps: AppLink[] = [];
  for (const a of list) {
    if (!a || typeof a !== "object") return null;
    const { mark, name, line, href, current, video, guide, guideFrom } = a as Record<string, unknown>;
    if (typeof mark !== "string" || !mark.trim() || mark.length > 2) return null;
    if (typeof name !== "string" || !name.trim() || typeof line !== "string") return null;
    const isCurrent = current === true;
    if (!isCurrent && (typeof href !== "string" || !/^https:\/\/[^\s"]+$/.test(href))) return null;
    // The cross-app links are extras: a mistake in one drops that link, never the switcher.
    const starts = Array.isArray(guideFrom) ? guideFrom.filter((g): g is string => typeof g === "string" && HTTPS.test(g)) : [];
    apps.push({
      mark,
      name,
      line,
      href: isCurrent ? "/" : (href as string),
      current: isCurrent,
      ...(isCurrent ? {} : { video: template(video, "{video}"), guide: template(guide, "{guide}") }),
      guideFrom: starts,
    });
  }
  return apps.filter((a) => a.current).length === 1 ? apps : null;
}

const CHEV = raw(`<svg class="chev" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 6l5 5 5-5"></path></svg>`);
const TICK = raw(`<svg class="tick" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8.5l3.2 3L13 5"></path></svg>`);

/** The name top left: with apps, it opens the switcher (the mark alone on a phone); without, it links home. */
export function brand(apps: AppLink[] | null): Html {
  if (!apps) return html`<a class="brand" href="/" title="홈">OwnChats</a>`;
  const here = apps.find((a) => a.current)!;
  return html`<details class="apps"><summary aria-label="${here.name}: 앱 전환" title="앱 전환"><span class="am on">${here.mark}</span><span class="an">${here.name}</span>${CHEV}</summary><div class="menu">${apps.map((a) =>
    a.current
      ? html`<a href="/" aria-current="page"><span class="am on">${a.mark}</span><span class="al"><b>${a.name}</b><small>${a.line}</small></span>${TICK}</a>`
      : html`<a href="${a.href}"><span class="am">${a.mark}</span><span class="al"><b>${a.name}</b><small>${a.line}</small></span></a>`,
  )}</div></details>`;
}

/** The "···" menu at the right of the top bar: Setup, Settings, and Sign out, which stays a form. */
function moreMenu(current: Section): Html {
  return html`<details class="more"><summary aria-label="연결 설정, 설정, 로그아웃" title="연결 설정, 설정, 로그아웃">···</summary><div class="menu">${navLink("setup", "/setup", "연결 설정", current)}${navLink("settings", "/dashboard/settings", "설정", current)}<form method="post" action="/logout"><button>로그아웃</button></form></div></details>`;
}

/**
 * The page head: its name, one small fact, and its buttons at the right, on the name's line. `below`
 * is a line of its own under them, left aligned, for links out that should not narrow the name.
 */
export function pageHead(name: Html | string, o: { fact?: Html | string; buttons?: Html | string; lead?: Html; below?: Html | string } = {}): Html {
  return html`<div class="u-head">${o.lead ?? ""}<div class="u-hn"><h1>${name}</h1>${o.fact ? html`<span class="u-fact">${o.fact}</span>` : ""}</div>${o.buttons ? html`<div class="u-btns">${o.buttons}</div>` : ""}${o.below ? html`<div class="u-btns u-below">${o.below}</div>` : ""}</div>`;
}

/** A section: its label above in small capitals with the count after a dot, then what it holds. */
export function section(label: string, body: Html, o: { id?: string; count?: number; hint?: Html | string } = {}): Html {
  return html`<section class="u-sec"${o.id ? html` id="${o.id}"` : ""}><div class="u-lab"><h2>${label}${o.count !== undefined ? html`<span> · ${o.count}</span>` : ""}</h2>${o.hint ? html`<span class="u-hint">${o.hint}</span>` : ""}</div>${body}</section>`;
}

export function page(title: string, body: Html, opts: { nav?: Section; head?: Html; apps?: unknown; wide?: boolean } = {}): Response {
  const current = opts.nav;
  const apps = current ? parseApps(opts.apps) : null;
  // Home is "/", which sends the owner to the dashboard, or to setup while nothing is connected.
  const nav = current
    ? html`<header class="top">${brand(apps)}
        <nav class="tabs" aria-label="메인">${SECTIONS.map(([s, href, label]) => navLink(s, href, label, current))}</nav><span class="gr"></span>${moreMenu(current)}</header>`
    : "";
  const foot = current ? html`<nav class="foot" aria-label="페이지">${SECTIONS.map(([s, href, label]) => navLink(s, href, label, current))}</nav>` : "";
  const doc = html`<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">${FAVICON}<title>${title}</title><style>${raw(STYLE)}</style>${opts.head ?? ""}</head>
<body${current ? raw(' class="nav"') : ""}>${nav}<main${opts.wide ? raw(' class="wide"') : ""}>${body}</main>${foot}<script>${raw(COPY_SCRIPT)}${current ? raw(MENUS_SCRIPT) : ""}</script></body></html>`;
  return new Response(doc.value, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "x-frame-options": "DENY",
      // Not "no-referrer": with it, browsers send "Origin: null" on form posts, and the
      // same-origin check would refuse every form. "same-origin" still sends nothing to other sites.
      "referrer-policy": "same-origin",
      // Never kept by the browser, so Back after signing out shows no leads.
      "cache-control": "no-store",
      // Sign out behind Cloudflare Access posts to /logout, which redirects through the team's
      // cloudflareaccess.com address; form-action covers redirects, so that host is allowed too.
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src https: data:; form-action 'self' https://www.facebook.com https://*.cloudflareaccess.com; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
    },
  });
}

export function copyField(value: string): Html {
  return html`<div class="copy"><code>${value}</code><button type="button" data-copy="${value}">복사</button></div>`;
}

export function redirect(location: string, headers: Record<string, string> = {}): Response {
  return new Response(null, { status: 303, headers: { location, ...headers } });
}

const formats = new Map<string, Intl.DateTimeFormat>();

function partsIn(ms: number, tz: string): Record<string, string> {
  let f = formats.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZoneName: "short",
    });
    formats.set(tz, f);
  }
  return Object.fromEntries(f.formatToParts(ms).map((p) => [p.type, p.value]));
}

/**
 * A time in the owner's zone (timeZoneOf), as the owner's other apps write it: "Nov 6, 9:03 AM".
 * Given now, a time from another year names it: "Nov 6, 2025, 9:03 AM".
 */
export function fmtTime(ms: number | null | undefined, tz: string, now?: number): string {
  if (!ms) return "";
  const p = partsIn(ms, tz);
  const h = Number(p.hour);
  const year = now !== undefined && partsIn(now, tz).year !== p.year ? `${p.year}년 ` : "";
  return `${year}${Number(p.month)}월 ${Number(p.day)}일 ${h < 12 ? "오전" : "오후"} ${h % 12 || 12}:${p.minute}`;
}

/** The day in the owner's zone: "2026-11-06". */
export function fmtDate(ms: number | null | undefined, tz: string): string {
  if (!ms) return "";
  const p = partsIn(ms, tz);
  return `${p.year}-${p.month}-${p.day}`;
}
