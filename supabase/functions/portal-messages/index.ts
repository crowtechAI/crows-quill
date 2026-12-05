// One thread per commission for the My Commissions page. Every call needs a valid session
// from portal-auth, and only commissions booked under the signed-in email are ever touched.
//   action "thread"     -> the studio's progress updates, the client's uploads, the final files and
//                          the messages both ways, in date order. Marks the studio's messages read.
//   action "send"       -> post a message to the studio (the studio is emailed by a database trigger)
//   action "upload_url" -> a one-time signed upload link for a reference file
//   action "attach"     -> record an uploaded reference file (same database check as the track page)
//   action "respond"    -> answer a "Your turn" item: approve the sketch, ask for changes, or mark a
//                          studio request done (posts the answer as a message and clears the item)
// The studio reads and replies from admin (commission_messages is studio-only under RLS).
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
const OK_TYPE = /^(image\/(jpeg|png|gif|webp|avif|heic|heif|bmp|tiff)|application\/pdf)$/i;
const MAX_BYTES = 25 * 1024 * 1024;
const fileName = (path: string) => path.split("/").pop()!.replace(/^\d{10,}-/, "");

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
    const { session, action, commission_id } = body;
    const s = String(session ?? "");
    if (!["thread", "send", "upload_url", "attach", "respond"].includes(action)) return json({ error: "Unknown action" }, 400);
    if (!isUuid(commission_id)) return json({ error: "Invalid commission." }, 400);
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const studioView = body.as_email ? await studioEmail(req, admin, body.as_email) : null;
    if (body.as_email && !studioView) return json({ error: "Studio sign-in needed." }, 403);
    if (studioView && action !== "thread") return json({ error: "The studio view is read-only. Reply from the commission in admin." }, 400);
    if (!studioView && !/^[A-Za-z0-9_-]{20,100}$/.test(s)) return json({ error: "expired" }, 401);

    let email: string;
    if (studioView) email = studioView;
    else {
      const { data: sess } = await admin.from("portal_tokens").select("email, expires_at")
        .eq("token_hash", await sha256(s)).eq("kind", "session").maybeSingle();
      if (!sess || new Date(sess.expires_at) < new Date()) return json({ error: "expired" }, 401);
      email = norm(sess.email);
    }

    // The commission must belong to a client record with exactly this email.
    const { data: c } = await admin.from("commissions")
      .select("id, status, created_at, client:clients(email)").eq("id", commission_id).maybeSingle();
    // deno-lint-ignore no-explicit-any
    if (!c || norm((c as any).client?.email) !== email || c.status === "awaiting_payment") return json({ error: "Commission not found." }, 404);
    const canMessage = !["cancelled", "declined"].includes(c.status);
    // Files can be attached to the conversation while the commission is open, delivered pieces included
    // (e.g. a screenshot for a correction).
    const canUpload = !["cancelled", "declined"].includes(c.status);

    // The client has just done what a studio request asked: close it. Only requests the studio switched
    // on are touched; items the page works out by itself go away on their own once done.
    const clearTurn = async (kinds: string[]) => {
      await admin.from("commission_requests").update({ state: "cleared", updated_by: "client", updated_at: new Date().toISOString() })
        .eq("commission_id", c.id).eq("state", "open").in("kind", kinds);
    };

    if (action === "respond") {
      const kind = String(body.kind ?? "");
      const extra = String(body.body ?? "").replace(/\r\n/g, "\n").trim().slice(0, 4000);
      let text = "";
      if (kind === "sketch_review" && body.answer === "approve") text = "I'm happy with the sketch, please go ahead." + (extra ? "\n\n" + extra : "");
      else if (kind === "sketch_review" && body.answer === "changes") {
        if (!extra) return json({ error: "Tell the studio what you'd like changed." }, 400);
        text = "Changes I'd like to the sketch:\n\n" + extra;
      } else if (kind === "custom") {
        const { data: r } = await admin.from("commission_requests").select("note").eq("commission_id", c.id).eq("kind", "custom").maybeSingle();
        text = `Done: ${String(r?.note ?? "your request").slice(0, 300)}` + (extra ? "\n\n" + extra : "");
      } else return json({ error: "Unknown answer." }, 400);
      if (!canMessage) return json({ error: "This commission is closed, so messages are off." }, 400);
      const { data: m, error } = await admin.from("commission_messages")
        .insert({ commission_id: c.id, sender: "client", body: text }).select("created_at").single();
      if (error) throw error;
      await clearTurn(kind === "custom" ? ["custom"] : ["sketch_review", "reply_needed"]);
      return json({ item: { kind: "message", from: "client", at: m.created_at, text } });
    }

    if (action === "send") {
      const text = String(body.body ?? "").replace(/\r\n/g, "\n").trim();
      if (!text) return json({ error: "Write a message first." }, 400);
      if (text.length > 5000) return json({ error: "That message is a little long. Please keep it under 5,000 characters." }, 400);
      if (!canMessage) return json({ error: "This commission is closed, so messages are off." }, 400);
      const since = new Date(Date.now() - 3600_000).toISOString();
      const { count } = await admin.from("commission_messages").select("id", { count: "exact", head: true })
        .eq("commission_id", c.id).eq("sender", "client").gte("created_at", since);
      if ((count ?? 0) >= 20) return json({ error: "You've sent a lot of messages in the last hour. Please try again a little later." }, 429);
      const { data: m, error } = await admin.from("commission_messages")
        .insert({ commission_id: c.id, sender: "client", body: text }).select("id, created_at").single();
      if (error) throw error;
      // A reply answers the studio's "please reply" request.
      await clearTurn(["reply_needed"]);
      return json({ item: { kind: "message", from: "client", at: m.created_at, text } });
    }

    if (action === "upload_url") {
      if (!canUpload) return json({ error: "Uploads are closed for this commission." }, 400);
      const name = String(body.file_name ?? "file").normalize("NFKD").replace(/[^\w.\-]+/g, "_").replace(/_+/g, "_").slice(-80) || "file";
      const type = String(body.content_type ?? "");
      const size = Number(body.size ?? 0);
      if (!OK_TYPE.test(type)) return json({ error: "Please upload images (JPG, PNG, WebP, GIF, HEIC) or PDFs." }, 400);
      if (!(size > 0) || size > MAX_BYTES) return json({ error: "Each file needs to be under 25 MB." }, 400);
      const { count } = await admin.from("commission_files").select("id", { count: "exact", head: true })
        .eq("commission_id", c.id).eq("uploaded_by", "client");
      if ((count ?? 0) >= 60) return json({ error: "This commission already has a lot of uploads. Message the studio if you need to add more." }, 400);
      const path = `${c.id}/${Date.now()}-${name}`;
      const { data, error } = await admin.storage.from(BUCKET).createSignedUploadUrl(path);
      if (error || !data) throw error ?? new Error("No upload URL");
      return json({ path, url: data.signedUrl });
    }

    if (action === "attach") {
      const path = String(body.path ?? "");
      if (!path.startsWith(`${c.id}/`) || path.includes("..") || path.split("/").length !== 2) return json({ error: "Invalid file." }, 400);
      let error: { message: string } | null = null;
      if (c.status === "delivered") {
        // add_client_file (also used by the public booking form) stays closed for delivered pieces; signed-in
        // clients can still attach a file to the conversation, so add the row here after the same checks.
        const name = path.split("/")[1];
        const { data: obj } = await admin.storage.from(BUCKET).list(c.id, { search: name, limit: 5 });
        if (!(obj ?? []).some((o: { name: string }) => o.name === name)) error = { message: "Uploaded file not found" };
        else {
          const r = await admin.from("commission_files").insert({ commission_id: c.id, file_path: path, file_type: "reference", uploaded_by: "client" });
          error = r.error;
        }
      } else {
        error = (await admin.rpc("add_client_file", { p_commission_id: c.id, p_file_path: path, p_file_type: "reference" })).error;
      }
      if (error) return json({ error: error.message.includes("not found") ? "The upload didn't finish. Please try again." : "That file couldn't be added." }, 400);
      await clearTurn(["refs_needed"]);
      const { data: u } = await admin.storage.from(BUCKET).createSignedUrl(path, 3600);
      return json({ item: { kind: "file", from: "client", at: new Date().toISOString(), name: fileName(path), url: u?.signedUrl ?? null, isImage: IMAGE_RE.test(path) } });
    }

    // ---- thread
    const [{ data: ups }, { data: files }, { data: notes }, { data: msgs }] = await Promise.all([
      admin.from("commission_updates").select("created_at, message, file_paths").eq("commission_id", c.id),
      admin.from("commission_files").select("file_path, file_type, uploaded_by, created_at").eq("commission_id", c.id),
      admin.from("commission_notes").select("note, created_by, created_at").eq("commission_id", c.id),
      admin.from("commission_messages").select("id, sender, body, created_at, read_at").eq("commission_id", c.id),
    ]);
    // Only files inside this commission's folder. The studio's own working files stay private:
    // clients see what the studio posts as progress updates and the final delivery files.
    const own = (p: unknown) => typeof p === "string" && p.startsWith(`${c.id}/`) && !p.includes("..");
    const visibleFiles = (files ?? []).filter((f) => own(f.file_path) && (f.uploaded_by === "client" || f.file_type === "final_delivery"));
    const paths = [...new Set([
      ...(ups ?? []).flatMap((u) => (u.file_paths ?? []).filter((p: unknown) => own(p) && IMAGE_RE.test(String(p)))),
      ...visibleFiles.map((f) => f.file_path),
    ])];
    const signed = new Map<string, string>();
    const dl = new Map<string, string>();
    if (paths.length) {
      const [{ data: a }, { data: b }] = await Promise.all([
        admin.storage.from(BUCKET).createSignedUrls(paths, 3600),
        admin.storage.from(BUCKET).createSignedUrls(visibleFiles.map((f) => f.file_path), 3600, { download: true }),
      ]);
      for (const u of a ?? []) if (u.signedUrl && u.path) signed.set(u.path, u.signedUrl);
      for (const u of b ?? []) if (u.signedUrl && u.path) dl.set(u.path, u.signedUrl);
    }
    const items: Record<string, unknown>[] = [{ kind: "event", at: c.created_at, text: "Commission booked" }];
    for (const u of ups ?? []) {
      items.push({
        kind: "update", from: "studio", at: u.created_at, text: String(u.message ?? ""),
        images: (u.file_paths ?? []).filter((p: string) => signed.has(p)).map((p: string) => ({ url: signed.get(p), name: fileName(p) })),
      });
    }
    for (const f of visibleFiles) {
      items.push({
        kind: "file", from: f.uploaded_by === "client" ? "client" : "studio", at: f.created_at, name: fileName(f.file_path),
        fileType: f.file_type, final: f.file_type === "final_delivery", url: signed.get(f.file_path) ?? null, download: dl.get(f.file_path) ?? null, isImage: IMAGE_RE.test(f.file_path),
      });
    }
    // Notes the client sent from the track page are part of the conversation too. The studio's
    // own notes in admin are private, so they are left out.
    for (const n of notes ?? []) {
      if (["artist", "studio"].includes(String(n.created_by ?? ""))) continue;
      items.push({ kind: "message", from: "client", at: n.created_at, text: String(n.note ?? "") });
    }
    for (const m of msgs ?? []) items.push({ kind: "message", from: m.sender, at: m.created_at, text: m.body, unread: m.sender === "studio" && !m.read_at });
    items.sort((a, b) => String(a.at).localeCompare(String(b.at)));

    const unreadIds = (msgs ?? []).filter((m) => m.sender === "studio" && !m.read_at).map((m) => m.id);
    // Only the client opening the thread marks the studio's messages read, not the studio view.
    if (unreadIds.length && !studioView) await admin.from("commission_messages").update({ read_at: new Date().toISOString() }).in("id", unreadIds);
    return json({ items, canMessage, canUpload });
  } catch (e) {
    console.error(e);
    return json({ error: "Something went wrong" }, 500);
  }
});
