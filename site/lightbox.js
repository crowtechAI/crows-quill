// Shared image viewer (same lightbox as the commission tracking page).
// openLightbox([{ url, name, caption }], startIndex, openerElement)
function openLightbox(items, start, opener) {
  if (!items || !items.length) return;
  if (!document.getElementById('cqLbStyle')) {
    const st = document.createElement('style'); st.id = 'cqLbStyle';
    st.textContent = `
      .cq-lb { position:fixed; inset:0; z-index:9999; display:flex; align-items:center; justify-content:center; padding:20px;
        background:rgba(8,5,12,.88); -webkit-backdrop-filter:blur(7px); backdrop-filter:blur(7px); animation:cqLbIn .18s ease; transition:opacity .16s; }
      .cq-lb.closing { opacity:0; }
      .cq-lb-fig { margin:0; display:flex; flex-direction:column; align-items:center; gap:12px; max-width:100%; }
      .cq-lb-img { display:block; max-width:min(92vw,1100px); max-height:80vh; object-fit:contain; border-radius:10px;
        box-shadow:0 28px 90px rgba(0,0,0,.7), 0 0 0 1px rgba(255,255,255,.08);
        opacity:0; transform:scale(.985); transition:opacity .22s, transform .22s; -webkit-user-drag:none; user-select:none; }
      .cq-lb.ready .cq-lb-img { opacity:1; transform:none; }
      .cq-lb-cap { color:#cfc6d8; font:500 13px/1.4 system-ui,-apple-system,sans-serif; letter-spacing:.02em; text-align:center; min-height:18px; }
      .cq-lb button { font-family:inherit; cursor:pointer; color:#fff; background:rgba(255,255,255,.09); border:1px solid rgba(255,255,255,.2); border-radius:50%; transition:background .15s; }
      .cq-lb button:hover { background:rgba(255,255,255,.2); }
      .cq-lb button:focus-visible { outline:2px solid #d9b873; outline-offset:2px; }
      .cq-lb-x { position:absolute; top:14px; right:16px; width:44px; height:44px; font-size:26px; line-height:1; }
      .cq-lb-nav { position:absolute; top:50%; transform:translateY(-50%); width:46px; height:46px; font-size:28px; line-height:1; }
      .cq-lb-prev { left:14px; } .cq-lb-next { right:14px; }
      @keyframes cqLbIn { from { opacity:0; } to { opacity:1; } }
      @media (max-width:600px) { .cq-lb { padding:12px; } .cq-lb-nav { width:40px; height:40px; top:auto; bottom:18px; transform:none; } .cq-lb-img { max-height:74vh; } }
      @media (prefers-reduced-motion:reduce) { .cq-lb, .cq-lb-img { animation:none; transition:none; } }`;
    document.head.appendChild(st);
  }
  let i = Math.max(0, Math.min(start || 0, items.length - 1));
  const multi = items.length > 1;
  const root = document.createElement('div');
  root.className = 'cq-lb';
  root.setAttribute('role', 'dialog'); root.setAttribute('aria-modal', 'true'); root.setAttribute('aria-label', 'Image viewer');
  root.innerHTML = `<button class="cq-lb-x" type="button" aria-label="Close">&times;</button>
    ${multi ? '<button class="cq-lb-nav cq-lb-prev" type="button" aria-label="Previous image">&#8249;</button><button class="cq-lb-nav cq-lb-next" type="button" aria-label="Next image">&#8250;</button>' : ''}
    <figure class="cq-lb-fig"><img class="cq-lb-img" alt="" draggable="false"><figcaption class="cq-lb-cap"></figcaption></figure>`;
  document.body.appendChild(root);
  const img = root.querySelector('.cq-lb-img'), cap = root.querySelector('.cq-lb-cap'), xBtn = root.querySelector('.cq-lb-x');
  const prevOverflow = document.body.style.overflow;
  document.body.style.overflow = 'hidden';

  const show = n => {
    i = (n + items.length) % items.length;
    root.classList.remove('ready');
    img.onload = () => root.classList.add('ready');
    img.onerror = () => root.classList.add('ready');
    img.src = items[i].url;
    img.alt = items[i].name || 'Progress image';
    cap.textContent = [multi ? `${i + 1} / ${items.length}` : '', items[i].caption || ''].filter(Boolean).join(' · ');
  };
  let closed = false;
  const close = () => {
    if (closed) return; closed = true;
    document.removeEventListener('keydown', onKey, true);
    root.classList.add('closing');
    setTimeout(() => { root.remove(); document.body.style.overflow = prevOverflow; if (opener && opener.focus) opener.focus(); }, 170);
  };
  const onKey = e => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
    else if (multi && e.key === 'ArrowLeft') { e.preventDefault(); show(i - 1); }
    else if (multi && e.key === 'ArrowRight') { e.preventDefault(); show(i + 1); }
    else if (e.key === 'Tab') {
      const f = [...root.querySelectorAll('button')], at = f.indexOf(document.activeElement);
      e.preventDefault(); f[(at + (e.shiftKey ? -1 : 1) + f.length) % f.length].focus();
    }
  };
  document.addEventListener('keydown', onKey, true);
  root.addEventListener('click', e => { if (e.target === root || e.target.classList.contains('cq-lb-fig')) close(); });
  xBtn.addEventListener('click', close);
  if (multi) {
    root.querySelector('.cq-lb-prev').addEventListener('click', e => { e.stopPropagation(); show(i - 1); });
    root.querySelector('.cq-lb-next').addEventListener('click', e => { e.stopPropagation(); show(i + 1); });
    let sx = null;
    root.addEventListener('touchstart', e => { sx = e.touches[0].clientX; }, { passive: true });
    root.addEventListener('touchend', e => {
      if (sx === null) return; const dx = e.changedTouches[0].clientX - sx; sx = null;
      if (Math.abs(dx) > 50) show(i + (dx < 0 ? 1 : -1));
    }, { passive: true });
  }
  show(i);
  xBtn.focus();
}
