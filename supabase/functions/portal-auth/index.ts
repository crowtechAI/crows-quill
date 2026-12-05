// Returning-client sign-in for The Crow's Quill (email + password, separate from Supabase Auth).
//   action "signin"        { email, password }  -> { session, profile }
//   action "request_link"  { email }            -> always { ok: true }; emails a one-time link to
//                                                  set (first visit) or reset the password, but only
//                                                  if we hold commissions for that email
//   action "set_password"  { token, password }  -> { session, profile }; the link works once
//   action "signout"       { session }          -> { ok: true }
// Responses never reveal whether an email belongs to a client. Only SHA-256 hashes of tokens and
// PBKDF2 hashes of passwords are stored. The emailed link points at a FIXED site address (never
// the request's Origin) and carries the token in the URL #fragment so it isn't logged; it is only
// used up by the POST from the page, so mail scanners that open links can't burn it.
import { createClient, SupabaseClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const LINK_MINUTES = 60, LINKS_PER_HOUR = 3, SESSION_DAYS = 30;
const MAX_FAILS = 8, LOCK_MINUTES = 15, PBKDF2_ITER = 120000, MIN_PASSWORD = 8;
const enc = new TextEncoder();

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
async function sha256(s: string) {
  const d = await crypto.subtle.digest("SHA-256", enc.encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function randomToken() {
  return b64(crypto.getRandomValues(new Uint8Array(32))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function pbkdf2(password: string, salt: Uint8Array, iter: number) {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: iter }, key, 256));
}
async function hashPassword(password: string) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `pbkdf2$${PBKDF2_ITER}$${b64(salt)}$${b64(await pbkdf2(password, salt, PBKDF2_ITER))}`;
}
async function checkPassword(password: string, stored: string) {
  const [alg, iter, salt, hash] = stored.split("$");
  if (alg !== "pbkdf2") return false;
  const got = await pbkdf2(password, unb64(salt), Number(iter));
  const want = unb64(hash);
  if (got.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < got.length; i++) diff |= got[i] ^ want[i];
  return diff === 0;
}
const normEmail = (raw: unknown) => String(raw ?? "").trim().toLowerCase();
const validEmail = (e: string) => e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);

// Every client row (one per booking) whose email matches exactly, newest first.
async function clientsFor(admin: SupabaseClient, email: string) {
  const { data } = await admin.from("clients").select("id, name, email, created_at")
    .ilike("email", email.replace(/[\\%_]/g, (m) => "\\" + m)).order("created_at", { ascending: false });
  return (data ?? []).filter((c) => normEmail(c.email) === email);
}
async function newSession(admin: SupabaseClient, email: string) {
  const session = randomToken();
  const { error } = await admin.from("portal_tokens").insert({
    email, token_hash: await sha256(session), kind: "session",
    expires_at: new Date(Date.now() + SESSION_DAYS * 864e5).toISOString(),
  });
  if (error) throw error;
  return session;
}
async function profileFor(admin: SupabaseClient, email: string) {
  const [clients, { data: acct }] = await Promise.all([
    clientsFor(admin, email),
    admin.from("client_accounts").select("client_ref").eq("email", email).maybeSingle(),
  ]);
  const name = String(clients[0]?.name ?? "");
  return { email, name, firstName: name.split(" ")[0] || "there", clientRef: acct?.client_ref ?? null };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const body = await req.json();
    const action = String(body.action ?? "");
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

    if (action === "signin") {
      const email = normEmail(body.email);
      const password = String(body.password ?? "");
      const wrong = { error: "That email and password don't match. First time here, or forgotten it? Use \u201cSet or reset my password\u201d below." };
      if (!validEmail(email) || !password || password.length > 200) return json(wrong, 401);
      const { data: acct } = await admin.from("client_accounts")
        .select("id, password_hash, failed_attempts, locked_until").eq("email", email).maybeSingle();
      if (!acct) { await hashPassword(password); return json(wrong, 401); } // same work either way
      if (acct.locked_until && new Date(acct.locked_until) > new Date()) {
        return json({ error: `Too many attempts. Please wait ${LOCK_MINUTES} minutes, or reset your password.` }, 429);
      }
      if (!(await checkPassword(password, acct.password_hash))) {
        const fails = (acct.failed_attempts ?? 0) + 1;
        await admin.from("client_accounts").update({
          failed_attempts: fails >= MAX_FAILS ? 0 : fails,
          locked_until: fails >= MAX_FAILS ? new Date(Date.now() + LOCK_MINUTES * 60e3).toISOString() : null,
        }).eq("id", acct.id);
        return json(wrong, 401);
      }
      await admin.from("client_accounts").update({ failed_attempts: 0, locked_until: null, last_login_at: new Date().toISOString() }).eq("id", acct.id);
      return json({ session: await newSession(admin, email), profile: await profileFor(admin, email) });
    }

    if (action === "request_link") {
      const email = normEmail(body.email);
      if (!validEmail(email)) return json({ error: "Please enter a valid email address." }, 400);
      const generic = { ok: true };
      await admin.from("portal_tokens").delete().lt("expires_at", new Date(Date.now() - 7 * 864e5).toISOString());
      const { count: recent } = await admin.from("portal_tokens").select("id", { count: "exact", head: true })
        .eq("email", email).eq("kind", "setup").gte("created_at", new Date(Date.now() - 3600e3).toISOString());
      if ((recent ?? 0) >= LINKS_PER_HOUR) return json(generic);

      const clients = await clientsFor(admin, email);
      if (!clients.length) return json(generic);
      const { count: n } = await admin.from("commissions").select("id", { count: "exact", head: true }).in("client_id", clients.map((c) => c.id));
      if (!n) return json(generic);
      const { data: acct } = await admin.from("client_accounts").select("id").eq("email", email).maybeSingle();
      const reset = !!acct;

      const token = randomToken();
      const { error: insErr } = await admin.from("portal_tokens").insert({
        email, token_hash: await sha256(token), kind: "setup",
        expires_at: new Date(Date.now() + LINK_MINUTES * 60e3).toISOString(),
      });
      if (insErr) { console.error(insErr); return json(generic); }

      const site = (Deno.env.get("SITE_URL") ?? "https://crows-quill.vercel.app").replace(/\/$/, "");
      const link = `${site}/site/account/#setup=${token}`;
      const first = String(clients[0].name ?? "there").split(" ")[0];
      const subject = reset ? "Reset your password — The Crow's Quill" : "Set up your client account — The Crow's Quill";
      const lead = reset
        ? "We got a request to reset the password for your client account."
        : "Your client account is ready to set up. Choose a password and you'll see all your commissions in one place, and you can book new pieces with a much shorter form.";
      const btn = reset ? "Choose a new password" : "Set my password";
      const text = [
        `Hi ${first},`, "", lead, "", `${btn}: ${link}`, "",
        `The link works once and expires in ${LINK_MINUTES} minutes. If you didn't ask for it, you can ignore this email and nothing will change.`, "",
        "The Crow's Quill",
      ].join("\n");
      const html = emailLayout(subject, `
        <p style="${KICKER}">Client account</p>
        <p style="${P}">${gl(`Hi ${esc(first)},`)}</p>
        <p style="${P}">${gl(esc(lead))}</p>
        ${emailButton(link, btn)}
        <p style="margin:0 0 8px;font-family:${SANS};font-size:13px;line-height:1.5;color:#8d859b">${gl("If the button doesn't work, copy this link into your browser:")}</p>
        ${emailLinkPanel(link)}
        <p style="margin:0 0 16px;font-family:${SANS};font-size:14px;line-height:1.6;color:#8d859b">${gl(`The link works once and expires in ${LINK_MINUTES} minutes. If you didn't ask for it, you can ignore this email and nothing will change.`)}</p>
        ${emailSignature()}`);
      const resendKey = Deno.env.get("RESEND_API_KEY");
      if (resendKey) {
        const r = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: { Authorization: `Bearer ${resendKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            from: Deno.env.get("EMAIL_FROM") ?? Deno.env.get("FROM_EMAIL") ?? "The Crow's Quill <crowsquill@crowcore.uk>",
            reply_to: "crowsquill@crowcore.uk",
            to: email, subject, html, text,
          }),
        });
        if (!r.ok) console.error("Resend failed", r.status, (await r.text()).slice(0, 200));
      } else console.error("RESEND_API_KEY not set; account email not sent");
      return json(generic);
    }

    if (action === "set_password") {
      const token = String(body.token ?? "");
      const password = String(body.password ?? "");
      if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) return json({ error: "This link isn't valid. Please request a new one." }, 400);
      if (password.length < MIN_PASSWORD || password.length > 200) return json({ error: `Please choose a password of at least ${MIN_PASSWORD} characters.` }, 400);
      // Atomic single use: only one caller can flip used_at from null.
      const { data: used } = await admin.from("portal_tokens")
        .update({ used_at: new Date().toISOString() })
        .eq("token_hash", await sha256(token)).eq("kind", "setup").is("used_at", null)
        .gt("expires_at", new Date().toISOString()).select("email").maybeSingle();
      if (!used) return json({ error: "This link has expired or was already used. Please request a new one." }, 400);
      const email = normEmail(used.email);
      const password_hash = await hashPassword(password);
      const { error } = await admin.from("client_accounts").upsert(
        { email, password_hash, failed_attempts: 0, locked_until: null, updated_at: new Date().toISOString(), last_login_at: new Date().toISOString() },
        { onConflict: "email" },
      );
      if (error) { console.error(error); return json({ error: "Something went wrong. Please try again." }, 500); }
      // A new password signs out every other device.
      await admin.from("portal_tokens").delete().eq("email", email).eq("kind", "session");
      return json({ session: await newSession(admin, email), profile: await profileFor(admin, email) });
    }

    if (action === "signout") {
      const s = String(body.session ?? "");
      if (/^[A-Za-z0-9_-]{20,100}$/.test(s)) await admin.from("portal_tokens").delete().eq("token_hash", await sha256(s)).eq("kind", "session");
      return json({ ok: true });
    }

    return json({ error: "Unknown action" }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: "Something went wrong. Please try again." }, 500);
  }
});

// ---- Email look: same as the site's other emails (ink background, gold accents,
// Cormorant Garamond / Cinzel / Inter with email-safe fallbacks, table layout, inline CSS).
const LOGO_URL = "https://lmirdgsprusjygneyhqa.supabase.co/storage/v1/object/public/email-assets/crows-quill-logo-email.png"; // logo on its own dark plate, visible on light or dark
const BG_INK = "https://lmirdgsprusjygneyhqa.supabase.co/storage/v1/object/public/email-assets/bg-ink.png"; // solid #0e0c15 tile
const BG_CARD = "https://lmirdgsprusjygneyhqa.supabase.co/storage/v1/object/public/email-assets/bg-card.png"; // solid #1a1628 tile
const SANS = "Inter,-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif";
const SERIF = "'Cormorant Garamond',Georgia,'Times New Roman',serif";
const CAPS = "Cinzel,Georgia,'Times New Roman',serif";
const P = `margin:0 0 16px;font-family:${SANS};font-size:16px;line-height:1.65;color:#cdc4d9`;
const KICKER = `margin:0 0 6px;font-family:${CAPS};font-size:12px;font-weight:600;letter-spacing:0.12em;text-transform:uppercase;color:#c9a05f`;

function emailLayout(title: string, inner: string) {
  const t = esc(title);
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
function esc(s: unknown) {
  return String(s ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]!));
}
