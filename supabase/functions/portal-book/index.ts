// Books a new piece for a signed-in returning client. The name and email come from their account
// (never from the request), so they can't book "as" someone else. Pricing, capacity and spam
// protection are all done by the same create_commission_and_quote function the public form uses.
// A friend's referral code and the client's own referral credit are passed through to that
// function too: the code takes $10 off a first commission, the credit is spent up to half
// the project price. The database checks the code and the first-commission rule, and its
// errors are returned as-is so the form can show them.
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

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const b = await req.json();
    const s = String(b.session ?? "");
    if (!/^[A-Za-z0-9_-]{20,100}$/.test(s)) return json({ error: "expired" }, 401);
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

    const { data: sess } = await admin.from("portal_tokens").select("email, expires_at")
      .eq("token_hash", await sha256(s)).eq("kind", "session").maybeSingle();
    if (!sess || new Date(sess.expires_at) < new Date()) return json({ error: "expired" }, 401);
    const email = String(sess.email).trim().toLowerCase();

    const { data: rows } = await admin.from("clients").select("id, name, email, created_at")
      .ilike("email", email.replace(/[\\%_]/g, (m) => "\\" + m)).order("created_at", { ascending: false });
    const clients = (rows ?? []).filter((c) => String(c.email).trim().toLowerCase() === email);
    if (!clients.length) return json({ error: "We couldn't find your account details." }, 400);

    const { count } = await admin.from("commissions").select("id", { count: "exact", head: true })
      .in("client_id", clients.map((c) => c.id)).gte("created_at", new Date(Date.now() - 864e5).toISOString());
    if ((count ?? 0) >= 6) return json({ error: "You've reached today's booking limit. Please contact the studio directly." }, 429);

    const typeId = String(b.commission_type_id ?? "");
    if (!typeId) return json({ error: "Please choose what you'd like commissioned." }, 400);
    const slotId = b.slot_id ? String(b.slot_id) : null;
    if (slotId && !/^[0-9a-f-]{36}$/i.test(slotId)) return json({ error: "Invalid start date." }, 400);
    const extras = Array.isArray(b.extra_ids) ? b.extra_ids.map(String).slice(0, 20) : [];
    // A friend's referral code, if they gave one, and whether to spend the credit on
    // this account towards this booking. The database validates both.
    const referralCode = b.referral_code ? String(b.referral_code).trim().slice(0, 20) : null;
    const redeemCredit = b.redeem_credit === true;

    const { data: acct } = await admin.from("client_accounts").select("client_ref").eq("email", email).maybeSingle();
    const header = `Returning client \u2014 booked from their client account${acct?.client_ref ? ` (Client ID ${acct.client_ref})` : ""}.`;
    const brief = [header, b.brief ? String(b.brief).slice(0, 20000) : ""].filter(Boolean).join("\n\n");

    const { data, error } = await admin.rpc("create_commission_and_quote", {
      p_slot_id: slotId,
      p_author_name: clients[0].name,
      p_author_email: email,
      p_book_title: b.book_title ? String(b.book_title).slice(0, 200) : null,
      p_commission_type_id: typeId,
      p_brief: brief,
      p_extra_ids: extras,
      p_hp: "",
      p_referral_code: referralCode,
      p_redeem_credit: redeemCredit,
    });
    if (error) return json({ error: error.message }, 400);
    const quote = Array.isArray(data) ? data[0] : data;
    if (!quote) return json({ error: "No quote was returned. Please try again." }, 500);
    return json({ quote });
  } catch (e) {
    console.error(e);
    return json({ error: "Something went wrong. Please try again." }, 500);
  }
});
