// Emails the artist when something needs attention (new enquiry, signed contract,
// client message or upload, repeat order paid). For a paid repeat order the client also
// gets a booking confirmation, and when the studio replies in a commission's message
// thread the client gets the message (kind "studio_message"). Called by database triggers via pg_net, not by browsers,
// so it is protected by a shared secret instead of a user JWT (verify_jwt = false).
import { createClient } from "npm:@supabase/supabase-js@2";

const TITLES: Record<string, string> = {
  enquiry: "New commission enquiry",
  contract_signed: "Contract signed",
  client_note: "New message from a client",
  client_file: "A client uploaded a file",
  repeat_paid: "Repeat order booked and paid",
  client_message: "New message from a client",
  studio_message: "New message from the studio",
};

Deno.serve(async (req) => {
  const secret = Deno.env.get("NOTIFY_SECRET");
  if (!secret || req.headers.get("x-notify-secret") !== secret) {
    return new Response("unauthorized", { status: 401 });
  }
  try {
    const { kind, commission_id } = await req.json();
    if (!TITLES[kind] || !commission_id) return new Response("bad request", { status: 400 });

    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const { data: c } = await admin
      .from("commissions")
      .select("*, client:clients(*), slot:slots(*), commission_notes(note, created_by, created_at), commission_messages(body, sender, created_at)")
      .eq("id", commission_id).single();
    if (!c) return new Response("not found", { status: 404 });

    // A repeat order now pays a 50% deposit at booking (balance due before delivery),
    // so the emails must not say the piece is paid in full.
    const depositOnly = kind === "repeat_paid" && !!c.deposit_paid && !c.balance_paid;
    const title = depositOnly ? "Repeat order booked - deposit paid" : TITLES[kind];

    const to = Deno.env.get("ARTIST_EMAIL");
    const resendKey = Deno.env.get("RESEND_API_KEY");
    const lastMessage = (sender: string) => [...(c.commission_messages ?? [])].filter((m) => m.sender === sender)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
    if (kind === "studio_message") {
      // The studio's reply goes to the client, not the artist.
      const m = lastMessage("studio");
      if (!resendKey || !c.client?.email || !m) return new Response("not sent", { status: 200 });
      const ok = await sendStudioMessage(c, m.body, (Deno.env.get("SITE_URL") ?? "").replace(/\/$/, ""), resendKey,
        Deno.env.get("EMAIL_FROM") ?? Deno.env.get("FROM_EMAIL") ?? "The Crow's Quill <crowsquill@crowcore.uk>");
      return new Response(ok ? "sent" : "email failed", { status: 200 });
    }
    if (!to || !resendKey) {
      console.error("ARTIST_EMAIL or RESEND_API_KEY not set; alert not sent");
      return new Response("not configured", { status: 200 });
    }

    const site = (Deno.env.get("SITE_URL") ?? "").replace(/\/$/, "");
    const money = (v: unknown) => (v == null ? "—" : `$${v}`);
    const lastNote = [...(c.commission_notes ?? [])].sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
    const rows: [string, string][] = [
      ["Client", `${c.client?.name ?? "—"} (${c.client?.email ?? "—"})`],
      ["Book / series", c.client?.book_title ?? "—"],
      ["Commission", await describeCommission(admin, c)],
      ["Slot", c.slot?.slot_date ? niceDate(c.slot.slot_date) : "—"],
      [depositOnly ? "Deposit paid" : kind === "repeat_paid" ? "Paid in full" : "Estimate", money(depositOnly ? c.deposit_amount : c.total_price)],
    ];
    if (kind === "repeat_paid") {
      rows.splice(3, 0, ["Repeat of", c.repeat_of ? `Commission ${String(c.repeat_of).slice(0, 8).toUpperCase()}` : "—"]);
      rows.push(["Reference", String(c.id).slice(0, 8).toUpperCase()]);
      if (depositOnly) rows.push(["Balance due before delivery", money(Number(c.total_price ?? 0) - Number(c.deposit_amount ?? 0))]);
      if (c.brief) rows.push(["Brief", String(c.brief).slice(0, 1200)]);
    }
    if (kind === "client_note" && lastNote) rows.push(["Message", lastNote.note]);
    if (kind === "client_message") {
      const m = lastMessage("client");
      rows.push(["Reference", String(c.id).slice(0, 8).toUpperCase()]);
      if (m) rows.push(["Message", String(m.body).slice(0, 3000)]);
    }
    if (kind === "enquiry" && c.brief) rows.push(["Brief", String(c.brief).slice(0, 600)]);

    const html = emailLayout(`${title} — ${c.client?.name ?? ""}`.trim(), `
      <h2 class="cq-serif" style="margin:0 0 18px;font-family:${SERIF};font-size:30px;font-weight:500;line-height:1.15;color:#f4efe6">${gl(esc(title))}</h2>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse">${rows.map(([k, v]) =>
        `<tr><td valign="top" style="padding:12px 14px 10px 0;font-family:${CAPS};font-size:11px;font-weight:600;letter-spacing:0.1em;text-transform:uppercase;color:#c9a05f;white-space:nowrap;vertical-align:top">${esc(k)}</td><td style="padding:10px 0;font-family:${SANS};font-size:15px;line-height:1.55;color:#f4efe6">${gl(esc(v))}</td></tr>${emailRule()}`).join("")}</table>
      ${site ? `<div style="padding-top:26px">${emailButton(`${site}/admin/?c=${commission_id}`, kind === "client_message" ? "Reply in the studio dashboard" : "Open the studio dashboard")}</div>` : ""}`);

    const send = (from: string) => fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${resendKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from, to, subject: `${title} — ${c.client?.name ?? ""}`.trim(), html }),
    });
    const configured = Deno.env.get("EMAIL_FROM") ?? Deno.env.get("FROM_EMAIL") ?? "The Crow's Quill <crowsquill@crowcore.uk>";
    let r = await send(configured);
    // Until a domain is verified Resend only allows its own test sender
    if (!r.ok && configured !== "onboarding@resend.dev") r = await send("The Crow's Quill <onboarding@resend.dev>");
    if (!r.ok) console.error("Resend failed", r.status, (await r.text()).slice(0, 300));
    if (kind === "repeat_paid" && c.client?.email) await sendRepeatConfirmation(c, site, resendKey, configured, money);
    return new Response(r.ok ? "sent" : "email failed", { status: 200 });
  } catch (e) {
    console.error(e);
    return new Response("error", { status: 500 });
  }
});

// Client's confirmation for a repeat order: deposit paid, booked, no review step.
// Friendly values for the emails instead of raw codes: "half1" with a pet reads
// "Half body, 1 character + Small pet / familiar", and "2027-03-03" reads "Wed 3 March 2027".
// deno-lint-ignore no-explicit-any
async function describeCommission(admin: any, c: any, withExtras = true): Promise<string> {
  if (!c.commission_type) return "—";
  try {
    const [{ data: type }, { data: ex }] = await Promise.all([
      admin.from("commission_types").select("label").eq("id", c.commission_type).maybeSingle(),
      withExtras && (c.extras ?? []).length ? admin.from("extras").select("id, label, sort_order").order("sort_order") : { data: [] },
    ]);
    const label = type?.label ? String(type.label).replace(/\s+[—–-]\s+/g, ", ") : String(c.commission_type);
    // deno-lint-ignore no-explicit-any
    const extras = (ex ?? []).filter((e: any) => (c.extras ?? []).includes(e.id)).map((e: any) => e.label);
    return [label, ...extras].join(" + ");
  } catch (_) {
    return String(c.commission_type);
  }
}

function niceDate(iso: string) {
  const d = new Date(`${String(iso).slice(0, 10)}T12:00:00Z`);
  if (isNaN(d.getTime())) return String(iso);
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  return `${days[d.getUTCDay()]} ${d.getUTCDate()} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

// deno-lint-ignore no-explicit-any
async function sendRepeatConfirmation(c: any, site: string, resendKey: string, from: string, money: (v: unknown) => string) {
  try {
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const what = await describeCommission(admin, c);
    const start = c.slot?.slot_date
      ? new Date(`${c.slot.slot_date}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })
      : "To be confirmed";
    const rows: [string, string][] = [
      ["Commission", what],
      ["Book / series", c.client?.book_title ?? "—"],
      ["Start date", start],
      ["Deposit paid", money(c.deposit_amount)],
      ["Balance due before delivery", money(Number(c.total_price ?? 0) - Number(c.deposit_amount ?? 0))],
      ["Reference", String(c.id).slice(0, 8).toUpperCase()],
    ];
    const track = site ? `${site}/site/track.html?cid=${c.id}&email=${encodeURIComponent(String(c.client.email).trim())}` : "";
    const subject = "Your commission is booked — The Crow's Quill";
    const html = emailLayout(subject, `
      <p style="${KICKER}">Booking confirmed</p>
      <h2 class="cq-serif" style="margin:0 0 18px;font-family:${SERIF};font-size:30px;font-weight:500;line-height:1.15;color:#f4efe6">${gl("Your repeat commission is booked")}</h2>
      <p style="${P}">${gl(`Hi ${esc(String(c.client?.name ?? "there").split(" ")[0] || "there")},`)}</p>
      <p style="${P}">${gl("Thank you, your deposit has been received and your new piece is confirmed. It's the same commission and price as last time, so there's nothing more to approve. The remaining balance is due before the final artwork is delivered. Work starts from your brief on your start date, and you'll see the sketch for approval before the final artwork.")}</p>
      ${emailPanelStart("4px 0 24px")}<tr><td style="padding:6px 18px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse">${rows.map(([k, v], i) =>
        `<tr><td valign="top" style="padding:12px 14px 10px 0;font-family:${CAPS};font-size:11px;font-weight:600;letter-spacing:0.1em;text-transform:uppercase;color:#c9a05f;white-space:nowrap;vertical-align:top">${esc(k)}</td><td style="padding:10px 0;font-family:${SANS};font-size:15px;line-height:1.55;color:#f4efe6">${gl(esc(v))}</td></tr>${i < rows.length - 1 ? emailRule() : ""}`).join("")}</table></td></tr>${EMAIL_PANEL_END}
      ${track ? emailButton(track, "View your commission") : ""}
      <p style="${P}">${gl("You can follow progress, send messages and add reference images from My Commissions in your account at any time.")}</p>
      ${emailSignature("Thank you,")}`);
    const send = (f: string) => fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${resendKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: f, to: c.client.email, reply_to: "crowsquill@crowcore.uk", subject, html }),
    });
    let r = await send(from);
    if (!r.ok && from !== "onboarding@resend.dev") r = await send("The Crow's Quill <onboarding@resend.dev>");
    if (!r.ok) console.error("Resend (client confirmation) failed", r.status, (await r.text()).slice(0, 300));
  } catch (e) {
    console.error("Repeat confirmation email error", e);
  }
}

// Client's copy of a message the studio posted in the commission's thread (My Commissions).
// deno-lint-ignore no-explicit-any
async function sendStudioMessage(c: any, body: string, site: string, resendKey: string, from: string) {
  try {
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const type = await describeCommission(admin, c, false);
    const ref = String(c.id).slice(0, 8).toUpperCase();
    const link = site ? `${site}/site/account/?c=${c.id}#messages` : "";
    const subject = "New message about your commission — The Crow's Quill";
    const paras = String(body).slice(0, 5000).split(/\n{2,}/).map((t) => `<p style="margin:0 0 12px;font-family:${SANS};font-size:16px;line-height:1.65;color:#f4efe6">${gl(esc(t).replace(/\n/g, "<br>"))}</p>`).join("");
    const html = emailLayout(subject, `
      <p style="${KICKER}">New message</p>
      <h2 class="cq-serif" style="margin:0 0 18px;font-family:${SERIF};font-size:30px;font-weight:500;line-height:1.15;color:#f4efe6">${gl("A message from the studio")}</h2>
      <p style="${P}">${gl(`Hi ${esc(String(c.client?.name ?? "there").split(" ")[0] || "there")},`)}</p>
      <p style="${P}">${gl(`There's a new message about your ${esc(type || "commission")} (ref ${ref}):`)}</p>
      ${emailPanelStart("4px 0 24px")}<tr><td style="padding:18px 20px 8px">${paras}</td></tr>${EMAIL_PANEL_END}
      ${link ? emailButton(link, "Reply in My Commissions") : ""}
      <p style="${P}">${gl("Your messages, progress updates and files for this piece are all in one place in My Commissions.")}</p>
      ${emailSignature("Thank you,")}`);
    const send = (f: string) => fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${resendKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: f, to: c.client.email, reply_to: "crowsquill@crowcore.uk", subject, html }),
    });
    let r = await send(from);
    if (!r.ok && from !== "onboarding@resend.dev") r = await send("The Crow's Quill <onboarding@resend.dev>");
    if (!r.ok) console.error("Resend (studio message) failed", r.status, (await r.text()).slice(0, 300));
    return r.ok;
  } catch (e) {
    console.error("Studio message email error", e);
    return false;
  }
}

// ---- Email look: matches crows-quill.vercel.app (ink background, gold accents,
// Cormorant Garamond / Cinzel / Inter with email-safe fallbacks). Table layout and
// inline CSS so it holds up in Gmail, Apple Mail, Outlook and on phones; the only
// image is the site logo, by absolute URL. Presentation only.
const LOGO_URL = "https://lmirdgsprusjygneyhqa.supabase.co/storage/v1/object/public/email-assets/crows-quill-logo-email.png"; // logo on its own dark plate, visible on light or dark
const BG_INK = "https://lmirdgsprusjygneyhqa.supabase.co/storage/v1/object/public/email-assets/bg-ink.png"; // solid #0e0c15 tile
const BG_CARD = "https://lmirdgsprusjygneyhqa.supabase.co/storage/v1/object/public/email-assets/bg-card.png"; // solid #1a1628 tile
const SANS = "Inter,-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif";
const SERIF = "'Cormorant Garamond',Georgia,'Times New Roman',serif";
const CAPS = "Cinzel,Georgia,'Times New Roman',serif";
const P = `margin:0 0 16px;font-family:${SANS};font-size:16px;line-height:1.65;color:#cdc4d9`;
const STRONG = "color:#f4efe6;font-weight:600";
const KICKER = `margin:0 0 6px;font-family:${CAPS};font-size:12px;font-weight:600;letter-spacing:0.12em;text-transform:uppercase;color:#c9a05f`;

function emailLayout(title: string, inner: string) {
  const t = title.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]!));
  return `<!doctype html>
<html lang="en" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>${t}</title>
<!--[if mso]><noscript><xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml></noscript><style>body,table,td,p,a,span,div{font-family:Arial,Helvetica,sans-serif!important}.cq-serif{font-family:Georgia,'Times New Roman',serif!important}</style><![endif]-->
<style>
u + .body .cq-gs{display:block;background:#000;mix-blend-mode:screen}
u + .body .cq-gd{display:block;background:#000;mix-blend-mode:difference}
u + .body .cq-gi{display:inline-block}
</style>
<!--[if !mso]><!--><link href="https://fonts.googleapis.com/css2?family=Cinzel:wght@600&family=Cormorant+Garamond:ital,wght@0,500;0,600;1,500&family=Inter:wght@400;600&display=swap" rel="stylesheet"><!--<![endif]-->
<style>
:root{color-scheme:light dark;supported-color-schemes:light dark}
body{margin:0;padding:0;width:100%!important;background-color:#0e0c15}
a{color:#c9a05f}
@media (max-width:620px){.cq-outer{padding:12px 6px!important}.cq-pad{padding-left:22px!important;padding-right:22px!important}}
</style>
</head>
<body class="body" style="margin:0;padding:0;background-color:#0e0c15" bgcolor="#0e0c15">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#0e0c15" style="${bgLock("#0e0c15", BG_INK)}">
<tr><td align="center" class="cq-outer" style="padding:32px 12px;${bgLock("#0e0c15", BG_INK)}">
<!--[if mso]><table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px">
<tr><td bgcolor="#40342f" style="padding:1px;border-radius:14px;${bgLock("#40342f")}">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#1a1628" style="border-radius:13px;${bgLock("#1a1628", BG_CARD)}">
<tr><td align="center" style="padding:20px 24px 0"><img src="${LOGO_URL}" width="156" height="124" alt="The Crow's Quill" style="display:block;border:0;outline:none;width:156px;height:auto;font-family:${SERIF};font-size:24px;color:#c9a05f"></td></tr>
<tr><td align="center" style="padding:20px 0 0"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td width="56" height="1" bgcolor="#8a6b3c" style="width:56px;height:1px;line-height:1px;font-size:1px;${bgLock("#8a6b3c")}">&nbsp;</td></tr></table></td></tr>
<tr><td class="cq-pad" style="padding:28px 40px 36px;font-family:${SANS};font-size:16px;line-height:1.65;color:#cdc4d9">
${inner}
</td></tr>
</table>
</td></tr>
</table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr>
</table>
</body>
</html>`;
}

// Gmail's apps (iOS/Android) in dark mode invert every colour they can rewrite: the ink
// background turns pale and light text turns dark. They leave background *images* alone,
// so each dark surface also gets a solid-colour image (a gradient, plus a hosted tile in
// case the gradient is dropped). bgcolor/background-color stay as the fallback everywhere else.
function bgLock(hex: string, tile = "") {
  return `background-color:${hex};${tile ? `background-image:url(${tile});` : ""}background-image:linear-gradient(${hex},${hex})`;
}

// Light text on those locked dark surfaces would be turned dark by Gmail. gl() wraps it in
// two spans that only Gmail styles (u + .body): in dark mode a difference blend flips the
// inverted text back to light and a screen blend drops the helper backgrounds; in light
// mode and every other client the result is the original colour. Gold text is left out
// (a difference blend would turn it blue); Gmail only darkens it slightly.
// In Gmail both spans are boxes (block, or inline-block for text that shares its line):
// as plain inline spans their backgrounds did not line up and the white helper background
// showed as a bar above and below every line of text.
function gl(html: string, inline = false) {
  return `<span class="cq-gs${inline ? " cq-gi" : ""}"><span class="cq-gd">${html}</span></span>`;
}

// 1px rule as its own row with a locked colour (Gmail would invert a CSS border).
function emailRule(cols = 2) {
  return `<tr><td colspan="${cols}" height="1" bgcolor="#302b3d" style="height:1px;line-height:1px;font-size:1px;${bgLock("#302b3d")}">&nbsp;</td></tr>`;
}

// Panel with a 1px #40342f outline, built from two locked backgrounds instead of a border.
function emailPanelStart(margin: string) {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:${margin}"><tr><td bgcolor="#40342f" style="padding:1px;border-radius:8px;${bgLock("#40342f")}"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#221d33" style="border-radius:7px;${bgLock("#221d33")}">`;
}
const EMAIL_PANEL_END = `</table></td></tr></table>`;

// Flat gold (no gradient image) on purpose: if Gmail's dark mode turns the label light it
// also deepens the gold, so the button stays readable.
function emailButton(href: string, label: string) {
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 24px"><tr><td align="center" bgcolor="#c9a05f" style="border-radius:4px;background-color:#c9a05f;mso-padding-alt:15px 30px"><a href="${href}" style="display:inline-block;padding:15px 30px;font-family:${SANS};font-size:15px;font-weight:600;line-height:18px;color:#0e0c15;text-decoration:none;border-radius:4px">${label}</a></td></tr></table>`;
}

function emailLinkPanel(href: string) {
  return `${emailPanelStart("0 0 20px")}<tr><td style="padding:14px 18px;font-family:${SANS};font-size:14px;line-height:1.5;word-break:break-all"><a href="${href}" style="color:#c9a05f;text-decoration:underline">${href}</a></td></tr>${EMAIL_PANEL_END}`;
}

function emailSignature(lead = "") {
  return `<p style="margin:8px 0 0;font-family:${SANS};font-size:16px;line-height:1.65;color:#cdc4d9">${lead ? `${gl(lead, true)}<br>` : ""}<span class="cq-serif" style="font-family:${SERIF};font-size:22px;line-height:1.4;color:#f4efe6">${gl("The Crow's", true)} <em style="font-style:italic;color:#c9a05f">Quill</em></span></p>`;
}

function esc(s: string) {
  return String(s).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]!));
}
