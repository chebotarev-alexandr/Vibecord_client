'use strict';

/* =========================================================
   Discord Lite — renderer (vanilla JS + WebRTC mesh)
   ========================================================= */

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ic = (name, cls = '') => `<svg class="ic ${cls}"><use href="#i-${name}"/></svg>`;

function hueFor(name) {
  let h = 0;
  for (const ch of String(name || '')) h = (h * 31 + ch.codePointAt(0)) % 360;
  return h;
}
const avatarStyle = (name) => `background:hsl(${hueFor(name)} 14% 26%)`;

const soundCache = {};
function playSound(name) {
  try {
    let a = soundCache[name];
    if (!a) { a = new Audio(`sounds/${name}.wav`); soundCache[name] = a; }
    a.currentTime = 0;
    a.volume = 0.7;
    const p = a.play();
    if (p && p.catch) p.catch(() => {});
  } catch {}
}

const state = {
  server: localStorage.getItem('dl-server') ||
    (location.protocol === 'http:' || location.protocol === 'https:' ? location.origin : 'http://localhost:8080'),
  token: localStorage.getItem('dl-token') || '',
  secret: localStorage.getItem('dl-secret') || '',
  me: JSON.parse(localStorage.getItem('dl-me') || 'null'),
  guilds: [],
  currentGuildId: null,
  currentChannelId: null,
  messages: {}, // channelId -> [msg]
  dms: [],            // список личных диалогов
  dmMessages: {},     // dmId -> [msg]
  currentDMId: null,  // открытый диалог
  dmMode: false,
  unread: {},         // channelId -> счётчик
  soundboard: [],     // звуки текущего сервера
  pendingAttachments: [], // загруженные, но не отправленные файлы
  sbMuted: localStorage.getItem('dl-sb-muted') === '1',
  notifySounds: localStorage.getItem('dl-notify-sound') !== '0',
  deafened: localStorage.getItem('dl-deafen') === '1',
  soundboards: {},
  soundboardOpen: false,
  ws: null,
  modalOnClose: null,
  ice: [{ urls: 'stun:stun.l.google.com:19302' }],
  voice: {
    channelId: null,
    joined: false,
    participants: [],
    members: {},    // channelId -> [participants] для всех голосовых каналов (сайдбар)
    peers: {},      // userId -> peer
    audioEls: {},   // key -> audio element
    audioMeta: {},  // key -> { peerId, kind }
    tiles: {},      // key -> tile element (kept for stable fullscreen)
    speaking: {},   // userId -> bool (кто сейчас говорит)
    speakHold: {},  // userId -> timestamp последнего «голоса»
    speakTimer: null,
  },
  volumes: {
    stream: Number.isFinite(Number(localStorage.getItem('dl-vol-stream')))
      ? Number(localStorage.getItem('dl-vol-stream'))
      : 1,
    users: JSON.parse(localStorage.getItem('dl-vol-users') || '{}'),
  },
  updater: { state: 'idle' },
  media: {
    rawMicStream: null,
    rawMicTrack: null,
    micTrack: null,
    muted: false,
    camStream: null,
    camTrack: null,
    screenStream: null,
    screenTrack: null,
    screenAudioTrack: null,
    audioCtx: null,
    rnnoiseNode: null,
    workletCache: {},
    wasmCache: {},
    simd: null,
    noiseMode: localStorage.getItem('dl-noise') || 'rnnoise',
    lastNoiseMode: 'rnnoise',
    screenRes: localStorage.getItem('dl-res') || '1080p',
    screenFps: localStorage.getItem('dl-fps') || '30',
    streamHint: localStorage.getItem('dl-stream-hint') || 'motion',
    screenStats: null,
    micDeviceId: localStorage.getItem('dl-mic') || '',
    outputDeviceId: localStorage.getItem('dl-out') || '',
  },
};

/* ---------------- utils ---------------- */

/* ---------------- диагностика ---------------- */

const diagLog = [];
function diag(msg) {
  try {
    diagLog.push(new Date().toISOString().slice(11, 19) + ' ' + msg);
    if (diagLog.length > 300) diagLog.shift();
  } catch {}
}
window.addEventListener('error', (e) => diag('JS error: ' + (e.message || e)));
window.addEventListener('unhandledrejection', (e) => diag('unhandled: ' + (e.reason && (e.reason.message || e.reason))));

function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add('hidden'), 3200);
}

function fmtTime(ts) {
  try {
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch { return ''; }
}

async function api(method, path, body) {
  const res = await fetch(state.server + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(state.token ? { Authorization: 'Bearer ' + state.token } : {}),
      ...(state.secret ? { 'X-DL-Secret': state.secret } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'HTTP ' + res.status);
  return data;
}

function fileUrl(path) {
  if (!path) return '';
  const sep = String(path).includes('?') ? '&' : '?';
  const secret = state.secret ? sep + 'secret=' + encodeURIComponent(state.secret) : '';
  return state.server + path + secret;
}

function wsSend(obj) {
  if (state.ws && state.ws.readyState === 1) {
    state.ws.send(JSON.stringify(obj));
  }
}

async function apiUpload(path, form) {
  const res = await fetch(state.server + path, {
    method: 'POST',
    headers: {
      ...(state.token ? { Authorization: 'Bearer ' + state.token } : {}),
      ...(state.secret ? { 'X-DL-Secret': state.secret } : {}),
    },
    body: form,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'HTTP ' + res.status);
  return data;
}

function audioCtx() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!playBlip._ctx) playBlip._ctx = new Ctx();
    if (playBlip._ctx.state === 'suspended') playBlip._ctx.resume().catch(() => {});
    return playBlip._ctx;
  } catch { return null; }
}

function unlockAudio() {
  audioCtx();
  try { if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission().catch(() => {}); } catch {}
}
window.addEventListener('pointerdown', unlockAudio);
window.addEventListener('keydown', unlockAudio);

// звук нового сообщения: 'channel' — один короткий тон, 'dm' — двухтональный
function playBlip(kind) {
  if (!state.notifySounds) return;
  try {
    const ctx = audioCtx();
    if (!ctx) return;
    const tones = kind === 'dm' ? [[988, 0], [1319, 0.09]] : [[784, 0], [1046, 0.05]];
    for (const [freq, delay] of tones) {
      const t0 = ctx.currentTime + delay;
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = 'sine';
      o.frequency.setValueAtTime(freq, t0);
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(0.12, t0 + 0.015);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.22);
      o.connect(g).connect(ctx.destination);
      o.start(t0);
      o.stop(t0 + 0.24);
    }
  } catch {}
}

function notify(title, body) {
  try {
    if ('Notification' in window && Notification.permission === 'granted' && !document.hasFocus()) {
      new Notification(title, { body, silent: true });
    }
  } catch {}
  try { if (!document.hasFocus()) document.title = '● ' + title; } catch {}
}

/* ---------------- modal ---------------- */

function openModal(html, onClose) {
  state.modalOnClose = onClose || null;
  $('modal').innerHTML = html;
  $('modal-backdrop').classList.remove('hidden');
}
function closeModal() {
  $('modal-backdrop').classList.add('hidden');
  $('modal').innerHTML = '';
  const cb = state.modalOnClose;
  state.modalOnClose = null;
  if (cb) cb();
}

/* ---------------- auth ---------------- */

async function doAuth(kind) {
  const server = $('auth-server').value.trim().replace(/\/+$/, '');
  const username = $('auth-username').value.trim();
  const password = $('auth-password').value;
  const secret = $('auth-secret').value.trim();
  $('auth-error').textContent = '';
  try {
    const res = await fetch(server + '/api/auth/' + kind, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(secret ? { 'X-DL-Secret': secret } : {}),
      },
      body: JSON.stringify({ username, password }),
    });
    const data = await res.json().catch(() => ({}));
    if (data.error === 'bad secret') throw new Error('Неверный ключ сервера');
    if (!res.ok) throw new Error(data.error || 'HTTP ' + res.status);
    state.server = server;
    state.token = data.token;
    state.secret = secret;
    state.me = data.user;
    localStorage.setItem('dl-server', server);
    localStorage.setItem('dl-token', state.token);
    localStorage.setItem('dl-secret', state.secret);
    localStorage.setItem('dl-me', JSON.stringify(state.me));
    await enterApp();
  } catch (e) {
    const raw = e && e.message ? e.message : String(e);
    if (raw === 'Failed to fetch' || /networkerror|load failed/i.test(raw)) {
      $('auth-error').textContent = 'Нет связи с сервером ' + server + ' — проверьте адрес, порт (8080) и фаервол';
      diag('auth fetch failed for ' + server);
    } else {
      $('auth-error').textContent = raw;
    }
  }
}

async function enterApp() {
  $('auth-view').classList.add('hidden');
  $('app-view').classList.remove('hidden');
  $('user-name').textContent = state.me.username;
  $('user-initial').textContent = (state.me.username || '?').slice(0, 1).toUpperCase();
  unlockAudio();
  try {
    await refreshMe();
  } catch (e) {
    toast('Не удалось загрузить серверы: ' + e.message);
  }
  try {
    const d = await api('GET', '/api/ice');
    if (d.iceServers && d.iceServers.length) state.ice = d.iceServers;
  } catch {}
  if (window.desktop && window.desktop.version) {
    window.desktop.version().then((v) => { state.appVersion = v; }).catch(() => {});
  }
  diag('enter app ' + state.server + ' ice=' + JSON.stringify((state.ice || []).map((x) => x.urls)));
  connectWS();
  if (state.guilds.length && !state.currentGuildId) selectGuild(state.guilds[0].id);
  loadSoundboard();
  renderAll();
  renderDMList();
}

async function refreshMe() {
  const data = await api('GET', '/api/me');
  state.guilds = data.guilds || [];
  state.dms = data.dms || [];
  state.unread = data.unread || {};
  if (data.user) state.me = data.user;
}

/* ---------------- websocket ---------------- */

function connectWS() {
  const url = state.server.replace(/^http/, 'ws') + '/ws?token=' + encodeURIComponent(state.token) +
    (state.secret ? '&secret=' + encodeURIComponent(state.secret) : '');
  let ws;
  try { ws = new WebSocket(url); } catch (e) { console.error(e); return; }
  state.ws = ws;
  ws.onmessage = (ev) => {
    try { handleWS(JSON.parse(ev.data)); } catch (e) { console.error('ws handler', e); }
  };
  ws.onopen = () => {
    diag('ws open ' + url.replace(/token=[^&]+/, 'token=***'));
    // после реконнекта подтягиваем актуальные счётчики непрочитанных
    refreshMe().then(() => { renderGuildList(); renderSidebar(); renderControls(); }).catch(() => {});
  };
  ws.onclose = (ev) => {
    diag('ws close code=' + ev.code + ' reason=' + (ev.reason || '-'));
    if (state.ws === ws) {
      setTimeout(() => { if (state.ws === ws) connectWS(); }, 1500);
    }
  };
  ws.onerror = () => { diag('ws error'); };
}

function handleWS(msg) {
  switch (msg.type) {
    case 'message': {
      const arr = (state.messages[msg.channelId] = state.messages[msg.channelId] || []);
      if (!arr.find((m) => m.id === msg.message.id)) arr.push(msg.message);
      const mine = msg.message.userId === state.me.id;
      if (!state.dmMode && msg.channelId === state.currentChannelId) {
        renderMessages();
        markChannelRead(msg.channelId);
      } else if (!mine) {
        state.unread[msg.channelId] = (state.unread[msg.channelId] || 0) + 1;
        renderChannelList();
        renderGuildList();
        const g = currentGuild();
        const ch = g && g.channels.find((c) => c.id === msg.channelId);
        playBlip('channel');
        notify('# ' + (ch ? ch.name : 'канал'), msg.message.username + ': ' + (msg.message.content || 'файл'));
      }
      break;
    }
    case 'dm_message': {
      const arr = (state.dmMessages[msg.dmId] = state.dmMessages[msg.dmId] || []);
      if (!arr.find((m) => m.id === msg.message.id)) arr.push(msg.message);
      const mine = msg.message.userId === state.me.id;
      if (state.dmMode && state.currentDMId === msg.dmId) {
        renderMessages();
        markDMRead(msg.dmId);
      } else if (!mine) {
        playBlip('dm');
        notify('ЛС · ' + msg.message.username, msg.message.content || 'файл');
      }
      refreshDMs();
      break;
    }
    case 'voice_update': {
      const parts = msg.participants || [];
      state.voice.members[msg.channelId] = parts;
      if (state.voice.channelId === msg.channelId) {
        state.voice.participants = parts;
        syncVoicePeers();
        renderVoiceView();
      }
      renderChannelList();
      break;
    }
    case 'voice_taken': {
      if (state.voice.joined) {
        leaveVoice(true);
        toast('Голос перешёл на другое устройство');
      }
      break;
    }
    case 'soundboard_update': {
      state.soundboards = state.soundboards || {};
      state.soundboards[msg.guildId] = msg.sounds || [];
      const g = currentGuild();
      if (g && g.id === msg.guildId) state.soundboard = state.soundboards[msg.guildId];
      if (state.soundboardOpen) renderSoundboardPanel();
      break;
    }
    case 'sound_play': {
      if (state.voice.joined && msg.channelId === state.voice.channelId && !state.sbMuted && !state.deafened) {
        try {
          const a = new Audio(fileUrl(msg.sound.url));
          a.volume = 0.85;
          a.play().catch(() => {});
        } catch {}
        toast('🎵 ' + msg.username + ': ' + msg.sound.name);
      }
      break;
    }
    case 'signal': {
      handleSignal(msg.from, msg.data);
      break;
    }
    case 'guild_update': {
      const g = msg.guild;
      const idx = state.guilds.findIndex((x) => x.id === g.id);
      if (idx >= 0) state.guilds[idx] = g; else state.guilds.push(g);
      if (state.currentGuildId === g.id) renderSidebar();
      renderGuildList();
      break;
    }
    case 'channel_update': {
      const g = currentGuild();
      if (g) {
        const idx = g.channels.findIndex((c) => c.id === msg.channel.id);
        if (idx >= 0) g.channels[idx] = msg.channel; else g.channels.push(msg.channel);
      }
      renderChannelList();
      if (state.currentChannelId === msg.channel.id) renderMainHeader();
      break;
    }
    case 'channel_delete': {
      const g = currentGuild();
      if (g) g.channels = g.channels.filter((c) => c.id !== msg.channelId);
      if (state.currentChannelId === msg.channelId) { state.currentChannelId = null; renderMain(); }
      renderChannelList();
      break;
    }
    case 'error': toast(msg.message); break;
  }
}

/* ---------------- guild / channel helpers ---------------- */

function currentGuild() {
  return state.guilds.find((g) => g.id === state.currentGuildId) || null;
}
function currentChannel() {
  const g = currentGuild();
  if (!g) return null;
  return g.channels.find((c) => c.id === state.currentChannelId) || null;
}
const PERM = {
  VIEW: 1, READ: 2, SEND: 4, ATTACH: 8, MANAGE_MSG: 16,
  CONNECT: 32, SPEAK: 64, STREAM: 128, SOUND: 256,
  MANAGE_CH: 512, MANAGE_ROLES: 1024, MANAGE_GUILD: 2048, ADMIN: 4096,
};

const PERM_LIST = [
  ['VIEW', 'Видеть канал'],
  ['READ', 'Читать историю'],
  ['SEND', 'Писать сообщения'],
  ['ATTACH', 'Прикреплять файлы'],
  ['MANAGE_MSG', 'Удалять сообщения'],
  ['CONNECT', 'Подключаться к голосу'],
  ['SPEAK', 'Говорить'],
  ['STREAM', 'Стримить и камеру'],
  ['SOUND', 'Использовать саундпад'],
  ['MANAGE_CH', 'Управлять каналами'],
  ['MANAGE_ROLES', 'Управлять ролями'],
  ['MANAGE_GUILD', 'Управлять сервером'],
  ['ADMIN', 'Администратор'],
];

function hasPerm(bit, ch) {
  const g = currentGuild();
  if (!g) return false;
  const perms = (ch && typeof ch.myPerms === 'number') ? ch.myPerms : (g.myPerms || 0);
  if (perms & PERM.ADMIN) return true;
  return (perms & bit) !== 0;
}

function canManageGuild() { const g = currentGuild(); return !!g && ((g.myPerms || 0) & (PERM.MANAGE_GUILD | PERM.ADMIN)) !== 0; }
function canManageRoles() { const g = currentGuild(); return !!g && ((g.myPerms || 0) & (PERM.MANAGE_ROLES | PERM.ADMIN)) !== 0; }

function selectGuild(id) {
  state.currentGuildId = id;
  state.currentChannelId = null;
  state.dmMode = false;
  state.currentDMId = null;
  renderAll();
  renderDMList();
  loadSoundboard();
}

function selectChannel(id) {
  state.dmMode = false;
  state.currentDMId = null;
  state.currentChannelId = id;
  openMainMobile();
  const ch = currentChannel();
  renderAll();
  if (ch && ch.type === 'voice') return;
  // история грузится асинхронно — обязательно перерисовать, когда она приедет
  loadMessages(id).then(() => {
    if (state.currentChannelId !== id || state.dmMode) return;
    renderMessages();
    if (ch && ch.type === 'text') markChannelRead(id);
  });
}

/* ---------------- мобильная навигация ---------------- */

function openMainMobile() {
  const v = $('app-view');
  if (v) v.classList.add('mob-chat');
}
function closeMainMobile() {
  const v = $('app-view');
  if (v) v.classList.remove('mob-chat');
}

/* ---------------- rendering ---------------- */

function renderAll() {
  renderGuildList();
  renderSidebar();
  renderMain();
  renderControls();
  renderVoiceView();
}

function guildUnread(g) {
  let n = 0;
  for (const c of g.channels || []) if (c.type === 'text') n += state.unread[c.id] || 0;
  return n;
}

function renderGuildList() {
  const el = $('guild-list');
  el.innerHTML = state.guilds
    .map((g) => {
      const unread = guildUnread(g);
      return `<div class="guild-icon ${g.id === state.currentGuildId && !state.dmMode ? 'active' : ''}" data-gid="${g.id}" title="${esc(g.name)}">${esc((g.name || '?').slice(0, 1).toUpperCase())}${unread ? '<span class="g-dot"></span>' : ''}</div>`;
    })
    .join('');
  el.querySelectorAll('.guild-icon').forEach((node) => {
    node.onclick = () => selectGuild(node.dataset.gid);
  });
  const dmBtn = $('btn-dms');
  if (dmBtn) {
    dmBtn.classList.toggle('active', !!state.dmMode);
    const n = dmTotalUnread();
    dmBtn.innerHTML = ic('chat') + (n ? `<span class="rail-badge">${n > 99 ? '99+' : n}</span>` : '');
  }
}

function accentFor(name) { return `hsl(${hueFor(name)} 55% 60%)`; }

function avatarHtml(user, cls) {
  const name = (user && user.username) || '?';
  if (user && user.avatar) {
    return `<span class="${cls} has-img"><img src="${esc(fileUrl(user.avatar))}" alt=""></span>`;
  }
  const accent = (user && user.accent) || accentFor(name);
  return `<span class="${cls}" style="background:${esc(accent)}22;color:${esc(accent)};border:1px solid ${esc(accent)}55">${esc(name.slice(0, 1).toUpperCase())}</span>`;
}

function renderSidebar() {
  const g = currentGuild();
  const dmMode = !!state.dmMode;
  $('channel-list').classList.toggle('hidden', dmMode);
  $('dm-list').classList.toggle('hidden', !dmMode);
  $('guild-tools').classList.toggle('hidden', dmMode || !g);
  $('btn-add-channel').classList.toggle('hidden', dmMode);
  $('btn-new-dm').classList.toggle('hidden', !dmMode);

  if (dmMode) {
    $('guild-name').textContent = 'Личные сообщения';
    $('invite-box').classList.add('hidden');
    $('invite-code').textContent = '—';
    renderDMList();
    return;
  }
  $('invite-box').classList.remove('hidden');
  if (!g) {
    $('guild-name').textContent = '—';
    $('invite-code').textContent = '—';
    $('channel-list').innerHTML = '';
    $('btn-add-channel').disabled = true;
    return;
  }
  $('guild-name').textContent = g.name;
  $('invite-code').textContent = g.inviteCode || '—';
  $('btn-add-channel').disabled = !hasPerm(PERM.MANAGE_CH);
  $('btn-roles').classList.toggle('hidden', !canManageRoles());
  renderChannelList();
}

function sortedChannels(g) {
  const order = (c) => (c.type === 'text' ? 0 : 1) * 1000 + (c.position || 0);
  return [...g.channels].sort((a, b) => order(a) - order(b));
}

function memberRowHtml(p) {
  const you = p.userId === state.me.id;
  const icons = (p.mic ? ic('mic', 'ic-sm') : ic('mic-off', 'ic-sm off'))
    + (p.cam ? ic('video', 'ic-sm') : '')
    + (p.screen ? ic('monitor', 'ic-sm') : '');
  const sub = you ? 'вы' : (p.bio ? p.bio : (p.mic ? 'в канале' : 'микрофон выкл'));
  const vol = you
    ? ''
    : `<input class="mem-vol" type="range" min="0" max="100" value="${Math.round(volumeFor('mic', p.userId) * 100)}" data-uid="${esc(p.userId)}" title="Громкость: ${esc(p.username)}">`;
  const dm = you
    ? ''
    : `<button class="mem-dm" data-uid="${esc(p.userId)}" title="Написать в личные">${ic('chat', 'ic-sm')}</button>`;
  const speaking = !!(state.voice.speaking && state.voice.speaking[p.userId]);
  return `<div class="member ${you ? 'me' : ''} ${speaking ? 'speaking' : ''}" data-uid="${esc(p.userId)}" title="${esc(p.username)}${p.bio ? ' — ' + esc(p.bio) : ''}">
    <span class="speak-dot ${speaking ? 'on' : ''}" title="Говорит"></span>
    ${avatarHtml(p, 'mem-avatar')}
    <span class="mem-meta">
      <span class="mem-name">${esc(p.username)}${you ? ' (вы)' : ''}</span>
      <span class="mem-sub">${esc(sub)}</span>
    </span>
    <span class="mem-icons">${icons}</span>
    ${dm}
    ${vol}
  </div>`;
}

async function startDM(userId) {
  if (!userId || userId === state.me.id) return;
  try {
    const d = await api('POST', `/api/dms/${userId}`, {});
    await refreshDMs();
    openDM(d.id);
  } catch (e) {
    toast('Не удалось открыть диалог: ' + e.message);
  }
}

function renderChannelList() {
  const g = currentGuild();
  const el = $('channel-list');
  if (!g) { el.innerHTML = ''; return; }
  el.innerHTML = sortedChannels(g)
    .map((c) => {
      const icon = c.type === 'text' ? ic('hash') : ic('volume');
      const members = c.type === 'voice' ? (state.voice.members[c.id] || []) : [];
      const membersHtml = members.length
        ? `<div class="channel-members">${members.map(memberRowHtml).join('')}</div>`
        : '';
      const unread = c.type === 'text' ? (state.unread[c.id] || 0) : 0;
      const badge = unread ? `<span class="ch-badge">${unread > 99 ? '99+' : unread}</span>` : '';
      const canManage = hasPerm(PERM.MANAGE_CH, c);
      return `<div class="channel-block">
        <div class="channel-row ${c.id === state.currentChannelId && !state.dmMode ? 'active' : ''} ${unread ? 'unread' : ''}" data-cid="${c.id}">
          <span class="ch-icon">${icon}</span>
          <span class="ch-name">${esc(c.name)}</span>
          ${badge}
          ${canManage ? `<button class="ch-gear" data-gear="${c.id}" title="Настройки канала">${ic('gear', 'ic-sm')}</button>` : ''}
        </div>
        ${membersHtml}
      </div>`;
    })
    .join('');
  // обработчик на весь блок: и строку канала, и список участников под ним
  el.querySelectorAll('.channel-block').forEach((block) => {
    block.onclick = (ev) => {
      const t = ev.target;
      const closest = (sel) => (t && t.closest ? t.closest(sel) : null);
      const gear = closest('.ch-gear');
      if (gear) { openChannelSettings(gear.dataset.gear); return; }
      const dmBtn = closest('.mem-dm');
      if (dmBtn) { ev.stopPropagation(); startDM(dmBtn.dataset.uid); return; }
      const member = closest('.member');
      if (member) {
        const uid = member.dataset.uid;
        if (uid && uid !== state.me.id) openProfile(uid);
        return;
      }
      const row = closest('.channel-row');
      if (row) selectChannel(row.dataset.cid);
    };
  });
  el.querySelectorAll('.mem-vol').forEach((inp) => {
    inp.onclick = (ev) => ev.stopPropagation();
    inp.oninput = (ev) => {
      ev.stopPropagation();
      setUserVolume(inp.dataset.uid, Number(inp.value) / 100);
    };
  });
}

/* ---------------- личные сообщения ---------------- */

function renderDMList() {
  const el = $('dm-list');
  if (!el) return;
  const dms = state.dms || [];
  if (!dms.length) {
    el.innerHTML = '<div class="dm-empty">Пока нет диалогов</div>';
    return;
  }
  el.innerHTML = dms
    .map((d) => {
      const active = state.dmMode && state.currentDMId === d.id;
      const unread = d.unread || 0;
      return `<div class="dm-row ${active ? 'active' : ''}" data-dmid="${d.id}">
        ${avatarHtml({ username: d.username, avatar: d.avatar, accent: d.accent }, 'dm-avatar')}
        <span class="dm-info">
          <span class="dm-name">${esc(d.username)}</span>
          <span class="dm-last">${esc(d.lastMessage || 'нет сообщений')}</span>
        </span>
        ${unread ? `<span class="ch-badge">${unread > 99 ? '99+' : unread}</span>` : ''}
      </div>`;
    })
    .join('');
  el.querySelectorAll('.dm-row').forEach((node) => {
    node.onclick = () => openDM(node.dataset.dmid);
  });
}

function dmTotalUnread() {
  return (state.dms || []).reduce((n, d) => n + (d.unread || 0), 0);
}

function refreshDMs() {
  return api('GET', '/api/dms')
    .then((data) => {
      state.dms = data.dms || [];
      renderDMList();
      renderGuildList();
      if (state.dmMode) renderSidebar();
    })
    .catch(() => {});
}

async function openDM(dmId) {
  if (!(state.dms || []).some((d) => d.id === dmId)) {
    try { await refreshDMs(); } catch {}
  }
  state.dmMode = true;
  state.currentDMId = dmId;
  state.currentChannelId = null;
  openMainMobile();
  renderSidebar();
  renderMain();
  renderGuildList();
  try {
    const data = await api('GET', `/api/dms/${dmId}/messages`);
    state.dmMessages[dmId] = data.messages || [];
  } catch (e) {
    toast('Не удалось загрузить диалог: ' + e.message);
  }
  if (state.currentDMId !== dmId || !state.dmMode) return;
  renderMessages();
  markDMRead(dmId);
}

function markDMRead(dmId) {
  const d = (state.dms || []).find((x) => x.id === dmId);
  if (d) d.unread = 0;
  api('POST', `/api/dms/${dmId}/read`, {}).then(() => { renderDMList(); renderGuildList(); }).catch(() => {});
}

function markChannelRead(channelId) {
  if (!state.unread[channelId]) return;
  state.unread[channelId] = 0;
  api('POST', `/api/channels/${channelId}/read`, {}).catch(() => {});
  renderChannelList();
  renderGuildList();
}

function openNewDM() {
  // собрать всех известных пользователей из гильдий
  const people = new Map();
  for (const g of state.guilds) {
    for (const m of g.members || []) {
      if (m.userId !== state.me.id) people.set(m.userId, m);
    }
  }
  const list = [...people.values()];
  openModal(`
    <h2>Новый диалог</h2>
    ${list.length ? `<div class="dm-pick">${list
      .map((u) => `<button class="dm-pick-row" data-uid="${esc(u.userId)}">
        ${avatarHtml(u, 'dm-avatar')}<span>${esc(u.username)}</span></button>`)
      .join('')}</div>` : '<div class="m-note">Пока не с кем переписываться — вступи в сервер</div>'}
    <div class="m-actions"><button class="m-cancel" id="m-cancel">Закрыть</button></div>
  `);
  $('m-cancel').onclick = closeModal;
  document.querySelectorAll('.dm-pick-row').forEach((b) => {
    b.onclick = async () => {
      try {
        const d = await api('POST', `/api/dms/${b.dataset.uid}`, {});
        closeModal();
        await refreshDMs();
        openDM(d.id);
      } catch (e) { toast(e.message); }
    };
  });
}

function renderMainHeader() {
  if (state.dmMode) {
    const d = (state.dms || []).find((x) => x.id === state.currentDMId);
    $('main-title').innerHTML = ic('chat') + `<span>${esc(d ? d.username : 'Личные сообщения')}</span>`;
    $('main-sub').textContent = 'личный диалог';
    return;
  }
  const ch = currentChannel();
  const g = currentGuild();
  if (!ch) {
    $('main-title').textContent = g ? g.name : '—';
    $('main-sub').textContent = '';
    return;
  }
  $('main-title').innerHTML = (ch.type === 'text' ? ic('hash') : ic('volume')) + `<span>${esc(ch.name)}</span>`;
  if (ch.type === 'voice') {
    const parts = [];
    parts.push('голос: ' + (hasPerm(PERM.CONNECT, ch) ? 'да' : 'нет'));
    parts.push('микрофон: ' + (hasPerm(PERM.SPEAK, ch) ? 'да' : 'нет'));
    parts.push('стрим: ' + (hasPerm(PERM.STREAM, ch) ? 'да' : 'нет'));
    parts.push('саундпад: ' + (hasPerm(PERM.SOUND, ch) ? 'да' : 'нет'));
    $('main-sub').textContent = parts.join(' · ');
  } else {
    $('main-sub').textContent = hasPerm(PERM.SEND, ch) ? '' : 'только чтение';
  }
}

function renderMain() {
  renderMainHeader();
  const ch = currentChannel();
  const chat = $('chat-view');
  const voice = $('voice-view');
  if (state.dmMode) {
    voice.classList.add('hidden');
    chat.classList.remove('hidden');
    renderMessages();
    return;
  }
  if (ch && ch.type === 'voice') {
    chat.classList.add('hidden');
    voice.classList.remove('hidden');
    renderVoiceView();
  } else if (ch && ch.type === 'text') {
    voice.classList.add('hidden');
    chat.classList.remove('hidden');
    renderMessages();
  } else {
    chat.classList.add('hidden');
    voice.classList.add('hidden');
  }
}

function renderUserBadge() {
  const el = $('user-avatar');
  if (!el) return;
  const u = state.me || {};
  if (u.avatar) {
    el.innerHTML = `<img src="${esc(fileUrl(u.avatar))}" alt=""><span class="live-dot"></span>`;
    el.style.background = '';
    el.style.color = '';
  } else if (u.accent) {
    el.innerHTML = `<span id="user-initial">${esc((u.username || '?').slice(0, 1).toUpperCase())}</span><span class="live-dot"></span>`;
    el.style.background = u.accent + '22';
    el.style.color = u.accent;
  }
}

function renderControls() {
  const m = state.media;
  const micBtn = $('btn-mic');
  micBtn.classList.toggle('on', !m.muted && !state.deafened);
  micBtn.classList.toggle('off', m.muted || state.deafened);
  micBtn.innerHTML = ic(m.muted || state.deafened ? 'mic-off' : 'mic');
  micBtn.title = state.deafened ? 'Микрофон (всё заглушено)' : (m.muted ? 'Включить микрофон' : 'Выключить микрофон');
  const deaf = $('btn-deafen');
  if (deaf) {
    deaf.classList.toggle('off', !!state.deafened);
    deaf.classList.toggle('on', !state.deafened);
    deaf.title = state.deafened ? 'Включить звук' : 'Заглушить микрофон и весь звук';
  }
  $('user-panel').classList.toggle('in-voice', !!state.voice.joined);
  $('btn-cam').classList.toggle('on', !!m.camTrack);
  $('btn-screen').classList.toggle('on', !!m.screenTrack);
  const noiseOn = m.noiseMode && m.noiseMode !== 'off';
  $('btn-noise').classList.toggle('on', !!noiseOn);
  $('btn-noise').classList.toggle('off', !noiseOn);
  $('btn-noise').title = 'Шумоподавление: ' + (NOISE_MODES[m.noiseMode] ? NOISE_MODES[m.noiseMode].label : m.noiseMode);
  renderUserBadge();
}

/* ---------------- chat ---------------- */

async function loadMessages(channelId) {
  try {
    const data = await api('GET', `/api/channels/${channelId}/messages`);
    state.messages[channelId] = data.messages || [];
  } catch (e) {
    toast('Не удалось загрузить сообщения: ' + e.message);
  }
}

function currentMessageList() {
  if (state.dmMode) return state.dmMessages[state.currentDMId] || [];
  const ch = currentChannel();
  return (ch && state.messages[ch.id]) || [];
}

function msgAvatar(m) {
  if (m.avatar) return `<div class="m-avatar"><img src="${esc(fileUrl(m.avatar))}" alt=""></div>`;
  const accent = m.accent || accentFor(m.username);
  return `<div class="m-avatar" style="background:${esc(accent)}22;color:${esc(accent)}">${esc((m.username || '?').slice(0, 1).toUpperCase())}</div>`;
}

function attachHtml(m) {
  const items = m.attachments || [];
  if (!items.length) return '';
  return `<div class="m-atts">${items
    .map((a) => {
      const url = fileUrl(a.url);
      const mime = a.mime || '';
      if (mime.startsWith('image/')) {
        return `<img class="m-img" src="${esc(url)}" data-full="${esc(url)}" alt="${esc(a.name)}">`;
      }
      if (mime.startsWith('audio/')) return `<audio class="m-audio" controls src="${esc(url)}"></audio>`;
      if (mime.startsWith('video/')) return `<video class="m-video" controls src="${esc(url)}"></video>`;
      return `<a class="m-file" href="${esc(url)}" target="_blank" download="${esc(a.name)}">${ic('paperclip', 'ic-sm')}${esc(a.name)}</a>`;
    })
    .join('')}</div>`;
}

function renderMessages() {
  const el = $('messages');
  const arr = currentMessageList();
  let prev = null;
  el.innerHTML = arr.length
    ? arr
        .map((m) => {
          const t = new Date(m.createdAt).getTime();
          const grouped = !!prev && prev.username === m.username && t - prev.t < 5 * 60 * 1000;
          prev = { username: m.username, t };
          const head = grouped
            ? ''
            : `<div class="m-head"><span class="m-author">${esc(m.username)}</span><span class="m-time">${fmtTime(m.createdAt)}</span></div>`;
          return `<div class="msg ${grouped ? 'grouped' : 'first'}" data-uid="${esc(m.userId)}">
      ${msgAvatar(m)}
      <div class="m-body">
        ${head}
        <div class="m-text">${esc(m.content)}</div>
        ${attachHtml(m)}
      </div>
    </div>`;
        })
        .join('')
    : '<div class="chat-empty">Пока пусто</div>';
  el.querySelectorAll('.m-img').forEach((img) => {
    img.onclick = () => openLightbox(img.dataset.full);
  });
  el.querySelectorAll('.msg').forEach((node) => {
    const open = (ev) => {
      const uid = node.dataset.uid;
      if (uid && uid !== state.me.id && ev.target.closest('.m-avatar, .m-author')) openProfile(uid);
    };
    node.onclick = open;
  });
  el.scrollTop = el.scrollHeight;
  const input = $('chat-input');
  if (input) {
    const canWrite = state.dmMode || (currentChannel() && currentChannel().type === 'text' && hasPerm(PERM.SEND, currentChannel()));
    input.disabled = !canWrite;
    input.placeholder = canWrite ? 'Сообщение' : 'Нет права писать в этот канал';
  }
}

function openLightbox(url) {
  const lb = $('lightbox');
  $('lightbox-img').src = url;
  lb.classList.remove('hidden');
  lb.onclick = () => lb.classList.add('hidden');
}

function renderAttachPreview() {
  const el = $('attach-preview');
  if (!el) return;
  const items = state.pendingAttachments;
  if (!items.length) {
    el.classList.add('hidden');
    el.innerHTML = '';
    return;
  }
  el.classList.remove('hidden');
  el.innerHTML = items
    .map((a, i) => `<span class="att-chip"><svg class="ic ic-sm"><use href="#i-paperclip"/></svg>${esc(a.name)}<button class="att-del" data-i="${i}" title="Убрать">✕</button></span>`)
    .join('');
  el.querySelectorAll('.att-del').forEach((b) => {
    b.onclick = () => {
      state.pendingAttachments.splice(Number(b.dataset.i), 1);
      renderAttachPreview();
    };
  });
}

async function uploadFiles(files) {
  for (const f of files) {
    if (f.size > 25 * 1024 * 1024) {
      toast(`«${f.name}» больше 25 МБ`);
      continue;
    }
    const form = new FormData();
    form.append('file', f);
    try {
      const att = await apiUpload('/api/upload', form);
      state.pendingAttachments.push(att);
    } catch (e) {
      toast('Загрузка: ' + e.message);
    }
  }
  renderAttachPreview();
}

function sendChat() {
  const input = $('chat-input');
  const text = input.value.trim();
  const atts = state.pendingAttachments.map((a) => a.id);
  if (!text && !atts.length) return;
  if (state.dmMode) {
    if (!state.currentDMId) return;
    wsSend({ type: 'dm', dmId: state.currentDMId, content: text, attachmentIds: atts });
  } else {
    const ch = currentChannel();
    if (!ch || ch.type !== 'text') return;
    wsSend({ type: 'text', channelId: ch.id, content: text, attachmentIds: atts });
  }
  input.value = '';
  state.pendingAttachments = [];
  renderAttachPreview();
}

/* ---------------- guild / channel modals ---------------- */

function openCreateGuild() {
  openModal(`
    <h2>Создать сервер</h2>
    <label>Название</label>
    <input id="new-guild-name" placeholder="Мой сервер" spellcheck="false">
    <div class="m-actions">
      <button class="m-cancel" id="m-cancel">Отмена</button>
      <button class="primary" id="m-ok">Создать</button>
    </div>
  `);
  $('m-cancel').onclick = closeModal;
  $('m-ok').onclick = async () => {
    const name = $('new-guild-name').value.trim() || 'My server';
    try {
      const g = await api('POST', '/api/guilds', { name });
      const idx = state.guilds.findIndex((x) => x.id === g.id);
      if (idx >= 0) state.guilds[idx] = g; else state.guilds.push(g);
      state.currentGuildId = g.id;
      state.currentChannelId = null;
      closeModal();
      renderAll();
    } catch (e) { toast(e.message); }
  };
}

function openJoinGuild() {
  openModal(`
    <h2>Войти по коду</h2>
    <label>Инвайт-код</label>
    <input id="join-code" placeholder="напр. 366e335b" spellcheck="false">
    <div class="m-actions">
      <button class="m-cancel" id="m-cancel">Отмена</button>
      <button class="primary" id="m-ok">Войти</button>
    </div>
  `);
  $('m-cancel').onclick = closeModal;
  $('m-ok').onclick = async () => {
    const code = $('join-code').value.trim();
    if (!code) return;
    try {
      const g = await api('POST', '/api/guilds/join', { code });
      const idx = state.guilds.findIndex((x) => x.id === g.id);
      if (idx >= 0) state.guilds[idx] = g; else state.guilds.push(g);
      state.currentGuildId = g.id;
      state.currentChannelId = null;
      closeModal();
      renderAll();
    } catch (e) { toast(e.message); }
  };
}

function openCreateChannel() {
  const g = currentGuild();
  if (!g || !hasPerm(PERM.MANAGE_CH)) { toast('Нужно право «Управлять каналами»'); return; }
  openModal(`
    <h2>Новый канал</h2>
    <label>Название</label>
    <input id="new-ch-name" placeholder="напр. Общий" spellcheck="false">
    <label>Тип</label>
    <select id="new-ch-type">
      <option value="text">Текстовый</option>
      <option value="voice">Голосовой</option>
    </select>
    <div class="m-note">Права доступа настраиваются после создания — шестерёнка у канала</div>
    <div class="m-actions">
      <button class="m-cancel" id="m-cancel">Отмена</button>
      <button class="primary" id="m-ok">Создать</button>
    </div>
  `);
  $('m-cancel').onclick = closeModal;
  $('m-ok').onclick = async () => {
    const name = $('new-ch-name').value.trim();
    if (!name) { toast('Укажи название'); return; }
    try {
      const ch = await api('POST', `/api/guilds/${g.id}/channels`, { name, type: $('new-ch-type').value });
      const idx = g.channels.findIndex((c) => c.id === ch.id);
      if (idx >= 0) g.channels[idx] = ch; else g.channels.push(ch);
      closeModal();
      renderSidebar();
    } catch (e) { toast(e.message); }
  };
}

function openChannelSettings(channelId) {
  const g = currentGuild();
  const ch = g && g.channels.find((c) => c.id === channelId);
  if (!ch) return;
  if (!hasPerm(PERM.MANAGE_CH, ch)) { toast('Нужно право «Управлять каналами»'); return; }
  const ov = ch.overwrites || {};
  const roleOv = ov.roles || {};
  const roles = g.roles || [];
  const cellState = (rid, bit) => {
    const o = roleOv[rid] || {};
    if ((o.deny || 0) & bit) return 'deny';
    if ((o.allow || 0) & bit) return 'allow';
    return 'inherit';
  };
  const header = `<tr><td></td>${roles.map((r) => `<th title="${esc(r.name)}">${esc(r.name)}</th>`).join('')}</tr>`;
  const rows = PERM_LIST.map(([key, label]) => {
    const bit = PERM[key];
    const cells = roles
      .map((r) => {
        const st = cellState(r.id, bit);
        return `<td><select class="ov-cell" data-role="${r.id}" data-perm="${key}" title="${esc(label)} — ${esc(r.name)}">
          <option value="inherit" ${st === 'inherit' ? 'selected' : ''}>—</option>
          <option value="allow" ${st === 'allow' ? 'selected' : ''}>✓</option>
          <option value="deny" ${st === 'deny' ? 'selected' : ''}>✕</option>
        </select></td>`;
      })
      .join('');
    return `<tr><td class="ov-label">${label}</td>${cells}</tr>`;
  }).join('');

  openModal(`
    <h2>Настройки канала «${esc(ch.name)}»</h2>
    <label>Название</label>
    <input id="cs-name" value="${esc(ch.name)}" spellcheck="false">
    <label>Права ролей в этом канале</label>
    <div class="ov-wrap"><table class="ov-table">${header}${rows}</table></div>
    <div class="m-note">— как в гильдии · ✓ разрешить · ✕ запретить</div>
    <div class="m-actions">
      <button class="m-cancel danger" id="cs-del">Удалить канал</button>
      <button class="m-cancel" id="m-cancel">Отмена</button>
      <button class="primary" id="m-ok">Сохранить</button>
    </div>
  `);
  $('m-cancel').onclick = closeModal;
  $('m-ok').onclick = async () => {
    const rolesMap = {};
    for (const r of roles) rolesMap[r.id] = { allow: 0, deny: 0 };
    document.querySelectorAll('.ov-cell').forEach((sel) => {
      const rid = sel.dataset.role;
      const bit = PERM[sel.dataset.perm];
      if (!bit || !rolesMap[rid]) return;
      if (sel.value === 'allow') rolesMap[rid].allow |= bit;
      else if (sel.value === 'deny') rolesMap[rid].deny |= bit;
    });
    for (const k of Object.keys(rolesMap)) {
      if (!rolesMap[k].allow && !rolesMap[k].deny) delete rolesMap[k];
    }
    try {
      const updated = await api('PATCH', `/api/channels/${ch.id}`, {
        name: $('cs-name').value.trim() || ch.name,
        overwrites: { roles: rolesMap, members: ov.members || {} },
      });
      const idx = g.channels.findIndex((c) => c.id === updated.id);
      if (idx >= 0) g.channels[idx] = updated;
      closeModal();
      renderSidebar();
      renderMainHeader();
      toast('Канал обновлён');
    } catch (e) { toast(e.message); }
  };
  $('cs-del').onclick = async () => {
    if (!confirm('Удалить канал «' + ch.name + '»?')) return;
    try {
      await api('DELETE', `/api/channels/${ch.id}`);
      g.channels = g.channels.filter((c) => c.id !== ch.id);
      if (state.currentChannelId === ch.id) state.currentChannelId = null;
      closeModal();
      renderAll();
    } catch (e) { toast(e.message); }
  };
}

/* ---------------- роли и участники ---------------- */

function rolePermsHtml(role) {
  return PERM_LIST.map(([k, label]) =>
    `<label class="perm-chk"><input type="checkbox" class="rp" data-rid="${role.id}" data-perm="${k}"
      ${(role.permissions & PERM[k]) ? 'checked' : ''} ${k === 'ADMIN' && role.everyone ? 'disabled' : ''}><span>${label}</span></label>`).join('');
}

function openRoles() {
  const g = currentGuild();
  if (!g) return;
  if (!canManageRoles()) { toast('Нужно право «Управлять ролями»'); return; }
  const roles = g.roles || [];
  openModal(`
    <h2>Роли сервера «${esc(g.name)}»</h2>
    <div class="roles-list">
      ${roles
        .map((r) => `<div class="role-card" data-rid="${r.id}">
          <div class="role-head">
            <input type="color" class="role-color" value="${esc(r.color || '#8a847a')}" ${r.everyone ? 'disabled' : ''}>
            <input class="role-name" value="${esc(r.name)}" ${r.everyone ? 'disabled' : ''}>
            ${r.everyone ? '<span class="role-tag">база</span>' : `<button class="mini role-del" data-rid="${r.id}">Удалить</button>`}
          </div>
          <div class="role-perms">${rolePermsHtml(r)}</div>
        </div>`)
        .join('')}
    </div>
    <div class="m-actions">
      <button class="mini" id="btn-new-role">+ Роль</button>
      <button class="m-cancel" id="m-cancel">Закрыть</button>
      <button class="primary" id="m-ok">Сохранить</button>
    </div>
  `);
  $('m-cancel').onclick = closeModal;
  $('btn-new-role').onclick = async () => {
    const name = prompt('Название роли');
    if (!name) return;
    try {
      const gv = await api('POST', `/api/guilds/${g.id}/roles`, { name, color: '#7c5cff', permissions: 0 });
      applyGuild(gv);
      openRoles();
    } catch (e) { toast(e.message); }
  };
  $('m-ok').onclick = async () => {
    try {
      for (const r of roles) {
        const card = document.querySelector(`.role-card[data-rid="${r.id}"]`);
        if (!card) continue;
        const nameEl = card.querySelector('.role-name');
        const colorEl = card.querySelector('.role-color');
        let perms = 0;
        card.querySelectorAll('.rp').forEach((cb) => {
          if (cb.checked) perms |= PERM[cb.dataset.perm];
        });
        const body = { permissions: perms, color: colorEl ? colorEl.value : r.color };
        if (!r.everyone && nameEl) body.name = nameEl.value.trim() || r.name;
        const gv = await api('PATCH', `/api/roles/${r.id}`, body);
        applyGuild(gv);
      }
      closeModal();
      renderSidebar();
      toast('Роли сохранены');
    } catch (e) { toast(e.message); }
  };
  document.querySelectorAll('.role-del').forEach((b) => {
    b.onclick = async (ev) => {
      ev.stopPropagation();
      if (!confirm('Удалить роль?')) return;
      try {
        const gv = await api('DELETE', `/api/roles/${b.dataset.rid}`);
        applyGuild(gv);
        openRoles();
      } catch (e) { toast(e.message); }
    };
  });
}

function openMembers() {
  const g = currentGuild();
  if (!g) return;
  const editable = canManageRoles();
  const roles = (g.roles || []).filter((r) => !r.everyone);
  openModal(`
    <h2>Участники «${esc(g.name)}»</h2>
    <div class="members-list">
      ${(g.members || [])
        .map((m) => `<div class="member-card" data-uid="${esc(m.userId)}">
          ${avatarHtml(m, 'mem-avatar')}
          <div class="member-info">
            <div class="member-top">
              <span class="member-name">${esc(m.username)}${m.userId === state.me.id ? ' (вы)' : ''}</span>
              <button class="mini member-dm" data-uid="${esc(m.userId)}" ${m.userId === state.me.id ? 'disabled' : ''}>Написать</button>
            </div>
            ${editable
              ? `<div class="member-roles">${roles
                  .map((r) => `<label class="perm-chk"><input type="checkbox" class="mr" data-uid="${esc(m.userId)}" data-rid="${r.id}" ${((m.roleIds || []).includes(r.id)) ? 'checked' : ''}><span style="color:${esc(r.color || '#e3a14a')}">${esc(r.name)}</span></label>`)
                  .join('')}</div>`
              : `<div class="member-roles">${roles.filter((r) => (m.roleIds || []).includes(r.id)).map((r) => `<span class="role-tag">${esc(r.name)}</span>`).join('') || '<span class="role-tag">нет ролей</span>'}</div>`}
          </div>
        </div>`)
        .join('')}
    </div>
    <div class="m-actions">
      <button class="m-cancel" id="m-cancel">Закрыть</button>
      ${editable ? '<button class="primary" id="m-ok">Сохранить роли</button>' : ''}
    </div>
  `);
  $('m-cancel').onclick = closeModal;
  document.querySelectorAll('.member-dm').forEach((b) => {
    b.onclick = async () => {
      if (!b.dataset.uid || b.disabled) return;
      try {
        const d = await api('POST', `/api/dms/${b.dataset.uid}`, {});
        closeModal();
        await refreshDMs();
        openDM(d.id);
      } catch (e) { toast(e.message); }
    };
  });
  if (editable && $('m-ok')) {
    $('m-ok').onclick = async () => {
      try {
        const map = {};
        (g.members || []).forEach((m) => { map[m.userId] = []; });
        document.querySelectorAll('.mr').forEach((cb) => {
          if (cb.checked) (map[cb.dataset.uid] = map[cb.dataset.uid] || []).push(cb.dataset.rid);
        });
        for (const uid of Object.keys(map)) {
          const gv = await api('PATCH', `/api/guilds/${g.id}/members/${uid}`, { roleIds: map[uid] });
          applyGuild(gv);
        }
        closeModal();
        renderSidebar();
        toast('Роли участников сохранены');
      } catch (e) { toast(e.message); }
    };
  }
}

/* ---------------- профиль ---------------- */

function applyGuild(gv) {
  if (!gv) return;
  const idx = state.guilds.findIndex((x) => x.id === gv.id);
  if (idx >= 0) state.guilds[idx] = gv; else state.guilds.push(gv);
  renderAll();
}

async function openProfile(userId) {
  let user = state.me;
  const self = !userId || userId === state.me.id;
  if (!self) {
    try { user = await api('GET', `/api/users/${userId}`); } catch { toast('Профиль недоступен'); return; }
  }
  const accents = ['#e3a14a', '#4cc38a', '#5c8dff', '#c76bd1', '#e5484d', '#22d3ee'];
  openModal(`
    <h2>${self ? 'Мой профиль' : 'Профиль'}</h2>
    <div class="profile-head">
      <div class="profile-avatar-wrap">
        ${avatarHtml(user, 'profile-avatar')}
        ${self ? '<button class="mini" id="pf-upload">Загрузить</button><button class="mini" id="pf-clear">Сбросить</button>' : ''}
      </div>
      <div class="profile-meta">
        <div class="profile-name">${esc(user.username)}</div>
        <div class="profile-id">ID ${esc(user.id)}</div>
      </div>
    </div>
    ${self
      ? `<label>Акцентный цвет</label>
        <div class="accent-row">${accents.map((c) => `<button class="accent-dot" data-color="${c}" style="background:${c}" title="${c}"></button>`).join('')}</div>
        <label>Био</label>
        <textarea id="pf-bio" rows="3" placeholder="Пара слов о себе">${esc(user.bio || '')}</textarea>
        <input type="file" id="pf-file" accept="image/*" class="hidden">`
      : `<label>Био</label><div class="profile-bio">${esc(user.bio || '—')}</div>`}
    <div class="m-actions">
      <button class="m-cancel" id="m-cancel">Закрыть</button>
      ${self ? '<button class="primary" id="m-ok">Сохранить</button>' : '<button class="primary" id="pf-dm">Написать в личные</button>'}
    </div>
  `);
  $('m-cancel').onclick = closeModal;
  if (!self) {
    const pfDm = $('pf-dm');
    if (pfDm) pfDm.onclick = async () => { closeModal(); await startDM(userId); };
    return;
  }

  let accent = user.accent || '';
  document.querySelectorAll('.accent-dot').forEach((b) => {
    b.onclick = () => { accent = b.dataset.color; document.querySelectorAll('.accent-dot').forEach((x) => x.classList.toggle('sel', x === b)); };
  });
  const file = $('pf-file');
  $('pf-upload').onclick = () => file.click();
  file.onchange = async () => {
    if (!file.files || !file.files[0]) return;
    const form = new FormData();
    form.append('file', file.files[0]);
    try {
      const res = await apiUpload('/api/me/avatar', form);
      state.me.avatar = res.avatar;
      localStorage.setItem('dl-me', JSON.stringify(state.me));
      closeModal();
      renderAll();
      toast('Аватар обновлён');
    } catch (e) { toast('Аватар: ' + e.message); }
  };
  $('pf-clear').onclick = async () => {
    try {
      await api('PATCH', '/api/me/profile', { avatar: '' });
      state.me.avatar = '';
      localStorage.setItem('dl-me', JSON.stringify(state.me));
      closeModal();
      renderAll();
    } catch (e) { toast(e.message); }
  };
  $('m-ok').onclick = async () => {
    try {
      const updated = await api('PATCH', '/api/me/profile', { accent, bio: $('pf-bio').value.trim() });
      state.me = { ...state.me, ...updated };
      localStorage.setItem('dl-me', JSON.stringify(state.me));
      closeModal();
      renderAll();
      toast('Профиль сохранён');
    } catch (e) { toast(e.message); }
  };
}

/* =========================================================
   MEDIA (mic, RNNoise, camera, screen)
   ========================================================= */

async function ensureMic() {
  if (state.media.rawMicTrack && state.media.rawMicTrack.readyState === 'live') return;
  const base = {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    channelCount: 1,
  };
  let stream;
  try {
    const audio = state.media.micDeviceId ? { ...base, deviceId: { exact: state.media.micDeviceId } } : base;
    stream = await navigator.mediaDevices.getUserMedia({ audio, video: false });
  } catch (e) {
    if (state.media.micDeviceId) {
      // выбранное устройство исчезло — падаем на устройство по умолчанию
      state.media.micDeviceId = '';
      localStorage.removeItem('dl-mic');
      stream = await navigator.mediaDevices.getUserMedia({ audio: base, video: false });
    } else {
      throw e;
    }
  }
  state.media.rawMicStream = stream;
  state.media.rawMicTrack = stream.getAudioTracks()[0];
  await applyMicPipeline();
}

async function reacquireMic() {
  stopNoise();
  if (state.media.rawMicTrack) {
    try { state.media.rawMicTrack.stop(); } catch {}
  }
  if (state.media.rawMicStream) {
    state.media.rawMicStream.getTracks().forEach((t) => { try { t.stop(); } catch {} });
  }
  state.media.rawMicTrack = null;
  state.media.rawMicStream = null;
  state.media.micTrack = null;
  if (state.voice.joined) {
    await ensureMic();
  }
}

const NOISE_MODES = {
  off: { label: 'Выключено' },
  rnnoise: {
    label: 'RNNoise (нейросеть)',
    worklet: 'vendor/rnnoise-worklet.js',
    proc: '@sapphi-red/web-noise-suppressor/rnnoise',
    wasm: 'vendor/rnnoise.wasm',
    simdWasm: 'vendor/rnnoise_simd.wasm',
  },
  gtcrn: {
    label: 'GTCRN (нейросеть, новее)',
    worklet: 'vendor/gtcrn-worklet.js',
    proc: '@sapphi-red/web-noise-suppressor/gtcrn',
    wasm: 'vendor/gtcrn.wasm',
  },
  speex: {
    label: 'Speex DSP',
    worklet: 'vendor/speex-worklet.js',
    proc: '@sapphi-red/web-noise-suppressor/speex',
    wasm: 'vendor/speex.wasm',
  },
  gate: {
    label: 'Noise Gate (порог)',
    worklet: 'vendor/gate-worklet.js',
    proc: '@sapphi-red/web-noise-suppressor/noise-gate',
  },
};

function simdSupported() {
  if (state.media.simd !== null) return state.media.simd;
  try {
    state.media.simd = WebAssembly.validate(
      new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11])
    );
  } catch {
    state.media.simd = false;
  }
  return state.media.simd;
}

async function workletCodeFor(url) {
  if (state.media.workletCache[url]) return state.media.workletCache[url];
  const res = await fetch(url);
  if (!res.ok) throw new Error('worklet fetch failed: ' + url);
  const code = await res.text();
  state.media.workletCache[url] = code;
  return code;
}

async function wasmFor(url) {
  if (state.media.wasmCache[url]) return state.media.wasmCache[url];
  const res = await fetch(url);
  if (!res.ok) throw new Error('wasm fetch failed: ' + url);
  const buf = await res.arrayBuffer();
  state.media.wasmCache[url] = buf;
  return buf;
}

async function applyMicPipeline() {
  const raw = state.media.rawMicTrack;
  if (!raw) return;
  const mode = state.media.noiseMode;
  if (mode && mode !== 'off' && NOISE_MODES[mode]) {
    try {
      await startNoise(raw, mode);
      return;
    } catch (e) {
      console.warn('Шумоподавление', mode, 'не поднялось, откат на встроенное:', e);
      toast('Не удалось включить «' + NOISE_MODES[mode].label + '» — используется встроенное подавление');
    }
  }
  stopNoise();
  setSendMicTrack(raw);
}

function setSendMicTrack(track) {
  state.media.micTrack = track;
  if (track) track.enabled = !state.media.muted;
  for (const peer of Object.values(state.voice.peers)) {
    const sender = peer.senders && peer.senders.mic;
    if (sender) sender.replaceTrack(track).catch(() => {});
  }
}

function stopNoise() {
  if (state.media.audioCtx) {
    try { state.media.audioCtx.close(); } catch {}
  }
  state.media.audioCtx = null;
  state.media.rnnoiseNode = null;
  state.media.rnnoiseSource = null;
}

async function startNoise(rawTrack, mode) {
  stopNoise();
  const cfg = NOISE_MODES[mode];
  if (!cfg || !cfg.worklet) throw new Error('unknown noise mode: ' + mode);

  const ctx = new AudioContext({ sampleRate: 48000 });
  state.media.audioCtx = ctx;

  const code = await workletCodeFor(cfg.worklet);
  const blobUrl = URL.createObjectURL(new Blob([code], { type: 'application/javascript' }));
  await ctx.audioWorklet.addModule(blobUrl);
  URL.revokeObjectURL(blobUrl);

  let processorOptions;
  if (cfg.wasm) {
    const wasmUrl = cfg.simdWasm && simdSupported() ? cfg.simdWasm : cfg.wasm;
    processorOptions = { maxChannels: 1, wasmBinary: await wasmFor(wasmUrl) };
  } else {
    processorOptions = { maxChannels: 1, openThreshold: -45, closeThreshold: -55, holdMs: 150 };
  }

  const node = new AudioWorkletNode(ctx, cfg.proc, {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [1],
    processorOptions,
  });

  const source = ctx.createMediaStreamSource(new MediaStream([rawTrack]));
  const dest = ctx.createMediaStreamDestination();
  source.connect(node);
  node.connect(dest);

  state.media.rnnoiseNode = node;
  state.media.rnnoiseSource = source;

  const processed = dest.stream.getAudioTracks()[0];
  if (!processed) throw new Error('no processed track');
  setSendMicTrack(processed);
}

function applyMicEnabled() {
  const m = state.media;
  if (m.rawMicTrack) m.rawMicTrack.enabled = !m.muted;
  if (m.micTrack && m.micTrack !== m.rawMicTrack) m.micTrack.enabled = !m.muted;
}

function toggleMute() {
  if (state.deafened) {
    toast('Сначала сними «Заглушить всё»');
    return;
  }
  state.media.muted = !state.media.muted;
  const m = state.media;
  playSound(m.muted ? 'mute' : 'unmute');
  applyMicEnabled();
  sendVoiceState();
  renderControls();
}

async function toggleNoise() {
  if (state.media.noiseMode === 'off') {
    state.media.noiseMode = state.media.lastNoiseMode || 'rnnoise';
  } else {
    state.media.lastNoiseMode = state.media.noiseMode;
    state.media.noiseMode = 'off';
  }
  localStorage.setItem('dl-noise', state.media.noiseMode);
  renderControls();
  if (!state.media.rawMicTrack) return;
  await applyMicPipeline();
}

/* ---- devices settings ---- */

async function applyOutputDevice() {
  const id = state.media.outputDeviceId || '';
  for (const el of Object.values(state.voice.audioEls)) {
    if (typeof el.setSinkId === 'function') {
      try { await el.setSinkId(id); } catch {}
    }
  }
}

async function openDeviceSettings() {
  let devices = [];
  try { devices = await navigator.mediaDevices.enumerateDevices(); } catch {}
  const inputs = devices.filter((d) => d.kind === 'audioinput');
  const outputs = devices.filter((d) => d.kind === 'audiooutput');

  const mkOpts = (list, current, kind) => {
    const def = `<option value="">По умолчанию${kind === 'mic' ? ' (системный)' : ''}</option>`;
    return def + list.map((d, i) => {
      const name = d.label || (kind === 'mic' ? 'Микрофон ' : 'Вывод ') + (i + 1);
      const selected = current && d.deviceId === current ? 'selected' : '';
      return `<option value="${esc(d.deviceId)}" ${selected}>${esc(name)}</option>`;
    }).join('');
  };

  openModal(`
    <h2>Устройства и качество</h2>
    <label>Микрофон</label>
    <select id="dev-mic">${mkOpts(inputs, state.media.micDeviceId, 'mic')}</select>
    <label>Устройство вывода звука</label>
    <select id="dev-out">${mkOpts(outputs, state.media.outputDeviceId, 'out')}</select>
    <label>Шумоподавление микрофона</label>
    <select id="dev-noise">
      ${Object.keys(NOISE_MODES).map((k) => `<option value="${k}" ${state.media.noiseMode === k ? 'selected' : ''}>${esc(NOISE_MODES[k].label)}</option>`).join('')}
    </select>
    <label>Качество стрима экрана</label>
    <select id="dev-res">
      ${['720p', '1080p', '1440p', '4k'].map((r) => `<option value="${r}" ${state.media.screenRes === r ? 'selected' : ''}>${r}</option>`).join('')}
    </select>
    <label>Частота кадров стрима</label>
    <select id="dev-fps">
      ${[['30', '30 кадров/с — меньше нагрузки'], ['60', '60 кадров/с — плавнее']].map(([v, l]) => `<option value="${v}" ${String(state.media.screenFps) === v ? 'selected' : ''}>${l}</option>`).join('')}
    </select>
    <label>Приоритет стрима</label>
    <select id="dev-hint">
      <option value="motion" ${state.media.streamHint === 'motion' ? 'selected' : ''}>Плавность (игры, видео)</option>
      <option value="detail" ${state.media.streamHint === 'detail' ? 'selected' : ''}>Чёткость (текст, работа)</option>
    </select>
    <label>Уведомления</label>
    <label class="perm-chk">
      <input type="checkbox" id="dev-notify" ${state.notifySounds ? 'checked' : ''}>
      <span>Звуковой сигнал и системное уведомление о новых сообщениях</span>
    </label>
    <div class="m-note">
      <button class="mini" id="btn-test-sound">${ic('play', 'ic-sm')}Проверить звук</button>
      <button class="mini" id="btn-diag">Диагностика соединения</button>
    </div>
    <div class="m-note">
      <span>Обновления приходят из GitHub Releases</span>
      <button class="mini" id="btn-check-update">Проверить обновления</button>
    </div>
    <div class="m-actions">
      <button class="m-cancel" id="m-cancel">Отмена</button>
      <button class="primary" id="m-ok">Применить</button>
    </div>
  `);

  $('m-cancel').onclick = closeModal;
  const testBtn = $('btn-test-sound');
  if (testBtn) testBtn.onclick = (ev) => { ev.stopPropagation(); playBlip('dm'); setTimeout(() => playBlip('channel'), 380); };
  const diagBtn = $('btn-diag');
  if (diagBtn) diagBtn.onclick = (ev) => { ev.stopPropagation(); closeModal(); openDiagnostics(); };
  const checkBtn = $('btn-check-update');
  if (checkBtn) {
    checkBtn.onclick = async (ev) => {
      ev.stopPropagation();
      checkBtn.textContent = 'Проверяю…';
      try {
        const s = await window.desktop.updater.check();
        renderUpdater(s || { state: 'idle' });
      } catch (e) {
        checkBtn.textContent = 'Не удалось проверить';
      }
    };
  }
  $('m-ok').onclick = async () => {
    const mic = $('dev-mic').value;
    const out = $('dev-out').value;
    const res = $('dev-res').value;
    const noise = $('dev-noise').value;
    const fps = $('dev-fps').value;
    const hint = $('dev-hint').value;
    const streamChanged = res !== state.media.screenRes || fps !== String(state.media.screenFps) || hint !== state.media.streamHint;
    const micChanged = mic !== state.media.micDeviceId;
    const outChanged = out !== state.media.outputDeviceId;
    const noiseChanged = noise !== state.media.noiseMode;

    state.notifySounds = $('dev-notify') ? $('dev-notify').checked : state.notifySounds;
    localStorage.setItem('dl-notify-sound', state.notifySounds ? '1' : '0');
    state.media.micDeviceId = mic;
    state.media.outputDeviceId = out;
    state.media.screenRes = res;
    state.media.screenFps = fps;
    state.media.streamHint = hint;
    state.media.noiseMode = noise;
    localStorage.setItem('dl-fps', fps);
    localStorage.setItem('dl-stream-hint', hint);
    localStorage.setItem('dl-mic', mic);
    localStorage.setItem('dl-out', out);
    localStorage.setItem('dl-res', res);
    localStorage.setItem('dl-noise', noise);
    closeModal();

    if (streamChanged && state.media.screenTrack) {
      const rate = Number(fps) || 30;
      try { state.media.screenTrack.contentHint = hint === 'detail' ? 'detail' : 'motion'; } catch {}
      try { await state.media.screenTrack.applyConstraints(screenConstraints(res, rate)); } catch {}
      applyScreenParamsToAll();
      toast(`Стрим: ${res} · ${fps} fps`);
    }
    if (micChanged) {
      try { await reacquireMic(); } catch (e) { toast('Микрофон: ' + (e.message || e)); }
    } else if (noiseChanged && state.media.rawMicTrack) {
      await applyMicPipeline();
      if (noise !== 'off') toast('Шумоподавление: ' + NOISE_MODES[noise].label);
    }
    if (outChanged) await applyOutputDevice();
    renderControls();
    toast('Настройки применены');
  };
}

/* ---- camera ---- */

async function toggleCam() {
  if (state.media.camTrack) { stopCam(); return; }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
      audio: false,
    });
    const track = stream.getVideoTracks()[0];
    state.media.camStream = stream;
    state.media.camTrack = track;
    attachLocalTrack('cam', track, stream);
    sendVoiceState();
    renderAll();
  } catch (e) {
    toast('Камера недоступна: ' + (e.message || e));
  }
}

function stopCam() {
  const track = state.media.camTrack;
  if (!track) return;
  state.media.camTrack = null;
  for (const peer of Object.values(state.voice.peers)) {
    if (peer.senders && peer.senders.cam) peer.senders.cam.replaceTrack(null).catch(() => {});
  }
  try { track.stop(); } catch {}
  state.media.camStream = null;
  sendVoiceState();
  renderAll();
}

/* ---- screen ---- */

function screenConstraints(res, fps) {
  const map = {
    '720p': { width: 1280, height: 720 },
    '1080p': { width: 1920, height: 1080 },
    '1440p': { width: 2560, height: 1440 },
    '4k': { width: 3840, height: 2160 },
  };
  const c = map[res] || map['1080p'];
  const rate = Number(fps) || 30;
  return {
    width: { ideal: c.width, max: c.width },
    height: { ideal: c.height, max: c.height },
    frameRate: { ideal: rate, max: rate },
  };
}

/* ---- параметры кодирования стрима ---- */

function screenBitrate(res, fps) {
  const base = { '720p': 3000000, '1080p': 6000000, '1440p': 11000000, '4k': 18000000 }[res] || 6000000;
  return Math.round(base * Math.min(2, Math.max(1, (Number(fps) || 30) / 30)));
}

async function configureScreenSender(sender) {
  if (!sender || !sender.setParameters) return;
  try {
    const params = sender.getParameters();
    if (!params.encodings || !params.encodings.length) params.encodings = [{}];
    const fps = Number(state.media.screenFps) || 30;
    params.encodings[0].maxBitrate = screenBitrate(state.media.screenRes, fps);
    params.encodings[0].maxFramerate = fps;
    try { params.encodings[0].priority = 'high'; } catch {}
    try { params.encodings[0].networkPriority = 'high'; } catch {}
    try {
      params.degradationPreference = state.media.streamHint === 'detail' ? 'maintain-resolution' : 'maintain-framerate';
    } catch {}
    await sender.setParameters(params);
  } catch (e) { console.warn('screen sender params', e); }
}

function applyScreenParamsToAll() {
  for (const peer of Object.values(state.voice.peers)) {
    if (peer.senders && peer.senders.screen) configureScreenSender(peer.senders.screen);
  }
}

/* ---- живая статистика стрима ---- */

function fmtRate(kbps) {
  if (!kbps) return '';
  return kbps >= 1000 ? (kbps / 1000).toFixed(1) + ' Мбит/с' : kbps + ' кбит/с';
}

async function pollStreamStats() {
  const tiles = state.voice.tiles || {};
  const hasScreen = Object.keys(tiles).some((k) => {
    const el = tiles[k];
    return el && el.querySelector && el.classList.contains('kind-screen');
  });
  if (!hasScreen) return;
  let senderInfo = null;
  const inbound = {};
  for (const peer of Object.values(state.voice.peers)) {
    try {
      const report = await peer.pc.getStats();
      report.forEach((r) => {
        if (r.type === 'outbound-rtp' && r.kind === 'video' && peer.senders && peer.senders.screen) {
          const prev = peer._outPrev;
          let kbps = 0;
          if (prev && r.bytesSent >= prev.bytesSent) {
            const dt = (r.timestamp - prev.timestamp) / 1000;
            if (dt > 0.2) kbps = Math.round(((r.bytesSent - prev.bytesSent) * 8) / dt / 1000);
          }
          peer._outPrev = { bytesSent: r.bytesSent, timestamp: r.timestamp };
          senderInfo = {
            fps: Math.round(r.framesPerSecond || 0),
            kbps: kbps || (senderInfo ? senderInfo.kbps : 0),
            w: r.frameWidth || 0,
            h: r.frameHeight || 0,
            limited: r.qualityLimitationReason || '',
          };
        }
        if (r.type === 'inbound-rtp' && r.kind === 'video') {
          inbound[peer.id] = {
            fps: Math.round(r.framesPerSecond || 0),
            w: r.frameWidth || 0,
            h: r.frameHeight || 0,
            limited: r.qualityLimitationReason || '',
          };
        }
      });
    } catch {}
  }
  state.media.screenStats = senderInfo;
  state.voice.inboundStats = inbound;
  renderStreamStats();
  warnCpuLimit(senderInfo);
}

function renderStreamStats() {
  const tiles = state.voice.tiles || {};
  const sender = state.media.screenStats;
  const inbound = state.voice.inboundStats || {};
  for (const key of Object.keys(tiles)) {
    const el = tiles[key];
    if (!el || !el.classList.contains('kind-screen')) continue;
    let label = el.querySelector('.tile-stats');
    if (!label) continue;
    if (key === 'local:screen') {
      if (!sender) { label.textContent = ''; continue; }
      const lim = sender.limited === 'cpu' ? ' · ⚠ CPU' : sender.limited === 'bandwidth' ? ' · ⚠ сеть' : '';
      label.textContent = `${sender.w || '—'}×${sender.h || '—'} · ${sender.fps} fps · ${fmtRate(sender.kbps)}${lim}`;
    } else {
      const pid = key.split(':')[0];
      const st = inbound[pid];
      label.textContent = st ? `${st.w || '—'}×${st.h || '—'} · ${st.fps} fps` : '';
    }
  }
}

function warnCpuLimit(info) {
  if (!info || info.limited !== 'cpu') { warnCpuLimit._n = 0; return; }
  warnCpuLimit._n = (warnCpuLimit._n || 0) + 1;
  if (warnCpuLimit._n === 3 && Date.now() - (warnCpuLimit._t || 0) > 30000) {
    warnCpuLimit._t = Date.now();
    toast('Стрим упирается в CPU: снизьте разрешение или частоту кадров в настройках');
  }
}

function startStatsLoop() {
  if (state.voice.statsTimer) return;
  state.voice.statsTimer = setInterval(pollStreamStats, 1500);
}

function pickScreenSource() {
  return new Promise(async (resolve) => {
    let sources = [];
    try { sources = await window.desktop.getSources(); } catch (e) { resolve(null); return; }
    if (!sources || !sources.length) { resolve(null); return; }
    let done = false;
    const finish = (val) => { if (done) return; done = true; resolve(val); };
    openModal(
      `<h2>Выберите экран или окно</h2>
       <div class="source-grid">${sources.map((s, i) => `<div class="source-item" data-idx="${i}"><img src="${s.thumbnail}" alt=""><div class="src-name">${esc(s.name)}</div></div>`).join('')}</div>
       <div class="m-actions"><button class="m-cancel" id="src-cancel">Отмена</button></div>`,
      () => finish(null)
    );
    document.querySelectorAll('.source-item').forEach((el) => {
      el.onclick = () => {
        if (done) return;
        done = true;
        const id = sources[+el.dataset.idx].id;
        state.modalOnClose = null;
        closeModal();
        resolve(id);
      };
    });
    $('src-cancel').onclick = () => { finish(null); closeModal(); };
  });
}

async function toggleScreen() {
  if (state.media.screenTrack) { stopScreen(); return; }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
    toast('Стрим экрана недоступен на этом устройстве');
    return;
  }
  try {
    if (window.desktop) {
      const id = await pickScreenSource();
      if (!id) return;
      await window.desktop.setScreenSource(id);
    }
    const fps = Number(state.media.screenFps) || 30;
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: screenConstraints(state.media.screenRes, fps),
      audio: true,
    });
    const track = stream.getVideoTracks()[0];
    const audioTrack = stream.getAudioTracks()[0] || null;
    state.media.screenStream = stream;
    state.media.screenTrack = track;
    state.media.screenAudioTrack = audioTrack;
    track.onended = () => stopScreen();
    // плавность: 'motion' даёт приоритет частоте кадров, 'detail' — чёткости
    try { track.contentHint = state.media.streamHint === 'detail' ? 'detail' : 'motion'; } catch {}
    try { await track.applyConstraints({ frameRate: { ideal: fps, max: fps } }); } catch {}
    try { if (window.desktop.setStreaming) window.desktop.setStreaming(true); } catch {}
    attachLocalTrack('screen', track, stream);
    if (audioTrack) attachLocalTrack('screenaudio', audioTrack, stream);
    applyScreenParamsToAll();
    startStatsLoop();
    sendVoiceState();
    renderAll();
  } catch (e) {
    toast('Не удалось захватить экран: ' + (e.message || e));
  }
}

function stopScreen() {
  const track = state.media.screenTrack;
  const atrack = state.media.screenAudioTrack;
  if (!track && !atrack) return;
  state.media.screenTrack = null;
  state.media.screenAudioTrack = null;
  for (const peer of Object.values(state.voice.peers)) {
    if (peer.senders && peer.senders.screen) peer.senders.screen.replaceTrack(null).catch(() => {});
    if (peer.senders && peer.senders.screenaudio) peer.senders.screenaudio.replaceTrack(null).catch(() => {});
  }
  try { if (track) track.stop(); } catch {}
  try { if (atrack) atrack.stop(); } catch {}
  if (state.media.screenStream) {
    state.media.screenStream.getTracks().forEach((t) => { try { t.stop(); } catch {} });
  }
  state.media.screenStream = null;
  state.media.screenStats = null;
  try { if (window.desktop.setStreaming) window.desktop.setStreaming(false); } catch {}
  renderStreamStats();
  sendVoiceState();
  renderAll();
}

/* =========================================================
   WEBRTC MESH
   ========================================================= */

function localKind(track) {
  if (track === state.media.camTrack) return 'cam';
  if (track === state.media.screenAudioTrack) return 'screenaudio';
  if (track === state.media.screenTrack) return 'screen';
  return 'mic';
}

function trackMeta(pc) {
  const out = [];
  pc.getTransceivers().forEach((t) => {
    if (t.mid != null && t.sender && t.sender.track) {
      out.push({ mid: t.mid, kind: localKind(t.sender.track) });
    }
  });
  return out;
}

function classifyTrack(peer, mid, track) {
  if (peer.trackKinds && peer.trackKinds[mid]) return peer.trackKinds[mid];
  if (track.kind === 'audio') return 'mic';
  return null;
}

function ensurePeer(peerId) {
  if (state.voice.peers[peerId]) return state.voice.peers[peerId];
  let pc;
  try {
    pc = new RTCPeerConnection({ iceServers: state.ice });
  } catch (e) {
    console.error('RTCPeerConnection failed', e);
    return null;
  }
  const peer = {
    id: peerId,
    pc,
    polite: String(state.me.id) < String(peerId),
    makingOffer: false,
    ignoreOffer: false,
    tracks: {},
    trackKinds: {},
    senders: {},
    pendingCandidates: [],
    participant: null,
  };
  state.voice.peers[peerId] = peer;

  const m = state.media;
  if (m.micTrack) {
    try { peer.senders.mic = pc.addTrack(m.micTrack, m.rawMicStream || new MediaStream([m.micTrack])); } catch (e) { console.error(e); }
  }
  if (m.camTrack) {
    try { peer.senders.cam = pc.addTrack(m.camTrack, m.camStream); } catch (e) { console.error(e); }
  }
  if (m.screenTrack) {
    try { peer.senders.screen = pc.addTrack(m.screenTrack, m.screenStream); } catch (e) { console.error(e); }
  }
  if (m.screenAudioTrack) {
    try { peer.senders.screenaudio = pc.addTrack(m.screenAudioTrack, m.screenStream); } catch (e) { console.error(e); }
  }
  if (peer.senders.screen) configureScreenSender(peer.senders.screen);

  pc.onicecandidate = (e) => {
    if (e.candidate) wsSend({ type: 'signal', to: peerId, data: { candidate: e.candidate } });
  };
  pc.onicecandidateerror = (e) => diag('ice candidate error ' + (e.errorText || e.errorCode));
  pc.ontrack = (e) => {
    const mid = e.transceiver && e.transceiver.mid != null ? String(e.transceiver.mid) : e.track.id;
    peer.tracks[mid] = { track: e.track, mid, kind: classifyTrack(peer, mid, e.track) };
    if (e.track.kind === 'video') {
      e.track.onended = () => { delete peer.tracks[mid]; renderVoiceView(); };
    }
    renderVoiceView();
  };
  pc.onnegotiationneeded = async () => {
    try {
      peer.makingOffer = true;
      await pc.setLocalDescription();
      wsSend({ type: 'signal', to: peerId, data: { description: pc.localDescription, tracks: trackMeta(pc) } });
    } catch (err) {
      console.error('negotiation', err);
    } finally {
      peer.makingOffer = false;
    }
  };
  pc.onconnectionstatechange = () => {
    diag('peer ' + peerId.slice(0, 6) + ' conn=' + pc.connectionState + ' ice=' + pc.iceConnectionState);
    if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
      closePeer(peerId);
    }
  };

  return peer;
}

function closePeer(peerId) {
  const peer = state.voice.peers[peerId];
  if (!peer) return;
  try { peer.pc.close(); } catch {}
  delete state.voice.peers[peerId];
  for (const key of Object.keys(state.voice.audioEls)) {
    if (key.startsWith(peerId + ':')) {
      try { state.voice.audioEls[key].remove(); } catch {}
      delete state.voice.audioEls[key];
    }
  }
}

async function handleSignal(from, data) {
  const peer = ensurePeer(from);
  if (!peer) return;
  const pc = peer.pc;

  if (data.tracks) {
    peer.trackKinds = peer.trackKinds || {};
    for (const it of data.tracks) peer.trackKinds[it.mid] = it.kind;
    for (const mid of Object.keys(peer.tracks)) {
      const k = peer.trackKinds[mid];
      if (k) peer.tracks[mid].kind = k;
    }
    renderVoiceView();
  }

  if (data.description) {
    const desc = data.description;
    try {
      if (desc.type === 'offer') {
        const collision = peer.makingOffer || pc.signalingState !== 'stable';
        peer.ignoreOffer = !peer.polite && collision;
        if (peer.ignoreOffer) return;
        await pc.setRemoteDescription(desc);
        await flushCandidates(peer);
        await pc.setLocalDescription();
        wsSend({ type: 'signal', to: from, data: { description: pc.localDescription, tracks: trackMeta(pc) } });
      } else if (desc.type === 'answer') {
        if (pc.signalingState !== 'have-local-offer') return;
        await pc.setRemoteDescription(desc);
        await flushCandidates(peer);
      }
    } catch (e) {
      console.error('setRemoteDescription', e);
      diag('setRemoteDescription: ' + (e.message || e));
    }
  } else if (data.candidate) {
    if (!pc.remoteDescription || !pc.remoteDescription.type) {
      peer.pendingCandidates.push(data.candidate);
    } else {
      try { await pc.addIceCandidate(data.candidate); } catch (e) { if (!peer.ignoreOffer) console.error('addIceCandidate', e); }
    }
  }
}

async function flushCandidates(peer) {
  while (peer.pendingCandidates.length) {
    const c = peer.pendingCandidates.shift();
    try { await peer.pc.addIceCandidate(c); } catch (e) { /* ignore */ }
  }
}

function attachLocalTrack(kind, track, stream) {
  for (const peer of Object.values(state.voice.peers)) {
    try {
      if (peer.senders && peer.senders[kind]) {
        peer.senders[kind].replaceTrack(track).catch(() => {});
      } else if (peer.pc) {
        peer.senders[kind] = peer.pc.addTrack(track, stream);
      }
      if (kind === 'screen' && peer.senders.screen) configureScreenSender(peer.senders.screen);
    } catch (e) { console.error(e); }
  }
}

/* ---------------- voice channel ops ---------------- */

function sendVoiceState() {
  if (!state.voice.joined || !state.voice.channelId) return;
  wsSend({
    type: 'voice_state',
    channelId: state.voice.channelId,
    mic: !state.media.muted,
    cam: !!state.media.camTrack,
    screen: !!state.media.screenTrack,
  });
}

async function joinVoice(channelId) {
  if (state.voice.joined && state.voice.channelId === channelId) return;
  if (state.voice.joined) leaveVoice(); // явное переключение в другой голосовой канал
  state.voice.channelId = channelId;
  state.voice.joined = true;
  try {
    await ensureMic();
  } catch (e) {
    toast('Микрофон недоступен: ' + (e.message || e));
  }
  wsSend({ type: 'voice_join', channelId });
  sendVoiceState();
  playSound('join');
  startSpeakingLoop();
  renderAll();
}

function leaveVoice(silent) {
  const was = state.voice.joined;
  const wasChannel = state.voice.channelId;
  if (!silent) wsSend({ type: 'voice_leave' });
  for (const id of Object.keys(state.voice.peers)) closePeer(id);
  if (wasChannel && state.voice.members[wasChannel]) {
    state.voice.members[wasChannel] = state.voice.members[wasChannel].filter((p) => p.userId !== state.me.id);
  }
  state.voice.joined = false;
  state.voice.channelId = null;
  state.voice.participants = [];
  stopCam();
  stopScreen();
  stopSpeakingLoop();
  if (was && !silent) playSound('leave');
  renderAll();
}

/* ---------------- глушение всего (deafen) ---------------- */

function toggleDeafen() {
  if (!state.deafened) {
    state.micBeforeDeafen = !!state.media.muted;
    state.deafened = true;
    state.media.muted = true;
  } else {
    state.deafened = false;
    state.media.muted = !!state.micBeforeDeafen; // вернуть микрофон в то состояние, что было до заглушки
  }
  localStorage.setItem('dl-deafen', state.deafened ? '1' : '0');
  applyMicEnabled();
  sendVoiceState();
  applyVolumes();
  renderControls();
  toast(state.deafened ? 'Всё заглушено' : 'Звук включён');
}

/* ---------------- саундпад ---------------- */

async function loadSoundboard() {
  const g = currentGuild();
  if (!g) { state.soundboard = []; return; }
  if (state.soundboards && state.soundboards[g.id]) {
    state.soundboard = state.soundboards[g.id];
  }
  try {
    const data = await api('GET', `/api/guilds/${g.id}/soundboard`);
    state.soundboards = state.soundboards || {};
    state.soundboards[g.id] = data.sounds || [];
    if (currentGuild() && currentGuild().id === g.id) state.soundboard = state.soundboards[g.id];
    if (state.soundboardOpen) renderSoundboardPanel();
  } catch {}
}

function diagnosticsText() {
  const lines = [];
  lines.push('Версия: ' + (state.appVersion || '?'));
  lines.push('Платформа: ' + (navigator.platform || '?'));
  lines.push('Сервер: ' + state.server);
  lines.push('Секрет задан: ' + (state.secret ? 'да' : 'нет'));
  lines.push('Токен: ' + (state.token ? 'есть' : 'нет'));
  lines.push('WebSocket: ' + (state.ws ? ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED'][state.ws.readyState] : 'нет'));
  lines.push('Голос: ' + (state.voice.joined ? 'подключён' : 'не подключён') + (state.voice.channelId ? ' (' + state.voice.channelId.slice(0, 6) + ')' : ''));
  lines.push('Микрофон: ' + (state.media.micTrack ? 'трек ' + state.media.micTrack.readyState + ', enabled=' + state.media.micTrack.enabled : 'нет') + ', mute=' + state.media.muted + ', шумоподавление=' + state.media.noiseMode);
  lines.push('Экран: ' + (state.media.screenTrack ? 'стрим ' + state.media.screenTrack.readyState + ' ' + state.media.screenTrack.contentHint : 'нет') + ', fps=' + state.media.screenFps);
  lines.push('ICE серверы: ' + JSON.stringify((state.ice || []).map((x) => x.urls)));
  lines.push('Пиры: ' + Object.values(state.voice.peers).map((p) => {
    const tr = Object.keys(p.tracks || {}).map((m) => (p.tracks[m].kind || '?') + ':' + (p.tracks[m].track ? p.tracks[m].track.readyState : '-'));
    const sd = Object.keys(p.senders || {});
    return p.id.slice(0, 6) + ' conn=' + p.pc.connectionState + ' ice=' + p.pc.iceConnectionState + ' in=[' + tr.join(',') + '] out=[' + sd.join(',') + ']';
  }).join(' | ') || 'нет');
  lines.push('Аудио-элементы: ' + Object.values(state.voice.audioEls).map((e) => (e.paused ? 'paused' : 'playing') + '/' + e.readyState + '/v' + e.volume).join(', ') || 'нет');
  lines.push('Роль в голосе: ' + (state.voice.participants || []).map((p) => p.username + (p.mic ? '+mic' : '-mic')).join(', '));
  lines.push('--- лог ---');
  lines.push(...diagLog.slice(-60));
  return lines.join('\n');
}

function openDiagnostics() {
  openModal(`
    <h2>Диагностика</h2>
    <textarea id="diag-text" readonly rows="16" style="width:100%;font-family:var(--mono);font-size:11px">${esc(diagnosticsText())}</textarea>
    <div class="m-actions">
      <button class="m-cancel" id="diag-copy">Скопировать</button>
      <button class="m-cancel" id="m-cancel">Закрыть</button>
    </div>
  `);
  $('m-cancel').onclick = closeModal;
  $('diag-copy').onclick = async () => {
    try {
      await navigator.clipboard.writeText(diagnosticsText());
      toast('Скопировано — пришли текст в чат');
    } catch {
      const ta = $('diag-text');
      ta.select();
      try { document.execCommand('copy'); toast('Скопировано'); } catch { toast('Не удалось скопировать'); }
    }
  };
}

function renderSoundboardPanel() {
  const g = currentGuild();
  const panel = $('modal');
  if (!g || !panel) return;
  const canUse = hasPerm(PERM.SOUND);
  const sounds = state.soundboards && state.soundboards[g.id] ? state.soundboards[g.id] : state.soundboard || [];
  const builtins = sounds.filter((s) => s.builtin);
  const custom = sounds.filter((s) => !s.builtin);
  const joined = state.voice.joined && state.voice.channelId;
  const disabled = !canUse || !joined;

  const recBtn = (s) =>
    `<button class="sb-rec-item" data-id="${esc(s.id)}" ${disabled ? 'disabled' : ''} title="${esc(s.name)}">
       <span class="sb-emoji">${esc(s.emoji || '🔊')}</span>
       <span class="sb-rec-name">${esc(s.name)}</span>
     </button>`;
  const customRow = (s) =>
    `<div class="sb-item" data-id="${esc(s.id)}">
       <button class="sb-play" data-id="${esc(s.id)}" ${disabled ? 'disabled' : ''}>${ic('play', 'ic-sm')}</button>
       <span class="sb-name">${esc(s.name)}</span>
       <button class="sb-del" data-id="${esc(s.id)}" title="Удалить">${ic('trash', 'ic-sm')}</button>
     </div>`;

  const showAll = !!state.showAllSounds;
  panel.innerHTML = `
    <h2>Саундпад «${esc(g.name)}»</h2>
    <div class="sb-toolbar">
      <label class="perm-chk"><input type="checkbox" id="sb-mute" ${state.sbMuted ? 'checked' : ''}><span>Заглушить саундпад у себя</span></label>
      <button class="mini" id="sb-upload">${ic('upload', 'ic-sm')}Загрузить звук</button>
      <input type="file" id="sb-file" accept="audio/*" class="hidden">
    </div>
    ${!joined ? '<div class="m-note">Подключись к голосовому каналу, чтобы проигрывать звуки</div>' : ''}
    ${!canUse ? '<div class="m-note">У твоей роли нет права использовать саундпад</div>' : ''}
    <div class="sb-section-head">
      <span>Рекомендуемые звуки</span>
      <button class="sb-link" id="sb-showall">${showAll ? 'Свернуть' : 'Показать все'}</button>
    </div>
    <div class="sb-rec">${builtins.map(recBtn).join('')}</div>
    ${showAll
      ? `<div class="sb-section-head"><span>Все звуки сервера</span></div>
         <div class="sb-grid">${sounds.length ? sounds.map((s) => (s.builtin ? recBtn(s) : customRow(s))).join('') : ''}</div>`
      : custom.length
        ? `<div class="sb-section-head"><span>Звуки сервера</span></div>
           <div class="sb-grid">${custom.map(customRow).join('')}</div>`
        : '<div class="m-note">Своих звуков пока нет — загрузи короткий mp3/ogg/wav</div>'}
    <div class="m-actions"><button class="m-cancel" id="m-cancel">Закрыть</button></div>
  `;
  $('m-cancel').onclick = () => { state.soundboardOpen = false; closeModal(); };
  $('sb-showall').onclick = () => { state.showAllSounds = !state.showAllSounds; renderSoundboardPanel(); };
  $('sb-mute').onchange = () => {
    state.sbMuted = $('sb-mute').checked;
    localStorage.setItem('dl-sb-muted', state.sbMuted ? '1' : '0');
  };
  const fileInput = $('sb-file');
  $('sb-upload').onclick = () => fileInput.click();
  fileInput.onchange = async () => {
    if (!fileInput.files || !fileInput.files[0]) return;
    const form = new FormData();
    form.append('file', fileInput.files[0]);
    form.append('name', fileInput.files[0].name.replace(/\.[^.]+$/, ''));
    try {
      await apiUpload(`/api/guilds/${g.id}/soundboard`, form);
      await loadSoundboard();
      renderSoundboardPanel();
      toast('Звук загружен');
    } catch (e) { toast('Загрузка звука: ' + e.message); }
  };
  const play = (id) => {
    if (!state.voice.joined) { toast('Сначала подключись к каналу'); return; }
    wsSend({ type: 'sound_play', soundId: id, channelId: state.voice.channelId });
  };
  panel.querySelectorAll('.sb-play, .sb-rec-item').forEach((b) => {
    b.onclick = () => play(b.dataset.id);
  });
  panel.querySelectorAll('.sb-del').forEach((b) => {
    b.onclick = async () => {
      try {
        await api('DELETE', `/api/soundboard/${b.dataset.id}`);
        await loadSoundboard();
        renderSoundboardPanel();
      } catch (e) { toast(e.message); }
    };
  });
}

function openSoundboard() {
  const g = currentGuild();
  if (!g) { toast('Зайди в сервер'); return; }
  state.soundboardOpen = true;
  openModal('<h2>Саундпад</h2>', () => { state.soundboardOpen = false; });
  renderSoundboardPanel();
  loadSoundboard();
}

function syncVoicePeers() {
  if (!state.voice.channelId) return;
  const others = state.voice.participants.filter((p) => p.userId !== state.me.id);
  for (const p of others) {
    const peer = ensurePeer(p.userId);
    if (peer) peer.participant = p;
  }
  for (const id of Object.keys(state.voice.peers)) {
    if (!others.find((p) => p.userId === id)) closePeer(id);
  }
}

/* ---------------- voice view rendering ---------------- */

function toggleTileFullscreen(el) {
  if (document.fullscreenElement === el) {
    document.exitFullscreen().catch(() => {});
  } else {
    if (typeof el.requestFullscreen === 'function') el.requestFullscreen().catch(() => {});
  }
}

function makeTile(key, label, stream, kind) {
  const div = document.createElement('div');
  div.className = 'tile' + (kind === 'screen' ? ' kind-screen' : '');
  div.dataset.key = key;
  div.dataset.uid = String(key).split(':')[0];
  const v = document.createElement('video');
  v.autoplay = true;
  v.playsInline = true;
  v.muted = true; // audio идёт в отдельные <audio> элементы
  v.srcObject = stream;
  const lbl = document.createElement('div');
  lbl.className = 'tile-label';
  lbl.textContent = label;
  if (kind === 'screen') {
    const st = document.createElement('div');
    st.className = 'tile-stats';
    div.appendChild(st);
  }
  const fs = document.createElement('button');
  fs.className = 'tile-fs';
  fs.title = 'На весь экран';
  fs.innerHTML = ic('maximize');
  fs.onclick = (ev) => { ev.stopPropagation(); toggleTileFullscreen(div); };
  div.addEventListener('dblclick', () => toggleTileFullscreen(div));
  div.appendChild(v);
  div.appendChild(lbl);
  div.appendChild(fs);
  if (kind === 'screen' && !String(key).startsWith('local:')) {
    const vol = document.createElement('input');
    vol.className = 'tile-vol';
    vol.type = 'range';
    vol.min = '0';
    vol.max = '100';
    vol.value = String(Math.round(state.volumes.stream * 100));
    vol.title = 'Громкость звука стрима';
    vol.onclick = (ev) => ev.stopPropagation();
    vol.oninput = (ev) => { ev.stopPropagation(); setStreamVolume(Number(vol.value) / 100); };
    vol.addEventListener('dblclick', (ev) => ev.stopPropagation());
    div.appendChild(vol);
  }
  return div;
}

/* ---- громкость ---- */

function volumeFor(kind, userId) {
  if (kind === 'screenaudio') return state.volumes.stream;
  const v = state.volumes.users[userId];
  return typeof v === 'number' && Number.isFinite(v) ? v : 1;
}

function applyVolumes() {
  const master = state.deafened ? 0 : 1;
  for (const [key, el] of Object.entries(state.voice.audioEls)) {
    const meta = state.voice.audioMeta[key] || {};
    const v = volumeFor(meta.kind || 'mic', meta.peerId) * master;
    try { el.volume = Math.max(0, Math.min(1, v)); } catch {}
  }
}

function setUserVolume(userId, v) {
  state.volumes.users[userId] = v;
  localStorage.setItem('dl-vol-users', JSON.stringify(state.volumes.users));
  applyVolumes();
}

function setStreamVolume(v) {
  state.volumes.stream = v;
  localStorage.setItem('dl-vol-stream', String(v));
  applyVolumes();
  document.querySelectorAll('.tile-vol').forEach((el) => { el.value = String(Math.round(v * 100)); });
}

/* ---------------- индикация речи участников ---------------- */

// Уровень речи берём из статистики WebRTC (audioLevel) — не трогаем аудио-граф,
// чтобы не сломать воспроизведение чужих дорожек.
function markSpeaking(uid, active, now) {
  if (active) state.voice.speakHold[uid] = now;
  const speaking = now - (state.voice.speakHold[uid] || 0) < 380;
  if (!!state.voice.speaking[uid] !== speaking) {
    state.voice.speaking[uid] = speaking;
    updateSpeakingUI();
  }
}

let speakingBusy = false;

async function speakingTick() {
  if (!state.voice.joined) return;
  if (speakingBusy) return;
  speakingBusy = true;
  const now = performance.now();
  try {
    const ownId = state.media.micTrack ? state.media.micTrack.id : null;
    const parts = state.voice.participants || [];
    const micEnabled = (uid) => {
      if (uid === state.me.id) return !state.media.muted && !state.deafened;
      const p = parts.find((x) => x.userId === uid);
      return !p || p.mic !== false;
    };
    for (const peer of Object.values(state.voice.peers)) {
      let ownLevel = 0;
      let peerLevel = 0;
      const micIds = new Set();
      for (const mid of Object.keys(peer.tracks || {})) {
        const t = peer.tracks[mid];
        if (t && t.track && t.kind === 'mic') micIds.add(t.track.id);
      }
      try {
        const stats = await peer.pc.getStats();
        stats.forEach((r) => {
          if (typeof r.audioLevel !== 'number') return;
          if (r.type === 'outbound-rtp' && r.kind === 'audio' && ownId && r.trackIdentifier === ownId) {
            ownLevel = Math.max(ownLevel, r.audioLevel);
          }
          if (r.type === 'inbound-rtp' && r.kind === 'audio' && micIds.has(r.trackIdentifier)) {
            peerLevel = Math.max(peerLevel, r.audioLevel);
          }
        });
      } catch { /* ignore */ }
      if (micEnabled(state.me.id)) markSpeaking(state.me.id, ownLevel > 0.02, now);
      else markSpeaking(state.me.id, false, now);
      if (micEnabled(peer.id)) markSpeaking(peer.id, peerLevel > 0.015, now);
      else markSpeaking(peer.id, false, now);
    }
    // чистим тех, кто ушёл
    const alive = new Set([state.me.id, ...Object.keys(state.voice.peers)]);
    for (const uid of Object.keys(state.voice.speaking || {})) {
      if (!alive.has(uid)) { delete state.voice.speaking[uid]; delete state.voice.speakHold[uid]; }
    }
  } finally {
    speakingBusy = false;
  }
}

function updateSpeakingUI() {
  const speaking = state.voice.speaking || {};
  document.querySelectorAll('.member[data-uid]').forEach((el) => {
    const on = !!speaking[el.dataset.uid];
    el.classList.toggle('speaking', on);
    const dot = el.querySelector('.speak-dot');
    if (dot) dot.classList.toggle('on', on);
  });
  document.querySelectorAll('.tile[data-uid]').forEach((el) => {
    el.classList.toggle('speaking', !!speaking[el.dataset.uid]);
  });
}

function startSpeakingLoop() {
  if (state.voice.speakTimer) return;
  state.voice.speakTimer = setInterval(speakingTick, 250);
}

function stopSpeakingLoop() {
  if (state.voice.speakTimer) clearInterval(state.voice.speakTimer);
  state.voice.speakTimer = null;
  state.voice.speaking = {};
  state.voice.speakHold = {};
  updateSpeakingUI();
}

function syncAudioElements() {
  const cont = $('audio-container');
  const wanted = [];
  for (const peer of Object.values(state.voice.peers)) {
    for (const mid of Object.keys(peer.tracks)) {
      const t = peer.tracks[mid];
      if (!t || !t.track) continue;
      if (t.track.kind === 'audio') {
        wanted.push({ key: peer.id + ':' + mid, track: t.track, kind: t.kind || 'mic', peerId: peer.id });
      }
    }
  }
  for (const w of wanted) {
    if (!state.voice.audioEls[w.key]) {
      const el = document.createElement('audio');
      el.autoplay = true;
      el.srcObject = new MediaStream([w.track]);
      el.volume = Math.max(0, Math.min(1, volumeFor(w.kind, w.peerId)));
      if (state.media.outputDeviceId && typeof el.setSinkId === 'function') {
        el.setSinkId(state.media.outputDeviceId).catch(() => {});
      }
      cont.appendChild(el);
      state.voice.audioEls[w.key] = el;
      state.voice.audioMeta[w.key] = { peerId: w.peerId, kind: w.kind };
      el.play().catch(() => {});
    } else if (state.voice.audioMeta[w.key] && state.voice.audioMeta[w.key].kind !== w.kind) {
      state.voice.audioMeta[w.key].kind = w.kind;
    }
  }
  for (const key of Object.keys(state.voice.audioEls)) {
    if (!wanted.find((w) => w.key === key)) {
      try { state.voice.audioEls[key].remove(); } catch {}
      delete state.voice.audioEls[key];
      delete state.voice.audioMeta[key];
    }
  }
  applyVolumes();
}

function renderVoiceView() {
  const ch = currentChannel();
  if (!ch || ch.type !== 'voice') return;

  $('voice-channel-name').innerHTML = ic('volume') + `<span>${esc(ch.name)}</span>`;

  const joined = state.voice.joined && state.voice.channelId === ch.id;
  const inOther = state.voice.joined && state.voice.channelId !== ch.id;
  $('btn-voice-join').classList.toggle('hidden', joined);
  $('btn-voice-leave').classList.toggle('hidden', !joined);
  if (inOther) {
    const g = currentGuild();
    const other = g && g.channels.find((c) => c.id === state.voice.channelId);
    $('btn-voice-join').innerHTML = ic('phone') + 'Подключиться сюда';
    const otherName = other ? other.name : 'другом канале';
    $('voice-channel-name').innerHTML = ic('volume') + `<span>${esc(ch.name)}</span>` +
      `<span class="voice-elsewhere">вы в голосовом: ${esc(otherName)}</span>`;
  }

  const stageEl = $('voice-stage');
  const tilesEl = $('voice-tiles');
  const desired = [];

  if (joined) {
    if (state.media.screenTrack && state.media.screenStream) {
      desired.push({ key: 'local:screen', label: 'Ваш экран', stream: state.media.screenStream, kind: 'screen' });
    }
    if (state.media.camTrack && state.media.camStream) {
      desired.push({ key: 'local:cam', label: 'Ваша камера', stream: state.media.camStream, kind: 'cam' });
    }
    for (const peer of Object.values(state.voice.peers)) {
      const part = state.voice.participants.find((p) => p.userId === peer.id);
      for (const mid of Object.keys(peer.tracks)) {
        const t = peer.tracks[mid];
        if (!t || !t.track) continue;
        if (t.track.kind === 'video' && (t.kind === 'cam' || t.kind === 'screen')) {
          const active = part && (t.kind === 'cam' ? part.cam : part.screen);
          if (!active) continue;
          if (!t.stream) t.stream = new MediaStream([t.track]);
          const label = `${part ? part.username : peer.id} — ${t.kind === 'cam' ? 'камера' : 'экран'}`;
          desired.push({ key: `${peer.id}:${mid}`, label, stream: t.stream, kind: t.kind });
        }
      }
    }
  }

  // пересобираем только изменившееся — иначе полноэкранный тайл схлопывается при каждом voice_update
  const desiredKeys = new Set(desired.map((d) => d.key));
  for (const key of Object.keys(state.voice.tiles)) {
    if (!desiredKeys.has(key)) {
      const el = state.voice.tiles[key];
      if (document.fullscreenElement === el) document.exitFullscreen().catch(() => {});
      el.remove();
      delete state.voice.tiles[key];
    }
  }
  for (const d of desired) {
    // экран — на сцену (вся доступная область), камеры — в полосу миниатюр
    const target = d.kind === 'screen' ? stageEl : tilesEl;
    let el = state.voice.tiles[d.key];
    if (!el) {
      el = makeTile(d.key, d.label, d.stream, d.kind);
      state.voice.tiles[d.key] = el;
      target.appendChild(el);
    } else {
      if (el.parentElement !== target) target.appendChild(el);
      const lbl = el.querySelector('.tile-label');
      if (lbl && lbl.textContent !== d.label) lbl.textContent = d.label;
      const v = el.querySelector('video');
      if (v && v.srcObject !== d.stream) v.srcObject = d.stream;
    }
  }

  const bodyEl = document.querySelector('.voice-body');
  if (bodyEl) bodyEl.classList.toggle('has-stage', stageEl.children.length > 0);

  // если на экране есть хоть один стрим — включаем сбор статистики (и у зрителя тоже)
  if (tilesEl.children.length || stageEl.children.length) {
    const anyScreen = [...tilesEl.children, ...stageEl.children].some((el) => el.classList && el.classList.contains('kind-screen'));
    if (anyScreen) startStatsLoop();
  }

  syncAudioElements();
}

/* =========================================================
   BOOTSTRAP
   ========================================================= */

function bindUI() {
  $('btn-login').onclick = () => doAuth('login');
  $('btn-register').onclick = () => doAuth('register');
  $('auth-password').addEventListener('keydown', (e) => { if (e.key === 'Enter') doAuth('login'); });

  $('btn-add-guild').onclick = openCreateGuild;
  $('btn-join-guild').onclick = openJoinGuild;
  $('btn-add-channel').onclick = openCreateChannel;
  $('btn-send').onclick = sendChat;
  $('chat-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendChat(); });

  $('btn-copy-invite').onclick = async () => {
    const g = currentGuild();
    if (!g) return;
    try { await navigator.clipboard.writeText(g.inviteCode); toast('Код скопирован: ' + g.inviteCode); }
    catch { toast('Код: ' + g.inviteCode); }
  };

  $('btn-mic').onclick = toggleMute;
  $('btn-cam').onclick = toggleCam;
  $('btn-screen').onclick = toggleScreen;
  $('btn-noise').onclick = toggleNoise;
  $('btn-back').onclick = closeMainMobile;
  $('btn-settings').onclick = openDeviceSettings;
  $('btn-deafen').onclick = toggleDeafen;

  $('btn-dms').onclick = () => {
    refreshDMs().catch(() => {});
    state.dmMode = true;
    state.currentDMId = null;
    state.currentChannelId = null;
    renderSidebar();
    renderMain();
    renderGuildList();
  };
  $('btn-new-dm').onclick = openNewDM;
  $('btn-members').onclick = openMembers;
  $('btn-roles').onclick = openRoles;
  $('btn-soundboard').onclick = openSoundboard;
  $('user-avatar').onclick = () => openProfile();

  $('btn-attach').onclick = () => $('file-input').click();
  $('file-input').onchange = (e) => {
    if (e.target.files && e.target.files.length) uploadFiles([...e.target.files]);
    e.target.value = '';
  };
  const chatView = $('chat-view');
  chatView.addEventListener('dragover', (e) => { e.preventDefault(); chatView.classList.add('dragging'); });
  chatView.addEventListener('dragleave', () => chatView.classList.remove('dragging'));
  chatView.addEventListener('drop', (e) => {
    e.preventDefault();
    chatView.classList.remove('dragging');
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) uploadFiles([...e.dataTransfer.files]);
  });
  window.addEventListener('paste', (e) => {
    const files = (e.clipboardData && e.clipboardData.files) || [];
    if (files.length) uploadFiles([...files]);
  });
  window.addEventListener('focus', () => { document.title = 'Vibecord'; });

  $('btn-voice-join').onclick = () => {
    const ch = currentChannel();
    if (ch && ch.type === 'voice') joinVoice(ch.id);
  };
  $('btn-voice-leave').onclick = () => leaveVoice();

  $('modal-backdrop').onclick = (e) => {
    if (e.target === $('modal-backdrop')) closeModal();
  };

  document.addEventListener('fullscreenchange', () => {
    document.querySelectorAll('.tile').forEach((tile) => {
      const btn = tile.querySelector('.tile-fs');
      if (btn) btn.innerHTML = ic(document.fullscreenElement === tile ? 'minimize' : 'maximize');
    });
  });
}

/* ---- автообновление ---- */

function renderUpdater(s) {
  state.updater = s || { state: 'idle' };
  const el = $('update-banner');
  if (!el) return;
  const st = state.updater.state;
  if (st === 'available' || st === 'downloading' || st === 'downloaded') {
    el.classList.remove('hidden');
    if (st === 'downloaded') {
      el.innerHTML = `<span>Обновление ${esc(state.updater.version || '')} готово</span><button id="btn-update-install" class="mini primary">Перезапустить</button>`;
      const b = $('btn-update-install');
      if (b) b.onclick = () => window.desktop.updater.install();
    } else if (st === 'downloading') {
      el.innerHTML = `<span>Загружается обновление… ${state.updater.percent || 0}%</span>`;
    } else {
      el.innerHTML = `<span>Доступно обновление ${esc(state.updater.version || '')} — скачивается…</span>`;
    }
  } else {
    el.classList.add('hidden');
    el.innerHTML = '';
  }
  const btn = $('btn-check-update');
  if (btn) btn.textContent = st === 'checking' ? 'Проверяю…' : 'Проверить обновления';
}

async function boot() {
  bindUI();
  $('auth-server').value = state.server;
  $('auth-secret').value = state.secret;

  if (window.desktop && window.desktop.version) {
    window.desktop.version().then((v) => { $('app-version').textContent = 'v' + v; }).catch(() => {});
  }
  if (window.desktop && window.desktop.updater) {
    window.desktop.updater.onState((s) => renderUpdater(s));
    window.desktop.updater.state().then((s) => renderUpdater(s)).catch(() => {});
  }

  if (state.token) {
    try {
      const data = await api('GET', '/api/me');
      state.guilds = data.guilds || [];
      state.me = data.user;
      await enterApp();
      return;
    } catch (e) {
      if (e.message === 'bad secret') {
        $('auth-error').textContent = 'Неверный ключ сервера';
      } else {
        // token invalid -> show login
        state.token = '';
        localStorage.removeItem('dl-token');
      }
    }
  }
  $('auth-view').classList.remove('hidden');
}

boot();
