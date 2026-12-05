// Client account tools for the studio dashboard.
// Everything a client sees on My Commissions (/site/account/) is managed from here:
//   * in a commission's panel: the conversation (reply, read state), the stage on the client's tracker,
//     and the "Waiting on you" items (switch each on or off, add a note, ask for something custom);
//   * in a client's panel: their characters (edit, references, which pieces they're in), what is
//     waiting in their "Waiting on you" box, unread messages, and a link to view My Commissions as them.
// "View as client" opens /site/account/?as=<email>: the client's own page, read-only, signed in as you.
(function () {
  const BUCKET = 'commission-files';
  const FN = window.SUPABASE_URL + '/functions/v1/';
  const e = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const when = (d) => d ? new Date(d).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
  const day = (d) => d ? new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
  const norm = (s) => String(s || '').trim().toLowerCase();
  const ref = (id) => String(id).slice(0, 8).toUpperCase();
  const viewAs = (email, cid) => `/site/account/?as=${encodeURIComponent(norm(email))}${cid ? '&c=' + encodeURIComponent(cid) : ''}`;

  const KINDS = [
    ['sketch_review', 'Sketch to approve', 'Client sees "Your sketch is ready to review" with Approve and Ask for changes.'],
    ['refs_needed', 'References needed', 'Client sees "Add your reference images" with an upload button.'],
    ['deposit_due', 'Deposit due', 'Client sees a Pay deposit button (uses the payment link you sent).'],
    ['balance_due', 'Balance due', 'Client sees a Pay balance button (uses the payment link you sent).'],
    ['reply_needed', 'Reply needed', 'Client sees "The studio is waiting for your reply".'],
  ];
  const STAGES = [['', 'Automatic'], ['sketch', 'Sketch'], ['colour', 'Colour'], ['final', 'Final']];
  const STAGE_LABEL = { booked: 'Booked', sketch: 'Sketch', colour: 'Colour', final: 'Final', delivered: 'Delivered' };

  // The client's page, as the server works it out for them (same call the client's own page makes).
  async function accountFor(email) {
    const { data: s } = await sb.auth.getSession();
    const jwt = s?.session?.access_token;
    if (!jwt) return null;
    try {
      const r = await fetch(FN + 'portal-account', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: window.SUPABASE_ANON_KEY, Authorization: 'Bearer ' + jwt },
        body: JSON.stringify({ action: 'list', as_email: norm(email) }),
      });
      return r.ok ? await r.json() : null;
    } catch (_) { return null; }
  }

  const css = `
    .ca-row { display:flex; gap:8px; flex-wrap:wrap; align-items:center; }
    .ca-thread { display:flex; flex-direction:column; gap:8px; max-height:380px; overflow-y:auto; margin:6px 0 10px; padding-right:2px; }
    .ca-msg { max-width:88%; padding:9px 12px; border-radius:10px; font-size:13.5px; white-space:pre-wrap; word-wrap:break-word; line-height:1.45; }
    .ca-msg.client { align-self:flex-start; background:var(--ink); border:1px solid var(--line); }
    .ca-msg.studio { align-self:flex-end; background:rgba(176,138,78,.14); border:1px solid rgba(201,160,95,.35); }
    .ca-msg.unread { box-shadow:0 0 0 1px var(--bronze-bright); }
    .ca-msg .who { font-size:11px; color:var(--lilac-dim); margin-bottom:3px; white-space:normal; }
    .ca-turn { padding:10px 0; border-top:1px solid var(--line); }
    .ca-turn:first-child { border-top:0; padding-top:2px; }
    .ca-turn .t1 { display:flex; justify-content:space-between; gap:8px; flex-wrap:wrap; align-items:baseline; font-size:13.5px; color:var(--parchment); }
    .ca-turn .t2 { font-size:12px; color:var(--lilac-dim); margin:2px 0 6px; }
    .ca-on { color:var(--ink); background:var(--bronze-bright); border-radius:999px; padding:1px 9px; font-size:11.5px; font-weight:600; }
    .ca-off { color:var(--lilac-dim); border:1px solid var(--line); border-radius:999px; padding:0 9px; font-size:11.5px; }
    .ca-turn input[type=text] { width:100%; margin-bottom:6px; }
    .ca-sm { min-height:34px !important; padding:6px 12px !important; font-size:12.5px !important; }
    .ca-sm.on { border-color:var(--bronze-bright); color:var(--parchment); }
    .ca-char { padding:12px 14px; margin-top:10px; background:var(--ink); border:1px solid var(--line); border-radius:6px; }
    .ca-char h4 { font-family:'Cormorant Garamond',Georgia,serif; font-size:20px; font-weight:500; margin:0; color:var(--parchment); }
    .ca-refs { display:flex; flex-wrap:wrap; gap:6px; margin:8px 0; }
    .ca-ref { position:relative; width:64px; height:64px; }
    .ca-ref img { width:100%; height:100%; object-fit:cover; border-radius:4px; border:1px solid var(--line); display:block; }
    .ca-ref button { position:absolute; top:-6px; right:-6px; width:20px; height:20px; border-radius:50%; border:1px solid var(--line); background:var(--ink); color:var(--parchment); font-size:12px; line-height:1; cursor:pointer; padding:0; }
    .ca-ref span { position:absolute; left:3px; bottom:3px; font-size:9px; background:rgba(14,12,21,.85); color:var(--lilac-dim); border-radius:999px; padding:0 5px; }
    .ca-links { display:flex; flex-direction:column; gap:4px; margin:6px 0; font-size:12.5px; }
    .ca-links label { display:flex; gap:8px; align-items:center; color:var(--lilac); cursor:pointer; }
    .ca-links input { width:auto; min-height:0; }
    .ca-msgline { font-size:12.5px; color:var(--lilac-dim); margin-top:6px; min-height:1em; }
    .ca-msgline.err { color:#e8a0a0; }
    .ca-check { display:flex; gap:8px; align-items:center; font-size:12.5px; color:var(--lilac); cursor:pointer; }
    .ca-check input { width:auto; min-height:0; margin:0; }
    .ca-file { position:relative; overflow:hidden; display:inline-flex; align-items:center; }
    .ca-file input { position:absolute; inset:0; opacity:0; cursor:pointer; }
    @media (max-width:760px) {
      .ca-thread { max-height:60vh; }
      .ca-sm { min-height:44px !important; }
      .ca-ref button { width:28px; height:28px; }
    }
  `;
  const st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);

  // ===================== One commission =====================
  function commissionSection(c) {
    return `<div class="panel-section" id="caSection" data-cid="${e(c.id)}">
      <h3>Client's My Commissions</h3>
      <div class="ca-row" style="justify-content:space-between;">
        <span class="link-status" style="margin:0;">Messages, tracker stage and "Waiting on you" for this piece.</span>
        <a class="btn-ghost ca-sm" href="${e(viewAs(c.client?.email, c.id))}" target="_blank" rel="noopener">View as client ↗</a>
      </div>
      <div id="caBody"><p class="link-status">Loading…</p></div>
    </div>`;
  }

  async function wireCommission(c) {
    const root = document.getElementById('caSection');
    if (!root || root.dataset.cid !== c.id) return;
    const body = document.getElementById('caBody');
    const email = c.client?.email;
    const [acct, msgsR, cur] = await Promise.all([
      email ? accountFor(email) : null,
      sb.from('commission_messages').select('id, sender, body, created_at, read_at').eq('commission_id', c.id).order('created_at'),
      sb.from('commissions').select('work_stage').eq('id', c.id).maybeSingle(),
    ]);
    if (!document.getElementById('caSection') || document.getElementById('caSection').dataset.cid !== c.id) return;
    const view = acct?.commissions?.find((x) => x.id === c.id) || null;
    const msgs = msgsR.data || [];
    const workStage = cur.data?.work_stage || '';
    const tableMissing = msgsR.error && /relation|does not exist|schema cache/i.test(msgsR.error.message || '');
    if (tableMissing) { body.innerHTML = '<div class="setup-hint">Run the <code>20261103180000_account_redesign.sql</code> migration in Supabase, then refresh.</div>'; return; }

    const turnRows = KINDS.map(([kind, label, hint]) => {
      const t = view?.turn?.find((x) => x.kind === kind);
      const showing = !!t?.show;
      const clientDone = t?.override === 'cleared' && t.overrideBy === 'client';
      const why = !t ? '' : clientDone
        ? `Done by the client ${day(t.overrideAt)} · Automatic${t.auto ? ': on' : ': off'}`
        : t.override
        ? `${t.override === 'open' ? 'Switched on' : 'Switched off'} by you ${day(t.overrideAt)}`
        : `Automatic${t.auto ? ': on' : ': off'}`;
      return `<div class="ca-turn" data-kind="${kind}">
        <div class="t1"><span>${e(label)}</span>${showing ? '<span class="ca-on">Showing</span>' : '<span class="ca-off">Hidden</span>'}</div>
        <div class="t2">${e(hint)}${why ? ' · ' + e(why) : ''}</div>
        <input type="text" maxlength="1000" placeholder="Note shown with it (optional)" value="${e(t?.note || '')}" data-note>
        <div class="ca-row">
          <button type="button" class="btn-ghost ca-sm${t?.override === 'open' ? ' on' : ''}" data-set="open">Show to client</button>
          <button type="button" class="btn-ghost ca-sm${t?.override === 'cleared' && !clientDone ? ' on' : ''}" data-set="cleared">Hide</button>
          ${t?.override ? '<button type="button" class="btn-ghost ca-sm" data-set="auto">Back to automatic</button>' : ''}
        </div>
      </div>`;
    }).join('');
    const custom = view?.turn?.find((x) => x.kind === 'custom');

    body.innerHTML = `
      <label class="field-label" style="margin-top:12px;">Conversation</label>
      <div class="ca-thread" id="caThread">${msgs.length ? msgs.map((m) => `<div class="ca-msg ${m.sender === 'client' ? 'client' : 'studio'}${m.sender === 'client' && !m.read_at ? ' unread' : ''}"><div class="who">${m.sender === 'client' ? e(c.client?.name || 'Client') : 'You'} · ${e(when(m.created_at))}${m.sender === 'studio' ? (m.read_at ? ' · Seen ' + e(when(m.read_at)) : ' · Not seen yet') : ''}</div>${e(m.body)}</div>`).join('')
        : '<p class="link-status" style="margin:0;">No messages yet. Progress updates and files show on the client\'s side too.</p>'}</div>
      <textarea id="caReply" rows="3" maxlength="5000" placeholder="Reply to ${e(c.client?.name || 'the client')}… (they're emailed a link to read it)"></textarea>
      <div class="ca-row" style="margin-top:8px;"><button type="button" class="btn-ghost ca-sm" id="caSend">Send reply</button>
        <label class="ca-check"><input type="checkbox" id="caAskReply"> Ask them to reply (adds "Reply needed")</label></div>
      <div class="ca-msgline" id="caSendMsg" role="status"></div>

      <label class="field-label" for="caStage" style="margin-top:16px;">Stage on the client's tracker</label>
      <select id="caStage" ${['accepted', 'in_progress'].includes(c.status) ? '' : 'disabled'}>
        ${STAGES.map(([v, l]) => `<option value="${v}" ${v === workStage ? 'selected' : ''}>${l}${v === '' && view?.stage && !workStage ? ' (now ' + (STAGE_LABEL[view.stage] || view.stage) + ')' : ''}</option>`).join('')}
      </select>
      <div class="meta">${['accepted', 'in_progress'].includes(c.status)
        ? `Client sees: <strong>${e(STAGE_LABEL[view?.stage] || '—')}</strong>. Automatic follows the status and your newest progress update that names a stage (sketch is checked first, then final, then colour). Choosing a stage here always wins.`
        : 'The tracker shows Booked → Sketch → Colour → Final → Delivered once the commission is accepted; it follows the status outside those stages.'}</div>
      <div class="ca-msgline" id="caStageMsg" role="status"></div>

      <label class="field-label" style="margin-top:16px;">"Waiting on you" for the client</label>
      ${view ? '' : '<div class="meta">Couldn\'t load what the client sees just now; the switches still save.</div>'}
      <div>${turnRows}</div>
      <div class="ca-turn" data-kind="custom">
        <div class="t1"><span>Something else</span>${custom?.show ? '<span class="ca-on">Showing</span>' : '<span class="ca-off">Hidden</span>'}</div>
        <div class="t2">Ask for anything in your own words. Client sees it with a "Mark as done" button${custom?.override === 'cleared' && custom.overrideBy === 'client' ? ' · Marked done by the client ' + e(day(custom.overrideAt)) : ''}.</div>
        <input type="text" maxlength="1000" placeholder="e.g. Please confirm the spelling of the series name" value="${e(custom?.note || '')}" data-note>
        <div class="ca-row">
          <button type="button" class="btn-ghost ca-sm${custom?.override === 'open' ? ' on' : ''}" data-set="open">Ask the client</button>
          <button type="button" class="btn-ghost ca-sm" data-set="cleared">Clear</button>
        </div>
      </div>
      <label class="ca-check" style="margin-top:8px;"><input type="checkbox" id="caAlsoMsg" checked> When switching an item on with a note, also send the note as a message (emails the client)</label>
      <div class="ca-msgline" id="caTurnMsg" role="status"></div>`;

    const th = document.getElementById('caThread'); th.scrollTop = th.scrollHeight;
    // Opening the conversation here marks the client's messages read.
    const unreadIds = msgs.filter((m) => m.sender === 'client' && !m.read_at).map((m) => m.id);
    if (unreadIds.length) sb.from('commission_messages').update({ read_at: new Date().toISOString() }).in('id', unreadIds).then(() => { if (typeof loadCommissions === 'function') loadCommissions(); });

    const line = (id, text, bad) => { const el = document.getElementById(id); if (el) { el.textContent = text; el.className = 'ca-msgline' + (bad ? ' err' : ''); } };
    const setTurn = async (kind, state, note) => {
      if (state === 'auto') return sb.from('commission_requests').delete().eq('commission_id', c.id).eq('kind', kind);
      return sb.from('commission_requests').upsert({ commission_id: c.id, kind, state, note: note || null, updated_by: 'studio', updated_at: new Date().toISOString() }, { onConflict: 'commission_id,kind' });
    };

    document.getElementById('caSend').addEventListener('click', async () => {
      const ta = document.getElementById('caReply'); const text = ta.value.trim();
      if (!text) return line('caSendMsg', 'Write a reply first.', true);
      const b = document.getElementById('caSend'); b.disabled = true; b.textContent = 'Sending…';
      const { error } = await sb.from('commission_messages').insert({ commission_id: c.id, sender: 'studio', body: text });
      if (!error && document.getElementById('caAskReply').checked) await setTurn('reply_needed', 'open', null);
      b.disabled = false; b.textContent = 'Send reply';
      if (error) return line('caSendMsg', 'Not sent: ' + error.message, true);
      wireCommission(c);
    });

    document.getElementById('caStage').addEventListener('change', async (ev) => {
      const v = ev.target.value || null;
      const { error } = await sb.from('commissions').update({ work_stage: v }).eq('id', c.id);
      if (error) return line('caStageMsg', 'Not saved: ' + error.message, true);
      wireCommission(c);
    });

    body.querySelectorAll('.ca-turn [data-set]').forEach((btn) => btn.addEventListener('click', async () => {
      const row = btn.closest('.ca-turn'); const kind = row.dataset.kind; const state = btn.dataset.set;
      const note = row.querySelector('[data-note]').value.trim();
      if (kind === 'custom' && state === 'open' && !note) return line('caTurnMsg', 'Write what you need from the client first.', true);
      btn.disabled = true;
      const { error } = await setTurn(kind, state, note);
      if (!error && state === 'open' && note && document.getElementById('caAlsoMsg').checked) {
        await sb.from('commission_messages').insert({ commission_id: c.id, sender: 'studio', body: note });
      }
      btn.disabled = false;
      if (error) return line('caTurnMsg', 'Not saved: ' + error.message, true);
      wireCommission(c);
    }));
  }

  // ===================== One client =====================
  function clientSection(cl) {
    return `<div class="panel-section" id="caClient" data-email="${e(norm(cl.email))}">
      <h3>Client's My Commissions</h3>
      <div class="ca-row" style="justify-content:space-between;">
        <span class="link-status" style="margin:0;">What they see when they sign in, and their saved characters.</span>
        <a class="btn-ghost ca-sm" href="${e(viewAs(cl.email))}" target="_blank" rel="noopener">View as client ↗</a>
      </div>
      <div id="caClientBody"><p class="link-status">Loading…</p></div>
    </div>`;
  }

  async function signed(paths) {
    if (!paths.length) return {};
    const { data } = await sb.storage.from(BUCKET).createSignedUrls(paths, 3600);
    const out = {}; (data || []).forEach((d) => { if (d.signedUrl) out[d.path] = d.signedUrl; });
    return out;
  }

  async function wireClient(cl, comms) {
    const email = norm(cl.email);
    const root = document.getElementById('caClient');
    if (!root || root.dataset.email !== email) return;
    // Every commission on this email, including ones filed under another client record.
    const all = (typeof allCommissions !== 'undefined' ? allCommissions : comms).filter((c) => norm(c.client?.email) === email);
    const ids = all.map((c) => c.id);
    const [acct, chR, unreadR] = await Promise.all([
      accountFor(email),
      sb.from('client_characters').select('id, name, description, source, archived_at, created_at, character_refs(id, file_path, uploaded_by, created_at), commission_characters(commission_id)').eq('email', email).order('created_at'),
      ids.length ? sb.from('commission_messages').select('commission_id').eq('sender', 'client').is('read_at', null).in('commission_id', ids) : { data: [] },
    ]);
    const box = document.getElementById('caClientBody');
    if (!box || document.getElementById('caClient')?.dataset.email !== email) return;
    if (chR.error && /relation|does not exist|schema cache/i.test(chR.error.message || '')) { box.innerHTML = '<div class="setup-hint">Run the <code>20261103180000_account_redesign.sql</code> migration in Supabase, then refresh.</div>'; return; }
    const chars = chR.data || [];
    const live = chars.filter((x) => !x.archived_at), archived = chars.filter((x) => x.archived_at);
    const urls = await signed(live.flatMap((x) => (x.character_refs || []).map((r) => r.file_path)));
    const unreadBy = {}; (unreadR.data || []).forEach((m) => { unreadBy[m.commission_id] = (unreadBy[m.commission_id] || 0) + 1; });
    const view = acct?.commissions || [];
    const turnLines = view.flatMap((v) => (v.turn || []).filter((t) => t.show).map((t) => ({ v, t })));
    const TL = { sketch_review: 'Sketch to approve', refs_needed: 'References needed', deposit_due: 'Deposit due', balance_due: 'Balance due', reply_needed: 'Reply needed', custom: 'Something else' };
    const label = (c) => `${(typeof labelFromType === 'function' ? labelFromType(c.commission_type) : c.commission_type) || 'Commission'} · ${ref(c.id)}`;

    box.innerHTML = `
      <div class="kv"><span>Account</span><span>${acct?.profile?.clientRef ? 'Client ID ' + e(acct.profile.clientRef) : 'No sign-in set up yet'}${acct?.profile?.memberSince ? ' · since ' + e(day(acct.profile.memberSince)) : ''}</span></div>
      <label class="field-label" style="margin-top:12px;">Unread messages from them</label>
      ${Object.keys(unreadBy).length ? Object.entries(unreadBy).map(([cid, n]) => { const c = all.find((x) => x.id === cid); return `<div class="kv"><span>${e(c ? label(c) : ref(cid))}</span><span><button type="button" class="btn-ghost ca-sm open-commission" data-cid="${e(cid)}">${n} unread · open</button></span></div>`; }).join('') : '<p class="link-status" style="margin:0;">None.</p>'}
      <label class="field-label" style="margin-top:12px;">In their "Waiting on you" box right now</label>
      ${!acct ? '<p class="link-status" style="margin:0;">Couldn\'t load just now.</p>' : turnLines.length ? turnLines.map(({ v, t }) => `<div class="kv"><span>${e(TL[t.kind] || t.kind)}${t.note ? ' — ' + e(t.note) : ''}</span><span><button type="button" class="btn-ghost ca-sm open-commission" data-cid="${e(v.id)}">${e(ref(v.id))} · manage</button></span></div>`).join('') : '<p class="link-status" style="margin:0;">Nothing is waiting for them.</p>'}

      <label class="field-label" style="margin-top:16px;">Characters (${live.length})</label>
      <div id="caChars">${live.map((ch) => `<div class="ca-char" data-ch="${e(ch.id)}">
        <div class="ca-row" style="justify-content:space-between;"><h4>${e(ch.name)}</h4><span class="link-status" style="margin:0;">${ch.source === 'studio' ? 'Added by you' : ch.source === 'brief' ? 'From a brief' : 'Added by the client'}</span></div>
        <input type="text" maxlength="80" value="${e(ch.name)}" data-name style="margin-top:6px;">
        <textarea rows="3" maxlength="2000" data-desc placeholder="Description" style="margin-top:6px;">${e(ch.description || '')}</textarea>
        <div class="ca-refs">${(ch.character_refs || []).sort((a, b) => a.created_at.localeCompare(b.created_at)).map((r) => urls[r.file_path] ? `<div class="ca-ref"><a href="${e(urls[r.file_path])}" target="_blank" rel="noopener"><img src="${e(urls[r.file_path])}" alt="" loading="lazy"></a><span>${r.uploaded_by === 'studio' ? 'you' : 'client'}</span><button type="button" data-delref="${e(r.id)}" data-path="${e(r.file_path)}" aria-label="Delete reference">×</button></div>` : '').join('') || '<span class="link-status" style="margin:0;">No reference images.</span>'}</div>
        <div class="ca-links">${all.map((c) => `<label><input type="checkbox" data-link="${e(c.id)}" ${(ch.commission_characters || []).some((l) => l.commission_id === c.id) ? 'checked' : ''}> In ${e(label(c))} <span style="color:var(--lilac-dim);">(${e(String(c.status).replace('_', ' '))})</span></label>`).join('')}</div>
        <div class="ca-row">
          <button type="button" class="btn-ghost ca-sm" data-save>Save</button>
          <label class="btn-ghost ca-sm ca-file">Add references<input type="file" multiple accept="image/jpeg,image/png,image/webp,image/gif" data-up></label>
          <button type="button" class="btn-ghost ca-sm" data-archive>Remove from their list</button>
        </div>
        <div class="ca-msgline" data-msg role="status"></div>
      </div>`).join('') || '<p class="link-status" style="margin:0;">No characters saved yet.</p>'}</div>
      ${archived.length ? `<div class="meta" style="margin-top:8px;">Removed: ${archived.map((ch) => `${e(ch.name)} <button type="button" class="linkish" data-restore="${e(ch.id)}" style="background:none;border:0;color:var(--bronze-bright);text-decoration:underline;cursor:pointer;">restore</button>`).join(', ')}</div>` : ''}
      <div class="ca-char">
        <h4>Add a character for them</h4>
        <input type="text" maxlength="80" id="caNewName" placeholder="Name" style="margin-top:8px;">
        <textarea rows="2" maxlength="2000" id="caNewDesc" placeholder="Description (optional)" style="margin-top:6px;"></textarea>
        <div class="ca-row" style="margin-top:6px;"><button type="button" class="btn-ghost ca-sm" id="caNewBtn">Add character</button></div>
        <div class="ca-msgline" id="caNewMsg" role="status"></div>
      </div>`;

    box.querySelectorAll('.open-commission').forEach((b) => b.addEventListener('click', () => {
      const c = (typeof allCommissions !== 'undefined' ? allCommissions : []).find((x) => x.id === b.dataset.cid);
      if (c && typeof openPanel === 'function') openPanel(c);
    }));
    const again = () => wireClient(cl, comms);
    box.querySelectorAll('[data-ch]').forEach((card) => {
      const id = card.dataset.ch;
      const msg = (t, bad) => { const m = card.querySelector('[data-msg]'); m.textContent = t; m.className = 'ca-msgline' + (bad ? ' err' : ''); };
      card.querySelector('[data-save]').addEventListener('click', async () => {
        const name = card.querySelector('[data-name]').value.trim();
        if (!name) return msg('A character needs a name.', true);
        const { error } = await sb.from('client_characters').update({ name, description: card.querySelector('[data-desc]').value.trim() || null, updated_at: new Date().toISOString() }).eq('id', id);
        if (error) return msg(/duplicate|unique/i.test(error.message) ? 'They already have a character with that name.' : 'Not saved: ' + error.message, true);
        msg('Saved.');
      });
      card.querySelector('[data-archive]').addEventListener('click', async () => {
        if (!confirm('Remove this character from the client\'s list? You can restore it later.')) return;
        const { error } = await sb.from('client_characters').update({ archived_at: new Date().toISOString() }).eq('id', id);
        if (error) return msg('Not removed: ' + error.message, true);
        again();
      });
      card.querySelectorAll('[data-link]').forEach((cb) => cb.addEventListener('change', async () => {
        const cid = cb.dataset.link;
        const { error } = cb.checked
          ? await sb.from('commission_characters').upsert({ commission_id: cid, character_id: id }, { onConflict: 'commission_id,character_id' })
          : await sb.from('commission_characters').delete().eq('commission_id', cid).eq('character_id', id);
        if (error) { cb.checked = !cb.checked; return msg('Not saved: ' + error.message, true); }
        msg(cb.checked ? 'Added to that piece.' : 'Taken off that piece.');
      }));
      card.querySelectorAll('[data-delref]').forEach((b) => b.addEventListener('click', async () => {
        if (!confirm('Delete this reference image? The client will no longer see it.')) return;
        const { error } = await sb.from('character_refs').delete().eq('id', b.dataset.delref);
        if (error) return msg('Not deleted: ' + error.message, true);
        // Remove the file too, unless it is a commission's own file that this reference points at.
        if (String(b.dataset.path).startsWith('characters/')) await sb.storage.from(BUCKET).remove([b.dataset.path]);
        again();
      }));
      card.querySelector('[data-up]').addEventListener('change', async (ev) => {
        const files = [...ev.target.files]; ev.target.value = '';
        for (const [i, f] of files.entries()) {
          if (!/^image\/(jpeg|png|webp|gif)$/.test(f.type)) { msg(`${f.name} isn't an image (JPG, PNG, WebP or GIF).`, true); continue; }
          msg(`Uploading ${i + 1} of ${files.length}…`);
          const path = `characters/${id}/${Date.now()}-${f.name.replace(/[^A-Za-z0-9._-]+/g, '_').slice(-80)}`;
          const up = await sb.storage.from(BUCKET).upload(path, f, { contentType: f.type });
          if (up.error) return msg('Upload failed: ' + up.error.message, true);
          const { error } = await sb.from('character_refs').insert({ character_id: id, file_path: path, uploaded_by: 'studio' });
          if (error) return msg('Not saved: ' + error.message, true);
        }
        again();
      });
    });
    box.querySelectorAll('[data-restore]').forEach((b) => b.addEventListener('click', async () => {
      const { error } = await sb.from('client_characters').update({ archived_at: null }).eq('id', b.dataset.restore);
      if (error) alert(/duplicate|unique/i.test(error.message) ? 'They already have a character with that name. Rename that one first.' : 'Not restored: ' + error.message);
      again();
    }));
    document.getElementById('caNewBtn').addEventListener('click', async () => {
      const name = document.getElementById('caNewName').value.trim();
      const m = document.getElementById('caNewMsg');
      if (!name) { m.textContent = 'A character needs a name.'; m.className = 'ca-msgline err'; return; }
      const { error } = await sb.from('client_characters').insert({ email, name, description: document.getElementById('caNewDesc').value.trim() || null, source: 'studio' });
      if (error) { m.textContent = /duplicate|unique/i.test(error.message) ? 'They already have a character with that name.' : 'Not saved: ' + error.message; m.className = 'ca-msgline err'; return; }
      again();
    });
  }

  window.cqAcct = { commissionSection, wireCommission, clientSection, wireClient };
})();
