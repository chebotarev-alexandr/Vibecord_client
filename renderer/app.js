'use strict';

/* =========================================================
   Discord Lite — renderer (vanilla JS + WebRTC mesh)
   ========================================================= */

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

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
    peers: {},      // userId -> peer
    audioEls: {},   // key -> audio element
    tiles: {},      // key -> tile element (kept for stable fullscreen)
  },
  media: {
    rawMicStream: null,
    rawMicTrack: null,
    micTrack: null,
    muted: false,
    camStream: null,
    camTrack: null,
    screenStream: null,
    screenTrack: null,
    audioCtx: null,
    rnnoiseNode: null,
    workletCode: null,
    wasmBinary: null,
    noiseSuppress: true,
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
  $('user-avatar').textContent = (state.me.username || '?').slice(0, 1).toUpperCase();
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
      if (state.voice.channelId === msg.channelId) {
        state.voice.participants = msg.participants || [];
        syncVoicePeers();
        renderVoiceView();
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

function renderChannelList() {
  const g = currentGuild();
  const el = $('channel-list');
  if (!g) { el.innerHTML = ''; return; }
  const admin = isAdminRole(g.role);
  el.innerHTML = sortedChannels(g)
    .map((c) => {
      const icon = c.type === 'text' ? '#' : '🔊';
      const perms = c.permissions || {};
      const badge = '';
      return `<div class="channel-row ${c.id === state.currentChannelId ? 'active' : ''}" data-cid="${c.id}">
        <span class="ch-icon">${icon}</span>
        <span class="ch-name">${esc(c.name)}</span>
        ${admin ? `<button class="ch-gear" data-gear="${c.id}" title="Права канала">⚙</button>` : ''}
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
}

function renderMainHeader() {
  const ch = currentChannel();
  const g = currentGuild();
  if (!ch) {
    $('main-title').textContent = g ? g.name : '—';
    $('main-sub').textContent = '';
    return;
  }
  $('main-title').textContent = (ch.type === 'text' ? '# ' : '🔊 ') + ch.name;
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
  micBtn.textContent = m.muted ? '🔇' : '🎤';
  $('btn-cam').classList.toggle('on', !!m.camTrack);
  $('btn-screen').classList.toggle('on', !!m.screenTrack);
  $('btn-noise').classList.toggle('on', m.noiseSuppress);
  $('btn-noise').classList.toggle('off', !m.noiseSuppress);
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
  el.innerHTML = arr
    .map((m) => `<div class="msg">
      <div class="m-avatar">${esc((m.username || '?').slice(0, 1).toUpperCase())}</div>
      <div class="m-body">
        <div class="m-head"><span class="m-author">${esc(m.username)}</span><span class="m-time">${fmtTime(m.createdAt)}</span></div>
        <div class="m-text">${esc(m.content)}</div>
      </div>
    </div>`)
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
      <button class="m-cancel" id="cs-del">Удалить канал</button>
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
  stopRnnoise();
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

async function applyMicPipeline() {
  const raw = state.media.rawMicTrack;
  if (!raw) return;
  if (state.media.noiseSuppress) {
    try {
      await startRnnoise(raw);
      return;
    } catch (e) {
      console.warn('RNNoise недоступен, откат на встроенное шумоподавление:', e);
    }
  }
  stopRnnoise();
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

function stopRnnoise() {
  if (state.media.audioCtx) {
    try { state.media.audioCtx.close(); } catch {}
  }
  state.media.audioCtx = null;
  state.media.rnnoiseNode = null;
}

async function startRnnoise(rawTrack) {
  // tear down any previous pipeline
  stopRnnoise();

  const ctx = new AudioContext({ sampleRate: 48000 });
  state.media.audioCtx = ctx;

  if (!state.media.workletCode) {
    const res = await fetch('vendor/rnnoise-worklet.js');
    if (!res.ok) throw new Error('worklet fetch failed');
    state.media.workletCode = await res.text();
  }
  const blobUrl = URL.createObjectURL(new Blob([state.media.workletCode], { type: 'application/javascript' }));
  await ctx.audioWorklet.addModule(blobUrl);
  URL.revokeObjectURL(blobUrl);

  if (!state.media.wasmBinary) {
    let simd = false;
    try {
      simd = WebAssembly.validate(
        new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11])
      );
    } catch {}
    const wr = await fetch(simd ? 'vendor/rnnoise_simd.wasm' : 'vendor/rnnoise.wasm');
    if (!wr.ok) throw new Error('wasm fetch failed');
    state.media.wasmBinary = await wr.arrayBuffer();
  }

  const node = new AudioWorkletNode(ctx, '@sapphi-red/web-noise-suppressor/rnnoise', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [1],
    processorOptions: { maxChannels: 1, wasmBinary: state.media.wasmBinary },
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
  if (m.rawMicTrack) m.rawMicTrack.enabled = !m.muted;
  if (m.micTrack && m.micTrack !== m.rawMicTrack) m.micTrack.enabled = !m.muted;
  sendVoiceState();
  renderControls();
}

async function toggleNoise() {
  state.media.noiseSuppress = !state.media.noiseSuppress;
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
    <label>Качество стрима экрана</label>
    <select id="dev-res">
      ${['720p', '1080p', '1440p', '4k'].map((r) => `<option value="${r}" ${state.media.screenRes === r ? 'selected' : ''}>${r}</option>`).join('')}
    </select>
    <div class="m-actions">
      <button class="m-cancel" id="m-cancel">Отмена</button>
      <button class="primary" id="m-ok">Применить</button>
    </div>
  `);

  $('m-cancel').onclick = closeModal;
  $('m-ok').onclick = async () => {
    const mic = $('dev-mic').value;
    const out = $('dev-out').value;
    const res = $('dev-res').value;
    const micChanged = mic !== state.media.micDeviceId;
    const outChanged = out !== state.media.outputDeviceId;

    state.media.micDeviceId = mic;
    state.media.outputDeviceId = out;
    state.media.screenRes = res;
    localStorage.setItem('dl-mic', mic);
    localStorage.setItem('dl-out', out);
    localStorage.setItem('dl-res', res);
    closeModal();

    if (micChanged) {
      try { await reacquireMic(); } catch (e) { toast('Микрофон: ' + (e.message || e)); }
    }
    if (outChanged) await applyOutputDevice();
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
      audio: false,
    });
    const track = stream.getVideoTracks()[0];
    state.media.screenStream = stream;
    state.media.screenTrack = track;
    track.onended = () => stopScreen();
    attachLocalTrack('screen', track, stream);
    sendVoiceState();
    renderAll();
  } catch (e) {
    toast('Не удалось захватить экран: ' + (e.message || e));
  }
}

function stopScreen() {
  const track = state.media.screenTrack;
  if (!track) return;
  state.media.screenTrack = null;
  for (const peer of Object.values(state.voice.peers)) {
    if (peer.senders && peer.senders.screen) peer.senders.screen.replaceTrack(null).catch(() => {});
  }
  try { track.stop(); } catch {}
  state.media.screenStream = null;
  sendVoiceState();
  renderAll();
}

/* =========================================================
   WEBRTC MESH
   ========================================================= */

function localKind(track) {
  if (track === state.media.camTrack) return 'cam';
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
  renderAll();
}

function leaveVoice() {
  wsSend({ type: 'voice_leave' });
  for (const id of Object.keys(state.voice.peers)) closePeer(id);
  state.voice.joined = false;
  state.voice.channelId = null;
  state.voice.participants = [];
  stopCam();
  stopScreen();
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
  fs.textContent = '⛶';
  fs.onclick = (ev) => { ev.stopPropagation(); toggleTileFullscreen(div); };
  div.addEventListener('dblclick', () => toggleTileFullscreen(div));
  div.appendChild(v);
  div.appendChild(lbl);
  div.appendChild(fs);
  return div;
}

function syncAudioElements() {
  const cont = $('audio-container');
  const wanted = [];
  for (const peer of Object.values(state.voice.peers)) {
    for (const mid of Object.keys(peer.tracks)) {
      const t = peer.tracks[mid];
      if (!t || !t.track) continue;
      if (t.track.kind === 'audio') {
        wanted.push({ key: peer.id + ':' + mid, track: t.track });
      }
    }
  }
  for (const w of wanted) {
    if (!state.voice.audioEls[w.key]) {
      const el = document.createElement('audio');
      el.autoplay = true;
      el.srcObject = new MediaStream([w.track]);
      if (state.media.outputDeviceId && typeof el.setSinkId === 'function') {
        el.setSinkId(state.media.outputDeviceId).catch(() => {});
      }
      cont.appendChild(el);
      state.voice.audioEls[w.key] = el;
      el.play().catch(() => {});
    }
  }
  for (const key of Object.keys(state.voice.audioEls)) {
    if (!wanted.find((w) => w.key === key)) {
      try { state.voice.audioEls[key].remove(); } catch {}
      delete state.voice.audioEls[key];
    }
  }
}

function renderVoiceView() {
  const ch = currentChannel();
  if (!ch || ch.type !== 'voice') return;

  $('voice-channel-name').textContent = '🔊 ' + ch.name;

  const joined = state.voice.joined && state.voice.channelId === ch.id;
  $('btn-voice-join').classList.toggle('hidden', joined);
  $('btn-voice-leave').classList.toggle('hidden', !joined);

  const partEl = $('voice-participants');
  const parts = joined ? state.voice.participants : [];
  partEl.innerHTML = parts
    .map((p) => {
      const icons = `${p.mic ? '🎤' : '🔇'}${p.cam ? '📷' : ''}${p.screen ? '🖥' : ''}`;
      const you = p.userId === state.me.id ? ' (вы)' : '';
      return `<div class="vp"><span>${esc(p.username)}${you}</span><span class="vp-icons">${icons}</span></div>`;
    })
    .join('');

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
    let el = state.voice.tiles[d.key];
    if (!el) {
      el = makeTile(d.key, d.label, d.stream, d.kind);
      state.voice.tiles[d.key] = el;
      tilesEl.appendChild(el);
    } else {
      const lbl = el.querySelector('.tile-label');
      if (lbl && lbl.textContent !== d.label) lbl.textContent = d.label;
      const v = el.querySelector('video');
      if (v && v.srcObject !== d.stream) v.srcObject = d.stream;
    }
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
  $('btn-settings').onclick = openDeviceSettings;

  $('btn-voice-join').onclick = () => {
    const ch = currentChannel();
    if (ch && ch.type === 'voice') joinVoice(ch.id);
  };
  $('btn-voice-leave').onclick = leaveVoice;

  $('modal-backdrop').onclick = (e) => {
    if (e.target === $('modal-backdrop')) closeModal();
  };
}

async function boot() {
  bindUI();
  $('auth-server').value = state.server;
  $('auth-secret').value = state.secret;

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
