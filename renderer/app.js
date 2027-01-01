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
  server: localStorage.getItem('dl-server') || 'http://localhost:8080',
  token: localStorage.getItem('dl-token') || '',
  secret: localStorage.getItem('dl-secret') || '',
  me: JSON.parse(localStorage.getItem('dl-me') || 'null'),
  guilds: [],
  currentGuildId: null,
  currentChannelId: null,
  messages: {}, // channelId -> [msg]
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
    micDeviceId: localStorage.getItem('dl-mic') || '',
    outputDeviceId: localStorage.getItem('dl-out') || '',
  },
};

/* ---------------- utils ---------------- */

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

function wsSend(obj) {
  if (state.ws && state.ws.readyState === 1) {
    state.ws.send(JSON.stringify(obj));
  }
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
    $('auth-error').textContent = e.message || String(e);
  }
}

async function enterApp() {
  $('auth-view').classList.add('hidden');
  $('app-view').classList.remove('hidden');
  $('user-name').textContent = state.me.username;
  $('user-initial').textContent = (state.me.username || '?').slice(0, 1).toUpperCase();
  try {
    await refreshMe();
  } catch (e) {
    toast('Не удалось загрузить серверы: ' + e.message);
  }
  try {
    const d = await api('GET', '/api/ice');
    if (d.iceServers && d.iceServers.length) state.ice = d.iceServers;
  } catch {}
  connectWS();
  if (state.guilds.length && !state.currentGuildId) selectGuild(state.guilds[0].id);
  renderAll();
}

async function refreshMe() {
  const data = await api('GET', '/api/me');
  state.guilds = data.guilds || [];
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
  ws.onclose = () => {
    if (state.ws === ws) {
      setTimeout(() => { if (state.ws === ws) connectWS(); }, 1500);
    }
  };
  ws.onerror = () => {};
}

function handleWS(msg) {
  switch (msg.type) {
    case 'message': {
      const arr = (state.messages[msg.channelId] = state.messages[msg.channelId] || []);
      arr.push(msg.message);
      if (msg.channelId === state.currentChannelId) renderMessages();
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
function isAdminRole(role) { return role === 'owner' || role === 'admin'; }

function selectGuild(id) {
  state.currentGuildId = id;
  state.currentChannelId = null;
  if (state.voice.joined) leaveVoice();
  renderAll();
}

function selectChannel(id) {
  state.currentChannelId = id;
  const ch = currentChannel();
  if (ch && ch.type === 'voice') {
    renderAll();
  } else {
    loadMessages(id);
    renderAll();
  }
}

/* ---------------- rendering ---------------- */

function renderAll() {
  renderGuildList();
  renderSidebar();
  renderMain();
  renderControls();
  renderVoiceView();
}

function renderGuildList() {
  const el = $('guild-list');
  el.innerHTML = state.guilds
    .map((g) => `<div class="guild-icon ${g.id === state.currentGuildId ? 'active' : ''}" data-gid="${g.id}" title="${esc(g.name)}">${esc((g.name || '?').slice(0, 1).toUpperCase())}</div>`)
    .join('');
  el.querySelectorAll('.guild-icon').forEach((node) => {
    node.onclick = () => selectGuild(node.dataset.gid);
  });
}

function renderSidebar() {
  const g = currentGuild();
  if (!g) {
    $('guild-name').textContent = '—';
    $('invite-code').textContent = '—';
    $('channel-list').innerHTML = '';
    $('btn-add-channel').disabled = true;
    return;
  }
  $('guild-name').textContent = g.name;
  $('invite-code').textContent = g.inviteCode || '—';
  $('btn-add-channel').disabled = !isAdminRole(g.role);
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
  const vol = you
    ? ''
    : `<input class="mem-vol" type="range" min="0" max="100" value="${Math.round(volumeFor('mic', p.userId) * 100)}" data-uid="${esc(p.userId)}" title="Громкость: ${esc(p.username)}">`;
  return `<div class="member ${you ? 'me' : ''}">
    <span class="mem-avatar" style="${avatarStyle(p.username)}">${esc((p.username || '?').slice(0, 1).toUpperCase())}</span>
    <span class="mem-name">${esc(p.username)}${you ? ' (вы)' : ''}</span>
    <span class="mem-icons">${icons}</span>
    ${vol}
  </div>`;
}

function renderChannelList() {
  const g = currentGuild();
  const el = $('channel-list');
  if (!g) { el.innerHTML = ''; return; }
  const admin = isAdminRole(g.role);
  el.innerHTML = sortedChannels(g)
    .map((c) => {
      const icon = c.type === 'text' ? ic('hash') : ic('volume');
      const members = c.type === 'voice' ? (state.voice.members[c.id] || []) : [];
      const membersHtml = members.length
        ? `<div class="channel-members">${members.map(memberRowHtml).join('')}</div>`
        : '';
      return `<div class="channel-block">
        <div class="channel-row ${c.id === state.currentChannelId ? 'active' : ''}" data-cid="${c.id}">
          <span class="ch-icon">${icon}</span>
          <span class="ch-name">${esc(c.name)}</span>
          ${admin ? `<button class="ch-gear" data-gear="${c.id}" title="Настройки канала">${ic('gear', 'ic-sm')}</button>` : ''}
        </div>
        ${membersHtml}
      </div>`;
    })
    .join('');
  el.querySelectorAll('.channel-row').forEach((node) => {
    node.onclick = (ev) => {
      if (ev.target && ev.target.dataset && ev.target.dataset.gear) {
        openChannelSettings(ev.target.dataset.gear);
        return;
      }
      selectChannel(node.dataset.cid);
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

function renderMainHeader() {
  const ch = currentChannel();
  const g = currentGuild();
  if (!ch) {
    $('main-title').textContent = g ? g.name : '—';
    $('main-sub').textContent = '';
    return;
  }
  $('main-title').innerHTML = (ch.type === 'text' ? ic('hash') : ic('volume')) + `<span>${esc(ch.name)}</span>`;
  const perms = ch.permissions || {};
  const role = g ? g.role : '';
  $('main-sub').textContent = ch.type === 'voice'
    ? `подключение: ${permLabel(perms.connect, role)} · микрофон: ${permLabel(perms.speak, role)} · стрим: ${permLabel(perms.stream, role)}`
    : '';
}

function permLabel(p, role) {
  if (p === 'admin') return 'админы';
  if (p === 'none') return 'никто';
  return 'все';
}

function renderMain() {
  renderMainHeader();
  const ch = currentChannel();
  const chat = $('chat-view');
  const voice = $('voice-view');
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

function renderControls() {
  const m = state.media;
  const micBtn = $('btn-mic');
  micBtn.classList.toggle('on', !m.muted);
  micBtn.classList.toggle('off', m.muted);
  micBtn.innerHTML = ic(m.muted ? 'mic-off' : 'mic');
  $('user-panel').classList.toggle('in-voice', !!state.voice.joined);
  $('btn-cam').classList.toggle('on', !!m.camTrack);
  $('btn-screen').classList.toggle('on', !!m.screenTrack);
  const noiseOn = m.noiseMode && m.noiseMode !== 'off';
  $('btn-noise').classList.toggle('on', !!noiseOn);
  $('btn-noise').classList.toggle('off', !noiseOn);
  $('btn-noise').title = 'Шумоподавление: ' + (NOISE_MODES[m.noiseMode] ? NOISE_MODES[m.noiseMode].label : m.noiseMode);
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

function renderMessages() {
  const ch = currentChannel();
  const el = $('messages');
  const arr = (ch && state.messages[ch.id]) || [];
  let prev = null;
  el.innerHTML = arr
    .map((m) => {
      const t = new Date(m.createdAt).getTime();
      const grouped = !!prev && prev.username === m.username && t - prev.t < 5 * 60 * 1000;
      prev = { username: m.username, t };
      const head = grouped
        ? ''
        : `<div class="m-head"><span class="m-author">${esc(m.username)}</span><span class="m-time">${fmtTime(m.createdAt)}</span></div>`;
      return `<div class="msg ${grouped ? 'grouped' : 'first'}">
      <div class="m-avatar" style="${avatarStyle(m.username)}">${esc((m.username || '?').slice(0, 1).toUpperCase())}</div>
      <div class="m-body">
        ${head}
        <div class="m-text">${esc(m.content)}</div>
      </div>
    </div>`;
    })
    .join('');
  el.scrollTop = el.scrollHeight;
}

function sendChat() {
  const input = $('chat-input');
  const ch = currentChannel();
  const text = input.value.trim();
  if (!text || !ch || ch.type !== 'text') return;
  wsSend({ type: 'text', channelId: ch.id, content: text });
  input.value = '';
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
  if (!g || !isAdminRole(g.role)) { toast('Только админ может создавать каналы'); return; }
  openModal(`
    <h2>Новый канал</h2>
    <label>Название</label>
    <input id="new-ch-name" placeholder="напр. Общий" spellcheck="false">
    <label>Тип</label>
    <select id="new-ch-type">
      <option value="text">Текстовый</option>
      <option value="voice">Голосовой</option>
    </select>
    <label>Кто может подключаться</label>
    <select id="new-ch-connect">
      <option value="all">Все</option>
      <option value="admin">Только админы</option>
      <option value="none">Никто</option>
    </select>
    <label>Кто может говорить (микрофон)</label>
    <select id="new-ch-speak">
      <option value="all">Все</option>
      <option value="admin">Только админы</option>
      <option value="none">Никто</option>
    </select>
    <label>Кто может стримить/камеру</label>
    <select id="new-ch-stream">
      <option value="all">Все</option>
      <option value="admin">Только админы</option>
      <option value="none">Никто</option>
    </select>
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
      const ch = await api('POST', `/api/guilds/${g.id}/channels`, {
        name,
        type: $('new-ch-type').value,
        permissions: {
          connect: $('new-ch-connect').value,
          speak: $('new-ch-speak').value,
          stream: $('new-ch-stream').value,
        },
      });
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
  const p = ch.permissions || { connect: 'all', speak: 'all', stream: 'all' };
  openModal(`
    <h2>Настройки канала «${esc(ch.name)}»</h2>
    <label>Название</label>
    <input id="cs-name" value="${esc(ch.name)}" spellcheck="false">
    <label>Кто может подключаться</label>
    <select id="cs-connect">
      <option value="all" ${p.connect === 'all' ? 'selected' : ''}>Все</option>
      <option value="admin" ${p.connect === 'admin' ? 'selected' : ''}>Только админы</option>
      <option value="none" ${p.connect === 'none' ? 'selected' : ''}>Никто</option>
    </select>
    <label>Кто может говорить (микрофон)</label>
    <select id="cs-speak">
      <option value="all" ${p.speak === 'all' ? 'selected' : ''}>Все</option>
      <option value="admin" ${p.speak === 'admin' ? 'selected' : ''}>Только админы</option>
      <option value="none" ${p.speak === 'none' ? 'selected' : ''}>Никто</option>
    </select>
    <label>Кто может стримить/камеру</label>
    <select id="cs-stream">
      <option value="all" ${p.stream === 'all' ? 'selected' : ''}>Все</option>
      <option value="admin" ${p.stream === 'admin' ? 'selected' : ''}>Только админы</option>
      <option value="none" ${p.stream === 'none' ? 'selected' : ''}>Никто</option>
    </select>
    <div class="m-actions">
      <button class="m-cancel danger" id="cs-del">Удалить канал</button>
      <button class="m-cancel" id="m-cancel">Отмена</button>
      <button class="primary" id="m-ok">Сохранить</button>
    </div>
  `);
  $('m-cancel').onclick = closeModal;
  $('m-ok').onclick = async () => {
    try {
      const updated = await api('PATCH', `/api/channels/${ch.id}`, {
        name: $('cs-name').value.trim() || ch.name,
        permissions: {
          connect: $('cs-connect').value,
          speak: $('cs-speak').value,
          stream: $('cs-stream').value,
        },
      });
      const idx = g.channels.findIndex((c) => c.id === updated.id);
      if (idx >= 0) g.channels[idx] = updated;
      closeModal();
      renderSidebar();
      renderMainHeader();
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

function toggleMute() {
  state.media.muted = !state.media.muted;
  const m = state.media;
  playSound(m.muted ? 'mute' : 'unmute');
  if (m.rawMicTrack) m.rawMicTrack.enabled = !m.muted;
  if (m.micTrack && m.micTrack !== m.rawMicTrack) m.micTrack.enabled = !m.muted;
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
    const micChanged = mic !== state.media.micDeviceId;
    const outChanged = out !== state.media.outputDeviceId;
    const noiseChanged = noise !== state.media.noiseMode;

    state.media.micDeviceId = mic;
    state.media.outputDeviceId = out;
    state.media.screenRes = res;
    state.media.noiseMode = noise;
    localStorage.setItem('dl-mic', mic);
    localStorage.setItem('dl-out', out);
    localStorage.setItem('dl-res', res);
    localStorage.setItem('dl-noise', noise);
    closeModal();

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

function screenConstraints(res) {
  const map = {
    '720p': { width: 1280, height: 720, frameRate: 30 },
    '1080p': { width: 1920, height: 1080, frameRate: 30 },
    '1440p': { width: 2560, height: 1440, frameRate: 30 },
    '4k': { width: 3840, height: 2160, frameRate: 30 },
  };
  const c = map[res] || map['1080p'];
  return { width: { ideal: c.width, max: c.width }, height: { ideal: c.height, max: c.height }, frameRate: { ideal: c.frameRate } };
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
  try {
    const id = await pickScreenSource();
    if (!id) return;
    await window.desktop.setScreenSource(id);
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: screenConstraints(state.media.screenRes),
      audio: true,
    });
    const track = stream.getVideoTracks()[0];
    const audioTrack = stream.getAudioTracks()[0] || null;
    state.media.screenStream = stream;
    state.media.screenTrack = track;
    state.media.screenAudioTrack = audioTrack;
    track.onended = () => stopScreen();
    attachLocalTrack('screen', track, stream);
    if (audioTrack) attachLocalTrack('screenaudio', audioTrack, stream);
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

  pc.onicecandidate = (e) => {
    if (e.candidate) wsSend({ type: 'signal', to: peerId, data: { candidate: e.candidate } });
  };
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
  if (state.voice.joined) leaveVoice();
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
  renderAll();
}

function leaveVoice() {
  const was = state.voice.joined;
  wsSend({ type: 'voice_leave' });
  for (const id of Object.keys(state.voice.peers)) closePeer(id);
  state.voice.joined = false;
  state.voice.channelId = null;
  state.voice.participants = [];
  stopCam();
  stopScreen();
  if (was) playSound('leave');
  renderAll();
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
  const v = document.createElement('video');
  v.autoplay = true;
  v.playsInline = true;
  v.muted = true; // audio идёт в отдельные <audio> элементы
  v.srcObject = stream;
  const lbl = document.createElement('div');
  lbl.className = 'tile-label';
  lbl.textContent = label;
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
  for (const [key, el] of Object.entries(state.voice.audioEls)) {
    const meta = state.voice.audioMeta[key] || {};
    const v = volumeFor(meta.kind || 'mic', meta.peerId);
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
  $('btn-voice-join').classList.toggle('hidden', joined);
  $('btn-voice-leave').classList.toggle('hidden', !joined);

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
  $('btn-settings').onclick = openDeviceSettings;

  $('btn-voice-join').onclick = () => {
    const ch = currentChannel();
    if (ch && ch.type === 'voice') joinVoice(ch.id);
  };
  $('btn-voice-leave').onclick = leaveVoice;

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
