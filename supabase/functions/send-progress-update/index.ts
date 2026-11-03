// Emails a client to say the studio has posted a progress update on their commission.
// Admin only: verify_jwt alone isn't enough (the public anon key is a valid JWT), so the
// caller is checked against studio_admins. Always returns the plain-text message too.
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  try {
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

    const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    const { data: userData } = await admin.auth.getUser(token);
    const callerId = userData?.user?.id;
    const { data: isAdmin } = callerId
      ? await admin.from("studio_admins").select("user_id").eq("user_id", callerId).maybeSingle()
      : { data: null };
    if (!isAdmin) return json({ error: "Only the studio account can send updates." }, 403);

    const { update_id } = await req.json();
    if (!update_id) return json({ error: "update_id required" }, 400);

    const { data: u, error } = await admin.from("commission_updates")
      .select("id, message, file_paths, commission:commissions(id, client:clients(name, email, book_title))")
      .eq("id", update_id).single();
    if (error || !u) return json({ error: "Update not found" }, 404);

    // deno-lint-ignore no-explicit-any
    const c: any = u.commission;
    const client = c?.client;
    const siteUrl = (Deno.env.get("SITE_URL") ?? req.headers.get("origin") ?? "https://crows-quill.vercel.app").replace(/\/$/, "");
    const portal = client?.email
      ? `${siteUrl}/site/track.html?cid=${c.id}&email=${encodeURIComponent(client.email)}` : "";
    const first = String(client?.name ?? "there").split(" ")[0];
    const title = client?.book_title ? ` for ${client.book_title}` : "";
    const nFiles = (u.file_paths ?? []).length;
    const note = String(u.message ?? "").trim();

    const text = [
      `Hi ${first},`, "",
      `There's a new progress update on your commission${title}.`, "",
      ...(note ? [note, ""] : []),
      ...(nFiles ? [`${nFiles} ${nFiles === 1 ? "image/file is" : "images/files are"} waiting for you on your portal.`, ""] : []),
      ...(portal ? [`See it here: ${portal}`, ""] : []),
      "If you have any thoughts or changes, just reply to this email.", "",
      "The Crow's Quill",
    ].join("\n");

    const html = emailLayout("A new update on your commission — The Crow's Quill", `
      <p style="${P}">Hi ${esc(first)},</p>
      <p style="${P}">There's a new progress update on your commission${client?.book_title ? ` for <strong style="${STRONG}">${esc(client.book_title)}</strong>` : ""}.</p>
      ${note ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 20px"><tr><td bgcolor="#221d33" style="padding:14px 18px;background-color:#221d33;border-left:3px solid #c9a05f;border-radius:0 8px 8px 0;font-family:${SANS};font-size:16px;line-height:1.65;color:#f4efe6">${esc(note).replace(/\n/g, "<br>")}</td></tr></table>` : ""}
      ${nFiles ? `<p style="${P}">${nFiles} ${nFiles === 1 ? "image/file is" : "images/files are"} waiting for you on your portal.</p>` : ""}
      ${portal ? emailButton(portal, "View the update") : ""}
      <p style="${P}">If you have any thoughts or changes, just reply to this email.</p>
      ${emailSignature()}`);

    const resendKey = Deno.env.get("RESEND_API_KEY");
    if (!resendKey || !client?.email) {
      return json({ emailed: false, emailError: !resendKey ? "RESEND_API_KEY not set" : "Client has no email", message: text });
    }
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${resendKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: Deno.env.get("EMAIL_FROM") ?? Deno.env.get("FROM_EMAIL") ?? "studio@crowsquill.art",
        to: client.email, subject: "A new update on your commission — The Crow's Quill", html, text,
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
