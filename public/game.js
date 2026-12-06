/* Tactical Loot Chess — клиент: сеть, рендер на Canvas, анимации, UI. */
(() => {
  'use strict';
  const R = window.TLC;
  const N = R.N;
  const $ = (id) => document.getElementById(id);
  const SIDE_GEN = { blue: 'СИНИХ', red: 'КРАСНЫХ' };
  const SIDE_RU = { blue: 'Синие', red: 'Красные' };
  const TEAM_COL = { blue: '#60a5fa', red: '#f87171' };

  Sprites.init();
  const socket = io({ reconnectionDelay: 300, reconnectionDelayMax: 3000 });
  if (location.hostname === 'localhost') window.__sock = socket; // только для отладки сети локально
  MenuBG.init($('menuBg'));
  if (window.innerWidth < 600) { const rd = document.querySelector('.rules'); if (rd) rd.removeAttribute('open'); }

  // ------------------------------------------------------------ идентичность (sessionStorage — переживает F5, своя у каждой вкладки)
  function rid() {
    if (window.crypto && crypto.getRandomValues) {
      const a = new Uint8Array(16);
      crypto.getRandomValues(a);
      return Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
    }
    return Math.random().toString(36).slice(2) + Date.now().toString(36);
  }
  const store = {
    get(s, k) { try { return s.getItem(k); } catch (e) { return null; } },
    set(s, k, v) { try { s.setItem(k, v); } catch (e) { /* ignore */ } },
  };
  // метка браузера (общая для вкладок) — только чтобы «Онлайн» считал людей, а не вкладки
  let device = store.get(localStorage, 'tlc_device');
  if (!device) { device = rid(); store.set(localStorage, 'tlc_device', device); }
  let token = store.get(sessionStorage, 'tlc_token');
  if (!token) { token = rid(); store.set(sessionStorage, 'tlc_token', token); }
  // Метка, под которой игрок сидел в комнате, запоминается в localStorage — после закрытия вкладки
  // и повторного входа по той же ссылке он возвращается на своё место, а не становится зрителем
  const roomTokKey = (c) => 'tlc_seat_' + c;
  {
    const c0 = new URLSearchParams(location.search).get('room');
    const saved = c0 && store.get(localStorage, roomTokKey(String(c0).toUpperCase()));
    if (saved) { token = saved; store.set(sessionStorage, 'tlc_token', token); }
  }
  let myName = store.get(localStorage, 'tlc_name') || ('Боец-' + Math.floor(1000 + Math.random() * 9000));

  // ------------------------------------------------------------ состояние клиента
  let lobby = null;
  let state = null;   // последнее авторитетное состояние
  let view = null;    // отображаемое (догоняет state через анимации событий)
  let gameId = null;
  let selectedId = null;
  let mode = 'normal'; // normal | shotgun | jetpack | mine
  let hover = null;
  let animating = false;
  let pending = false;
  let pendingTimer = null;
  const queue = [];
  let deadline = 0;
  let lastTickSec = -1;
  let overShownFor = null;
  let overHidden = false;
  let renderedLogKey = '';
  let flipped = false;
  let roomCode = normCode(new URLSearchParams(location.search).get('room'));
  let prevLobby = null;
  let screenNow = null;
  let countdownTimer = null;
  let countdownActive = false;
  let roomListTimer = null;

  // эффекты
  const anims = new Map();
  const flashes = new Map();
  const crateDrops = new Map();
  const projectiles = [];
  const booms = [];
  const bolts = []; // молнии удара током: цепочка точек
  const flakes = []; // снег над полем в новогоднем оформлении
  const particles = [];
  const floats = [];
  let shake = 0;

  // два вида интерфейса: «простой» (крупный, разгруженный) и «продвинутый» (прежний, всё на экране)
  const UI_KEY = 'tlc_ui';
  let uiMode = 'simple';
  try { if (localStorage.getItem(UI_KEY) === 'classic') uiMode = 'classic'; } catch (e) { /* ignore */ }
  function classicUI() { return uiMode === 'classic'; }
  // новогоднее оформление: пока идёт ивент, по умолчанию включено (выключается в настройках)
  const FEST_KEY = 'tlc_festive';
  const festiveOn = () => { if (!R.eventActive()) return false; try { return localStorage.getItem(FEST_KEY) !== '0'; } catch (e) { return true; } };

  // ------------------------------------------------------------ Canvas / HiDPI
  const canvas = $('board');
  const ctx = canvas.getContext('2d');
  let S = 4, C = 64, dpr = 1;

  function resize() {
    const wrap = $('boardWrap');
    const r = wrap.getBoundingClientRect();
    if (r.width < 10 || r.height < 10) return;
    const mb = $(classicUI() ? 'movesBox' : 'actionBar');
    const reserve = mb ? mb.offsetHeight + 10 : 0;
    const avail = Math.max(128, Math.min(r.width, r.height - reserve) - 12);
    dpr = window.devicePixelRatio || 1;
    // целочисленный масштаб пикселя спрайта в физических пикселях → идеально резкие пиксели
    S = Math.max(1, Math.floor((avail * dpr) / (N * 16)));
    C = S * 16;
    const size = C * N;
    if (canvas.width !== size) { canvas.width = size; canvas.height = size; }
    canvas.style.width = size / dpr + 'px';
    canvas.style.height = size / dpr + 'px';
    if (mb) mb.style.width = size / dpr + 'px';
    ctx.imageSmoothingEnabled = false;
  }
  if (window.ResizeObserver) new ResizeObserver(resize).observe($('boardWrap'));
  window.addEventListener('resize', resize);

  const fx = (v) => (flipped ? N - 1 - v : v); // разворот доски для Красных (свои внизу)
  const snap = (v) => Math.round(v / S) * S;

  // ------------------------------------------------------------ утилиты
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const nowMs = () => performance.now();
  const vUnit = (id) => (view ? view.units.find((u) => u.id === id) : null);
  const uName = (u) => R.UNIT_TYPES[u.type].name;

  function toast(text, cls) {
    const d = document.createElement('div');
    d.className = 'toast' + (cls ? ' ' + cls : '');
    d.textContent = text;
    $('toasts').appendChild(d);
    setTimeout(() => d.remove(), 2700);
  }
  function showBanner(text, cls) {
    const b = $('banner');
    b.textContent = text;
    b.className = 'banner';
    void b.offsetWidth;
    b.className = 'banner show ' + (cls || 'neutral');
  }

  function actingSide() {
    if (!view || !state || state.phase !== 'game' || view.winner) return null;
    if (view.you === 'both') return view.turn;
    return view.you === view.turn ? view.turn : null;
  }
  const canInput = () => !!actingSide() && !animating && !pending && !countdownActive;
  function selUnit() {
    if (!view || !selectedId) return null;
    return view.units.find((u) => u.id === selectedId && u.alive) || null;
  }

  // ------------------------------------------------------------ сеть
  function normCode(c) {
    const v = String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
    return v.length === 4 ? v : null;
  }
  function setRoomUrl(code) {
    const url = code ? `${location.pathname}?room=${code}` : location.pathname;
    if (location.pathname + location.search !== url) history.replaceState(null, '', url);
  }
  const inviteUrl = () => `${location.origin}${location.pathname}?room=${roomCode}`;

  socket.on('connect', () => {
    $('connState').classList.add('hidden');
    pingWait = 0;
    if ($('netPing').textContent === 'переподключение…') $('netPing').textContent = '';
    socket.emit('hello', { token, device, name: myName, code: roomCode, session });
  });
  socket.on('disconnect', () => $('connState').classList.remove('hidden'));
  socket.on('menu', () => goMenu());
  socket.on('roomGone', (code) => {
    toast(`Комната ${code} не найдена или уже закрыта`, 'err');
    goMenu();
  });
  socket.on('lobby', (l) => {
    const sameRoom = lobby && lobby.code === l.code;
    prevLobby = sameRoom ? lobby : null;
    lobby = l;
    roomCode = l.code;
    if (l.you) store.set(localStorage, roomTokKey(l.code), token); // запомнить своё место в этой комнате
    setRoomUrl(l.code);
    if (l.phase === 'lobby') resetClientGame();
    renderLobby();
    updateScreens();
  });
  function goMenu() {
    lobby = null; prevLobby = null; roomCode = null;
    setRoomUrl(null);
    resetClientGame();
    updateScreens();
    refreshRooms();
  }
  socket.on('state', (msg) => enqueue(msg));
  socket.on('errorMsg', (m) => {
    setPending(false);
    toast(m, 'err');
    Sound.error();
  });

  function resetClientGame() {
    state = null; view = null; gameId = null; queue.length = 0;
    selectedId = null; mode = 'normal'; overShownFor = null;
    anims.clear(); projectiles.length = 0; booms.length = 0; particles.length = 0; floats.length = 0;
    $('overlay').classList.add('hidden');
    stopCountdown();
    if (typeof tutorStop === 'function' && tut.active) tutorStop();
    setPending(false);
    updateScreens();
  }
  function setPending(v) {
    pending = v;
    clearTimeout(pendingTimer);
    if (v) pendingTimer = setTimeout(() => { pending = false; renderHUD(); }, 3000);
    renderHUD();
  }
  // Отправка хода с подтверждением: если ответа нет 2.5 с, соединение «подвисло» —
  // переподключаемся и после возвращения в партию отправляем ход ещё раз (сервер отклонит дубль).
  let retryAction = null;
  function sendAction(a) {
    if (!canInput()) return;
    const sent = Date.now();
    let acked = false;
    socket.emit('action', a, () => { acked = true; netRtt(Date.now() - sent); });
    const check = () => {
      if (acked || !socket.connected) return;
      if (!netStalled()) { setTimeout(check, 1000); return; } // медленно, но данные идут — ждём
      retryAction = Object.assign({}, a, { retry: true });
      netKick('ход не подтвердился');
    };
    setTimeout(check, netLimit());
    mode = 'normal';
    setPending(true);
  }

  // ---- сеть: пинг и быстрое переподключение при «зависшем» соединении.
  // Порог подстраивается под пинг: медленное, но живое соединение (VPN, 1–2 с) не рвём —
  // переподключаемся, только если от сервера давно не приходило вообще ничего.
  let pingWait = 0, pingShown = null, rttAvg = 300, lastRx = Date.now();
  const netLimit = () => Math.max(4000, Math.min(12000, rttAvg * 3 + 2000));
  const netStalled = () => Date.now() - lastRx > netLimit();
  socket.io.on('open', () => { lastRx = Date.now(); socket.io.engine.on('packet', () => { lastRx = Date.now(); }); });
  function netRtt(ms) {
    rttAvg = rttAvg * 0.7 + ms * 0.3;
    pingShown = ms;
    const el = $('netPing');
    el.textContent = `пинг ${ms} мс`;
    el.className = 'net-ping ' + (ms < 150 ? 'ok' : ms < 400 ? 'mid' : 'bad');
  }
  function netKick(why) {
    console.warn('[net] переподключение:', why);
    $('netPing').textContent = 'переподключение…';
    $('netPing').className = 'net-ping bad';
    try { socket.io.engine.close(); } catch (e) { /* ignore */ }
  }
  setInterval(() => {
    if (!socket.connected) { pingWait = 0; return; }
    if (pingWait && Date.now() - pingWait > netLimit() && netStalled()) { pingWait = 0; netKick('нет ответа на пинг'); return; }
    if (pingWait) return;
    const t0 = pingWait = Date.now();
    socket.emit('netping', () => { if (pingWait === t0) pingWait = 0; netRtt(Date.now() - t0); });
  }, 1500);
  // после возвращения в партию — повторить неподтверждённый ход
  socket.on('state', () => {
    if (!retryAction) return;
    const a = retryAction;
    retryAction = null;
    setTimeout(() => socket.emit('action', a, () => {}), 50);
  });

  // ------------------------------------------------------------ аккаунт, экономика, магазин, отряд
  let session = store.get(localStorage, 'tlc_session');
  let profile = null;
  let profileAt = 0;
  let modalKind = null;
  let draftSquad = null;
  const coinFmt = (n) => `${Math.floor(n).toLocaleString('ru-RU')} 💰`;
  const esc = (t) => String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  let rouletteAuto = false, rouletteSpinning = false;
  function setProfile(p) {
    profile = p;
    profileAt = Date.now();
    if (p) { myName = p.name; }
    renderAccount();
    if ($('btnEvent')) applyFestive();
    // рулетка новичка: показываем сама один раз за загрузку (сервер даёт её только новым аккаунтам и только 1 раз)
    if (p && p.roulette && !rouletteAuto) {
      rouletteAuto = true;
      setTimeout(() => { if (profile && profile.roulette && screenNow === 'menu' && (!modalKind || modalKind === 'auth')) openModal('roulette'); }, 450);
    }
    if (modalKind === 'shop') renderShop();
    if (modalKind === 'campaign') renderCampaign();
    if (modalKind === 'squad' && !draftSquad) renderSquad();
  }
  socket.on('profile', (p) => setProfile(p));
  socket.on('sessionExpired', () => {
    session = null;
    try { localStorage.removeItem('tlc_session'); } catch (e) { /* ignore */ }
    setProfile(null);
    toast('Сессия истекла — войдите снова', 'err');
  });

  function renderAccount() {
    const bar = $('accountBar'), eb = $('econBar');
    $('nameField').classList.toggle('hidden', !!profile);
    // жёлтая кнопка рулетки рядом с «Создать комнату»: пока не прокручена (у админа — всегда)
    $('btnRouletteBig').classList.toggle('hidden', !(profile && (profile.roulette || profile.admin)));
    if (!profile) {
      bar.innerHTML = `<div class="acc-guest">${classicUI() ? 'Вы играете как гость — монеты, рудник и новые юниты доступны только с аккаунтом.' : 'С аккаунтом — монеты и новые юниты'}</div>
        <div class="acc-btns"><button id="btnLogin" class="btn small primary">Войти</button><button id="btnRegister" class="btn small">Регистрация</button></div>`;
      $('btnLogin').onclick = () => openAuth('login');
      $('btnRegister').onclick = () => openAuth('register');
      eb.classList.add('hidden');
      return;
    }
    const st = profile.stats;
    bar.innerHTML = `<div class="acc-row"><span class="acc-name">👤 ${esc(profile.name)}</span><span id="coinBox" class="coins">${coinFmt(profile.coins)}</span>
        <span class="acc-stats">🏆 ${st.wins} · ✖ ${st.losses}${st.streak > 1 ? ` · 🔥 ${st.streak}` : ''}</span></div>
      <div class="acc-btns"><button id="btnShop" class="btn small primary">Магазин</button><button id="btnSquad" class="btn small primary">Отряд</button>${profile.admin ? '<button id="btnAdmin" class="btn small danger">Админ</button>' : ''}<button id="btnChangePass" class="btn small">Пароль</button><button id="btnLogout" class="btn small">Выйти</button></div>`;
    $('btnShop').onclick = () => openModal('shop');
    if ($('btnAdmin')) $('btnAdmin').onclick = () => openModal('admin');
    $('btnChangePass').onclick = openChangePassword;
    $('btnSquad').onclick = () => openModal('squad');
    $('btnLogout').onclick = () => {
      if (!confirm('Выйти из аккаунта на этом устройстве?')) return;
      socket.emit('logout', session);
      session = null;
      try { localStorage.removeItem('tlc_session'); } catch (e) { /* ignore */ }
      setProfile(null);
    };
    eb.classList.remove('hidden');
    renderEcon();
  }

  function renderEcon() {
    if (!profile) return;
    const d = profile.daily, m = profile.mine;
    const rw = (i) => { const r = d.rewards[i]; return r === 'unit' ? 'случайный юнит' : r + ' 💰'; };
    const daily = d.canClaim
      ? `<button id="btnDaily" class="btn small daily-btn">Забрать: день ${d.day} — ${rw(d.day - 1)}</button>`
      : `<span class="econ-dim">🎁 День ${d.day}/7 получен. Завтра: ${rw(d.day % 7)}</span>`;
    const left = Math.max(0, m.nextInMs - (Date.now() - profileAt));
    const mm = Math.floor(left / 60000), ss = Math.floor((left % 60000) / 1000);
    $('econBar').innerHTML = `<div class="econ-cell">${daily}</div>
      <div class="econ-cell mine-cell"><span>⛏ Рудник ур.${m.level}: <b>${m.stored}</b>/${m.cap}&nbsp;💰 <span class="econ-dim">· +${m.rate}/ч${m.full ? ' · склад полон!' : ` · через ${mm}:${String(ss).padStart(2, '0')}`}</span></span>
        <button id="btnMine" class="btn small" ${m.stored > 0 ? '' : 'disabled'}>Собрать</button></div>`;
    const db = $('btnDaily');
    if (db) db.onclick = () => socket.emit('claimDaily', null, (r) => {
      if (r.error) return toast(r.error, 'err');
      const rar = r.unit ? R.RARITIES[R.unitRarity(r.unit)] : null;
      Sound.legendary(!!rar && R.unitRarity(r.unit) >= 3);
      toast(r.unit ? `🎁 День ${r.day}: выпал ${rar.m.toLowerCase()} юнит «${R.UNIT_TYPES[r.unit].name}»!` : `🎁 День ${r.day}: +${r.coins} 💰`);
      setProfile(r.profile);
      bumpCoins();
    });
    $('btnMine').onclick = () => socket.emit('collectMine', null, (r) => {
      if (r.error) return toast(r.error, 'err');
      Sound.pickup(2);
      toast(`⛏ Собрано: +${r.amount} 💰`);
      setProfile(r.profile);
      bumpCoins();
    });
    if (left <= 0 && !m.full && Date.now() - profileAt > 2000) {
      profileAt = Date.now();
      socket.emit('profile', (p) => { if (p) setProfile(p); });
    }
  }
  function bumpCoins() {
    const c = $('coinBox');
    if (!c) return;
    c.classList.remove('bump'); void c.offsetWidth; c.classList.add('bump');
  }
  setInterval(() => { if (screenNow === 'menu' && profile) renderEcon(); }, 1000);

  // ---- модальное окно
  function openModal(kind) {
    modalKind = kind;
    draftSquad = null;
    $('modal').classList.remove('hidden');
    const box = $('modal').querySelector('.modal-box');
    box.classList.remove('enter'); void box.offsetWidth; box.classList.add('enter');
    if (kind === 'shop') renderShop();
    if (kind === 'squad') renderSquad();
    if (kind === 'admin') renderAdmin();
    if (kind === 'vsai') renderVsAI();
    if (kind === 'campaign') renderCampaign();
    if (kind === 'codex') renderCodex();
    if (kind === 'changelog') renderChangelog();
    if (kind === 'hotseat') { hs = null; renderHotseat(); }
    if (kind === 'roulette') renderRoulette();
    if (kind === 'settings') renderSettings();
    if (kind === 'records') renderRecords();
    if (kind === 'event') renderEvent();
    if (kind === 'games') renderGames();
  }
  function closeModal() {
    if (rouletteSpinning) return; // юнит уже выдан — дождёмся остановки ленты
    modalKind = null;
    draftSquad = null;
    $('modal').classList.add('hidden');
  }
  $('modalClose').onclick = closeModal;
  $('modal').addEventListener('click', (e) => { if (e.target === $('modal')) closeModal(); });

  function openAuth(kind) {
    modalKind = 'auth';
    $('modal').classList.remove('hidden');
    const reg = kind === 'register';
    $('modalBody').innerHTML = `<h2 class="modal-title">${reg ? 'РЕГИСТРАЦИЯ' : 'ВХОД'}</h2>
      <form id="authForm" class="auth-form">
        <label class="field">НИК<input id="authName" maxlength="16" autocomplete="username" spellcheck="false" value="${reg ? '' : esc(store.get(localStorage, 'tlc_last_login') || '')}"></label>
        <label class="field">ПАРОЛЬ<input id="authPass" type="password" maxlength="64" autocomplete="${reg ? 'new-password' : 'current-password'}"></label>
        ${reg ? '<label class="field">ПОВТОРИТЕ ПАРОЛЬ<input id="authPass2" type="password" maxlength="64" autocomplete="new-password"></label>' : ''}
        <div id="authErr" class="auth-err"></div>
        <button class="btn primary big" type="submit">${reg ? 'Создать аккаунт' : 'Войти'}</button>
        <div class="auth-switch">${reg ? 'Уже есть аккаунт? <a href="#" id="authSwitch">Войти</a>' : 'Нет аккаунта? <a href="#" id="authSwitch">Зарегистрироваться</a>'}</div>
        ${reg ? `<div class="econ-dim">Пароль — от 6 символов. Стартовый капитал: 200 💰. Пароль хранится только в виде хеша.</div>` : ''}
      </form>`;
    $('authSwitch').onclick = (e) => { e.preventDefault(); openAuth(reg ? 'login' : 'register'); };
    setTimeout(() => (reg || !$('authName').value ? $('authName') : $('authPass')).focus(), 50);
    $('authForm').onsubmit = (e) => {
      e.preventDefault();
      const name = $('authName').value.trim(), pass = $('authPass').value;
      if (reg && pass !== $('authPass2').value) { $('authErr').textContent = 'Пароли не совпадают'; return; }
      $('authErr').textContent = '…';
      socket.emit(reg ? 'register' : 'login', { name, pass }, (r) => {
        if (!r || r.error) { $('authErr').textContent = (r && r.error) || 'Ошибка'; Sound.error(); return; }
        session = r.session;
        store.set(localStorage, 'tlc_session', session);
        store.set(localStorage, 'tlc_last_login', name);
        closeModal();
        setProfile(r.profile);
        Sound.ready();
        toast(reg ? `Добро пожаловать, ${r.profile.name}! +200 💰 на старт` : `С возвращением, ${r.profile.name}!`);
      });
    };
  }

  function openChangePassword() {
    modalKind = 'password';
    $('modal').classList.remove('hidden');
    $('modalBody').innerHTML = `<h2 class="modal-title">СМЕНА ПАРОЛЯ</h2>
      <form id="passForm" class="auth-form">
        <label class="field">ТЕКУЩИЙ ПАРОЛЬ<input id="passOld" type="password" maxlength="64" autocomplete="current-password"></label>
        <label class="field">НОВЫЙ ПАРОЛЬ<input id="passNew" type="password" maxlength="64" autocomplete="new-password"></label>
        <label class="field">ПОВТОРИТЕ НОВЫЙ<input id="passNew2" type="password" maxlength="64" autocomplete="new-password"></label>
        <div id="passErr" class="auth-err"></div>
        <button class="btn primary big" type="submit">Сменить пароль</button>
        <div class="econ-dim">Если вошли с временным паролем от админа — введите его как текущий. На других устройствах аккаунт выйдет.</div>
      </form>`;
    setTimeout(() => $('passOld').focus(), 50);
    $('passForm').onsubmit = (e) => {
      e.preventDefault();
      const o = $('passOld').value, n = $('passNew').value;
      if (n !== $('passNew2').value) { $('passErr').textContent = 'Новые пароли не совпадают'; return; }
      if (n.length < 6) { $('passErr').textContent = 'Новый пароль: от 6 символов'; return; }
      $('passErr').textContent = '…';
      socket.emit('changePassword', { old: o, new: n, session }, (r) => {
        if (!r || r.error) { $('passErr').textContent = (r && r.error) || 'Ошибка'; Sound.error(); return; }
        closeModal(); Sound.ready(); toast('Пароль изменён');
      });
    };
  }

  function roleBadge(t) {
    const r = R.ROLES[R.UNIT_TYPES[t].role];
    return r ? `<span class="role-tag" style="color:${r.color};border-color:${r.color}">${r.icon} ${r.name}</span>` : '';
  }
  // Редкость юнита: метка и цвет рамки (как у лута)
  const rarityOf = (t) => R.RARITIES[R.unitRarity(t)] || null;
  function rarityBadge(t) {
    const r = rarityOf(t);
    return r ? `<span class="rar-tag rar-${r.key}" style="color:${r.color};border-color:${r.color}">${r.key === 'mythic' ? '✦ ' : ''}${r.m}</span>` : '';
  }
  const rarityStyle = (t) => { const r = rarityOf(t); return r ? ` style="--rc:${r.color}"` : ''; };
  // Порядок показа: по редкости, внутри — по цене
  const byRarity = (a, b) => R.unitRarity(a) - R.unitRarity(b) || (R.UNIT_TYPES[a].price || 0) - (R.UNIT_TYPES[b].price || 0);
  function unitStatsLine(t) {
    const T = R.UNIT_TYPES[t];
    return `❤ ${T.hp} · 👣 ${T.move} · ⚔ ${T.dmg} · 🎯 ${T.minRange > 1 ? T.minRange + '–' : ''}${T.range}`;
  }
  function spriteCanvas(type, side, size) {
    const cv = document.createElement('canvas');
    drawSpriteTo(cv, type, side, size);
    return cv;
  }
  function mountSprites(root) {
    for (const el of root.querySelectorAll('[data-sprite]')) {
      const cv = spriteCanvas(el.dataset.sprite, el.dataset.side || 'blue', Number(el.dataset.size) || 48);
      if (el.dataset.sil) { // засекреченный юнит — только тёмный силуэт
        const c = cv.getContext('2d');
        c.globalCompositeOperation = 'source-in';
        c.fillStyle = '#323c52';
        c.fillRect(0, 0, cv.width, cv.height);
      }
      el.replaceWith(cv);
    }
  }

  // ---- настройки: громкость музыки и эффектов (хранится в браузере)
  function renderSettings() {
    const v = Sound.getVolumes();
    const row = (k, name, hint) => `<label class="set-row"><span class="set-name">${name}</span>
      <input type="range" min="0" max="100" step="5" value="${Math.round(v[k] * 100)}" data-vol="${k}">
      <span class="set-val" id="setVal_${k}">${v[k] > 0 ? Math.round(v[k] * 100) + '%' : 'выкл'}</span></label><div class="set-hint">${hint}</div>`;
    $('modalBody').innerHTML = `<h2 class="modal-title">Настройки</h2>
      ${row('music', 'Музыка', 'Тема меню и боевая тема. На нуле музыка выключена.')}
      ${row('sfx', 'Эффекты', 'Выстрелы, шаги, интерфейс.')}
      ${Sound.isMuted() ? '<p class="set-hint" style="color:var(--yellow)">Сейчас весь звук выключен кнопкой 🔇 в углу.</p>' : ''}
      <div class="set-ui"><span class="set-name">Интерфейс</span>
        <button class="btn${classicUI() ? '' : ' active'}" data-ui="simple">Простой</button>
        <button class="btn${classicUI() ? ' active' : ''}" data-ui="classic">Продвинутый</button></div>
      <div class="set-hint">Простой — крупный текст и только главное. Продвинутый — прежний вид, всё на экране сразу.</div>
      ${R.eventActive() ? `<div class="set-ui"><span class="set-name">Новый год</span>
        <button class="btn${festiveOn() ? ' active' : ''}" data-fest="1">Включён</button>
        <button class="btn${festiveOn() ? '' : ' active'}" data-fest="0">Выключен</button></div>
      <div class="set-hint">Снег, гирлянды и новогодняя музыка. Ивент и Эльф доступны в любом случае.</div>` : ''}
      <div class="btn-row"><button id="setDone" class="btn primary">Готово</button></div>`;
    for (const r of $('modalBody').querySelectorAll('[data-vol]')) {
      r.oninput = () => {
        const k = r.dataset.vol, x = r.value / 100;
        Sound.setVolume(k, x);
        $('setVal_' + k).textContent = x > 0 ? r.value + '%' : 'выкл';
      };
      if (r.dataset.vol === 'sfx') r.onchange = () => Sound.select(); // пример громкости эффектов
    }
    for (const b of $('modalBody').querySelectorAll('[data-fest]')) b.onclick = () => {
      try { localStorage.setItem(FEST_KEY, b.dataset.fest); } catch (e) { /* ignore */ }
      Sound.click(); applyFestive(); renderSettings();
    };
    for (const b of $('modalBody').querySelectorAll('[data-ui]')) b.onclick = () => { Sound.unlock(); Sound.click(); setUI(b.dataset.ui); renderSettings(); };
    $('setDone').onclick = closeModal;
  }

  // ---- рулетка новичка: лента бойцов крутится и останавливается на юните, которого выбрал сервер
  const RL_STEP = 96, RL_N = 48, RL_WIN = 40; // ширина ячейки с отступом, длина ленты, индекс выигрышной ячейки
  function rlPick(pool) {
    const w = pool.map((t) => (R.RARITIES[R.unitRarity(t)] || R.RARITIES[0]).weight);
    let x = Math.random() * w.reduce((a, b) => a + b, 0);
    for (let i = 0; i < pool.length; i++) { x -= w[i]; if (x < 0) return pool[i]; }
    return pool[pool.length - 1];
  }
  function rlCell(t) {
    return `<div class="rl-cell"${rarityStyle(t)}><span data-sprite="${t}" data-side="blue" data-size="56"></span><span class="rl-name">${esc(R.UNIT_TYPES[t].name)}</span></div>`;
  }
  $('btnRouletteBig').onclick = () => { Sound.unlock(); openModal('roulette'); };
  function renderRoulette() {
    if (!profile || !(profile.roulette || profile.admin)) { closeModal(); return; }
    let pool = R.SHOP_UNITS.filter((t) => !profile.unlocked.includes(t));
    if (!pool.length && profile.admin) pool = R.SHOP_UNITS.slice(); // у админа всё открыто — крутит по всем
    const strip = Array.from({ length: RL_N }, () => rlPick(pool));
    const odds = R.RARITIES.map((r, i) => {
      const n = pool.filter((t) => R.unitRarity(t) === i).length;
      return n ? `<span style="color:${r.color}">${r.m}: ${n}</span>` : '';
    }).filter(Boolean).join(' · ');
    $('modalBody').innerHTML = `<h2 class="modal-title">Рулетка новичка</h2>
      ${profile.admin && !profile.roulette ? '<p class="econ-dim rl-text" style="color:var(--red)">Админ: можно крутить сколько угодно.</p>' : ''}<p class="econ-dim rl-text">Подарок за регистрацию: прокрутите рулетку и заберите случайного бойца из магазина насовсем. Крутится только один раз. Чем реже боец, тем меньше шанс.</p>
      <div class="rl-window"><div class="rl-marker"></div><div id="rlStrip" class="rl-strip">${strip.map(rlCell).join('')}</div></div>
      <div class="rl-odds">${odds}</div>
      <div id="rlResult" class="rl-result hidden"></div>
      <div class="btn-row"><button id="rlGo" class="btn primary big">Крутить!</button></div>`;
    mountSprites($('modalBody'));
    $('rlGo').onclick = () => spinRoulette(strip);
  }
  function spinRoulette(strip) {
    const go = $('rlGo');
    go.disabled = true;
    Sound.unlock();
    socket.emit('spinRoulette', null, (r) => {
      if (r.error) { go.disabled = false; return toast(r.error, 'err'); }
      if (!r.unit) { toast(`Все бойцы уже открыты — вместо юнита +${r.coins} 💰`); setProfile(r.profile); closeModal(); return; }
      // выигрышная ячейка — юнит с сервера
      const el = $('rlStrip');
      strip[RL_WIN] = r.unit;
      const cell = el.children[RL_WIN];
      cell.outerHTML = rlCell(r.unit);
      mountSprites(el.children[RL_WIN]);
      const win = el.parentElement.clientWidth;
      const jitter = (Math.random() - 0.5) * (RL_STEP - 30);
      const target = -(RL_WIN * RL_STEP + RL_STEP / 2 - win / 2 + jitter);
      rouletteSpinning = true;
      $('modalClose').classList.add('hidden');
      el.style.transition = 'transform 5.2s cubic-bezier(.12,.72,.18,1)';
      el.style.transform = `translateX(${target}px)`;
      // щелчок на каждой проезжающей ячейке
      let last = 0, done = false;
      const tick = () => {
        if (done) return;
        const x = new DOMMatrixReadOnly(getComputedStyle(el).transform).m41;
        const i = Math.floor((-x + win / 2) / RL_STEP);
        if (i !== last) { last = i; Sound.hover(); }
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
      const finish = () => {
        if (done) return;
        done = true;
        rouletteSpinning = false;
        $('modalClose').classList.remove('hidden');
        const t = r.unit, rar = rarityOf(t), T = R.UNIT_TYPES[t];
        el.children[RL_WIN].classList.add('rl-win');
        Sound.legendary(R.unitRarity(t) >= 3);
        const res = $('rlResult');
        res.innerHTML = `<span data-sprite="${t}" data-side="blue" data-size="80"></span>
          <div><div class="rl-got">Выпал${rar ? ' ' + rar.m.toLowerCase() : ''} боец!</div>
          <div class="shop-name">${esc(T.name)} ${rarityBadge(t)} ${roleBadge(t)}</div>
          <div class="shop-stats">${unitStatsLine(t)} · стоил ${T.price} 💰</div>
          <div class="shop-desc">${esc(T.desc || '')}</div></div>`;
        res.classList.remove('hidden');
        mountSprites(res);
        $('rlGo').outerHTML = '<button id="rlSquad" class="btn primary big">В отряд</button><button id="rlOk" class="btn big">Отлично</button>' + (profile.admin ? '<button id="rlAgain" class="btn big">Ещё раз</button>' : '');
        $('rlOk').onclick = closeModal;
        if ($('rlAgain')) $('rlAgain').onclick = renderRoulette;
        $('rlSquad').onclick = () => openModal('squad');
        setProfile(r.profile);
      };
      el.addEventListener('transitionend', finish, { once: true });
      setTimeout(finish, 6000); // на случай, если transitionend не придёт (вкладка в фоне)
    });
  }

  // ---- админка: выдача монет и юнитов, сброс таймеров (права только у ников из ADMIN_NAMES на сервере)
  const SPECIAL_ICON = { elephant: '🐘', icemage: '❄', bishop: '♝', sosud: '⚱' };
  function renderAdmin() {
    if (!profile || !profile.admin) return closeModal();
    $('modalBody').innerHTML = `<h2 class="modal-title">АДМИНКА</h2>
      <div class="admin-form">
        <label class="field">ИГРОК (пусто — вы)<input id="admName" maxlength="16" spellcheck="false" placeholder="${esc(profile.name)}"></label>
        <button id="admFind" class="btn small">Найти</button>
      </div>
      <div id="admInfo" class="admin-info econ-dim">Введите ник или оставьте пустым, чтобы управлять своим аккаунтом.</div>
      <h3>Монеты</h3>
      <div class="btn-row admin-row">
        <button class="btn small" data-coins="1000">+1 000</button>
        <button class="btn small" data-coins="10000">+10 000</button>
        <button class="btn small" data-coins="100000">+100 000</button>
        <input id="admAmount" class="code-input admin-amount" type="number" placeholder="сумма">
        <button id="admGive" class="btn small primary">Выдать</button>
      </div>
      <h3>Юниты и таймеры</h3>
      <div class="btn-row admin-row">
        <button class="btn small primary" data-op="unlockAll">Открыть все юниты</button>
        <button class="btn small" data-op="resetTimers">Заполнить рудник + сбросить награду</button>
      </div>
      <h3>Особые юниты</h3>
      ${R.SPECIAL_UNITS.concat(R.EVENT_UNITS).map((u) => `<div class="btn-row admin-row"><button class="btn small primary" data-grant="${u}">${SPECIAL_ICON[u] || '★'} Выдать: ${R.UNIT_TYPES[u].name}</button><button class="btn small danger" data-revoke="${u}">Забрать</button></div>`).join('')}
      <h3>Доступ</h3>
      ${profile.adminFull ? '<div class="btn-row admin-row"><button class="btn small danger" id="admReset">Сбросить пароль игроку</button></div>' : '<div class="econ-dim">Вы модератор: сброс паролей доступен только админу.</div>'}
      <div id="admTemp" class="admin-temp hidden"></div>
      <h3>Уровень рудника</h3>
      <div class="btn-row admin-row">${[1, 2, 3, 4, 5].map((l) => `<button class="btn small" data-mine="${l}">${l}</button>`).join('')}</div>
      <div class="econ-dim" style="margin-top:12px">Отрицательная сумма забирает монеты. Все действия записываются в лог сервера.</div>`;
    const run = (d) => {
      d.name = $('admName').value.trim() || profile.name;
      socket.emit('admin', d, (r) => {
        if (!r || r.error) { toast((r && r.error) || 'Ошибка', 'err'); Sound.error(); return; }
        const t = r.target;
        const spec = R.SPECIAL_UNITS.filter((x) => t.unlocked.includes(x)).map((x) => R.UNIT_TYPES[x].name);
        $('admInfo').innerHTML = `<b>${esc(t.name)}</b>: ${coinFmt(t.coins)} · юнитов открыто: ${t.unlocked.filter((x) => R.SHOP_UNITS.includes(x)).length}/${R.SHOP_UNITS.length}${spec.length ? ' · ★ ' + esc(spec.join(', ')) : ''} · рудник ур.${t.mine.level} (${t.mine.stored}/${t.mine.cap}) · 🏆 ${t.stats.wins} ✖ ${t.stats.losses}`;
        if (d.op !== 'find') { toast(`✔ ${t.name}: ${r.msg}`); Sound.ready(); }
      });
    };
    $('admFind').onclick = () => run({ op: 'find' });
    $('admName').addEventListener('keydown', (e) => { if (e.key === 'Enter') run({ op: 'find' }); });
    $('admGive').onclick = () => run({ op: 'coins', amount: Number($('admAmount').value) });
    for (const b of $('modalBody').querySelectorAll('[data-coins]')) b.onclick = () => run({ op: 'coins', amount: Number(b.dataset.coins) });
    for (const b of $('modalBody').querySelectorAll('[data-op]')) b.onclick = () => run({ op: b.dataset.op });
    if ($('admReset')) $('admReset').onclick = () => {
      const who = $('admName').value.trim() || profile.name;
      if (!confirm(`Сбросить пароль игроку «${who}»? Он выйдет из аккаунта на всех устройствах и сможет войти только с временным паролем.`)) return;
      socket.emit('admin', { op: 'resetPassword', name: who }, (r) => {
        if (!r || r.error) { toast((r && r.error) || 'Ошибка', 'err'); Sound.error(); return; }
        const box = $('admTemp');
        box.classList.remove('hidden');
        box.innerHTML = `Временный пароль для <b>${esc(r.target.name)}</b>: <code id="admTempPass">${esc(r.tempPassword)}</code>
          <button class="btn small" id="admCopyTemp">Копировать</button><div class="econ-dim">Передайте его игроку. После входа пусть сменит пароль кнопкой «🔑 Пароль». Пароль показывается один раз.</div>`;
        $('admCopyTemp').onclick = () => { navigator.clipboard.writeText(r.tempPassword).then(() => toast('Скопировано'), () => {}); };
        Sound.ready();
      });
    };
    for (const b of $('modalBody').querySelectorAll('[data-grant]')) b.onclick = () => run({ op: 'grantSpecial', unit: b.dataset.grant });
    for (const b of $('modalBody').querySelectorAll('[data-revoke]')) b.onclick = () => {
      if (confirm(`Забрать ${R.UNIT_TYPES[b.dataset.revoke].name} у игрока ${$('admName').value.trim() || profile.name}?`)) run({ op: 'revokeSpecial', unit: b.dataset.revoke });
    };
    for (const b of $('modalBody').querySelectorAll('[data-mine]')) b.onclick = () => run({ op: 'mineLevel', level: Number(b.dataset.mine) });
    run({ op: 'find' });
  }

  function renderShop() {
    if (!profile) return closeModal();
    const m = profile.mine;
    const units = R.SHOP_UNITS.slice().sort(byRarity).map((t) => {
      const T = R.UNIT_TYPES[t];
      const own = profile.unlocked.includes(t);
      const can = profile.coins >= T.price;
      return `<div class="shop-item rar-frame${own ? ' owned' : ''}"${rarityStyle(t)}>
        <span data-sprite="${t}" data-size="56"></span>
        <div class="shop-info"><div class="shop-name">${T.name} <span class="cost-tag">${T.cost} оч.</span> ${rarityBadge(t)} ${roleBadge(t)}</div>
          <div class="shop-stats">${unitStatsLine(t)}</div><div class="shop-desc">${T.desc}</div></div>
        ${own ? '<div class="owned-tag">✔ Открыт</div>' : `<button class="btn small ${can ? 'primary' : ''}" data-buy="${t}" ${can ? '' : 'disabled'}>${T.price} 💰</button>`}
      </div>`;
    }).join('');
    $('modalBody').innerHTML = `<h2 class="modal-title">МАГАЗИН <span class="coins">${coinFmt(profile.coins)}</span></h2>
      <h3>Юниты</h3><div class="shop-list">${units}</div>
      <h3>Рудник</h3>
      <div class="shop-item"><div class="mine-icon">⛏</div>
        <div class="shop-info"><div class="shop-name">Рудник — уровень ${m.level}</div>
          <div class="shop-desc">Добывает ${m.rate} 💰 в час, копит до ${profile.mine.cap} 💰 (8 часов).${m.upgradePrice ? ` Следующий уровень: ${[20, 35, 55, 80, 120][m.level]} 💰/ч.` : ' Максимальный уровень.'}</div></div>
        ${m.upgradePrice ? `<button id="btnUpMine" class="btn small ${profile.coins >= m.upgradePrice ? 'primary' : ''}" ${profile.coins >= m.upgradePrice ? '' : 'disabled'}>${m.upgradePrice} 💰</button>` : '<div class="owned-tag">МАКС.</div>'}
      </div>`;
    mountSprites($('modalBody'));
    for (const b of $('modalBody').querySelectorAll('[data-buy]')) {
      b.onclick = () => {
        const t = b.dataset.buy;
        if (!confirm(`Открыть «${R.UNIT_TYPES[t].name}» за ${R.UNIT_TYPES[t].price} 💰?`)) return;
        socket.emit('buyUnit', t, (r) => {
          if (r.error) { toast(r.error, 'err'); Sound.error(); return; }
          Sound.legendary(false);
          toast(`Открыт: ${R.UNIT_TYPES[t].name}! Добавьте его в отряд.`);
          setProfile(r.profile);
          bumpCoins();
        });
      };
    }
    const um = $('btnUpMine');
    if (um) um.onclick = () => socket.emit('upgradeMine', null, (r) => {
      if (r.error) { toast(r.error, 'err'); Sound.error(); return; }
      Sound.pickup(3);
      toast(`⛏ Рудник улучшен до уровня ${r.level}!`);
      setProfile(r.profile);
    });
  }

  function renderSquad() {
    if (!profile) return closeModal();
    if (!draftSquad) draftSquad = profile.squad.slice();
    const avail = R.BASIC_UNITS.concat(R.SHOP_UNITS.filter((t) => profile.unlocked.includes(t)), R.EVENT_UNITS.filter((t) => profile.unlocked.includes(t)), R.SPECIAL_UNITS.filter((t) => profile.unlocked.includes(t))).sort(byRarity);
    const cost = R.squadCost(draftSquad);
    const err = R.squadError(draftSquad, profile.unlocked);
    const pct = Math.min(100, (cost / R.SQUAD_BUDGET) * 100);
    const members = ['commander'].concat(draftSquad).map((t, i) => `<div class="sq-member${i ? ' rar-frame' : ''}"${i ? rarityStyle(t) : ''}>
        <span data-sprite="${t}" data-size="48"></span><div class="sq-name">${R.UNIT_TYPES[t].name}</div>
        <div class="sq-cost">${i ? R.UNIT_TYPES[t].cost + ' оч.' : 'всегда'}</div>
        ${i ? `<button class="sq-del" data-del="${i - 1}" title="Убрать">✕</button>` : ''}</div>`).join('');
    const empties = Array.from({ length: R.SQUAD_MAX - draftSquad.length }, () => '<div class="sq-member empty">пусто</div>').join('');
    const pool = avail.map((t) => {
      const T = R.UNIT_TYPES[t];
      const can = draftSquad.length < R.SQUAD_MAX && cost + T.cost <= R.SQUAD_BUDGET;
      return `<button class="sq-pick rar-frame${T.special ? ' special' : ''}" data-add="${t}"${rarityStyle(t)} ${can ? '' : 'disabled'} title="${esc(T.desc)}">
        <span data-sprite="${t}" data-size="40"></span><span class="sq-pname">${T.name}<br><small style="color:${(R.ROLES[T.role] || {}).color || '#999'}">${(R.ROLES[T.role] || {}).icon || ''} ${(R.ROLES[T.role] || {}).name || ''}</small></span><span class="cost-tag">${T.cost}</span></button>`;
    }).join('');
    const locked = R.SHOP_UNITS.filter((t) => !profile.unlocked.includes(t)).length;
    $('modalBody').innerHTML = `<h2 class="modal-title">ОТРЯД</h2>
      <div class="budget"><span>Очки отряда: <b>${cost}</b> / ${R.SQUAD_BUDGET}</span><div class="budget-bar"><div style="width:${pct}%"></div></div></div>
      <div class="sq-members">${members}${empties}</div>
      <h3>Доступные бойцы (нажмите, чтобы добавить)</h3>
      <div class="sq-pool">${pool}</div>
      ${locked ? `<div class="econ-dim">Ещё ${locked} юнит(ов) можно открыть в магазине.</div>` : ''}
      <div id="sqErr" class="auth-err">${err || ''}</div>
      <div class="btn-row"><button id="btnSqReset" class="btn small">По умолчанию</button><button id="btnSqSave" class="btn primary" ${err ? 'disabled' : ''}>Сохранить отряд</button></div>`;
    mountSprites($('modalBody'));
    for (const b of $('modalBody').querySelectorAll('[data-add]')) b.onclick = () => { draftSquad.push(b.dataset.add); Sound.select(); renderSquad(); };
    for (const b of $('modalBody').querySelectorAll('[data-del]')) b.onclick = () => { draftSquad.splice(Number(b.dataset.del), 1); Sound.unready(); renderSquad(); };
    $('btnSqReset').onclick = () => { draftSquad = R.DEFAULT_SQUAD.slice(); renderSquad(); };
    $('btnSqSave').onclick = () => socket.emit('setSquad', draftSquad, (r) => {
      if (r.error) { $('sqErr').textContent = r.error; Sound.error(); return; }
      Sound.ready();
      toast('Отряд сохранён');
      draftSquad = null;
      setProfile(r.profile);
      closeModal();
    });
  }

  // ------------------------------------------------------------ ОБУЧЕНИЕ (проводник Клод)
  const TUT_DONE_KEY = 'tlc_tutorial_done';
  const tut = { active: false, step: 0, flags: {}, gameId: null, typing: null, shown: -1 };
  const tUnit = (id) => (view ? view.units.find((u) => u.id === id && u.alive) : null);
  const tCell = (u) => (u ? [{ x: u.x, y: u.y }] : []);
  const TUT_STEPS = [
    {
      text: 'Привет! Я Клод — проведу тебя по игре. Цель простая: уничтожить вражеского Командира — он стоит наверху. Своего Командира береги: если он падёт — поражение.',
      next: true, hl: () => tCell(tUnit('r0')).concat(tCell(tUnit('b0'))),
    },
    {
      text: 'Твой отряд — синие, внизу. Нажми на Штурмовика, чтобы выбрать его. Справа появится его карточка: здоровье, урон, дальность.',
      hl: () => tCell(tUnit('b1')), done: () => selectedId === 'b1' || tut.flags.loot || tut.flags.moved,
    },
    {
      text: 'Голубые клетки — куда юнит может пойти. Видишь ящик с вопросом? Наступи на него — внутри лут.',
      hl: () => (view.crates[0] ? [{ x: view.crates[0].x, y: view.crates[0].y }] : []), done: () => tut.flags.loot,
    },
    {
      text: 'Это Энергощит — он висит над головой юнита и описан в карточке. Щит поглотит следующее попадание. Лут бывает разной редкости: чем реже, тем сильнее. Ящики падают каждые 2 раунда.',
      next: true, hl: () => tCell(tUnit('b1')),
    },
    {
      text: 'Теперь атака. Враги в красной рамке — в зоне выстрела. Выбери Штурмовика и нажми на вражеского Разведчика. Совет: наведи курсор на врага — увидишь, сколько урона нанесёшь.',
      hl: () => tCell(tUnit('r1')), done: () => tut.flags.hit,
    },
    {
      text: 'Попал! Главное правило: за ход можно задействовать 2 разных юнитов, у каждого — 1 Движение и 1 Действие. Подсказка и счётчик — под полем.',
      next: true, el: 'movesBox',
    },
    {
      text: 'У многих юнитов есть способности. Выбери Медика, нажми «★ Лечить» в его карточке, а потом — на раненого Командира рядом.',
      ability: true, hl: () => (selectedId === 'b3' ? tCell(tUnit('b0')) : tCell(tUnit('b3'))), done: () => tut.flags.healed,
    },
    {
      text: 'Когда сделаешь всё, что хотел, нажми кнопку конца хода (или Enter) — ход перейдёт к сопернику. Неиспользованные действия не копятся.',
      el: 'btnEndTurn', done: () => view.round >= 2 && view.turn === 'blue',
    },
    {
      text: 'Соперник походил — здесь это мишени, они стоят на месте. В бою с другом на ход по умолчанию даётся 60 секунд, а с ботами время не ограничено. Отменить выбор — ПКМ или Esc, на телефоне — кнопка «Отмена». Кнопка «Справка» рядом открывает справочник по всем юнитам и механикам.',
      next: true, el: 'btnCodexGame',
    },
    {
      text: 'Финал! Добей вражеского Командира — используй кого хочешь. Учти: Снайпер бьёт далеко, но не может двигаться и стрелять в один ход.',
      hl: () => tCell(tUnit('r0')), done: () => !!view.winner,
    },
    {
      text: 'Победа! Ты готов к бою. Дальше: «Кампания» — 10 уровней против ИИ (и секретный 11-й), бой с ИИ, комната для игры с другом. С аккаунтом — монеты, магазин юнитов, свой отряд, рудник и награды. Всё о юнитах, предметах и механиках — в «Справочнике» (кнопка «Справка» есть и в бою).',
      final: true,
    },
  ];
  function drawGuideTo(cv, size) {
    drawSpriteTo(cv, 'guide', null, size);
  }
  function tutorStart() {
    tut.active = true; tut.step = 0; tut.flags = {}; tut.shown = -1; tut.abilityShownFor = -1; tut.gameId = state && state.gameId;
    $('tutor').classList.remove('hidden');
    drawGuideTo($('tutorAvatar'), 64);
    tutorRender();
  }
  function tutorStop() {
    tut.active = false;
    clearInterval(tut.typing);
    $('tutor').classList.add('hidden');
    document.querySelectorAll('.tutor-glow').forEach((e) => e.classList.remove('tutor-glow'));
  }
  function tutorMarkDone() { store.set(localStorage, TUT_DONE_KEY, '1'); }
  function tutorRender() {
    const st = TUT_STEPS[tut.step];
    if (!st) return;
    if (tut.shown !== tut.step) {
      tut.shown = tut.step;
      Sound.select();
      const box = $('tutor');
      box.classList.remove('pop'); void box.offsetWidth; box.classList.add('pop');
      // печать текста по буквам; клик по облачку — показать сразу
      const el = $('tutorText');
      clearInterval(tut.typing);
      let i = 0;
      el.textContent = '';
      tut.typing = setInterval(() => {
        i += 2;
        el.textContent = st.text.slice(0, i);
        if (i >= st.text.length) clearInterval(tut.typing);
      }, 16);
      $('tutorStep').textContent = st.final ? '' : `${tut.step + 1} / ${TUT_STEPS.length - 1}`;
      if (st.final) tutorMarkDone();
    }
    $('tutorNext').classList.toggle('hidden', !st.next && !st.final);
    $('tutorNext').textContent = st.final ? 'В меню' : 'Далее ▶';
    $('tutorAgain').classList.toggle('hidden', !st.final);
    $('tutorSkip').classList.toggle('hidden', !!st.final);
    document.querySelectorAll('.tutor-glow').forEach((e) => e.classList.remove('tutor-glow'));
    if (st.el && $(st.el)) {
      $(st.el).classList.add('tutor-glow');
      // на телефоне проводник закрывает низ экрана — нужную кнопку прокручиваем в центр
      if (narrowScreen()) $(st.el).scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }
  // проверка выполнения текущего шага (вызывается после событий и выбора юнита)
  function tutorTick() {
    if (!tut.active || !view) return;
    let moved = false;
    while (TUT_STEPS[tut.step] && TUT_STEPS[tut.step].done && TUT_STEPS[tut.step].done()) { tut.step++; moved = true; }
    if (view.winner && !TUT_STEPS[tut.step].final) { tut.step = TUT_STEPS.length - 1; moved = true; }
    if (moved || tut.shown !== tut.step) tutorRender();
  }
  function tutorEvent(e, u) {
    if (!tut.active) return;
    if (e.type === 'pickup') tut.flags.loot = true;
    if (e.type === 'move' && u && u.side === 'blue') tut.flags.moved = true;
    if ((e.type === 'damage' || e.type === 'shield' || e.type === 'death') && u && u.side === 'red') tut.flags.hit = true;
    if (e.type === 'heal') tut.flags.healed = true;
  }
  function drawTutor(now) {
    if (!tut.active || animating) return;
    const st = TUT_STEPS[tut.step];
    if (!st || !st.hl) return;
    const pulse = 0.5 + 0.5 * Math.sin(now / 160);
    for (const c of st.hl()) {
      frameCell(c.x, c.y, `rgba(250,204,21,${0.55 + 0.45 * pulse})`, S, 0);
      // прыгающая стрелка над клеткой
      const cx = (fx(c.x) + 0.5) * C, top = fx(c.y) * C - (4 + 3 * pulse) * S;
      ctx.fillStyle = '#facc15';
      for (let r = 0; r < 3; r++) ctx.fillRect(snap(cx - (3 - r) * S), snap(top - (3 - r) * S), (6 - 2 * r) * S, S);
      ctx.fillStyle = '#111';
      ctx.fillRect(snap(cx - 4 * S), snap(top - 4 * S), 8 * S, S);
    }
  }
  $('tutorNext').onclick = () => {
    const st = TUT_STEPS[tut.step];
    if (st && st.final) { tutorStop(); socket.emit('leaveRoom'); return; }
    if (st && st.next) { tut.step++; tutorRender(); tutorTick(); }
  };
  $('tutorAgain').onclick = () => { tutorStop(); socket.emit('rematch'); };
  $('tutorSkip').onclick = () => {
    if (!confirm('Пропустить обучение? Вернуться к нему можно кнопкой «Обучение» в меню.')) return;
    tutorMarkDone(); tutorStop(); socket.emit('leaveRoom');
  };
  $('tutorText').onclick = () => {
    const st = TUT_STEPS[tut.step];
    if (st) { clearInterval(tut.typing); $('tutorText').textContent = st.text; }
  };
  function startTutorialGame() { Sound.unlock(); $('tutorInvite').classList.add('hidden'); socket.emit('tutorial'); }
  $('btnTutorial').onclick = startTutorialGame;

  $('inviteGo').onclick = startTutorialGame;
  $('inviteNo').onclick = () => { tutorMarkDone(); $('tutorInvite').classList.add('hidden'); Sound.click(); };
  function renderTutorInvite() {
    const show = classicUI() && store.get(localStorage, TUT_DONE_KEY) !== '1';
    $('tutorInvite').classList.toggle('hidden', !show);
    if (show) drawGuideTo($('inviteAvatar'), 48);
  }

  // ---- расстановка элементов под выбранный вид интерфейса
  function applyUI() {
    const classic = classicUI();
    $('simpleCss').disabled = classic;
    const show = (el, on) => el.classList.toggle('hidden', !on);
    // меню: одни и те же кнопки в разном порядке
    const box = $('menuBox'), acts = $('menuActions'), friend = $('friendPanel'), rooms = $('openRooms');
    if (classic) {
      box.append($('btnVersion'), box.querySelector('.logo'), $('subtitle'), $('tutorInvite'), $('accountBar'), $('econBar'), $('nameField'), acts, $('menuCols'), friend, $('btnPlay'));
      acts.append($('btnRouletteBig'), $('btnEvent'), $('btnCreate'), $('mainRow'), $('joinRow'), $('btnSolo'), $('moreRow'), $('btnGames'));
      $('mainRow').append($('btnVsAI'), $('btnCampaign'));
      $('moreRow').append($('btnTutorial'), $('btnCodex'), $('btnRecords'));
      rooms.append($('onlineInfo'));
      $('menuCols').prepend(rooms);
    } else {
      box.append($('btnVersion'), box.querySelector('.logo'), $('subtitle'), $('accountBar'), $('econBar'), acts, $('onlineInfo'), $('tutorInvite'), $('menuCols'));
      acts.append($('btnRouletteBig'), $('btnPlay'), $('btnEvent'), $('mainRow'), friend, $('moreRow'), $('btnGames'));
      $('mainRow').append($('btnFriend'), $('btnCampaign'));
      $('moreRow').append($('btnTutorial'), $('btnVsAI'), $('btnCodex'), $('btnRecords'));
      friend.append($('nameField'), $('btnCreate'), $('joinRow'), $('btnSolo'), rooms);
    }
    show($('btnPlay'), !classic);
    show($('btnFriend'), !classic);
    show($('menuCols'), classic);
    if (classic) show(friend, false);
    else $('btnFriend').classList.remove('active');
    if (!classic) show(friend, false);
    $('nameLabel').textContent = classic ? 'ПОЗЫВНОЙ' : 'Твой позывной';
    $('btnCampaign').classList.toggle('big', !classic);
    $('btnVsAI').textContent = classic ? 'Против ИИ' : 'Боты';
    $('btnCodex').textContent = classic ? 'Справочник' : 'Справка';
    $('btnSolo').textContent = classic ? 'Бой на одном устройстве' : 'Вдвоём на одном экране';
    // бой
    const end = $('btnEndTurn'), cancelBtn = $('btnCancel');
    if (classic) {
      $('hudButtons').prepend(cancelBtn, $('btnCodexGame'), end);
      $('boardWrap').insertBefore($('movesBox'), $('banner'));
      $('hud').insertBefore($('lootInfo'), $('hudButtons'));
      $('logClassic').append($('log'));
      cancelBtn.className = 'btn small';
    } else {
      $('actBtns').append(cancelBtn, end);
      $('actionBar').prepend($('movesBox'));
      $('side').insertBefore($('lootInfo'), $('logSimple'));
      $('logSimple').append($('log'));
      cancelBtn.className = 'btn hidden';
    }
    end.textContent = classic ? 'Завершить ход ⏎' : 'Конец хода';
    $('lootInfo').classList.toggle('panel', !classic);
    show($('actionsWrap'), classic);
    show($('playersBox'), classic);
    show($('actionBar'), !classic);
    show($('logClassic'), classic);
    show($('logSimple'), !classic);
    $('movesBox').style.width = '';
    $('actionBar').style.width = '';
  }
  function setUI(mode) {
    if (mode === uiMode) return;
    uiMode = mode;
    store.set(localStorage, UI_KEY, mode);
    applyUI();
    if (screenNow === 'menu') { $('roomList').dataset.sig = ''; renderMenu(); refreshRooms(); }
    if (view) { renderHUD(); renderCard(); }
    if (screenNow === 'game') requestAnimationFrame(resize);
  }

  // ---- главное меню: «Играть» сразу начинает бой, комнаты спрятаны под «С другом»
  const AI_KEY = 'tlc_ai';
  const aiLevel = () => { const l = store.get(localStorage, AI_KEY); return l === 'medium' || l === 'hard' ? l : 'easy'; };
  // настройки боя с ИИ: время на ход и ящики; запоминаются и действуют и для кнопки «Играть»
  const AI_SET_KEY = 'tlc_ai_settings';
  function aiSettings() {
    let s = null;
    try { s = JSON.parse(store.get(localStorage, AI_SET_KEY) || 'null'); } catch (e) { /* ignore */ }
    const out = { turnTime: 0, loot: 'normal' };
    if (s && [30, 60, 90, 120, 0].includes(s.turnTime)) out.turnTime = s.turnTime;
    if (s && ['off', 'normal', 'more'].includes(s.loot)) out.loot = s.loot;
    return out;
  }
  function startVsAI(level) {
    Sound.unlock();
    store.set(localStorage, AI_KEY, level);
    socket.emit('vsAI', { level, settings: aiSettings() });
  }
  $('btnPlay').onclick = () => startVsAI(aiLevel());
  function showFriendPanel(open) {
    $('friendPanel').classList.toggle('hidden', !open);
    $('btnFriend').classList.toggle('active', open);
    $('btnFriend').setAttribute('aria-expanded', String(open));
    if (open) refreshRooms();
  }
  $('btnFriend').onclick = () => showFriendPanel($('friendPanel').classList.contains('hidden'));

  // ---- Новогодний ивент
  const EV_KEY = 'tlc_event_' + R.EVENT.id; // прогресс гостя на этом устройстве
  const eventDone = () => (profile ? (profile.event && profile.event.done) || 0 : Math.max(0, Math.min(R.EVENT.levels.length, Number(store.get(localStorage, EV_KEY)) || 0)));
  function startEventBattle(level) {
    Sound.unlock();
    closeModal();
    socket.emit('eventBattle', { level, guestDone: eventDone() });
  }
  function applyFestive() {
    const on = festiveOn();
    document.body.classList.toggle('festive', on);
    Sound.setFestive(on);
    if (MenuBG.setFestive) MenuBG.setFestive(on);
    $('btnEvent').classList.toggle('hidden', !R.eventActive());
    $('eventSub').textContent = profile && profile.unlocked.includes(R.EVENT.unit) ? `бои и подарки · ${R.EVENT.until}` : `новый юнит: Эльф · ${R.EVENT.until}`;
  }
  function renderEvent() {
    const E = R.EVENT, done = eventDone(), T = R.UNIT_TYPES[E.unit];
    const owned = !!(profile && profile.unlocked.includes(E.unit));
    const own = owned ? '✔ Эльф уже твой — он есть в «Отряде».'
      : profile ? `Пройди все ${E.levels.length} новогодних боя — и Эльф твой навсегда.` : `Пройди ${E.levels.length} новогодних боя с аккаунтом — и Эльф твой навсегда.`;
    const gift = !profile ? '<div class="ev-gift econ-dim">🎁 Подарок под ёлкой каждый день — для игроков с аккаунтом.</div>'
      : profile.event && profile.event.giftToday ? '<div class="ev-gift econ-dim">🎁 Сегодняшний подарок уже открыт. Завтра под ёлкой будет новый!</div>'
        : '<div class="ev-gift"><button id="btnEventGift" class="btn event-gift">🎁 Открыть подарок под ёлкой</button></div>';
    const cards = E.levels.map((L, i) => {
      const n = i + 1, open = n <= done + 1;
      const st = n <= done ? '<span class="lv-st ok">✔ пройден</span>' : open ? '<span class="lv-st go">▶ в бой</span>' : '<span class="lv-st lock">🔒</span>';
      return `<button class="lv-card ev-card${open ? '' : ' lock'}" ${open ? `data-ev="${n}"` : 'disabled'}>
        <div class="lv-num">${n}</div>
        <div class="lv-body"><div class="lv-name">${esc(L.name)} <span class="cost-tag">${R.AI_LEVELS[L.ai]}</span></div>
          <div class="lv-desc">${esc(L.desc)}</div>
          <div class="lv-enemy">${['commander'].concat(L.enemy).map((t) => `<span data-sprite="${t}" data-side="red" data-size="26"></span>`).join('')}</div>
          <div class="lv-rew">Награда за первую победу: ${L.reward} 💰${L.unit ? ' + Эльф' : ''}${profile ? '' : ' (с аккаунтом)'} · Командир врага: ${L.cmdHp} HP</div></div>
        ${st}</button>`;
    }).join('');
    $('modalBody').innerHTML = `<h2 class="modal-title">Новогодний ивент <span class="econ-dim">${E.until}</span></h2>
      <div class="ev-hero">
        <span data-sprite="${E.unit}" data-side="blue" data-size="80"></span>
        <div class="ev-hero-body">
          <div class="ev-unit">${T.name} ${rarityBadge(E.unit)} ${roleBadge(E.unit)}</div>
          <div class="shop-stats">❤${T.hp} · ход ${T.move} · урон ${T.dmg} · дальн. ${T.range} · ${T.cost} оч.</div>
          <div class="u-desc">${esc(T.desc)}</div>
          <div class="ev-own${owned ? ' ok' : ''}">${own}</div>
        </div>
      </div>
      ${gift}
      <h3>Новогодние бои</h3>
      <div class="econ-dim" style="margin-bottom:8px">В этих боях Эльф всегда в твоём отряде — можно попробовать его ещё до того, как он станет твоим.${profile ? '' : ' Гость: прогресс хранится на этом устройстве.'}</div>
      <div class="lv-list">${cards}</div>`;
    mountSprites($('modalBody'));
    for (const b of $('modalBody').querySelectorAll('[data-ev]')) b.onclick = () => startEventBattle(Number(b.dataset.ev));
    const gb = $('btnEventGift');
    if (gb) gb.onclick = () => socket.emit('eventGift', null, (r) => {
      if (!r || r.error) { toast((r && r.error) || 'Нет связи', 'err'); Sound.error(); return; }
      Sound.jingle(); Sound.pickup(2);
      toast(`🎁 Под ёлкой: +${r.coins} 💰`);
      setProfile(r.profile);
      bumpCoins();
      if (modalKind === 'event') renderEvent();
    });
  }
  $('btnEvent').onclick = () => { Sound.unlock(); openModal('event'); };

  // ---- Другие игры на этом сайте
  const GAMES = [
    { name: 'Девять жизней', href: '/games/cats/', img: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16' shape-rendering='crispEdges'%3E%3Crect x='11' y='1' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='14' y='1' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='10' y='2' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='11' y='2' width='1' height='1' fill='%23f9a8d4'/%3E%3Crect x='12' y='2' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='13' y='2' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='14' y='2' width='1' height='1' fill='%23f9a8d4'/%3E%3Crect x='15' y='2' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='0' y='3' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='1' y='3' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='2' y='3' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='10' y='3' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='11' y='3' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='12' y='3' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='13' y='3' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='14' y='3' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='15' y='3' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='0' y='4' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='1' y='4' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='2' y='4' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='10' y='4' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='11' y='4' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='12' y='4' width='1' height='1' fill='%2322c55e'/%3E%3Crect x='13' y='4' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='14' y='4' width='1' height='1' fill='%2322c55e'/%3E%3Crect x='15' y='4' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='0' y='5' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='1' y='5' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='2' y='5' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='10' y='5' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='11' y='5' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='12' y='5' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='13' y='5' width='1' height='1' fill='%23f472b6'/%3E%3Crect x='14' y='5' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='15' y='5' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='0' y='6' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='1' y='6' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='2' y='6' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='4' y='6' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='5' y='6' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='6' y='6' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='7' y='6' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='8' y='6' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='9' y='6' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='10' y='6' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='11' y='6' width='1' height='1' fill='%23fde68a'/%3E%3Crect x='12' y='6' width='1' height='1' fill='%23fde68a'/%3E%3Crect x='13' y='6' width='1' height='1' fill='%23fde68a'/%3E%3Crect x='14' y='6' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='1' y='7' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='2' y='7' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='3' y='7' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='4' y='7' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='5' y='7' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='6' y='7' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='7' y='7' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='8' y='7' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='9' y='7' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='10' y='7' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='11' y='7' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='12' y='7' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='13' y='7' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='2' y='8' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='3' y='8' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='4' y='8' width='1' height='1' fill='%23c2410c'/%3E%3Crect x='5' y='8' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='6' y='8' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='7' y='8' width='1' height='1' fill='%23c2410c'/%3E%3Crect x='8' y='8' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='9' y='8' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='10' y='8' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='11' y='8' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='12' y='8' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='13' y='8' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='3' y='9' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='4' y='9' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='5' y='9' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='6' y='9' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='7' y='9' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='8' y='9' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='9' y='9' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='10' y='9' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='11' y='9' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='12' y='9' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='13' y='9' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='3' y='10' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='4' y='10' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='5' y='10' width='1' height='1' fill='%23fde68a'/%3E%3Crect x='6' y='10' width='1' height='1' fill='%23fde68a'/%3E%3Crect x='7' y='10' width='1' height='1' fill='%23fde68a'/%3E%3Crect x='8' y='10' width='1' height='1' fill='%23fde68a'/%3E%3Crect x='9' y='10' width='1' height='1' fill='%23fde68a'/%3E%3Crect x='10' y='10' width='1' height='1' fill='%23fde68a'/%3E%3Crect x='11' y='10' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='12' y='10' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='13' y='10' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='3' y='11' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='4' y='11' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='5' y='11' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='6' y='11' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='7' y='11' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='8' y='11' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='9' y='11' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='10' y='11' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='11' y='11' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='12' y='11' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='13' y='11' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='3' y='12' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='4' y='12' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='5' y='12' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='6' y='12' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='10' y='12' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='11' y='12' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='12' y='12' width='1' height='1' fill='%23f59e0b'/%3E%3Crect x='13' y='12' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='3' y='13' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='4' y='13' width='1' height='1' fill='%23fde68a'/%3E%3Crect x='5' y='13' width='1' height='1' fill='%23fde68a'/%3E%3Crect x='6' y='13' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='10' y='13' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='11' y='13' width='1' height='1' fill='%23fde68a'/%3E%3Crect x='12' y='13' width='1' height='1' fill='%23fde68a'/%3E%3Crect x='13' y='13' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='3' y='14' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='4' y='14' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='5' y='14' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='6' y='14' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='10' y='14' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='11' y='14' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='12' y='14' width='1' height='1' fill='%230b0d12'/%3E%3Crect x='13' y='14' width='1' height='1' fill='%230b0d12'/%3E%3C/svg%3E", tag: 'Новинка',
      desc: 'Пошаговый рогалик про кота: 15 этажей заброшенного дома, 3 босса и 9 жизней на забег. Крысы, пауки, вороны и робот-пылесос.' },
  ];
  function renderGames() {
    $('modalBody').innerHTML = `<h2 class="modal-title">Другие игры</h2>
      <div class="econ-dim" style="margin-bottom:10px">Игры на этом же сайте. Открываются в этой вкладке — вернуться можно кнопкой «← Tactical Loot Chess».</div>
      <div class="games-list">${GAMES.map((g) => `<a class="game-card" href="${g.href}"><img src="${g.img}" alt=""><div class="gc-body"><div class="gc-name">${esc(g.name)}${g.tag ? ` <span class="cost-tag">${esc(g.tag)}</span>` : ''}</div>
        <div class="gc-desc">${esc(g.desc)}</div><span class="btn small primary">Играть ▶</span></div></a>`).join('')}</div>`;
  }
  $('btnGames').onclick = () => { Sound.unlock(); openModal('games'); };

  // ---- таблица рекордов (по приколу): несколько списков по 10 мест
  const BOARD_TABS = [
    ['wins', 'Победы', 'Победы над живыми игроками с аккаунтом (засчитанные матчи)', (r) => `${r.value} <small>/ ${r.losses} пораж.</small>`],
    ['campaign', 'Кампания', 'Сколько уровней кампании пройдено', (r) => `${r.value} из ${R.CAMPAIGN.length}`],
    ['coins', 'Богачи', 'Монет на счету прямо сейчас', (r) => `${r.value} 💰`],
    ['units', 'Коллекция', 'Сколько юнитов открыто', (r) => `${r.value}`],
  ];
  let boardTab = 'wins', board = null;
  function renderRecords() {
    const tab = BOARD_TABS.find((t) => t[0] === boardTab);
    const list = board && board[boardTab];
    const me = profile && profile.name;
    const medal = ['🥇', '🥈', '🥉'];
    let body;
    if (!board) body = '<p class="econ-dim">Загружаем…</p>';
    else if (board.error) body = `<p class="econ-dim">${esc(board.error)}</p>`;
    else if (!list.length) body = '<p class="econ-dim">Тут пока пусто — займите первое место!</p>';
    else body = `<ol class="board">${list.map((r, i) => `<li class="${r.name === me ? 'me' : ''}"><span class="b-place">${medal[i] || i + 1}</span><span class="b-name">${esc(r.name)}</span><span class="b-val">${tab[3](r)}</span></li>`).join('')}</ol>`;
    $('modalBody').innerHTML = `<h2 class="modal-title">Рекорды</h2>
      <div class="codex-tabs">${BOARD_TABS.map(([k, n]) => `<button class="btn small${k === boardTab ? ' primary' : ''}" data-board="${k}">${n}</button>`).join('')}</div>
      <div class="econ-dim" style="margin-bottom:8px">${tab[2]}. В таблице только игроки с аккаунтом${board && board.players ? ` (всего: ${board.players})` : ''}.</div>
      ${body}${profile ? '' : '<p class="econ-dim">Войдите в аккаунт, чтобы попасть в таблицу.</p>'}`;
    for (const b of $('modalBody').querySelectorAll('[data-board]')) b.onclick = () => { boardTab = b.dataset.board; Sound.click(); renderRecords(); };
  }
  $('btnRecords').onclick = () => {
    board = null;
    openModal('records');
    socket.emit('leaderboard', (d) => { board = d || { error: 'Нет ответа' }; if (modalKind === 'records') renderRecords(); });
  };

  // ------------------------------------------------------------ ИИ, кампания, справочник
  const CAMP_KEY = 'tlc_campaign'; // прогресс кампании гостя (на этом устройстве)
  const campaignDone = () => (profile ? profile.campaign || 0 : Math.max(0, Math.min(R.CAMPAIGN.length, Number(store.get(localStorage, CAMP_KEY)) || 0)));
  function startCampaign(level) {
    Sound.unlock();
    closeModal();
    socket.emit('campaign', { level, guestDone: campaignDone() });
  }
  function renderVsAI() {
    const lv = [
      ['easy', 'Лёгкий', 'Часто ошибается и не охотится на твоего Командира. Для знакомства с юнитами.', '#4ade80'],
      ['medium', 'Средний', 'Разумный противник: держит поддержку позади, добивает раненых, бережёт Командира.', '#facc15'],
      ['hard', 'Сложный', 'Просчитывает весь свой ход и твой ответ, бьёт в две руки, не подставляется. Его отряд дороже твоего.', '#f87171'],
    ];
    $('modalBody').innerHTML = `<h2 class="modal-title">ПРОТИВ ИИ</h2>
      <div class="econ-dim" style="margin-bottom:10px">Ты воюешь своим отрядом${profile ? '' : ' (гость — стандартным)'}, ИИ собирает случайный отряд. Монеты за бой с ИИ не начисляются — их дают уровни кампании.</div>
      <div class="room-settings ai-settings"><h3>Настройки боя</h3>${settingsRows(aiSettings(), true)}
        <div class="rs-hint">Запоминаются и действуют и для кнопки «Играть».</div></div>
      <div class="ai-levels">${lv.map(([k, n, d, c]) => `<button class="ai-card" data-ai="${k}" style="--c:${c}"><b style="color:${c}">${n}</b><span>${d}</span></button>`).join('')}</div>`;
    for (const b of $('modalBody').querySelectorAll('[data-ai]')) b.onclick = () => { closeModal(); startVsAI(b.dataset.ai); };
    for (const b of $('modalBody').querySelectorAll('[data-rs]')) b.onclick = () => {
      const s = aiSettings(), k = b.dataset.rs;
      s[k] = k === 'turnTime' ? Number(b.dataset.v) : b.dataset.v;
      store.set(localStorage, AI_SET_KEY, JSON.stringify(s));
      Sound.click();
      renderVsAI();
      if (screenNow === 'menu') renderMenu();
    };
  }
  // ---- Бой на одном устройстве: игрок собирает отряды обеим командам
  const HS_KEY = 'tlc_hotseat';
  let hs = null;
  function hsAllowed() { return R.SHOP_UNITS.concat(profile ? R.SPECIAL_UNITS.concat(R.EVENT_UNITS).filter((t) => profile.unlocked.includes(t)) : []); }
  function hsRandom() {
    const pool = R.BASIC_UNITS.concat(hsAllowed());
    for (let tries = 0; tries < 200; tries++) {
      const sq = [];
      for (let i = 0; i < 40 && sq.length < R.SQUAD_MAX; i++) {
        const t = pool[Math.floor(Math.random() * pool.length)];
        if (!R.squadError(sq.concat(t), hsAllowed())) sq.push(t);
      }
      if (sq.length >= 3) return sq;
    }
    return R.DEFAULT_SQUAD.slice();
  }
  function renderHotseat() {
    if (!hs) {
      let saved = null;
      try { saved = JSON.parse(localStorage.getItem(HS_KEY) || 'null'); } catch (e) { /* нет хранилища */ }
      const mine = profile ? profile.squad.slice() : R.DEFAULT_SQUAD.slice();
      hs = { side: 'blue', blue: (saved && saved.blue) || mine, red: (saved && saved.red) || mine.slice() };
      // юниты, которых больше нет (например, особый забрали), выкидываем
      for (const k of ['blue', 'red']) if (R.squadError(hs[k], hsAllowed())) hs[k] = R.squadError(mine, hsAllowed()) ? R.DEFAULT_SQUAD.slice() : mine.slice();
    }
    const side = hs.side, sq = hs[side];
    const errs = { blue: R.squadError(hs.blue, hsAllowed()), red: R.squadError(hs.red, hsAllowed()) };
    const cost = R.squadCost(sq);
    const tab = (k, n, c) => `<button class="hs-tab${side === k ? ' on' : ''}" data-hs-side="${k}" style="--c:${c}"><span>${n}</span><small>${R.squadCost(hs[k])}/${R.SQUAD_BUDGET} оч.${errs[k] ? ' ⚠' : ''}</small></button>`;
    const members = ['commander'].concat(sq).map((t, i) => `<div class="sq-member${i ? ' rar-frame' : ''}"${i ? rarityStyle(t) : ''}>
        <span data-sprite="${t}" data-side="${side}" data-size="48"></span><div class="sq-name">${R.UNIT_TYPES[t].name}</div>
        <div class="sq-cost">${i ? R.UNIT_TYPES[t].cost + ' оч.' : 'всегда'}</div>
        ${i ? `<button class="sq-del" data-hs-del="${i - 1}" title="Убрать">✕</button>` : ''}</div>`).join('');
    const empties = Array.from({ length: R.SQUAD_MAX - sq.length }, () => '<div class="sq-member empty">пусто</div>').join('');
    const pool = R.BASIC_UNITS.concat(hsAllowed()).sort(byRarity).map((t) => {
      const T = R.UNIT_TYPES[t];
      const can = !R.squadError(sq.concat(t), hsAllowed());
      const role = R.ROLES[T.role] || {};
      return `<button class="sq-pick rar-frame${T.special ? ' special' : ''}" data-hs-add="${t}"${rarityStyle(t)} ${can ? '' : 'disabled'} title="${esc(T.desc)}">
        <span data-sprite="${t}" data-side="${side}" data-size="40"></span><span class="sq-pname">${T.name}<br><small style="color:${role.color || '#999'}">${role.icon || ''} ${role.name || ''}</small></span><span class="cost-tag">${T.cost}</span></button>`;
    }).join('');
    const pct = Math.min(100, (cost / R.SQUAD_BUDGET) * 100);
    $('modalBody').innerHTML = `<h2 class="modal-title">БОЙ НА ОДНОМ УСТРОЙСТВЕ</h2>
      <div class="econ-dim" style="margin-bottom:10px">Соберите отряды обеим командам и играйте вдвоём за одним экраном, передавая ход. Здесь доступны все юниты магазина${profile && R.SPECIAL_UNITS.some((t) => profile.unlocked.includes(t)) ? ' и ваши особые' : ''}. Монеты и награды за этот бой не начисляются.</div>
      <div class="hs-tabs">${tab('blue', '<i class="team-sq"></i>Синие', '#3b82f6')}${tab('red', '<i class="team-sq"></i>Красные', '#ef4444')}</div>
      <div class="budget"><span>Очки отряда ${side === 'blue' ? 'Синих' : 'Красных'}: <b>${cost}</b> / ${R.SQUAD_BUDGET}</span><div class="budget-bar"><div style="width:${pct}%"></div></div></div>
      <div class="sq-members">${members}${empties}</div>
      <div class="btn-row hs-tools"><button id="hsRand" class="btn small">Случайный</button><button id="hsCopy" class="btn small">Как у ${side === 'blue' ? 'Красных' : 'Синих'}</button>${profile ? '<button id="hsMine" class="btn small">Мой отряд</button>' : ''}<button id="hsClear" class="btn small">Очистить</button></div>
      <h3>Бойцы (нажмите, чтобы добавить ${side === 'blue' ? 'синим' : 'красным'})</h3>
      <div class="sq-pool">${pool}</div>
      <div class="auth-err">${errs.blue ? 'Синие: ' + esc(errs.blue) : errs.red ? 'Красные: ' + esc(errs.red) : ''}</div>
      <div class="btn-row"><button id="hsGo" class="btn primary" ${errs.blue || errs.red ? 'disabled' : ''}>▶ В бой</button></div>`;
    mountSprites($('modalBody'));
    const save = () => { try { localStorage.setItem(HS_KEY, JSON.stringify({ blue: hs.blue, red: hs.red })); } catch (e) { /* нет хранилища */ } };
    const upd = () => { save(); renderHotseat(); };
    for (const b of $('modalBody').querySelectorAll('[data-hs-side]')) b.onclick = () => { hs.side = b.dataset.hsSide; Sound.select(); renderHotseat(); };
    for (const b of $('modalBody').querySelectorAll('[data-hs-add]')) b.onclick = () => { sq.push(b.dataset.hsAdd); Sound.select(); upd(); };
    for (const b of $('modalBody').querySelectorAll('[data-hs-del]')) b.onclick = () => { sq.splice(Number(b.dataset.hsDel), 1); Sound.unready(); upd(); };
    $('hsRand').onclick = () => { hs[side] = hsRandom(); Sound.select(); upd(); };
    $('hsCopy').onclick = () => { hs[side] = hs[side === 'blue' ? 'red' : 'blue'].slice(); Sound.select(); upd(); };
    if ($('hsMine')) $('hsMine').onclick = () => { hs[side] = profile.squad.slice(); Sound.select(); upd(); };
    $('hsClear').onclick = () => { hs[side] = []; Sound.unready(); upd(); };
    $('hsGo').onclick = () => { Sound.unlock(); save(); const d = { blue: hs.blue.slice(), red: hs.red.slice() }; closeModal(); socket.emit('solo', d); };
  }

  // ---- Версия и список изменений
  const VER_KEY = 'tlc_seen_version';
  function changelogHtml() {
    return CHANGELOG.map((c, i) => `<details class="cl-ver"${i === 0 ? ' open' : ''}>
        <summary><b class="cl-v">v${esc(c.v)}</b> ${esc(c.title)} <span class="cl-date">${esc(c.date)}</span>${i === 0 ? ' <span class="cl-now">текущая</span>' : ''}</summary>
        <ul class="codex-list">${c.items.map((t) => `<li>${esc(t)}</li>`).join('')}</ul></details>`).join('');
  }
  function renderChangelog() {
    $('modalBody').innerHTML = `<h2 class="modal-title">ЧТО НОВОГО</h2><div class="cl-list">${changelogHtml()}</div>`;
    try { localStorage.setItem(VER_KEY, GAME_VERSION); } catch (e) { /* нет хранилища */ }
    updateVersionTag();
  }
  function updateVersionTag() {
    const b = $('btnVersion');
    if (!b) return;
    let seen = null;
    try { seen = localStorage.getItem(VER_KEY); } catch (e) { /* нет хранилища */ }
    b.innerHTML = `v${esc(GAME_VERSION)}${seen !== GAME_VERSION ? '<i class="ver-dot" title="Есть новое"></i>' : ''}`;
  }
  updateVersionTag();
  $('btnVersion').onclick = () => { Sound.select(); openModal('changelog'); };

  function renderCampaign() {
    const done = campaignDone();
    const cards = R.CAMPAIGN.map((L, i) => {
      const n = i + 1;
      const open = n <= done + 1;
      const hiddenSecret = L.secret && done < R.CAMPAIGN.length - 1;
      const st = n <= done ? '<span class="lv-st ok">✔ пройден</span>' : open ? '<span class="lv-st go">▶ доступен</span>' : '<span class="lv-st lock">🔒</span>';
      if (hiddenSecret) {
        return `<div class="lv-card secret lock"><div class="lv-num">${n}</div><div class="lv-body"><div class="lv-name">???</div>
          <div class="lv-desc">Секретный уровень. Откроется после прохождения всех десяти.</div></div><span class="lv-st lock">🔒</span></div>`;
      }
      return `<button class="lv-card${L.secret ? ' secret' : ''}${open ? '' : ' lock'}" ${open ? `data-lv="${n}"` : 'disabled'}>
        <div class="lv-num">${n}</div>
        <div class="lv-body"><div class="lv-name">${esc(L.name)} <span class="cost-tag">${R.AI_LEVELS[L.ai]}</span></div>
          <div class="lv-desc">${esc(L.desc)}</div>
          <div class="lv-enemy">${['commander'].concat(L.enemy).map((t) => `<span data-sprite="${t}" data-side="red" data-size="26"${R.UNIT_TYPES[t].special && !ownsSpecial(t) ? ' data-sil="1"' : ''}></span>`).join('')}</div>
          <div class="lv-rew">Награда за первую победу: ${L.reward} 💰${profile ? '' : ' (с аккаунтом)'} · Командир врага: ${L.cmdHp} HP</div></div>
        ${st}</button>`;
    }).join('');
    $('modalBody').innerHTML = `<h2 class="modal-title">КАМПАНИЯ <span class="econ-dim">пройдено ${Math.min(done, R.CAMPAIGN.length)} из ${R.CAMPAIGN.length}</span></h2>
      <div class="econ-dim" style="margin-bottom:10px">Ты воюешь своим отрядом из «⚔ Отряда». Каждый уровень открывает следующий.${profile ? '' : ' Гость: прогресс хранится на этом устройстве.'}</div>
      <div class="lv-list">${cards}</div>`;
    mountSprites($('modalBody'));
    for (const b of $('modalBody').querySelectorAll('[data-lv]')) b.onclick = () => startCampaign(Number(b.dataset.lv));
  }

  // ---- Справочник: всё об игре в одном месте
  let codexTab = 'basics';
  // Особые (секретные) юниты в справочнике видны только тем, у кого они есть (и админу)
  const ownsSpecial = (t) => !!profile && (profile.admin || profile.unlocked.includes(t));
  function codexUnits() {
    const order = ['commander'].concat(R.BASIC_UNITS.concat(R.SHOP_UNITS).sort(byRarity), R.EVENT_UNITS, R.SPECIAL_UNITS, ['zombie', 'turret', 'barrier']);
    const legend = `<div class="econ-dim" style="margin-bottom:8px">Редкость юнита: ${R.RARITIES.map((r) => `<b style="color:${r.color}">${r.m}</b>`).join(' · ')}. Чем реже — тем дороже в магазине; Мифические выдаёт только админ.</div>`;
    return legend + order.map((t) => {
      const T = R.UNIT_TYPES[t];
      if (T.special && !ownsSpecial(t)) {
        return `<div class="shop-item rar-frame secret-unit"${rarityStyle(t)}><span data-sprite="${t}" data-size="48" data-sil="1"></span>
          <div class="shop-info"><div class="shop-name">??? ${rarityBadge(t)} <span class="cost-tag">засекречено</span></div>
          <div class="shop-stats">❤ ? · 👣 ? · ⚔ ? · 🎯 ? · только от админа</div>
          <div class="shop-desc">Секретный юнит. Его способности откроются, когда он появится в вашей коллекции.</div></div></div>`;
      }
      const where = t === 'commander' ? 'в каждом отряде' : T.special ? 'только от админа' : T.noShop ? 'появляется в бою' : T.price ? `магазин: ${T.price} 💰` : 'доступен сразу';
      return `<div class="shop-item${rarityOf(t) ? ' rar-frame' : ''}"${rarityStyle(t)}><span data-sprite="${t}" data-size="48"></span>
        <div class="shop-info"><div class="shop-name">${T.name} ${rarityBadge(t)} ${roleBadge(t)} ${T.cost ? `<span class="cost-tag">${T.cost} оч.</span>` : ''}</div>
        <div class="shop-stats">${t === 'barrier' ? `❤ ${T.hp}` : unitStatsLine(t)} · ${where}</div><div class="shop-desc">${T.desc}</div></div></div>`;
    }).join('');
  }
  function codexItems() {
    return R.ITEM_KEYS.map((k) => {
      const it = R.ITEMS[k];
      return `<div class="shop-item"><span data-sprite="i_${k}" data-size="40"></span>
        <div class="shop-info"><div class="shop-name">${it.name}${it.sniperOnly ? ' <span class="cost-tag">только Снайпер</span>' : ''}</div>
        <div class="shop-desc">${R.itemDesc({ type: k, tier: 1 })}<br><span class="econ-dim">Цифры даны для редкого уровня; чем выше редкость — тем сильнее.</span></div></div></div>`;
    }).join('') + `<div class="econ-dim" style="margin-top:8px">Редкость: ${R.RARITIES.map((r) => `<b style="color:${r.color}">${r.m}</b>`).join(' · ')}. Удача команды (🍀) и долгий матч повышают шанс редкого лута.</div>`;
  }
  const CODEX_TEXT = {
    basics: `<ul class="codex-list">
      <li><b>Цель</b> — уничтожить вражеского Командира. Своего береги: его гибель — поражение.</li>
      <li><b>Ход</b>: можно задействовать <b>2 разных юнитов</b>, у каждого — <b>1 Движение</b> и <b>1 Действие</b> (атака, способность или предмет). Счётчик — под полем.</li>
      <li><b>Голубые клетки</b> — куда пойти, <b>красные рамки</b> — кого можно атаковать, <b>оранжевые</b> — таран Слоника. Наведи курсор на врага — увидишь урон.</li>
      <li><b>Стены и Преграды</b> закрывают движение и линию огня. Гранаты летят навесом.</li>
      <li><b>Ящики</b> с лутом падают каждые 2 раунда (позже — чаще). Наступи на ящик — получишь предмет.</li>
      <li><b>Подарки Эльфа</b>: свой подарок — ящик с лутом (или сразу в руки союзнику). Враг видит его как обычный ящик, а внутри одно из проклятий: <b>горение</b> (−1 HP в конце своего хода, 3 хода, Медик тушит), <b>яд</b>, <b>заморозка</b> на 2 хода или <b>удар током</b> (2 урона открывшему и по 1 — до трёх его соседей по цепочке).</li>
      <li><b>Одновременные ходы</b> (настройка комнаты): оба игрока планируют ход в одно время. Потом действия выполняются по очереди — 1-е действие одного, 1-е другого и так далее; кто начинает, меняется каждый раунд. Если клетку уже заняли или цель ушла, действие срывается.</li>
      <li><b>Таймер</b> хода в бою с другом — 60 секунд (в комнате можно выбрать от 30 секунд до «без лимита»). Не успел — ход переходит сопернику. С ботами — по умолчанию без лимита (меняется в окне «Боты»), в кампании время не ограничено.</li>
      <li><b>Управление</b>: ЛКМ — выбрать/ходить/атаковать, ПКМ или Esc — отмена, Enter — конец хода, Tab — следующий юнит, M — звук. На телефоне — касание и кнопка «Отмена».</li>
      <li><b>Роли</b>: ${Object.values(R.ROLES).map((r) => `<span style="color:${r.color}">${r.icon} ${r.name}</span>`).join(' · ')}.</li></ul>`,
    mech: `<ul class="codex-list">
      <li><b>☠ Яд</b> (Дротист): каждое попадание +1 стак (до 3), срок 2 хода. В конце своего хода цель теряет 1 HP за стак, щит не спасает. Командир теряет не больше 1 HP за ход. Медик снимает 1 стак за лечение, Нано-аптечка — весь яд.</li>
      <li><b>❄ Заморозка</b> (Ледяной маг): замороженный не может двигаться, но стрелять может.</li>
      <li><b>👁 Невидимость</b> (Диверсант): враг не видит его, пока он не атакует или не окажется вплотную. Следопыт чует в радиусе 2. Удар в спину убивает мгновенно (кроме Командира и Следопыта).</li>
      <li><b>💣 Мины</b> скрыты от врага. Наступивший получает урон и контузию (−1 к ходу). Сапёр видит вражеские мины в радиусе 2 и обезвреживает их, наступив.</li>
      <li><b>💀 Зомби</b> (Некромант): ходят сами, живут 3 хода, у команды не больше 3. Гибель Некроманта — зомби рассыпаются.</li>
      <li><b>✨ Воскрешение</b> (Парамедик): надгробия видны, только если у команды есть Парамедик с запасом воскрешений.</li>
      <li><b>🧱 Преграда</b> (Защитник): 4 HP, сквозь неё нельзя ни пройти, ни выстрелить.</li>
      <li><b>🛡 Аура Щитоносца</b>: союзники вокруг получают на 1 урона меньше.</li>
      <li><b>💉 Ингибиторы</b> из ящиков навсегда (до конца матча) усиливают юнита.</li>
      <li><b>🚀 Джетпак</b>: прыжок сквозь стены; после прыжка можно пройти ещё, но на 1 клетку меньше.</li></ul>`,
    modes: `<ul class="codex-list">
      <li><b>▶ Комната</b> — бой с другом: создай комнату и отправь ссылку или код. Монеты за победу (+100, серия даёт бонус), за поражение −15%.</li>
      <li><b>🤖 Против ИИ</b> — три уровня сложности, без монет.</li>
      <li><b>👥 Бой на одном устройстве</b> — соберите отряды обеим командам (доступны все юниты магазина и ваши особые) и играйте вдвоём за одним экраном. Без монет.</li>
      <li><b>🗺 Кампания</b> — 10 уровней и секретный 11-й. За первую победу на уровне — монеты (с аккаунтом).</li>
      <li><b>🎓 Обучение</b> — короткий урок с Клодом, можно перепройти.</li>
      <li><b>Аккаунт</b>: 🛒 магазин (открыть юнитов), ⚔ отряд (до 5 бойцов на 12 очков, одинаковых — не больше 2), ⛏ рудник (монеты каждый час, до 8 часов), 🎁 ежедневная награда (7 дней подряд — случайный закрытый юнит: чем он реже, тем меньше шанс), 🔑 смена пароля.</li></ul>`,
  };
  function renderCodex() {
    const tabs = [['basics', 'Основы'], ['units', 'Юниты'], ['items', 'Предметы'], ['mech', 'Механики'], ['modes', 'Режимы и аккаунт'], ['news', `Обновления v${GAME_VERSION}`]];
    let body = codexTab === 'units' ? codexUnits() : codexTab === 'items' ? codexItems() : codexTab === 'news' ? `<div class="cl-list">${changelogHtml()}</div>` : CODEX_TEXT[codexTab];
    if (!ownsSpecial('icemage')) body = body.replace('(Ледяной маг)', '(секретный юнит)');
    if (!ownsSpecial('elephant')) body = body.replace('таран Слоника', 'таран секретного юнита');
    $('modalBody').innerHTML = `<h2 class="modal-title">СПРАВОЧНИК</h2>
      <div class="codex-tabs">${tabs.map(([k, n]) => `<button class="btn small${k === codexTab ? ' primary' : ''}" data-tab="${k}">${n}</button>`).join('')}</div>
      <div class="codex-body ${codexTab === 'units' || codexTab === 'items' ? 'shop-list' : ''}">${body}</div>`;
    mountSprites($('modalBody'));
    for (const b of $('modalBody').querySelectorAll('[data-tab]')) b.onclick = () => { codexTab = b.dataset.tab; Sound.click(); renderCodex(); };
  }
  $('btnVsAI').onclick = () => openModal('vsai');
  $('btnCampaign').onclick = () => openModal('campaign');
  $('btnCodex').onclick = () => openModal('codex');
  $('btnCodexGame').onclick = () => openModal('codex');
  $('btnNextLevel').onclick = () => {
    const ev = state && state.ai && state.ai.event;
    if (ev) return startEventBattle(ev + 1);
    const lv = state && state.ai && state.ai.campaign; if (lv) startCampaign(lv + 1);
  };

  // ------------------------------------------------------------ очередь событий → анимации
  function enqueue(msg) {
    const s = msg.state;
    if (!s) return;
    if (!view || s.gameId !== gameId) {
      const isNew = true;
      queue.length = 0;
      gameId = s.gameId;
      state = s;
      view = clone(s);
      anims.clear();
      selectedId = null; mode = 'normal';
      overShownFor = s.phase === 'over' ? s.gameId : null;
      overHidden = false;
      onSynced();
      if (isNew && s.phase === 'game' && s.turnNo === 1 && s.activated.length === 0) {
        if (s.countdownMs != null ? s.countdownMs > 300 : s.turnLeftMs > R.TURN_SECONDS * 1000 + 2500) startCountdown();
        else { showBanner('БОЙ НАЧАЛСЯ!', 'neutral'); Sound.turn(); }
      }
      return;
    }
    queue.push(msg);
    if (!animating) runQueue();
  }

  async function runQueue() {
    animating = true;
    renderHUD();
    while (queue.length) {
      const msg = queue.shift();
      state = msg.state;
      deadline = nowMs() + (state.turnLeftMs || 0);
      const fast = queue.length > 2 || document.hidden;
      setPending(false);
      if (!fast) {
        for (const e of msg.events || []) {
          try { await playEvent(e); } catch (err) { console.error(err); }
        }
      }
      view = clone(msg.state);
      anims.clear();
      onSynced();
    }
    animating = false;
    renderHUD();
    renderCard();
  }

  let noMovesFlash = null;
  function markUsed(u, kind) {
    if (!view || u.side !== view.turn || R.UNIT_TYPES[u.type].auto) return; // зомби не тратят активации
    if (!view.activated.includes(u.id)) view.activated.push(u.id);
    if (kind === 'move') u.moved = true;
    else { u.acted = true; if (kind === 'attack') u.attacked = true; }
    renderHUD();
  }

  // ---- окошко «Осталось ходов» под доской
  // одновременные ходы: что показать, пока свой ход уже отправлен
  function simWait() {
    const sim = state && state.simul;
    if (!sim) return null;
    if (sim.resolving) return 'Ходы выполняются…';
    if (sim.you) return 'Ход отправлен — ждём соперника…';
    return null;
  }
  let oppReadyRound = null;
  function movesLeft() {
    const own = view.units.filter((u) => u.alive && u.side === view.turn && !R.UNIT_TYPES[u.type].static && !R.UNIT_TYPES[u.type].auto);
    let n = 0;
    const slots = [];
    for (let i = 0; i < 2; i++) {
      const id = view.activated[i];
      if (id) {
        const u = vUnit(id);
        const mv = !!(u && u.alive && R.canMove(view, u));
        const ac = !!(u && u.alive && R.canAct(view, u));
        n += mv + ac;
        slots.push({ u, mv, ac });
      } else {
        const free = own.filter((u) => !view.activated.includes(u.id)).length - slots.filter((s) => !s.u).length;
        if (free > 0) { n += 2; slots.push({ u: null, mv: true, ac: true }); }
        else slots.push({ u: null, mv: false, ac: false, none: true });
      }
    }
    return { n, slots };
  }
  function renderMovesClassic() {
    const box = $('movesBox');
    if (!box || !view) return;
    const side = actingSide();
    let cls = 'moves-box', html;
    const noMoves = (sub) => { cls += ' empty'; return `<div class="mv-big">ХОДОВ НЕТ</div><div class="mv-sub">${sub}</div>`; };
    if (view.winner) {
      html = '<div class="mv-big mv-over">ИГРА ОКОНЧЕНА</div>';
    } else if (noMovesFlash) {
      html = noMoves(`Ход переходит к ${{ blue: "Синим", red: "Красным" }[R.other(noMovesFlash)]}…`);
    } else if (!side) {
      html = noMoves(simWait() || (view.you ? 'Сейчас ходит соперник — ждите своей очереди' : `Ходят ${SIDE_RU[view.turn].toLowerCase()}`));
    } else {
      const { n, slots } = movesLeft();
      if (n === 0) {
        html = noMoves('Нажмите «Завершить ход» или Enter');
      } else {
        const cells = slots.map((s, i) => {
          const name = s.none ? 'нет юнитов' : s.u ? R.UNIT_TYPES[s.u.type].name : 'любой юнит';
          return `<div class="mv-slot${s.u ? ' used' : ''}"><div class="mv-name">Юнит ${i + 1}: ${name}</div>` +
            `<span class="mv-cell ${s.mv ? 'ok' : 'no'}">ДВИЖЕНИЕ</span><span class="mv-cell ${s.ac ? 'ok' : 'no'}">ДЕЙСТВИЕ</span></div>`;
        }).join('');
        html = `<div class="mv-head"><span class="mv-label">ОСТАЛОСЬ ХОДОВ</span><span class="mv-count">${n}</span><span class="mv-of">из 4</span></div><div class="mv-slots">${cells}</div>`;
        if (n === 1 || n === 2) cls += ' low';
      }
    }
    box.className = cls + ' ' + view.turn + (tut.active && TUT_STEPS[tut.step] && TUT_STEPS[tut.step].el === 'movesBox' ? ' tutor-glow' : '');
    box.innerHTML = html;
  }

  // ходы кончились — кнопка конца хода мигает, чтобы было видно, куда нажимать
  // ход почти исчерпан: новых юнитов задействовать нельзя, а ударить или применить что-то уже некому — осталось разве что походить.
  // Когда нельзя и походить, сервер завершает ход сам (R.shouldAutoEnd)
  function turnDone() {
    const side = view.turn;
    const own = view.units.filter((u) => u.alive && u.side === side && !R.UNIT_TYPES[u.type].static && !R.UNIT_TYPES[u.type].auto);
    const canStartNew = view.activated.length < 2 && own.some((u) => !view.activated.includes(u.id));
    if (canStartNew) return false;
    return own.filter((u) => view.activated.includes(u.id)).every((u) => !R.hasUsefulAct(view, u));
  }
  function endTurnHint() {
    const on = !!(view && !view.winner && canInput() && turnDone());
    $('btnEndTurn').classList.toggle('end-glow', on);
  }
  // что делать прямо сейчас — одной фразой
  function moveHint() {
    const su = selUnit();
    const side = actingSide();
    if (mode === 'ability') return 'Выбери цель способности (зелёные клетки)';
    if (mode === 'jetpack') return 'Выбери, куда лететь';
    if (mode === 'mine') return 'Выбери клетку для мины';
    if (mode === 'shotgun') return 'Выбери врага для дробовика';
    if (!su) return view.activated.length ? 'Выбери юнита или заверши ход' : 'Нажми на своего юнита';
    if (su.side !== side) return 'Это враг. Нажми на своего юнита';
    const T = R.UNIT_TYPES[su.type];
    if (T.static || T.auto) return 'Он действует сам в конце хода';
    if (!R.canUseUnit(view, su)) return 'За ход — только 2 юнита';
    const mv = R.canMove(view, su) && R.moveCells(view, su).length > 0;
    const hit = R.canShoot(view, su) && R.targets(view, su, 'normal').length > 0;
    const star = T.ability && R.canAct(view, su) && R.abilityTargets(view, su).length > 0;
    if (mv && hit) return 'Голубая клетка — идти, красная рамка — бить';
    if (mv && star) return 'Голубая клетка — идти, ★ в карточке — способность';
    if (hit) return 'Бей врага в красной рамке';
    if (mv) return 'Нажми на голубую клетку, чтобы пойти';
    if (star) return 'Нажми ★ в карточке — это способность';
    return 'Этот юнит закончил — выбери другого';
  }
  function renderMoves() {
    const box = $('movesBox');
    if (!box || !view) return;
    if (classicUI()) { renderMovesClassic(); return endTurnHint(); }
    const side = actingSide();
    let cls = 'moves-box', html;
    const line = (hint, sub) => `<div class="mv-hint">${hint}</div>${sub ? `<div class="mv-sub">${sub}</div>` : ''}`;
    if (view.winner) {
      html = line('Игра окончена');
    } else if (noMovesFlash) {
      cls += ' empty';
      html = line(`Ход переходит к ${{ blue: 'Синим', red: 'Красным' }[R.other(noMovesFlash)]}…`);
    } else if (!side) {
      html = line(simWait() || (view.you ? 'Ход соперника…' : `Ходят ${SIDE_RU[view.turn].toLowerCase()}`));
    } else {
      const { n, slots } = movesLeft();
      if (n === 0) {
        cls += ' empty';
        html = line('Нажми «Конец хода»');
      } else if (turnDone() && !selUnit()) {
        html = line('Можно ещё походить или нажать «Конец хода»');
      } else {
        const pips = slots.map((s, i) => `<span class="mv-unit" title="Юнит ${i + 1}: движение и действие">${i + 1}` +
          `<i class="${s.mv ? 'ok' : ''}"></i><i class="${s.ac ? 'ok act' : ''}"></i></span>`).join('');
        html = line(moveHint(), `${pips}<span>ходов: ${n}</span>`);
      }
    }
    const sel = selUnit();
    $('btnCancel').classList.toggle('hidden', !(side && (sel || mode !== 'normal')));
    box.className = cls + ' ' + view.turn + (tut.active && TUT_STEPS[tut.step] && TUT_STEPS[tut.step].el === 'movesBox' ? ' tutor-glow' : '');
    box.innerHTML = html;
    endTurnHint();
  }

  function cellCenter(x, y) { return { x: (fx(x) + 0.5) * C, y: (fx(y) + 0.5) * C }; }

  async function playEvent(e) {
    const u = e.unitId ? vUnit(e.unitId) : null;
    tutorEvent(e, u);
    switch (e.type) {
      case 'move': {
        if (!u) return;
        markUsed(u, 'move');
        const stepMs = 115;
        const dur = (e.path.length - 1) * stepMs;
        anims.set(u.id, { type: 'path', path: e.path, t0: nowMs(), dur });
        for (let i = 0; i < e.path.length - 1; i++) setTimeout(() => Sound.step(), i * stepMs + 40);
        await wait(dur);
        const last = e.path[e.path.length - 1];
        u.x = last[0]; u.y = last[1];
        anims.delete(u.id);
        return;
      }
      case 'jetpack': {
        if (!u) return;
        u.item = e.item || null;
        markUsed(u, 'move');
        anims.set(u.id, { type: 'jet', from: e.from, to: e.to, t0: nowMs(), dur: 520 });
        Sound.jet();
        burst(cellCenter(e.from.x, e.from.y), 14, ['#f97316', '#facc15', '#9ca3af'], 2.2);
        await wait(520);
        u.x = e.to.x; u.y = e.to.y;
        anims.delete(u.id);
        burst(cellCenter(e.to.x, e.to.y), 16, ['#9ca3af', '#6b7280', '#f97316'], 2);
        shake = Math.max(shake, 2);
        return;
      }
      case 'knockback': {
        if (!u) return;
        anims.set(u.id, { type: 'slide', from: e.from, to: e.to, t0: nowMs(), dur: 170 });
        await wait(170);
        u.x = e.to.x; u.y = e.to.y;
        anims.delete(u.id);
        return;
      }
      case 'shot': {
        if (u && e.kind === 'shotgun') u.item = e.item || null;
        if (u) markUsed(u, 'attack');
        const dur = addProjectile(e.from, e.to, e.kind, e.side);
        if (e.kind === 'grenade') { Sound.jet(); setTimeout(() => Sound.explosion(false), dur - 30); }
        else Sound.shot(e.kind);
        burst(cellCenter(e.from.x, e.from.y), 5, ['#fff', '#facc15'], 1.2);
        await wait(dur);
        return;
      }
      case 'damage': {
        if (!u) return;
        u.hp = e.hp;
        flashes.set(u.id, nowMs() + 140);
        addFloat(`-${e.amount}`, u.x, u.y, '#ff5a5a');
        burst(cellCenter(u.x, u.y), 10, ['#ef4444', '#fca5a5', '#fff'], 1.8);
        shake = Math.max(shake, 2.5);
        Sound.hit();
        await wait(170);
        return;
      }
      case 'shield': {
        if (!u) return;
        u.item = e.item || null;
        if (e.hp != null) u.hp = e.hp;
        addFloat(e.heal ? `БЛОК! +${e.heal}` : 'БЛОК!', u.x, u.y, '#22d3ee');
        ring(cellCenter(u.x, u.y), '#22d3ee');
        Sound.shield();
        await wait(260);
        return;
      }
      case 'heal': {
        if (!u) return;
        u.hp = e.hp;
        if (e.maxHp) u.maxHp = e.maxHp;
        if (e.stacks != null) { u.poisonStacks = e.stacks; u.poisoned = e.poisoned; }
        if (e.burning === 0) u.burning = 0;
        if (e.grow) addFloat(`+${e.grow} МАКС. HP`, u.x, u.y, '#c084fc');
        else if (e.cured) addFloat('ЯД СНЯТ', u.x, u.y, '#84cc16');
        else if (e.stacks) addFloat(`ЯД ×${e.stacks}`, u.x, u.y, '#84cc16');
        else addFloat(`+${e.amount}`, u.x, u.y, '#4ade80');
        burst(cellCenter(u.x, u.y), 12, ['#4ade80', '#bbf7d0'], 1.2, -1);
        Sound.heal();
        await wait(260);
        return;
      }
      case 'death': {
        if (u) { u.alive = false; u.diedRound = view.round; }
        if (e.crumble) {
          burst(cellCenter(e.x, e.y), 22, ['#6b7280', '#9ca3af', '#4ade80', '#374151'], 1.6, -1);
          addFloat('прах', e.x, e.y, '#9ca3af');
          Sound.crumble();
          await wait(120);
          return;
        }
        booms.push({ x: e.x, y: e.y, t0: nowMs(), big: true });
        burst(cellCenter(e.x, e.y), 34, ['#f97316', '#facc15', '#ef4444', '#4b5563', '#111'], 3.4);
        shake = Math.max(shake, 6);
        Sound.explosion(true);
        await wait(380);
        return;
      }
      case 'explosion': {
        booms.push({ x: e.x, y: e.y, t0: nowMs(), big: !!e.big });
        burst(cellCenter(e.x, e.y), e.big ? 30 : 16, ['#f97316', '#facc15', '#fff', '#6b7280'], e.big ? 3.2 : 2.2);
        shake = Math.max(shake, e.big ? 7 : 4);
        if (e.big) Sound.explosion(true);
        await wait(e.big ? 260 : 90);
        return;
      }
      case 'minetrigger': {
        view.mines = view.mines.filter((m) => !(m.x === e.x && m.y === e.y));
        addFloat('МИНА!', e.x, e.y, '#c4b5fd');
        await wait(60);
        return;
      }
      case 'pickup': {
        view.crates = view.crates.filter((c) => !(c.x === e.x && c.y === e.y));
        if (u && !R.ITEMS[e.item.type].instant) u.item = e.item;
        const rar = R.RARITIES[e.item.tier || 0];
        addFloat(R.ITEMS[e.item.type].name, e.x, e.y, rar.color, e.item.tier === 4);
        burst(cellCenter(e.x, e.y), 14 + e.item.tier * 8, [rar.color, '#fde68a', '#fff'], 1.6 + e.item.tier * 0.4, -1);
        if (e.item.tier >= 3) {
          showBanner(`${R.RARITIES[e.item.tier].m.toUpperCase()} ЛУТ!`, 'rar' + e.item.tier);
          ring(cellCenter(e.x, e.y), rar.color);
          shake = Math.max(shake, 3);
          Sound.legendary(e.item.tier === 4);
        } else Sound.pickup(e.item.tier);
        await wait(e.item.tier >= 3 ? 650 : 300);
        return;
      }
      case 'luck': {
        if (view.luck) view.luck[e.side] = e.luck;
        if (e.expired) { if (view.luckBuff) view.luckBuff[e.side] = null; renderHUD(); return; }
        if (u) addFloat(`+${e.amount} УДАЧА`, u.x, u.y, '#4ade80');
        if (u) burst(cellCenter(u.x, u.y), 18, ['#4ade80', '#86efac', '#facc15'], 1.4, -1);
        renderHUD();
        await wait(250);
        return;
      }
      case 'spawn': {
        view.units.push(clone(e.unit));
        if (e.kind === 'zombie') {
          burst(cellCenter(e.unit.x, e.unit.y), 16, ['#4ade80', '#15803d', '#374151', '#a16207'], 1.8, -1);
          await wait(160);
          return;
        }
        burst(cellCenter(e.unit.x, e.unit.y), 14, ['#facc15', '#9ca3af', '#fff'], 1.6);
        Sound.crate();
        await wait(250);
        return;
      }
      case 'raise': {
        if (u) {
          addFloat('ВОССТАНЬТЕ!', u.x, u.y, '#a78bfa', true);
          ring(cellCenter(u.x, u.y), '#7c3aed');
        }
        shake = Math.max(shake, 3);
        Sound.raise();
        await wait(350);
        return;
      }
      case 'revive': {
        let r = u;
        if (!r) { r = clone(e.unit); view.units.push(r); }
        Object.assign(r, e.unit);
        addFloat('ВОСКРЕШЁН!', e.x, e.y, '#fde68a', true);
        ring(cellCenter(e.x, e.y), '#fde68a');
        burst(cellCenter(e.x, e.y), 24, ['#fde68a', '#fff', '#facc15'], 1.6, -1);
        Sound.revive();
        await wait(450);
        return;
      }
      case 'poison': {
        if (!u) return;
        u.poisoned = e.turns;
        u.poisonStacks = e.stacks || 1;
        addFloat(u.poisonStacks > 1 ? `ЯД ×${u.poisonStacks}` : 'ОТРАВЛЕН!', u.x, u.y, '#84cc16');
        burst(cellCenter(u.x, u.y), 12, ['#84cc16', '#4d7c0f', '#d9f99d'], 1.2, -1);
        Sound.poison();
        await wait(200);
        return;
      }
      case 'poisontick': {
        if (!u) return;
        u.poisoned = e.left;
        u.poisonStacks = e.stacks || 0;
        if (e.dmg > 1) addFloat(`ЯД -${e.dmg}`, u.x, u.y, '#84cc16');
        burst(cellCenter(u.x, u.y), 8, ['#84cc16', '#d9f99d'], 1, -1);
        return;
      }
      case 'boost': {
        if (!u) return;
        u.boost = e.amount;
        addFloat(`+${e.amount} ХОД`, u.x, u.y, '#22d3ee');
        ring(cellCenter(u.x, u.y), '#22d3ee');
        Sound.turn();
        await wait(250);
        return;
      }
      case 'buff': {
        if (!u) return;
        u.buffs = e.buffs;
        const txt = { dmg: '+УРОН', range: '+ДАЛЬНОСТЬ', move: '+ХОД', steady: 'СТАБИЛИЗАЦИЯ' }[e.kind];
        addFloat(txt, u.x, u.y, '#f472b6');
        burst(cellCenter(u.x, u.y), 16, ['#f472b6', '#fbcfe8', '#fff'], 1.4, -1);
        await wait(250);
        return;
      }
      case 'backstab': {
        if (u) {
          addFloat('УДАР В СПИНУ!', u.x, u.y, '#c084fc', true);
          burst(cellCenter(u.x, u.y), 22, ['#c084fc', '#1f2937', '#fff'], 2.2);
        }
        shake = Math.max(shake, 5);
        Sound.shotgun();
        await wait(220);
        return;
      }
      case 'trumpet': {
        if (!u) return;
        addFloat('ТРУ-У-У!', u.x, u.y, '#4ade80', true);
        ring(cellCenter(u.x, u.y), '#4ade80');
        burst(cellCenter(u.x, u.y), 18, ['#4ade80', '#15803d', '#bbf7d0'], 2);
        shake = Math.max(shake, 4);
        Sound.trumpet();
        await wait(350);
        return;
      }
      case 'wallbreak': {
        view.walls = view.walls.filter((w) => !(w.x === e.x && w.y === e.y));
        booms.push({ x: e.x, y: e.y, t0: nowMs(), big: false });
        burst(cellCenter(e.x, e.y), 26, ['#9ca3af', '#6b7280', '#facc15', '#374151'], 2.6);
        addFloat('ХРЯСЬ!', e.x, e.y, '#facc15');
        shake = Math.max(shake, 6);
        Sound.explosion(false);
        await wait(200);
        return;
      }
      case 'ram': {
        if (u) addFloat('ТАРАН!', u.x, u.y, '#fb923c');
        shake = Math.max(shake, 4);
        Sound.hit();
        await wait(120);
        return;
      }
      case 'detected': {
        addFloat('ОБНАРУЖЕН!', e.x, e.y, '#22d3ee', true);
        ring(cellCenter(e.x, e.y), '#22d3ee');
        Sound.mine();
        await wait(300);
        return;
      }
      case 'freeze': {
        if (!u) return;
        u.frozen = e.turns;
        addFloat('ЗАМОРОЖЕН!', u.x, u.y, '#a5f3fc', true);
        ring(cellCenter(u.x, u.y), '#a5f3fc');
        burst(cellCenter(u.x, u.y), 22, ['#a5f3fc', '#e0f2fe', '#fff', '#67e8f9'], 1.8);
        Sound.freeze();
        await wait(450);
        return;
      }
      case 'thaw': {
        if (!u) return;
        u.frozen = 0;
        addFloat('оттаял', u.x, u.y, '#67e8f9');
        Sound.thaw();
        return;
      }
      case 'defuse': {
        view.mines = view.mines.filter((m) => !(m.x === e.x && m.y === e.y));
        addFloat('ОБЕЗВРЕЖЕНА', e.x, e.y, '#facc15');
        Sound.mine();
        await wait(200);
        return;
      }
      case 'aura': {
        if (u) addFloat('ЩИТ −1', u.x, u.y, '#93c5fd');
        return;
      }
      case 'itemchange': {
        if (u) u.item = e.item || null;
        return;
      }
      case 'gift': {
        // эльф бросает подарок: дугой в руки союзнику или на клетку
        if (u) markUsed(u, 'ability');
        const dur = addProjectile(e.from, e.to, 'gift', e.side);
        Sound.jingle();
        await wait(dur);
        if (!e.direct && e.id) view.crates.push({ id: e.id, x: e.to.x, y: e.to.y, gift: e.side });
        burst(cellCenter(e.to.x, e.to.y), 16, ['#fff', '#facc15', TEAM_COL[e.side] || '#fff'], 1.4, -1);
        return;
      }
      case 'giftopen': {
        view.crates = view.crates.filter((c) => !(c.x === e.x && c.y === e.y));
        addFloat('СЮРПРИЗ!', e.x, e.y, '#f472b6', true);
        burst(cellCenter(e.x, e.y), 28, ['#ef4444', '#22c55e', '#facc15', '#fff'], 2.2, -1);
        shake = Math.max(shake, 2);
        Sound.jingle();
        await wait(350);
        return;
      }
      case 'burn': {
        if (!u) return;
        u.burning = e.turns;
        addFloat('ГОРИТ!', u.x, u.y, '#fb923c');
        burst(cellCenter(u.x, u.y), 18, ['#fde047', '#fb923c', '#ef4444'], 1.6, -1);
        Sound.fire();
        await wait(300);
        return;
      }
      case 'burntick': {
        if (!u) return;
        u.burning = e.left;
        burst(cellCenter(u.x, u.y), 10, ['#fde047', '#fb923c', '#ef4444'], 1.1, -1);
        Sound.fire();
        return;
      }
      case 'shock': {
        const pts = (e.chain || []).map((c) => cellCenter(c.x, c.y));
        bolts.push({ pts, t0: nowMs(), dur: 420 });
        for (const p of pts) burst(p, 10, ['#fef08a', '#60a5fa', '#fff'], 1.6);
        if (u) addFloat('ТОК!', u.x, u.y, '#fde047');
        shake = Math.max(shake, 3);
        Sound.zap();
        await wait(380);
        return;
      }
      case 'crate': {
        view.crates.push({ id: e.id, x: e.x, y: e.y });
        crateDrops.set(e.id, nowMs());
        if (e.bonus) { addFloat('ДВОЙНОЙ ДРОП!', e.x, e.y, '#facc15'); Sound.pickup(2); } else Sound.crate();
        await wait(220);
        burst(cellCenter(e.x, e.y), 10, ['#9ca3af', '#facc15'], 1.4);
        return;
      }
      case 'mineplaced': {
        if (u) { u.item = e.item || null; markUsed(u, 'act'); }
        view.mines.push({ id: 'tmp', x: e.x, y: e.y, side: e.side });
        Sound.mine();
        await wait(200);
        return;
      }
      case 'turn': {
        // показываем «ХОДОВ НЕТ» перед передачей хода, чтобы было видно, что ходы кончились
        noMovesFlash = view.turn;
        renderMoves();
        await wait(900);
        noMovesFlash = null;
        view.turn = e.turn;
        view.activated = [];
        for (const x of view.units) { x.moved = false; x.acted = false; x.attacked = false; }
        selectedId = null; mode = 'normal';
        const mine = view.you === 'both' || view.you === e.turn;
        showBanner(view.you === 'both' ? `ХОД ${SIDE_GEN[e.turn]}` : (mine ? 'ВАШ ХОД' : `ХОД ${SIDE_GEN[e.turn]}`), e.turn);
        if (mine) Sound.turn();
        renderHUD();
        await wait(350);
        return;
      }
      case 'simround': {
        view.turn = view.you === 'blue' || view.you === 'red' ? view.you : 'blue';
        view.round = e.round;
        view.activated = [];
        for (const x of view.units) { x.moved = false; x.acted = false; x.attacked = false; }
        selectedId = null; mode = 'normal';
        showBanner(`РАУНД ${e.round}: ВАШ ХОД`, view.turn);
        Sound.turn();
        await wait(500);
        break;
      }
      case 'gameover':
        await wait(400);
        return;
      default:
    }
  }

  // ------------------------------------------------------------ эффекты
  function addProjectile(from, to, kind, side) {
    const d = Math.hypot(to.x - from.x, to.y - from.y);
    const DUR = {
      sniper: 110, shotgun: 130, grenade: 380, punch: 150,
      bolt: 90 + d * 40, burst: 220 + d * 40, dart: 120 + d * 45, syringe: 140 + d * 45,
      ice: 130 + d * 45, frost: 280 + d * 40, poison: 130 + d * 45, skull: 220 + d * 50, claw: 170,
      knife: 160 + d * 50, sword: 170, bone: 200 + d * 55, shield: 180 + d * 55, wave: 260 + d * 60, snow: 170 + d * 45, gift: 460,
    };
    const dur = Math.round(DUR[kind] != null ? DUR[kind] : 80 + d * 45);
    projectiles.push({ from, to, kind, side, t0: nowMs(), dur });
    return dur;
  }
  function burst(p, n, colors, speed, gravSign) {
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      const v = (0.4 + Math.random()) * speed * S * 30;
      particles.push({
        x: p.x, y: p.y, vx: Math.cos(a) * v, vy: Math.sin(a) * v - (gravSign === -1 ? S * 40 : 0),
        g: gravSign === -1 ? -S * 10 : S * 120, life: 0, max: 0.35 + Math.random() * 0.5,
        color: colors[(Math.random() * colors.length) | 0], size: Math.random() < 0.3 ? 2 : 1,
      });
    }
  }
  function ring(p, color) {
    for (let i = 0; i < 20; i++) {
      const a = (i / 20) * Math.PI * 2;
      particles.push({ x: p.x, y: p.y, vx: Math.cos(a) * S * 45, vy: Math.sin(a) * S * 45, g: 0, life: 0, max: 0.4, color, size: 1 });
    }
  }
  function addFloat(text, x, y, color, rainbow) {
    floats.push({ text, x, y, color, rainbow, t0: nowMs(), dur: rainbow ? 1600 : 1000 });
  }

  // ------------------------------------------------------------ синхронизация UI
  function onSynced() {
    if (state && state.tutorial && state.phase !== 'lobby') {
      if (!tut.active || tut.gameId !== state.gameId) tutorStart();
    } else if (tut.active) tutorStop();
    flipped = view.you === 'red';
    deadline = nowMs() + (state.turnLeftMs || 0);
    if (selectedId && !selUnit()) selectedId = null;
    const su = selUnit();
    if (mode === 'ability') {
      if (!su || su.side !== actingSide() || !R.abilityTargets(view, su).length) mode = 'normal';
    } else if (mode !== 'normal') {
      const need = { shotgun: 'shotgun', jetpack: 'jetpack', mine: 'landmine' }[mode];
      if (!su || !su.item || su.item.type !== need || su.side !== actingSide()) mode = 'normal';
    }
    updateScreens();
    renderHUD();
    renderCard();
    renderLog();
    renderOverlay();
    tutorTick();
  }

  function updateScreens() {
    const scr = !lobby ? 'menu' : (lobby.phase !== 'lobby' && view ? 'game' : 'lobby');
    for (const id of ['menu', 'lobby', 'game']) $(id).classList.toggle('hidden', id !== scr);
    if (scr === screenNow) { if (scr === 'game') resize(); return; }
    screenNow = scr;
    const el = $(scr);
    el.classList.remove('screen-in'); void el.offsetWidth; el.classList.add('screen-in');
    if (scr === 'game') {
      MenuBG.stop(); Sound.music(null); resize(); // боевая тема начнётся после отсчёта (renderHUD)
    } else {
      MenuBG.start(); Sound.music('menu');
    }
    clearInterval(roomListTimer);
    if (scr === 'menu') {
      renderMenu();
      refreshRooms();
      roomListTimer = setInterval(refreshRooms, 4000);
      typeSubtitle();
    }
  }

  // ------------------------------------------------------------ главное меню
  const SUBTITLE = 'Пошаговая тактика с лутом и оружием';
  let typeTimer = null;
  function typeSubtitle() {
    const el = $('typeLine');
    clearInterval(typeTimer);
    el.textContent = SUBTITLE;
  }
  function renderMenu() {
    const ni = $('nameInput');
    if (document.activeElement !== ni) ni.value = myName;
    renderAccount();
    renderTutorInvite();
    const ais = aiSettings();
    $('playSub').textContent = `бой с ботом · ${R.AI_LEVELS[aiLevel()].toLowerCase()}` + (ais.turnTime ? ` · ${ais.turnTime < 120 ? ais.turnTime + ' с' : '2 мин'}` : '') +
      (ais.loot === 'off' ? ' · без ящиков' : ais.loot === 'more' ? ' · много ящиков' : '');
  }
  function refreshRooms() {
    if (!socket.connected || screenNow !== 'menu') return;
    socket.emit('listRooms', (d) => {
      if (!d || screenNow !== 'menu') return;
      const ul = $('roomList');
      if (!classicUI()) $('btnFriend').textContent = d.open.length ? `С другом (${d.open.length})` : 'С другом';
      const sig = JSON.stringify(d.open);
      if (ul.dataset.sig !== sig) {
        ul.dataset.sig = sig;
        ul.innerHTML = '';
        if (!d.open.length) {
          const li = document.createElement('li');
          li.className = 'empty';
          li.textContent = classicUI() ? 'Пока пусто. Создайте комнату и отправьте ссылку другу — или зайдите по коду.' : 'Пока пусто';
          ul.appendChild(li);
        }
        for (const r of d.open) {
          const li = document.createElement('li');
          const c = document.createElement('span'); c.className = 'rc'; c.textContent = r.code;
          const h = document.createElement('span'); h.className = 'rh'; h.textContent = r.host;
          const b = document.createElement('button'); b.className = 'btn small'; b.textContent = 'Войти';
          b.onclick = () => joinByCode(r.code);
          li.append(c, h, b);
          ul.appendChild(li);
        }
      }
      $('onlineInfo').innerHTML = `<span class="dot"></span>Онлайн: ${d.online | 0} · идёт матчей: ${d.games | 0}`;
    });
  }
  function joinByCode(code) {
    const c = normCode(code);
    if (!c) { toast('Код комнаты — 4 символа', 'err'); Sound.error(); return; }
    Sound.unlock();
    socket.emit('joinRoom', c, (r) => {
      if (r && r.error) { toast(r.error, 'err'); Sound.error(); }
    });
  }

  // ------------------------------------------------------------ отсчёт 3-2-1 перед боем
  function startCountdown() {
    stopCountdown();
    countdownActive = true;
    const box = $('countdown'), num = $('countNum');
    box.classList.remove('hidden', 'fade');
    const steps = ['3', '2', '1', 'В БОЙ!'];
    let i = 0;
    const next = () => {
      if (i >= steps.length) {
        box.classList.add('fade');
        countdownTimer = setTimeout(() => { box.classList.add('hidden'); countdownActive = false; renderHUD(); }, 350);
        return;
      }
      const last = i === steps.length - 1;
      num.textContent = steps[i];
      num.className = 'count-num';
      void num.offsetWidth;
      num.className = 'count-num tick' + (last ? ' go' : '');
      if (last) { Sound.go(); shake = Math.max(shake, 4); } else Sound.count();
      i++;
      countdownTimer = setTimeout(next, last ? 700 : 800);
    };
    next();
    renderHUD();
  }
  function stopCountdown() {
    clearTimeout(countdownTimer);
    countdownActive = false;
    $('countdown').classList.add('hidden');
  }

  function renderLobby() {
    if (!lobby) return;
    $('roomCode').textContent = lobby.code;
    for (const side of ['blue', 'red']) {
      const el = $(side === 'blue' ? 'slotBlue' : 'slotRed');
      const s = lobby.slots[side];
      const p = prevLobby ? prevLobby.slots[side] : undefined;
      const mine = lobby.you === side || lobby.you === 'both';
      el.innerHTML = '';
      const title = document.createElement('div');
      title.className = 'slot-title';
      title.textContent = side === 'blue' ? '■ СИНИЕ' : '■ КРАСНЫЕ';
      if (mine) {
        const t = document.createElement('span');
        t.className = 'you-tag'; t.textContent = 'ВЫ';
        title.appendChild(t);
      }
      const nm = document.createElement('div');
      nm.className = 'slot-name';
      nm.textContent = s ? s.name : 'Ожидание…';
      const st = document.createElement('div');
      st.className = 'slot-status';
      if (!s) { st.textContent = '○ Свободно'; st.classList.add('st-free'); }
      else if (!s.connected) { st.textContent = '✖ Отключён (ожидание…)'; st.classList.add('st-off'); }
      else if (s.ready) { st.textContent = '✔ ГОТОВ'; st.classList.add('st-ready'); }
      else { st.textContent = '… Не готов'; st.classList.add('st-wait'); }
      el.append(title, nm, st);
      if (s) {
        const row = document.createElement('div');
        row.className = 'squad-row';
        for (const t of ['commander'].concat(s.squad || R.DEFAULT_SQUAD)) {
          const cv = spriteCanvas(t, side, 30);
          cv.title = R.UNIT_TYPES[t] ? R.UNIT_TYPES[t].name : t;
          row.appendChild(cv);
        }
        el.appendChild(row);
        if (s.account) title.insertAdjacentHTML('beforeend', ' <span class="acc-tag" title="Играет с аккаунтом">💰</span>');
      }
      el.classList.toggle('is-free', !s);
      el.classList.toggle('is-ready', !!(s && s.ready));
      // реакции на изменения
      const anim = (cls) => { el.classList.remove(cls); void el.offsetWidth; el.classList.add(cls); };
      if (p !== undefined) {
        if (!p && s) { anim('joined'); if (!mine) { Sound.join(); toast(`${s.name} заходит в комнату`); } }
        else if (p && !s) { if (!mine) { Sound.leave(); toast(`${p.name} покидает комнату`); } }
        else if (p && s && !p.ready && s.ready) { anim('readied'); Sound.ready(); }
        else if (p && s && p.ready && !s.ready) Sound.unready();
      } else if (s) anim('joined');
    }
    const seated = lobby.you === 'blue' || lobby.you === 'red';
    const mySlot = seated ? lobby.slots[lobby.you] : null;
    const btn = $('btnReady');
    btn.disabled = !seated || lobby.phase !== 'lobby';
    btn.textContent = mySlot && mySlot.ready ? 'Отменить готовность' : 'Готов';
    btn.classList.toggle('active', !!(mySlot && mySlot.ready));
    let msg = '';
    const other = seated ? lobby.slots[lobby.you === 'blue' ? 'red' : 'blue'] : null;
    if (lobby.phase !== 'lobby' && !lobby.you) msg = 'Идёт матч — вы в режиме наблюдателя.';
    else if (!lobby.you) msg = 'Комната заполнена — вы наблюдатель.';
    else if (seated && !other) msg = 'Ждём второго игрока… Отправьте другу ссылку или код комнаты.';
    else if (seated && mySlot && !mySlot.ready) msg = 'Нажмите «Готов», чтобы начать.';
    else if (seated && other && !other.ready) msg = 'Ждём готовности соперника…';
    else if (seated) msg = 'Оба готовы — начинаем!';
    $('lobbyMsg').textContent = msg;
    renderRoomSettings(seated);
  }

  // ---- настройки комнаты: менять может любой из двух игроков, готовность при этом снимается у обоих
  const TIME_OPTS = [[30, '30 с'], [60, '60 с'], [90, '90 с'], [120, '2 мин'], [0, 'Без лимита']];
  const LOOT_OPTS = [['off', 'Нет'], ['normal', 'Обычно'], ['more', 'Чаще']];
  const MODE_OPTS = [['turns', 'По очереди'], ['simul', 'Одновременно']];
  let settingsMine = false; // настройки только что поменял этот игрок — подсказку о смене не показываем
  const settingsRow = (name, key, opts, st, can) => `<div class="rs-row"><span class="rs-name">${name}</span><div class="rs-opts">` +
    opts.map(([v, t]) => `<button class="btn small${st[key] === v ? ' active' : ''}" data-rs="${key}" data-v="${v}" ${can ? '' : 'disabled'}>${t}</button>`).join('') + '</div></div>';
  const settingsRows = (st, can) => settingsRow('Время на ход', 'turnTime', TIME_OPTS, st, can) + settingsRow('Ящики с лутом', 'loot', LOOT_OPTS, st, can);
  function renderRoomSettings(seated) {
    const box = $('roomSettings');
    const st = lobby.settings;
    const show = !!st && !lobby.solo && !lobby.ai && !lobby.tutorial;
    box.classList.toggle('hidden', !show);
    if (!show) return;
    const prev = prevLobby && prevLobby.settings;
    if (prev && JSON.stringify(prev) !== JSON.stringify(st)) {
      if (!settingsMine) { toast('Настройки комнаты изменены — проверьте их'); Sound.unready(); }
      settingsMine = false;
    }
    const can = seated && lobby.phase === 'lobby';
    box.innerHTML = '<h3>Настройки комнаты</h3>' + settingsRow('Ходы', 'mode', MODE_OPTS, st, can) + settingsRows(st, can) +
      (st.mode === 'simul' ? '<div class="rs-hint">Одновременно: оба планируют ход в одно время, потом ходы выполняются вместе — действие одного, действие другого. Кто занял клетку или ушёл из-под выстрела раньше, тот и успел.</div>' : '') +
      (can ? '<div class="rs-hint">Любая смена настроек снимает готовность у обоих.</div>' : '');
    for (const b of box.querySelectorAll('[data-rs]')) b.onclick = () => {
      const k = b.dataset.rs, v = k === 'turnTime' ? Number(b.dataset.v) : b.dataset.v;
      if (st[k] === v) return;
      settingsMine = true;
      Sound.click();
      socket.emit('roomSettings', { [k]: v });
    };
  }

  function renderLootInfo() {
    const el = $('lootInfo');
    if (!el || !view) return;
    if (view.loot === 'off') { el.innerHTML = '<div class="li-sub">В этом бою ящиков с лутом нет — так настроен бой.</div>'; return; }
    const lv = R.lootLevel(view.round);
    const luck = view.luck || { blue: 0, red: 0 };
    const mySide = view.you === 'blue' || view.you === 'red' ? view.you : view.turn;
    const ch = R.rarityChances(luck[mySide], view.round);
    const bar = ch.map((p, i) => `<span class="lc r${i}" style="flex:${Math.max(p, 0.02)}" title="${R.RARITIES[i].m}: ${(p * 100).toFixed(1)}%"></span>`).join('');
    el.innerHTML = `<div class="li-row"><span>ЛУТ ур. <b>${lv}</b>/5</span><span class="li-luck">${['blue', 'red'].map((sd) => { const b = view.luckBuff && view.luckBuff[sd]; return `<span class="${sd === 'blue' ? 'pb' : 'pr'}" title="${b ? `Клевер действует ещё ${b.turns} ход.` : 'Клевер не активен'}">🍀${luck[sd]}${b ? `<small>·${b.turns}х</small>` : ''}</span>`; }).join(' ')}</span></div>` +
      `<div class="li-bar">${bar}</div><div class="li-sub">шанс ★+: ${((ch[3] + ch[4]) * 100).toFixed(0)}% · двойной дроп: ${(R.doubleDropChance(luck[mySide], view.round) * 100).toFixed(0)}%</div>`;
  }

  function renderHUD() {
    if (!view) return;
    const tl = $('turnLabel');
    const side = view.turn;
    let txt;
    const sim = state.simul;
    if (view.winner) txt = 'ИГРА ОКОНЧЕНА';
    else if (sim) txt = sim.resolving ? 'ХОДЫ ВЫПОЛНЯЮТСЯ' : sim.you ? 'ЖДЁМ СОПЕРНИКА' : '▶ ВАШ ХОД';
    else if (view.you === 'both') txt = `ХОД ${SIDE_GEN[side]}`;
    else if (view.you === side) txt = '▶ ВАШ ХОД';
    else txt = `ХОД ${SIDE_GEN[side]}`;
    tl.textContent = txt;
    tl.className = 'turn-label ' + (sim && view.you !== 'both' && view.you ? view.you : side);
    // одновременные ходы: соперник уже всё спланировал — подсказываем один раз за раунд
    const oppReady = !!(sim && sim.opp && !sim.you && !sim.resolving);
    if (oppReady && oppReadyRound !== view.round) { oppReadyRound = view.round; toast('Соперник уже спланировал ход'); }
    $('btnPlanReset').classList.toggle('hidden', !(sim && !sim.you && !sim.resolving && sim.planned > 0 && !view.winner));
    Sound.setIntensity(view.round >= 10); // затянувшийся бой — музыка напряжённее
    // боевая тема — только после отсчёта «3-2-1» (и снова после реванша)
    if (state.phase !== 'over' && screenNow === 'game') Sound.music(countdownActive ? null : 'battle');
    const foe = view.you === 'blue' || view.you === 'red' ? view.players && view.players[R.other(view.you)] : null;
    if (classicUI()) $('roundLabel').textContent = `Раунд ${view.round}` + (state.ai ? ` · ${state.ai.event ? `новогодний бой ${state.ai.event}` : state.ai.campaign ? `кампания, ур. ${state.ai.campaign}` : `ИИ: ${R.AI_LEVELS[state.ai.level] || ''}`}` : view.you === 'both' ? ' · тест на 1 ПК' : view.you ? ` · вы за ${SIDE_RU[view.you]}` : ' · наблюдатель');
    else $('roundLabel').textContent = `Раунд ${view.round}` + (state.simul ? ' · одновременно' + (state.simul.opp && !state.simul.you ? ', соперник готов' : '') : '') + (state.ai ? ` · ${state.ai.event ? `новогодний бой ${state.ai.event}` : state.ai.campaign ? `кампания, ур. ${state.ai.campaign}` : `бот: ${(R.AI_LEVELS[state.ai.level] || '').toLowerCase()}`}` : view.you === 'both' ? ' · вдвоём' : view.you ? ` · соперник: ${foe ? foe.name : '—'}` : ' · вы наблюдатель');
    renderLootInfo();

    const box = $('actionsBox');
    box.innerHTML = '';
    for (let i = 0; i < 2; i++) {
      const d = document.createElement('div');
      const id = view.activated[i];
      const u = id ? vUnit(id) : null;
      if (!u) {
        d.className = 'aslot';
        d.innerHTML = `<span class="free">Юнит ${i + 1}: свободный слот</span>`;
      } else {
        d.className = 'aslot used';
        const nm = document.createElement('span');
        nm.className = 'nm'; nm.style.color = TEAM_COL[u.side];
        nm.textContent = `${i + 1}. ${uName(u)}${u.alive ? '' : ' ☠'}`;
        const mv = document.createElement('span');
        mv.className = 'pip ' + (u.alive && R.canMove(view, u) ? 'ok' : 'no'); mv.textContent = 'Движение';
        const ac = document.createElement('span');
        ac.className = 'pip ' + (u.alive && R.canAct(view, u) ? 'ok' : 'no'); ac.textContent = 'Действие';
        d.append(nm, mv, ac);
      }
      box.appendChild(d);
    }

    const pb = $('playersBox');
    pb.innerHTML = '';
    for (const s of ['blue', 'red']) {
      const p = view.players && view.players[s];
      const row = document.createElement('div');
      const dot = document.createElement('span');
      dot.className = 'dot ' + (p && p.connected ? 'on' : 'off');
      const nm = document.createElement('span');
      nm.className = s === 'blue' ? 'pb' : 'pr';
      nm.textContent = view.solo ? (s === 'blue' ? 'Игрок 1 · Синие' : 'Игрок 2 · Красные') : (p ? p.name : '—');
      row.append(dot, nm);
      pb.appendChild(row);
    }
    $('btnEndTurn').disabled = !canInput();
    renderMoves();
    $('btnSurrender').disabled = !view.you || !!view.winner || state.phase !== 'game';
    $('btnSurrender').classList.toggle('hidden', !view.you || !!state.tutorial || state.phase === 'over');
    $('btnShowOver').classList.toggle('hidden', !(state.phase === 'over' && overHidden && !state.tutorial));
    $('btnLeaveGame').classList.toggle('hidden', !!view.you);

    const w = $('warn');
    if (view.you === 'blue' || view.you === 'red') {
      const o = view.players[R.other(view.you)];
      if (!view.winner && (!o || !o.connected)) {
        w.textContent = '⚠ Соперник отключился — ожидание переподключения…';
        w.classList.remove('hidden');
      } else w.classList.add('hidden');
    } else w.classList.add('hidden');
  }

  const narrowScreen = () => window.innerWidth <= 900;
  const tutAbilityStep = () => tut.active && !!(TUT_STEPS[tut.step] && TUT_STEPS[tut.step].ability);
  function drawSpriteTo(cv, name, team, cssSize) {
    const d = window.devicePixelRatio || 1;
    const scale = Math.max(1, Math.floor((cssSize * d) / 16));
    cv.width = scale * 16; cv.height = scale * 16;
    cv.style.width = (scale * 16) / d + 'px';
    cv.style.height = (scale * 16) / d + 'px';
    const c = cv.getContext('2d');
    c.imageSmoothingEnabled = false;
    c.drawImage(Sprites.get(name, team), 0, 0, cv.width, cv.height);
  }

  function renderCard() {
    const el = $('unitCard');
    const u = selUnit();
    renderMoves();
    if (!view || !u) {
      if (!classicUI()) el.innerHTML = `<div class="help"><h4>Цель</h4>Убей вражеского <b>Командира</b>.<br><br>
        За ход ходят <b>2 юнита</b>: каждый может пройти и ударить.<br>
        В <b>ящиках</b> — оружие и броня.</div>`;
      else el.innerHTML = `<div class="help"><h4>Управление</h4>
        <b>ЛКМ</b> по своему юниту — выбрать.<br>
        <b>ЛКМ</b> по подсвеченной клетке — движение.<br>
        <b>ЛКМ</b> по врагу в красной рамке — атака.<br>
        <b>ПКМ / Esc</b> — отмена, <b>Enter</b> — конец хода.<br><br>
        За ход: до <b>2 разных юнитов</b>, у каждого <b>1 Движение</b> + <b>1 Действие</b>.<br>
        Наступите на <b>ящик</b>, чтобы получить лут. Наведите на врага — увидите превью урона.</div>`;
      return;
    }
    const T = R.UNIT_TYPES[u.type];
    const side = actingSide();
    const own = side && u.side === side;
    const pct = Math.round((u.hp / u.maxHp) * 100);
    const hpCol = pct > 60 ? '#4ade80' : pct > 30 ? '#facc15' : '#ef4444';
    const mvR = R.moveRange(u);
    const bf = u.buffs || {};
    const inh = [bf.dmg && `+${bf.dmg} урон`, bf.range && `+${bf.range} дальн.`, bf.move && `+${bf.move} ход`, bf.steady && 'ходит и стреляет'].filter(Boolean);
    const it = u.item ? R.ITEMS[u.item.type] : null;
    const rar = u.item ? R.RARITIES[u.item.tier || 0] : null;
    let status = '';
    if (T.auto) {
      status = `<div class="status-row"><span class="pip ok">Ходит сам в конце хода</span><span class="pip no">Рассыплется через ${u.life || 0} ${u.life === 1 ? 'ход' : 'хода'}</span></div>`;
    } else if (T.static) {
      status = '<div class="status-row"><span class="pip ok">Стреляет сама в конце хода</span></div>';
    } else if (u.side === view.turn && !view.winner) {
      const usable = R.canUseUnit(view, u);
      status = usable
        ? `<div class="status-row"><span class="pip ${R.canMove(view, u) ? 'ok' : 'no'}">Движение</span><span class="pip ${R.canAct(view, u) ? 'ok' : 'no'}">Действие</span>${R.sniperLocked(u) ? '<span class="pip ' + (R.canShoot(view, u) ? 'ok' : 'no') + '">Выстрел</span>' : ''}</div>`
        : '<div class="status-row"><span class="pip no">Лимит: 2 юнита за ход</span></div>';
    }
    let deb = '';
    if (u.slowed) deb += '<div class="debuff">⚠ Контузия: −1 к движению в этот ход</div>';
    if (u.slowNext) deb += '<div class="debuff">⚠ Контузия: −1 к движению в следующий ход</div>';
    if (u.poisoned > 0) {
      const st = Math.max(1, u.poisonStacks || 1);
      const pd = u.type === 'commander' ? Math.min(st, R.POISON.commanderCap) : st;
      deb += `<div class="debuff" style="color:#84cc16">☠ Яд ×${st}: −${pd} HP в конце своего хода, ещё ${u.poisoned} ${u.poisoned === 1 ? 'ход' : 'хода'}${u.type === 'commander' && st > 1 ? ' (Командир устойчив)' : ''}. Медик снимет яд</div>`;
    }
    if (u.raiseCd > 0) deb += `<div class="debuff" style="color:#a78bfa">💀 Подъём мертвецов перезаряжается: ${u.raiseCd} ход.</div>`;
    if (u.type === 'paramedic') deb += `<div class="debuff" style="color:#fde68a">✨ Воскрешений осталось: ${R.REVIVE.uses - (u.reviveUses || 0)} из ${R.REVIVE.uses}</div>`;
    if (u.frozen > 0) deb += `<div class="debuff" style="color:#a5f3fc">❄ Заморожен: не может двигаться ещё ${u.frozen} ${u.frozen === 1 ? 'ход' : 'хода'}</div>`;
    if (u.doubleCd > 0) deb += `<div class="debuff" style="color:#c084fc">⚔ Двойной удар перезаряжается: ${u.doubleCd} ${u.doubleCd === 1 ? 'ход' : 'хода'}</div>`;
    if (R.UNIT_TYPES[u.type].growOnKill && u.maxHp > R.UNIT_TYPES[u.type].hp) deb += `<div class="debuff" style="color:#c084fc">🩸 Поглощено: +${u.maxHp - R.UNIT_TYPES[u.type].hp} к макс. HP</div>`;
    if (u.burning > 0) deb += `<div class="debuff" style="color:#fb923c">🔥 Горит: −1 HP в конце своего хода, ещё ${u.burning} ${u.burning === 1 ? 'ход' : 'хода'}. Медик потушит</div>`;
    if (u.giftCd > 0) deb += `<div class="debuff" style="color:#4ade80">🎁 Новый подарок будет через ${u.giftCd} ${u.giftCd === 1 ? 'ход' : 'хода'}</div>`;
    if (u.freezeCd > 0) deb += `<div class="debuff" style="color:#67e8f9">❄ Ледяной залп перезаряжается: ${u.freezeCd} ${u.freezeCd === 1 ? 'ход' : 'хода'}</div>`;
    let btns = '';
    const AB = { double: ['Двойной удар', 'Выберите врага вплотную — два удара подряд'], detonate: ['Самоподрыв', 'Нажмите на Дрона — он взорвётся, нанеся 3 урона врагам вокруг'], barrier: ['Поставить преграду', 'Выберите клетку рядом — там встанет преграда'], mines: [u.minesLeft > 0 ? 'Вторая мина' : 'Поставить 2 мины', 'Выберите клетку рядом для мины'], raise: ['Поднять мертвецов', 'Нажмите на Некроманта — рядом встанут зомби'], revive: ['Воскресить', 'Выберите надгробие союзника рядом (вплотную)'], freeze: ['Ледяной залп', 'Выберите врага в радиусе 4 — он не сможет ходить 3 хода'], trumpet: ['Трубный рёв', 'Нажмите на слоника — враги вокруг получат урон и отлетят'], heal: ['Лечить', 'Выберите раненого союзника рядом'], gift: ['Бросить подарок', 'Выберите союзника или свободную клетку в радиусе 3 — там окажется подарок с лутом'], boost: ['Ускорить союзника', 'Выберите союзника в радиусе 2'], turret: ['Поставить турель', 'Выберите клетку рядом'] };
    if (own && T.ability && !view.winner) {
      const ok = R.abilityTargets(view, u).length > 0 && (T.ability !== 'mines' || u.minesLeft > 0 || R.canAct(view, u));
      const active = mode === 'ability';
      btns += `<div class="card-btns"><button id="btnAbility" class="btn ${active ? 'active' : 'primary'}" ${ok && canInput() ? '' : 'disabled'}>${active ? 'Отмена' : '★ ' + AB[T.ability][0]}</button></div>`;
    }
    if (own && it && it.active && !view.winner) {
      const modeKey = { shotgun: 'shotgun', jetpack: 'jetpack', landmine: 'mine' }[u.item.type];
      let ok = false;
      if (modeKey === 'shotgun') ok = R.canShoot(view, u);
      if (modeKey === 'jetpack') ok = R.canJet(view, u) && R.jetpackCells(view, u).length > 0;
      if (modeKey === 'mine') ok = R.canAct(view, u) && R.mineCells(view, u).length > 0;
      const active = mode === modeKey;
      btns += `<div class="card-btns"><button id="btnItem" class="btn ${active ? 'active' : 'primary'}" ${ok && canInput() ? '' : 'disabled'} data-mode="${modeKey}">${active ? 'Отмена' : 'Активировать: ' + it.name}</button></div>`;
    }
    el.innerHTML = `
      <div class="card-head">
        <canvas id="portrait" class="portrait"></canvas>
        <div>
          <div class="u-name ${u.side}">${T.name}</div>
          <div class="u-side">${SIDE_RU[u.side].toUpperCase()}${own ? ' · ваш юнит' : ''} ${rarityBadge(u.type)} ${roleBadge(u.type)}</div>
          <div class="hpbar"><div style="width:${pct}%;background:${hpCol}"></div><span>${u.hp} / ${u.maxHp} HP</span></div>
        </div>
      </div>
      <div class="stats">
        <div class="stat"><b>${u.hp}</b><small>HP</small></div>
        <div class="stat"><b>${mvR}${u.slowed ? '↓' : ''}</b><small>ХОД</small></div>
        <div class="stat"><b>${R.unitDmg(u)}${bf.dmg ? '↑' : ''}</b><small>УРОН</small></div>
        <div class="stat"><b>${T.minRange > 1 ? T.minRange + '–' : ''}${R.unitRange(u)}${bf.range ? '↑' : ''}</b><small>ДАЛЬН.</small></div>
      </div>
      ${status}${deb}${inh.length ? `<div class="debuff" style="color:#f472b6">💉 Ингибиторы: ${inh.join(', ')}</div>` : ''}
      <div class="u-desc">${T.desc}${T.stealth ? (R.isHidden(view, u) ? ' <b style="color:#4ade80">Сейчас скрыт.</b>' : ' <b style="color:#facc15">Сейчас виден врагу.</b>') : ''}${u.boost ? ` <b style="color:#22d3ee">+${u.boost} к движению в этот ход.</b>` : ''}</div>
      <div class="item-box">
        <canvas id="itemIcon"></canvas>
        <div>${it ? `<div class="item-name" style="color:${rar.color}">${it.name}${(u.item.charges || 1) > 1 ? ` ×${u.item.charges}` : ''}</div><div class="rarity-tag r${u.item.tier || 0}">${R.rarityName(u.item.type, u.item.tier).toUpperCase()}</div><div class="item-desc">${R.itemDesc(u.item)}</div>` : '<div class="item-empty">Слот снаряжения пуст.<br>Подберите ящик с лутом.</div>'}</div>
      </div>
      ${btns}`;
    drawSpriteTo($('portrait'), u.type, u.side, 72);
    const ic = $('itemIcon');
    if (it) { drawSpriteTo(ic, 'i_' + u.item.type, null, 32); ic.style.borderColor = rar.color; }
    else { ic.width = 1; ic.height = 1; ic.style.width = '34px'; ic.style.height = '34px'; }
    const ab = $('btnAbility');
    if (ab) ab.onclick = () => {
      Sound.unlock();
      mode = mode === 'ability' ? 'normal' : 'ability';
      Sound.select();
      if (mode === 'ability') toast(AB[T.ability][1]);
      renderCard();
      // обучение на телефоне: после кнопки — обратно к полю, где нужно выбрать цель
      if (mode === 'ability' && tutAbilityStep() && narrowScreen()) $('board').scrollIntoView({ block: 'center', behavior: 'smooth' });
    };
    // обучение на телефоне: карточка под полем, кнопку способности надо показать и подсветить
    if (ab && mode !== 'ability' && tutAbilityStep()) {
      ab.classList.add('tutor-glow');
      if (narrowScreen() && tut.abilityShownFor !== tut.step) { tut.abilityShownFor = tut.step; ab.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
    }
    const b = $('btnItem');
    if (b) b.onclick = () => {
      Sound.unlock();
      const m = b.dataset.mode;
      mode = mode === m ? 'normal' : m;
      Sound.select();
      if (mode === 'shotgun') toast('Дробовик заряжен — выберите цель в 1–2 клетках');
      if (mode === 'jetpack') toast('Выберите клетку для прыжка');
      if (mode === 'mine') toast('Выберите соседнюю клетку для мины');
      renderCard();
    };
  }

  function renderLog() {
    if (!state) return;
    const log = state.log || [];
    const key = log.length ? log[log.length - 1].id + ':' + log.length : '0';
    if (key === renderedLogKey) return;
    renderedLogKey = key;
    const el = $('log');
    el.innerHTML = '';
    for (const l of log) {
      const d = document.createElement('div');
      d.className = (l.cls || '') + (l.tier ? ' r' + l.tier : '');
      d.textContent = l.text;
      el.appendChild(d);
    }
    el.scrollTop = el.scrollHeight;
  }

  function renderOverlay() {
    const ov = $('overlay');
    if (!state || state.phase !== 'over' || !view.winner || state.tutorial) { ov.classList.add('hidden'); if (state && state.tutorial && view && view.winner && overShownFor !== state.gameId) { overShownFor = state.gameId; Sound.victory(); } return; }
    const w = view.winner;
    const h = $('overTitle');
    let sub;
    if (view.you === 'both' || !view.you) {
      h.textContent = `ПОБЕДА ${SIDE_GEN[w]}`;
      h.className = w;
      sub = 'Вражеский Командир уничтожен.';
    } else if (view.you === w) {
      h.textContent = 'ПОБЕДА!'; h.className = 'win';
      sub = 'Вражеский Командир уничтожен. Отличная работа, командир.';
    } else {
      h.textContent = 'ПОРАЖЕНИЕ'; h.className = 'lose';
      sub = 'Ваш Командир пал. Реванш?';
    }
    const rb = $('btnRematch');
    if (view.you === 'both') { rb.textContent = 'Реванш'; rb.disabled = false; }
    else if (view.you) {
      const votes = (state.rematch.blue ? 1 : 0) + (state.rematch.red ? 1 : 0);
      const mine = state.rematch[view.you];
      rb.textContent = mine ? `Ждём соперника (${votes}/2)` : `Реванш (${votes}/2)`;
      rb.disabled = mine;
    } else { rb.textContent = 'Реванш'; rb.disabled = true; }
    $('btnToLobby').disabled = !view.you;
    $('btnToLobby').classList.toggle('hidden', view.you === 'both' || !!state.ai);
    // бой с ИИ: «Ещё раз», а после победы на уровне кампании — «Следующий уровень»
    const camp = state.ai && state.ai.campaign;
    const won = view.you && view.you !== 'both' && w === view.you;
    if (state.ai) { rb.textContent = 'Ещё раз'; rb.disabled = false; }
    if (camp && won && !profile) {
      const prev = Number(store.get(localStorage, CAMP_KEY)) || 0;
      if (camp > prev && camp <= prev + 1) store.set(localStorage, CAMP_KEY, String(camp));
    }
    const evl = state.ai && state.ai.event;
    if (evl && won && !profile) {
      const prev = eventDone();
      if (evl > prev && evl <= prev + 1) store.set(localStorage, EV_KEY, String(evl));
    }
    const next = camp ? camp + 1 : 0;
    const nextOpen = next && next <= R.CAMPAIGN.length && next <= Math.max(campaignDone(), won ? camp : 0) + 1;
    $('btnNextLevel').classList.toggle('hidden', !((camp && won && nextOpen) || (evl && won && evl < R.EVENT.levels.length)));
    $('btnNextLevel').textContent = evl ? '▶ Следующий бой' : '▶ Следующий уровень';
    if (evl && won) sub = evl < R.EVENT.levels.length ? '🎄 Новогодний бой пройден! Следующий уже открыт.' : '🎄 Все новогодние бои пройдены!';
    if (camp && won && next > R.CAMPAIGN.length) sub = '🏆 Ты прошёл всю кампанию, включая секретный уровень!';
    else if (camp && won && next === R.CAMPAIGN.length) sub = '🔓 Открыт СЕКРЕТНЫЙ уровень: «Враги админа»!';
    $('overSub').textContent = sub;
    const rw = state.rewards, ore = $('overReward');
    let rt = '', rc = '';
    if (rw && rw.note) { rt = rw.note; rc = 'dim'; }
    else if (rw && (view.you === 'blue' || view.you === 'red') && rw[view.you] != null) {
      const d = rw[view.you];
      rt = d >= 0 ? `+${d} 💰` : `−${-d} 💰`; rc = d >= 0 ? 'plus' : 'minus';
    }
    if (rw && rw.unit && R.UNIT_TYPES[rw.unit]) { rt += ` · новый юнит: ${R.UNIT_TYPES[rw.unit].name}!`; sub = `🎁 ${R.UNIT_TYPES[rw.unit].name} теперь твой — добавь его в «Отряд»!`; $('overSub').textContent = sub; }
    ore.textContent = rt;
    ore.className = 'over-reward ' + rc;
    if (overShownFor !== state.gameId) {
      overShownFor = state.gameId;
      overHidden = false;
      Sound.music(null); // музыка боя затихает, звучит победный/проигрышный мотив
      if (view.you === 'both' || view.you === w || !view.you) Sound.victory(); else Sound.defeat();
      const c = cellCenter(3.5, 3.5);
      for (let i = 0; i < 4; i++) setTimeout(() => burst({ x: c.x + (Math.random() - 0.5) * C * 5, y: c.y + (Math.random() - 0.5) * C * 5 }, 30, ['#facc15', '#22d3ee', '#f472b6', '#4ade80', '#fff'], 3), i * 250);
    }
    ov.classList.toggle('hidden', overHidden);
  }

  // ------------------------------------------------------------ ввод
  function cellFromEvent(e) {
    const r = canvas.getBoundingClientRect();
    const cx = Math.floor(((e.clientX - r.left) / r.width) * N);
    const cy = Math.floor(((e.clientY - r.top) / r.height) * N);
    if (cx < 0 || cy < 0 || cx >= N || cy >= N) return null;
    return { x: fx(cx), y: fx(cy) };
  }
  function select(id) {
    if (selectedId !== id && id) Sound.select();
    selectedId = id;
    mode = 'normal';
    renderCard();
    tutorTick();
  }
  function cancel() {
    if (mode !== 'normal') { mode = 'normal'; renderCard(); }
    else select(null);
  }

  function onCellClick(c) {
    if (!view) return;
    Sound.unlock();
    const side = actingSide();
    const cu = R.unitAt(view, c.x, c.y);
    const su = selUnit();
    if (!side || animating || pending) { select(cu ? cu.id : null); return; }
    const own = su && su.side === side;
    if (own && mode !== 'normal') {
      if (mode === 'ability') {
        if (R.abilityTargets(view, su).some((p) => p.x === c.x && p.y === c.y)) sendAction({ type: 'ability', unitId: su.id, x: c.x, y: c.y });
        else cancel();
        return;
      }
      if (mode === 'jetpack') {
        if (R.jetpackCells(view, su).some((p) => p.x === c.x && p.y === c.y)) sendAction({ type: 'jetpack', unitId: su.id, x: c.x, y: c.y });
        else cancel();
        return;
      }
      if (mode === 'mine') {
        if (R.mineCells(view, su).some((p) => p.x === c.x && p.y === c.y)) sendAction({ type: 'mine', unitId: su.id, x: c.x, y: c.y });
        else cancel();
        return;
      }
      if (mode === 'shotgun') {
        if (cu && cu.side !== side) {
          const inf = R.attackInfo(view, su, cu, 'shotgun');
          if (inf.ok) sendAction({ type: 'shotgun', unitId: su.id, targetId: cu.id });
          else { toast(inf.reason, 'err'); Sound.error(); }
        } else cancel();
        return;
      }
    }
    if (cu && cu.side === side) { select(cu.id); return; }
    if (own) {
      if (cu) {
        const inf = R.attackInfo(view, su, cu, 'normal');
        if (inf.ok) { sendAction({ type: 'attack', unitId: su.id, targetId: cu.id }); return; }
        if (su.item && su.item.type === 'shotgun') {
          const s2 = R.attackInfo(view, su, cu, 'shotgun');
          if (s2.ok) { sendAction({ type: 'shotgun', unitId: su.id, targetId: cu.id }); return; }
        }
        // слоник: если атаковать нельзя — таранит
        if (R.UNIT_TYPES[su.type].trample && R.canMove(view, su) && R.moveCells(view, su).some((p) => p.x === c.x && p.y === c.y)) {
          sendAction({ type: 'move', unitId: su.id, x: c.x, y: c.y });
          return;
        }
        toast(inf.reason, 'err'); Sound.error();
        return;
      }
      if (R.canMove(view, su) && R.moveCells(view, su).some((p) => p.x === c.x && p.y === c.y)) {
        sendAction({ type: 'move', unitId: su.id, x: c.x, y: c.y });
        return;
      }
      select(null);
      return;
    }
    select(cu ? cu.id : null);
  }

  canvas.addEventListener('click', (e) => { const c = cellFromEvent(e); if (c) onCellClick(c); });
  canvas.addEventListener('contextmenu', (e) => { e.preventDefault(); cancel(); });
  canvas.addEventListener('mousemove', (e) => {
    hover = cellFromEvent(e);
    canvas.style.cursor = hover && view && (R.unitAt(view, hover.x, hover.y) || (selUnit() && actingSide())) ? 'pointer' : 'default';
  });
  canvas.addEventListener('mouseleave', () => { hover = null; });

  function endTurn() {
    if (!canInput()) return;
    Sound.unlock();
    sendAction({ type: 'endTurn' });
  }
  $('btnEndTurn').onclick = endTurn;
  $('btnSurrender').onclick = () => { if (confirm('Сдаться и завершить матч?')) socket.emit('surrender'); };
  $('btnLeaveGame').onclick = () => socket.emit('leaveRoom');
  $('btnCancel').onclick = () => cancel();
  $('btnPlanReset').onclick = () => { if (!canInput()) return; Sound.click(); select(null); socket.emit('planReset'); };
  $('btnRematch').onclick = () => { Sound.unlock(); socket.emit('rematch'); };
  $('btnToLobby').onclick = () => socket.emit('toLobby');
  $('btnToMenu').onclick = () => socket.emit('leaveRoom');
  $('btnHideOver').onclick = () => { overHidden = true; $('overlay').classList.add('hidden'); renderHUD(); toast('Вернуть итоги — кнопка «🏆 Итоги» вверху или Esc'); };
  $('btnShowOver').onclick = () => { overHidden = false; renderOverlay(); renderHUD(); };
  $('btnReady').onclick = () => { Sound.unlock(); socket.emit('ready'); };
  $('btnSolo').onclick = () => { Sound.unlock(); openModal('hotseat'); };
  $('btnCreate').onclick = () => { Sound.unlock(); socket.emit('createRoom'); };
  $('btnJoin').onclick = () => joinByCode($('codeInput').value);
  $('codeInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') joinByCode(e.target.value); });
  $('codeInput').addEventListener('input', (e) => { e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4); });
  $('btnLeave').onclick = () => socket.emit('leaveRoom');
  $('btnCopy').onclick = async () => {
    const url = inviteUrl();
    if (navigator.share && matchMedia('(pointer: coarse)').matches) {
      try { await navigator.share({ title: 'Tactical Loot Chess', text: `Заходи в комнату ${roomCode}!`, url }); return; } catch (e) { if (e && e.name === 'AbortError') return; }
    }
    try { await navigator.clipboard.writeText(url); toast('Ссылка скопирована — отправьте её другу'); Sound.ready(); }
    catch (e) { window.prompt('Скопируйте ссылку:', url); }
  };
  // звуки интерфейса меню: наведение и нажатие
  document.addEventListener('pointerover', (e) => {
    const b = e.target.closest && e.target.closest('.btn');
    if (b && !b.disabled && e.pointerType === 'mouse' && !b.contains(e.relatedTarget)) Sound.hover();
  });
  document.addEventListener('click', (e) => {
    const b = e.target.closest && e.target.closest('.menu-screen .btn');
    if (b && !b.disabled && b.id !== 'btnReady' && b.id !== 'btnCopy') Sound.click();
  });
  const muteBtn = $('btnMute');
  const syncMute = () => { muteBtn.textContent = Sound.isMuted() ? '🔇' : '🔊'; if (modalKind === 'settings') renderSettings(); };
  $('btnSettings').onclick = () => { Sound.unlock(); openModal('settings'); };
  muteBtn.onclick = () => { Sound.toggleMute(); syncMute(); };
  syncMute();

  let nameTimer = null;
  $('nameInput').addEventListener('input', (e) => {
    clearTimeout(nameTimer);
    nameTimer = setTimeout(() => {
      myName = e.target.value.trim().slice(0, 16) || myName;
      store.set(localStorage, 'tlc_name', myName);
      socket.emit('setName', myName);
    }, 300);
  });

  document.addEventListener('pointerdown', () => Sound.unlock(), { once: true });
  document.addEventListener('keydown', (e) => {
    if (e.target && e.target.tagName === 'INPUT') return;
    if (e.key === 'Escape') {
      if (state && state.phase === 'over' && overHidden) { overHidden = false; renderOverlay(); renderHUD(); return; }
      cancel();
    } else if (e.key === 'Enter' || e.key === ' ') {
      if (!$('game').classList.contains('hidden')) { e.preventDefault(); endTurn(); }
    } else if (e.key === 'm' || e.key === 'M' || e.key === 'ь' || e.key === 'Ь') {
      Sound.toggleMute(); syncMute();
    } else if (e.key === 'Tab' && view && actingSide()) {
      e.preventDefault();
      const own = view.units.filter((u) => u.alive && u.side === actingSide() && R.canUseUnit(view, u));
      if (!own.length) return;
      const i = own.findIndex((u) => u.id === selectedId);
      select(own[(i + 1) % own.length].id);
    }
  });

  // ------------------------------------------------------------ рендер
  function unitPos(u, now) {
    const a = anims.get(u.id);
    if (!a) return { x: u.x, y: u.y, z: 0 };
    const p = Math.min(1, Math.max(0, (now - a.t0) / a.dur));
    if (a.type === 'path') {
      const segs = a.path.length - 1;
      const f = p * segs;
      const i = Math.min(segs - 1, Math.floor(f));
      const r = f - i;
      const A = a.path[i], B = a.path[i + 1];
      return { x: A[0] + (B[0] - A[0]) * r, y: A[1] + (B[1] - A[1]) * r, z: Math.sin(r * Math.PI) * 0.08 };
    }
    const e = a.type === 'jet' ? p * p * (3 - 2 * p) : 1 - (1 - p) * (1 - p);
    return {
      x: a.from.x + (a.to.x - a.from.x) * e,
      y: a.from.y + (a.to.y - a.from.y) * e,
      z: a.type === 'jet' ? Math.sin(p * Math.PI) * 1.3 : 0,
    };
  }

  function fillCell(x, y, color, inset) {
    const i = inset == null ? S : inset;
    ctx.fillStyle = color;
    ctx.fillRect(fx(x) * C + i, fx(y) * C + i, C - 2 * i, C - 2 * i);
  }
  function frameCell(x, y, color, t, inset) {
    const px = fx(x) * C + (inset || 0), py = fx(y) * C + (inset || 0), w = C - 2 * (inset || 0);
    ctx.fillStyle = color;
    ctx.fillRect(px, py, w, t); ctx.fillRect(px, py + w - t, w, t);
    ctx.fillRect(px, py, t, w); ctx.fillRect(px + w - t, py, t, w);
  }
  function brackets(px, py, size, color, len, t) {
    ctx.fillStyle = color;
    const L = len, e = size;
    ctx.fillRect(px, py, L, t); ctx.fillRect(px, py, t, L);
    ctx.fillRect(px + e - L, py, L, t); ctx.fillRect(px + e - t, py, t, L);
    ctx.fillRect(px, py + e - t, L, t); ctx.fillRect(px, py + e - L, t, L);
    ctx.fillRect(px + e - L, py + e - t, L, t); ctx.fillRect(px + e - t, py + e - L, t, L);
  }
  function pixLine(x0, y0, x1, y1, size, color, gap, offset) {
    const d = Math.hypot(x1 - x0, y1 - y0);
    const step = size * (gap || 1);
    ctx.fillStyle = color;
    for (let s = (offset || 0) % step; s <= d; s += step) {
      const t = d ? s / d : 0;
      ctx.fillRect(snap(x0 + (x1 - x0) * t - size / 2), snap(y0 + (y1 - y0) * t - size / 2), size, size);
    }
  }
  function label(text, cx, cy, color, bg) {
    const fs = classicUI() ? Math.max(10, Math.round(C * 0.22)) : Math.max(14, Math.round(C * 0.28));
    ctx.font = classicUI() ? `bold ${fs}px Consolas, Menlo, "DejaVu Sans Mono", monospace` : `${fs}px Tiny5, monospace`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const w = Math.ceil(ctx.measureText(text).width) + S * 4;
    const h = fs + S * 2;
    ctx.fillStyle = bg || 'rgba(5,8,13,0.88)';
    ctx.fillRect(snap(cx - w / 2), snap(cy - h / 2), w, h);
    ctx.fillStyle = color;
    ctx.fillRect(snap(cx - w / 2), snap(cy + h / 2) - S, w, S);
    ctx.fillText(text, Math.round(cx), Math.round(cy));
  }
  function outlinedText(text, cx, cy, color, alpha) {
    const fs = classicUI() ? Math.max(12, Math.round(C * 0.3)) : Math.max(16, Math.round(C * 0.38));
    ctx.font = classicUI() ? `bold ${fs}px Consolas, Menlo, "DejaVu Sans Mono", monospace` : `${fs}px Tiny5, monospace`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.globalAlpha = alpha;
    ctx.lineWidth = Math.max(2, S);
    ctx.strokeStyle = '#000';
    ctx.strokeText(text, Math.round(cx), Math.round(cy));
    ctx.fillStyle = color;
    ctx.fillText(text, Math.round(cx), Math.round(cy));
    ctx.globalAlpha = 1;
  }

  function drawBoard(now) {
    if (classicUI()) {
      for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) ctx.drawImage(Sprites.get((x + y) % 2 ? 'floorA' : 'floorB'), fx(x) * C, fx(y) * C, C, C);
      for (const [y, col] of [[0, 'rgba(239,68,68,0.07)'], [1, 'rgba(239,68,68,0.04)'], [6, 'rgba(59,130,246,0.04)'], [7, 'rgba(59,130,246,0.07)']]) {
        ctx.fillStyle = col;
        ctx.fillRect(0, fx(y) * C, C * N, C);
      }
      if (winterBoard()) drawSnowFloor();
      return;
    }
    // ровная «шахматка» без тяжёлой сетки, в меру тёмная
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
      const px = fx(x) * C, py = fx(y) * C, odd = (x + y) % 2;
      ctx.fillStyle = odd ? '#323a4c' : '#3a4357';
      ctx.fillRect(px, py, C, C);
      ctx.fillStyle = odd ? '#2b3242' : '#323a4c';
      ctx.fillRect(px, py + C - S, C, S);
      // редкие щербинки — пол не выглядит пустым
      const seed = (x * 7 + y * 13) % 11;
      ctx.fillRect(px + (3 + (seed % 5)) * S, py + (4 + (seed % 7)) * S, S, S);
      if (seed % 3 === 0) ctx.fillRect(px + 11 * S, py + (2 + (seed % 9)) * S, 2 * S, S);
    }
    // зоны баз
    for (const [y, col] of [[0, 'rgba(239,68,68,0.07)'], [1, 'rgba(239,68,68,0.04)'], [6, 'rgba(59,130,246,0.04)'], [7, 'rgba(59,130,246,0.07)']]) {
      ctx.fillStyle = col;
      ctx.fillRect(0, fx(y) * C, C * N, C);
    }
    if (winterBoard()) drawSnowFloor();
  }
  // ---- новогоднее оформление поля: снежинки на полу, шапки снега на стенах, снегопад
  const winterBoard = () => festiveOn() || !!(state && state.ai && state.ai.event);
  function drawSnowFloor() {
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
      const px = fx(x) * C, py = fx(y) * C, seed = (x * 31 + y * 17) % 23;
      ctx.fillStyle = 'rgba(226,240,255,0.22)';
      ctx.fillRect(px + (2 + seed % 9) * S, py + (2 + (seed * 3) % 11) * S, S, S);
      ctx.fillRect(px + (5 + (seed * 5) % 8) * S, py + (6 + (seed * 7) % 8) * S, S, S);
      if (seed % 4 === 0) { // сугробик у нижней кромки клетки
        ctx.fillStyle = 'rgba(226,240,255,0.16)';
        ctx.fillRect(px + (seed % 6) * S, py + C - 2 * S, 5 * S, S);
        ctx.fillRect(px + (seed % 6 + 1) * S, py + C - 3 * S, 3 * S, S);
      }
    }
  }
  function snowCap(px, py, seed) {
    ctx.fillStyle = '#f1f5f9';
    ctx.fillRect(px + S, py, C - 2 * S, 2 * S);
    ctx.fillStyle = '#cbd5e1';
    ctx.fillRect(px + S, py + 2 * S, C - 2 * S, S);
    ctx.fillStyle = '#f8fafc';
    for (const dx of [2, 6, 10, 13]) {
      const h = 1 + ((seed + dx) % 3);
      ctx.fillRect(px + dx * S, py + 2 * S, S, h * S);
    }
    ctx.fillStyle = '#fff';
    ctx.fillRect(px + 2 * S, py, 4 * S, S);
  }
  function drawSnowfall(dt) {
    const W = C * N;
    if (!flakes.length || flakes.W !== W) {
      flakes.length = 0; flakes.W = W;
      for (let i = 0; i < 34; i++) flakes.push({ x: Math.random() * W, y: Math.random() * W, v: 0.4 + Math.random() * 0.8, ph: Math.random() * 6, big: Math.random() < 0.25 });
    }
    for (const f of flakes) {
      f.y += f.v * C * dt * 0.9;
      f.x += Math.sin(f.ph + f.y / (C * 1.5)) * S * dt * 6;
      if (f.y > W) { f.y = -S * 2; f.x = Math.random() * W; }
      ctx.fillStyle = f.big ? 'rgba(255,255,255,0.75)' : 'rgba(226,240,255,0.55)';
      const sz = f.big ? 2 * S : S;
      ctx.fillRect(snap(f.x), snap(f.y), sz, sz);
    }
  }

  function drawHighlights(now) {
    const side = actingSide();
    const su = selUnit();
    // зона чутья Следопыта (видна при выборе — и своего, и чужого)
    if (su && R.UNIT_TYPES[su.type].detect) {
      const r = R.UNIT_TYPES[su.type].detect;
      for (let y = su.y - r; y <= su.y + r; y++) for (let x = su.x - r; x <= su.x + r; x++) {
        if (!R.inBounds(x, y) || (x === su.x && y === su.y)) continue;
        fillCell(x, y, 'rgba(34,211,238,0.07)');
        frameCell(x, y, 'rgba(34,211,238,0.22)', S, 3 * S);
      }
    }
    if (!su || !side || su.side !== side || animating) return;
    const pulse = 0.5 + 0.5 * Math.sin(now / 180);
    if (mode === 'normal') {
      if (R.canMove(view, su)) {
        for (const { x, y } of R.moveCells(view, su)) {
          if (R.rammable(view, su, x, y)) {
            fillCell(x, y, 'rgba(251,146,60,0.22)');
            frameCell(x, y, `rgba(251,146,60,${0.45 + 0.4 * pulse})`, S, S);
            continue;
          }
          fillCell(x, y, classicUI() ? 'rgba(34,211,238,0.16)' : 'rgba(34,211,238,0.26)');
          frameCell(x, y, classicUI() ? 'rgba(34,211,238,0.35)' : 'rgba(103,232,249,0.75)', S, S);
        }
      }
      if (R.canShoot(view, su)) {
        const T = R.UNIT_TYPES[su.type];
        for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
          if (R.isWall(view, x, y) || (x === su.x && y === su.y)) continue;
          if (T.bishop ? !R.diagClear(view, su, { x, y }) : !R.canFireAt(view, su, su, { x, y })) continue;
          ctx.fillStyle = classicUI() ? 'rgba(248,113,113,0.35)' : 'rgba(255,120,110,0.75)';
          ctx.fillRect(fx(x) * C + C / 2 - S, fx(y) * C + C / 2 - S, 2 * S, 2 * S);
        }
        for (const t of R.targets(view, su, 'normal')) {
          const bs = R.attackInfo(view, su, t, 'normal').backstab;
          if (!classicUI()) fillCell(t.x, t.y, 'rgba(239,68,68,0.38)');
          frameCell(t.x, t.y, bs ? `rgba(192,132,252,${0.6 + 0.4 * pulse})` : `rgba(248,80,80,${0.55 + 0.45 * pulse})`, S, 0);
          if (bs) frameCell(t.x, t.y, `rgba(192,132,252,${0.4 + 0.4 * pulse})`, S, S * 2);
        }
        if (su.item && su.item.type === 'shotgun') {
          for (const t of R.targets(view, su, 'shotgun')) frameCell(t.x, t.y, `rgba(251,146,60,${0.55 + 0.45 * pulse})`, S, S * 2);
        }
      }
    } else if (mode === 'ability') {
      for (const c of R.abilityTargets(view, su)) {
        fillCell(c.x, c.y, 'rgba(74,222,128,0.2)');
        frameCell(c.x, c.y, `rgba(74,222,128,${0.45 + 0.4 * pulse})`, S, S);
      }
    } else if (mode === 'jetpack') {
      for (const c of R.jetpackCells(view, su)) {
        fillCell(c.x, c.y, 'rgba(167,139,250,0.2)');
        frameCell(c.x, c.y, 'rgba(167,139,250,0.45)', S, S);
      }
    } else if (mode === 'mine') {
      for (const c of R.mineCells(view, su)) {
        fillCell(c.x, c.y, 'rgba(251,146,60,0.22)');
        frameCell(c.x, c.y, `rgba(251,146,60,${0.4 + 0.4 * pulse})`, S, S);
      }
    } else if (mode === 'shotgun') {
      for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
        const d = R.cheb(su, { x, y });
        if (d < 1 || d > 2 || R.isWall(view, x, y) || !R.hasLOS(view, su, { x, y })) continue;
        fillCell(x, y, 'rgba(251,146,60,0.12)');
      }
      for (const t of R.targets(view, su, 'shotgun')) frameCell(t.x, t.y, `rgba(251,146,60,${0.55 + 0.45 * pulse})`, S, 0);
    }
  }

  function drawObjects(now) {
    for (const w of view.walls) {
      ctx.fillStyle = 'rgba(0,0,0,0.45)';
      ctx.fillRect(fx(w.x) * C + 2 * S, fx(w.y) * C + 2 * S, C, C - S);
      ctx.drawImage(Sprites.get('wall'), fx(w.x) * C, fx(w.y) * C, C, C);
      if (winterBoard()) snowCap(fx(w.x) * C, fx(w.y) * C, w.x * 7 + w.y * 3);
    }
    for (const c of view.crates) {
      let yo = ((Math.floor(now / 500) + c.x + c.y) % 2) * -S;
      const t0 = crateDrops.get(c.id);
      if (t0) {
        const p = Math.min(1, (now - t0) / 380);
        yo = -Math.pow(1 - p, 2) * C * 3;
        if (p >= 1) crateDrops.delete(c.id);
      }
      const px = fx(c.x) * C, py = fx(c.y) * C;
      ctx.fillStyle = 'rgba(0,0,0,0.4)';
      ctx.fillRect(px + 3 * S, py + 14 * S, 10 * S, 2 * S);
      ctx.drawImage(c.gift ? Sprites.get('gift', c.gift) : Sprites.get('crate'), px, snap(py + yo), C, C);
    }
    for (const d of view.units) {
      if (!R.revivable(view, d) || R.unitAt(view, d.x, d.y) || !R.hasReviver(view, d.side)) continue; // надгробия — только если есть кому воскрешать
      const px = fx(d.x) * C, py = fx(d.y) * C;
      ctx.globalAlpha = 0.85;
      ctx.drawImage(Sprites.get('grave'), px, py, C, C);
      ctx.fillStyle = d.side === 'blue' ? 'rgba(59,130,246,0.7)' : 'rgba(239,68,68,0.7)';
      ctx.fillRect(px + 6 * S, py + 15 * S, 4 * S, S);
      ctx.globalAlpha = 1;
    }
    for (const m of view.mines) {
      const px = fx(m.x) * C, py = fx(m.y) * C;
      const s = Math.max(1, Math.floor(S / 2)) * 16;
      ctx.globalAlpha = 0.85;
      if (view.you && view.you !== 'both' && m.side !== view.you) frameCell(m.x, m.y, `rgba(248,113,113,${0.5 + 0.4 * Math.sin(now / 200)})`, S, 2 * S); // замечена Сапёром
      ctx.drawImage(Sprites.icon('landmine'), px + (C - s) / 2 | 0, py + (C - s) / 2 + 2 * S | 0, s, s);
      ctx.globalAlpha = 1;
      if (Math.floor(now / 400) % 2) {
        ctx.fillStyle = m.side === 'blue' ? '#60a5fa' : '#f87171';
        ctx.fillRect(px + C / 2 - S, py + C / 2 - S, 2 * S, 2 * S);
      }
      frameCell(m.x, m.y, m.side === 'blue' ? 'rgba(96,165,250,0.35)' : 'rgba(248,113,113,0.35)', S, 3 * S);
    }
  }

  function drawUnits(now) {
    const list = view.units.filter((u) => u.alive).map((u) => ({ u, p: unitPos(u, now) }));
    list.sort((a, b) => fx(a.p.y) - fx(b.p.y));
    const sel = selUnit();
    for (const { u, p } of list) {
      const gx = snap(fx(p.x) * C);
      const gy = snap(fx(p.y) * C);
      // «дыхание»: все юниты покачиваются (у ходящей стороны — чаще); турель стоит неподвижно
      const ph = u.id.charCodeAt(u.id.length - 1) + u.id.length;
      const rate = u.side === view.turn ? 420 : 640;
      const idle = !anims.has(u.id) && !R.UNIT_TYPES[u.type].static && Math.floor(now / rate + ph) % 2 === 0 ? -S : 0;
      const py = snap(gy - p.z * C + idle);
      // тень и подставка команды
      ctx.fillStyle = classicUI() ? 'rgba(0,0,0,0.45)' : 'rgba(0,0,0,0.3)';
      ctx.fillRect(gx + 3 * S, gy + 14 * S, 10 * S, 2 * S);
      if (classicUI()) {
        ctx.fillStyle = u.side === 'blue' ? 'rgba(59,130,246,0.55)' : 'rgba(239,68,68,0.55)';
        ctx.fillRect(gx + 4 * S, gy + 15 * S, 8 * S, S);
      }

      let alpha = 1;
      const stat = R.UNIT_TYPES[u.type].static || R.UNIT_TYPES[u.type].auto;
      if (u.side === view.turn && !view.winner && !stat) {
        if (!R.canUseUnit(view, u)) alpha = 0.45;
        else if (view.activated.includes(u.id) && !R.canMove(view, u) && !R.canAct(view, u)) alpha = 0.5;
      }
      if (R.isHidden(view, u)) alpha *= 0.45 + 0.1 * Math.sin(now / 300); // свой скрытый диверсант
      ctx.globalAlpha = alpha;
      const flash = (flashes.get(u.id) || 0) > now;
      ctx.drawImage(Sprites.get(u.type, u.side, flash ? 'flash' : ''), gx, py, C, C);
      if (u.poisoned > 0) {
        // отравление: зеленоватый отлив и пузырьки над головой
        ctx.globalAlpha = 0.22;
        ctx.fillStyle = '#84cc16';
        ctx.fillRect(gx + 3 * S, py + 3 * S, 10 * S, 12 * S);
        ctx.globalAlpha = 1;
        for (let k = 0; k < Math.max(1, Math.min(3, u.poisonStacks || 1)); k++) {
          const ph2 = ((now / 600) + k / 3) % 1;
          ctx.fillStyle = k % 2 ? '#84cc16' : '#d9f99d';
          ctx.fillRect(snap(gx + (4 + k * 4) * S), snap(py + (6 - ph2 * 7) * S), S, S);
        }
        ctx.globalAlpha = alpha;
      }
      if (u.burning > 0) {
        // язычки пламени у ног и на плечах
        for (let k = 0; k < 4; k++) {
          const ph3 = (now / 140 + k * 1.7 + ph) % 3;
          const fx0 = gx + (3 + k * 3) * S, fy0 = py + (13 - Math.floor(ph3 * 2) - (k % 2) * 4) * S;
          ctx.fillStyle = ph3 < 1 ? '#fde047' : ph3 < 2 ? '#fb923c' : '#ef4444';
          ctx.fillRect(fx0, fy0, S, S * (ph3 < 1 ? 2 : 1));
        }
        ctx.globalAlpha = 0.14;
        ctx.fillStyle = '#f97316';
        ctx.fillRect(gx + 3 * S, py + 3 * S, 10 * S, 12 * S);
        ctx.globalAlpha = alpha;
      }
      if (u.frozen > 0) {
        // ледяная корка: полупрозрачная заливка, рамка и кристаллы по углам
        ctx.globalAlpha = 0.38;
        ctx.fillStyle = '#a5f3fc';
        ctx.fillRect(gx + 2 * S, py + 2 * S, 12 * S, 13 * S);
        ctx.globalAlpha = 0.9;
        ctx.fillStyle = '#e0f2fe';
        for (const [cx, cy] of [[2, 2], [13, 2], [2, 14], [13, 14], [7, 1]]) ctx.fillRect(gx + cx * S, py + cy * S, S, S);
        ctx.strokeStyle = '#67e8f9';
        ctx.lineWidth = S;
        ctx.strokeRect(gx + 2.5 * S, py + 2.5 * S, 11 * S, 12 * S);
        ctx.globalAlpha = alpha;
      }
      if (u.item && u.item.type === 'shield') {
        ctx.globalAlpha = 0.45 + 0.35 * Math.sin(now / 160);
        ctx.drawImage(Sprites.get('shieldfx'), gx, py, C, C);
      }
      ctx.globalAlpha = 1;

      // полоска HP: в продвинутом виде над головой, в простом — тонкая в самом низу клетки, чтобы не закрывать юнита
      const bw = 12 * S, bx = gx + 2 * S, classic = classicUI();
      const edge = classic ? S : Math.max(1, Math.round(S / 3));
      const by = classic ? py - S : snap(gy - p.z * C) + C - S; // внизу не качается вместе с «дыханием»
      ctx.fillStyle = '#111';
      ctx.fillRect(bx - edge, by - edge, bw + 2 * edge, S + (classic ? 2 * edge : edge));
      const ratio = u.hp / u.maxHp;
      ctx.fillStyle = ratio > 0.6 ? '#4ade80' : ratio > 0.3 ? '#facc15' : '#ef4444';
      ctx.fillRect(bx, by, Math.max(S, Math.round((bw * ratio) / S) * S), S);
      // иконка лута над головой
      if (u.item) {
        const s = Math.max(1, Math.floor(S / 2));
        const sz = 16 * s;
        const ix = gx + C - sz + S;
        const iy = py - sz + 2 * S + ((Math.floor(now / 350) % 2) ? 0 : -s);
        const tier = u.item.tier || 0;
        const rc = tier === 4 ? `hsl(${(now / 4) % 360},95%,62%)` : R.RARITIES[tier].color;
        ctx.fillStyle = rc;
        ctx.fillRect(ix - 2 * s, iy - 2 * s, sz + 4 * s, sz + 4 * s);
        ctx.fillStyle = 'rgba(5,8,13,0.92)';
        ctx.fillRect(ix - s, iy - s, sz + 2 * s, sz + 2 * s);
        ctx.drawImage(Sprites.icon(u.item.type), ix, iy, sz, sz);
        if ((u.item.charges || 1) > 1) {
          const fs = Math.max(9, Math.round(C * 0.17));
          ctx.font = classicUI() ? `bold ${fs}px Consolas, Menlo, "DejaVu Sans Mono", monospace` : `${fs}px Tiny5, monospace`;
          ctx.textAlign = 'right'; ctx.textBaseline = 'bottom';
          ctx.lineWidth = Math.max(2, s); ctx.strokeStyle = '#000';
          ctx.strokeText('x' + u.item.charges, ix + sz + s, iy + sz + s);
          ctx.fillStyle = '#fff';
          ctx.fillText('x' + u.item.charges, ix + sz + s, iy + sz + s);
        }
      }
      // контузия
      if (u.slowed || u.slowNext) {
        ctx.fillStyle = Math.floor(now / 250) % 2 ? '#facc15' : '#a16207';
        ctx.fillRect(gx + S, py + 3 * S, 2 * S, S);
        ctx.fillRect(gx + S, py + 5 * S, 2 * S, S);
        ctx.fillRect(gx + 2 * S, py + 4 * S, S, S);
      }
      // индикаторы Движение/Действие у задействованного юнита
      if (u.side === view.turn && view.activated.includes(u.id) && !view.winner) {
        ctx.fillStyle = R.canMove(view, u) ? '#22d3ee' : '#334155';
        ctx.fillRect(gx + S, gy + C - 4 * S, 2 * S, 2 * S);
        ctx.fillStyle = R.canAct(view, u) ? '#f87171' : '#334155';
        ctx.fillRect(gx + S, gy + C - 7 * S, 2 * S, 2 * S);
      }
      if (sel && sel.id === u.id) {
        const o = Math.floor(now / 250) % 2 ? 0 : S;
        brackets(gx + o, gy + o, C - 2 * o, '#22d3ee', 4 * S, S);
      }
    }
  }

  function drawHover(now) {
    if (!hover || !view) return;
    const su = selUnit();
    const side = actingSide();
    brackets(fx(hover.x) * C, fx(hover.y) * C, C, 'rgba(255,255,255,0.35)', 3 * S, S);
    if (!su || !side || su.side !== side || animating) return;
    const hu = R.unitAt(view, hover.x, hover.y);
    const enemy = hu && hu.side !== su.side;
    const sp = unitPos(su, now);
    const from = { x: (fx(sp.x) + 0.5) * C, y: (fx(sp.y) + 0.5) * C };
    const dash = Math.floor(now / 40);

    const aim = (t, m, color) => {
      const inf = R.attackInfo(view, su, t, m);
      const to = cellCenter(t.x, t.y);
      if (!inf.ok) {
        label(inf.reason, to.x, fx(t.y) * C - S * 2, '#9ca3af');
        return;
      }
      pixLine(from.x, from.y, to.x, to.y, S, color, 3, dash * S);
      brackets(fx(t.x) * C - S, fx(t.y) * C - S, C + 2 * S, color, 5 * S, S);
      if (m === 'shotgun') {
        for (const [dx, dy] of R.DIR8) {
          const x = t.x + dx, y = t.y + dy;
          if (!R.inBounds(x, y)) continue;
          fillCell(x, y, 'rgba(251,146,60,0.22)', 2 * S);
          const o = R.unitAt(view, x, y);
          if (o && o !== su) {
            const c = cellCenter(x, y);
            label(o.item && o.item.type === 'shield' ? 'ЩИТ' : `-${R.itemStat('shotgun', su.item.tier, 'splash')}`, c.x, fx(y) * C - 2 * S, '#fb923c');
          }
        }
      }
      const shield = t.item && t.item.type === 'shield';
      const kill = !shield && inf.dmg >= t.hp;
      const txt = shield ? 'ЩИТ: 0 урона' : inf.backstab ? `В СПИНУ -${inf.dmg}${kill ? ' ☠' : ''}` : `-${inf.dmg} HP${kill ? ' ☠' : ''}`;
      label(txt, to.x, fx(t.y) * C - S * 2, shield ? '#22d3ee' : inf.backstab ? '#c084fc' : kill ? '#facc15' : '#f87171');
    };

    if (mode === 'normal') {
      const canRam = R.UNIT_TYPES[su.type].trample && R.canMove(view, su) && R.moveCells(view, su).some((p) => p.x === hover.x && p.y === hover.y);
      const ramEnemy = enemy && canRam && !R.attackInfo(view, su, hu, 'normal').ok;
      if (enemy && !ramEnemy) {
        const n = R.attackInfo(view, su, hu, 'normal');
        if (!n.ok && su.item && su.item.type === 'shotgun' && R.attackInfo(view, su, hu, 'shotgun').ok) aim(hu, 'shotgun', '#fb923c');
        else aim(hu, 'normal', '#f87171');
      } else if ((!hu || ramEnemy) && R.canMove(view, su)) {
        const path = R.pathTo(R.reachable(view, su), hover.x, hover.y);
        if (path && R.UNIT_TYPES[su.type].trample) {
          // подписи тарана: что сломает и кого протаранит на этом пути
          for (let i = 1; i < path.length; i++) {
            const [px, py] = path[i];
            const c = cellCenter(px, py);
            if (R.isWall(view, px, py)) label('ЛОМАЕТ', c.x, fx(py) * C - 2 * S, '#facc15');
            const o = R.unitAt(view, px, py);
            if (o && o.side !== su.side) label(`ТАРАН -${R.unitDmg(su)}`, c.x, fx(py) * C - 2 * S, '#fb923c');
          }
        }
        if (path && path.length > 1) {
          ctx.fillStyle = '#22d3ee';
          for (let i = 1; i < path.length; i++) {
            const c = cellCenter(path[i][0], path[i][1]);
            const sz = i === path.length - 1 ? 4 * S : 2 * S;
            ctx.fillRect(snap(c.x - sz / 2), snap(c.y - sz / 2), sz, sz);
          }
          const c = cellCenter(hover.x, hover.y);
          if (R.crateAt(view, hover.x, hover.y)) label('ЛУТ', c.x, fx(hover.y) * C + S * 2, '#facc15');
        }
      }
    } else if (mode === 'shotgun' && enemy) {
      aim(hu, 'shotgun', '#fb923c');
    } else if (mode === 'jetpack' && R.jetpackCells(view, su).some((c) => c.x === hover.x && c.y === hover.y)) {
      const to = cellCenter(hover.x, hover.y);
      for (let i = 1; i < 12; i++) {
        const t = i / 12;
        const x = from.x + (to.x - from.x) * t;
        const y = from.y + (to.y - from.y) * t - Math.sin(t * Math.PI) * C * 1.3;
        ctx.fillStyle = '#a78bfa';
        ctx.fillRect(snap(x - S), snap(y - S), 2 * S, 2 * S);
      }
      ctx.globalAlpha = 0.5;
      ctx.drawImage(Sprites.get(su.type, su.side), fx(hover.x) * C, fx(hover.y) * C, C, C);
      ctx.globalAlpha = 1;
    } else if (mode === 'mine' && R.mineCells(view, su).some((c) => c.x === hover.x && c.y === hover.y)) {
      const s = Math.max(1, Math.floor(S / 2)) * 16;
      ctx.globalAlpha = 0.6;
      ctx.drawImage(Sprites.icon('landmine'), fx(hover.x) * C + (C - s) / 2 | 0, fx(hover.y) * C + (C - s) / 2 | 0, s, s);
      ctx.globalAlpha = 1;
    }
  }

  // Снаряды-спрайты: [имя, вращается, размер в долях клетки]
  const PROJ_SPRITE = {
    knife: ['p_knife', true, 0.6], bone: ['p_bone', true, 0.7], syringe: ['p_syringe', false, 0.6],
    dart: ['p_dart', false, 0.55], poison: ['p_pdart', false, 0.55], skull: ['p_skull', false, 0.6, true], ice: ['p_ice', false, 0.6], punch: ['p_fist', false, 0.75], shield: ['i_shield', true, 0.6], sword: ['p_sword', false, 0.85],
  };
  function drawFx(now, dt) {
    // снаряды
    for (let i = projectiles.length - 1; i >= 0; i--) {
      const p = projectiles[i];
      const t = (now - p.t0) / p.dur;
      const a = cellCenter(p.from.x, p.from.y), b = cellCenter(p.to.x, p.to.y);
      if (t >= 1) {
        projectiles.splice(i, 1);
        const HIT = {
          shotgun: ['#fb923c', '#facc15'], knife: ['#e5e7eb', '#ef4444'], bone: ['#f8fafc', '#d1d5db'], syringe: ['#22d3ee', '#fff'],
          dart: ['#22d3ee', '#fff'], poison: ['#84cc16', '#d9f99d'], skull: ['#a78bfa', '#7c3aed', '#fff'], claw: ['#4ade80', '#ef4444'], ice: ['#a5f3fc', '#fff'], frost: ['#a5f3fc', '#67e8f9', '#fff'], scan: ['#22d3ee', '#a5f3fc', '#fff'], punch: ['#fb923c', '#9ca3af', '#fff'], shield: ['#22d3ee', '#93c5fd'], wave: ['#4ade80', '#bbf7d0'],
          bolt: ['#facc15', '#fde68a', '#fff'], sword: ['#d6e3ff', '#90ecff', '#fb007e', '#fff'], snow: ['#fff', '#e0f2fe', '#bae6fd'], gift: ['#fff', '#facc15'],
        };
        burst(b, p.kind === 'punch' ? 14 : 8, HIT[p.kind] || ['#fff', TEAM_COL[p.side] || '#fff'], 1.6);
        if (p.kind === 'punch' || p.kind === 'bone' || p.kind === 'sword') shake = Math.max(shake, 2.5);
        continue;
      }
      const hx = a.x + (b.x - a.x) * t, hy = a.y + (b.y - a.y) * t;
      if (p.kind === 'sniper') {
        pixLine(a.x, a.y, hx, hy, S, '#fde68a', 1);
        ctx.fillStyle = '#fff';
        ctx.fillRect(snap(hx - S * 1.5), snap(hy - S * 1.5), 3 * S, 3 * S);
      } else if (PROJ_SPRITE[p.kind]) {
        // предметы-снаряды: нож и кость вращаются, шприц/дротик/кулак летят остриём вперёд
        const [name, spin, scale, upright] = PROJ_SPRITE[p.kind];
        const ang = upright ? Math.sin(t * Math.PI * 4) * 0.25 : spin ? t * Math.PI * 6 : Math.atan2(b.y - a.y, b.x - a.x);
        if (p.kind === 'poison' || p.kind === 'skull') {
          // шлейф: зелёные капли яда / фиолетовая дымка за черепом
          ctx.fillStyle = p.kind === 'poison' ? '#84cc16' : '#7c3aed';
          for (let k = 1; k <= 3; k++) {
            const tk = Math.max(0, t - k * 0.08);
            ctx.fillRect(snap(a.x + (b.x - a.x) * tk - S / 2), snap(a.y + (b.y - a.y) * tk - S / 2 + (p.kind === 'poison' ? k * S : 0)), S, S);
          }
        }
        const size = C * scale;
        ctx.save();
        ctx.translate(snap(hx), snap(hy));
        ctx.rotate(ang);
        ctx.drawImage(Sprites.get(name), -size / 2, -size / 2, size, size);
        ctx.restore();
      } else if (p.kind === 'claw') {
        // зомби: три когтистых царапины поверх цели
        const n = Math.min(3, Math.floor(t * 4));
        ctx.fillStyle = '#d9f99d';
        for (let k = 0; k < n; k++) {
          for (let j = 0; j < 5; j++) ctx.fillRect(snap(b.x + (j - 2 - k * 1.5 + 1.5) * S * 1.5), snap(b.y + (j - 2) * S * 1.5), S, S);
        }
      } else if (p.kind === 'frost') {
        // ледяной луч с искрами-снежинками
        const tx = a.x + (b.x - a.x) * Math.max(0, t - 0.5), ty = a.y + (b.y - a.y) * Math.max(0, t - 0.5);
        pixLine(tx, ty, hx, hy, 3 * S, '#0891b2', 1);
        pixLine(tx, ty, hx, hy, S, '#e0f2fe', 1);
        for (let k = 0; k < 4; k++) {
          const tk = Math.max(0, t - Math.random() * 0.5);
          ctx.fillStyle = k % 2 ? '#fff' : '#a5f3fc';
          ctx.fillRect(snap(a.x + (b.x - a.x) * tk + (Math.random() - 0.5) * C * 0.3), snap(a.y + (b.y - a.y) * tk + (Math.random() - 0.5) * C * 0.3), S, S);
        }
      } else if (p.kind === 'bolt') {
        const tx = a.x + (b.x - a.x) * Math.max(0, t - 0.3), ty = a.y + (b.y - a.y) * Math.max(0, t - 0.3);
        pixLine(tx, ty, hx, hy, 4 * S, '#a16207', 1);
        pixLine(tx, ty, hx, hy, 2 * S, '#facc15', 1);
        ctx.fillStyle = '#fff';
        ctx.fillRect(snap(hx - 2 * S), snap(hy - 2 * S), 4 * S, 4 * S);
      } else if (p.kind === 'burst') {
        // очередь из трёх пуль
        for (let k = 0; k < 3; k++) {
          const tk = (t * 1.6) - k * 0.3;
          if (tk < 0 || tk > 1) continue;
          const bx = a.x + (b.x - a.x) * tk, by = a.y + (b.y - a.y) * tk;
          ctx.fillStyle = '#facc15';
          ctx.fillRect(snap(bx - S), snap(by - S), 2 * S, 2 * S);
          ctx.fillStyle = TEAM_COL[p.side] || '#fff';
          ctx.fillRect(snap(bx - S - (b.x - a.x) / Math.hypot(b.x - a.x, b.y - a.y || 1) * 2 * S), snap(by - S), S, S);
        }
      } else if (p.kind === 'wave' || p.kind === 'scan') {
        // радиоволны (Связист) и сканирующий импульс (Следопыт): дуги, расходящиеся к цели
        const ang = Math.atan2(b.y - a.y, b.x - a.x);
        for (let k = 0; k < 3; k++) {
          const tk = t - k * 0.18;
          if (tk < 0 || tk > 1) continue;
          const cx = a.x + (b.x - a.x) * tk, cy = a.y + (b.y - a.y) * tk;
          const r = C * (0.18 + 0.12 * k);
          ctx.fillStyle = p.kind === 'scan' ? (k === 0 ? '#a5f3fc' : '#22d3ee') : (k === 0 ? '#bbf7d0' : '#4ade80');
          for (let j = -3; j <= 3; j++) {
            const aa = ang + j * 0.22;
            ctx.fillRect(snap(cx + Math.cos(aa) * r - S / 2), snap(cy + Math.sin(aa) * r - S / 2), S, S);
          }
        }
      } else if (p.kind === 'snow') {
        // снежок: невысокая дуга
        const z = Math.sin(t * Math.PI) * C * 0.45;
        ctx.fillStyle = 'rgba(0,0,0,0.3)';
        ctx.fillRect(snap(hx - S), snap(hy - S), 2 * S, 2 * S);
        ctx.fillStyle = '#e0f2fe';
        ctx.fillRect(snap(hx - 1.5 * S), snap(hy - z - 1.5 * S), 3 * S, 3 * S);
        ctx.fillStyle = '#fff';
        ctx.fillRect(snap(hx - 1.5 * S), snap(hy - z - 1.5 * S), 2 * S, 2 * S);
      } else if (p.kind === 'gift') {
        // подарок летит высокой дугой
        const z = Math.sin(t * Math.PI) * C * 1.4, sz = Math.round(C * 0.6 / S) * S;
        ctx.fillStyle = 'rgba(0,0,0,0.3)';
        ctx.fillRect(snap(hx - sz / 3), snap(hy + sz / 4), Math.round(sz / 1.5), S);
        ctx.drawImage(Sprites.get('gift', p.side), snap(hx - sz / 2), snap(hy - z - sz / 2), sz, sz);
      } else if (p.kind === 'grenade') {
        const z = Math.sin(t * Math.PI) * C * 1.3;
        ctx.fillStyle = 'rgba(0,0,0,0.35)';
        ctx.fillRect(snap(hx - S), snap(hy - S), 2 * S, 2 * S);
        ctx.fillStyle = '#111';
        ctx.fillRect(snap(hx - 2 * S), snap(hy - z - 2 * S), 4 * S, 4 * S);
        ctx.fillStyle = '#15803d';
        ctx.fillRect(snap(hx - S), snap(hy - z - S), 2 * S, 2 * S);
      } else if (p.kind === 'shotgun') {
        const ang = Math.atan2(b.y - a.y, b.x - a.x);
        const len = Math.hypot(b.x - a.x, b.y - a.y) * t;
        for (let k = -2; k <= 2; k++) {
          const an = ang + k * 0.13;
          ctx.fillStyle = k % 2 ? '#facc15' : '#fb923c';
          ctx.fillRect(snap(a.x + Math.cos(an) * len - S), snap(a.y + Math.sin(an) * len - S), 2 * S, 2 * S);
        }
      } else {
        const col = TEAM_COL[p.side] || '#fff';
        const tx = a.x + (b.x - a.x) * Math.max(0, t - 0.25), ty = a.y + (b.y - a.y) * Math.max(0, t - 0.25);
        pixLine(tx, ty, hx, hy, 2 * S, col, 1);
        ctx.fillStyle = '#fff';
        ctx.fillRect(snap(hx - S), snap(hy - S), 2 * S, 2 * S);
      }
    }
    // молнии удара током
    for (let i = bolts.length - 1; i >= 0; i--) {
      const bl = bolts[i], t = (now - bl.t0) / bl.dur;
      if (t >= 1) { bolts.splice(i, 1); continue; }
      if (Math.floor(now / 45) % 3 === 0) continue; // мерцание
      for (let k = 1; k < bl.pts.length; k++) {
        const a = bl.pts[k - 1], b = bl.pts[k];
        let px = a.x, py = a.y;
        for (let j = 1; j <= 4; j++) {
          const tx = a.x + (b.x - a.x) * j / 4 + (j < 4 ? (Math.random() - 0.5) * C * 0.35 : 0);
          const ty = a.y + (b.y - a.y) * j / 4 + (j < 4 ? (Math.random() - 0.5) * C * 0.35 : 0);
          pixLine(px, py, tx, ty, 2 * S, '#60a5fa', 1);
          pixLine(px, py, tx, ty, S, '#fef9c3', 1);
          px = tx; py = ty;
        }
      }
    }
    if (winterBoard()) drawSnowfall(dt);
    // взрывы
    for (let i = booms.length - 1; i >= 0; i--) {
      const b = booms[i];
      const f = Math.floor((now - b.t0) / 90);
      if (f > 2) { booms.splice(i, 1); continue; }
      const scale = b.big ? 2 : 1;
      const size = C * scale;
      const c = cellCenter(b.x, b.y);
      ctx.drawImage(Sprites.get('boom' + (f + 1)), snap(c.x - size / 2), snap(c.y - size / 2), size, size);
    }
    // частицы
    for (let i = particles.length - 1; i >= 0; i--) {
      const p = particles[i];
      p.life += dt;
      if (p.life >= p.max) { particles.splice(i, 1); continue; }
      p.vy += p.g * dt;
      p.x += p.vx * dt; p.y += p.vy * dt;
      p.vx *= 0.96;
      const sz = p.size * S;
      ctx.globalAlpha = 1 - p.life / p.max;
      ctx.fillStyle = p.color;
      ctx.fillRect(snap(p.x), snap(p.y), sz, sz);
    }
    ctx.globalAlpha = 1;
    // всплывающие цифры
    for (let i = floats.length - 1; i >= 0; i--) {
      const f = floats[i];
      const t = (now - f.t0) / f.dur;
      if (t >= 1) { floats.splice(i, 1); continue; }
      const c = cellCenter(f.x, f.y);
      const y = c.y - C * 0.45 - t * C * 0.6;
      const col = f.rainbow ? `hsl(${(now / 3) % 360},95%,65%)` : f.color;
      outlinedText(f.text, c.x, snap(y), col, t > 0.7 ? (1 - t) / 0.3 : 1);
    }
  }

  let lastFrame = nowMs();
  function frame() {
    requestAnimationFrame(frame);
    const now = nowMs();
    const dt = Math.min(0.05, (now - lastFrame) / 1000);
    lastFrame = now;
    updateTimer(now);
    if ($('game').classList.contains('hidden')) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.fillStyle = '#05070b';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    if (!view) return;
    let ox = 0, oy = 0;
    if (shake > 0.2) {
      ox = Math.round((Math.random() * 2 - 1) * shake) * S * 0.5;
      oy = Math.round((Math.random() * 2 - 1) * shake) * S * 0.5;
      ox = snap(ox); oy = snap(oy);
      shake *= Math.pow(0.02, dt);
    } else shake = 0;
    ctx.translate(ox, oy);
    drawBoard(now);
    drawHighlights(now);
    drawObjects(now);
    drawUnits(now);
    drawHover(now);
    drawTutor(now);
    drawFx(now, dt);
  }

  function updateTimer(now) {
    if (!state || !view) return;
    const el = $('timer');
    if (state.phase !== 'game') { el.textContent = '--'; el.classList.remove('warn'); $('timerFill').style.width = '0%'; return; }
    if (state.tutorial || state.timeLimit === 0) { if (el.textContent !== '∞') { el.textContent = '∞'; el.classList.remove('warn'); $('timerFill').style.width = '100%'; } return; }
    const left = Math.max(0, deadline - now);
    const sec = Math.ceil(left / 1000);
    if (el.textContent !== String(sec)) {
      const limit = state.timeLimit || R.TURN_SECONDS;
      el.textContent = String(Math.min(sec, limit));
      $('timerFill').style.width = Math.min(100, (left / (limit * 1000)) * 100) + '%';
    }
    el.classList.toggle('warn', sec <= 10);
    if (sec <= 5 && sec > 0 && sec !== lastTickSec && actingSide()) Sound.tick();
    lastTickSec = sec;
  }

  applyUI();
  applyFestive();
  requestAnimationFrame(frame);
  updateScreens(); // меню с живым фоном видно сразу, пока идёт подключение
})();
