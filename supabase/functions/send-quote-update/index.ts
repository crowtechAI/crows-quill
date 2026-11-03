// Emails the client their confirmed price, what changed from the original estimate, and why.
// Admin only (verify_jwt = true). Always returns the plain-text message too, so it can be
// copied and sent by hand if email isn't available.
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  try {
    const siteUrl = (Deno.env.get("SITE_URL") ?? req.headers.get("origin") ?? "").replace(/\/$/, "");
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    // verify_jwt alone isn't enough (the public anon key is a valid JWT): require the studio admin.
    const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    const { data: userData } = await admin.auth.getUser(token);
    const callerId = userData?.user?.id;
    const { data: isAdmin } = callerId
      ? await admin.from("studio_admins").select("user_id").eq("user_id", callerId).maybeSingle()
      : { data: null };
    if (!isAdmin) return json({ error: "Only the studio account can send quote updates." }, 403);

    const { commission_id } = await req.json();
    if (!commission_id) return json({ error: "commission_id required" }, 400);

    const { data: c, error } = await admin.from("commissions")
      .select("*, client:clients(*), quotes(*)").eq("id", commission_id).single();
    if (error || !c) return json({ error: "Commission not found" }, 404);
    const q = [...(c.quotes ?? [])].sort((a, b) => String(b.adjusted_at ?? b.sent_at).localeCompare(String(a.adjusted_at ?? a.sent_at)))[0];
    if (!q?.adjusted_at) return json({ error: "This quote has not been adjusted yet" }, 400);

    const m = (v: unknown) => `$${Number(v)}`;
    const first = String(c.client?.name ?? "there").split(" ")[0];
    const items: { label: string; amount: number }[] = q.line_items ?? [];
    const deposit = Number(c.deposit_amount ?? 0);
    const total = Number(q.total);
    const portal = siteUrl && c.client?.email
      ? `${siteUrl}/site/track.html?cid=${c.id}&email=${encodeURIComponent(c.client.email)}` : "";

    const dueLine = c.deposit_paid
      ? `Your deposit of ${m(deposit)} has already been received; the remaining balance is ${m(total - deposit)}.`
      : `Your deposit (50%) is ${m(deposit)}, with the remaining ${m(total - deposit)} due before final delivery.`;
    const text = [
      `Hi ${first},`, "",
      `I've reviewed your brief${c.client?.book_title ? ` for ${c.client.book_title}` : ""} and confirmed the final price for your commission.`, "",
      `Original estimate: ${m(q.original_total ?? total)}`,
      `Confirmed price: ${m(total)}`, "",
      "Breakdown:", ...items.map((i) => `  - ${i.label}: ${Number(i.amount) < 0 ? "-" : ""}$${Math.abs(Number(i.amount))}`), "",
      "Why it changed:", String(q.adjustment_reason ?? ""), "",
      dueLine, "",
      ...(portal ? [`You can view everything here: ${portal}`, ""] : []),
      "If you have any questions or would like to talk it through, just reply to this email.", "",
      "The Crow's Quill",
    ].join("\n");

    const html = emailLayout("Your commission price is confirmed — The Crow's Quill", `
      <p style="${P}">Hi ${esc(first)},</p>
      <p style="${P}">I've reviewed your brief${c.client?.book_title ? ` for <strong style="${STRONG}">${esc(c.client.book_title)}</strong>` : ""} and confirmed the final price for your commission.</p>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#221d33" style="background-color:#221d33;border:1px solid #40342f;border-radius:8px;margin:4px 0 20px">
        <tr><td style="padding:16px 20px 4px;font-family:${SANS};font-size:15px;color:#a49cb2">Original estimate:</td><td align="right" style="padding:16px 20px 4px;font-family:${SANS};font-size:15px;font-weight:600;color:#f4efe6;white-space:nowrap">${m(q.original_total ?? total)}</td></tr>
        <tr><td style="padding:4px 20px 16px;font-family:${SANS};font-size:15px;color:#a49cb2">Confirmed price:</td><td align="right" class="cq-serif" style="padding:4px 20px 16px;font-family:${SERIF};font-size:30px;line-height:1.1;font-weight:600;color:#c9a05f;white-space:nowrap">${m(total)}</td></tr>
      </table>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;margin:0 0 24px">${items.map((i) =>
        `<tr><td style="padding:9px 12px 9px 0;border-bottom:1px solid #302b3d;font-family:${SANS};font-size:15px;color:#cdc4d9">${esc(i.label)}</td><td align="right" style="padding:9px 0;border-bottom:1px solid #302b3d;font-family:${SANS};font-size:15px;color:#f4efe6;white-space:nowrap">${Number(i.amount) < 0 ? "-" : ""}$${Math.abs(Number(i.amount))}</td></tr>`).join("")}</table>
      <p style="${KICKER}">Why it changed</p>
      <p style="${P}">${esc(q.adjustment_reason ?? "").replace(/\n/g, "<br>")}</p>
      <p style="${P}">${esc(dueLine)}</p>
      ${portal ? emailButton(portal, "View your commission") : ""}
      <p style="${P}">If you have any questions or would like to talk it through, just reply to this email.</p>
      ${emailSignature()}`);

    const resendKey = Deno.env.get("RESEND_API_KEY");
    if (!resendKey || !c.client?.email) {
      return json({ emailed: false, emailError: !resendKey ? "RESEND_API_KEY not set" : "Client has no email", message: text });
    }
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${resendKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: Deno.env.get("EMAIL_FROM") ?? Deno.env.get("FROM_EMAIL") ?? "studio@crowsquill.art",
        to: c.client.email, subject: "Your commission price is confirmed — The Crow's Quill", html, text,
      }),
    });
    if (!r.ok) {
      const body = (await r.text()).slice(0, 300);
      console.error("Resend failed", r.status, body);
      return json({ emailed: false, emailError: `Resend ${r.status}: ${body}`, message: text });
    }
    return json({ emailed: true, message: text });
  } catch (err) {
    console.error(err);
    return json({ error: err instanceof Error ? err.message : String(err) }, 500);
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

function esc(s: unknown) {
  return String(s ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]!));
}
function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
}
