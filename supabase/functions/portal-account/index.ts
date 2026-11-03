// Returning-client account data. Every call needs a valid session from portal-auth.
//   action "profile" -> name, email, client ID and previous book titles (for the quick booking form)
//   action "list"    -> the above plus every commission booked under that email
//                       (repeatPrice is set on paid commissions that can be re-ordered at the same price;
//                        framing, characters, extras, subject and images are there so the client can tell
//                        similar pieces apart at a glance)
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
const BUCKET = "commission-files";
const IMAGE_RE = /\.(jpe?g|png|gif|webp|avif|bmp)$/i;
// One line that says who or what the piece shows, taken from the brief
// ("Character details: ..." on the full form, "Description: ..." on the quick form).
function subjectOf(brief: unknown) {
  const m = String(brief ?? "").match(/^(?:Character details|Description):[ \t]*(.+)$/im);
  let t = (m?.[1] ?? "").trim().replace(/\s+/g, " ");
  if (!t) return null;
  if (t.length > 120) t = t.slice(0, 117).replace(/[\s,;:.\-]+\S*$/, "") + "…";
  return t;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const { session, action } = await req.json();
    const s = String(session ?? "");
    if (!/^[A-Za-z0-9_-]{20,100}$/.test(s)) return json({ error: "expired" }, 401);
    if (action !== "profile" && action !== "list") return json({ error: "Unknown action" }, 400);
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

    const { data: sess } = await admin.from("portal_tokens").select("email, expires_at")
      .eq("token_hash", await sha256(s)).eq("kind", "session").maybeSingle();
    if (!sess || new Date(sess.expires_at) < new Date()) return json({ error: "expired" }, 401);
    const email = norm(sess.email);

    const [{ data: rows }, { data: acct }] = await Promise.all([
      admin.from("clients").select("id, name, email, book_title, created_at")
        .ilike("email", email.replace(/[\\%_]/g, (m) => "\\" + m)).order("created_at", { ascending: false }),
      admin.from("client_accounts").select("client_ref, created_at").eq("email", email).maybeSingle(),
    ]);
    const clients = (rows ?? []).filter((c) => norm(c.email) === email);
    const name = String(clients[0]?.name ?? "");
    const books = [...new Set(clients.map((c) => String(c.book_title ?? "").trim()).filter(Boolean))];
    const profile = { email, name, firstName: name.split(" ")[0] || "there", clientRef: acct?.client_ref ?? null, memberSince: acct?.created_at ?? null };
    if (action === "profile") return json({ profile, books });

    const byClient = new Map(clients.map((c) => [c.id, c]));
    const [{ data: comms }, { data: types }, { data: extrasList }, { data: repeatable }] = await Promise.all([
      clients.length
        ? admin.from("commissions")
            .select("id, client_id, status, repeat_of, commission_type, extras, brief, total_price, is_estimate, deposit_amount, deposit_paid, balance_paid, deposit_link_sent_at, created_at, slot:slots(slot_date), quotes(adjusted_at), updates:commission_updates(created_at, file_paths)")
            .in("client_id", clients.map((c) => c.id)).order("created_at", { ascending: false })
        : Promise.resolve({ data: [] }),
      admin.from("commission_types").select("id, label, category"),
      admin.from("extras").select("id, label, sort_order").order("sort_order"),
      // Paid commissions the client can re-order at the same price (worked out in the database).
      admin.rpc("repeatable_commissions", { p_email: email }),
    ]);
    const repeatPrice = new Map((repeatable ?? []).map((r: { source_id: string; price: number }) => [r.source_id, Number(r.price)]));
    const label = new Map((types ?? []).map((t) => [t.id, t.label]));
    const category = new Map((types ?? []).map((t) => [t.id, t.category]));
    const extraLabel = new Map((extrasList ?? []).map((e) => [e.id, e.label]));
    const extraOrder = new Map((extrasList ?? []).map((e, i) => [e.id, i]));

    // Thumbnails: the latest few progress images per commission, as short-lived signed links.
    // Only files inside the commission's own folder are ever signed (same rule as get-portal-updates).
    // deno-lint-ignore no-explicit-any
    const imagePaths = new Map<string, { path: string; at: string }[]>();
    for (const c of (comms ?? []) as any[]) {
      const ups = [...(c.updates ?? [])].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
      const list: { path: string; at: string }[] = [];
      for (const u of ups) for (const p of [...(u.file_paths ?? [])].reverse()) {
        if (list.length < 6 && typeof p === "string" && p.startsWith(`${c.id}/`) && IMAGE_RE.test(p)) list.push({ path: p, at: u.created_at });
      }
      if (list.length) imagePaths.set(c.id, list);
    }
    const signed = new Map<string, string>();
    const allPaths = [...imagePaths.values()].flat().map((x) => x.path);
    if (allPaths.length) {
      const { data: urls } = await admin.storage.from(BUCKET).createSignedUrls(allPaths, 3600);
      for (const u of urls ?? []) if (u.signedUrl && u.path) signed.set(u.path, u.signedUrl);
    }
    // Repeat orders still on the Stripe page are not bookings yet, so they are left out.
    // deno-lint-ignore no-explicit-any
    const commissions = (comms ?? []).filter((c: any) => c.status !== "awaiting_payment").map((c: any) => {
      const ups = (c.updates ?? []).map((u: { created_at: string }) => u.created_at).sort().reverse();
      const adjusted = (c.quotes ?? []).some((q: { adjusted_at: string | null }) => !!q.adjusted_at);
      const owner = byClient.get(c.client_id);
      const total = Number(c.total_price ?? 0), deposit = Number(c.deposit_amount ?? 0);
      return {
        id: c.id,
        status: c.status,
        typeLabel: label.get(c.commission_type) ?? "Commission",
        typeId: c.commission_type ?? null,
        category: category.get(c.commission_type) ?? null,
        // "Half body — 2 characters" -> framing "Half body", characters 2
        framing: String(label.get(c.commission_type) ?? "").split(" — ")[0] || null,
        characters: Number(String(label.get(c.commission_type) ?? "").match(/(\d+)\s+character/i)?.[1] ?? 0) || null,
        extras: (Array.isArray(c.extras) ? c.extras : [])
          .filter((id: string) => extraLabel.has(id))
          .sort((a: string, b: string) => (extraOrder.get(a) ?? 99) - (extraOrder.get(b) ?? 99))
          .map((id: string) => ({ id, label: extraLabel.get(id) })),
        subject: subjectOf(c.brief),
        images: (imagePaths.get(c.id) ?? []).filter((x) => signed.has(x.path)).map((x) => ({ url: signed.get(x.path), at: x.at })),
        bookTitle: owner?.book_title ?? null,
        createdAt: c.created_at,
        startDate: c.slot?.slot_date ?? null,
        total, deposit, balance: Math.max(0, total - deposit),
        depositPaid: !!c.deposit_paid,
        balancePaid: !!c.balance_paid,
        paymentLinkSentAt: c.deposit_link_sent_at ?? null,
        priceUnconfirmed: !!c.is_estimate && !adjusted && !c.deposit_paid,
        isRepeat: !!c.repeat_of,
        repeatPrice: repeatPrice.get(c.id) ?? null,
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
