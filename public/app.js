// MF Mini App — plain JS, no framework, so it opens fast on any phone.
(() => {
  'use strict';
  const TG = window.Telegram && window.Telegram.WebApp;
  const initData = (TG && TG.initData) || new URLSearchParams(location.hash.slice(1)).get('tgWebAppData') || '';
  const $page = document.getElementById('page');
  const $nav = document.getElementById('nav');
  const $toast = document.getElementById('toast');

  let me = null;
  let tab = new URLSearchParams(location.search).get('tab') || 'home';
  let timers = [];

  // Show any unexpected error instead of a button that silently does nothing.
  window.addEventListener('error', (e) => { try { toast('⚠️ خطأ: ' + (e.message || 'غير معروف'), true); } catch (_) {} });
  window.addEventListener('unhandledrejection', (e) => { try { toast('⚠️ ' + ((e.reason && e.reason.message) || 'صار خطأ'), true); } catch (_) {} });

  // ---------- helpers
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (n) => Number(n || 0).toLocaleString('en-US', { maximumFractionDigits: 3 });
  // ---------- sounds: made on the fly with Web Audio (no files, no delay). Members can mute them.
  const sfx = (() => {
    let ctx = null;
    let on = true;
    try { on = localStorage.getItem('mf_sound') !== '0'; } catch (_) {}
    const ac = () => {
      if (!ctx) { const A = window.AudioContext || window.webkitAudioContext; if (!A) return null; ctx = new A(); }
      if (ctx.state === 'suspended') ctx.resume();
      return ctx;
    };
    // One short tone: frequency, start offset, length, volume, wave type, optional slide.
    const tone = (f, at, len, vol = 0.12, type = 'sine', to = null) => {
      const c = ac(); if (!c) return;
      const t = c.currentTime + at, o = c.createOscillator(), g = c.createGain();
      o.type = type; o.frequency.setValueAtTime(f, t);
      if (to) o.frequency.exponentialRampToValueAtTime(to, t + len);
      g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(vol, t + 0.01); g.gain.exponentialRampToValueAtTime(0.0001, t + len);
      o.connect(g).connect(c.destination); o.start(t); o.stop(t + len + 0.02);
    };
    const play = {
      tap: () => tone(1200, 0, 0.05, 0.06, 'triangle', 700),
      tab: () => tone(660, 0, 0.07, 0.07, 'sine', 990),
      success: () => { tone(660, 0, 0.12, 0.1); tone(990, 0.09, 0.18, 0.1); },
      coin: () => { tone(988, 0, 0.09, 0.12, 'square'); tone(1319, 0.08, 0.32, 0.1, 'square'); tone(2637, 0.08, 0.25, 0.03); },
      error: () => { tone(220, 0, 0.14, 0.12, 'sawtooth', 160); tone(180, 0.12, 0.18, 0.1, 'sawtooth', 120); },
      open: () => tone(440, 0, 0.12, 0.07, 'sine', 880),
    };
    return {
      play(n) { if (on && play[n]) try { play[n](); } catch (_) {} },
      get on() { return on; },
      toggle() { on = !on; try { localStorage.setItem('mf_sound', on ? '1' : '0'); } catch (_) {} if (on) play.success(); return on; },
    };
  })();
  const haptic = (t = 'light') => { sfx.play('tap'); try { TG.HapticFeedback.impactOccurred(t); } catch (_) {} };
  const notify = (t) => { sfx.play(t === 'success' ? 'success' : t === 'error' ? 'error' : 'tap'); try { TG.HapticFeedback.notificationOccurred(t); } catch (_) {} };

  function toast(msg, err) {
    $toast.textContent = msg;
    $toast.className = 'toast' + (err ? ' err' : '');
    $toast.hidden = false;
    clearTimeout(toast.t);
    toast.t = setTimeout(() => ($toast.hidden = true), 2600);
  }

  async function api(path, body = {}) {
    const r = await fetch('/api/' + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-init-data': initData },
      body: JSON.stringify(body),
    });
    const data = await r.json().catch(() => ({ ok: false, message: 'صار خطأ بالاتصال' }));
    if (!data.ok) {
      const e = new Error(data.message || 'صار خطأ'); e.code = data.code; throw e;
    }
    return data;
  }

  function openLink(url) {
    if (!url) return;
    if (TG && /^https:\/\/t\.me\//i.test(url)) TG.openTelegramLink(url);
    else if (TG) TG.openLink(url);
    else window.open(url, '_blank');
  }

  function timeLeft(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
    return [h, m, x].map((v) => String(v).padStart(2, '0')).join(':');
  }
  function ago(t) {
    const d = Math.floor((Date.now() - t) / 60000);
    if (d < 1) return 'هسه';
    if (d < 60) return `قبل ${d} دقيقة`;
    if (d < 1440) return `قبل ${Math.floor(d / 60)} ساعة`;
    return new Date(t).toLocaleDateString('ar-IQ');
  }
  const clearTimers = () => { timers.forEach(clearInterval); timers = []; };
  const render = (html) => { clearTimers(); $page.innerHTML = `<div class="page-enter" style="display:contents">${html}</div>`; window.scrollTo(0, 0); };

  // ---------- nav (lucide-style icons, inline)
  const ICONS = {
    home: '<path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>',
    tasks: '<circle cx="8" cy="8" r="6"/><path d="M18.09 10.37A6 6 0 1 1 10.34 18"/><path d="M7 6h1v4"/><path d="m16.71 13.88.7.71-2.82 2.82"/>',
    store: '<path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/>',
    fund: '<path d="M3 3v18h18"/><path d="m19 9-5 5-4-4-3 3"/>',
    refs: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>',
    history: '<path d="M8 21h12a2 2 0 0 0 2-2v-2H10v2a2 2 0 1 1-4 0V5a2 2 0 1 0-4 0v3h4"/><path d="M19 17V5a2 2 0 0 0-2-2H4M15 8h-5M15 12h-5"/>',
    top: '<path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0z"/><path d="M17 5h3v2a3 3 0 0 1-3 3M7 5H4v2a3 3 0 0 0 3 3"/>',
    admin: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
  };
  // الرشق sits in the middle as a big button; admins reach الإدارة from the ⚙️ on the home page.
  function drawNav() {
    const last = me && me.leaderboard ? ['top', 'المتصدرين'] : ['refs', 'الدعوات'];
    const items = [['home', 'الرئيسية'], ['tasks', 'تجميع'], ['store', 'الرشق'], ['fund', 'التمويل'], last];
    $nav.innerHTML = items.map(([k, l]) => `<button class="nav-item ${k === 'store' ? 'nav-fab' : ''} ${tab === k ? 'active' : ''}" data-tab="${k}">
      <span class="nav-ico"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONS[k]}</svg></span><span>${l}</span></button>`).join('');
    $nav.hidden = false;
  }
  $nav.addEventListener('click', (e) => {
    const b = e.target.closest('[data-tab]');
    if (!b) return;
    sfx.play('tab'); try { TG.HapticFeedback.selectionChanged(); } catch (_) {}
    collectSub = null;
    go(b.dataset.tab);
  });
  // "🔙" on sub pages: back to the تجميع النقاط menu (or wherever the user came from).
  const backBtn = () => '<button class="back-btn" data-back>🔙 رجوع</button>';
  $page.addEventListener('click', (e) => {
    if (!e.target.closest('[data-back]')) return;
    haptic();
    if (tab === 'tasks' && collectSub) { collectSub = null; pageTasks(); } else go(prevTab === tab ? 'home' : prevTab || 'home');
  });

  let prevTab = 'home', collectSub = null;
  function go(t, sub) {
    if (t !== tab) prevTab = tab;
    if (t === 'tasks' && (tab !== 'tasks' || sub)) collectSub = sub || null;
    tab = t;
    drawNav();
    ({ home: pageHome, tasks: pageTasks, store: pageStore, fund: pageFund, refs: pageRefs, history: pageHistory, admin: pageAdmin, top: pageTop, wheel: pageWheel, news: pageNews, vip: pageVip, transfer: pageTransfer, support: pageSupport }[t] || pageHome)();
    newsFab();
  }

  // ---------- colors: the admin picks the theme; remembered so the next open has no flash
  const THEME_BG = { gold: '#0b1222', violet: '#0d0a1c', ocean: '#06101d', emerald: '#05140f' };
  function setTheme(t) {
    if (!THEME_BG[t]) t = 'gold';
    document.documentElement.dataset.theme = t;
    try { localStorage.setItem('mf_theme', t); } catch (_) {}
    try { TG.setHeaderColor(THEME_BG[t]); TG.setBackgroundColor(THEME_BG[t]); TG.setBottomBarColor && TG.setBottomBarColor(THEME_BG[t]); } catch (_) {}
  }
  try { setTheme(localStorage.getItem('mf_theme') || 'gold'); } catch (_) {}

  // ---------- boot + gates
  async function boot() {
    if (TG) { TG.ready(); TG.expand(); setTheme(document.documentElement.dataset.theme); }
    if (!initData) return render(`<div class="gate"><div class="big">📱</div><h2>افتح البوت من تيليجرام</h2><p class="muted">هذا التطبيق يشتغل داخل تيليجرام فقط.</p></div>`);
    try {
      const data = await api('me');
      if (data.gate) return showGate(data.gate);
      me = data;
      setTheme(me.theme);
      const sp = (TG && TG.initDataUnsafe && TG.initDataUnsafe.start_param) || '';
      const START = { store: 'store', rashq: 'store', wheel: 'wheel', fund: 'fund', refs: 'refs', top: 'top' };
      if (!boot.done && START[sp]) tab = START[sp];
      go(tab === 'admin' && !me.isAdmin ? 'home' : tab);
      if (!boot.done) {
        if (sp.startsWith('code_')) codeSheet(sp.slice(5));
        else if (sp === 'vip') vipSheet();
        else if (sp === 'support') supportSheet();
        else if (sp === 'transfer') transferSheet();
        else if (sp === 'stars') { openStarsNext = true; go('store'); }
        else if (sp === 'news') go('news');
        // A new update this member hasn't seen: full screen, to the end.
        if (me.whatsNew) newsViewer(me.whatsNew, { forced: true });
      }
      boot.done = true;
    } catch (e) {
      render(`<div class="gate"><div class="big">⚠️</div><h2>${esc(e.message)}</h2><button class="btn btn-primary" id="retry">إعادة المحاولة</button></div>`);
      document.getElementById('retry').onclick = boot;
    }
  }

  function showGate(g) {
    $nav.hidden = true;
    if (g.type === 'banned') return render(`<div class="gate"><div class="big">🚫</div><h2>حسابك محظور</h2>${g.reason ? `<p class="muted">${esc(g.reason)}</p>` : ''}</div>`);
    if (g.type === 'maintenance') return render(`<div class="gate"><div class="big">🔧</div><h2>البوت بالصيانة</h2><p class="muted">ارجع بعد شوية، نشتغل على تحديث 🔥</p></div>`);
    if (g.type === 'captcha') return drawCaptcha(g.captcha);
    if (g.type === 'forced') {
      render(`<div class="gate"><div class="big">📢</div><h2>اشترك بالقنوات أولاً</h2><p class="muted">حتى تكدر تستخدم البوت لازم تشترك بهاي القنوات:</p>
        ${g.chats.map((c, i) => `<button class="btn btn-secondary" data-i="${i}">📢 ${esc(c.title)}</button>`).join('')}
        <button class="btn btn-primary" id="check">✅ اشتركت، تحقق</button></div>`);
      $page.querySelectorAll('[data-i]').forEach((b) => (b.onclick = () => openLink(g.chats[b.dataset.i].url)));
      document.getElementById('check').onclick = async (ev) => {
        ev.target.disabled = true;
        try {
          const r = await api('forced/check');
          if (r.ok) { notify('success'); boot(); } else { notify('error'); toast('بعدك ما مشترك بكل القنوات', true); showGate({ type: 'forced', chats: r.chats }); }
        } catch (e) { toast(e.message, true); ev.target.disabled = false; }
      };
    }
  }

  function drawCaptcha(c) {
    render(`<div class="gate"><div class="big">🤖</div><h2>تأكيد إنك إنسان</h2><p class="muted" style="font-size:17px;font-weight:800;color:#fff">${esc(c.question)}</p>
      <div class="captcha-grid">${c.options.map((o, i) => `<button data-a="${i}">${o}</button>`).join('')}</div></div>`);
    $page.querySelectorAll('[data-a]').forEach((b) => (b.onclick = async () => {
      haptic();
      try {
        const r = await api('captcha', { answer: Number(b.dataset.a) });
        if (r.ok) { notify('success'); boot(); } else { notify('error'); toast('غلط، جرّب مرة ثانية', true); drawCaptcha(r.captcha); }
      } catch (e) { toast(e.message, true); }
    }));
  }

  async function refreshMe() {
    try { const d = await api('me'); if (!d.gate) me = d; } catch (_) {}
  }

  // ---------- home
  function pageHome() {
    const u = me.user, d = me.daily, L = me.level, B = me.bonus;
    const initial = esc((u.firstName || u.username || '؟').charAt(0).toUpperCase());
    const streak = d.rewards.map((r, i) => {
      const n = i + 1;
      const cls = d.canClaim ? (n < d.day ? 'done' : n === d.day ? 'now' : '') : (n <= d.day ? 'done' : '');
      return `<i class="${cls}">${n === d.rewards.length && cls !== 'done' && cls !== 'now' ? '🎁' : fmt(r)}</i>`;
    }).join('');
    const orderRow = (o) => {
      const [i, l] = ORDER_STATUS[o.status] || ['•', o.status];
      const pct = o.status === 'processing' && o.remains != null ? Math.round(((o.quantity - o.remains) / o.quantity) * 100) : null;
      return `<div class="ord"><span class="ord-ic">${i}</span><span class="ord-m"><b><bdi>${esc(o.service)}</bdi> × ${fmt(o.quantity)}</b>
        <small>${l}${pct != null ? ` · ${fmt(o.quantity - o.remains)} من ${fmt(o.quantity)}` : ` · ${ago(o.at)}`}</small>
        ${pct != null ? `<span class="bar"><i style="width:${pct}%"></i></span>` : ''}</span></div>`;
    };
    render(`
      <div class="top-row">
        <div class="me-head">
          ${u.photo ? `<img class="me-av" src="${esc(u.photo)}" alt="">` : `<div class="me-av">${initial}</div>`}
          <div><strong>هلا <bdi>${esc(u.firstName || u.name)}</bdi> ${me.vip && me.vip.active ? '<span class="vip-tag">👑 VIP</span>' : '👋'}</strong><small>${L ? `${L.icon} المستوى ${esc(L.name)}` : `ID: ${u.id}`}</small></div>
        </div>
        <div class="top-acts">
          <button class="icon-btn" id="snd" aria-label="الأصوات">${sfx.on ? '🔊' : '🔇'}</button>
          <button class="icon-btn ib-img" id="support" aria-label="الدعم"><img src="/icons/support.svg" alt=""></button>
          ${me.newsChannel ? '<button class="icon-btn" id="news" aria-label="قناتنا">📢</button>' : ''}
          ${me.isAdmin ? '<button class="icon-btn" data-go="admin" aria-label="الإدارة">⚙️</button>' : ''}
        </div>
      </div>

      <section class="bal-card">
        <span class="bal-label">رصيدك</span>
        <div class="bal-num">${fmt(u.points)} <small>نقطة</small></div>
        ${L ? `<div class="lv-row"><span>${L.icon} ${esc(L.name)}</span><span>${L.next ? `باقي ${fmt(L.next.need)} نقطة لـ${esc(L.next.name)} ${L.next.icon}` : 'أعلى مستوى 🔥'}</span></div>
        <span class="lv-bar"><i style="width:${Math.round(L.progress * 100)}%"></i></span>` : ''}
        <div class="bal-acts"><button id="buyStars">⭐ اشحن</button><button data-go="store">⚡ ارشق</button></div>
      </section>

      ${me.gift ? `<button class="card gift-card" id="gift"><span class="gift-ic"><img src="/icons/gift.svg" alt=""></span><span><b>عندك هدية ${fmt(me.gift.points)} نقطة!</b><small>أهلاً برجعتك 💛 استلمها قبل ما تنتهي</small></span><span class="pts-pill">استلم</span></button>` : ''}

      ${me.news && me.news.latest && Date.now() - me.news.latest.at < 14 * 864e5 ? `<button class="card news-card" data-go="news"><span class="news-spark"><img src="/icons/news.svg" alt=""></span><span><b>${me.news.unseen ? 'تحديث جديد!' : 'آخر تحديث'} · ${esc(me.news.latest.title)}</b><small>شوف كل الإضافات الجديدة بالصور والشرح</small></span><span class="arrow">←</span></button>` : ''}

      <div class="feat">
        ${me.vip && me.vip.enabled ? `<button class="ft ft-vip ${me.vip.active ? 'on' : ''}" data-go="vip"><span class="ft-ic"><img src="/icons/vip.svg" alt=""></span><b>${me.vip.active ? 'عضويتي VIP' : 'صير VIP'}</b><small>${me.vip.active ? 'مزاياك فعالة 💛' : 'كل شي أرخص'}</small></button>` : ''}
        ${me.wheel && me.wheel.enabled ? `<button class="ft ft-wheel" data-go="wheel"><span class="ft-ic"><img src="/icons/wheel.svg" alt=""></span><b>عجلة الحظ</b><small>${me.wheel.left ? `${me.wheel.left} لفة جاهزة` : 'ارجع باچر'}</small>${me.wheel.left ? `<em>${me.wheel.left}</em>` : ''}</button>` : ''}
        <button class="ft ft-code" id="tCode"><span class="ft-ic"><img src="/icons/code.svg" alt=""></span><b>كود هدية</b><small>نقاط أو خصم</small></button>
        ${me.transfer ? '<button class="ft ft-xfer" data-go="transfer"><span class="ft-ic"><img src="/icons/transfer.svg" alt=""></span><b>حوّل نقاط</b><small>لأي صديق</small></button>' : ''}
      </div>

      <div class="quick">
        <button class="q" data-sub="list"><i class="q1"><img src="/icons/tasks.svg" alt=""></i>المهام<em id="qTasks" hidden></em></button>
        <button class="q" data-sub="fund"><i class="q2"><img src="/icons/fund.svg" alt=""></i>قنوات ممولة<em id="qFund" hidden></em></button>
        <button class="q" data-go="refs"><i class="q3"><img src="/icons/invite.svg" alt=""></i>ادعُ صديق</button>
        <button class="q" data-go="history"><i class="q4"><img src="/icons/history.svg" alt=""></i>السجل</button>
      </div>

      <section class="card daily-card">
        <div class="card-head"><b class="ch-ic"><img src="/icons/daily.svg" alt="">الدخول اليومي</b><small>اليوم ${d.day || 1} من ${d.rewards.length}</small></div>
        <div class="daily-row"><div class="days">${streak}</div>
          ${d.canClaim ? '<button class="btn btn-primary btn-sm" id="claimDaily">استلم</button>' : `<span class="countdown" id="dailyCd">⏳ ${timeLeft(d.nextAt - Date.now())}</span>`}</div>
      </section>

      ${B ? `<button class="card bonus-card" data-sub="list">
        <div class="card-head"><b class="ch-ic"><img src="/icons/bonus.svg" alt="">بونص اليوم</b><small>${B.got ? '✅ أخذته' : `<span dir="ltr">+${fmt(B.reward)}</span> نقطة`}</small></div>
        <span class="muted">${B.got ? 'رجع باچر لبونص جديد' : `سوّي ${fmt(B.need)} مهام أو قنوات اليوم وتاخذ ${fmt(B.reward)} نقطة زيادة`}</span>
        <span class="bar"><i style="width:${Math.round((B.done / B.need) * 100)}%"></i></span><small class="muted">${fmt(B.done)} من ${fmt(B.need)}</small>
      </button>` : ''}

      ${me.orders && me.orders.length ? `<section class="card">
        <div class="card-head"><b>📦 آخر طلباتك</b><button class="link" data-go="store">الكل ←</button></div>
        ${me.orders.map(orderRow).join('')}</section>` : ''}

      ${me.leaderboard ? `<button class="card promo" data-go="top"><img class="promo-img" src="/icons/top.svg" alt=""><span><b>المتصدرين</b><small>تنافس على جوائز كل أسبوع</small></span><span class="arrow">←</span></button>` : ''}
    `);
    $page.querySelectorAll('[data-go]').forEach((b) => (b.onclick = () => { haptic(); go(b.dataset.go); }));
    $page.querySelectorAll('[data-sub]').forEach((b) => (b.onclick = () => { haptic(); go('tasks', b.dataset.sub); }));
    $page.querySelectorAll('img.me-av').forEach((img) => img.addEventListener('error', () => { img.outerHTML = `<div class="me-av">${initial}</div>`; }));
    document.getElementById('buyStars').onclick = () => { haptic(); openStarsNext = true; go('store'); };
    const news = document.getElementById('news');
    if (news) news.onclick = () => openLink('https://t.me/' + me.newsChannel.replace(/^@/, ''));
    const sup = document.getElementById('support');
    if (sup) sup.onclick = () => { haptic(); supportSheet(); };
    const bind = (id, fn) => { const el = document.getElementById(id); if (el) el.onclick = () => { haptic(); fn(); }; };
    bind('tCode', () => codeSheet());
    const gb = document.getElementById('gift');
    if (gb) gb.onclick = async () => {
      gb.disabled = true;
      try { const r = await api('gift/claim'); notify('success'); winPopup({ reward: r.points, text: 'هدية رجوعك 🎁' }); await refreshMe(); if (tab === 'home') pageHome(); }
      catch (e) { toast(e.message, true); gb.disabled = false; }
    };
    document.getElementById('snd').onclick = (e) => { const on = sfx.toggle(); e.currentTarget.textContent = on ? '🔊' : '🔇'; toast(on ? '🔊 الأصوات شغالة' : '🔇 الأصوات مطفية'); };
    const cb = document.getElementById('claimDaily');
    if (cb) cb.onclick = async () => {
      cb.disabled = true;
      try {
        const r = await api('daily/claim');
        notify('success'); winPopup({ reward: r.reward, text: `جائزة اليوم ${r.day} من الدخول اليومي${r.mult > 1 ? ` · VIP ×${r.mult} 👑` : ''}` });
        await refreshMe(); if (tab === 'home') pageHome();
      } catch (e) { toast(e.message, true); cb.disabled = false; }
    };
    const cd = document.getElementById('dailyCd');
    if (cd) timers.push(setInterval(() => {
      const left = d.nextAt - Date.now();
      if (left <= 0) { refreshMe().then(() => tab === 'home' && pageHome()); return; }
      cd.textContent = `⏳ ${timeLeft(left)}`;
    }, 1000));
    // Counts on the quick buttons load after the page shows, so the page never waits for them.
    api('tasks').then((t) => {
      if (tab !== 'home') return;
      const badge = (id, n) => { const el = document.getElementById(id); if (el && n) { el.textContent = n > 99 ? '99+' : n; el.hidden = false; } };
      badge('qTasks', t.tasks.filter((x) => !x.done).length);
      badge('qFund', (t.fund || []).length);
    }).catch(() => {});
  }

  // ---------- "+points" celebration: shows what was earned and what comes next
  function winPopup({ reward, text, bonus, next, onNext }) {
    const wrap = document.createElement('div');
    wrap.className = 'win-wrap';
    wrap.innerHTML = `<div class="win">
      <img class="win-coin" src="/icons/coin.svg" alt="">
      <h3 dir="ltr">+${fmt(reward)}</h3>
      <p>${esc(text || 'انضافت لرصيدك')}</p>
      ${bonus && bonus.paid ? `<div class="win-bonus">🎁 كملت ${fmt(bonus.need)} مهام اليوم! انضافت ${fmt(bonus.paid)} نقطة بونص</div>`
        : bonus && !bonus.got && bonus.done < bonus.need ? `<div class="win-bonus">🔥 ${fmt(bonus.done)} من ${fmt(bonus.need)} مهام اليوم · كمّل ${fmt(bonus.need - bonus.done)} وتاخذ ${fmt(bonus.reward)} نقطة بونص</div>` : ''}
      ${next ? `<div class="win-next"><span class="win-next-ic">${next.photo ? `<img src="${esc(next.photo)}" alt="">` : ''}📢</span><span><b>الجاية: <bdi>${esc(next.title)}</bdi></b><small><span dir="ltr">+${fmt(next.reward)}</span> نقطة</small></span></div>` : ''}
      <button class="btn btn-primary" data-x>${next ? 'الجاية ←' : 'تمام 👌'}</button>
    </div>`;
    document.body.appendChild(wrap);
    setTimeout(() => sfx.play('coin'), 120);
    wrap.querySelectorAll('img:not(.win-coin)').forEach((img) => img.addEventListener('error', () => img.remove()));
    const close = () => { wrap.remove(); if (onNext) onNext(); };
    wrap.onclick = (e) => { if (e.target === wrap || e.target.closest('[data-x]')) close(); };
  }

  // ---------- tasks
  const started = {};

  // ---------- تجميع النقاط: a menu that opens each way of earning
  async function pageTasks() {
    if (collectSub === 'list') return pageTaskList();
    if (collectSub === 'fund') return pageFundEarn();
    if (collectSub === 'daily') return pageDaily();
    render(`<h1 class="page-title title-ic"><img src="/icons/coin.svg" alt="">تجميع النقاط</h1><div class="loader"><span></span></div>`);
    let t;
    try { [t] = await Promise.all([api('tasks'), refreshMe()]); } catch (e) { return render(`<div class="empty"><b>⚠️</b>${esc(e.message)}</div>`); }
    if (tab !== 'tasks' || collectSub) return;
    const d = me.daily, B = me.bonus;
    const open = t.tasks.filter((x) => !x.done).length;
    const fundN = (t.fund || []).length;
    // Red count only when there's something left to do.
    const dot = (n) => (n > 0 ? `<span class="cc-dot">${n > 99 ? '99+' : n}</span>` : '');
    const card = (k, icon, title, sub, n, tone) => `<button class="cc ${tone}" data-cs="${k}">${dot(n)}<img class="cc-ic" src="/icons/${icon}.svg" alt=""><strong>${title}</strong><small>${sub}</small></button>`;
    render(`<h1 class="page-title title-ic"><img src="/icons/coin.svg" alt="">تجميع النقاط</h1><p class="page-sub">اختار طريقة واجمع نقاط تصرفها بالرشق والتمويل.</p>
      <section class="collect-hero">
        <img src="/icons/coin.svg" alt="">
        <div><span>رصيدك</span><b>${fmt(me.user.points)} <small>نقطة</small></b></div>
      </section>
      ${d.canClaim ? `<button class="cc-daily" data-cs="daily"><img src="/icons/daily.svg" alt=""><span><strong>جائزة الدخول اليومي جاهزة!</strong><small>اليوم ${d.day} · <span dir="ltr">+${fmt(d.rewards[d.day - 1])}</span> نقطة</small></span><span class="cc-go">استلم</span></button>` : ''}
      ${B ? `<div class="cc-bonus"><img src="/icons/bonus.svg" alt=""><span><strong>${B.got ? 'أخذت بونص اليوم ✅' : `بونص اليوم: <span dir="ltr">+${fmt(B.reward)}</span> نقطة`}</strong>
        <small>${B.got ? 'ارجع باچر لبونص جديد' : `سوّي ${fmt(B.need)} مهام أو قنوات · باقي ${fmt(B.need - B.done)}`}</small>
        <span class="bar"><i style="width:${Math.round((B.done / B.need) * 100)}%"></i></span></span></div>` : ''}
      <div class="cc-grid">
        ${card('list', 'tasks', 'المهام', open ? `${open} مهمة متاحة` : 'خلصتها كلها ✅', open, 't-red')}
        ${card('fund', 'fund', 'قنوات ممولة', fundN ? `${fundN} قناة تنطيك نقاط` : 'ماكو قنوات هسه', fundN, 't-blue')}
        ${card('refs', 'invite', 'ادعُ أصدقاءك', `${me.stats.refs} دعوة لحد هسه`, 0, 't-violet')}
        ${card('daily', 'daily', 'الدخول اليومي', d.canClaim ? 'جائزتك جاهزة 🎁' : 'استلمتها اليوم ✅', 0, 't-orange')}
        ${card('stars', 'stars', 'شحن بالنجوم', 'تنضاف فوراً', 0, 't-gold')}
        ${card('history', 'history', 'سجل النقاط', 'كل حركات رصيدك', 0, 't-green')}
      </div>
      <button class="card news-card" data-cs="news"><span class="news-spark"><img src="/icons/news.svg" alt=""></span><span><b>شنو الجديد بالبوت؟</b><small>كل الميزات الجديدة وشلون تربح منها أكثر</small></span><span class="arrow">←</span></button>`);
    $page.querySelectorAll('[data-cs]').forEach((b) => (b.onclick = async () => {
      haptic();
      const k = b.dataset.cs;
      if (k === 'refs' || k === 'history' || k === 'news') return go(k);
      if (k === 'stars') {
        try { const st = await api('store'); if (st.stars && st.stars.enabled) starsSheet(st.stars); else toast('الشحن بالنجوم متوقف حالياً', true); } catch (e) { toast(e.message, true); }
        return;
      }
      collectSub = k; pageTasks();
    }));
  }

  async function pageFundEarn() {
    render(`${backBtn()}<h1 class="page-title title-ic"><img src="/icons/fund.svg" alt="">قنوات ممولة</h1><div class="loader"><span></span></div>`);
    let d;
    try { d = await api('fund'); } catch (e) { return render(`${backBtn()}<div class="empty"><b>⚠️</b>${esc(e.message)}</div>`); }
    if (tab !== 'tasks' || collectSub !== 'fund') return;
    render(`${backBtn()}<h1 class="page-title title-ic"><img src="/icons/fund.svg" alt="">قنوات ممولة</h1><p class="page-sub">اشترك بالقناة، ارجع اضغط تحقق، وتنضافلك ${fmt(d.cfg.reward)} نقطة. إذا طلعت تنخصم.</p>
      ${fundOne(d.open)}`);
    bindJoins(d.open, pageFundEarn);
  }

  async function pageDaily() {
    await refreshMe();
    if (tab !== 'tasks' || collectSub !== 'daily') return;
    const d = me.daily;
    const streak = d.rewards.map((r, i) => { const n = i + 1; const cls = d.canClaim ? (n < d.day ? 'done' : n === d.day ? 'now' : '') : (n <= d.day ? 'done' : ''); return `<i class="${cls}">${fmt(r)}</i>`; }).join('');
    render(`${backBtn()}<h1 class="page-title title-ic"><img src="/icons/daily.svg" alt="">الدخول اليومي</h1><p class="page-sub">ادخل كل يوم، والجائزة تكبر يوم بعد يوم. إذا فوتت يوم ترجع من الأول.</p>
      <section class="hero-card"><div class="hero-art">🔥</div><div class="hero-body">
        <span class="label">اليوم ${d.day || 1} من ${d.rewards.length}</span>
        <h2>${d.canClaim ? `جائزتك: ${fmt(d.rewards[(d.day || 1) - 1])} نقطة` : 'استلمت جائزة اليوم ✅'}</h2>
        <div class="streak">${streak}</div>
        ${d.canClaim ? '<button class="btn btn-primary" id="claimD">🎁 استلم</button>' : `<span class="countdown" id="cdD">⏳ ${timeLeft(d.nextAt - Date.now())}</span>`}
      </div></section>`);
    const cb = document.getElementById('claimD');
    if (cb) cb.onclick = async () => { cb.disabled = true; try { const r = await api('daily/claim'); notify('success'); toast(`🎉 انضافت ${fmt(r.reward)} نقطة`); pageDaily(); } catch (e) { toast(e.message, true); cb.disabled = false; } };
    const cd = document.getElementById('cdD');
    if (cd) timers.push(setInterval(() => { const left = d.nextAt - Date.now(); if (left <= 0) return pageDaily(); cd.textContent = `⏳ ${timeLeft(left)}`; }, 1000));
  }

  async function pageTaskList() {
    render(`<h1 class="page-title title-ic"><img src="/icons/tasks.svg" alt="">المهام</h1><p class="page-sub">سوِّ المهمة واضغط تحقق حتى تنضاف نقاطك.</p><div class="loader"><span></span></div>`);
    let data;
    try { data = await api('tasks'); } catch (e) { return render(`<div class="empty"><b>⚠️</b>${esc(e.message)}</div>`); }
    if (tab !== 'tasks') return;
    const list = data.tasks.map((t) => {
      const ico = t.type === 'link' ? '🔗' : t.type === 'folder' ? '📁' : '📢';
      const go = t.type === 'link' ? 'افتح' : t.type === 'folder' ? 'أضف' : 'اشترك';
      return `<div class="task ${t.done ? 'done' : ''}" data-id="${t.id}">
        <div class="task-ico ${t.type === 'link' ? 'link' : ''}">${ico}</div>
        <div class="task-main"><strong>${esc(t.title)}</strong><span class="reward">+${fmt(t.reward)} نقطة</span></div>
        <div class="task-btns">${t.done ? '<span class="ok-mark">✅ تم</span>' : `
          <button class="btn btn-secondary btn-sm" data-open="${t.id}">${go}</button>
          <button class="btn btn-primary btn-sm" data-claim="${t.id}">${t.type === 'link' ? 'استلم' : 'تحقق'}</button>`}</div></div>`;
    }).join('');
    const fundList = data.fund || [];
    render(`${backBtn()}<h1 class="page-title title-ic"><img src="/icons/tasks.svg" alt="">المهام</h1><p class="page-sub">سوِّ المهمة واضغط تحقق حتى تنضاف نقاطك.</p>
      ${list}
      ${fundList.length ? `<h3 class="sec-title">📈 قنوات ممولة</h3>${joinRows(fundList)}` : ''}
      ${!list && !fundList.length ? '<div class="empty"><b>🎯</b>ماكو مهام هسه، ارجع بعدين</div>' : ''}
      ${data.tasks.length ? '<p class="muted" style="text-align:center">⚠️ إذا غادرت القناة بعد ما تاخذ النقاط، تنخصم منك.</p>' : ''}`);

    const byId = Object.fromEntries(data.tasks.map((t) => [t.id, t]));
    $page.querySelectorAll('[data-open]').forEach((b) => (b.onclick = async () => {
      const t = byId[b.dataset.open];
      haptic();
      openLink(t.url);
      if (t.type === 'link') { started[t.id] = Date.now(); api('tasks/start', { id: t.id }).catch(() => {}); }
    }));
    $page.querySelectorAll('[data-claim]').forEach((b) => (b.onclick = async () => {
      const t = byId[b.dataset.claim];
      if (t.type === 'link' && !started[t.id]) { toast('افتح الرابط أولاً', true); return; }
      b.disabled = true;
      try {
        const r = await api('tasks/claim', { id: t.id });
        notify('success'); winPopup({ reward: r.reward, text: `مهمة: ${t.title}`, bonus: r.bonus });
        refreshMe(); pageTaskList();
      } catch (e) { notify('error'); toast(e.message, true); b.disabled = false; }
    }));
    bindJoins(fundList, pageTaskList);
  }

  // ---------- store (funding)
  const ORDER_STATUS = { pending: ['⏳', 'بالانتظار'], processing: ['⏳', 'قيد التنفيذ'], completed: ['✅', 'اكتمل'], partial: ['⚠️', 'جزئي'], canceled: ['❌', 'ملغي'], failed: ['❌', 'فشل'] };
  let storeCat = null;
  const CAT_ICON = { 'أعضاء': '👥', 'مشاهدات': '👁', 'تفاعلات': '❤️', 'تحويلات': '🔁', 'تعليقات': '💬', 'تعزيزات': '🚀', 'تصويت': '🗳', 'ستوري': '📸', 'بوتات': '🤖', 'أخرى': '✨' };
  const BADGE = { popular: ['🔥 الأكثر طلباً', 'b-pop'], fast: ['⚡ سريع', 'b-fast'] };
  let storeQuery = '';
  async function pageStore() {
    render(`<h1 class="page-title title-ic"><img src="/icons/rashq.svg" alt="">الرشق</h1><div class="loader"><span></span></div>`);
    let d;
    try { d = await api('store'); } catch (e) { return render(`<div class="empty"><b>⚠️</b>${esc(e.message)}</div>`); }
    if (tab !== 'store') return;
    if (!d.categories.includes(storeCat)) storeCat = d.categories[0] || null;
    const svcCard = (v) => {
      const b = BADGE[v.badge];
      return `<button class="svc ${v.badge === 'popular' ? 'svc-hot' : ''} ${v.vipOnly ? 'svc-vip' : ''}" data-svc="${v.id}">
        ${v.vipOnly ? '<span class="svc-badge vip">👑 حصري VIP</span>' : b ? `<span class="svc-badge ${b[1]}">${b[0]}</span>` : ''}
        <span class="svc-ic">${CAT_ICON[v.category] || '✨'}</span>
        <span class="svc-main"><strong>${esc(v.name)}</strong>
          <span class="svc-chips">${v.desc ? `<span>${esc(v.desc)}</span>` : ''}<span>🔢 ${fmt(v.min)} – ${fmt(v.max)}</span></span></span>
        <span class="svc-price"><b>${fmt(v.price)}</b><small>نقطة / 1000</small></span></button>`;
    };
    const listHtml = () => {
      const q = storeQuery.trim().toLowerCase();
      const list = q ? d.services.filter((v) => (v.name + ' ' + v.category + ' ' + v.desc).toLowerCase().includes(q)) : d.services.filter((v) => v.category === storeCat);
      return `<p class="sec-note">${q ? `نتائج البحث · ${list.length}` : `${esc(storeCat || '')} · ${list.length} خدمة`}</p>`
        + (list.map(svcCard).join('') || '<div class="empty"><b>🔍</b>ما لقينا خدمة بهالاسم</div>');
    };
    const ordersHtml = d.orders.length ? d.orders.map((o) => {
      const [i, l] = ORDER_STATUS[o.status] || ['•', o.status];
      const pct = o.status === 'processing' && o.remains != null ? Math.round(((o.quantity - o.remains) / o.quantity) * 100) : null;
      const acts = (o.canCancel ? `<button class="btn btn-danger btn-sm" data-ocancel="${o.id}">إلغاء</button>` : '')
        + (['completed', 'partial'].includes(o.status) && o.serviceId ? `<button class="btn btn-secondary btn-sm" data-oagain="${o.id}">🔁 مثله</button>` : '');
      return `<div class="ord"><span class="ord-ic">${i}</span><span class="ord-m"><b><bdi>${esc(o.service)}</bdi> × ${fmt(o.quantity)}</b>
        <small>${l} · ${ago(o.at)} · ${fmt(o.cost)} نقطة${o.discount ? ` (خصم ${o.discount}%)` : ''}${o.refunded ? ` · رجع ${fmt(o.refunded)}` : ''}${pct != null ? ` · ${pct}%` : ''}${o.cancelAsked ? ' · ⏳ طلبت إلغاء' : ''}</small>
        ${pct != null ? `<span class="bar"><i style="width:${pct}%"></i></span>` : ''}</span>${acts ? `<span class="task-btns">${acts}</span>` : ''}</div>`;
    }).join('') : '<p class="muted">ما سويت طلبات بعد.</p>';
    render(`<div class="top-row"><h1 class="page-title title-ic"><img src="/icons/rashq.svg" alt="">الرشق</h1><span class="pts-pill">💰 ${fmt(d.points)}</span></div>
      ${!d.open ? '<div class="card" style="border-color:rgba(239,68,68,.5)">⛔ الرشق متوقف مؤقتاً، ارجع بعد شوية.</div>' : ''}
      ${d.discount && d.discount.total ? `<div class="card disc-card">🔻 عندك خصم <b>${d.discount.total}%</b> على الرشق${d.discount.vip ? ' · 👑 VIP' : ''}${d.discount.code ? ` · 🎟 كود ${esc(d.discount.codeName)} (لطلب واحد)` : ''}</div>`
        : d.vip && d.vip.enabled && !d.vip.active ? `<button class="card promo" id="vipPromo"><img class="promo-img" src="/icons/vip.svg" alt=""><span><b>خصم ${d.vip.perks.discount}% على كل طلب</b><small>صير VIP وارشق أرخص، ويا ${d.vip.perks.orders} طلب باليوم</small></span><span class="arrow">←</span></button>` : ''}
      ${d.services.length ? `
        <label class="search"><span>🔍</span><input id="sq" type="search" placeholder="دوّر على خدمة… (مثلاً مشاهدات)" value="${esc(storeQuery)}" autocomplete="off"></label>
        <div class="cats">${d.categories.map((k) => `<button class="cat ${k === storeCat && !storeQuery ? 'on' : ''}" data-cat="${esc(k)}"><i>${CAT_ICON[k] || '✨'}</i>${esc(k)}</button>`).join('')}</div>
        <div id="svcList" class="svc-list">${listHtml()}</div>`
        : '<div class="empty"><b>🛠</b>نجهّز الخدمات، ارجع قريباً</div>'}
      ${d.stars && d.stars.enabled ? `<button class="card promo promo-stars" id="starsBtn"><img class="promo-img" src="/icons/stars.svg" alt=""><span><b>نقاطك ما تكفي؟</b><small>اشحن بالنجوم وتنضاف فوراً</small></span><span class="pts-pill">اشحن</span></button>` : ''}
      <div class="card"><div class="card-head"><b>📦 طلباتي</b></div>${ordersHtml}</div>`);
    const byId = Object.fromEntries(d.services.map((v) => [v.id, v]));
    const bindSvc = () => $page.querySelectorAll('[data-svc]').forEach((b) => (b.onclick = () => {
      haptic();
      const v = byId[b.dataset.svc];
      if (v.vipOnly && !(d.vip && d.vip.active)) { toast('💎 هاي الخدمة حصرية لأعضاء VIP'); return vipSheet(); }
      orderSheet(v, d);
    }));
    bindSvc();
    // Search and categories only redraw the list, so typing stays smooth.
    const box = document.getElementById('svcList');
    const sq = document.getElementById('sq');
    if (sq) sq.oninput = () => {
      storeQuery = sq.value;
      $page.querySelectorAll('[data-cat]').forEach((b) => b.classList.toggle('on', !storeQuery && b.dataset.cat === storeCat));
      box.innerHTML = listHtml(); bindSvc();
    };
    $page.querySelectorAll('[data-cat]').forEach((b) => (b.onclick = () => {
      haptic(); storeCat = b.dataset.cat; storeQuery = ''; if (sq) sq.value = '';
      $page.querySelectorAll('[data-cat]').forEach((x) => x.classList.toggle('on', x === b));
      box.innerHTML = listHtml(); bindSvc();
    }));
    const sb = document.getElementById('starsBtn');
    if (sb) sb.onclick = () => { haptic(); starsSheet(d.stars); };
    const vp = document.getElementById('vipPromo');
    if (vp) vp.onclick = () => { haptic(); vipSheet(); };
    $page.querySelectorAll('[data-ocancel]').forEach((b) => (b.onclick = () => {
      const run = async () => { b.disabled = true; try { const r = await api('store/cancel', { id: b.dataset.ocancel }); notify('success'); toast(r.text); pageStore(); } catch (e) { notify('error'); toast(e.message, true); b.disabled = false; } };
      if (TG && TG.showConfirm) TG.showConfirm('تلغي الطلب؟ ترجعلك نقاطه كاملة أول ما اللوحة توافق.', (ok) => ok && run()); else run();
    }));
    $page.querySelectorAll('[data-oagain]').forEach((b) => (b.onclick = async () => {
      haptic();
      try { const r = await api('store/reorder', { id: b.dataset.oagain }); const v = byId[r.service]; if (!v) throw new Error('الخدمة ما متوفرة هسه'); orderSheet(v, d, r); }
      catch (e) { toast(e.message, true); }
    }));
    if (openStarsNext) { openStarsNext = false; if (d.stars && d.stars.enabled) starsSheet(d.stars); else toast('الشحن بالنجوم متوقف حالياً', true); }
  }

  function orderSheet(v, d, pre = null) {
    const L = v.link || { label: 'الرابط', example: 'https://t.me/...', hint: '', how: '' };
    const disc = d.discount && d.discount.total ? d.discount.total : 0;
    const full = (q) => Math.max(0.001, Math.round((q / 1000) * v.price * 1000) / 1000);
    const cost = (q) => (disc ? Math.max(0.001, Math.round(full(q) * (1 - disc / 100) * 1000) / 1000) : full(q));
    const presets = [v.min, 100, 500, 1000, 5000, 10000].filter((q, i, a) => q >= v.min && q <= v.max && a.indexOf(q) === i).slice(0, 5);
    const wrap = document.createElement('div');
    wrap.className = 'sheet-wrap'; sfx.play('open');
    wrap.innerHTML = `<div class="sheet">
      <div class="sheet-head"><strong>${esc(v.name)}</strong><button class="x" data-x>✕</button></div>
      <p class="muted" style="margin:0">${fmt(v.price)} نقطة لكل 1000 · من ${fmt(v.min)} إلى ${fmt(v.max)}</p>
      <div class="link-guide">
        <b>🔗 هاي الخدمة تحتاج: ${esc(L.label)}</b>
        <span>${esc(L.hint)}</span>
        <span class="ex" dir="ltr">مثال: ${esc(L.example)}</span>
        ${L.how ? `<small>📋 ${esc(L.how)}</small>` : ''}
      </div>
      <label class="field">${esc(L.label)}<input id="oLink" inputmode="url" autocomplete="off" placeholder="${esc(L.example)}" dir="ltr" value="${pre ? esc(pre.link) : ''}"></label>
      <p class="link-state" id="oLinkSt"></p>
      <label class="field">الكمية<input id="oQty" type="number" inputmode="numeric" min="${v.min}" max="${v.max}" value="${pre ? pre.quantity : presets.includes(1000) ? 1000 : v.min}"></label>
      <div class="chips">${presets.map((q) => `<button class="chip-btn" data-q="${q}">${fmt(q)}</button>`).join('')}</div>
      <div class="card balance-bar"><span>الكلفة</span><b id="oCost"></b></div>
      <p class="muted" id="oBal" style="margin:0"></p>
      <button class="btn btn-primary" id="oGo">🚀 اطلب الآن</button>
      <p class="muted" style="margin:0;font-size:11.5px;text-align:center">⚠️ تأكد من الرابط قبل الطلب. إذا الطلب ما بدا تكدر تلغيه من «طلباتي».</p>
    </div>`;
    document.body.appendChild(wrap);
    const close = () => wrap.remove();
    wrap.onclick = (e) => { if (e.target === wrap || e.target.closest('[data-x]')) close(); };
    const q = wrap.querySelector('#oQty'), go = wrap.querySelector('#oGo'), li = wrap.querySelector('#oLink'), st = wrap.querySelector('#oLinkSt');
    // The server checks and fixes the link (same rules as the chat bot); the order uses its version.
    let goodLink = null, checkSeq = 0, timer = null;
    const checkLink = async () => {
      const raw = li.value.trim();
      goodLink = null; upd();
      if (!raw) { st.textContent = ''; st.className = 'link-state'; return; }
      const my = ++checkSeq;
      st.textContent = '⏳ نتأكد من الرابط…'; st.className = 'link-state';
      try {
        const r = await api('store/check-link', { service: v.id, link: raw });
        if (my !== checkSeq) return;
        goodLink = r.link;
        st.innerHTML = `✅ الرابط صحيح${r.title ? ' · ' + esc(r.title) : ''}<br><span dir="ltr">${esc(r.link)}</span>${r.fixed ? `<br><small>(${esc(r.fixed)})</small>` : ''}`;
        st.className = 'link-state ok';
      } catch (e) {
        if (my !== checkSeq) return;
        st.textContent = '❌ ' + e.message; st.className = 'link-state bad';
      }
      upd();
    };
    li.oninput = () => { clearTimeout(timer); timer = setTimeout(checkLink, 600); };
    li.onblur = () => { clearTimeout(timer); checkLink(); };
    const upd = () => {
      const n = Math.floor(Number(q.value) || 0), c = cost(n);
      wrap.querySelector('#oCost').innerHTML = disc ? `<s class="muted">${fmt(full(n))}</s> ${fmt(c)} نقطة <small class="gold">−${disc}%</small>` : `${fmt(c)} نقطة`;
      const ok = n >= v.min && n <= v.max, enough = d.points >= c;
      wrap.querySelector('#oBal').textContent = !ok ? `الكمية لازم بين ${fmt(v.min)} و ${fmt(v.max)}` : enough ? `يبقى برصيدك ${fmt(Math.round((d.points - c) * 1000) / 1000)} نقطة` : `نقاطك ما تكفي (عندك ${fmt(d.points)})`;
      go.disabled = !ok || !enough || !d.open || !goodLink;
      go.textContent = goodLink ? '🚀 اطلب الآن' : '🔗 حط رابط صحيح أولاً';
    };
    q.oninput = upd;
    wrap.querySelectorAll('[data-q]').forEach((b) => (b.onclick = () => { q.value = b.dataset.q; upd(); }));
    upd();
    if (pre && pre.link) checkLink();
    go.onclick = async () => {
      if (!goodLink) return toast('حط رابط صحيح أولاً', true);
      go.disabled = true;
      try {
        const r = await api('store/order', { service: v.id, link: goodLink, quantity: Math.floor(Number(q.value)) });
        notify('success'); close(); toast(r.review ? '⏳ طلبك قيد المراجعة، وإذا ما وصل ترجعلك نقاطك' : `🚀 انطلب! انخصمت ${fmt(r.cost)} نقطة`);
        refreshMe(); pageStore();
      } catch (e) { notify('error'); toast(e.message, true); go.disabled = false; }
    };
  }
  // ---------- Telegram Stars top-up
  let openStarsNext = false;
  function starsSheet(st) {
    const packs = (st.packs || []).filter((p) => p.stars >= st.min);
    const quick = packs.length ? packs.map((p) => p.stars) : [10, 50, 100, 500, 1000].filter((n) => n >= st.min);
    const bonusOf = (n) => { let b = 0; for (const p of packs) if (n >= p.stars) b = p.packBonus ?? p.bonus; return Math.min(200, b + (st.vipBonus || 0)); };
    const wrap = document.createElement('div');
    wrap.className = 'sheet-wrap'; sfx.play('open');
    wrap.innerHTML = `<div class="sheet">
      <div class="sheet-head"><strong>⭐ اشحن نقاط بالنجوم</strong><button class="x" data-x>✕</button></div>
      <p class="muted" style="margin:0">اكتب شكد نجمة تريد تشحن. كل نجمة = ${fmt(st.rate)} نقطة، وتنضاف فوراً.</p>
      ${st.vipBonus ? `<div class="card disc-card">👑 انت VIP: عندك بونص +${st.vipBonus}% زيادة على كل شحن (محسوب بالأرقام)</div>` : st.vipOffer ? `<button class="card promo" data-vip><img class="promo-img" src="/icons/vip.svg" alt=""><span><b>+${st.vipOffer}% بونص على كل شحن</b><small>للـ VIP، فوك بونص الباقات</small></span><span class="arrow">←</span></button>` : ''}
      <label class="field">عدد النجوم<input id="sN" type="number" inputmode="numeric" min="${st.min}" max="10000" value="${quick.includes(100) ? 100 : st.min}" style="font-size:22px;font-weight:900;text-align:center"></label>
      ${packs.length ? `<div class="packs">${packs.map((p) => `<button class="pack ${p.bonus >= 15 ? 'pack-hot' : ''}" data-n="${p.stars}">${p.bonus ? `<em>+${p.bonus}%</em>` : ''}<b>⭐ ${fmt(p.stars)}</b><small>${fmt(p.points)} نقطة</small></button>`).join('')}</div>`
        : `<div class="chips">${quick.map((n) => `<button class="chip-btn" data-n="${n}">⭐ ${fmt(n)}</button>`).join('')}</div>`}
      <div class="card balance-bar"><span>راح توصلك</span><b id="sP"></b></div>
      <button class="btn btn-primary" id="sGo">⭐ ادفع</button>
      ${st.other ? '<button class="btn btn-secondary" id="sOther">💳 شحن بطرق أخرى</button>' : ''}
    </div>`;
    document.body.appendChild(wrap);
    const close = () => wrap.remove();
    wrap.onclick = (e) => { if (e.target === wrap || e.target.closest('[data-x]')) close(); };
    const inp = wrap.querySelector('#sN'), go = wrap.querySelector('#sGo');
    const upd = () => {
      const n = Math.floor(Number(inp.value) || 0);
      const ok = n >= st.min && n <= 10000;
      const b = bonusOf(n);
      wrap.querySelector('#sP').innerHTML = ok ? `${fmt(Math.round(n * st.rate * (1 + b / 100) * 1000) / 1000)} نقطة${b ? ` <small class="gold">(+${b}% بونص 🎁)</small>` : ''}` : `من ${fmt(st.min)} لحد 10,000 نجمة`;
      wrap.querySelectorAll('.pack').forEach((x) => x.classList.toggle('on', Number(x.dataset.n) === n));
      go.textContent = ok ? `⭐ ادفع ${fmt(n)} نجمة` : '⭐ ادفع';
      go.disabled = !ok;
    };
    inp.oninput = upd;
    wrap.querySelectorAll('[data-n]').forEach((b) => (b.onclick = () => { haptic(); inp.value = b.dataset.n; upd(); }));
    const vp = wrap.querySelector('[data-vip]'); if (vp) vp.onclick = () => { close(); vipSheet(); };
    const ot = wrap.querySelector('#sOther'); if (ot) ot.onclick = () => { haptic(); openLink(st.other); };
    upd();
    go.onclick = async () => {
      const n = Math.floor(Number(inp.value));
      go.disabled = true;
      try {
        const r = await api('stars/invoice', { stars: n });
        const before = me.user.points;
        const done = async (status) => {
          if (status === 'paid') {
            notify('success'); close();
            toast(`⭐ تم الدفع! تنضاف ${fmt(r.points)} نقطة`);
            for (let i = 0; i < 4; i++) { await new Promise((s) => setTimeout(s, 1500)); await refreshMe(); if (me.user.points > before) break; }
            if (tab === 'store') pageStore();
          } else if (status === 'failed') toast('فشل الدفع، جرّب مرة ثانية', true);
          go.disabled = false;
        };
        if (TG && TG.openInvoice) TG.openInvoice(r.link, done); else { openLink(r.link); go.disabled = false; }
      } catch (e) { toast(e.message, true); go.disabled = false; }
    };
  }

  // ---------- التمويل: real members exchange
  let fundTab = 'earn';
  function joinRows(list) {
    return list.map((k) => `<div class="task" data-fk="${k.id}">
      <div class="task-ico">📢</div>
      <div class="task-main"><strong>${esc(k.title)}</strong><span class="reward">+${fmt(k.reward)} نقطة</span></div>
      <div class="task-btns"><button class="btn btn-secondary btn-sm" data-fopen="${k.id}">اشترك</button><button class="btn btn-primary btn-sm" data-fjoin="${k.id}">تحقق</button></div></div>`).join('');
  }
  // One channel at a time: picture, then تحقق on the right and اشترك on the left. After a join the next one shows.
  const fundSkipped = new Set();
  function fundOne(list) {
    if (!list.length) return '<div class="empty"><b>📭</b>ماكو قنوات هسه، ارجع بعد شوية</div>';
    let k = list.find((x) => !fundSkipped.has(x.id));
    if (!k) { fundSkipped.clear(); k = list[0]; }
    return `<section class="fund-one page-enter" data-fk="${k.id}">
      <div class="fund-photo"><span>📢</span>${k.photo ? `<img src="${esc(k.photo)}" alt="">` : ''}</div>
      <strong class="fund-title"><bdi>${esc(k.title)}</bdi></strong>
      <span class="reward">+${fmt(k.reward)} نقطة</span>
      <div class="fund-btns"><button class="btn btn-primary" data-fjoin="${k.id}">✅ تحقق</button><button class="btn btn-secondary" data-fopen="${k.id}">📢 اشترك</button></div>
      ${list.length > 1 ? `<button class="fund-skip" data-fskip="${k.id}">تخطي هاي القناة ←</button><small class="muted">باقي ${fmt(list.length)} قناة</small>` : ''}
    </section>`;
  }
  function bindJoins(list, after) {
    $page.querySelectorAll('.fund-photo img').forEach((img) => img.addEventListener('error', () => img.remove()));
    $page.querySelectorAll('[data-fskip]').forEach((b) => (b.onclick = () => { haptic(); fundSkipped.add(b.dataset.fskip); after(); }));
    const byId = Object.fromEntries(list.map((k) => [k.id, k]));
    $page.querySelectorAll('[data-fopen]').forEach((b) => (b.onclick = () => { haptic(); openLink(byId[b.dataset.fopen].url); }));
    $page.querySelectorAll('[data-fjoin]').forEach((b) => (b.onclick = async () => {
      b.disabled = true;
      try {
        const k = byId[b.dataset.fjoin];
        const r = await api('fund/join', { id: k.id });
        notify('success'); refreshMe();
        const rest = list.filter((x) => x.id !== k.id);
        const next = rest.find((x) => !fundSkipped.has(x.id)) || rest[0] || null;
        winPopup({ reward: r.reward, text: `من قناة ${k.title}`, bonus: r.bonus, next, onNext: after });
      } catch (e) { notify('error'); toast(e.message, true); b.disabled = false; if (e.code === 'DONE' || e.code === 'ALREADY') after(); }
    }));
  }

  async function pageFund() {
    render(`<h1 class="page-title title-ic"><img src="/icons/fund.svg" alt="">التمويل</h1><div class="loader"><span></span></div>`);
    let d;
    try { d = await api('fund'); } catch (e) { return render(`<div class="empty"><b>⚠️</b>${esc(e.message)}</div>`); }
    if (tab !== 'fund') return;
    const cfg = d.cfg;
    const st = { active: ['⏳', 'شغال'], completed: ['✅', 'اكتمل'], canceled: ['⛔', 'ملغي'] };
    const head = `<h1 class="page-title title-ic"><img src="/icons/fund.svg" alt="">التمويل</h1><p class="page-sub">أعضاء حقيقيين: ناس تشترك بقناتك حتى تاخذ نقاط.</p>
      <div class="chips"><button class="chip-btn ${fundTab === 'earn' ? 'on' : ''}" data-ft="earn">💰 اشترك واربح</button><button class="chip-btn ${fundTab === 'make' ? 'on' : ''}" data-ft="make">📈 موّل قناتك</button></div>`;
    if (!cfg.enabled) return render(head + '<div class="card">⛔ التمويل متوقف حالياً.</div>');
    if (fundTab === 'earn') {
      render(head + `<p class="muted" style="margin:0">اشترك بالقناة، ارجع اضغط تحقق، وتنضافلك ${fmt(cfg.reward)} نقطة${cfg.vip && cfg.reward > cfg.baseReward ? ' <b class="gold">(👑 VIP)</b>' : ''}. إذا طلعت من القناة تنخصم.</p>
        ${cfg.offer && cfg.offer.earn ? `<button class="card promo" data-vip><img class="promo-img" src="/icons/vip.svg" alt=""><span><b>اربح +${cfg.offer.earn}% من كل قناة</b><small>VIP ياخذ نقاط أكثر من المهام والتمويل</small></span><span class="arrow">←</span></button>` : ''}
        ${fundOne(d.open)}`);
      bindJoins(d.open, pageFund);
    } else {
      const bot = d.botUsername ? '@' + String(d.botUsername).replace(/^@/, '') : 'البوت';
      render(head + `
        <div class="card balance-bar"><span>رصيدك</span><b>${fmt(d.points)} نقطة</b></div>
        <div class="card"><h3>📈 طلب تمويل جديد</h3>
          ${cfg.off ? `<div class="disc-card" style="margin-bottom:8px">👑 خصم VIP ${cfg.off}%: بدل ${fmt(cfg.basePrice)} تدفع ${fmt(cfg.price)} للعضو</div>` : cfg.offer && cfg.offer.off ? `<button type="button" class="card promo" data-vip style="margin-bottom:8px"><img class="promo-img" src="/icons/vip.svg" alt=""><span><b>موّل بخصم ${cfg.offer.off}%</b><small>للـ VIP</small></span><span class="arrow">←</span></button>` : ''}
          <p class="muted" style="margin:0 0 10px;line-height:1.8">كل عضو بـ <b class="gold">${fmt(cfg.price)}</b> نقطة (${fmt(cfg.price * 1000)} للألف).<br>1️⃣ ضيف <b dir="ltr">${esc(bot)}</b> أدمن بقناتك (حتى يتأكد من المشتركين)<br>2️⃣ القناة لازم تكون عامة</p>
          <form id="fMake" class="inner" style="padding:0">
            <label class="field">قناتك<input name="chat" placeholder="@channel" dir="ltr"></label>
            <label class="field">عدد الأعضاء (${fmt(cfg.min)} – ${fmt(cfg.max)})<input name="target" type="number" inputmode="numeric" value="100" min="${cfg.min}" max="${cfg.max}"></label>
            <div class="chips">${[50, 100, 500, 1000].filter((n) => n >= cfg.min && n <= cfg.max).map((n) => `<button type="button" class="chip-btn" data-t="${n}">${fmt(n)}</button>`).join('')}</div>
            <div class="card balance-bar"><span>الكلفة</span><b id="fCost"></b></div>
            <button class="btn btn-primary" id="fGo">📈 موّل</button>
          </form></div>
        <div class="card"><h3>📊 تمويلاتي</h3>${d.mine.length ? d.mine.map((k) => {
          const [i, l] = st[k.status] || ['•', k.status];
          const pct = Math.round((k.joined / k.target) * 100);
          return `<div class="row" style="flex-wrap:wrap"><span style="flex:1"><bdi>${esc(k.title)}</bdi><small>${fmt(k.joined)} / ${fmt(k.target)} عضو · ${fmt(k.cost)} نقطة${k.left ? ` · 🚪 طلع ${fmt(k.left)} (رجع مكانهم)` : ''}${k.refunded ? ` · رجع ${fmt(k.refunded)}` : ''}</small>
            <span class="bar"><i style="width:${pct}%"></i></span></span>
            <span class="task-btns"><span class="badge ${k.status === 'completed' ? 'qualified' : k.status === 'canceled' ? 'revoked' : ''}">${i} ${l}</span><button class="btn btn-secondary btn-sm" data-fstat="${k.id}">📊</button>${k.status === 'active' ? `<button class="btn btn-danger btn-sm" data-fc="${k.id}">إلغاء</button>` : ''}</span></div>`;
        }).join('') : '<p class="muted">ما سويت تمويل بعد.</p>'}</div>`);
      const f = document.getElementById('fMake');
      const upd = () => {
        const n = Math.floor(Number(f.target.value) || 0), cost = Math.round(n * cfg.price * 1000) / 1000;
        document.getElementById('fCost').textContent = `${fmt(cost)} نقطة`;
        document.getElementById('fGo').disabled = !(n >= cfg.min && n <= cfg.max) || cost > d.points;
      };
      f.target.oninput = upd;
      f.querySelectorAll('[data-t]').forEach((b) => (b.onclick = () => { f.target.value = b.dataset.t; upd(); }));
      upd();
      f.onsubmit = async (e) => {
        e.preventDefault();
        const btn = document.getElementById('fGo'); btn.disabled = true;
        try {
          const r = await api('fund/create', { chat: f.chat.value, target: f.target.value });
          notify('success'); toast(`📈 بدأ التمويل! انخصمت ${fmt(r.cost)} نقطة`); refreshMe(); pageFund();
        } catch (err) { notify('error'); toast(err.message, true); btn.disabled = false; }
      };
      $page.querySelectorAll('[data-fstat]').forEach((b) => (b.onclick = () => { haptic(); fundStatsSheet(b.dataset.fstat); }));
      $page.querySelectorAll('[data-fc]').forEach((b) => (b.onclick = () => {
        const run = async () => { b.disabled = true; try { const r = await api('fund/cancel', { id: b.dataset.fc }); toast(`رجعتلك ${fmt(r.refund)} نقطة`); refreshMe(); pageFund(); } catch (err) { toast(err.message, true); b.disabled = false; } };
        if (TG && TG.showConfirm) TG.showConfirm('تلغي التمويل؟ ترجعلك نقاط الأعضاء اللي ما وصلوا.', (ok) => ok && run()); else run();
      }));
    }
    $page.querySelectorAll('[data-ft]').forEach((b) => (b.onclick = () => { haptic(); fundTab = b.dataset.ft; pageFund(); }));
    $page.querySelectorAll('[data-vip]').forEach((b) => (b.onclick = () => { haptic(); vipSheet(); }));
  }

  // ---------- shared bottom sheet
  function openSheet(title, inner) {
    const wrap = document.createElement('div');
    wrap.className = 'sheet-wrap'; sfx.play('open');
    wrap.innerHTML = `<div class="sheet"><div class="sheet-head"><strong>${title}</strong><button class="x" data-x>✕</button></div>${inner}</div>`;
    document.body.appendChild(wrap);
    const close = () => wrap.remove();
    wrap.onclick = (e) => { if (e.target === wrap || e.target.closest('[data-x]')) close(); };
    return { wrap, close, $: (s) => wrap.querySelector(s) };
  }
  const payInvoice = (link, onPaid) => {
    if (TG && TG.openInvoice) TG.openInvoice(link, (status) => { if (status === 'paid') onPaid(); else if (status === 'failed') toast('فشل الدفع، جرّب مرة ثانية', true); });
    else openLink(link);
  };

  // ---------- one-series bar chart (SVG) with a tap/hover tooltip
  function barChart(labels, values, unit = '') {
    const W = 320, H = 150, pad = { l: 30, r: 6, t: 10, b: 22 };
    const max = Math.max(1, ...values);
    const nice = (() => { const p = Math.pow(10, Math.floor(Math.log10(max))); const m = max / p; return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p; })();
    const iw = W - pad.l - pad.r, ih = H - pad.t - pad.b, n = values.length;
    const slot = iw / n, bw = Math.max(2, Math.min(18, slot - 2));
    const y = (v) => pad.t + ih - (v / nice) * ih;
    const ticks = [0, nice / 2, nice];
    const every = Math.ceil(n / 6);
    const bars = values.map((v, i) => {
      const x = pad.l + i * slot + (slot - bw) / 2, top = y(v), h = Math.max(0, pad.t + ih - top);
      const r = Math.min(4, bw / 2, h);
      const d = h > 0 ? `M${x},${pad.t + ih}V${top + r}Q${x},${top} ${x + r},${top}H${x + bw - r}Q${x + bw},${top} ${x + bw},${top + r}V${pad.t + ih}Z` : '';
      return `<g data-i="${i}"><rect class="hit" x="${pad.l + i * slot}" y="${pad.t}" width="${slot}" height="${ih}" fill="transparent"/>${d ? `<path class="bar-m" d="${d}"/>` : ''}</g>`;
    }).join('');
    const xl = labels.map((l, i) => (i % every === 0 || i === n - 1 ? `<text x="${pad.l + i * slot + slot / 2}" y="${H - 6}" text-anchor="middle">${esc(l)}</text>` : '')).join('');
    const yl = ticks.map((t) => `<line x1="${pad.l}" x2="${W - pad.r}" y1="${y(t)}" y2="${y(t)}" class="grid"/><text x="${pad.l - 4}" y="${y(t) + 3}" text-anchor="end">${fmt(t)}</text>`).join('');
    const id = 'ch' + Math.random().toString(36).slice(2, 7);
    setTimeout(() => {
      const box = document.getElementById(id); if (!box) return;
      const tip = box.querySelector('.ch-tip');
      const show = (g) => {
        box.querySelectorAll('g.on').forEach((x) => x.classList.remove('on'));
        if (!g) { tip.hidden = true; return; }
        g.classList.add('on');
        const i = Number(g.dataset.i);
        tip.innerHTML = `<b>${fmt(values[i])}</b> ${esc(unit)}<small>${esc(labels[i])}</small>`;
        tip.hidden = false;
        const left = ((pad.l + i * slot + slot / 2) / W) * 100;
        tip.style.left = Math.min(85, Math.max(15, left)) + '%';
      };
      box.querySelectorAll('g[data-i]').forEach((g) => { g.onpointerenter = () => show(g); g.onclick = () => show(g); });
      box.onpointerleave = () => show(null);
    }, 0);
    return `<div class="chart" id="${id}"><div class="ch-tip" hidden></div><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(unit)}">${yl}${bars}<g class="xl">${xl}</g></svg></div>`;
  }

  // ---------- 👑 VIP, 💸 transfer and 💬 support are full pages now
  function vipSheet() { go('vip'); }
  function transferSheet() { go('transfer'); }
  function supportSheet() { go('support'); }
  const dateAr = (t) => new Date(t).toLocaleDateString('ar-IQ', { year: 'numeric', month: 'short', day: 'numeric' });
  const VIP_DAYS = [['7', '7 أيام'], ['30', 'شهر'], ['90', '3 أشهر'], ['365', 'سنة'], ['forever', '♾ دائم']];

  async function pageVip() {
    render(`${backBtn()}<div class="loader"><span></span></div>`);
    let v;
    try { v = (await api('vip')).vip; } catch (e) { return render(`${backBtn()}<div class="empty"><b>⚠️</b>${esc(e.message)}</div>`); }
    if (tab !== 'vip') return;
    if (!v.enabled && !v.active) return render(`${backBtn()}<div class="empty"><img src="/icons/vip.svg" width="90" alt=""><br>اشتراك VIP متوقف حالياً</div>`);
    const P = v.perks, N = v.normal || {};
    const perks = [
      P.gift ? ['gift', fmt(P.gift), 'نقطة هدية', 'فوراً وكل شهر', 'pk-rose'] : null,
      ['rashq', `${P.discount}%`, 'خصم الرشق', 'على كل طلب', 'pk-gold'],
      P.earn ? ['tasks', `+${P.earn}%`, 'نقاط أكثر', 'من المهام والقنوات', 'pk-green'] : null,
      P.stars ? ['stars', `+${P.stars}%`, 'بونص الشحن', 'فوك بونص الباقات', 'pk-amber'] : null,
      P.fund ? ['fund', `${P.fund}%`, 'خصم التمويل', 'أعضاء حقيقيين أرخص', 'pk-blue'] : null,
      ['daily', `×${fmt(P.daily)}`, 'الدخول اليومي', 'جائزتك مضاعفة', 'pk-orange'],
      ['wheel', P.goldWheel ? 'ذهبية' : `×${P.spins}`, 'عجلة الحظ', `${P.spins} لفات · جوائز أعلى`, 'pk-violet'],
      ['transfer', P.fee ? fmt(P.fee) : 'مجاناً', 'التحويل', P.xferMax ? `لحد ${fmt(P.xferMax)} باليوم` : 'بلا عمولة', 'pk-teal'],
      ['vip', '💎', 'خدمات حصرية', 'ما يطلبها غيرك', 'pk-pink'],
      ['support', '⚡', 'دعم بأولوية', 'تذكرتك أول وحدة', 'pk-sky'],
    ].filter(Boolean);
    const grid = `<div class="pk-grid">${perks.map(([ic, big, t, sub, tone], i) => `<div class="pk ${tone}" style="animation-delay:${i * 45}ms"><img src="/icons/${ic}.svg" alt=""><b>${big}</b><strong>${t}</strong><small>${sub}</small></div>`).join('')}</div>`;
    const cmp = [
      ['خصم الرشق', '—', `${P.discount}%`],
      P.earn ? ['نقاط المهام والقنوات', '100%', `${100 + P.earn}%`] : null,
      P.stars ? ['بونص شحن النجوم', 'الباقات', `+${P.stars}%`] : null,
      P.fund ? ['سعر التمويل', '100%', `${100 - P.fund}%`] : null,
      ['الدخول اليومي', '×1', `×${fmt(P.daily)}`],
      ['لفات العجلة', '1 عادية', `${P.spins} ${P.goldWheel ? 'ذهبية' : ''}`],
      ['عمولة التحويل', N.fee ? fmt(N.fee) : '0', P.fee ? fmt(P.fee) : '0'],
      ['حد التحويل اليومي', N.xferMax ? fmt(N.xferMax) : '∞', P.xferMax ? fmt(P.xferMax) : '∞'],
      ['طلبات الرشق باليوم', N.orders ? fmt(N.orders) : '∞', P.orders ? fmt(P.orders) : '∞'],
      ['خدمات حصرية', '✕', '✓'],
      ['دعم بأولوية', '✕', '✓'],
    ].filter(Boolean);
    const adminSelf = me.isAdmin && !v.active ? `<section class="card adm-self"><b>🛠 انت أدمن</b><small>تكدر تفعّل VIP لنفسك بلا دفع:</small><div class="chips">${VIP_DAYS.map(([d, t]) => `<button class="chip-btn" data-self="${d}">${t}</button>`).join('')}</div></section>` : '';
    if (v.active) {
      const k = v.stats || {};
      const left = k.forever ? 1 : Math.min(1, (k.daysLeft || 0) / 30);
      render(`${backBtn()}
        <section class="vm-card">
          <div class="vm-shine"></div>
          <div class="vm-top"><img src="/icons/vip.svg" alt=""><span>MF <b>VIP</b></span><em>${k.forever ? '♾ دائم' : '● فعال'}</em></div>
          <div class="vm-chip"></div>
          <div class="vm-name"><bdi>${esc(v.name || me.user.name)}</bdi></div>
          <div class="vm-row"><span>عضو من<b>${dateAr(k.since || Date.now())}</b></span><span>${k.forever ? 'العضوية<b>دائمة ♾</b>' : `ينتهي<b>${dateAr(v.until)}</b>`}</span></div>
          ${k.forever ? '' : `<div class="vm-bar"><i style="width:${Math.round(left * 100)}%"></i></div><small class="vm-left">باقي ${fmt(k.daysLeft)} يوم${k.gift ? ' · 🎁 هدية من الإدارة' : ' · يتجدد تلقائياً'}</small>`}
        </section>
        <div class="grid3 vm-stats"><div class="num"><strong>${fmt(k.saved || 0)}</strong><span>وفّرت بالخصم</span></div><div class="num"><strong>${fmt(k.extra || 0)}</strong><span>نقاط VIP زيادة</span></div><div class="num"><strong>${k.forever ? '♾' : fmt(k.daysLeft)}</strong><span>${k.forever ? 'دائم' : 'يوم باقي'}</span></div></div>
        <h3 class="sec-h">💛 مزاياك الفعالة</h3>
        ${grid}
        ${k.forever || k.gift ? '' : '<p class="muted center">تلغي التجديد من إعدادات تيليجرام ← النجوم ← الاشتراكات.</p>'}`);
      return;
    }
    render(`${backBtn()}
      <section class="vip-stage">
        <div class="vip-rays"></div>
        <i class="vs-spark" style="left:14%;top:22%"></i><i class="vs-spark" style="left:82%;top:30%;animation-delay:.6s"></i><i class="vs-spark" style="left:70%;top:72%;animation-delay:1.1s"></i>
        <img class="vip-crown2" src="/icons/vip.svg" alt="">
        <span class="vip-kicker">عضوية</span>
        <h1 class="vip-title">VIP</h1>
        <p>كل شي أرخص، وكل شي أكثر 💛</p>
        <div class="vip-price"><b>${fmt(v.price)}</b><span>⭐ / شهر</span></div>
      </section>
      ${adminSelf}
      <h3 class="sec-h">🎁 شنو تاخذ</h3>
      ${grid}
      <h3 class="sec-h">⚖️ عادي ضد VIP</h3>
      <section class="card vip-cmp"><div class="cmp-row cmp-head"><span></span><span>عادي</span><span>👑 VIP</span></div>${cmp.map(([a, b, c]) => `<div class="cmp-row"><span>${a}</span><span>${b}</span><span>${c}</span></div>`).join('')}</section>
      <p class="muted center">يتجدد كل شهر تلقائياً، وتكدر تلغيه بأي وقت من إعدادات تيليجرام.</p>
      <div class="vip-cta"><button class="vip-buy" id="vGo"><span>👑 اشترك هسه</span><small>${fmt(v.price)} ⭐ بالشهر</small></button></div>`);
    $page.querySelectorAll('[data-self]').forEach((b) => (b.onclick = async () => {
      haptic(); b.disabled = true;
      try { await api('admin/users/vip', { q: 'me', days: b.dataset.self }); notify('success'); toast('👑 صرت VIP'); await refreshMe(); pageVip(); } catch (e) { toast(e.message, true); b.disabled = false; }
    }));
    const b = document.getElementById('vGo');
    if (b) b.onclick = async () => {
      haptic('medium'); b.disabled = true;
      try {
        const r = await api('vip/invoice');
        payInvoice(r.link, async () => { notify('success'); toast('👑 مبروك! صرت VIP'); for (let i = 0; i < 4; i++) { await new Promise((s) => setTimeout(s, 1500)); await refreshMe(); if (me.vip && me.vip.active) break; } if (tab === 'vip') pageVip(); });
      } catch (e) { toast(e.message, true); }
      b.disabled = false;
    };
  }

  // ---------- 🎟 gift codes: a ticket you type into
  function codeSheet(prefill = '') {
    const sh = openSheet('🎟 كود هدية', `
      <div class="cd-wrap">
        <img class="cd-ic" src="/icons/code.svg" alt="">
        <h2>عندك كود هدية؟</h2>
        <p class="muted">نوزع أكواد بقناتنا: نقاط ببلاش أو خصم على الرشق 🎁</p>
        <div class="ticket-in"><span class="tk-n l"></span><input id="cIn" dir="ltr" autocomplete="off" placeholder="MF-XXXXX" value="${esc(prefill)}"><span class="tk-n r"></span></div>
        <button class="btn btn-primary" id="cGo">🎁 استخدم الكود</button>
        ${me.newsChannel ? '<button class="link cd-ch" id="cCh">📢 تابع قناتنا حتى ما تفوتك الأكواد</button>' : ''}
      </div>`);
    const b = sh.$('#cGo'), inp = sh.$('#cIn');
    const ch = sh.$('#cCh'); if (ch) ch.onclick = () => openLink('https://t.me/' + me.newsChannel.replace(/^@/, ''));
    inp.oninput = () => { inp.value = inp.value.toUpperCase(); };
    b.onclick = async () => {
      b.disabled = true;
      try {
        const r = await api('coupon/redeem', { code: inp.value });
        notify('success'); sfx.play('win');
        sh.$('.cd-wrap').innerHTML = `<div class="cd-done"><div class="cd-burst">🎉</div>
          ${r.type === 'points' ? `<b>+${fmt(r.value)}</b><span>نقطة انضافت لرصيدك</span>` : `<b>خصم ${fmt(r.value)}%</b><span>على طلب الرشق الجاي</span>`}
          <small>كود <bdi>${esc(r.code)}</bdi></small>
          <button class="btn btn-primary" id="cNext">${r.type === 'points' ? '👌 تمام' : '⚡ روح للرشق'}</button></div>`;
        sh.$('#cNext').onclick = () => { sh.close(); go(r.type === 'points' ? tab : 'store'); };
        await refreshMe(); if (tab === 'home') pageHome();
      } catch (e) { notify('error'); toast(e.message, true); inp.parentElement.classList.add('shake'); setTimeout(() => inp.parentElement.classList.remove('shake'), 500); b.disabled = false; }
    };
    if (prefill) b.click();
  }

  // ---------- 💸 send points to a friend
  async function pageTransfer() {
    const head = `${backBtn()}<h1 class="page-title title-ic"><img src="/icons/transfer.svg" alt="">تحويل نقاط</h1>`;
    render(head + '<div class="loader"><span></span></div>');
    let d;
    try { d = await api('transfer'); } catch (e) { return render(`${head}<div class="empty"><b>⚠️</b>${esc(e.message)}</div>`); }
    if (tab !== 'transfer') return;
    const st = d.state;
    if (!st.enabled) return render(`${head}<div class="empty"><b>⛔</b>التحويل متوقف حالياً</div>`);
    const hist = d.history.slice(0, 8).map((h) => `<div class="xf-h"><span class="xf-hi ${h.out ? 'out' : 'in'}">${h.out ? '↑' : '↓'}</span><span class="xf-hm"><b>${h.out ? 'إلى' : 'من'} <bdi>${esc(h.name)}</bdi></b><small>${ago(h.at)}${h.out && h.fee ? ` · عمولة ${fmt(h.fee)}` : ''}</small></span><b class="${h.out ? 'minus' : 'plus'}">${h.out ? '−' : '+'}${fmt(h.amount)}</b></div>`).join('');
    if (st.openAt) {
      const ms = st.openAt - Date.now(), h = Math.ceil(ms / 3600000), total = st.minDays * 864e5;
      return render(`${head}<section class="card lock-card"><div class="lock-ic">🔒</div><b>التحويل يفتحلك بعد ${h >= 24 ? Math.ceil(h / 24) + ' يوم' : h + ' ساعة'}</b><small>حماية من الغش: الحسابات الجديدة تنتظر ${st.minDays} أيام قبل ما تحوّل</small><div class="lock-bar"><i style="width:${Math.max(4, Math.round((1 - ms / total) * 100))}%"></i></div></section>${hist ? `<section class="card"><h3>آخر التحويلات</h3>${hist}</section>` : ''}`);
    }
    const used = st.max ? Math.min(1, st.sentToday / st.max) : 0;
    const quick = [1, 2, 5, 10, 20].filter((n) => !st.max || n < st.left);
    render(`${head}
      <section class="xf-hero">
        <div class="xf-ring" style="--p:${Math.round((1 - used) * 100)}"><div><b>${st.max ? fmt(st.left) : '∞'}</b><small>باقي اليوم</small></div></div>
        <div class="xf-info"><span>رصيدك</span><b>${fmt(d.points)} <small>نقطة</small></b>
          <small>${st.max ? `الحد ${fmt(st.max)} نقطة باليوم` : 'بلا حد يومي'} · ${st.fee ? `عمولة ${fmt(st.fee)} نقطة` : 'بلا عمولة ✨'}</small>${st.vip ? '<em class="vip-tag">👑 VIP</em>' : ''}</div>
      </section>
      <section class="card xf-card">
        <div class="xf-step"><span>1</span>لمن تحوّل؟</div>
        <div class="xf-input"><i>@</i><input id="tTo" dir="ltr" placeholder="username أو الآيدي" autocomplete="off"></div>
        <div class="xf-who" id="tWho" hidden></div>
        <div class="xf-step"><span>2</span>شكد نقطة؟</div>
        <div class="xf-amt"><input id="tAmt" type="number" inputmode="decimal" step="0.01" min="0.01" placeholder="0"><span>نقطة</span></div>
        <div class="chips xf-chips">${quick.map((n) => `<button class="chip-btn" data-n="${n}">${n}</button>`).join('')}${st.max ? `<button class="chip-btn" data-n="${st.left}">الكل (${fmt(st.left)})</button>` : ''}</div>
        <div class="receipt">
          <div><span>يوصل لصديقك</span><b id="rA">0</b></div>
          <div><span>العمولة</span><b>${st.fee ? fmt(st.fee) : 'مجاناً'}</b></div>
          <div class="rc-total"><span>ينخصم منك</span><b id="rT">—</b></div>
          <div><span>رصيدك بعدها</span><b id="rB">${fmt(d.points)}</b></div>
        </div>
        <button class="btn btn-primary" id="tGo" disabled>💸 حوّل</button>
      </section>
      ${!st.vip && me.vip && me.vip.enabled ? '<button class="card promo" data-go="vip"><img class="promo-img" src="/icons/vip.svg" alt=""><span><b>حوّل بلا عمولة</b><small>VIP يحوّل مجاناً وبحد يومي أعلى</small></span><span class="arrow">←</span></button>' : ''}
      ${hist ? `<section class="card"><h3>🧾 آخر التحويلات</h3>${hist}</section>` : ''}`);
    $page.querySelectorAll('[data-go]').forEach((b) => (b.onclick = () => { haptic(); go(b.dataset.go); }));
    let to = null, seq = 0, timer = null;
    const inp = document.getElementById('tTo'), amt = document.getElementById('tAmt'), goB = document.getElementById('tGo'), who = document.getElementById('tWho');
    const r3 = (n) => Math.round(n * 1000) / 1000;
    const upd = () => {
      const n = Number(amt.value) || 0, tot = r3(n + st.fee);
      document.getElementById('rA').textContent = fmt(n);
      document.getElementById('rT').textContent = n > 0 ? `${fmt(tot)} نقطة` : '—';
      const after = r3(d.points - (n > 0 ? tot : 0));
      const rb = document.getElementById('rB'); rb.textContent = fmt(after); rb.className = after < 0 ? 'minus' : '';
      const over = st.max && n > st.left;
      amt.parentElement.classList.toggle('bad', !!over || after < 0);
      goB.disabled = !to || !(n > 0) || over || after < 0;
      goB.textContent = to && n > 0 ? `💸 حوّل ${fmt(n)} لـ ${to.name}` : '💸 حوّل';
    };
    const check = async () => {
      const v = inp.value.trim(); to = null; upd();
      if (!v) { who.hidden = true; return; }
      const my = ++seq; who.hidden = false; who.className = 'xf-who'; who.innerHTML = '<span class="spin-sm"></span> ندوّر…';
      try {
        const r = await api('transfer/check', { to: v }); if (my !== seq) return;
        to = r.to; who.className = 'xf-who ok';
        who.innerHTML = `<img src="/uphoto/${r.to.id}" alt=""><span><b><bdi>${esc(r.to.name)}</bdi></b><small>ID ${r.to.id}</small></span><i>✓</i>`;
        const im = who.querySelector('img'); im.onerror = () => { im.outerHTML = `<span class="xf-av">${esc((r.to.name || '?').replace(/^@/, '')[0] || '?')}</span>`; };
      } catch (e) { if (my !== seq) return; who.className = 'xf-who bad'; who.innerHTML = `<i>✕</i><span>${esc(e.message)}</span>`; }
      upd();
    };
    inp.oninput = () => { clearTimeout(timer); timer = setTimeout(check, 550); };
    amt.oninput = upd;
    $page.querySelectorAll('.xf-chips [data-n]').forEach((b) => (b.onclick = () => { haptic(); amt.value = b.dataset.n; upd(); }));
    goB.onclick = async () => {
      goB.disabled = true; haptic('medium');
      try {
        const r = await api('transfer/send', { to: String(to.id), amount: Number(amt.value) });
        notify('success'); sfx.play('win');
        const sh = openSheet('', `<div class="xf-done"><div class="xf-check">✓</div><b>${fmt(r.amount)} نقطة</b><span>وصلت لـ <bdi>${esc(r.to)}</bdi></span><small>انخصم منك ${fmt(r3(r.amount + (r.fee || 0)))} نقطة</small><button class="btn btn-primary" data-x>👌 تمام</button></div>`);
        sh.wrap.addEventListener('click', (e) => { if (e.target.closest('[data-x]')) pageTransfer(); });
        await refreshMe();
      } catch (e) { notify('error'); toast(e.message, true); upd(); }
    };
  }

  // ---------- 💬 support: a chat with the team
  async function pageSupport() {
    render(`${backBtn()}<div class="loader"><span></span></div>`);
    let d;
    try { d = await api('support'); } catch (e) { return render(`${backBtn()}<div class="empty"><b>⚠️</b>${esc(e.message)}</div>`); }
    if (tab !== 'support') return;
    if (!d.enabled) {
      if (d.support) { openLink('https://t.me/' + d.support); return go('home'); }
      return render(`${backBtn()}<div class="empty"><b>💬</b>الدعم مو متوفر هسه</div>`);
    }
    const ST = { open: ['⏳', 'تنتظر الرد', ''], answered: ['✅', 'انرد عليها', 'qualified'], closed: ['🔒', 'مسدودة', 'revoked'] };
    const open = d.tickets.find((k) => k.status !== 'closed');
    const older = d.tickets.filter((k) => k !== open).slice(0, 5);
    const vip = me.vip && me.vip.active;
    const TOPICS = ['📦 طلبي ما وصل', '💰 مشكلة بالنقاط', '⭐ شحن النجوم', '📈 التمويل', '💡 عندي اقتراح'];
    const bubble = (m) => `<div class="bb ${m.from === 'staff' ? 'bb-staff' : 'bb-me'}">${m.from === 'staff' ? '<img class="bb-av" src="/icons/support.svg" alt="">' : ''}<div class="bb-tx">${esc(m.text)}<small>${m.from === 'staff' ? 'الدعم · ' : ''}${ago(m.at)}</small></div></div>`;
    render(`${backBtn()}
      <section class="sp-hero"><img src="/icons/support.svg" alt=""><div><b>فريق دعم MF</b><small><i class="dot-on"></i>متواجدين · نرد عليك بأسرع وقت</small></div>${vip ? '<em class="vip-tag">👑 أولوية</em>' : ''}</section>
      ${open ? `<section class="card sp-chat"><div class="sp-chat-h"><b>تذكرة #${open.no}</b><span class="badge ${ST[open.status][2]}">${ST[open.status][0]} ${ST[open.status][1]}</span></div><div class="sp-thread" id="spT">${open.messages.map(bubble).join('')}</div></section>`
        : `<section class="card sp-empty"><b>شلون نكدر نساعدك؟ 👋</b><small>اختار موضوع أو اكتب مشكلتك، وتوصل للإدارة فوراً</small><div class="chips sp-topics">${TOPICS.map((t) => `<button class="chip-btn" data-t="${esc(t)}">${t}</button>`).join('')}</div></section>`}
      <section class="sp-compose"><textarea id="sTx" rows="2" placeholder="${open ? 'اكتب ردك…' : 'اكتب مشكلتك بالتفصيل…'}"></textarea><button id="sGo" class="sp-send" aria-label="إرسال">➤</button></section>
      <p class="muted center" style="font-size:12px;margin:0">تريد ترسل صورة أو بصمة؟ دزها بمحادثة البوت بعد /support</p>
      ${d.support ? `<button class="card promo" id="sDirect"><img class="promo-img" src="/icons/support.svg" alt=""><span><b>راسل الدعم مباشرة</b><small dir="ltr">@${esc(d.support)}</small></span><span class="arrow">←</span></button>` : ''}
      ${older.length ? `<section class="card"><h3>📋 تذاكرك السابقة</h3>${older.map((k) => `<div class="row"><span>#${k.no} · ${ST[k.status][0]} ${ST[k.status][1]}<small>${esc(((k.messages[0] || {}).text || '').slice(0, 60))}</small></span><span class="gold">${k.rating ? '★'.repeat(k.rating) : ''}</span></div>`).join('')}</section>` : ''}`);
    const t = document.getElementById('spT'); if (t) t.scrollTop = t.scrollHeight;
    const tx = document.getElementById('sTx');
    $page.querySelectorAll('[data-t]').forEach((b) => (b.onclick = () => { haptic(); tx.value = b.dataset.t.replace(/^\S+\s/, '') + ': '; tx.focus(); }));
    const dr = document.getElementById('sDirect'); if (dr) dr.onclick = () => openLink('https://t.me/' + d.support);
    const b = document.getElementById('sGo');
    b.onclick = async () => {
      if (!tx.value.trim()) { tx.focus(); return; }
      b.disabled = true; haptic('medium');
      try { const r = await api('support/open', { text: tx.value, id: open ? open.id : null }); notify('success'); toast(`✅ وصلت رسالتك · تذكرة #${r.no}`); pageSupport(); }
      catch (e) { notify('error'); toast(e.message, true); b.disabled = false; }
    };
  }

  // ---------- invite card: Telegram's share sheet + story
  async function shareCard() {
    haptic();
    try {
      const r = await api('share/prepare', { kind: 'card' });
      if (r.id && TG && TG.shareMessage) return TG.shareMessage(r.id, (sent) => { if (sent) { notify('success'); toast('🚀 انرسلت! كل واحد يدخل من رابطك ينحسبلك'); } });
      if (r.link) openLink(`https://t.me/share/url?url=${encodeURIComponent(r.link)}&text=${encodeURIComponent('🚀 تعال اجمع نقاط وارشق قناتك ببلاش!')}`);
    } catch (e) { toast(e.message, true); }
  }
  async function shareStory() {
    haptic();
    try {
      const r = await api('share/prepare', { kind: 'card' });
      if (!r.story || !TG || !TG.shareToStory) return toast('حدّث تيليجرام حتى تنشر ستوري', true);
      TG.shareToStory(r.story, { text: `🚀 اجمع نقاط ببلاش وارشق قناتك!\n${r.link || ''}`.slice(0, 200), widget_link: r.link ? { url: r.link, name: 'ادخل البوت' } : undefined });
    } catch (e) { toast(e.message, true); }
  }

  // ---------- 🎡 lucky wheel
  let wheelAngle = 0;
  // ---------- 🆕 what's new
  const dayStr = (t) => new Date(t).toLocaleDateString('ar-IQ', { year: 'numeric', month: 'long', day: 'numeric' });
  /** Full-screen slides. forced: the new update on open; no close until the last slide. */
  function newsViewer(u, { forced = false } = {}) {
    if (document.querySelector('.news-wrap')) return;
    const n = u.slides.length;
    let i = 0;
    const wrap = document.createElement('div');
    wrap.className = 'news-wrap';
    wrap.innerHTML = `<div class="news">
      <div class="news-bars">${u.slides.map(() => '<span><i></i></span>').join('')}</div>
      <div class="news-top"><span class="news-tag">🆕 ${forced ? 'تحديث جديد' : 'التحديثات'}</span><b>${esc(u.title)}</b>${forced ? '' : '<button class="x" data-x>✕</button>'}</div>
      <div class="news-view"><div class="news-track">${u.slides.map((s, k) => `<section class="news-slide" data-k="${k}">
        ${s.img ? `<div class="news-img"><img src="${esc(s.img)}" alt="" loading="${k < 2 ? 'eager' : 'lazy'}"></div>` : `<div class="news-img news-noimg"><span>${esc(s.icon || '✨')}</span></div>`}
        <div class="news-body"><span class="news-num">${k + 1} / ${n}</span><h2>${s.icon ? `<i>${esc(s.icon)}</i>` : ''}${esc(s.title)}</h2><p>${esc(s.text)}</p></div>
      </section>`).join('')}</div></div>
      <div class="news-nav"><button class="btn btn-secondary" id="nwPrev">→</button><button class="btn btn-primary" id="nwNext"></button></div>
    </div>`;
    document.body.appendChild(wrap);
    document.body.classList.add('no-scroll');
    sfx.play('open');
    const track = wrap.querySelector('.news-track'), prev = wrap.querySelector('#nwPrev'), next = wrap.querySelector('#nwNext');
    const bars = [...wrap.querySelectorAll('.news-bars i')];
    const close = () => { wrap.classList.add('out'); document.body.classList.remove('no-scroll'); setTimeout(() => wrap.remove(), 250); };
    const show = (k) => {
      i = Math.max(0, Math.min(n - 1, k));
      track.style.transform = `translateX(${i * 100}%)`; // RTL: the next slide comes from the left
      bars.forEach((b, j) => (b.style.width = j <= i ? '100%' : '0'));
      prev.style.visibility = i ? 'visible' : 'hidden';
      next.textContent = i < n - 1 ? `التالي (${i + 2}/${n}) ←` : forced ? '🚀 يلا نبدي' : '✅ تمام';
      next.classList.toggle('news-last', i === n - 1);
      const body = track.children[i].querySelector('.news-body'); if (body) body.scrollTop = 0;
    };
    const finish = async () => {
      notify('success'); close();
      if (forced || u.isNew) {
        try { await api('updates/seen'); } catch (_) {}
        if (me) { me.whatsNew = null; if (me.news) me.news.unseen = 0; }
        if (tab === 'home' || tab === 'news') go(tab); else newsFab();
      }
    };
    next.onclick = () => { haptic(); if (i < n - 1) show(i + 1); else finish(); };
    prev.onclick = () => { haptic(); show(i - 1); };
    wrap.addEventListener('click', (e) => { if (e.target.closest('[data-x]')) { haptic(); close(); } });
    // Swipe: left → next (RTL), right → back.
    let x0 = null, y0 = 0;
    track.addEventListener('touchstart', (e) => { x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; }, { passive: true });
    track.addEventListener('touchend', (e) => {
      if (x0 == null) return;
      const dx = e.changedTouches[0].clientX - x0, dy = e.changedTouches[0].clientY - y0; x0 = null;
      if (Math.abs(dx) < 45 || Math.abs(dy) > Math.abs(dx)) return;
      haptic(); if (dx < 0) { if (i < n - 1) show(i + 1); } else show(i - 1);
    });
    show(0);
  }

  async function pageNews() {
    render(`${backBtn()}<h1 class="page-title title-ic"><img src="/icons/news.svg" alt="">التحديثات</h1><div class="loader"><span></span></div>`);
    let list;
    try { list = (await api('updates')).updates; } catch (e) { return render(`${backBtn()}<div class="empty"><b>⚠️</b>${esc(e.message)}</div>`); }
    if (tab !== 'news') return;
    const cover = (u) => (u.slides.find((s) => s.img) || {}).img;
    render(`${backBtn()}<h1 class="page-title title-ic"><img src="/icons/news.svg" alt="">التحديثات</h1><p class="page-sub">كل شي جديد ضفناه للبوت، بالصور والشرح.</p>
      ${list.length ? list.map((u, k) => `<button class="card upd ${k === 0 ? 'upd-latest' : ''}" data-u="${k}">
        ${cover(u) ? `<span class="upd-cover"><img src="${esc(cover(u))}" alt="" loading="lazy"></span>` : ''}
        <span class="upd-meta">${u.isNew ? '<em class="upd-new">جديد</em>' : k === 0 ? '<em class="upd-last">آخر تحديث</em>' : ''}<b>${esc(u.title)}</b>
          <small>📅 ${dayStr(u.at)} · ${u.slides.length} شرائح</small>
          <span class="upd-icons">${u.slides.map((s) => esc(s.icon || '•')).join(' ')}</span></span>
        <span class="upd-go">شوف ←</span></button>`).join('') : '<div class="empty"><b>🆕</b>ماكو تحديثات بعد</div>'}`);
    $page.querySelectorAll('[data-u]').forEach((b) => (b.onclick = () => { haptic(); newsViewer(list[Number(b.dataset.u)]); }));
  }

  /** The small 🆕 button that floats on every page (not home: it has its own). */
  function newsFab() {
    let f = document.getElementById('newsFab');
    const show = me && me.news && me.news.latest && !['home', 'news', 'admin'].includes(tab);
    if (!show) { if (f) f.remove(); return; }
    if (!f) {
      f = document.createElement('button');
      f.id = 'newsFab'; f.className = 'news-fab'; f.setAttribute('aria-label', 'التحديثات');
      f.onclick = () => { haptic(); go('news'); };
      document.body.appendChild(f);
    }
    f.innerHTML = `<img src="/icons/news.svg" alt=""><span>الجديد</span>${me.news.unseen ? '<em></em><i class="fab-ring"></i>' : ''}`;
  }

  async function pageWheel() {
    render(`${backBtn()}<h1 class="page-title title-ic"><img src="/icons/wheel.svg" alt="">عجلة الحظ</h1><div class="loader"><span></span></div>`);
    let w;
    try { w = (await api('wheel')).wheel; } catch (e) { return render(`${backBtn()}<div class="empty"><b>⚠️</b>${esc(e.message)}</div>`); }
    if (tab !== 'wheel') return;
    if (!w.enabled) return render(`${backBtn()}<div class="empty"><b>🎡</b>العجلة متوقفة حالياً</div>`);
    const n = w.prizes.length, seg = 360 / n, R = 140, C = 150;
    const pt = (a, r = R) => [C + r * Math.sin((a * Math.PI) / 180), C - r * Math.cos((a * Math.PI) / 180)];
    const slices = w.prizes.map((p, i) => {
      const a0 = i * seg, a1 = a0 + seg, [x0, y0] = pt(a0), [x1, y1] = pt(a1), [tx, ty] = pt(a0 + seg / 2, R * 0.66);
      return `<path d="M${C},${C}L${x0},${y0}A${R},${R} 0 ${seg > 180 ? 1 : 0} 1 ${x1},${y1}Z" class="ws ws${i % 2}"/>
        <text x="${tx}" y="${ty}" transform="rotate(${a0 + seg / 2} ${tx} ${ty})" text-anchor="middle" dominant-baseline="middle">${fmt(p.points)}</text>`;
    }).join('');
    const bulbs = Array.from({ length: 24 }, (_, i) => { const [x, y] = pt(i * 15, R + 6); return `<circle cx="${x}" cy="${y}" r="3" class="bulb ${i % 2 ? 'b2' : ''}"/>`; }).join('');
    render(`${backBtn()}<h1 class="page-title title-ic"><img src="/icons/${w.gold ? 'vip' : 'wheel'}.svg" alt="">${w.gold ? 'العجلة الذهبية' : 'عجلة الحظ'}</h1>
      <p class="page-sub">لفة مجانية كل يوم${w.max > 1 ? ` · انت VIP 👑 عندك ${w.max} لفات` : ''}. الجوائز تنضاف فوراً لرصيدك.</p>
      <div class="wheel-box ${w.gold ? 'gold-wheel' : ''}">
        <div class="wheel-ptr"></div>
        <svg class="wheel" id="wheel" viewBox="0 0 300 300" style="transform:rotate(${wheelAngle}deg)"><circle cx="150" cy="150" r="148" class="wrim"/>${slices}${bulbs}<circle cx="150" cy="150" r="24" class="whub"/><text x="150" y="151" text-anchor="middle" dominant-baseline="middle" class="whub-t">MF</text></svg>
      </div>
      <button class="btn btn-primary wheel-go" id="spin" ${w.left ? '' : 'disabled'}>${w.left ? `🎡 لف العجلة (${w.left})` : '✅ لفيت اليوم · ارجع باچر'}</button>
      ${!w.vip && w.goldOffer ? `<button class="card promo" id="toVip"><img class="promo-img" src="/icons/vip.svg" alt=""><span><b>العجلة الذهبية: جوائز لحد ${fmt(w.goldOffer)} نقطة</b><small>VIP يلف العجلة الذهبية وياخذ أكثر من لفة كل يوم</small></span><span class="arrow">←</span></button>`
        : !w.vip && !w.left ? '<button class="card promo" id="toVip"><img class="promo-img" src="/icons/vip.svg" alt=""><span><b>تريد لفات زيادة؟</b><small>VIP ياخذ أكثر من لفة كل يوم</small></span><span class="arrow">←</span></button>' : ''}
      <div class="card"><h3>🎁 الجوائز</h3><div class="chips">${w.prizes.map((p) => `<span class="chip-btn" style="cursor:default">${fmt(p.points)} نقطة · ${p.chance}%</span>`).join('')}</div></div>`);
    const tv = document.getElementById('toVip'); if (tv) tv.onclick = vipSheet;
    const b = document.getElementById('spin');
    b.onclick = async () => {
      b.disabled = true; haptic('medium');
      try {
        const r = await api('wheel/spin');
        // Land the middle of the won slice under the pointer, after 5 full turns.
        const jitter = (Math.random() - 0.5) * seg * 0.6;
        const target = 360 - (r.index * seg + seg / 2) + jitter;
        wheelAngle = wheelAngle - (wheelAngle % 360) + 360 * 5 + target;
        const el = document.getElementById('wheel');
        el.style.transition = 'transform 4.2s cubic-bezier(.17,.67,.12,1)';
        el.style.transform = `rotate(${wheelAngle}deg)`;
        const tick = setInterval(() => sfx.play('tap'), 140);
        setTimeout(async () => {
          clearInterval(tick);
          if (r.points > 0) { notify('success'); winPopup({ reward: r.points, text: r.gold ? 'من العجلة الذهبية 👑' : 'من عجلة الحظ 🎡' }); } else toast('😅 هالمرة ماكو حظ، جرّب باچر');
          await refreshMe(); if (tab === 'wheel') pageWheel();
        }, 4300);
      } catch (e) { notify('error'); toast(e.message, true); }
    };
  }

  // ---------- funding: numbers for the channel owner
  async function fundStatsSheet(id) {
    let k;
    try { k = (await api('fund/stats', { id })).stats; } catch (e) { return toast(e.message, true); }
    openSheet(`📊 ${esc(k.title)}`, `
      <div class="grid3"><div class="num"><strong>${fmt(k.total)}</strong><span>اشتركوا</span></div><div class="num"><strong>${fmt(k.stayed)}</strong><span>باقين</span></div><div class="num"><strong>${fmt(k.left)}</strong><span>طلعوا</span></div></div>
      <div class="card balance-bar"><span>نسبة البقاء</span><b>${k.retention}%</b></div>
      <span class="bar"><i style="width:${Math.round((k.joined / k.target) * 100)}%"></i></span>
      <p class="muted" style="margin:0">${fmt(k.joined)} من ${fmt(k.target)} · ⚡ ${fmt(k.perHour)} عضو بالساعة${k.eta ? ` · يكمل تقريباً بعد ${k.eta < 48 ? k.eta + ' ساعة' : Math.ceil(k.eta / 24) + ' يوم'}` : ''}</p>
      ${k.days.length ? `<h3 style="margin:4px 0 0">المشتركين كل يوم</h3>${barChart(k.days.map((d) => d.day.slice(5)), k.days.map((d) => d.n), 'مشترك')}` : ''}
      <p class="muted" style="margin:0;font-size:12px">اللي يطلع من قناتك تنخصم نقاطه ويرجع مكانه للتمويل، فتوصلك العدد كامل.</p>`);
  }

  // ---------- referrals
  async function pageRefs() {
    render(`<h1 class="page-title title-ic"><img src="/icons/invite.svg" alt="">إحالاتي</h1><div class="loader"><span></span></div>`);
    let r;
    try { r = await api('referrals'); } catch (e) { return render(`<div class="empty"><b>⚠️</b>${esc(e.message)}</div>`); }
    if (tab !== 'refs') return;
    const st = { qualified: 'محسوبة', pending: 'بالانتظار', revoked: 'ملغية', rejected: 'مرفوضة' };
    render(`${backBtn()}<h1 class="page-title title-ic"><img src="/icons/invite.svg" alt="">الإحالات</h1>
      <p class="page-sub">عن كل صديق يدخل من رابطك ويكمل الاشتراك تاخذ <b style="color:var(--accent-glow)">${fmt(r.reward)}</b> نقطة.</p>
      ${r.share ? `<div class="card share-card">💸 <span><b>وتاخذ ${fmt(r.share)}% من كل شحن يسويه صديقك، للأبد!</b><small>ربحت منها لحد هسه: ${fmt(r.shareEarned)} نقطة</small></span></div>` : ''}
      <div class="card"><h3>🔗 رابط دعوتك</h3>
        ${r.link ? `<div class="link-box"><span style="flex:1">${esc(r.link)}</span></div>
        <div class="two" style="margin-top:10px"><button class="btn btn-secondary" id="copy">📋 نسخ</button><button class="btn btn-primary" id="share">📤 مشاركة</button></div>
        <div class="two" style="margin-top:8px"><button class="btn btn-secondary" id="card">🎴 بطاقة دعوة</button><button class="btn btn-secondary" id="story">📸 انشر ستوري</button></div>`
        : '<p class="muted">الرابط مو جاهز بعد (لازم المشرف يضبط BOT_USERNAME).</p>'}
      </div>
      <div class="grid3">
        <div class="num"><strong>${r.qualified}</strong><span>محسوبة</span></div>
        <div class="num"><strong>${r.pending}</strong><span>بالانتظار</span></div>
        <div class="num"><strong>${fmt(r.earned)}</strong><span>نقاط ربحتها</span></div>
      </div>
      <div class="card"><h3>🏆 أكثر الداعين</h3>
        ${r.top.length ? r.top.map((t, i) => `<div class="row ${t.me ? 'me' : ''}"><span><span class="rank">${i + 1}</span><bdi>${esc(t.name)}</bdi></span><b>${t.n}</b></div>`).join('') : '<p class="muted">بعد ماكو أحد، كون الأول 🔥</p>'}
      </div>
      <div class="card"><h3>🕒 آخر دعواتك</h3>
        ${r.recent.length ? r.recent.map((x) => `<div class="row"><span><bdi>${esc(x.name)}</bdi><small>${ago(x.at)}</small></span><span class="badge ${x.status}">${st[x.status] || x.status}</span></div>`).join('') : '<p class="muted">لسه ما دعيت أحد.</p>'}
      </div>`);
    const copy = document.getElementById('copy');
    if (copy) copy.onclick = async () => {
      try { await navigator.clipboard.writeText(r.link); toast('✅ انسخ الرابط'); }
      catch (_) { const t = document.createElement('textarea'); t.value = r.link; document.body.appendChild(t); t.select(); document.execCommand('copy'); t.remove(); toast('✅ انسخ الرابط'); }
    };
    const cardB = document.getElementById('card'); if (cardB) cardB.onclick = shareCard;
    const storyB = document.getElementById('story'); if (storyB) storyB.onclick = shareStory;
    const share = document.getElementById('share');
    if (share) share.onclick = () => openLink(`https://t.me/share/url?url=${encodeURIComponent(r.link)}&text=${encodeURIComponent('🚀 تعال اجمع نقاط وموّل قناتك ببلاش!')}`);
  }

  // ---------- المتصدرين: weekly boards with prizes
  let topBoard = 'refs';
  async function pageTop() {
    render(`<h1 class="page-title title-ic"><img src="/icons/top.svg" alt="">المتصدرين</h1><div class="loader"><span></span></div>`);
    let r;
    try { r = await api('top', { board: topBoard }); } catch (e) { return render(`<div class="empty"><b>⚠️</b>${esc(e.message)}</div>`); }
    if (tab !== 'top') return;
    const B = r.boards.find((b) => b.key === r.board) || r.boards[0];
    const unit = (n) => `${fmt(n)} ${B.unit}`;
    // Picture (or first letter if there's none); tapping a member opens their Telegram profile.
    const av = (p, cls = '') => `<span class="lb-av ${cls}">${esc(String(p.first).charAt(0).toUpperCase())}${p.photo ? `<img src="${esc(p.photo)}" alt="" loading="lazy">` : ''}</span>`;
    const who = (p, inner) => p.id ? `<button class="lb-who" data-u="${p.id}">${inner}</button>` : inner;
    const [p1, p2, p3] = r.top;
    const medal = (n) => `<img class="medal" src="/icons/medal${n}.svg" alt="${n}">`;
    const podium = (p, place) => p ? `<div class="pod pod${place}">${who(p, `<span class="pod-av">${av(p)}${medal(place)}</span><b><bdi>${esc(p.first)}</bdi></b>`)}<small>${unit(p.n)}</small>
      <div class="pod-step">${r.prizes[place - 1] > 0 ? `<em><span dir="ltr">+${fmt(r.prizes[place - 1])}</span><small>نقطة</small></em>` : `<em>${place}</em>`}</div></div>` : `<div class="pod pod${place} empty-pod"><span class="pod-av"><span class="lb-av">؟</span>${medal(place)}</span><b>—</b><small>مكانك فاضي</small><div class="pod-step"><em>${place}</em></div></div>`;
    const prizes = r.prizes.map((p, i) => (p > 0 ? `<span class="pz">${i < 3 ? medal(i + 1) : `${i + 1}.`}<b>${fmt(p)}</b></span>` : '')).filter(Boolean);
    render(`<h1 class="page-title title-ic"><img src="/icons/top.svg" alt="">المتصدرين</h1>
      <p class="page-sub">ترتيب هالأسبوع · ينتهي بعد <b id="lbLeft">${timeLeftLong(r.endsAt - Date.now())}</b></p>
      <div class="seg">${r.boards.map((b) => `<button class="${b.key === r.board ? 'on' : ''}" data-b="${b.key}">${b.icon} ${esc(b.title)}</button>`).join('')}</div>
      <div class="podium">${podium(p2, 2)}${podium(p1, 1)}${podium(p3, 3)}</div>
      ${prizes.length ? `<div class="card prize-card"><img class="promo-img" src="/icons/bonus.svg" alt=""><span><b>جوائز الأسبوع بالنقاط</b><span class="pz-row">${prizes.join('')}</span><small>تنضاف تلقائياً نهاية الأسبوع</small></span></div>` : ''}
      ${r.top.length > 3 ? `<div class="card lb-list">${r.top.slice(3).map((p) => `<div class="lb-row ${p.me ? 'me' : ''}"><span class="lb-rank">${p.rank}</span>${who(p, `${av(p)}<bdi>${esc(p.name)}</bdi>`)}<b>${unit(p.n)}</b></div>`).join('')}</div>` : ''}
      ${!r.top.length ? '<div class="empty"><b>🏁</b>بعد محد بدأ هالأسبوع، كون الأول!</div>' : ''}
      <div class="card lb-row me mine"><span class="lb-rank">${r.me.rank || '—'}</span>${av({ first: me.user.firstName || me.user.name, photo: r.myPhoto })}<span>انت</span><b>${unit(r.me.n)}</b></div>
      ${r.lastWinners && r.lastWinners.length ? `<div class="card"><div class="card-head"><b>🏅 فائزين الأسبوع الماضي</b></div>${r.lastWinners.map((w) => `<div class="row"><span class="lw">${w.rank <= 3 ? medal(w.rank) : `<span class="rank">${w.rank}</span>`}<bdi>${esc(w.name)}</bdi></span><b class="gold">+${fmt(w.prize)}</b></div>`).join('')}</div>` : ''}`);
    $page.querySelectorAll('[data-b]').forEach((b) => (b.onclick = () => { haptic(); topBoard = b.dataset.b; pageTop(); }));
    $page.querySelectorAll('.lb-av img').forEach((img) => img.addEventListener('error', () => img.remove()));
    const people = Object.fromEntries(r.top.map((p) => [p.id, p]));
    $page.querySelectorAll('[data-u]').forEach((b) => (b.onclick = () => {
      const p = people[b.dataset.u];
      haptic();
      if (p && p.username) openLink('https://t.me/' + p.username);
      else toast('هذا العضو ما عنده يوزر، فتيليجرام ما يسمح نفتح حسابه', true);
    }));
    const left = document.getElementById('lbLeft');
    timers.push(setInterval(() => { left.textContent = timeLeftLong(r.endsAt - Date.now()); }, 30000));
  }
  function timeLeftLong(ms) {
    const m = Math.max(0, Math.floor(ms / 60000)), d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60);
    return d ? `${d} يوم و ${h} ساعة` : h ? `${h} ساعة و ${m % 60} دقيقة` : `${m % 60} دقيقة`;
  }

  // ---------- history
  async function pageHistory() {
    render(`<h1 class="page-title title-ic"><img src="/icons/history.svg" alt="">السجل</h1><div class="loader"><span></span></div>`);
    let r;
    try { r = await api('history'); } catch (e) { return render(`<div class="empty"><b>⚠️</b>${esc(e.message)}</div>`); }
    if (tab !== 'history') return;
    render(`${backBtn()}<h1 class="page-title title-ic"><img src="/icons/history.svg" alt="">السجل</h1>
      <div class="card"><div class="row"><span>رصيدك الحالي</span><b style="color:var(--accent-glow);font-size:20px">${fmt(me.user.points)}</b></div></div>
      <div class="card">${r.items.length ? r.items.map((i) => `<div class="row"><span>${esc(i.reason)}<small>${ago(i.created_at)}</small></span>
        <span class="${i.amount >= 0 ? 'plus' : 'minus'}">${i.amount >= 0 ? '+' : ''}${fmt(i.amount)}</span></div>`).join('') : '<div class="empty"><b>📭</b>ماكو حركات بعد</div>'}</div>`);
  }

  // ---------- admin
  async function pageAdmin() {
    render(`<h1 class="page-title">⚙️ الإدارة</h1><div class="loader"><span></span></div>`);
    let stats, tasks, forced, settings, bc;
    try {
      [stats, tasks, forced, settings, bc] = await Promise.all([api('admin/stats'), api('admin/tasks/list'), api('admin/forced/list'), api('admin/settings/get'), api('admin/broadcast/status')]);

    } catch (e) { return render(`<div class="empty"><b>⚠️</b>${esc(e.message)}</div>`); }
    if (tab !== 'admin') return;
    const s = settings.settings;
    const owner = stats.role === 'owner';
    const typeName = { channel: '📢 قناة/كروب', folder: '📁 مجلد', link: '🔗 رابط' };
    render(`<h1 class="page-title">⚙️ الإدارة</h1>
      <div class="kv">
        <div class="num"><strong>${stats.users}</strong><span>المستخدمين</span></div>
        <div class="num"><strong>${stats.new24 || 0}</strong><span>جدد 24س</span></div>
        <div class="num"><strong>${stats.active24 || 0}</strong><span>نشطين 24س</span></div>
        <div class="num"><strong>${fmt(stats.points)}</strong><span>مجموع النقاط</span></div>
        <div class="num"><strong>${stats.refs}</strong><span>دعوات</span></div>
        <div class="num"><strong>${stats.blocked || 0}</strong><span>حاظرين</span></div>
        <div class="num"><strong>⭐ ${fmt(stats.stars || 0)}</strong><span>نجوم مبيوعة</span></div>
      </div>
      <section class="card stat-card">
        <div class="seg" id="statSeg">${[['today', 'اليوم'], ['yesterday', 'أمس'], ['week', 'الأسبوع'], ['month', 'الشهر']].map(([k, l], i) => `<button data-range="${k}" class="${i ? '' : 'on'}">${l}</button>`).join('')}</div>
        <div class="seg seg-sm" id="statSeg2">${[['lastweek', 'الأسبوع الماضي'], ['lastmonth', 'الشهر الماضي']].map(([k, l]) => `<button data-range="${k}">${l}</button>`).join('')}</div>
        <div id="statBox" class="stat-grid"><p class="muted">⏳</p></div>
        <div id="profitBox" class="profit"></div>
      </section>
      <details class="card" id="dCharts"><summary>📈 الرسوم البيانية</summary><div class="inner">
        <div class="seg" id="chMetric">${[['users', 'أعضاء'], ['refs', 'دعوات'], ['orders', 'طلبات'], ['stars', 'نجوم'], ['tasks', 'مهام'], ['joins', 'تمويل']].map(([k, l], i) => `<button data-m="${k}" class="${i ? '' : 'on'}">${l}</button>`).join('')}</div>
        <div class="seg seg-sm" id="chDays">${[[7, '7 أيام'], [30, '30 يوم'], [90, '90 يوم']].map(([k, l]) => `<button data-d="${k}" class="${k === 30 ? 'on' : ''}">${l}</button>`).join('')}</div>
        <div id="chartBox"><p class="muted">⏳</p></div>
      </div></details>
      <details class="card" id="dTickets"><summary>🛟 تذاكر الدعم</summary><div class="inner" id="tkBox"><p class="muted">تحميل…</p></div></details>
      <details class="card" id="dCoupons"><summary>🎟 أكواد الهدايا والخصم</summary><div class="inner">
        <form id="fCoupon" class="inner" style="padding:0">
          <div class="two">
            <label class="field">النوع<select name="type"><option value="points">🎁 نقاط</option><option value="discount">🔻 خصم % على الرشق</option></select></label>
            <label class="field">القيمة (نقاط أو %)<input name="value" type="number" step="0.01" value="1"></label>
            <label class="field">كم شخص يستخدمه<input name="maxUses" type="number" value="50"></label>
            <label class="field">ينتهي بعد (أيام، 0 = أبد)<input name="days" type="number" value="7"></label>
          </div>
          <label class="field">الكود (فارغ = عشوائي)<input name="code" dir="ltr" placeholder="MF-RAMADAN" style="text-transform:uppercase"></label>
          <button class="btn btn-primary">➕ سوّي كود</button>
        </form>
        <div id="cpBox"></div>
      </div></details>
      ${owner ? `<details class="card"><summary>⚖️ نظام النقاط المقترح</summary><div class="inner">
        <p class="muted" style="line-height:1.9">نظام يخلي رصيد اللوحة يطول ويربحك:<br>
        • الدخول اليومي: 0.1 → 0.8 (2 نقطة بالأسبوع)<br>• الدعوة: 1 نقطة<br>• المهمة: 0.25 نقطة<br>
        • الرشق: 5 طلبات باليوم، والأسعار = كلفة اللوحة × 600<br>• النجمة = نقطة (تربحك تقريباً 8 أضعاف كلفة الرشق)<br>
        <b>انطبق تلقائياً أول مرة اشتغل التحديث.</b> الزر يرجعه إذا غيّرت شي.</p>
        <label class="row"><span>رجّع نقاط كل المهام إلى 0.25 وسعّر الخدمات من جديد</span><input type="checkbox" id="ecoTasks" checked></label>
        <button class="btn btn-primary" id="ecoApply">⚖️ طبّق النظام المقترح</button>
      </div></details>` : ''}

      <details class="card" open><summary>🎯 المهام (${tasks.tasks.length})</summary><div class="inner">
        <form id="fTask" class="inner" style="padding:0">
          <label class="field">النوع<select name="type"><option value="channel">اشتراك بقناة/كروب</option><option value="folder">إضافة مجلد</option><option value="link">زيارة رابط</option></select></label>
          <label class="field" data-for="chat">القناة (@username أو -100…) — البوت لازم يكون أدمن<input name="chat" placeholder="@channel"></label>
          <label class="field">الرابط (اختياري للقنوات العامة)<input name="url" placeholder="https://t.me/..."></label>
          <div class="two"><label class="field">العنوان<input name="title" placeholder="تلقائي من القناة"></label>
          <label class="field">النقاط<input name="reward" type="number" step="0.001" value="1"></label></div>
          <button class="btn btn-primary">➕ إضافة مهمة</button>
        </form>
        ${tasks.tasks.map((t) => `<div class="row"><span><bdi>${esc(t.title)}</bdi><small>${typeName[t.type] || t.type} · ${fmt(t.reward)} نقطة · أنجزها ${t.done}${t.active ? '' : ' · ⛔ موقوفة'}</small></span>
          <span class="task-btns"><button class="btn btn-secondary btn-sm" data-tog="${t.id}" data-a="${t.active ? 0 : 1}">${t.active ? 'إيقاف' : 'تشغيل'}</button>
          <button class="btn btn-danger btn-sm" data-del="${t.id}">حذف</button></span></div>`).join('')}
      </div></details>

      <details class="card" id="dStore"><summary>⚡ خدمات الرشق</summary><div class="inner" id="storeBox"><p class="muted">تحميل…</p></div></details>

      <details class="card" id="dStars"><summary>⭐ مدفوعات النجوم</summary><div class="inner" id="starsBox"><p class="muted">تحميل…</p></div></details>

      <details class="card" id="dFund"><summary>📈 التمويلات</summary><div class="inner" id="fundBox"><p class="muted">تحميل…</p></div></details>

      <details class="card"><summary>📢 الاشتراك الإجباري (${forced.chats.length})</summary><div class="inner">
        <form id="fForced" class="two"><label class="field">القناة<input name="chat" placeholder="@channel"></label><label class="field">رابط (للخاصة)<input name="url"></label>
          <button class="btn btn-primary" style="grid-column:1/-1">➕ إضافة</button></form>
        ${forced.chats.map((c) => `<div class="row"><span><bdi>${esc(c.title || c.chat_id)}</bdi><small>${esc(c.chat_id)}${c.active === false ? ' · ⛔ موقوفة (البوت انشال منها)' : ''}</small></span><button class="btn btn-danger btn-sm" data-fdel="${esc(c.chat_id)}">🗑</button></div>`).join('') || '<p class="muted">ماكو قنوات إجبارية.</p>'}
      </div></details>

      <details class="card" id="dVip"><summary>👑 أعضاء VIP (هدية بلا دفع)</summary><div class="inner" id="vipBox"><p class="muted">افتحها حتى تنحمل…</p></div></details>

      <details class="card"><summary>👤 المستخدمين</summary><div class="inner">
        <form id="fFind" class="two"><label class="field" style="grid-column:1/-1">الآيدي أو اليوزر<input name="q" placeholder="123456 أو @user"></label>
          <button class="btn btn-secondary" style="grid-column:1/-1">🔍 بحث</button></form>
        <div id="userBox"></div>
      </div></details>

      <details class="card"><summary>🛠 الإعدادات</summary><div class="inner">
        <form id="fSet" class="inner" style="padding:0">
          <div class="two">
            <label class="field">نقاط كل دعوة<input name="referral_reward" type="number" step="0.001" value="${esc(s.referral_reward)}"></label>
            <label class="field">انتظار مهمة الرابط (ثانية)<input name="link_task_wait" type="number" value="${esc(s.link_task_wait)}"></label>
          </div>
          <label class="field">جوائز الدخول اليومي (مفصولة بفاصلة)<input name="daily_rewards" value="${esc(s.daily_rewards)}"></label>
          <label class="field">قناة الأخبار (تطلع بالرئيسية)<input name="news_channel" value="${esc(s.news_channel)}" placeholder="@channel"></label>
          <div class="two">
            <label class="field">الرشق<select name="store_enabled"><option value="1">شغال</option><option value="0" ${s.store_enabled === '0' ? 'selected' : ''}>متوقف</option></select></label>
            <label class="field">طلبات رشق باليوم لكل عضو<input name="store_daily_limit" type="number" value="${esc(s.store_daily_limit)}"></label>
            <label class="field">الشحن بالنجوم<select name="stars_enabled"><option value="1">شغال</option><option value="0" ${s.stars_enabled === '0' ? 'selected' : ''}>متوقف</option></select></label>
            <label class="field">نقاط لكل نجمة<input name="stars_rate" type="number" step="0.01" value="${esc(s.stars_rate)}"></label>
            <label class="field">أقل عدد نجوم<input name="stars_min" type="number" value="${esc(s.stars_min)}"></label>
            <label class="field">مضاعف التسعير التلقائي<input name="price_multiplier" type="number" value="${esc(s.price_multiplier)}"></label>
            <label class="field">التمويل<select name="fund_enabled"><option value="1">شغال</option><option value="0" ${s.fund_enabled === '0' ? 'selected' : ''}>متوقف</option></select></label>
            <label class="field">سعر العضو بالتمويل<input name="fund_price" type="number" step="0.01" value="${esc(s.fund_price)}"></label>
            <label class="field">نقاط المشترك<input name="fund_reward" type="number" step="0.01" value="${esc(s.fund_reward)}"></label>
            <label class="field">أقل / أكثر عدد<input name="fund_min" type="number" value="${esc(s.fund_min)}" style="margin-bottom:4px"><input name="fund_max" type="number" value="${esc(s.fund_max)}"></label>
          </div>
          <label class="field">🛟 تذاكر الدعم داخل البوت<select name="tickets_enabled"><option value="1">شغالة</option><option value="0" ${s.tickets_enabled === '0' ? 'selected' : ''}>مطفية (زر الدعم يفتح اليوزر)</option></select></label>
          <label class="field">💬 يوزر الدعم (بدون @، فارغ = يختفي الزر)<input name="support_user" value="${esc(s.support_user || '')}" dir="ltr" placeholder="O1916"></label>
          <label class="field">💳 يوزر «شحن بطرق أخرى» (بدون @، فارغ = يختفي الزر)<input name="pay_user" value="${esc(s.pay_user || '')}" dir="ltr" placeholder="O1916"></label>
          <label class="field">🎨 ألوان التطبيق<select name="theme">${[['gold', 'ذهبي'], ['violet', 'بنفسجي'], ['ocean', 'أزرق'], ['emerald', 'زمردي']].map(([k, l]) => `<option value="${k}" ${s.theme === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
          <label class="field">وضع الصيانة<select name="maintenance"><option value="0">مطفي</option><option value="1" ${s.maintenance === '1' ? 'selected' : ''}>شغال</option></select></label>
          <button class="btn btn-primary">💾 حفظ</button>
        </form>
      </div></details>

      <details class="card"><summary>🔔 الإشعارات والتقارير</summary><div class="inner">
        <form id="fNotify" class="inner" style="padding:0">
          <p class="muted" style="margin:0">توصل رسالة بالبوت للمالك ولكل المشرفين عن كل وحدة شغالة.</p>
          ${[['notify_users', '🆕 عضو جديد يدخل البوت (ويا الداعي إذا دخل من رابط)'], ['notify_refs', '✅ دعوة انحسبت (بعد الاشتراك الإجباري)'], ['notify_orders', '⚡ طلب رشق'], ['notify_fund', '📈 تمويل جديد'], ['notify_stars', '⭐ شحن نجوم و VIP'], ['notify_transfers', '🔁 تحويل نقاط بين الأعضاء'], ['notify_reports', '📊 تقرير كل يوم، وكل أسبوع (السبت)، وكل شهر']].map(([k, l]) => `<label class="field">${l}<select name="${k}"><option value="1">شغال</option><option value="0" ${s[k] === '0' ? 'selected' : ''}>مطفي</option></select></label>`).join('')}
          <button class="btn btn-primary">💾 حفظ</button>
        </form>
      </div></details>

      <details class="card"><summary>🏆 المستويات والمتصدرين والبونص</summary><div class="inner">
        <form id="fRank" class="inner" style="padding:0">
          <label class="field">المستويات (الاسم:النقاط اللي لازم يربحها، مفصولة بفاصلة)<input name="levels" value="${esc(s.levels)}"></label>
          <p class="muted" style="margin:-4px 0 0">المستوى يمشي على كل النقاط اللي ربحها العضو (مو رصيده)، فالصرف ما ينزّله.</p>
          <label class="field">المتصدرين الأسبوعي<select name="lb_enabled"><option value="1">شغال</option><option value="0" ${s.lb_enabled === '0' ? 'selected' : ''}>متوقف</option></select></label>
          <p class="muted" style="margin:-4px 0 0">جوائز كل قائمة بالنقاط: الأول،الثاني،الثالث… (اتركها فارغة = بدون جوائز). تنضاف تلقائياً كل سبت 12 بالليل (بتوقيت بغداد).</p>
          <label class="field">👥 جوائز الدعوات<input name="lb_refs_prizes" value="${esc(s.lb_refs_prizes)}" placeholder="10,5,3" dir="ltr"></label>
          <label class="field">🎯 جوائز المهام<input name="lb_tasks_prizes" value="${esc(s.lb_tasks_prizes)}" placeholder="5,3,2" dir="ltr"></label>
          <label class="field">⚡ جوائز الرشق (أكثر ناس صرفوا نقاط)<input name="lb_spend_prizes" value="${esc(s.lb_spend_prizes)}" placeholder="مثلاً 20,10,5" dir="ltr"></label>
          <div class="two">
            <label class="field">🎁 بونص: عدد المهام باليوم (0 = مطفي)<input name="bonus_tasks" type="number" value="${esc(s.bonus_tasks)}"></label>
            <label class="field">🎁 نقاط البونص<input name="bonus_reward" type="number" step="0.01" value="${esc(s.bonus_reward)}"></label>
          </div>
          <button class="btn btn-primary">💾 حفظ</button>
        </form>
      </div></details>

      <details class="card"><summary>📣 الإذاعة</summary><div class="inner">
        <p class="muted">${bc.last ? `آخر إذاعة: ${{ running: '⏳ شغالة', done: '✅ خلصت', stopped: '⛔ موقوفة' }[bc.last.status] || bc.last.status} · وصلت ${bc.last.sent} · فشلت ${bc.last.failed}` : 'ماكو إذاعات بعد.'} · الجمهور: ${bc.audience}</p>
        <p class="muted" style="margin:0;font-size:12.5px">💡 تريد ترسل فيديو أو بصمة، أو <b>تحوّل</b> رسالة من حسابك أو من قناة؟ دز /broadcast بالبوت وارسلها هناك.</p>
        <form id="fBc" class="inner" style="padding:0"><label class="field">الرسالة (يدعم &lt;b&gt; و &lt;a href&gt;)<textarea name="text"></textarea></label>
          <div class="field">🖼 صورة (اختياري)
            <label class="bc-pic" id="bcPic"><input type="file" accept="image/*" hidden id="bcFile"><span class="bc-pic-empty">📷 اختار صورة من جهازك</span></label></div>
          <div class="field">🔘 الأزرار
            <div id="bcBtns" class="bc-btns"></div>
            <button type="button" class="btn btn-secondary btn-sm" id="bcAdd">➕ زر جديد</button>
            <small class="muted">🔗 إذا كتبت رابط (أو @يوزر) الزر يفتحه · 💬 إذا كتبت كلام يطلع للعضو من يدوس الزر</small></div>
          <label class="field">👥 لمن؟<select name="segment">${(bc.segments || []).map((g) => `<option value="${g.key}">${esc(g.title)}</option>`).join('')}</select></label>
          <label class="row"><span>زر «🚀 فتح البوت» تحت الرسالة</span><input type="checkbox" name="openBtn" checked></label>
          <p class="muted" id="bcCount" style="margin:0"></p>
          <div class="two"><button class="btn btn-secondary" name="test" value="1">🧪 تجربة لي</button><button class="btn btn-primary">📣 إرسال</button></div></form>
        ${(bc.list || []).filter((b) => b.status === 'running' || b.status === 'scheduled').map((b) => `<div class="row"><span>${b.status === 'running' ? `⏳ شغالة · ${b.sent}/${b.total || '?'}` : `⏰ مجدولة ${new Date(b.scheduleAt).toLocaleString('ar-IQ')}`}<small>${esc(b.text || b.kind)}</small></span><button class="btn btn-danger btn-sm" data-bstop="${b.id}">⛔</button></div>`).join('')}
      </div></details>

      <details class="card" id="dNews"><summary>🆕 التحديثات (صفحة الجديد)</summary><div class="inner" id="newsBox"><p class="muted">افتحها حتى تنحمل…</p></div></details>

      <details class="card"><summary>👑 VIP والنجوم والعمولة</summary><div class="inner">
        <form id="fMoney" class="inner" style="padding:0">
          <div class="two">
            <label class="field">اشتراك VIP<select name="vip_enabled"><option value="1">شغال</option><option value="0" ${s.vip_enabled === '0' ? 'selected' : ''}>متوقف</option></select></label>
            <label class="field">سعر VIP (نجوم بالشهر)<input name="vip_price" type="number" value="${esc(s.vip_price)}"></label>
            <label class="field">خصم VIP على الرشق %<input name="vip_discount" type="number" value="${esc(s.vip_discount)}"></label>
            <label class="field">مضاعف الدخول اليومي<input name="vip_daily_mult" type="number" step="0.1" value="${esc(s.vip_daily_mult)}"></label>
            <label class="field">طلبات رشق باليوم لـ VIP<input name="vip_store_limit" type="number" value="${esc(s.vip_store_limit)}"></label>
            <label class="field">لفات العجلة لـ VIP<input name="vip_wheel_spins" type="number" value="${esc(s.vip_wheel_spins)}"></label>
            <label class="field">🎁 هدية الاشتراك (نقاط كل شهر)<input name="vip_gift" type="number" step="0.01" value="${esc(s.vip_gift)}"></label>
            <label class="field">💰 نقاط زيادة من المهام والتمويل %<input name="vip_earn_bonus" type="number" value="${esc(s.vip_earn_bonus)}"></label>
            <label class="field">⭐ بونص شحن النجوم لـ VIP %<input name="vip_stars_bonus" type="number" value="${esc(s.vip_stars_bonus)}"></label>
            <label class="field">📈 خصم التمويل لـ VIP %<input name="vip_fund_discount" type="number" value="${esc(s.vip_fund_discount)}"></label>
            <label class="field">💸 عمولة التحويل لـ VIP<input name="vip_transfer_fee" type="number" step="0.01" value="${esc(s.vip_transfer_fee)}"></label>
            <label class="field">💸 حد التحويل اليومي لـ VIP<input name="vip_transfer_max" type="number" value="${esc(s.vip_transfer_max)}"></label>
          </div>
          <label class="field">👑 جوائز العجلة الذهبية (نقاط:وزن، فارغ = العادية)<input name="vip_wheel_prizes" dir="ltr" value="${esc(s.vip_wheel_prizes)}"></label>
          <p class="muted" style="margin:-4px 0 0;font-size:12px">💎 الخدمات الحصرية: من الرشق ← خدمات المتجر، زر 👑 بكل خدمة. وتذاكر VIP توصلك مكتوب عليها أولوية وتطلع أول القائمة.</p>
          <label class="field">⭐ باقات النجوم (نجوم:بونص%)<input name="stars_packs" dir="ltr" value="${esc(s.stars_packs)}"></label>
          <div class="two">
            <label class="field">💸 عمولة الداعي من الشحن %<input name="ref_share" type="number" step="0.1" value="${esc(s.ref_share)}"></label>
            <label class="field">💵 النجمة تسوى ($)<input name="star_usd" type="number" step="0.001" value="${esc(s.star_usd)}"></label>
          </div>
          <label class="field">🛡 حماية الربح: إذا السعر نزل تحت كلفة × (0 = مطفية)<input name="price_guard" type="number" value="${esc(s.price_guard)}"></label>
          <p class="muted" style="margin:-4px 0 0;font-size:12px">كل يوم يفحص أسعار اللوحات؛ إذا وحدة غلّت وصار السعر تحت كلفة × هالرقم، يرفعه لـ كلفة × ${esc(s.price_multiplier)} ويبلغك.</p>
          <button class="btn btn-primary">💾 حفظ</button>
        </form>
      </div></details>

      <details class="card"><summary>🎡 العجلة والتذكير والتحويل</summary><div class="inner">
        <form id="fEngage" class="inner" style="padding:0">
          <label class="field">🎡 عجلة الحظ<select name="wheel_enabled"><option value="1">شغالة</option><option value="0" ${s.wheel_enabled === '0' ? 'selected' : ''}>مطفية</option></select></label>
          <label class="field">جوائز العجلة (نقاط:وزن، الوزن الأكبر = يطلع أكثر)<input name="wheel_prizes" dir="ltr" value="${esc(s.wheel_prizes)}"></label>
          <label class="field">⏰ تذكير الدخول اليومي (7–11 بالليل)<select name="remind_enabled"><option value="1">شغال</option><option value="0" ${s.remind_enabled === '0' ? 'selected' : ''}>مطفي</option></select></label>
          <div class="two">
            <label class="field">💛 هدية الرجوع بعد كم يوم غياب (0 = مطفية)<input name="winback_days" type="number" value="${esc(s.winback_days)}"></label>
            <label class="field">نقاط هدية الرجوع<input name="winback_gift" type="number" step="0.01" value="${esc(s.winback_gift)}"></label>
            <label class="field">🔁 تحويل النقاط<select name="transfer_enabled"><option value="1">شغال</option><option value="0" ${s.transfer_enabled === '0' ? 'selected' : ''}>متوقف</option></select></label>
            <label class="field">عمولة التحويل (نقاط)<input name="transfer_fee" type="number" step="0.01" value="${esc(s.transfer_fee)}"></label>
            <label class="field">أعلى تحويل باليوم<input name="transfer_daily_max" type="number" step="0.01" value="${esc(s.transfer_daily_max)}"></label>
            <label class="field">الجدد ينتظرون (أيام)<input name="transfer_min_days" type="number" value="${esc(s.transfer_min_days)}"></label>
          </div>
          <button class="btn btn-primary">💾 حفظ</button>
        </form>
        <button class="btn btn-secondary" id="xferList">🔁 شوف آخر التحويلات</button>
        <div id="xferBox"></div>
      </div></details>

      <details class="card"><summary>📢 قناة الإثباتات والنسخ والتصدير</summary><div class="inner">
        <form id="fProof" class="inner" style="padding:0">
          <label class="field">✅ قناة الإثباتات (كل طلب يكمل ينشر بيها، البوت لازم أدمن)<input name="proofs_channel" dir="ltr" value="${esc(s.proofs_channel)}" placeholder="@proofs"></label>
          <label class="field">💾 وين توصل النسخة الاحتياطية اليومية (فارغ = المالك)<input name="backup_chat" dir="ltr" value="${esc(s.backup_chat)}" placeholder="آيدي كروب أو قناة خاصة"></label>
          <button class="btn btn-primary">💾 حفظ</button>
        </form>
        <div class="two"><button class="btn btn-secondary" id="proofTest">🧪 جرّب قناة الإثباتات</button>${owner ? '<button class="btn btn-secondary" id="backupNow">💾 نسخة هسه</button>' : ''}</div>
        <div class="two"><select id="expSeg" class="mini" style="width:100%">${(bc.segments || []).map((g) => `<option value="${g.key}">${esc(g.title)}</option>`).join('')}</select><button class="btn btn-secondary" id="expGo">📤 تصدير الأعضاء (Excel)</button></div>
      </div></details>

      ${owner ? `<details class="card" id="dAudit"><summary>🧾 سجل المشرفين</summary><div class="inner" id="auditBox"><p class="muted">تحميل…</p></div></details>` : ''}

      ${owner ? `<details class="card"><summary>🛡 المشرفين</summary><div class="inner" id="admBox"><p class="muted">تحميل…</p></div></details>
      <details class="card"><summary>♻️ تصفير البوت</summary><div class="inner">
        <p class="muted">الأعضاء يبقون مثل ما هم. اختار شنو يتصفّر. قبل التصفير تنحفظ نسخة من الأرقام القديمة بالقاعدة (جداول mfbackup).</p>
        <form id="fReset" class="inner" style="padding:0">
          <label class="row"><span>💰 النقاط + السجل + الدخول اليومي</span><input type="checkbox" name="points" checked></label>
          <label class="row"><span>👥 الإحالات (الدعوات)</span><input type="checkbox" name="referrals" checked></label>
          <label class="row"><span>🎯 المهام المنجزة (يكدرون يسوونها من جديد)</span><input type="checkbox" name="tasks" checked></label>
          <label class="field">للتأكيد اكتب كلمة: تصفير<input name="confirm" autocomplete="off"></label>
          <button class="btn btn-danger">♻️ صفّر</button>
        </form>
      </div></details>` : ''}
    `);

    let bcRows = [], bcPic = {};
    const busy = async (btn, fn) => { if (btn) btn.disabled = true; try { await fn(); } catch (e) { notify('error'); toast(e.message, true); } finally { if (btn) btn.disabled = false; } };
    const form = (id) => document.getElementById(id);
    const vals = (f) => Object.fromEntries(new FormData(f).entries());


    // ---- funding services (loaded when the section is opened)
    const CATS = ['أعضاء', 'مشاهدات', 'تفاعلات', 'تحويلات', 'تعليقات', 'تعزيزات', 'تصويت', 'ستوري', 'بوتات', 'أخرى'];
    const stOrder = { pending: '⏳', processing: '⏳', completed: '✅', partial: '⚠️', canceled: '❌', failed: '❌' };
    const drawStore = async () => {
      const box = form('storeBox');
      const [pn, sv, od] = await Promise.all([api('admin/store/panel'), api('admin/store/services'), api('admin/store/orders')]);
      const curPanel = () => { const el = form('pSel'); return el ? Number(el.value) : 1; };
      const pName = (n) => { const p = (sv.panels || []).find((x) => x.n === (n || 1)); return p && (sv.panels || []).length > 1 ? ` · لوحة ${p.n} (${p.name})` : ''; };
      box.innerHTML = `
        ${pn.error ? `<div class="card" style="border-color:rgba(239,68,68,.6);font-size:13.5px;line-height:1.8">⚠️ ${esc(pn.error)}</div>` : pn.panels.map((p) => `<div class="card balance-bar"><span>${pn.panels.length > 1 ? `لوحة ${p.n}: ` : 'رصيد '}${esc(p.name)}</span><b>${p.error ? '⚠️ ' + esc(p.error) : esc(p.balance) + ' ' + esc(p.currency)}</b></div>`).join('')}
        ${pn.panels && pn.panels.length > 1 ? `<label class="field">اللوحة الأساسية (الطلبات تروحلها أول، وإذا خلص رصيدها تروح للثانية تلقائياً)<select id="pSel">${pn.panels.map((p) => `<option value="${p.n}" ${p.n === sv.main ? 'selected' : ''}>لوحة ${p.n} · ${esc(p.name)}</option>`).join('')}</select></label>` : ''}
        <button class="btn btn-primary" id="autoFill" ${pn.error ? 'disabled' : ''}>⚡ جيب وحدّث خدمات تيليجرام من ${pn.panels && pn.panels.length > 1 ? 'كل اللوحات' : 'اللوحة'}</button>
        <p class="muted" style="margin:0">يختار لكل نوع أسرع خدمة (اللي اسمها بيه Instant أو Fast)، وإذا ماكو ياخذ الأرخص${pn.panels && pn.panels.length > 1 ? '، من كل لوحة: وحدة من الأساسية ووحدة احتياط من الثانية' : ''}. الجديدة تتسعّر تلقائياً (كلفة × ${esc(s.price_multiplier)}) وتشتغل فوراً، والموجودة تتحدّث بدون ما يتغير سعرها. البوت يحدّثها لحاله كل يوم.</p>
        <button class="btn btn-secondary" id="autoPrice">💰 سعّر كل الخدمات تلقائياً (كلفة × ${esc(s.price_multiplier)})</button>
        <form id="fSearch" class="two"><label class="field" style="grid-column:1/-1">ابحث بخدمات اللوحة (مثلاً: telegram members)<input name="q" value="telegram"></label>
          <button class="btn btn-secondary" style="grid-column:1/-1">🔍 بحث</button></form>
        <div id="searchBox"></div>
        <form id="fSvc" class="inner hidden" style="padding:0">
          <h3 style="margin:6px 0 0">➕ إضافة خدمة للمتجر</h3>
          <p class="muted" id="svcRate" style="margin:0"></p>
          <div class="two"><label class="field">رقم الخدمة باللوحة<input name="providerServiceId" type="number"></label>
            <label class="field">القسم<select name="category">${CATS.map((k) => `<option>${k}</option>`).join('')}</select></label></div>
          <label class="field">الاسم اللي يشوفه العضو<input name="name"></label>
          <label class="field">وصف قصير (اختياري)<input name="desc" placeholder="مثلاً: ثابتين 30 يوم"></label>
          <label class="field">نوع الرابط اللي يطلبه من العضو<select name="linkKind"><option value="">تلقائي حسب القسم</option><option value="channel">رابط قناة</option><option value="post">رابط منشور</option><option value="story">رابط ستوري</option><option value="bot">رابط بوت</option><option value="any">أي رابط</option></select></label>
          <div class="kv"><label class="field">نقاط لكل 1000<input name="price" type="number" step="0.001"></label>
            <label class="field">أقل كمية<input name="min" type="number"></label><label class="field">أعلى كمية<input name="max" type="number"></label></div>
          <input type="hidden" name="rate"><input type="hidden" name="panel" value="1">
          <button class="btn btn-primary">✅ أضف للمتجر</button>
        </form>
        <h3 style="margin:8px 0 0">خدمات المتجر (${sv.services.length})</h3>
        ${sv.services.length ? '<p class="muted" style="margin:0">اكتب سعر كل خدمة بالنقاط لكل 1000 بالمربع، وتنحفظ وتشتغل لحالها.</p>' : ''}
        ${sv.services.map((v) => `<div class="row"><span><bdi>${esc(v.name)}</bdi><small>${esc(v.category)}${v.routes && v.routes.length > 1 ? ' · ' + v.routes.map((r, i) => `${i ? 'احتياط ' : ''}${esc(r.name)} $${r.rate ?? '?'}`).join(' ← ') : pName(v.panel) + ` · كلفتك $${v.providerRate ?? '?'}/1000`} · ${esc(v.link ? v.link.label : '')} · ${fmt(v.min)}–${fmt(v.max)}${v.price > 0 ? (v.active ? '' : ' · ⛔ موقوفة') : ' · <b style="color:#fca5a5">حط سعر</b>'}${v.providerName ? `<br>${esc(v.providerName)}` : ''}</small></span>
          <span class="task-btns"><input class="mini" type="number" step="0.001" placeholder="السعر" value="${v.price > 0 ? v.price : ''}" data-price="${v.id}"><button class="btn btn-sm ${v.vipOnly ? 'btn-primary' : 'btn-secondary'}" data-svip="${v.id}" data-a="${v.vipOnly ? 0 : 1}" title="حصرية VIP">👑</button><button class="btn btn-secondary btn-sm" data-sv="${v.id}" data-a="${v.active ? 0 : 1}">${v.active ? 'إيقاف' : 'تشغيل'}</button><button class="btn btn-danger btn-sm" data-sdel="${v.id}">حذف</button></span></div>`).join('') || '<p class="muted">ما ضفت خدمات بعد: ابحث فوك واختار.</p>'}
        <h3 style="margin:8px 0 0">آخر الطلبات</h3>
        ${od.orders.map((o) => `<div class="row"><span>${stOrder[o.status] || ''} <bdi>${esc(o.service)}</bdi> × ${fmt(o.quantity)}<small>${o.user} · ${ago(o.at)} · ${fmt(o.cost)} نقطة${o.refunded ? ' · رجع ' + fmt(o.refunded) : ''}${o.error ? ' · ' + esc(o.error) : ''}</small></span>${o.cost - o.refunded > 0 ? `<button class="btn btn-secondary btn-sm" data-oref2="${o.id}">↩️ رجّع</button>` : ''}</div>`).join('') || '<p class="muted">ماكو طلبات.</p>'}`;
      box.querySelectorAll('[data-oref2]').forEach((b) => (b.onclick = () => {
        const run = () => busy(b, async () => { const r = await api('admin/orders/refund', { id: b.dataset.oref2 }); toast(`↩️ رجعت ${fmt(r.refund)} نقطة`); drawStore(); });
        if (TG && TG.showConfirm) TG.showConfirm('تلغي الطلب وترجع نقاطه؟', (ok) => ok && run()); else run();
      }));
      const fSvc = form('fSvc');
      form('fSearch').onsubmit = (e) => {
        e.preventDefault();
        busy(e.submitter, async () => {
          const r = await api('admin/store/search', { q: e.target.q.value, panel: curPanel() });
          const sb = form('searchBox');
          sb.innerHTML = `<p class="muted">${r.found.length} نتيجة (من ${r.total}) — مرتبة من الأرخص</p>` + r.found.map((v, i) => `<div class="row"><span><bdi>${esc(v.name)}</bdi><small>${v.fast ? '⚡ سريعة · ' : ''}#${v.id} · $${v.rate}/1000 · ${v.min}–${v.max}${v.refill ? ' · تعويض' : ''}${v.type !== 'Default' ? ' · ⚠️ ' + esc(v.type) : ''}</small></span><button class="btn btn-primary btn-sm" data-pick="${i}">اختار</button></div>`).join('');
          sb.querySelectorAll('[data-pick]').forEach((b) => (b.onclick = () => {
            const v = r.found[b.dataset.pick];
            fSvc.classList.remove('hidden');
            fSvc.providerServiceId.value = v.id; fSvc.panel.value = v.panel || 1; fSvc.name.value = v.name.slice(0, 60); fSvc.min.value = v.min; fSvc.max.value = Math.min(v.max, 100000); fSvc.rate.value = v.rate;
            form('svcRate').textContent = `كلفتك: $${v.rate} لكل 1000. حدد كم نقطة يدفع العضو لكل 1000.`;
            fSvc.scrollIntoView({ behavior: 'smooth', block: 'center' });
          }));
        });
      };
      fSvc.onsubmit = (e) => { e.preventDefault(); busy(e.submitter, async () => { await api('admin/store/add', vals(fSvc)); toast('✅ انضافت للمتجر'); drawStore(); }); };
      box.querySelectorAll('[data-sv]').forEach((b) => (b.onclick = () => busy(b, async () => { await api('admin/store/update', { id: b.dataset.sv, active: b.dataset.a === '1' }); drawStore(); })));
      box.querySelectorAll('[data-svip]').forEach((b) => (b.onclick = () => busy(b, async () => { await api('admin/store/update', { id: b.dataset.svip, vipOnly: b.dataset.a === '1' }); toast(b.dataset.a === '1' ? '👑 صارت حصرية لـ VIP' : 'صارت للكل'); drawStore(); })));
      box.querySelectorAll('[data-sdel]').forEach((b) => (b.onclick = () => busy(b, async () => { await api('admin/store/delete', { id: b.dataset.sdel }); drawStore(); })));
      box.querySelectorAll('[data-price]').forEach((inp) => (inp.onchange = () => busy(null, async () => { await api('admin/store/update', { id: inp.dataset.price, price: inp.value }); toast('💾 انحفظ السعر'); drawStore(); })));
      const ap = form('autoPrice');
      if (ap) ap.onclick = () => busy(ap, async () => {
        const r = await api('admin/store/autoprice', { multiplier: Number(s.price_multiplier) || 300 });
        toast(`💰 تسعّرت ${r.priced} خدمة وصارت شغالة`);
        drawStore();
      });
      const ps = form('pSel');
      if (ps) ps.onchange = () => busy(null, async () => { await api('admin/settings/set', { settings: { panel_main: ps.value } }); s.panel_main = ps.value; toast('💾 صارت هي الأساسية'); drawStore(); });
      const af = form('autoFill');
      if (af) af.onclick = () => busy(af, async () => {
        const r = await api('admin/store/autofill');
        toast(r.added.length ? `✅ انضافت ${r.added.length} خدمة${r.updated.length ? ` وتحدّثت ${r.updated.length}` : ''}` : r.updated.length ? `🔄 تحدّثت ${r.updated.length} خدمة من ${r.panels.join(' و ')}` : 'ماكو خدمات تنضاف');
        drawStore();
      });
    };
    form('dStore').addEventListener('toggle', (e) => { if (e.target.open) drawStore().catch((err) => { form('storeBox').innerHTML = `<p class="muted">⚠️ ${esc(err.message)}</p>`; }); });
    const drawStars = async () => {
      const box = form('starsBox');
      const r = await api('admin/stars/list');
      box.innerHTML = `<div class="card balance-bar"><span>مجموع النجوم (بدون المرجّعة)</span><b>⭐ ${fmt(r.total)}</b></div>
        <button class="btn btn-secondary" id="starsSync">🔄 فحص المدفوعات (الضايعة والمرجّعة)</button>` +
        (r.payments.map((p) => `<div class="row"><span><bdi>${esc(p.user)}</bdi> · ⭐ ${fmt(p.stars)}<small>${p.userId} · ${ago(p.at)}</small></span>${p.refunded ? '<span class="badge revoked">مرجّعة</span>' : `<button class="btn btn-danger btn-sm" data-sref="${esc(p.chargeId)}">↩️ إرجاع</button>`}</div>`).join('') || '<p class="muted">ماكو مدفوعات بعد.</p>');
      const sy = form('starsSync');
      sy.onclick = () => busy(sy, async () => { const x = await api('admin/stars/sync'); toast([x.credited ? `✅ انضافت ${x.credited} دفعة ضايعة` : '', x.fixed ? `↩️ انسحبت نقاط ${x.fixed} دفعة مرجّعة` : ''].filter(Boolean).join(' · ') || '✅ كل المدفوعات مضبوطة'); drawStars(); });
      box.querySelectorAll('[data-sref]').forEach((b) => (b.onclick = () => {
        const run = () => busy(b, async () => { await api('admin/stars/refund', { chargeId: b.dataset.sref }); toast('↩️ رجعت النجوم وانسحبت النقاط'); drawStars(); });
        if (TG && TG.showConfirm) TG.showConfirm('ترجع النجوم لصاحبها وتنسحب نقاطها؟', (ok) => ok && run()); else run();
      }));
    };
    form('dStars').addEventListener('toggle', (e) => { if (e.target.open) drawStars().catch((err) => { form('starsBox').innerHTML = `<p class="muted">⚠️ ${esc(err.message)}</p>`; }); });
    form('dFund').addEventListener('toggle', async (e) => {
      if (!e.target.open) return;
      const box = form('fundBox');
      try {
        const r = await api('admin/fund/list');
        box.innerHTML = r.campaigns.map((k) => `<div class="row"><span><bdi>${esc(k.title)}</bdi><small>${esc(k.owner)} · ${fmt(k.joined)}/${fmt(k.target)} · ${k.status}</small></span>${k.status === 'active' ? `<button class="btn btn-danger btn-sm" data-fs="${k.id}">إيقاف</button>` : ''}</div>`).join('') || '<p class="muted">ماكو تمويلات بعد.</p>';
        box.querySelectorAll('[data-fs]').forEach((b) => (b.onclick = () => busy(b, async () => { await api('admin/fund/stop', { id: b.dataset.fs }); toast('⛔ توقف ورجعت النقاط لصاحبه'); e.target.open = false; e.target.open = true; })));
      } catch (err) { box.innerHTML = `<p class="muted">⚠️ ${esc(err.message)}</p>`; }
    });
    const eco = form('ecoApply');
    if (eco) eco.onclick = () => {
      const run = () => busy(eco, async () => { const r = await api('admin/economy/apply', { tasks: form('ecoTasks').checked }); toast(`✅ تطبّق النظام · ${r.tasks} مهمة · ${r.services} خدمة`); pageAdmin(); });
      if (TG && TG.showConfirm) TG.showConfirm('تطبّق النظام المقترح؟ راح تتغير الإعدادات.', (ok) => ok && run()); else run();
    };
    const fTask = form('fTask');
    const syncType = () => { const v = fTask.type.value; fTask.querySelector('[data-for=chat]').classList.toggle('hidden', v === 'link'); };
    fTask.type.onchange = syncType; syncType();
    fTask.onsubmit = (e) => { e.preventDefault(); busy(e.submitter, async () => { await api('admin/tasks/add', vals(fTask)); toast('✅ انضافت المهمة'); pageAdmin(); }); };
    $page.querySelectorAll('[data-tog]').forEach((b) => (b.onclick = () => busy(b, async () => { await api('admin/tasks/update', { id: b.dataset.tog, active: b.dataset.a === '1' }); pageAdmin(); })));
    $page.querySelectorAll('[data-del]').forEach((b) => (b.onclick = () => {
      const ask = () => busy(b, async () => { await api('admin/tasks/delete', { id: b.dataset.del }); toast('🗑 انحذفت'); pageAdmin(); });
      if (TG && TG.showConfirm) TG.showConfirm('تحذف المهمة؟', (ok) => ok && ask()); else ask();
    }));

    form('fForced').onsubmit = (e) => { e.preventDefault(); busy(e.submitter, async () => { await api('admin/forced/add', vals(e.target)); toast('✅ انضافت'); pageAdmin(); }); };
    $page.querySelectorAll('[data-fdel]').forEach((b) => (b.onclick = () => busy(b, async () => { await api('admin/forced/delete', { chatId: b.dataset.fdel }); pageAdmin(); })));

    const ORD = { pending: '⏳', processing: '⏳', completed: '✅', partial: '⚠️', canceled: '❌', failed: '❌' };
    const showUser = (u, q) => {
      const reload = async () => { const r = await api('admin/users/find', { q }); showUser(r.user, q); };
      form('userBox').innerHTML = `<div class="card" style="padding:12px;display:flex;flex-direction:column;gap:10px">
        <div class="row"><span><bdi>${esc(u.name)}</bdi><small>ID ${u.id}${u.blocked ? ' · حاظر البوت' : ''}${u.banned ? ' · 🚫 محظور' : ''}<br>${u.refs} دعوة · ${u.tasks} مهمة · ${u.campaigns} تمويل${u.lastSeen ? ' · آخر دخول ' + ago(u.lastSeen) : ''}</small></span><b style="color:var(--accent-glow);font-size:20px">${fmt(u.points)}</b></div>

        <form id="fPts" class="inner" style="padding:0">
          <div class="two"><label class="field">عدد النقاط<input name="amount" type="number" step="0.001" min="0" inputmode="decimal"></label><label class="field">السبب (اختياري)<input name="reason"></label></div>
          <label class="row" style="padding:2px 0"><span>بلّغه برسالة</span><input type="checkbox" name="notify" checked></label>
          <div class="two"><button class="btn btn-primary" data-sign="1">➕ إضافة</button><button class="btn btn-danger" data-sign="-1">➖ خصم</button></div>
        </form>

        <form id="fMsg" class="inner" style="padding:0"><label class="field">رسالة له من البوت<textarea name="text" style="min-height:60px"></textarea></label><button class="btn btn-secondary">📩 إرسال</button></form>

        <h3 style="margin:4px 0 0">⭐ مدفوعاته</h3>
        ${u.payments.length ? u.payments.map((p) => `<div class="row"><span>⭐ ${fmt(p.stars)} → ${fmt(p.points)} نقطة<small>${ago(p.at)}</small></span>${p.refunded ? '<span class="badge revoked">مرجّعة</span>' : `<button class="btn btn-danger btn-sm" data-refund="${esc(p.chargeId)}">↩️ إرجاع</button>`}</div>`).join('') : '<p class="muted" style="margin:0">ما دفع نجوم.</p>'}

        <h3 style="margin:4px 0 0">⚡ طلبات الرشق</h3>
        ${u.orders.length ? u.orders.map((o) => `<div class="row"><span>${ORD[o.status] || ''} <bdi>${esc(o.service)}</bdi> × ${fmt(o.quantity)}<small>${ago(o.at)} · ${fmt(o.cost)} نقطة${o.refunded ? ' · رجع ' + fmt(o.refunded) : ''}</small></span>${o.cost - o.refunded > 0 ? `<button class="btn btn-secondary btn-sm" data-oref="${o.id}">↩️ رجّع نقاطه</button>` : ''}</div>`).join('') : '<p class="muted" style="margin:0">ماكو طلبات.</p>'}

        <h3 style="margin:4px 0 0">📜 آخر حركاته</h3>
        <div class="two"><button class="btn btn-secondary" id="vipGive">👑 هدية VIP شهر</button><button class="btn btn-secondary" id="vipEnd">⛔ إنهاء VIP</button></div>
        ${Math.abs(u.points - u.ledgerSum) > 0.001 ? `<div class="card" style="padding:10px;font-size:12.5px;line-height:1.7;border-color:rgba(251,191,36,.5)">⚠️ رصيده (${fmt(u.points)}) يختلف عن مجموع سجله بالبوت الجديد (${fmt(u.ledgerSum)}). الفرق ${fmt(Math.round((u.points - u.ledgerSum) * 1000) / 1000)} تغيّر من مكان ثاني: نقاط قبل البوت الجديد، أو التصفير، أو البوت القديم إذا بعده شغال.</div>` : '<p class="muted" style="margin:0;font-size:12px">✅ رصيده مطابق لسجله.</p>'}
        ${u.ledger.length ? u.ledger.map((l) => `<div class="row"><span>${esc(l.reason)}<small>${ago(l.at)}</small></span><span class="${l.amount >= 0 ? 'plus' : 'minus'}">${l.amount >= 0 ? '+' : ''}${fmt(l.amount)}</span></div>`).join('') : '<p class="muted" style="margin:0">ماكو حركات.</p>'}

        <button class="btn ${u.banned ? 'btn-secondary' : 'btn-danger'}" id="banBtn">${u.banned ? '✅ فك الحظر' : '🚫 حظر'}</button></div>`;
      const fp = form('fPts');
      fp.querySelectorAll('[data-sign]').forEach((b) => (b.onclick = (e) => {
        e.preventDefault();
        const n = Math.abs(Number(fp.amount.value));
        if (!n) return toast('اكتب عدد النقاط', true);
        busy(b, async () => { await api('admin/users/points', { q, amount: n * Number(b.dataset.sign), reason: fp.reason.value, notify: fp.notify.checked }); toast(b.dataset.sign === '1' ? `✅ انضافت ${fmt(n)}` : `✅ انخصمت ${fmt(n)}`); await reload(); });
      }));
      form('fMsg').onsubmit = (e) => { e.preventDefault(); busy(e.submitter, async () => { await api('admin/users/message', { q, text: e.target.text.value }); toast('📩 وصلت'); e.target.text.value = ''; }); };
      form('userBox').querySelectorAll('[data-refund]').forEach((b) => (b.onclick = () => {
        const run = () => busy(b, async () => { await api('admin/stars/refund', { chargeId: b.dataset.refund }); toast('↩️ رجعت نجومه وانسحبت نقاطه'); await reload(); });
        if (TG && TG.showConfirm) TG.showConfirm('ترجعله نجومه وتنسحب النقاط من رصيده؟', (ok) => ok && run()); else run();
      }));
      form('userBox').querySelectorAll('[data-oref]').forEach((b) => (b.onclick = () => {
        const run = () => busy(b, async () => { const r = await api('admin/orders/refund', { id: b.dataset.oref }); toast(`↩️ رجعت ${fmt(r.refund)} نقطة`); await reload(); });
        if (TG && TG.showConfirm) TG.showConfirm('تلغي الطلب وترجعله نقاطه؟', (ok) => ok && run()); else run();
      }));
      form('banBtn').onclick = (e) => busy(e.target, async () => { await api('admin/users/ban', { q, ban: !u.banned }); await reload(); });
      form('vipGive').onclick = (e) => busy(e.target, async () => { await api('admin/users/vip', { q, days: 30 }); toast('👑 صار VIP شهر'); });
      form('vipEnd').onclick = (e) => busy(e.target, async () => { await api('admin/users/vip', { q, days: 0 }); toast('⛔ انتهى VIP'); });
    };
    form('fFind').onsubmit = (e) => { e.preventDefault(); const q = e.target.q.value; busy(e.submitter, async () => { const r = await api('admin/users/find', { q }); showUser(r.user, q); }); };

    form('fRank').onsubmit = (e) => { e.preventDefault(); busy(e.submitter, async () => { await api('admin/settings/set', { settings: vals(e.target) }); toast('💾 انحفظت'); refreshMe(); }); };
    form('fNotify').onsubmit = (e) => { e.preventDefault(); busy(e.submitter, async () => { await api('admin/settings/set', { settings: vals(e.target) }); toast('💾 انحفظت'); }); };
    const ST = [['users', '👤', 'أعضاء جدد'], ['active', '🟢', 'دخلوا البوت'], ['refs', '👥', 'إحالات محسوبة'], ['tasks', '🎯', 'مهام انسوت'], ['joins', '📈', 'اشتراكات ممولة'], ['orders', '⚡', 'طلبات رشق'], ['ordersPoints', '💸', 'نقاط الرشق'], ['camps', '📢', 'تمويلات جديدة'], ['stars', '⭐', 'نجوم'], ['given', '🎁', 'نقاط ربحوها']];
    const drawStats = (name) => busy(null, async () => {
      document.querySelectorAll('#statSeg button, #statSeg2 button').forEach((b) => b.classList.toggle('on', b.dataset.range === name));
      const r = await api('admin/stats/period', { range: name });
      form('statBox').innerHTML = ST.map(([k, i, l]) => `<div class="st"><b>${i} ${fmt(r[k])}</b><span>${l}</span></div>`).join('');
      const pf = r.profit;
      form('profitBox').innerHTML = pf ? `<div><span>💵 دخل النجوم</span><b dir="ltr">$${fmt(pf.income)}</b></div><div><span>🧾 كلفة اللوحات</span><b dir="ltr">$${fmt(pf.cost)}</b></div><div class="${pf.profit >= 0 ? 'up' : 'down'}"><span>💰 الربح</span><b dir="ltr">$${fmt(pf.profit)}</b></div>` : '';
    });
    document.querySelectorAll('#statSeg button, #statSeg2 button').forEach((b) => (b.onclick = () => { haptic(); drawStats(b.dataset.range); }));
    drawStats('today');
    // ---- money / engagement / proofs settings
    ['fMoney', 'fEngage', 'fProof'].forEach((id) => { form(id).onsubmit = (e) => { e.preventDefault(); busy(e.submitter, async () => { await api('admin/settings/set', { settings: vals(e.target) }); toast('💾 انحفظت'); refreshMe(); }); }; });
    form('proofTest').onclick = (e) => busy(e.target, async () => { await api('admin/proofs/test'); toast('✅ انرسلت تجربة للقناة'); });
    const bn = form('backupNow');
    if (bn) bn.onclick = (e) => busy(e.target, async () => { const r = await api('admin/backup/now'); toast(r.text); });
    form('expGo').onclick = (e) => busy(e.target, async () => { const r = await api('admin/users/export', { segment: form('expSeg').value }); toast(r.text); });
    form('xferList').onclick = (e) => busy(e.target, async () => {
      const r = await api('admin/transfers/list');
      form('xferBox').innerHTML = `<div class="card balance-bar"><span>${fmt(r.total.n)} تحويل · ${fmt(r.total.amount)} نقطة</span><b>عمولات ${fmt(r.total.fee)}</b></div>`
        + (r.transfers.map((t) => `<div class="row"><span><bdi>${esc(t.from)}</bdi> ← <bdi>${esc(t.to)}</bdi><small>${t.fromId} → ${t.toId} · ${ago(t.at)}</small></span><b>${fmt(t.amount)}</b></div>`).join('') || '<p class="muted">ماكو تحويلات.</p>');
    });

    // ---- charts (per day, one measure at a time)
    let chM = 'users', chD = 30;
    const CH_UNIT = { users: 'عضو جديد', refs: 'دعوة محسوبة', orders: 'طلب رشق', stars: 'نجمة', tasks: 'مهمة', joins: 'اشتراك ممول' };
    const drawChart = () => busy(null, async () => {
      document.querySelectorAll('#chMetric button').forEach((b) => b.classList.toggle('on', b.dataset.m === chM));
      document.querySelectorAll('#chDays button').forEach((b) => b.classList.toggle('on', Number(b.dataset.d) === chD));
      const r = await api('admin/stats/series', { days: chD });
      const vals2 = r.series[chM], total = vals2.reduce((a, b) => a + b, 0);
      const half = Math.floor(vals2.length / 2), a = vals2.slice(0, half).reduce((x, y) => x + y, 0), b = vals2.slice(half).reduce((x, y) => x + y, 0);
      const trend = a ? Math.round(((b - a) / a) * 100) : null;
      form('chartBox').innerHTML = `<div class="ch-head"><b>${fmt(total)}</b><span>${CH_UNIT[chM]} · آخر ${chD} يوم</span>${trend != null ? `<em class="${trend >= 0 ? 'up' : 'down'}">${trend >= 0 ? '▲' : '▼'} ${Math.abs(trend)}%</em>` : ''}</div>`
        + barChart(r.days.map((d) => d.slice(5)), vals2, CH_UNIT[chM]);
    });
    document.querySelectorAll('#chMetric button').forEach((b) => (b.onclick = () => { haptic(); chM = b.dataset.m; drawChart(); }));
    document.querySelectorAll('#chDays button').forEach((b) => (b.onclick = () => { haptic(); chD = Number(b.dataset.d); drawChart(); }));
    form('dCharts').addEventListener('toggle', (e) => { if (e.target.open) drawChart(); });

    // ---- support tickets
    const drawTickets = async () => {
      const r = await api('admin/tickets/list');
      const box = form('tkBox');
      box.innerHTML = `<p class="muted" style="margin:0">${r.open} مفتوحة${r.rating ? ` · ⭐ ${r.rating.avg} من 5 (${r.rating.n} تقييم)` : ''} · تكدر ترد من البوت هم (/tickets)</p>`
        + (r.tickets.map((k) => `<div class="ticket ${k.vip ? 'ticket-vip' : ''}"><div class="row"><span>${k.vip ? '<span class="vip-tag">👑 VIP</span> ' : ''}<b>#${k.no}</b> · <bdi>${esc(k.user)}</bdi><small>${k.userId} · ${ago(k.updatedAt)}</small></span><span class="badge ${k.status === 'answered' ? 'qualified' : ''}">${k.status === 'open' ? '🔴 تنتظر' : '🟢 انرد'}</span></div>
          <div class="thread">${k.messages.slice(-6).map((m) => `<div class="msg ${m.from === 'staff' ? 'staff' : 'mine'}">${esc(m.text)}<small>${ago(m.at)}</small></div>`).join('')}</div>
          <form class="inner" style="padding:0" data-tk="${k.id}"><textarea name="text" placeholder="اكتب الرد…" style="min-height:54px"></textarea>
          <div class="two"><button class="btn btn-primary btn-sm">↩️ رد</button><button type="button" class="btn btn-secondary btn-sm" data-tkc="${k.id}">✅ إغلاق</button></div></form></div>`).join('') || '<p class="muted">ماكو تذاكر مفتوحة 🎉</p>');
      box.querySelectorAll('[data-tk]').forEach((f) => (f.onsubmit = (e) => { e.preventDefault(); busy(e.submitter, async () => { await api('admin/tickets/reply', { id: f.dataset.tk, text: f.text.value }); toast('✅ وصل الرد'); drawTickets(); }); }));
      box.querySelectorAll('[data-tkc]').forEach((b) => (b.onclick = () => busy(b, async () => { await api('admin/tickets/close', { id: b.dataset.tkc }); toast('✅ انغلقت'); drawTickets(); })));
    };
    form('dTickets').addEventListener('toggle', (e) => { if (e.target.open) drawTickets().catch((err) => { form('tkBox').innerHTML = `<p class="muted">⚠️ ${esc(err.message)}</p>`; }); });

    // ---- 🆕 updates (what's new) editor
    let nwEdit = null; // { id, title, slides }
    const shrink = (file) => new Promise((ok, bad) => {
      const img = new Image();
      img.onload = () => {
        const k = Math.min(1, 1200 / img.width), cv = document.createElement('canvas');
        cv.width = Math.round(img.width * k); cv.height = Math.round(img.height * k);
        cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
        URL.revokeObjectURL(img.src); ok(cv.toDataURL('image/jpeg', 0.82));
      };
      img.onerror = () => bad(new Error('ما كدرت أقرا الصورة'));
      img.src = URL.createObjectURL(file);
    });
    const drawNews = async () => {
      const r = await api('admin/updates/list');
      const box = form('newsBox');
      const slideRow = (sl, k) => `<div class="nw-slide" data-k="${k}">
        <div class="nw-sh"><b>شريحة ${k + 1}</b><span class="task-btns"><button type="button" class="btn btn-secondary btn-sm" data-up="${k}">⬆️</button><button type="button" class="btn btn-danger btn-sm" data-rm="${k}">🗑</button></span></div>
        <div class="kv"><label class="field">إيموجي<input data-f="icon" value="${esc(sl.icon || '')}" maxlength="8"></label><label class="field" style="grid-column:span 2">العنوان<input data-f="title" value="${esc(sl.title || '')}"></label></div>
        <label class="field">الشرح<textarea data-f="text" style="min-height:90px">${esc(sl.text || '')}</textarea></label>
        <div class="nw-img">${sl.img ? `<img src="${esc(sl.img)}" alt="">` : '<span class="muted">بدون صورة</span>'}<label class="btn btn-secondary btn-sm">🖼 ${sl.img ? 'غيّر' : 'ضيف'} صورة<input type="file" accept="image/*" data-img="${k}" hidden></label>${sl.img ? `<button type="button" class="btn btn-secondary btn-sm" data-noimg="${k}">✕</button>` : ''}</div>
      </div>`;
      const editor = nwEdit ? `<div class="nw-ed"><h3 style="margin:0">${nwEdit.id ? '✏️ تعديل تحديث' : '➕ تحديث جديد'}</h3>
        <label class="field">عنوان التحديث<input id="nwTitle" value="${esc(nwEdit.title)}" placeholder="مثلاً: تحديث العيد 🎉"></label>
        ${nwEdit.slides.map(slideRow).join('')}
        <button type="button" class="btn btn-secondary" id="nwAdd">➕ شريحة ثانية</button>
        <div class="two"><button type="button" class="btn btn-secondary" id="nwPrev2">👁 معاينة</button><button type="button" class="btn btn-secondary" id="nwSave">💾 حفظ مسودة</button></div>
        <button type="button" class="btn btn-primary" id="nwPub">🚀 نشر للكل</button>
        <p class="muted" style="margin:0;font-size:12px">النشر يخليه آخر تحديث: كل عضو يفتح البوت يطلعله بالشاشة كاملة لحد ما يكمله، وبعدها يبقى بقسم 🆕 التحديثات.</p>
        <button type="button" class="btn btn-secondary btn-sm" id="nwCancel">إلغاء</button></div>` : '<button type="button" class="btn btn-primary" id="nwNew">➕ تحديث جديد</button>';
      box.innerHTML = `${editor}
        <h3 style="margin:8px 0 0">تحديثاتك</h3>
        ${r.mine.map((u) => `<div class="row"><span><b>${esc(u.title)}</b><small>${u.published ? '✅ منشور' : '📝 مسودة'} · ${u.slides.length} شرائح · ${new Date(u.at).toLocaleDateString('ar-IQ')}</small></span>
          <span class="task-btns"><button class="btn btn-secondary btn-sm" data-nwv="${u.id}">👁</button><button class="btn btn-secondary btn-sm" data-nwe="${u.id}">✏️</button><button class="btn btn-danger btn-sm" data-nwd="${u.id}">🗑</button></span></div>`).join('') || '<p class="muted">ما سويت تحديث بعد.</p>'}
        <h3 style="margin:8px 0 0">تحديثات البوت</h3>
        ${r.builtin.map((u) => `<div class="row"><span><b>${esc(u.title)}</b><small>${u.slides} شرائح · ${new Date(u.at).toLocaleDateString('ar-IQ')}</small></span><button class="btn btn-secondary btn-sm" data-nwb="${u.id}">👁 معاينة</button></div>`).join('')}`;
      const read = () => {
        if (!nwEdit) return;
        nwEdit.title = form('nwTitle').value;
        box.querySelectorAll('.nw-slide').forEach((el) => { const sl = nwEdit.slides[Number(el.dataset.k)]; el.querySelectorAll('[data-f]').forEach((i) => (sl[i.dataset.f] = i.value)); });
      };
      const on = (sel, fn) => box.querySelectorAll(sel).forEach((b) => (b.onclick = (e) => { haptic(); fn(b, e); }));
      on('#nwNew', () => { nwEdit = { id: null, title: '', slides: [{ icon: '🚀', title: '', text: '', img: null }] }; drawNews(); });
      on('#nwCancel', () => { nwEdit = null; drawNews(); });
      on('#nwAdd', () => { read(); nwEdit.slides.push({ icon: '✨', title: '', text: '', img: null }); drawNews(); });
      on('[data-rm]', (b) => { read(); nwEdit.slides.splice(Number(b.dataset.rm), 1); if (!nwEdit.slides.length) nwEdit.slides.push({ icon: '', title: '', text: '', img: null }); drawNews(); });
      on('[data-up]', (b) => { read(); const k = Number(b.dataset.up); if (k > 0) { const t = nwEdit.slides[k]; nwEdit.slides[k] = nwEdit.slides[k - 1]; nwEdit.slides[k - 1] = t; } drawNews(); });
      on('[data-noimg]', (b) => { read(); nwEdit.slides[Number(b.dataset.noimg)].img = null; drawNews(); });
      box.querySelectorAll('[data-img]').forEach((inp) => (inp.onchange = () => busy(null, async () => {
        const f = inp.files[0]; if (!f) return;
        read(); toast('⏳ ترفع الصورة…');
        const r2 = await api('admin/updates/upload', { data: await shrink(f) });
        nwEdit.slides[Number(inp.dataset.img)].img = r2.url; drawNews();
      })));
      on('#nwPrev2', () => { read(); newsViewer({ id: 'preview', title: nwEdit.title || 'معاينة', at: Date.now(), slides: nwEdit.slides }); });
      const save = (publish) => async (b) => busy(b, async () => {
        read();
        const r2 = await api('admin/updates/save', { id: nwEdit.id, title: nwEdit.title, slides: nwEdit.slides, publish });
        toast(publish ? '🚀 انتشر! يطلع لكل عضو يفتح البوت' : '💾 انحفظ'); nwEdit = publish ? null : { ...nwEdit, id: r2.id }; drawNews(); refreshMe();
      });
      on('#nwSave', save(false));
      on('#nwPub', (b) => { const run = () => save(true)(b); if (TG && TG.showConfirm) TG.showConfirm('تنشر التحديث؟ يطلع لكل الأعضاء بالشاشة كاملة.', (ok) => ok && run()); else run(); });
      const full = async (id) => (await api('updates')).updates.find((u) => u.id === id);
      on('[data-nwb]', async (b) => { const u = await full(b.dataset.nwb); if (u) newsViewer(u); });
      on('[data-nwv]', async (b) => { const u = r.mine.find((x) => x.id === b.dataset.nwv); if (u) newsViewer(u); });
      on('[data-nwe]', (b) => { const u = r.mine.find((x) => x.id === b.dataset.nwe); nwEdit = { id: u.id, title: u.title, slides: u.slides.map((x) => ({ ...x })) }; drawNews(); form('dNews').scrollIntoView({ behavior: 'smooth' }); });
      on('[data-nwd]', (b) => { const run = () => busy(b, async () => { await api('admin/updates/delete', { id: b.dataset.nwd }); drawNews(); }); if (TG && TG.showConfirm) TG.showConfirm('تحذف التحديث؟', (ok) => ok && run()); else run(); });
    };
    // ---- 👑 give VIP to yourself or anyone, no stars needed
    let vipDays = '30';
    const drawVip = async () => {
      const r = await api('admin/vip/list');
      const box = form('vipBox');
      const mine = r.members.find((m) => m.id === me.user.id);
      const cnt = (k) => r.members.filter((m) => m.source === k).length;
      const SRC = { paid: ['⭐', 'دافع'], gift: ['🎁', 'هدية'], other: ['•', 'غير'] };
      box.innerHTML = `
        <div class="va-self ${mine ? 'on' : ''}"><img src="/icons/vip.svg" alt=""><span><b>${mine ? 'انت VIP 💛' : 'فعّل VIP لنفسك'}</b><small>${mine ? (mine.forever ? 'عضوية دائمة ♾' : `لحد ${dateAr(mine.until)}`) : 'تجرب كل المزايا بنفسك بلا دفع'}</small></span></div>
        <div class="chips">${VIP_DAYS.map(([d, t]) => `<button type="button" class="chip-btn" data-vs="${d}">${t}</button>`).join('')}${mine ? '<button type="button" class="chip-btn chip-x" data-vs="0">إنهاء</button>' : ''}</div>
        <h4 class="va-h">🎁 اهدي VIP لشخص</h4>
        <label class="field">الآيدي أو اليوزر<input id="vaQ" dir="ltr" placeholder="123456 أو @user" autocomplete="off"></label>
        <div class="chips" id="vaDays">${VIP_DAYS.map(([d, t]) => `<button type="button" class="chip-btn ${d === vipDays ? 'on' : ''}" data-vd="${d}">${t}</button>`).join('')}</div>
        <div class="two"><button type="button" class="btn btn-primary" id="vaGive">👑 اهديه VIP</button><button type="button" class="btn btn-danger" id="vaEnd">⛔ أنهي VIP</button></div>
        <p class="muted" style="font-size:12px;margin:0">يوصله إشعار بالبوت إنه صار VIP هدية من الإدارة. ويا البوت: <code dir="ltr">/givevip @user 30</code></p>
        <div class="kv va-kv"><div class="num"><strong>${r.total}</strong><span>VIP هسه</span></div><div class="num"><strong>${cnt('paid')}</strong><span>⭐ دافعين</span></div><div class="num"><strong>${cnt('gift')}</strong><span>🎁 هدية</span></div></div>
        ${r.members.length ? r.members.map((m) => `<div class="va-row"><img src="/uphoto/${m.id}" alt="" onerror="this.style.visibility='hidden'"><span><b><bdi>${esc(m.name)}</bdi></b><small>${SRC[m.source][0]} ${SRC[m.source][1]} · ${m.forever ? '♾ دائم' : `لحد ${dateAr(m.until)}`}</small></span>
          <span class="task-btns"><button type="button" class="btn btn-secondary btn-sm" data-vm="${m.id}" data-d="30">+30</button>${m.forever ? '' : `<button type="button" class="btn btn-secondary btn-sm" data-vm="${m.id}" data-d="forever">♾</button>`}<button type="button" class="btn btn-danger btn-sm" data-vm="${m.id}" data-d="0">✕</button></span></div>`).join('') : '<p class="muted">ماكو أعضاء VIP هسه</p>'}`;
      const give = (q, days, btn, msg) => busy(btn, async () => {
        const x = await api('admin/users/vip', { q, days });
        notify('success'); toast(msg || (days === '0' || days === 0 ? `⛔ انتهى VIP ${x.name}` : `👑 ${x.name} صار VIP ${x.forever ? 'دائم ♾' : `لحد ${dateAr(x.until)}`}`));
        await drawVip(); if (x.id === me.user.id) refreshMe();
      });
      box.querySelectorAll('[data-vs]').forEach((b) => (b.onclick = () => { haptic(); give('me', b.dataset.vs, b); }));
      box.querySelectorAll('[data-vd]').forEach((b) => (b.onclick = () => { haptic(); vipDays = b.dataset.vd; box.querySelectorAll('[data-vd]').forEach((x) => x.classList.toggle('on', x === b)); }));
      form('vaGive').onclick = (e) => { const q = form('vaQ').value.trim(); if (!q) return toast('اكتب الآيدي أو اليوزر', true); give(q, vipDays, e.target); };
      form('vaEnd').onclick = (e) => { const q = form('vaQ').value.trim(); if (!q) return toast('اكتب الآيدي أو اليوزر', true); give(q, '0', e.target); };
      box.querySelectorAll('[data-vm]').forEach((b) => (b.onclick = () => {
        haptic(); const run = () => give(b.dataset.vm, b.dataset.d, b);
        if (b.dataset.d === '0' && TG && TG.showConfirm) TG.showConfirm('تنهي VIP هذا العضو؟', (ok) => ok && run()); else run();
      }));
    };
    form('dVip').addEventListener('toggle', (e) => { if (e.target.open) drawVip().catch((err) => { form('vipBox').innerHTML = `<p class="muted">⚠️ ${esc(err.message)}</p>`; }); });
    form('dNews').addEventListener('toggle', (e) => { if (e.target.open) drawNews().catch((err) => { form('newsBox').innerHTML = `<p class="muted">⚠️ ${esc(err.message)}</p>`; }); });

    // ---- coupons
    const drawCoupons = async () => {
      const r = await api('admin/coupons/list');
      const bot = me.refLink ? me.refLink.match(/t\.me\/([^/?]+)/) : null;
      form('cpBox').innerHTML = r.coupons.map((k) => `<div class="row"><span><b dir="ltr">${esc(k.code)}</b> · ${k.type === 'points' ? `🎁 ${fmt(k.value)} نقطة` : `🔻 ${fmt(k.value)}%`}<small>${k.used}/${k.maxUses} استخدام${k.expiresAt ? ` · ينتهي ${new Date(k.expiresAt).toLocaleDateString('ar-IQ')}` : ''}${k.active ? '' : ' · ⛔ موقوف'}</small></span>
        <span class="task-btns">${bot ? `<button class="btn btn-secondary btn-sm" data-ccopy="https://t.me/${bot[1]}?start=code_${esc(k.code)}">🔗</button>` : ''}<button class="btn btn-secondary btn-sm" data-ctog="${esc(k.code)}" data-a="${k.active ? 0 : 1}">${k.active ? 'إيقاف' : 'تشغيل'}</button><button class="btn btn-danger btn-sm" data-cdel="${esc(k.code)}">🗑</button></span></div>`).join('') || '<p class="muted">ماكو أكواد بعد.</p>';
      form('cpBox').querySelectorAll('[data-ccopy]').forEach((b) => (b.onclick = async () => { try { await navigator.clipboard.writeText(b.dataset.ccopy); toast('✅ انسخ رابط الكود: يفتح البوت ويستخدمه تلقائياً'); } catch (_) { toast(b.dataset.ccopy); } }));
      form('cpBox').querySelectorAll('[data-ctog]').forEach((b) => (b.onclick = () => busy(b, async () => { await api('admin/coupons/toggle', { code: b.dataset.ctog, active: b.dataset.a === '1' }); drawCoupons(); })));
      form('cpBox').querySelectorAll('[data-cdel]').forEach((b) => (b.onclick = () => busy(b, async () => { await api('admin/coupons/delete', { code: b.dataset.cdel }); drawCoupons(); })));
    };
    form('dCoupons').addEventListener('toggle', (e) => { if (e.target.open) drawCoupons().catch(() => {}); });
    form('fCoupon').onsubmit = (e) => { e.preventDefault(); busy(e.submitter, async () => { const r = await api('admin/coupons/create', vals(e.target)); toast(`✅ الكود: ${r.code}`); e.target.code.value = ''; drawCoupons(); }); };

    // ---- audit log (owner)
    const dAudit = form('dAudit');
    if (dAudit) dAudit.addEventListener('toggle', async (e) => {
      if (!e.target.open) return;
      try {
        const r = await api('admin/audit/list');
        form('auditBox').innerHTML = r.items.map((a) => `<div class="row"><span><bdi>${esc(a.name)}</bdi> · <code>${esc(a.action)}</code><small>${ago(a.at)} · ${esc(Object.entries(a.detail || {}).map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' · ').slice(0, 160))}</small></span></div>`).join('') || '<p class="muted">ماكو شي بعد.</p>';
      } catch (err) { form('auditBox').innerHTML = `<p class="muted">⚠️ ${esc(err.message)}</p>`; }
    });

    form('fSet').onsubmit = (e) => { e.preventDefault(); busy(e.submitter, async () => { const r = await api('admin/settings/set', { settings: vals(e.target) }); setTheme(r.settings.theme); toast('💾 انحفظت'); }); };

    form('fBc').onsubmit = (e) => {
      e.preventDefault();
      const test = e.submitter && e.submitter.name === 'test';
      const f = e.target;
      if (bcPic.busy) return toast('⏳ الصورة بعدها تنرفع…');
      const body = { text: f.text.value, photo: bcPic.id, buttons: bcRows.map((b) => ({ text: b.text, value: b.value, same: b.same })), segment: f.segment.value, openBtn: f.openBtn.checked, test };
      const go = () => busy(e.submitter, async () => {
        const r = await api('admin/broadcast/create', body);
        notify('success'); toast(test ? '🧪 وصلتك تجربة بالبوت' : `📣 بدت الإذاعة لـ ${fmt(r.total)} عضو`);
        if (!test) { bcRows = []; bcPic = {}; pageAdmin(); }
      });
      if (test || !(TG && TG.showConfirm)) go(); else TG.showConfirm(`📣 ترسل الإذاعة هسه؟ ${form('bcCount').textContent}`, (ok) => ok && go());
    };
    // 🔘 buttons: a name box + a link-or-content box each; "next to the one before" puts two on a line
    const drawBcBtns = () => {
      const box = form('bcBtns');
      box.innerHTML = bcRows.map((b, k) => `<div class="bc-btn" data-k="${k}">
        <div class="bc-btn-h"><b>زر ${k + 1}</b>${k ? `<label class="bc-same"><input type="checkbox" data-same ${b.same ? 'checked' : ''}> جنب اللي قبله</label>` : ''}<button type="button" class="bc-x" data-x aria-label="حذف">✕</button></div>
        <input class="bc-in" data-f="text" maxlength="40" placeholder="✏️ اسم الزر (مثلاً: قناتنا)" value="${esc(b.text)}">
        <input class="bc-in" data-f="value" dir="auto" placeholder="🔗 الرابط أو 💬 المحتوى" value="${esc(b.value)}">
        <span class="bc-kind">${!b.value.trim() ? '' : /^(https?:\/\/|tg:\/\/|@\w|t\.me\/)/i.test(b.value.trim()) ? '🔗 يفتح الرابط' : '💬 يطلع الكلام بنافذة'}</span></div>`).join('') || '<p class="muted" style="margin:0">ماكو أزرار. زر «🚀 فتح البوت» ينضاف إذا مفعّل تحت.</p>';
      box.querySelectorAll('.bc-btn').forEach((el) => {
        const b = bcRows[el.dataset.k];
        el.querySelectorAll('[data-f]').forEach((inp) => (inp.oninput = () => { b[inp.dataset.f] = inp.value; if (inp.dataset.f === 'value') el.querySelector('.bc-kind').textContent = !inp.value.trim() ? '' : /^(https?:\/\/|tg:\/\/|@\w|t\.me\/)/i.test(inp.value.trim()) ? '🔗 يفتح الرابط' : '💬 يطلع الكلام بنافذة'; }));
        const sm = el.querySelector('[data-same]'); if (sm) sm.onchange = () => { b.same = sm.checked; };
        el.querySelector('[data-x]').onclick = () => { haptic(); bcRows.splice(el.dataset.k, 1); drawBcBtns(); };
      });
    };
    form('bcAdd').onclick = () => { haptic(); if (bcRows.length >= 10) return toast('أقصى شي 10 أزرار', true); bcRows.push({ text: '', value: '', same: false }); drawBcBtns(); form('bcBtns').lastElementChild.querySelector('input').focus(); };
    drawBcBtns();
    // 🖼 picture from the phone: shrunk, sent to Telegram once, then its id is reused for everyone
    const drawBcPic = () => {
      const el = form('bcPic');
      el.classList.toggle('has', !!bcPic.url);
      el.querySelectorAll('img,.bc-pic-rm,.bc-pic-st').forEach((n) => n.remove());
      el.querySelector('.bc-pic-empty').hidden = !!bcPic.url;
      if (bcPic.url) el.insertAdjacentHTML('beforeend', `<img src="${bcPic.url}" alt=""><span class="bc-pic-st">${bcPic.busy ? '⏳ ترفع…' : bcPic.id ? '✅ جاهزة · دوس حتى تغيرها' : ''}</span><button type="button" class="bc-pic-rm" aria-label="شيل الصورة">✕</button>`);
      const rm = el.querySelector('.bc-pic-rm'); if (rm) rm.onclick = (ev) => { ev.preventDefault(); ev.stopPropagation(); bcPic = {}; drawBcPic(); };
    };
    form('bcFile').onchange = async (ev) => {
      const file = ev.target.files[0]; ev.target.value = '';
      if (!file) return;
      try {
        const data = await shrink(file);
        bcPic = { url: data, busy: true }; drawBcPic();
        const r = await api('admin/broadcast/photo', { data });
        bcPic = { url: data, id: r.photo }; notify('success');
      } catch (err) { bcPic = {}; toast(err.message, true); }
      drawBcPic();
    };
    drawBcPic();
    const bcCount = () => busy(null, async () => { const r = await api('admin/broadcast/count', { segment: form('fBc').segment.value }); form('bcCount').textContent = `👥 توصل لـ ${fmt(r.count)} عضو`; });
    form('fBc').segment.onchange = bcCount; bcCount();
    $page.querySelectorAll('[data-bstop]').forEach((b) => (b.onclick = () => busy(b, async () => { await api('admin/broadcast/stop', { id: b.dataset.bstop }); pageAdmin(); })));

    if (owner) {
      const drawAdmins = async () => {
        const r = await api('admin/admins/list');
        form('admBox').innerHTML = `<p class="muted">المالك: ${r.ownerId}</p>` + r.admins.map((a) => `<div class="row"><span><bdi>${esc(a.name)}</bdi><small>${a.id}</small></span><button class="btn btn-danger btn-sm" data-adel="${a.id}">🗑</button></div>`).join('') +
          `<form id="fAdm" class="two"><label class="field" style="grid-column:1/-1">آيدي أو يوزر (لازم يكون فاتح البوت)<input name="q"></label><button class="btn btn-primary" style="grid-column:1/-1">➕ إضافة مشرف</button></form>`;
        form('fAdm').onsubmit = (e) => { e.preventDefault(); busy(e.submitter, async () => { await api('admin/admins/add', vals(e.target)); drawAdmins(); }); };
        form('admBox').querySelectorAll('[data-adel]').forEach((b) => (b.onclick = () => busy(b, async () => { await api('admin/admins/delete', { id: b.dataset.adel }); drawAdmins(); })));
      };
      drawAdmins().catch(() => {});
      form('fReset').onsubmit = (e) => {
        e.preventDefault();
        const f = e.target;
        const body = { points: f.points.checked, referrals: f.referrals.checked, tasks: f.tasks.checked, confirm: f.confirm.value };
        if (!body.points && !body.referrals && !body.tasks) return toast('اختار شي واحد على الأقل', true);
        const run = () => busy(e.submitter, async () => {
          await api('admin/reset', body);
          notify('success');
          toast('✅ تم التصفير');
          await refreshMe();
          pageAdmin();
        });
        if (TG && TG.showConfirm) TG.showConfirm('متأكد؟ التصفير يشمل كل الأعضاء.', (ok) => ok && run()); else run();
      };
    }
  }

  // Open a tab from a bot button: ?tab=tasks
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();
