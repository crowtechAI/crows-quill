// A returning client's recurring characters ("My characters" on My Commissions). Every call needs
// a valid session from portal-auth; only characters saved under the signed-in email are touched.
//   action "list"       -> characters with their reference images and the pieces they appear in
//   action "save"       -> add a character, or edit the name / description of one (with id)
//   action "archive"    -> remove a character from the list (the studio keeps the record)
//   action "upload_url" -> a one-time signed upload link for a reference image of a character
//   action "add_ref"    -> record that uploaded reference
//   action "delete_ref" -> delete a reference the client uploaded
//   action "link"       -> mark whether a character appears in one of the client's commissions
// The studio manages the same records in admin (studio-only under RLS). Paid bookings are linked
// automatically by the database (names in the brief), see link_commission_characters().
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
const BUCKET = "commission-files";
const IMAGE_RE = /\.(jpe?g|png|gif|webp|avif|bmp)$/i;
const OK_TYPE = /^image\/(jpeg|png|gif|webp|avif|bmp)$/i;
const MAX_BYTES = 20 * 1024 * 1024;
const fileName = (path: string) => path.split("/").pop()!.replace(/^\d{10,}-/, "");
const SHOWN = ["accepted", "in_progress", "delivered"];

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
    if (!["list", "save", "archive", "upload_url", "add_ref", "delete_ref", "link"].includes(action)) return json({ error: "Unknown action" }, 400);
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const studioView = body.as_email ? await studioEmail(req, admin, body.as_email) : null;
    if (body.as_email && !studioView) return json({ error: "Studio sign-in needed." }, 403);
    if (studioView && action !== "list") return json({ error: "The studio view is read-only. Edit characters from the client in admin." }, 400);
    if (!studioView && !/^[A-Za-z0-9_-]{20,100}$/.test(s)) return json({ error: "expired" }, 401);

    let email: string;
    if (studioView) email = studioView;
    else {
      const { data: sess } = await admin.from("portal_tokens").select("email, expires_at")
        .eq("token_hash", await sha256(s)).eq("kind", "session").maybeSingle();
      if (!sess || new Date(sess.expires_at) < new Date()) return json({ error: "expired" }, 401);
      email = norm(sess.email);
    }

    const mine = async (id: unknown) => {
      if (!isUuid(id)) return null;
      const { data } = await admin.from("client_characters").select("id, email, name").eq("id", id).is("archived_at", null).maybeSingle();
      return data && norm(data.email) === email ? data : null;
    };

    if (action === "save") {
      const name = String(body.name ?? "").replace(/\s+/g, " ").trim();
      const description = String(body.description ?? "").replace(/\r\n/g, "\n").trim();
      if (!name) return json({ error: "Give your character a name." }, 400);
      if (name.length > 80) return json({ error: "Please keep the name under 80 characters." }, 400);
      if (description.length > 2000) return json({ error: "Please keep the description under 2,000 characters." }, 400);
      const { data: same } = await admin.from("client_characters").select("id, name").eq("email", email).is("archived_at", null);
      if ((same ?? []).some((c) => norm(c.name) === norm(name) && c.id !== body.id)) return json({ error: "You already have a character with that name." }, 400);
      if (body.id) {
        const c = await mine(body.id);
        if (!c) return json({ error: "Character not found." }, 404);
        const { error } = await admin.from("client_characters").update({ name, description: description || null, updated_at: new Date().toISOString() }).eq("id", c.id);
        if (error) throw error;
        return json({ ok: true, id: c.id });
      }
      if ((same ?? []).length >= 50) return json({ error: "That's a lot of characters! Message the studio if you need more." }, 400);
      const { data, error } = await admin.from("client_characters").insert({ email, name, description: description || null, source: "client" }).select("id").single();
      if (error) throw error;
      return json({ ok: true, id: data.id });
    }

    if (action === "archive") {
      const c = await mine(body.id);
      if (!c) return json({ error: "Character not found." }, 404);
      await admin.from("client_characters").update({ archived_at: new Date().toISOString() }).eq("id", c.id);
      return json({ ok: true });
    }

    if (action === "upload_url") {
      const c = await mine(body.id);
      if (!c) return json({ error: "Character not found." }, 404);
      const type = String(body.content_type ?? "");
      const size = Number(body.size ?? 0);
      if (!OK_TYPE.test(type)) return json({ error: "Please upload images (JPG, PNG, WebP or GIF)." }, 400);
      if (!(size > 0) || size > MAX_BYTES) return json({ error: "Each image needs to be under 20 MB." }, 400);
      const { count } = await admin.from("character_refs").select("id", { count: "exact", head: true }).eq("character_id", c.id);
      if ((count ?? 0) >= 30) return json({ error: "This character already has 30 references. Remove one to add another." }, 400);
      const name = String(body.file_name ?? "ref").normalize("NFKD").replace(/[^\w.\-]+/g, "_").replace(/_+/g, "_").slice(-80) || "ref";
      const path = `characters/${c.id}/${Date.now()}-${name}`;
      const { data, error } = await admin.storage.from(BUCKET).createSignedUploadUrl(path);
      if (error || !data) throw error ?? new Error("No upload URL");
      return json({ path, url: data.signedUrl });
    }

    if (action === "add_ref") {
      const c = await mine(body.id);
      if (!c) return json({ error: "Character not found." }, 404);
      const path = String(body.path ?? "");
      const prefix = `characters/${c.id}/`;
      if (!path.startsWith(prefix) || path.includes("..") || path.split("/").length !== 3 || !IMAGE_RE.test(path)) return json({ error: "Invalid file." }, 400);
      const file = path.slice(prefix.length);
      const { data: found } = await admin.storage.from(BUCKET).list(`characters/${c.id}`, { search: file, limit: 5 });
      if (!(found ?? []).some((f) => f.name === file)) return json({ error: "The upload didn't finish. Please try again." }, 400);
      const { data, error } = await admin.from("character_refs").insert({ character_id: c.id, file_path: path, uploaded_by: "client" }).select("id").single();
      if (error) throw error;
      return json({ ok: true, id: data.id });
    }

    if (action === "delete_ref") {
      const c = await mine(body.id);
      if (!c || !isUuid(body.ref_id)) return json({ error: "Reference not found." }, 404);
      const { data: r } = await admin.from("character_refs").select("id, file_path, uploaded_by").eq("id", body.ref_id).eq("character_id", c.id).maybeSingle();
      if (!r) return json({ error: "Reference not found." }, 404);
      if (r.uploaded_by !== "client") return json({ error: "The studio added this reference, so only the studio can remove it." }, 400);
      await admin.storage.from(BUCKET).remove([r.file_path]);
      await admin.from("character_refs").delete().eq("id", r.id);
      return json({ ok: true });
    }

    // Commissions under this email (used by "link" and "list").
    const { data: clientRows } = await admin.from("clients").select("id, email").ilike("email", email.replace(/[\\%_]/g, (m) => "\\" + m));
    const clientIds = (clientRows ?? []).filter((c) => norm(c.email) === email).map((c) => c.id);

    if (action === "link") {
      const c = await mine(body.id);
      if (!c || !isUuid(body.commission_id) || !clientIds.length) return json({ error: "Not found." }, 404);
      const { data: co } = await admin.from("commissions").select("id, status").eq("id", body.commission_id).in("client_id", clientIds).maybeSingle();
      if (!co || !SHOWN.includes(co.status)) return json({ error: "Commission not found." }, 404);
      if (body.on) await admin.from("commission_characters").upsert({ commission_id: co.id, character_id: c.id }, { onConflict: "commission_id,character_id", ignoreDuplicates: true });
      else await admin.from("commission_characters").delete().eq("commission_id", co.id).eq("character_id", c.id);
      return json({ ok: true });
    }

    // ---- list
    const { data: chars } = await admin.from("client_characters")
      .select("id, name, description, source, created_at, refs:character_refs(id, file_path, uploaded_by, created_at), links:commission_characters(commission_id)")
      .eq("email", email).is("archived_at", null).order("created_at");
    const linkedIds = [...new Set((chars ?? []).flatMap((c) => (c.links ?? []).map((l: { commission_id: string }) => l.commission_id)))];
    const { data: comms } = linkedIds.length && clientIds.length
      ? await admin.from("commissions").select("id, status, commission_type, created_at, updates:commission_updates(created_at, file_paths), files:commission_files(file_path, file_type, uploaded_by, created_at)")
          .in("id", linkedIds).in("client_id", clientIds)
      : { data: [] };
    const { data: types } = await admin.from("commission_types").select("id, label");
    const label = new Map((types ?? []).map((t) => [t.id, t.label]));

    // Thumbnail of each linked piece (its latest progress image) and the reference images the
    // client uploaded to it, which are shown as that character's refs too.
    const toSign = new Set<string>();
    // deno-lint-ignore no-explicit-any
    const pieces = new Map<string, any>();
    // deno-lint-ignore no-explicit-any
    for (const co of (comms ?? []) as any[]) {
      if (!SHOWN.includes(co.status)) continue;
      const imgs = [...(co.updates ?? [])].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
        .flatMap((u) => [...(u.file_paths ?? [])].reverse()).filter((p: string) => typeof p === "string" && p.startsWith(`${co.id}/`) && IMAGE_RE.test(p));
      const refs = (co.files ?? []).filter((f: { file_path: string; uploaded_by: string }) => f.uploaded_by === "client" && f.file_path.startsWith(`${co.id}/`) && IMAGE_RE.test(f.file_path))
        .map((f: { file_path: string; created_at: string }) => f.file_path).slice(0, 12);
      if (imgs[0]) toSign.add(imgs[0]);
      refs.forEach((p: string) => toSign.add(p));
      pieces.set(co.id, { id: co.id, typeLabel: label.get(co.commission_type) ?? "Commission", typeId: co.commission_type, status: co.status, createdAt: co.created_at, thumb: imgs[0] ?? null, refs });
    }
    for (const c of chars ?? []) for (const r of c.refs ?? []) if (String(r.file_path).startsWith(`characters/${c.id}/`)) toSign.add(r.file_path);
    const signed = new Map<string, string>();
    if (toSign.size) {
      const { data } = await admin.storage.from(BUCKET).createSignedUrls([...toSign], 3600);
      for (const u of data ?? []) if (u.signedUrl && u.path) signed.set(u.path, u.signedUrl);
    }
    const characters = (chars ?? []).map((c) => {
      const appears = (c.links ?? []).map((l: { commission_id: string }) => pieces.get(l.commission_id)).filter(Boolean)
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      const own = [...(c.refs ?? [])].filter((r) => signed.has(r.file_path)).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
        .map((r) => ({ id: r.id, url: signed.get(r.file_path), name: fileName(r.file_path), canDelete: r.uploaded_by === "client" }));
      const fromPieces = appears.flatMap((p) => p.refs.filter((x: string) => signed.has(x)).map((x: string) => ({ id: null, url: signed.get(x), name: fileName(x), canDelete: false, fromRef: String(p.id).slice(0, 8).toUpperCase() })));
      return {
        id: c.id, name: c.name, description: c.description ?? "", source: c.source,
        refs: [...own, ...fromPieces],
        pieces: appears.map((p) => ({ id: p.id, typeLabel: p.typeLabel, typeId: p.typeId, status: p.status, createdAt: p.createdAt, thumb: p.thumb ? signed.get(p.thumb) ?? null : null })),
      };
    });
    return json({ characters });
  } catch (e) {
    console.error(e);
    return json({ error: "Something went wrong" }, 500);
  }
});
