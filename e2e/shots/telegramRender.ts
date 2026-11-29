// Renders a chat from the fake Bot API the way Telegram's phone app shows it
// (dark theme): the person's messages on the right, the bot's on the left,
// buttons under the bot's messages. For screenshots only.

import type { FakeMessage } from "../tests/telegramHelpers";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function bubble(m: FakeMessage, time: string): string {
  const mine = m.from === "user";
  const buttons = m.buttons.length
    ? `<div class="kb">${m.buttons.map((row) => `<div class="kb-row">${row.map((b) => `<span class="kb-btn">${esc(b.text)}${b.webApp ? '<i class="app"></i>' : b.url ? '<i class="ext"></i>' : ""}</span>`).join("")}</div>`).join("")}</div>`
    : "";
  const photo = m.photo ? '<div class="photo"><div class="qr"></div></div>' : "";
  const name = !mine && m.from !== "bot" && m.name ? `<div class="who">${esc(m.name)}</div>` : "";
  return `<div class="msg ${mine ? "out" : "in"}">${name}<div class="b">${photo}${m.text ? `<div class="t">${esc(m.text)}</div>` : ""}<span class="time">${time}</span></div>${buttons}</div>`;
}

export function chatHtml(opts: { title: string; subtitle: string; messages: FakeMessage[]; startMinute?: number; note?: string }): string {
  let minute = opts.startMinute ?? 9 * 60 + 12;
  const rows = opts.messages
    .map((m) => {
      minute += 1;
      const t = `${String(Math.floor(minute / 60) % 24).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
      return bubble(m, t);
    })
    .join("");
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
*{box-sizing:border-box}
html,body{margin:0;background:#0e1621;color:#f5f5f5;font:15px/1.38 -apple-system,BlinkMacSystemFont,"SF Pro Text","Helvetica Neue",Arial,sans-serif}
.top{display:flex;align-items:center;gap:12px;padding:10px 14px;background:#17212b;border-bottom:1px solid #0b1219;z-index:2}
.back{width:10px;height:10px;border-left:2px solid #6ab3f3;border-bottom:2px solid #6ab3f3;transform:rotate(45deg);margin-right:4px}
.av{width:38px;height:38px;border-radius:50%;background:linear-gradient(160deg,#2b2f36,#0c0d10);display:grid;place-items:center;font-weight:600;color:#e6e6e6;border:1px solid #3a3f47;font-size:14px}
.top .n{font-weight:600}
.top .s{font-size:13px;color:#7f91a4}
.feed{padding:12px 10px 28px;display:flex;flex-direction:column;gap:6px;background:#0e1621}
.day{align-self:center;background:rgba(0,0,0,.35);color:#cfd8e3;font-size:13px;padding:3px 10px;border-radius:12px;margin:6px 0}
.msg{display:flex;flex-direction:column;max-width:86%}
.msg.out{align-self:flex-end;align-items:flex-end}
.msg.in{align-self:flex-start}
.who{font-size:13px;color:#6ab3f3;margin:0 0 2px 10px;font-weight:600}
.b{position:relative;padding:7px 52px 8px 11px;border-radius:15px;background:#182533;white-space:pre-wrap;overflow-wrap:anywhere}
.out .b{background:#2b5278}
.t{min-width:20px}
.time{position:absolute;right:9px;bottom:5px;font-size:11.5px;color:#7f91a4}
.out .time{color:#9cc3e6}
.kb{display:flex;flex-direction:column;gap:4px;margin-top:4px;width:100%}
.kb-row{display:flex;gap:4px}
.kb-btn{flex:1;text-align:center;padding:8px 10px;border-radius:10px;background:rgba(43,82,120,.55);color:#fff;font-size:14px;font-weight:500;position:relative}
.kb-btn i{position:absolute;right:6px;top:6px;width:6px;height:6px;border-top:1.5px solid #cfe3f5;border-right:1.5px solid #cfe3f5}
.photo{width:220px;height:220px;border-radius:10px;background:#f4f4f4;margin:-2px -44px 6px -6px;display:grid;place-items:center}
.qr{width:150px;height:150px;background:repeating-linear-gradient(90deg,#111 0 10px,#fff 10px 20px),repeating-linear-gradient(0deg,#111 0 10px,#fff 10px 20px);background-blend-mode:difference}
.input{display:flex;gap:10px;align-items:center;padding:8px 12px;background:#17212b;border-top:1px solid #0b1219;color:#6c7883}
.input .menu{background:#2b5278;color:#fff;border-radius:8px;padding:5px 10px;font-size:13px;font-weight:600}
.note{margin:8px 14px 0;font-size:12px;color:#7f91a4}
</style></head><body>
<div class="top"><span class="back"></span><div class="av">S</div><div><div class="n">${esc(opts.title)}</div><div class="s">${esc(opts.subtitle)}</div></div></div>
<div class="feed"><div class="day">Today</div>${rows}</div>
<div class="input"><span class="menu">Open vault</span><span>Message</span></div>
${opts.note ? `<p class="note">${esc(opts.note)}</p>` : ""}
</body></html>`;
}
