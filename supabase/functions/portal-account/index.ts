// Returning-client account data. Every call needs a valid session from portal-auth.
//   action "profile"  -> name, email, client ID and previous book titles (for the quick booking form)
//   action "list"     -> the above plus every commission booked under that email
//                        (repeatPrice/repeatFrom are set on commissions that can be re-ordered at the
//                         previously agreed price, never in the studio view;
//                         framing, characters, extras, subject and images are there so the client can tell
//                         similar pieces apart at a glance; stage, due date, final files, unread messages,
//                         characters, licence and invoice lines drive the My Commissions dashboard)
//   action "pay_link" -> the open Stripe payment page for a deposit or balance the studio has sent, if it
//                        is still open (the same link as in the email), so "Your turn" can link straight to it
//   action "receipts" -> paid Stripe payments for the client's commissions, with Stripe's receipt links
//   action "referral" -> my referral code (my own code if I picked one, else my Client ID),
//                        my referral credit balance, and who I've referred, with each referral's status
//   action "set-referral-code" -> pick my own referral code (or send an empty code to go back to my Client ID)
// Only commissions whose client email exactly matches the signed-in email are ever returned.
import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const enc = new TextEncoder();
async function sha256(s: string) {
  const d = await crypto.subtle.digest("SHA-256", enc.encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });
const norm = (s: unknown) => String(s ?? "").trim().toLowerCase();
const isUuid = (s: unknown) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(s ?? ""));
// Plain-language problem for a referral_code_check result ("ok" means the code is fine).
function referralCodeProblem(result: string): string | null {
  if (result === "length") return "That code needs to be between 3 and 20 characters.";
  if (result === "characters") return "Please use letters, numbers and hyphens only for your code.";
  if (result === "reserved") return "Sorry, that word is reserved — please pick something else.";
  if (result === "taken") return "That code is already taken — please try another one.";
  return null;
}
const BUCKET = "commission-files";
const IMAGE_RE = /\.(jpe?g|png|gif|webp|avif|bmp)$/i;
const DAY = 86400000;
// One line that says who or what the piece shows, taken from the brief
// ("Character details: ..." on the full form, "Description: ..." on the quick form).
function subjectOf(brief: unknown) {
  const m = String(brief ?? "").match(/^(?:Character details|Description):[ \t]*(.+)$/im);
  let t = (m?.[1] ?? "").trim().replace(/\s+/g, " ");
  if (!t) return null;
  if (t.length > 120) t = t.slice(0, 117).replace(/[\s,;:.\-]+\S*$/, "") + "…";
  return t;
}
// "Fixed deadline: Yes - required by 2026-12-01" on the full booking form.
function deadlineOf(brief: unknown) {
  const m = String(brief ?? "").match(/^Fixed deadline:\s*Yes\s*-\s*required by\s*(\d{4}-\d{2}-\d{2})/im);
  return m ? m[1] : null;
}
// Stage on the client's tracker: Booked -> Sketch -> Colour -> Final -> Delivered.
// The studio can set Sketch / Colour / Final in admin; otherwise it is worked out from the status
// and the words in the progress updates.
// The tracker stage. A stage the studio set in admin always wins. Otherwise only the newest update that
// names a stage counts (older updates never pull it forward), and "sketch" is checked first, so a sketch
// update that mentions what comes next ("before I move on to colour") still reads as Sketch.
function stageFromText(text: string): string | null {
  const t = String(text ?? "")
    // a colour or final update that refers back to the sketch is not a sketch update
    .replace(/\b(approved|agreed|signed[- ]off|based on|from|per|following)\s+(the\s+|your\s+|our\s+)?sketch\w*/gi, " ")
    .replace(/\bsketch\w*\s+(was\s+|is\s+|has been\s+)?(approved|signed off|agreed)/gi, " ");
  if (/\bsketch/i.test(t)) return "sketch";
  if (/\bfinal\b|finishing|finished/i.test(t)) return "final";
  if (/colou?r|flats|render|paint/i.test(t)) return "colour";
  return null;
}
function stageOf(status: string, workStage: string | null, messages: string[]) {
  if (status === "delivered") return "delivered";
  if (status === "in_progress") {
    if (workStage) return workStage;
    // messages are newest first
    for (const m of messages) { const s = stageFromText(m); if (s) return s; }
    return "sketch";
  }
  if (status === "accepted") return workStage ?? "booked";
  return null;
}
function fileName(path: string) {
  return path.split("/").pop()!.replace(/^\d{10,}-/, "");
}

// Studio view: a signed-in studio admin (admin page) can open a client's My Commissions exactly as
// the client sees it, read-only, by sending its own sign-in token and the client's email (as_email).
// deno-lint-ignore no-explicit-any
async function studioEmail(req: Request, admin: any, asEmail: unknown) {
  const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const target = norm(asEmail);
  if (!jwt || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(target)) return null;
  const { data } = await admin.auth.getUser(jwt);
  if (!data?.user) return null;
  const { data: a } = await admin.from("studio_admins").select("user_id").eq("user_id", data.user.id).maybeSingle();
  return a ? target : null;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const body = await req.json();
    const { session, action } = body;
    const s = String(session ?? "");
    if (!["profile", "list", "pay_link", "receipts", "referral", "set-referral-code"].includes(action)) return json({ error: "Unknown action" }, 400);
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const studioView = body.as_email ? await studioEmail(req, admin, body.as_email) : null;
    if (body.as_email && !studioView) return json({ error: "Studio sign-in needed." }, 403);
    if (!studioView && !/^[A-Za-z0-9_-]{20,100}$/.test(s)) return json({ error: "expired" }, 401);

    let email: string;
    if (studioView) email = studioView;
    else {
      const { data: sess } = await admin.from("portal_tokens").select("email, expires_at")
        .eq("token_hash", await sha256(s)).eq("kind", "session").maybeSingle();
      if (!sess || new Date(sess.expires_at) < new Date()) return json({ error: "expired" }, 401);
      email = norm(sess.email);
    }

    const [{ data: rows }, { data: acct }] = await Promise.all([
      admin.from("clients").select("id, name, email, book_title, created_at")
        .ilike("email", email.replace(/[\\%_]/g, (m) => "\\" + m)).order("created_at", { ascending: false }),
      admin.from("client_accounts").select("client_ref, created_at").eq("email", email).maybeSingle(),
    ]);
    const clients = (rows ?? []).filter((c) => norm(c.email) === email);
    const name = String(clients[0]?.name ?? "");
    const books = [...new Set(clients.map((c) => String(c.book_title ?? "").trim()).filter(Boolean))];
    const profile = { email, name, firstName: name.split(" ")[0] || "there", clientRef: acct?.client_ref ?? null, memberSince: acct?.created_at ?? null, studioView: !!studioView };
    if (action === "profile") return json({ profile, books });

    // Referrals (migration applied on the live project). client_accounts.referral_code;
    // public.referrals (referrer_client_account_id, referee_email, code_used,
    // commission_id, status pending/credited/void, referee_discount_cents,
    // referrer_credit_cents, created_at); public.referral_credit_balance(p_account_id)
    // returns the balance in cents. Past referrals are stored by the referrer's
    // account id, so changing the code never breaks them. The referral tables have
    // RLS on with no policies, so these reads go through the service-role client.
    if (action === "referral" || action === "set-referral-code") {
      const { data: myAcct } = await admin.from("client_accounts")
        .select("id, client_ref, referral_code").eq("email", email).maybeSingle();
      if (action === "referral") {
        const code = myAcct?.referral_code ? String(myAcct.referral_code) : (myAcct?.client_ref ?? null);
        const isCustom = !!myAcct?.referral_code;
        let creditBalance = 0;
        let history: unknown[] = [];
        if (myAcct?.id) {
          const { data: balanceCents } = await admin.rpc("referral_credit_balance", { p_account_id: myAcct.id });
          creditBalance = Math.round(Number(balanceCents ?? 0)) / 100;
          const { data: refs } = await admin.from("referrals")
            .select("referee_email, code_used, commission_id, status, referee_discount_cents, referrer_credit_cents, created_at")
            .eq("referrer_client_account_id", myAcct.id).order("created_at", { ascending: false });
          history = (refs ?? []).map((r) => ({
            refereeEmail: r.referee_email ?? null,
            codeUsed: r.code_used ?? null,
            commissionId: r.commission_id ?? null,
            status: r.status ?? "pending",
            refereeDiscount: Number(r.referee_discount_cents ?? 0) / 100,
            referrerCredit: Number(r.referrer_credit_cents ?? 0) / 100,
            createdAt: r.created_at ?? null,
          }));
        }
        return json({ referral: { code, isCustom, creditBalance, history } });
      }
      // set-referral-code: the studio's read-only view of a client's account can't change their code.
      if (studioView) return json({ error: "Please sign in as the client to change their code." }, 403);
      if (!myAcct?.id) return json({ error: "We couldn't find your account details." }, 400);
      const rawCode = String(body.code ?? "").trim();
      if (!rawCode) {
        // Empty code: clear the custom code so the Client ID is the code again.
        const { error: clearErr } = await admin.from("client_accounts").update({ referral_code: null }).eq("id", myAcct.id);
        if (clearErr) return json({ error: "Something went wrong. Please try again." }, 500);
        return json({ referral: { code: myAcct.client_ref ?? null, isCustom: false } });
      }
      const code = rawCode.toLowerCase();
      if (!/[A-Za-z0-9]/.test(code)) return json({ error: "Please include at least one letter or number in your code." }, 400);
      // The database is the authority on whether a code can be used (length,
      // characters, reserved words, already taken by another client's code or ID).
      const { data: check, error: checkErr } = await admin.rpc("referral_code_check", { p_code: code, p_account_id: myAcct.id });
      if (checkErr) return json({ error: "Something went wrong. Please try again." }, 500);
      const problem = referralCodeProblem(String(check ?? ""));
      if (problem) return json({ error: problem }, 400);
      const { error: setErr } = await admin.from("client_accounts").update({ referral_code: code }).eq("id", myAcct.id);
      if (setErr) {
        if (setErr.code === "23505") return json({ error: "That code is already taken — please try another one." }, 400);
        return json({ error: "Something went wrong. Please try again." }, 500);
      }
      return json({ referral: { code, isCustom: true } });
    }

    const clientIds = clients.map((c) => c.id);
    const stripeKey = Deno.env.get("STRIPE_SECRET_KEY");
    const stripeGet = async (path: string) => {
      const r = await fetch("https://api.stripe.com/v1/" + path, { headers: { Authorization: `Bearer ${stripeKey}` } });
      if (!r.ok) throw new Error(`Stripe ${r.status}: ${(await r.text()).slice(0, 200)}`);
      return await r.json();
    };

    if (action === "pay_link") {
      if (!isUuid(body.commission_id)) return json({ error: "Invalid commission." }, 400);
      if (!clientIds.length) return json({ url: null });
      const { data: c } = await admin.from("commissions")
        .select("id, status, deposit_paid, balance_paid, stripe_checkout_session_id")
        .eq("id", body.commission_id).in("client_id", clientIds).maybeSingle();
      if (!c) return json({ error: "Commission not found." }, 404);
      const kind = !c.deposit_paid ? "deposit" : !c.balance_paid ? "balance" : null;
      if (!kind || !c.stripe_checkout_session_id || !stripeKey || !["accepted", "in_progress", "delivered"].includes(c.status)) return json({ url: null });
      try {
        const sess = await stripeGet(`checkout/sessions/${encodeURIComponent(c.stripe_checkout_session_id)}`);
        const ok = sess.status === "open" && sess.payment_status !== "paid" && sess.metadata?.commission_id === c.id && sess.metadata?.payment_kind === kind;
        return json({ url: ok ? sess.url : null, kind });
      } catch (e) {
        console.error("pay_link", e);
        return json({ url: null, kind });
      }
    }

    if (action === "receipts") {
      if (!clientIds.length || !stripeKey) return json({ receipts: [] });
      const { data: mine } = await admin.from("commissions").select("id").in("client_id", clientIds);
      const ids = new Set((mine ?? []).map((c) => c.id));
      const emails = [...new Set([email, ...clients.map((c) => String(c.email ?? "").trim())])].slice(0, 5);
      const seen = new Set<string>();
      const receipts: unknown[] = [];
      for (const em of emails) {
        try {
          const list = await stripeGet(`checkout/sessions?limit=100&customer_details[email]=${encodeURIComponent(em)}&expand[]=data.payment_intent.latest_charge`);
          for (const ss of list.data ?? []) {
            const cid = ss.metadata?.commission_id;
            if (seen.has(ss.id) || !ids.has(cid) || ss.payment_status !== "paid") continue;
            seen.add(ss.id);
            const charge = ss.payment_intent?.latest_charge;
            receipts.push({
              commissionId: cid,
              kind: ss.metadata?.payment_kind ?? "payment",
              amount: Number(ss.amount_total ?? 0) / 100,
              currency: String(ss.currency ?? "usd").toUpperCase(),
              paidAt: new Date(Number(charge?.created ?? ss.created) * 1000).toISOString(),
              receiptUrl: typeof charge?.receipt_url === "string" ? charge.receipt_url : null,
              card: charge?.payment_method_details?.card ? `${String(charge.payment_method_details.card.brand ?? "card").replace(/^./, (m: string) => m.toUpperCase())} ending ${charge.payment_method_details.card.last4}` : null,
            });
          }
        } catch (e) {
          console.error("receipts", e);
          return json({ receipts, error: "Stripe receipts are unavailable right now." });
        }
      }
      return json({ receipts });
    }

    const byClient = new Map(clients.map((c) => [c.id, c]));
    const [{ data: comms }, { data: types }, { data: extrasList }, { data: repeatable }] = await Promise.all([
      clientIds.length
        ? admin.from("commissions")
            .select("id, client_id, status, repeat_of, commission_type, extras, brief, total_price, is_estimate, deposit_amount, deposit_paid, balance_paid, deposit_link_sent_at, licence_type, work_stage, created_at, slot:slots(slot_date), quotes(line_items, total, adjusted_at, sent_at), contracts(signed_at, agreed), updates:commission_updates(created_at, file_paths, message)")
            .in("client_id", clientIds).order("created_at", { ascending: false })
        : Promise.resolve({ data: [] }),
      admin.from("commission_types").select("id, label, category"),
      admin.from("extras").select("id, label, sort_order").order("sort_order"),
      // Commissions the client can re-order at the previously agreed price (worked out in the
      // database). Never in the studio's read-only view: the studio must not see or follow the link.
      studioView ? Promise.resolve({ data: [] }) : admin.rpc("repeatable_commissions", { p_email: email }),
    ]);
    // deno-lint-ignore no-explicit-any
    const visible = (comms ?? []).filter((c: any) => c.status !== "awaiting_payment");
    const ids = visible.map((c: { id: string }) => c.id);
    const [{ data: files }, { data: msgs }, { data: notes }, { data: links }, { data: reqs }] = ids.length
      ? await Promise.all([
          admin.from("commission_files").select("commission_id, file_path, file_type, uploaded_by, created_at").in("commission_id", ids),
          admin.from("commission_messages").select("commission_id, sender, body, created_at, read_at").in("commission_id", ids),
          admin.from("commission_notes").select("commission_id, created_by, created_at").in("commission_id", ids),
          admin.from("commission_characters").select("commission_id, character:client_characters(id, name, archived_at)").in("commission_id", ids),
          admin.from("commission_requests").select("commission_id, kind, state, note, updated_by, updated_at").in("commission_id", ids),
        ])
      : [{ data: [] }, { data: [] }, { data: [] }, { data: [] }, { data: [] }];
    const overrides = new Map<string, { kind: string; state: string; note: string | null; updated_by: string; updated_at: string }[]>();
    for (const r of reqs ?? []) {
      if (!overrides.has(r.commission_id)) overrides.set(r.commission_id, []);
      overrides.get(r.commission_id)!.push(r);
    }

    // commission id -> { from: the commission the reorder uses (newest of its type), price }
    const repeatable_ = new Map((repeatable ?? []).map((r: { commission_id: string; source_id: string; price: number }) =>
      [r.commission_id, { from: r.source_id, price: Number(r.price) }]));
    const label = new Map((types ?? []).map((t) => [t.id, t.label]));
    const category = new Map((types ?? []).map((t) => [t.id, t.category]));
    const extraLabel = new Map((extrasList ?? []).map((e) => [e.id, e.label]));
    const extraOrder = new Map((extrasList ?? []).map((e, i) => [e.id, i]));

    // Thumbnails: the latest few progress images per commission, as short-lived signed links.
    // Only files inside the commission's own folder are ever signed (same rule as get-portal-updates).
    // deno-lint-ignore no-explicit-any
    const imagePaths = new Map<string, { path: string; at: string }[]>();
    for (const c of visible as any[]) {
      const ups = [...(c.updates ?? [])].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
      const list: { path: string; at: string }[] = [];
      for (const u of ups) for (const p of [...(u.file_paths ?? [])].reverse()) {
        if (list.length < 6 && typeof p === "string" && p.startsWith(`${c.id}/`) && IMAGE_RE.test(p)) list.push({ path: p, at: u.created_at });
      }
      if (list.length) imagePaths.set(c.id, list);
    }
    // Final files the studio uploaded in admin (type "final delivery"): shown in the gallery with a download button.
    const finals = new Map<string, { path: string; at: string }[]>();
    const lastClient = new Map<string, string>();
    const refsCount = new Map<string, number>();
    const bump = (m: Map<string, string>, id: string, at: string) => { if (!m.has(id) || String(m.get(id)) < at) m.set(id, at); };
    for (const f of files ?? []) {
      if (f.file_type === "final_delivery" && f.uploaded_by !== "client" && String(f.file_path).startsWith(`${f.commission_id}/`)) {
        if (!finals.has(f.commission_id)) finals.set(f.commission_id, []);
        finals.get(f.commission_id)!.push({ path: f.file_path, at: f.created_at });
      }
      if (f.uploaded_by === "client") {
        bump(lastClient, f.commission_id, f.created_at);
        refsCount.set(f.commission_id, (refsCount.get(f.commission_id) ?? 0) + 1);
      }
    }
    const unread = new Map<string, number>();
    const lastStudioMsg = new Map<string, string>();
    const lastStudioBody = new Map<string, string>();
    for (const m of msgs ?? []) {
      if (m.sender === "client") bump(lastClient, m.commission_id, m.created_at);
      else {
        if (!lastStudioMsg.has(m.commission_id) || String(lastStudioMsg.get(m.commission_id)) < m.created_at) lastStudioBody.set(m.commission_id, String(m.body ?? ""));
        bump(lastStudioMsg, m.commission_id, m.created_at);
        if (!m.read_at) unread.set(m.commission_id, (unread.get(m.commission_id) ?? 0) + 1);
      }
    }
    for (const n of notes ?? []) if (!["artist", "studio"].includes(String(n.created_by ?? ""))) bump(lastClient, n.commission_id, n.created_at);
    const chars = new Map<string, { id: string; name: string }[]>();
    // deno-lint-ignore no-explicit-any
    for (const l of (links ?? []) as any[]) {
      if (!l.character || l.character.archived_at) continue;
      if (!chars.has(l.commission_id)) chars.set(l.commission_id, []);
      chars.get(l.commission_id)!.push({ id: l.character.id, name: l.character.name });
    }

    const signed = new Map<string, string>();
    const download = new Map<string, string>();
    const allPaths = [...new Set([...imagePaths.values()].flat().map((x) => x.path).concat([...finals.values()].flat().filter((x) => IMAGE_RE.test(x.path)).map((x) => x.path)))];
    const finalPaths = [...finals.values()].flat().map((x) => x.path);
    await Promise.all([
      allPaths.length ? admin.storage.from(BUCKET).createSignedUrls(allPaths, 3600).then(({ data }) => { for (const u of data ?? []) if (u.signedUrl && u.path) signed.set(u.path, u.signedUrl); }) : null,
      finalPaths.length ? admin.storage.from(BUCKET).createSignedUrls(finalPaths, 3600, { download: true }).then(({ data }) => { for (const u of data ?? []) if (u.signedUrl && u.path) download.set(u.path, u.signedUrl); }) : null,
    ]);

    // Repeat orders still on the Stripe page are not bookings yet, so they are left out.
    // deno-lint-ignore no-explicit-any
    const commissions = visible.map((c: any) => {
      const updates = [...(c.updates ?? [])].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
      const ups = updates.map((u: { created_at: string }) => u.created_at);
      const adjusted = (c.quotes ?? []).some((q: { adjusted_at: string | null }) => !!q.adjusted_at);
      const quote = [...(c.quotes ?? [])].sort((a, b) => String(b.sent_at ?? "").localeCompare(String(a.sent_at ?? "")))[0];
      const contract = (c.contracts ?? []).find((k: { agreed: boolean }) => k.agreed);
      const owner = byClient.get(c.client_id);
      const total = Number(c.total_price ?? 0), deposit = Number(c.deposit_amount ?? 0);
      const startDate = c.slot?.slot_date ?? null;
      const deadline = deadlineOf(c.brief);
      const estimate = startDate ? new Date(new Date(startDate + "T12:00:00Z").getTime() + 35 * DAY).toISOString().slice(0, 10) : null;
      const stage = stageOf(c.status, c.work_stage ?? null, updates.map((u: { message: string | null }) => String(u.message ?? "")));
      const latest = updates[0];
      const lastStudioAt = [latest?.created_at, lastStudioMsg.get(c.id)].filter(Boolean).sort().pop() ?? null;
      // What the studio last said: the newest progress update or message, as a short line.
      const msgAt = lastStudioMsg.get(c.id);
      const lastStudio = !lastStudioAt ? null : (msgAt && (!latest || msgAt > latest.created_at))
        ? { kind: "message", at: msgAt, text: String(lastStudioBody.get(c.id) ?? "").replace(/\s+/g, " ").trim().slice(0, 140) }
        : { kind: "update", at: latest.created_at, text: String(latest.message ?? "").replace(/^\[[^\]]*\]\s*/, "").replace(/\s+/g, " ").trim().slice(0, 140) };
      const extraIds: string[] = Array.isArray(c.extras) ? c.extras : [];
      const lastClientAt = lastClient.get(c.id) ?? null;
      const active = ["accepted", "in_progress"].includes(c.status);
      const unreadCount = unread.get(c.id) ?? 0;
      // "Your turn": what the automatic rule says for each item, then the studio's override from admin.
      const auto: Record<string, boolean> = {
        deposit_due: c.status === "accepted" && !c.deposit_paid && !!c.deposit_link_sent_at && !(!!c.is_estimate && !adjusted),
        balance_due: !!c.deposit_paid && !c.balance_paid && c.status === "delivered",
        refs_needed: active && !!c.repeat_of && !(refsCount.get(c.id) ?? 0),
        sketch_review: stage === "sketch" && c.status === "in_progress" && !!latest && stageFromText(String(latest.message ?? "")) === "sketch" && !(lastClientAt && lastClientAt > latest.created_at),
        reply_needed: unreadCount > 0,
        custom: false,
      };
      const closed = ["cancelled", "declined"].includes(c.status);
      const turn = Object.keys(auto).map((kind) => {
        const o = (overrides.get(c.id) ?? []).find((r) => r.kind === kind);
        // An item the client has done (approved, uploaded, replied, marked done) only closes what was
        // switched on. It never turns the automatic rule off, so the next sketch or reply brings it back.
        const clientDone = !!o && o.state === "cleared" && o.updated_by === "client";
        let show = o && !clientDone ? o.state === "open" : auto[kind];
        // Some items can never apply, whatever the setting: nothing to pay once paid, nothing on closed pieces.
        if (kind === "deposit_due" && c.deposit_paid) show = false;
        if (kind === "balance_due" && (c.balance_paid || !c.deposit_paid)) show = false;
        if (kind === "refs_needed" && !(active || c.status === "quoted" || c.status === "enquiry")) show = false;
        if (closed) show = false;
        return { kind, show, auto: auto[kind], override: o ? o.state : null, note: clientDone && show ? null : (o?.note ?? null), overrideBy: o?.updated_by ?? null, overrideAt: o?.updated_at ?? null };
      });
      return {
        id: c.id,
        status: c.status,
        typeLabel: label.get(c.commission_type) ?? "Commission",
        typeId: c.commission_type ?? null,
        category: category.get(c.commission_type) ?? null,
        // "Half body — 2 characters" -> framing "Half body", characters 2
        framing: String(label.get(c.commission_type) ?? "").split(" — ")[0] || null,
        characters: Number(String(label.get(c.commission_type) ?? "").match(/(\d+)\s+character/i)?.[1] ?? 0) || null,
        extras: extraIds
          .filter((id: string) => extraLabel.has(id))
          .sort((a: string, b: string) => (extraOrder.get(a) ?? 99) - (extraOrder.get(b) ?? 99))
          .map((id: string) => ({ id, label: extraLabel.get(id) })),
        subject: subjectOf(c.brief),
        images: (imagePaths.get(c.id) ?? []).filter((x) => signed.has(x.path)).map((x) => ({ url: signed.get(x.path), at: x.at })),
        bookTitle: owner?.book_title ?? null,
        createdAt: c.created_at,
        startDate,
        // Due date: the client's fixed deadline if they gave one, else the agreement's estimate (start + 5 weeks).
        dueDate: deadline ?? estimate,
        dueIsDeadline: !!deadline,
        stage,
        workStageSet: !!c.work_stage,
        latestUpdate: latest ? { at: latest.created_at, message: String(latest.message ?? "").slice(0, 400) } : null,
        lastStudioAt,
        lastStudio,
        lastClientAt,
        unreadMessages: unreadCount,
        turn,
        workStage: c.work_stage ?? null,
        refsUploaded: refsCount.get(c.id) ?? 0,
        canUpload: !["cancelled", "declined", "delivered"].includes(c.status),
        finals: (finals.get(c.id) ?? []).sort((a, b) => a.at.localeCompare(b.at)).filter((x) => download.has(x.path)).map((x) => ({
          name: fileName(x.path), at: x.at, download: download.get(x.path), url: signed.get(x.path) ?? null, isImage: IMAGE_RE.test(x.path),
        })),
        characterLinks: chars.get(c.id) ?? [],
        licence: { promotional: true, merch: extraIds.includes("merch"), type: c.licence_type ?? null },
        lineItems: Array.isArray(quote?.line_items) ? quote.line_items.map((li: { label: string; amount: number }) => ({ label: String(li.label ?? ""), amount: Number(li.amount ?? 0) })) : [],
        signedAt: contract?.signed_at ?? null,
        total, deposit, balance: Math.max(0, total - deposit),
        depositPaid: !!c.deposit_paid,
        balancePaid: !!c.balance_paid,
        paymentLinkSentAt: c.deposit_link_sent_at ?? null,
        priceUnconfirmed: !!c.is_estimate && !adjusted && !c.deposit_paid,
        isRepeat: !!c.repeat_of,
        // Ordering the same again is offered on every commission whose price was agreed (accepted
        // quote or signed agreement, price confirmed, not cancelled/declined). repeatFrom is the
        // commission the reorder uses: the newest one of the same type and options.
        repeatPrice: repeatable_.get(c.id)?.price ?? null,
        repeatFrom: repeatable_.get(c.id)?.from ?? null,
        updatesCount: ups.length,
        latestUpdateAt: ups[0] ?? null,
        // The same per-commission portal link the studio's emails use, so it keeps working.
        portalUrl: `/site/track.html?cid=${c.id}&email=${encodeURIComponent(String(owner?.email ?? email).trim())}`,
      };
    });
    return json({ profile, books, commissions });
  } catch (e) {
    console.error(e);
    return json({ error: "Something went wrong" }, 500);
  }
});
