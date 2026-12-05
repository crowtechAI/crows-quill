// Repeat orders for signed-in returning clients: re-order the same type of commission as one
// they've had before (any past commission whose price was agreed, see reorder_candidates) at
// the previously agreed price, sign the agreement and pay the 50% deposit (plus any Rush fee
// in full) on Stripe straight away, with no studio review. The remaining 50% is due before
// final delivery and is collected through the usual balance link. The booking is confirmed by
// stripe-webhook. When the client has several
// commissions of the same type and options, the newest one sets the price.
//
//   action "preview"  {from, character?}                      -> what is being repeated and its price
//   action "quote"    {from, slot_id, rush, book_title, brief, character_id?}
//                                                             -> creates the booking (awaiting payment) + quote
// character / character_id: one of the client's saved characters ("My characters"). It only adds
// the character to the brief and links it to the new booking; the price rules are unchanged.
//   action "checkout" {quote_id, signer}                      -> signs the agreement, returns a Stripe Checkout URL
//   action "cancel"   {commission_id}                         -> client backed out of Stripe: release the date
//
// The client's email always comes from their session, never from the request, and every
// price is worked out in the database from the stored previous commission
// (repeat_order_price), never taken from the browser.
import { createClient } from "npm:@supabase/supabase-js@2";
import Stripe from "npm:stripe@17";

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
const isUuid = (v: unknown) => /^[0-9a-f-]{36}$/i.test(String(v ?? ""));
const ref = (id: string) => id.slice(0, 8).toUpperCase();

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const b = await req.json();
    const action = String(b.action ?? "");
    const s = String(b.session ?? "");
    if (!/^[A-Za-z0-9_-]{20,100}$/.test(s)) return json({ error: "expired" }, 401);
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

    const { data: sess } = await admin.from("portal_tokens").select("email, expires_at")
      .eq("token_hash", await sha256(s)).eq("kind", "session").maybeSingle();
    if (!sess || new Date(sess.expires_at) < new Date()) return json({ error: "expired" }, 401);
    const email = String(sess.email).trim().toLowerCase();
    const savedCharacter = async (id: unknown) => {
      if (!isUuid(id)) return null;
      const { data } = await admin.from("client_characters").select("id, email, name, description").eq("id", id).is("archived_at", null).maybeSingle();
      return data && String(data.email).trim().toLowerCase() === email ? { id: data.id, name: data.name, description: data.description ?? "" } : null;
    };

    if (action === "preview") {
      if (!isUuid(b.from)) return json({ error: "Invalid commission." }, 400);
      const { data, error } = await admin.rpc("repeat_order_price", { p_source: b.from, p_email: email });
      if (error) throw error;
      const r = Array.isArray(data) ? data[0] : data;
      if (!r) return json({ error: "That commission can't be repeated automatically. Please use the booking form instead." }, 400);
      const { data: ex } = await admin.from("extras").select("id, label, sort_order").order("sort_order");
      const extras = (ex ?? []).filter((e) => (r.extras ?? []).includes(e.id)).map((e) => e.label);
      const character = b.character ? await savedCharacter(b.character) : null;
      return json({
        character,
        repeat: {
          sourceId: r.source_id, sourceRef: ref(r.source_id),
          typeId: r.commission_type, typeLabel: r.type_label, extras,
          bookTitle: r.book_title, price: Number(r.price),
          rushAmount: Number(r.rush_amount), rushPercent: Number(r.rush_percent), rushLabel: r.rush_label,
        },
      });
    }

    if (action === "quote") {
      if (!isUuid(b.from)) return json({ error: "Invalid commission." }, 400);
      if (!isUuid(b.slot_id)) return json({ error: "Please choose a start date." }, 400);
      const brief = String(b.brief ?? "").trim();
      if (brief.length < 10) return json({ error: "Please describe the new piece." }, 400);
      const { data: acct } = await admin.from("client_accounts").select("client_ref").eq("email", email).maybeSingle();
      // The commission the price comes from (the newest of this type for this client).
      const { data: src } = await admin.rpc("repeat_order_price", { p_source: b.from, p_email: email });
      const srcRow = Array.isArray(src) ? src[0] : src;
      if (!srcRow) return json({ error: "That commission can't be repeated automatically. Please use the booking form instead." }, 400);
      const character = b.character_id ? await savedCharacter(b.character_id) : null;
      if (b.character_id && !character) return json({ error: "That character couldn't be found. Please pick it again from My characters." }, 400);
      const header = `Repeat order of commission ${ref(String(srcRow.source_id))}, booked from the client account` +
        `${acct?.client_ref ? ` (Client ID ${acct.client_ref})` : ""}. Same commission at the previously agreed price, deposit paid online \u2014 no quote review needed.` +
        `${character ? ` Featuring the client's saved character ${character.name} (refs in My characters).` : ""}`;
      const { data, error } = await admin.rpc("create_repeat_order", {
        p_email: email,
        p_source: b.from,
        p_slot_id: b.slot_id,
        p_book_title: b.book_title ? String(b.book_title).slice(0, 200) : null,
        p_brief: `${header}\n\n${brief.slice(0, 20000)}`,
        p_rush: !!b.rush,
        // Spend the credit on this account towards this repeat, up to half the project
        // price. The database works out how much can be used and writes the ledger row.
        // (The $10 new-author discount never applies here: repeats are existing clients.)
        p_redeem_credit: b.redeem_credit === true,
      });
      if (error) return json({ error: error.message }, 400);
      const quote = Array.isArray(data) ? data[0] : data;
      if (!quote) return json({ error: "No quote was returned. Please try again." }, 500);
      if (character && quote.commission_id) {
        const { error: linkErr } = await admin.from("commission_characters").insert({ commission_id: quote.commission_id, character_id: character.id });
        if (linkErr) console.error("character link", linkErr);
      }
      return json({ quote });
    }

    if (action === "checkout") {
      if (!isUuid(b.quote_id)) return json({ error: "Invalid quote." }, 400);
      const signer = String(b.signer ?? "").trim().slice(0, 200);
      if (signer.length < 2) return json({ error: "Please type your full name to sign." }, 400);
      const stripeKey = Deno.env.get("STRIPE_SECRET_KEY");
      if (!stripeKey) return json({ error: "Online payment isn't available right now. Please contact the studio." }, 500);

      const { data, error } = await admin.rpc("sign_repeat_order", { p_quote_id: b.quote_id, p_email: email, p_signer: signer });
      if (error) return json({ error: error.message }, 400);
      const row = Array.isArray(data) ? data[0] : data;
      const commissionId = String(row.commission_id);
      // Charge the deposit only (50% of the project price, plus any Rush fee in full).
      // The balance is collected later through the usual balance link; confirm_repeat_order
      // (via the webhook) verifies this amount against the stored deposit.
      const deposit = Number(row.deposit);

      const siteUrl = (Deno.env.get("SITE_URL") ?? req.headers.get("origin") ?? "https://crows-quill.vercel.app").replace(/\/$/, "");
      const currency = (Deno.env.get("CURRENCY") ?? "usd").toLowerCase();
      const stripe = new Stripe(stripeKey, { apiVersion: "2024-06-20" });
      let session: Stripe.Checkout.Session;
      try {
        session = await stripe.checkout.sessions.create({
        mode: "payment",
        customer_email: email,
        // Cards (incl. Apple Pay / Google Pay) settle instantly, so the booking is confirmed
        // the moment Checkout completes; delayed bank methods would leave it in limbo.
        payment_method_types: ["card"],
        line_items: [{
          price_data: {
            currency,
            unit_amount: Math.round(deposit * 100),
            product_data: { name: `The Crow's Quill \u2014 Repeat commission (deposit)` },
          },
          quantity: 1,
        }],
        // Shown under the Pay button on Stripe's page.
        custom_text: { submit: { message: "Questions about your commission or this payment? Email crowsquill@crowcore.uk" } },
        metadata: { commission_id: commissionId, payment_kind: "repeat" },
        expires_at: Math.floor(Date.now() / 1000) + 31 * 60,
        success_url: `${siteUrl}/site/account/?repeat=paid&ref=${commissionId}`,
        cancel_url: `${siteUrl}/site/account/?repeat=cancelled&ref=${commissionId}`,
      });
      } catch (e) {
        console.error("Stripe checkout failed", e);
        await admin.rpc("cancel_repeat_checkout", { p_commission_id: commissionId, p_email: email });
        return json({ error: "We couldn't open the payment page. Nothing was charged — please try again in a moment." }, 502);
      }
      await admin.from("commissions").update({ stripe_checkout_session_id: session.id }).eq("id", commissionId);
      return json({ url: session.url, commission_id: commissionId });
    }

    if (action === "cancel") {
      if (!isUuid(b.commission_id)) return json({ error: "Invalid booking." }, 400);
      // Close the Stripe page first so it can't be paid after the date is released.
      const { data: c } = await admin.from("commissions").select("stripe_checkout_session_id, status, repeat_of")
        .eq("id", b.commission_id).maybeSingle();
      if (!c || !c.repeat_of || c.status !== "awaiting_payment") return json({ released: false });
      const stripeKey = Deno.env.get("STRIPE_SECRET_KEY");
      if (c.stripe_checkout_session_id && stripeKey) {
        const stripe = new Stripe(stripeKey, { apiVersion: "2024-06-20" });
        try {
          await stripe.checkout.sessions.expire(c.stripe_checkout_session_id);
        } catch (_e) {
          const live = await stripe.checkout.sessions.retrieve(c.stripe_checkout_session_id).catch(() => null);
          if (!live || live.status === "complete") return json({ released: false });
        }
      }
      const { data, error } = await admin.rpc("cancel_repeat_checkout", { p_commission_id: b.commission_id, p_email: email });
      if (error) throw error;
      if (data) {
        // Reference files the client attached on the booking form go with the released booking.
        const bucket = admin.storage.from("commission-files");
        const { data: files } = await bucket.list(String(b.commission_id), { limit: 100 });
        const paths = (files ?? []).map((f: { name: string }) => `${b.commission_id}/${f.name}`);
        if (paths.length) { const { error: rmErr } = await bucket.remove(paths); if (rmErr) console.error("ref cleanup", rmErr); }
      }
      return json({ released: !!data });
    }

    return json({ error: "Unknown action" }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: "Something went wrong. Please try again." }, 500);
  }
});
