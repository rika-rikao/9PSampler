// ===== 1. IndexedDB ラッパー (設定 + 音声バイナリ永続化) =====
const DB_NAME = 'CuePadDB';
const DB_VER = 1;

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VER);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
      if (!db.objectStoreNames.contains('audio')) db.createObjectStore('audio');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function dbGet(store, key) {
  const db = await openDB();
  return new Promise((res, rej) => {
    const tx = db.transaction(store, 'readonly');
    const req = tx.objectStore(store).get(key);
    req.onsuccess = () => res(req.result);
    req.onerror = () => rej(req.error);
  });
}

async function dbSet(store, key, val) {
  const db = await openDB();
  return new Promise((res, rej) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).put(val, key);
    tx.oncomplete = () => res();
    tx.onerror = () => rej(tx.error);
  });
}

async function dbDel(store, key) {
  const db = await openDB();
  return new Promise((res, rej) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).delete(key);
    tx.oncomplete = () => res();
    tx.onerror = () => rej(tx.error);
  });
}

// ===== 2. アプリ状態管理 (5タブ × 9パッド) =====
const TAB_COUNT = 5;
const PAD_COUNT = 9;

function createDefaultState() {
  return {
    activeTab: 0,
    tabs: Array.from({ length: TAB_COUNT }, (_, t) => ({
      name: `Set ${t + 1}`,
      pads: Array.from({ length: PAD_COUNT }, (_, p) => ({
        id: `t${t}_p${p}`,
        name: `Pad ${p + 1}`,
        hasAudio: false,
        fileName: '',
        mode: 'oneshot', // 'oneshot' | 'loop'
        startSec: 0,
        loopA: 0,
        loopB: 0,
        fadeIn: 0,
        fadeOut: 0.2,
        volume: 1.0,
        sourceUrl: ''
      }))
    }))
  };
}

let state = createDefaultState();
const bufferCache = new Map(); // padId -> AudioBuffer
const activeVoices = new Map(); // padId -> { source, gain, startedAt, offset, duration, fadeOut, mode, loopA, loopB }

// ===== 3. Web Audio エンジン =====
let audioCtx = null;
let samplerBus = null;
let localMonitorGain = null;
let broadcastBus = null;
let pipStreamDest = null;
let rtcStreamDest = null;

let micStream = null;
let micSource = null;
let micGain = null;
let micMonitorGain = null;
let micEnabled = false;
let isPipActive = false;

function ensureAudio() {
  if (!audioCtx) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    audioCtx = new AudioCtx({ latencyHint: 'interactive' });

    samplerBus = audioCtx.createGain();
    localMonitorGain = audioCtx.createGain();
    broadcastBus = audioCtx.createGain();
    pipStreamDest = audioCtx.createMediaStreamDestination();
    rtcStreamDest = audioCtx.createMediaStreamDestination();

    // サンプラー音 -> ローカル出力 & 配信バス
    samplerBus.connect(localMonitorGain);
    samplerBus.connect(broadcastBus);

    localMonitorGain.connect(audioCtx.destination);
    broadcastBus.connect(rtcStreamDest);
  }
  if (audioCtx.state === 'suspended') {
    audioCtx.resume();
  }
}

async function getDecodedBuffer(padId) {
  if (bufferCache.has(padId)) return bufferCache.get(padId);
  const raw = await dbGet('audio', padId);
  if (!raw) return null;
  ensureAudio();
  const buf = await audioCtx.decodeAudioData(raw.slice(0));
  bufferCache.set(padId, buf);
  return buf;
}

// ファイル読み込み共通関数（ローカル選択 & D&D共用）
async function loadAudioFileToPad(pad, file) {
  if (!pad || !file) return null;
  try {
    const arrBuf = await file.arrayBuffer();
    ensureAudio();
    const decoded = await audioCtx.decodeAudioData(arrBuf.slice(0));

    await dbSet('audio', pad.id, arrBuf);
    bufferCache.set(pad.id, decoded);

    pad.hasAudio = true;
    pad.fileName = file.name;
    if (!pad.name || /^Pad \d+$/.test(pad.name)) {
      pad.name = file.name.replace(/\.[^.]+$/, '');
    }
    pad.loopB = Number(decoded.duration.toFixed(2));

    saveMeta();
    renderGrid();
    return decoded;
  } catch (err) {
    alert(`音声ファイルの読み込みに失敗しました: ${err.message}`);
    return null;
  }
}

// パッド再生・停止
async function togglePad(pad, forceStartAt = null) {
  ensureAudio();
  if (activeVoices.has(pad.id) && forceStartAt === null) {
    stopPad(pad.id, pad.fadeOut);
    return;
  }
  if (activeVoices.has(pad.id)) {
    stopPad(pad.id, 0.02);
  }

  const buffer = await getDecodedBuffer(pad.id);
  if (!buffer) return;

  const now = audioCtx.currentTime;
  const src = audioCtx.createBufferSource();
  src.buffer = buffer;

  const gain = audioCtx.createGain();
  const targetVol = Math.max(0.0001, pad.volume);

  if (pad.fadeIn > 0) {
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(targetVol, now + pad.fadeIn);
  } else {
    gain.gain.setValueAtTime(targetVol, now);
  }

  src.connect(gain);
  gain.connect(samplerBus);

  let offset = forceStartAt !== null ? forceStartAt : (pad.startSec || 0);
  if (offset >= buffer.duration) offset = 0;

  if (pad.mode === 'loop') {
    src.loop = true;
    const a = Math.max(0, Math.min(pad.loopA || 0, buffer.duration));
    const b = pad.loopB > a ? Math.min(pad.loopB, buffer.duration) : buffer.duration;
    src.loopStart = a;
    src.loopEnd = b;
    src.start(now, offset);
  } else {
    src.loop = false;
    src.start(now, offset);
    const remain = buffer.duration - offset;
    if (pad.fadeOut > 0 && remain > pad.fadeOut) {
      gain.gain.setValueAtTime(targetVol, now + remain - pad.fadeOut);
      gain.gain.linearRampToValueAtTime(0.0001, now + remain);
    }
  }

  const voice = {
    source: src,
    gain,
    startedAt: now,
    offset,
    duration: buffer.duration,
    mode: pad.mode,
    loopA: src.loopStart,
    loopB: src.loopEnd
  };
  activeVoices.set(pad.id, voice);

  src.onended = () => {
    if (activeVoices.get(pad.id) === voice) {
      activeVoices.delete(pad.id);
      updatePadPlayingUI(pad.id, false);
    }
  };
  updatePadPlayingUI(pad.id, true);
}

function stopPad(padId, fadeOutSec = 0.1) {
  const voice = activeVoices.get(padId);
  if (!voice || !audioCtx) return;

  const now = audioCtx.currentTime;
  const g = voice.gain.gain;
  g.cancelScheduledValues(now);
  g.setValueAtTime(Math.max(0.0001, g.value), now);

  if (fadeOutSec > 0) {
    g.linearRampToValueAtTime(0.0001, now + fadeOutSec);
    try { voice.source.stop(now + fadeOutSec + 0.02); } catch {}
  } else {
    try { voice.source.stop(now); } catch {}
  }
  activeVoices.delete(padId);
  updatePadPlayingUI(padId, false);
}

function stopAllPads() {
  for (const padId of Array.from(activeVoices.keys())) {
    stopPad(padId, 0.1);
  }
}

// ===== 4. マイク入力 =====
async function toggleMic() {
  ensureAudio();
  const btn = document.getElementById('btn-mic');
  if (!micEnabled) {
    try {
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false
        }
      });
      micSource = audioCtx.createMediaStreamSource(micStream);
      micGain = audioCtx.createGain();
      micMonitorGain = audioCtx.createGain();

      micGain.gain.value = parseFloat(document.getElementById('mic-vol').value);
      micMonitorGain.gain.value = document.getElementById('mic-monitor').checked ? 1 : 0;

      micSource.connect(micGain);
      micGain.connect(broadcastBus);
      micGain.connect(micMonitorGain);
      micMonitorGain.connect(localMonitorGain);

      micEnabled = true;
      btn.textContent = 'Mic ON';
      btn.classList.add('on');
    } catch (e) {
      alert('マイクの取得に失敗しました: ' + e.message);
    }
  } else {
    if (micStream) micStream.getTracks().forEach((t) => t.stop());
    if (micSource) micSource.disconnect();
    micEnabled = false;
    btn.textContent = 'Mic OFF';
    btn.classList.remove('on');
  }
}

// ===== 5. PiP (フロートミニ再生) モード =====
let pipRaf = null;

async function togglePiP() {
  ensureAudio();
  const video = document.getElementById('pip-video');
  const canvas = document.getElementById('pip-canvas');
  const ctx = canvas.getContext('2d');
  const btn = document.getElementById('btn-pip');

  if (document.pictureInPictureElement || isPipActive) {
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
    } catch {}
    exitPipCleanup();
    return;
  }

  const drawPip = () => {
    ctx.fillStyle = '#0f111a';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#00e5ff';
    ctx.font = 'bold 22px sans-serif';
    ctx.fillText('CuePad Active', 20, 44);
    ctx.fillStyle = '#eef1f7';
    ctx.font = '16px sans-serif';
    ctx.fillText(`Playing: ${activeVoices.size} pads`, 20, 84);
    ctx.fillText(`Mic: ${micEnabled ? 'ON' : 'OFF'}`, 20, 114);
    ctx.fillStyle = activeVoices.size > 0 ? '#ff3d71' : '#3a4060';
    ctx.fillRect(20, 136, 280, 14);
    if (isPipActive) pipRaf = requestAnimationFrame(drawPip);
  };

  isPipActive = true;
  drawPip();

  try { localMonitorGain.disconnect(audioCtx.destination); } catch {}
  localMonitorGain.connect(pipStreamDest);

  const canvasStream = canvas.captureStream(15);
  const combined = new MediaStream([
    ...canvasStream.getVideoTracks(),
    ...pipStreamDest.stream.getAudioTracks()
  ]);

  video.srcObject = combined;
  video.muted = false;
  await video.play();

  try {
    if (video.requestPictureInPicture) {
      await video.requestPictureInPicture();
    } else if (video.webkitSetPresentationMode) {
      video.webkitSetPresentationMode('picture-in-picture');
    }
    btn.classList.add('on');
  } catch (e) {
    alert('PiP開始に失敗しました: ' + e.message);
    exitPipCleanup();
  }
}

function exitPipCleanup() {
  isPipActive = false;
  cancelAnimationFrame(pipRaf);
  const btn = document.getElementById('btn-pip');
  btn.classList.remove('on');
  if (audioCtx && localMonitorGain) {
    try { localMonitorGain.disconnect(pipStreamDest); } catch {}
    localMonitorGain.connect(audioCtx.destination);
  }
}

document.getElementById('pip-video').addEventListener('leavepictureinpicture', exitPipCleanup);

// ===== 6. WebRTC (送信側 / 受信側 分離モーダル対応) =====
let pc = null;

function setRtcStatusAll(text) {
  document.getElementById('rtc-status').textContent = `状態: ${text}`;
  document.getElementById('rtc-sender-status').textContent = `状態: ${text}`;
  document.getElementById('rtc-receiver-status').textContent = `状態: ${text}`;
  document.getElementById('receiver-status').textContent = text;
}

function boostOpusSdp(sdp) {
  return sdp.replace(
    /a=fmtp:(\d+) (.+)/g,
    (m, pt, params) => {
      if (params.includes('minptime')) {
        return `a=fmtp:${pt} ${params};stereo=1;sprop-stereo=1;maxaveragebitrate=128000`;
      }
      return m;
    }
  );
}

function createPeer() {
  if (pc) pc.close();
  pc = new RTCPeerConnection({
    iceServers: [{ urls: 'stun:stun.l.google.com:19302' }]
  });
  pc.onconnectionstatechange = () => {
    setRtcStatusAll(pc.connectionState);
  };
  pc.ontrack = (ev) => {
    const remoteAudio = document.getElementById('rtc-remote-audio');
    remoteAudio.srcObject = ev.streams[0];
    document.getElementById('receiver-banner').classList.remove('hidden');
  };
  return pc;
}

async function gatherIceComplete(peer) {
  if (peer.iceGatheringState === 'complete') return;
  await new Promise((resolve) => {
    const check = () => {
      if (peer.iceGatheringState === 'complete') {
        peer.removeEventListener('icegatheringstatechange', check);
        resolve();
      }
    };
    peer.addEventListener('icegatheringstatechange', check);
    setTimeout(resolve, 2500);
  });
}

async function rtcCreateOffer() {
  ensureAudio();
  const peer = createPeer();
  rtcStreamDest.stream.getAudioTracks().forEach((t) => peer.addTrack(t, rtcStreamDest.stream));

  const offer = await peer.createOffer();
  offer.sdp = boostOpusSdp(offer.sdp);
  await peer.setLocalDescription(offer);
  await gatherIceComplete(peer);

  document.getElementById('rtc-sender-offer-box').value = JSON.stringify(peer.localDescription);
  setRtcStatusAll('Offer生成済み（受信側へ渡してください）');
}

async function rtcAcceptOffer() {
  const txt = document.getElementById('rtc-receiver-offer-box').value.trim();
  if (!txt) return alert('送信側のOfferテキストを貼り付けてください');
  const peer = createPeer();
  await peer.setRemoteDescription(JSON.parse(txt));
  const answer = await peer.createAnswer();
  answer.sdp = boostOpusSdp(answer.sdp);
  await peer.setLocalDescription(answer);
  await gatherIceComplete(peer);

  document.getElementById('rtc-receiver-answer-box').value = JSON.stringify(peer.localDescription);
  setRtcStatusAll('Answer生成済み（送信側へ返してください）');
}

async function rtcApplyAnswer() {
  const txt = document.getElementById('rtc-sender-answer-box').value.trim();
  if (!txt || !pc) return alert('先にOfferを作成し、受信側のAnswerを貼り付けてください');
  await pc.setRemoteDescription(JSON.parse(txt));
  setRtcStatusAll('接続試行中...');
}

// ===== 7. UI 描画 & マルチタッチフェーダー & タブ長押し/右クリック =====
function saveMeta() {
  dbSet('meta', 'appState', state);
}

function renameTabPrompt(idx) {
  const current = state.tabs[idx].name;
  const next = prompt(`タブ ${idx + 1} の名前を入力してください`, current);
  if (next !== null) {
    state.tabs[idx].name = next.trim() || `Set ${idx + 1}`;
    saveMeta();
    renderTabs();
  }
}

function renderTabs() {
  const bar = document.getElementById('tab-bar');
  bar.innerHTML = '';
  state.tabs.forEach((tab, idx) => {
    const btn = document.createElement('button');
    btn.className = `tab-btn ${idx === state.activeTab ? 'active' : ''}`;
    btn.textContent = tab.name;

    let longPressTimer = null;
    let didLongPress = false;

    const cancelLongPress = () => {
      if (longPressTimer) {
        clearTimeout(longPressTimer);
        longPressTimer = null;
      }
    };

    btn.addEventListener('pointerdown', (e) => {
      if (e.button === 2) return;
      didLongPress = false;
      longPressTimer = setTimeout(() => {
        didLongPress = true;
        renameTabPrompt(idx);
      }, 500);
    });
    btn.addEventListener('pointerup', cancelLongPress);
    btn.addEventListener('pointerleave', cancelLongPress);
    btn.addEventListener('pointercancel', cancelLongPress);

    btn.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      cancelLongPress();
      renameTabPrompt(idx);
    });

    btn.onclick = () => {
      if (didLongPress) {
        didLongPress = false;
        return;
      }
      state.activeTab = idx;
      saveMeta();
      renderTabs();
      renderGrid();
    };
    bar.appendChild(btn);
  });
}

function renderGrid() {
  const grid = document.getElementById('pad-grid');
  grid.innerHTML = '';
  const pads = state.tabs[state.activeTab].pads;

  pads.forEach((pad) => {
    const cell = document.createElement('div');
    cell.className = `pad-cell ${pad.hasAudio ? '' : 'empty'} ${activeVoices.has(pad.id) ? 'playing' : ''}`;
    cell.dataset.padId = pad.id;

    // パッドへのファイルD&D登録
    cell.addEventListener('dragenter', (e) => {
      e.preventDefault();
      cell.classList.add('drag-over');
    });
    cell.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      cell.classList.add('drag-over');
    });
    cell.addEventListener('dragleave', (e) => {
      if (!cell.contains(e.relatedTarget)) {
        cell.classList.remove('drag-over');
      }
    });
    cell.addEventListener('drop', async (e) => {
      e.preventDefault();
      cell.classList.remove('drag-over');
      const file = e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) {
        await loadAudioFileToPad(pad, file);
      }
    });

    // 左側：パッド本体
    const trigger = document.createElement('div');
    trigger.className = 'pad-trigger';
    trigger.innerHTML = `
      <div class="pad-top">
        <span class="pad-badge ${pad.mode === 'loop' ? 'loop' : ''}">${pad.mode === 'loop' ? 'LOOP' : '1SHOT'}</span>
        <button class="pad-edit-btn" title="パッド設定">⚙</button>
      </div>
      <div class="pad-name">${escapeHtml(pad.name)}</div>
      <div class="pad-progress"><div class="pad-progress-bar"></div></div>
    `;

    trigger.querySelector('.pad-edit-btn').addEventListener('pointerdown', (e) => {
      e.stopPropagation();
    });
    trigger.querySelector('.pad-edit-btn').addEventListener('click', (e) => {
      e.stopPropagation();
      openPadEditor(pad);
    });

    trigger.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      if (!pad.hasAudio) {
        openPadEditor(pad);
      } else {
        togglePad(pad);
      }
    });

    // 右側：自作マルチタッチフェーダー
    const fader = document.createElement('div');
    fader.className = 'pad-fader';
    const pct = Math.max(0, Math.min(1, pad.volume)) * 100;
    fader.innerHTML = `
      <div class="pad-fader-fill" style="height:${pct}%"></div>
      <div class="pad-fader-thumb" style="bottom:clamp(10px, ${pct}%, calc(100% - 10px))"></div>
    `;

    const updateVolFromPointer = (clientY) => {
      const rect = fader.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (rect.bottom - clientY) / rect.height));
      pad.volume = Number(ratio.toFixed(2));
      const newPct = ratio * 100;
      fader.querySelector('.pad-fader-fill').style.height = `${newPct}%`;
      fader.querySelector('.pad-fader-thumb').style.bottom = `clamp(10px, ${newPct}%, calc(100% - 10px))`;

      const v = activeVoices.get(pad.id);
      if (v && audioCtx) {
        v.gain.gain.setTargetAtTime(Math.max(0.0001, pad.volume), audioCtx.currentTime, 0.015);
      }
    };

    fader.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      fader.setPointerCapture(e.pointerId);
      updateVolFromPointer(e.clientY);
    });
    fader.addEventListener('pointermove', (e) => {
      if (fader.hasPointerCapture(e.pointerId)) {
        updateVolFromPointer(e.clientY);
      }
    });
    fader.addEventListener('pointerup', () => saveMeta());

    cell.appendChild(trigger);
    cell.appendChild(fader);
    grid.appendChild(cell);
  });
}

function updatePadPlayingUI(padId, isPlaying) {
  const cell = document.querySelector(`.pad-cell[data-pad-id="${padId}"]`);
  if (cell) cell.classList.toggle('playing', isPlaying);
}

// 再生プログレスバー更新ループ
function progressLoop() {
  if (audioCtx) {
    const now = audioCtx.currentTime;
    activeVoices.forEach((v, padId) => {
      const cell = document.querySelector(`.pad-cell[data-pad-id="${padId}"] .pad-progress-bar`);
      if (!cell || !v.duration) return;
      let pos = v.offset + (now - v.startedAt);
      if (v.mode === 'loop' && v.loopB > v.loopA && pos > v.loopA) {
        pos = v.loopA + ((pos - v.loopA) % (v.loopB - v.loopA));
      }
      const pct = Math.min(100, (pos / v.duration) * 100);
      cell.style.width = `${pct}%`;
    });
  }
  requestAnimationFrame(progressLoop);
}

// ===== 8. パッド詳細編集モーダル & 波形スクロール送り =====
let editingPad = null;
let editingBuffer = null;

async function openPadEditor(pad) {
  editingPad = pad;
  document.getElementById('edit-name').value = pad.name;
  document.getElementById('edit-mode').value = pad.mode;
  document.getElementById('edit-start').value = pad.startSec || 0;
  document.getElementById('edit-loop-a').value = pad.loopA || 0;
  document.getElementById('edit-loop-b').value = pad.loopB || 0;
  document.getElementById('edit-fade-in').value = pad.fadeIn || 0;
  document.getElementById('edit-fade-out').value = pad.fadeOut ?? 0.2;
  document.getElementById('edit-file-info').textContent = pad.hasAudio ? (pad.fileName || '音声設定済み') : '未設定';

  document.getElementById('modal-pad').classList.remove('hidden');
  editingBuffer = pad.hasAudio ? await getDecodedBuffer(pad.id) : null;
  drawWaveform();
}

function drawWaveform() {
  const canvas = document.getElementById('wave-canvas');
  const ctx = canvas.getContext('2d');
  const w = canvas.width;
  const h = canvas.height;
  ctx.fillStyle = '#101320';
  ctx.fillRect(0, 0, w, h);

  if (!editingBuffer) {
    ctx.fillStyle = '#8f9bb3';
    ctx.font = '14px sans-serif';
    ctx.fillText('音声ファイル未読込', 20, h / 2);
    return;
  }

  const data = editingBuffer.getChannelData(0);
  const step = Math.ceil(data.length / w);
  const amp = h / 2;
  ctx.fillStyle = '#00e5ff';

  for (let i = 0; i < w; i++) {
    let min = 1.0, max = -1.0;
    for (let j = 0; j < step; j++) {
      const val = data[i * step + j] || 0;
      if (val < min) min = val;
      if (val > max) max = val;
    }
    ctx.fillRect(i, (1 + min) * amp, 1, Math.max(1, (max - min) * amp));
  }

  const dur = editingBuffer.duration;
  const startSec = parseFloat(document.getElementById('edit-start').value) || 0;
  const loopA = parseFloat(document.getElementById('edit-loop-a').value) || 0;
  const loopB = parseFloat(document.getElementById('edit-loop-b').value) || dur;

  if (document.getElementById('edit-mode').value === 'loop') {
    const xA = (loopA / dur) * w;
    const xB = (loopB / dur) * w;
    ctx.fillStyle = 'rgba(0, 230, 118, 0.22)';
    ctx.fillRect(xA, 0, Math.max(2, xB - xA), h);
  }
  const xS = (startSec / dur) * w;
  ctx.fillStyle = '#ff3d71';
  ctx.fillRect(xS, 0, 3, h);
}

const waveCanvas = document.getElementById('wave-canvas');
const seekFromWave = (clientX) => {
  if (!editingBuffer || !editingPad) return;
  const rect = waveCanvas.getBoundingClientRect();
  const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  const sec = Number((ratio * editingBuffer.duration).toFixed(2));
  document.getElementById('edit-start').value = sec;
  drawWaveform();
  if (activeVoices.has(editingPad.id)) {
    togglePad(editingPad, sec);
  }
};
waveCanvas.addEventListener('pointerdown', (e) => {
  waveCanvas.setPointerCapture(e.pointerId);
  seekFromWave(e.clientX);
});
waveCanvas.addEventListener('pointermove', (e) => {
  if (waveCanvas.hasPointerCapture(e.pointerId)) seekFromWave(e.clientX);
});

// ローカルファイル読み込み
document.getElementById('edit-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file || !editingPad) return;
  const decoded = await loadAudioFileToPad(editingPad, file);
  if (!decoded) return;

  document.getElementById('edit-name').value = editingPad.name;
  document.getElementById('edit-loop-b').value = editingPad.loopB;
  document.getElementById('edit-file-info').textContent = `${file.name} (${decoded.duration.toFixed(1)}s)`;
  editingBuffer = decoded;
  drawWaveform();
});

document.getElementById('btn-save-pad').onclick = () => {
  if (!editingPad) return;
  editingPad.name = document.getElementById('edit-name').value || 'Pad';
  editingPad.mode = document.getElementById('edit-mode').value;
  editingPad.startSec = parseFloat(document.getElementById('edit-start').value) || 0;
  editingPad.loopA = parseFloat(document.getElementById('edit-loop-a').value) || 0;
  editingPad.loopB = parseFloat(document.getElementById('edit-loop-b').value) || 0;
  editingPad.fadeIn = parseFloat(document.getElementById('edit-fade-in').value) || 0;
  editingPad.fadeOut = parseFloat(document.getElementById('edit-fade-out').value) || 0;
  saveMeta();
  renderGrid();
  document.getElementById('modal-pad').classList.add('hidden');
};

document.getElementById('btn-test-play').onclick = () => {
  if (!editingPad || !editingPad.hasAudio) return;
  editingPad.mode = document.getElementById('edit-mode').value;
  editingPad.startSec = parseFloat(document.getElementById('edit-start').value) || 0;
  editingPad.loopA = parseFloat(document.getElementById('edit-loop-a').value) || 0;
  editingPad.loopB = parseFloat(document.getElementById('edit-loop-b').value) || 0;
  editingPad.fadeIn = parseFloat(document.getElementById('edit-fade-in').value) || 0;
  editingPad.fadeOut = parseFloat(document.getElementById('edit-fade-out').value) || 0;
  togglePad(editingPad);
};

document.getElementById('btn-clear-pad').onclick = async () => {
  if (!editingPad) return;
  stopPad(editingPad.id, 0);
  await dbDel('audio', editingPad.id);
  bufferCache.delete(editingPad.id);
  editingPad.hasAudio = false;
  editingPad.fileName = '';
  editingBuffer = null;
  saveMeta();
  renderGrid();
  drawWaveform();
};

// ===== 9. クラウドJSON一括読込 & 設定書出 =====
document.getElementById('btn-load-cloud').onclick = async () => {
  const url = document.getElementById('cloud-url').value.trim();
  const status = document.getElementById('cloud-status');
  if (!url) return;

  try {
    status.textContent = 'プリセット取得中...';
    const res = await fetch(url);
    const json = await res.json();
    if (!json.tabs) throw new Error('不正なプリセット形式です');

    for (let t = 0; t < Math.min(TAB_COUNT, json.tabs.length); t++) {
      state.tabs[t].name = json.tabs[t].name || state.tabs[t].name;
      const pads = json.tabs[t].pads || [];
      for (let p = 0; p < Math.min(PAD_COUNT, pads.length); p++) {
        const src = pads[p];
        const dst = state.tabs[t].pads[p];
        Object.assign(dst, src, { id: dst.id });

        if (src.audioUrl) {
          status.textContent = `音声取得中: ${dst.name}...`;
          const audioRes = await fetch(src.audioUrl);
          const arrBuf = await audioRes.arrayBuffer();
          await dbSet('audio', dst.id, arrBuf);
          bufferCache.delete(dst.id);
          dst.hasAudio = true;
          dst.fileName = src.audioUrl.split('/').pop();
        }
      }
    }
    saveMeta();
    renderTabs();
    renderGrid();
    status.textContent = 'クラウド読込完了！';
  } catch (e) {
    status.textContent = `エラー: ${e.message}`;
  }
};

document.getElementById('btn-export-json').onclick = () => {
  const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'cuepad-preset.json';
  a.click();
};

// ===== 10. 初期化 & イベント結線 =====
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function init() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(console.warn);
  }

  const saved = await dbGet('meta', 'appState');
  if (saved && saved.tabs) state = saved;

  renderTabs();
  renderGrid();
  progressLoop();

  document.getElementById('btn-mic').onclick = toggleMic;
  document.getElementById('btn-pip').onclick = togglePiP;
  document.getElementById('btn-stop-all').onclick = stopAllPads;

  document.getElementById('master-vol').oninput = (e) => {
    if (samplerBus && audioCtx) {
      samplerBus.gain.setTargetAtTime(parseFloat(e.target.value), audioCtx.currentTime, 0.015);
    }
  };
  document.getElementById('mic-vol').oninput = (e) => {
    if (micGain && audioCtx) {
      micGain.gain.setTargetAtTime(parseFloat(e.target.value), audioCtx.currentTime, 0.015);
    }
  };
  document.getElementById('mic-monitor').onchange = (e) => {
    if (micMonitorGain && audioCtx) {
      micMonitorGain.gain.setTargetAtTime(e.target.checked ? 1 : 0, audioCtx.currentTime, 0.015);
    }
  };

  document.getElementById('btn-io').onclick = () => {
    document.getElementById('edit-tab-name').value = state.tabs[state.activeTab].name;
    document.getElementById('modal-io').classList.remove('hidden');
  };

  document.getElementById('btn-rename-tab').onclick = () => {
    state.tabs[state.activeTab].name = document.getElementById('edit-tab-name').value || `Set ${state.activeTab + 1}`;
    saveMeta();
    renderTabs();
  };

  document.querySelectorAll('.btn-close').forEach((btn) => {
    btn.onclick = () => document.getElementById(btn.dataset.close).classList.add('hidden');
  });

  ['edit-start', 'edit-loop-a', 'edit-loop-b', 'edit-mode'].forEach((id) => {
    document.getElementById(id).addEventListener('change', drawWaveform);
  });

  // WebRTC モーダル切り替え＆実行ボタン
  document.getElementById('btn-open-rtc-sender').onclick = () => {
    document.getElementById('modal-io').classList.add('hidden');
    document.getElementById('modal-rtc-sender').classList.remove('hidden');
  };
  document.getElementById('btn-open-rtc-receiver').onclick = () => {
    document.getElementById('modal-io').classList.add('hidden');
    document.getElementById('modal-rtc-receiver').classList.remove('hidden');
  };

  document.getElementById('btn-rtc-create-offer').onclick = rtcCreateOffer;
  document.getElementById('btn-rtc-accept-offer').onclick = rtcAcceptOffer;
  document.getElementById('btn-rtc-apply-answer').onclick = rtcApplyAnswer;

  document.getElementById('btn-rtc-copy-offer').onclick = () => {
    navigator.clipboard.writeText(document.getElementById('rtc-sender-offer-box').value);
  };
  document.getElementById('btn-rtc-copy-answer').onclick = () => {
    navigator.clipboard.writeText(document.getElementById('rtc-receiver-answer-box').value);
  };
}

init();
