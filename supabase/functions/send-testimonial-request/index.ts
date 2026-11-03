// Emails a client their one-time testimonial link. Called by the studio
// dashboard ("Send for testimonial"). Checks the caller is the studio admin
// (verify_jwt alone would also let the public anon key through).
// Email is best-effort: if RESEND_API_KEY is missing or Resend fails, the link
// is still returned so the artist can copy it and send it manually.
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    const authHeader = req.headers.get("Authorization") ?? "";
    const asCaller = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      { global: { headers: { Authorization: authHeader } } },
    );
    // Must be a signed-in studio user (the anon key alone is not enough).
    const { data: userData } = await asCaller.auth.getUser();
    if (!userData?.user) return json({ error: "Sign in to the studio dashboard first" }, 401);
    // If the stricter is_studio_admin() helper exists, enforce it too.
    const { data: isAdmin, error: adminErr } = await asCaller.rpc("is_studio_admin");
    const helperMissing = adminErr && (adminErr.code === "PGRST202" || /could not find the function/i.test(adminErr.message ?? ""));
    if (!helperMissing && !isAdmin) return json({ error: "Studio admin access required" }, 403);

    // SITE_URL if set, otherwise the origin the admin page is served from.
    const siteUrl = (Deno.env.get("SITE_URL") ?? req.headers.get("origin") ?? "").replace(/\/$/, "");
    if (!siteUrl) return json({ error: "SITE_URL is not set and the request had no Origin header" }, 500);

    const admin = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    const { commission_id } = await req.json();
    if (!commission_id) return json({ error: "commission_id required" }, 400);

    const { data: c, error } = await admin
      .from("commissions")
      .select("id, client:clients(name, email, book_title)")
      .eq("id", commission_id)
      .single();
    if (error || !c) return json({ error: "Commission not found" }, 404);

    let { data: t } = await admin
      .from("testimonials").select("*").eq("commission_id", commission_id).maybeSingle();
    if (!t) {
      const ins = await admin.from("testimonials").insert({ commission_id }).select("*").single();
      if (ins.error) return json({ error: ins.error.message }, 500);
      t = ins.data;
    }
    if (t.submitted_at) return json({ error: "This client has already submitted a testimonial." }, 400);

    const url = `${siteUrl}/site/testimonial.html?t=${t.token}`;
    const client = (c as any).client;

    let emailed = false;
    let emailError: string | undefined;
    const resendKey = Deno.env.get("RESEND_API_KEY");
    if (resendKey && client?.email) {
      try {
        const book = client.book_title ? ` for ${escapeHtml(client.book_title)}` : "";
        const r = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: { Authorization: `Bearer ${resendKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            from: Deno.env.get("EMAIL_FROM") ?? Deno.env.get("FROM_EMAIL") ?? "studio@crowsquill.art",
            to: client.email,
            subject: "How did we do? A quick testimonial for The Crow's Quill",
            html: emailLayout("How did we do? A quick testimonial for The Crow's Quill",
              `<p style="${P}">Hi ${escapeHtml(client.name ?? "there")},</p>` +
              `<p style="${P}">Thank you so much for commissioning The Crow's Quill${book}. ` +
              `If you have a minute, I'd be so grateful for a star rating and a few words about your experience:</p>` +
              emailLinkPanel(url) +
              `<p style="${P}">It takes under a minute, and your words help other authors find the studio.</p>` +
              emailSignature("With thanks,")),
          }),
        });
        emailed = r.ok;
        if (!r.ok) emailError = `Resend ${r.status}: ${(await r.text()).slice(0, 200)}`;
      } catch (e) {
        emailError = String(e);
      }
    } else if (!resendKey) {
      emailError = "RESEND_API_KEY not set";
    }

    if (emailed) {
      await admin.from("testimonials").update({ emailed_at: new Date().toISOString() }).eq("id", t.id);
    }
    return json({ url, emailed, emailError });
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

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]!));
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
}
