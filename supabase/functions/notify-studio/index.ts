// Emails the artist when something needs attention (new enquiry, signed contract,
// client message or upload). Called by database triggers via pg_net, not by browsers,
// so it is protected by a shared secret instead of a user JWT (verify_jwt = false).
import { createClient } from "npm:@supabase/supabase-js@2";

const TITLES: Record<string, string> = {
  enquiry: "New commission enquiry",
  contract_signed: "Contract signed",
  client_note: "New message from a client",
  client_file: "A client uploaded a file",
};

Deno.serve(async (req) => {
  const secret = Deno.env.get("NOTIFY_SECRET");
  if (!secret || req.headers.get("x-notify-secret") !== secret) {
    return new Response("unauthorized", { status: 401 });
  }
  try {
    const { kind, commission_id } = await req.json();
    const title = TITLES[kind];
    if (!title || !commission_id) return new Response("bad request", { status: 400 });

    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const { data: c } = await admin
      .from("commissions")
      .select("*, client:clients(*), slot:slots(*), commission_notes(note, created_by, created_at)")
      .eq("id", commission_id).single();
    if (!c) return new Response("not found", { status: 404 });

    const to = Deno.env.get("ARTIST_EMAIL");
    const resendKey = Deno.env.get("RESEND_API_KEY");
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
      ["Commission", String(c.commission_type ?? "—")],
      ["Slot", c.slot?.slot_date ?? "—"],
      ["Estimate", money(c.total_price)],
    ];
    if (kind === "client_note" && lastNote) rows.push(["Message", lastNote.note]);
    if (kind === "enquiry" && c.brief) rows.push(["Brief", String(c.brief).slice(0, 600)]);

    const html = emailLayout(`${title} — ${c.client?.name ?? ""}`.trim(), `
      <h2 class="cq-serif" style="margin:0 0 18px;font-family:${SERIF};font-size:30px;font-weight:500;line-height:1.15;color:#f4efe6">${esc(title)}</h2>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse">${rows.map(([k, v]) =>
        `<tr><td valign="top" style="padding:12px 14px 10px 0;border-bottom:1px solid #302b3d;font-family:${CAPS};font-size:11px;font-weight:600;letter-spacing:0.1em;text-transform:uppercase;color:#c9a05f;white-space:nowrap;vertical-align:top">${esc(k)}</td><td style="padding:10px 0;border-bottom:1px solid #302b3d;font-family:${SANS};font-size:15px;line-height:1.55;color:#f4efe6">${esc(v)}</td></tr>`).join("")}</table>
      ${site ? `<div style="padding-top:26px">${emailButton(`${site}/admin/`, "Open the studio dashboard")}</div>` : ""}`);

    const send = (from: string) => fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${resendKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from, to, subject: `${title} — ${c.client?.name ?? ""}`.trim(), html }),
    });
    const configured = Deno.env.get("EMAIL_FROM") ?? Deno.env.get("FROM_EMAIL") ?? "studio@crowsquill.art";
    let r = await send(configured);
    // Until a domain is verified Resend only allows its own test sender
    if (!r.ok && configured !== "onboarding@resend.dev") r = await send("The Crow's Quill <onboarding@resend.dev>");
    if (!r.ok) console.error("Resend failed", r.status, (await r.text()).slice(0, 300));
    return new Response(r.ok ? "sent" : "email failed", { status: 200 });
  } catch (e) {
    console.error(e);
    return new Response("error", { status: 500 });
  }
});

// ---- Email look: matches crows-quill.vercel.app (ink background, gold accents,
// Cormorant Garamond / Cinzel / Inter with email-safe fallbacks). Table layout and
// inline CSS so it holds up in Gmail, Apple Mail, Outlook and on phones; the only
// image is the site logo, by absolute URL. Presentation only.
const LOGO_URL = "https://crows-quill.vercel.app/images/crows-quill-logo.png";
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
<!--[if !mso]><!--><link href="https://fonts.googleapis.com/css2?family=Cinzel:wght@600&family=Cormorant+Garamond:ital,wght@0,500;0,600;1,500&family=Inter:wght@400;600&display=swap" rel="stylesheet"><!--<![endif]-->
<style>
:root{color-scheme:light dark;supported-color-schemes:light dark}
body{margin:0;padding:0;width:100%!important;background-color:#0e0c15}
a{color:#c9a05f}
@media (max-width:620px){.cq-outer{padding:12px 6px!important}.cq-pad{padding-left:22px!important;padding-right:22px!important}}
</style>
</head>
<body style="margin:0;padding:0;background-color:#0e0c15" bgcolor="#0e0c15">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#0e0c15" style="background-color:#0e0c15">
<tr><td align="center" class="cq-outer" style="padding:32px 12px">
<!--[if mso]><table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#1a1628" style="max-width:600px;background-color:#1a1628;border:1px solid #40342f;border-radius:14px">
<tr><td align="center" style="padding:32px 24px 0"><img src="${LOGO_URL}" width="130" height="100" alt="The Crow's Quill" style="display:block;border:0;outline:none;width:130px;height:auto;font-family:${SERIF};font-size:24px;color:#f4efe6"></td></tr>
<tr><td align="center" style="padding:20px 0 0"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td width="56" height="1" bgcolor="#8a6b3c" style="width:56px;height:1px;line-height:1px;font-size:1px;background-color:#8a6b3c">&nbsp;</td></tr></table></td></tr>
<tr><td class="cq-pad" style="padding:28px 40px 36px;font-family:${SANS};font-size:16px;line-height:1.65;color:#cdc4d9">
${inner}
</td></tr>
</table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr>
</table>
</body>
</html>`;
}

function emailButton(href: string, label: string) {
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 24px"><tr><td align="center" bgcolor="#c9a05f" style="border-radius:4px;background-color:#c9a05f;background-image:linear-gradient(135deg,#b08a4e 0%,#c9a05f 100%);mso-padding-alt:15px 30px"><a href="${href}" style="display:inline-block;padding:15px 30px;font-family:${SANS};font-size:15px;font-weight:600;line-height:18px;color:#0e0c15;text-decoration:none;border-radius:4px">${label}</a></td></tr></table>`;
}

function emailLinkPanel(href: string) {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 20px"><tr><td bgcolor="#221d33" style="padding:14px 18px;background-color:#221d33;border:1px solid #40342f;border-radius:8px;font-family:${SANS};font-size:14px;line-height:1.5;word-break:break-all"><a href="${href}" style="color:#c9a05f;text-decoration:underline">${href}</a></td></tr></table>`;
}

function emailSignature(lead = "") {
  return `<p style="margin:8px 0 0;font-family:${SANS};font-size:16px;line-height:1.65;color:#cdc4d9">${lead ? `${lead}<br>` : ""}<span class="cq-serif" style="font-family:${SERIF};font-size:22px;line-height:1.4;color:#f4efe6">The Crow's <em style="font-style:italic;color:#c9a05f">Quill</em></span></p>`;
}

function esc(s: string) {
  return String(s).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]!));
}
