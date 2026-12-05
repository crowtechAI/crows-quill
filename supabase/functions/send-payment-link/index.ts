// Creates a Stripe Checkout link for the outstanding deposit or balance on a
// commission, emails it to the client (if RESEND_API_KEY is set), and marks
// it as sent. Called by the studio dashboard — requires an authenticated
// (artist) session; see supabase/config.toml [functions.send-payment-link].
import { createClient } from "npm:@supabase/supabase-js@2";
import Stripe from "npm:stripe@17";

// The dashboard calls this from the browser, so the CORS preflight (OPTIONS)
// must succeed and every response must carry these headers.
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    // Secrets are read per request so a missing one gives a readable error
    // instead of crashing the function at boot.
    const stripeKey = Deno.env.get("STRIPE_SECRET_KEY");
    if (!stripeKey) return json({ error: "STRIPE_SECRET_KEY is not set on the function" }, 500);

    // SITE_URL if set, otherwise the origin the admin page is served from.
    const siteUrl = (Deno.env.get("SITE_URL") ?? req.headers.get("origin") ?? "https://crows-quill.vercel.app").replace(/\/$/, "");
    if (!siteUrl) return json({ error: "SITE_URL is not set and the request had no Origin header" }, 500);

    const currency = (Deno.env.get("CURRENCY") ?? "usd").toLowerCase();
    const stripe = new Stripe(stripeKey, { apiVersion: "2024-06-20" });
    const admin = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    // Real admin-only enforcement: verify_jwt=true only checks that *some*
    // validly-signed JWT was sent, and the public anon key is itself a valid
    // JWT — so that setting alone does NOT stop a client from calling this.
    // Explicitly check the caller is the studio admin.
    const authHeader = req.headers.get("Authorization") ?? "";
    const token = authHeader.replace(/^Bearer\s+/i, "");
    const { data: userData } = await admin.auth.getUser(token);
    const callerId = userData?.user?.id;
    const { data: isAdmin } = callerId
      ? await admin.from("studio_admins").select("user_id").eq("user_id", callerId).maybeSingle()
      : { data: null };
    if (!isAdmin) {
      return json({ error: "Only the studio account can send payment links." }, 403);
    }

    const { commission_id, return_url, cancel_url, skip_email } = await req.json();
    if (!commission_id) return json({ error: "commission_id required" }, 400);

    const { data: c, error } = await admin
      .from("commissions")
      .select("*, client:clients(*)")
      .eq("id", commission_id)
      .single();
    if (error || !c) return json({ error: "Commission not found" }, 404);

    const payingBalance = c.deposit_paid && !c.balance_paid;
    const amount = payingBalance ? (c.total_price - c.deposit_amount) : c.deposit_amount;
    const label = payingBalance ? "Balance payment" : "Deposit";
    if (!amount || amount <= 0) {
      return json({ error: `No ${label.toLowerCase()} amount set on this commission` }, 400);
    }

    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      customer_email: c.client?.email || undefined,
      line_items: [{
        price_data: {
          currency,
          unit_amount: Math.round(amount * 100),
          product_data: { name: `The Crow's Quill — ${label}` },
        },
        quantity: 1,
      }],
      // Shown under the Pay button on Stripe's page.
      custom_text: { submit: { message: "Questions about your commission or this payment? Email crowsquill@crowcore.uk" } },
      metadata: { commission_id: c.id, payment_kind: payingBalance ? "balance" : "deposit" },
      success_url: return_url || `${siteUrl}/site/?paid=1`,
      cancel_url: cancel_url || `${siteUrl}/site/?cancelled=1`,
    });

    await admin.from("commissions").update({
      stripe_checkout_session_id: session.id,
      deposit_link_sent_at: new Date().toISOString(),
    }).eq("id", commission_id);

    if (skip_email) {
      return json({ url: session.url, emailed: false });
    }

    // Email is best-effort: if it fails the link is still returned (paymentUrl)
    // so the artist can copy it and send it manually.
    const resendKey = Deno.env.get("RESEND_API_KEY");
    if (!resendKey || !c.client?.email) {
      return json({ url: session.url, emailed: false });
    }
    try {
      const r = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${resendKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          from: Deno.env.get("EMAIL_FROM") ?? Deno.env.get("FROM_EMAIL") ?? "The Crow's Quill <crowsquill@crowcore.uk>",
          reply_to: "crowsquill@crowcore.uk",
          to: c.client.email,
          subject: `The Crow's Quill — ${label} link`,
          html: emailLayout(`The Crow's Quill — ${label} link`, `<p style="${P}">${gl(`Hi ${escapeHtml(c.client.name ?? "there")},`)}</p><p style="${P}">${gl(`Here's your secure ${label.toLowerCase()} link:`)}</p>${emailLinkPanel(String(session.url))}`),
        }),
      });
      if (!r.ok) {
        const text = (await r.text()).slice(0, 300);
        console.error("Resend failed", r.status, text);
        return json({ error: "Email failed", details: { message: `Resend ${r.status}: ${text}` }, paymentUrl: session.url }, 502);
      }
    } catch (e) {
      console.error("Resend request error", e);
      return json({ error: "Email failed", details: { message: String(e) }, paymentUrl: session.url }, 502);
    }

    return json({ url: session.url, emailed: true });
  } catch (err) {
    console.error(err);
    return json({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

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

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]!));
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}
