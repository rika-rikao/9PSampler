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

// ===== 2. アプリ状態管理 (5タブ × 9パッド + FX設定) =====
const TAB_COUNT = 5;
const PAD_COUNT = 9;

function createDefaultFx() {
  return {
    enabled: false,
    applyMic: false,
    eqLow: 0,
    eqMid: 0,
    eqHigh: 0,
    compThresh: 0,
    compRatio: 1,
    dist: 0,
    bitDepth: 16,
    bitRate: 1,
    pitch: 0,
    formant: 0,
    delayTime: 0.25,
    delayMix: 0,
    reverbMix: 0
  };
}

function createDefaultState() {
  return {
    activeTab: 0,
    fx: createDefaultFx(),
    tabs: Array.from({ length: TAB_COUNT }, (_, t) => ({
      name: `Set ${t + 1}`,
      pads: Array.from({ length: PAD_COUNT }, (_, p) => ({
        id: `t${t}_p${p}`,
        name: `Pad ${p + 1}`,
        hasAudio: false,
        fileName: '',
        mode: 'oneshot',
        inPlaylist: false,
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
const bufferCache = new Map();
const activeVoices = new Map();

// 連続再生状態
const playlistState = {
  active: false,
  tabIndex: 0,
  currentPadId: null,
  history: []
};

// ===== 3. Web Audio & 簡易FXエンジン =====
let audioCtx = null;
let samplerBus = null;
let fxInput = null;
let fxDryGain = null;
let fxWetGain = null;
let fxOutput = null;
let localMonitorGain = null;
let broadcastBus = null;
let pipStreamDest = null;
let rtcStreamDest = null;

// FXノード群
let eqLowNode, eqMidNode, eqHighNode, compNode, distNode, formantNode;
let dspWorkletNode = null;
let delayNode, delayFeedback, delayWet, reverbNode, reverbWet;

let micStream = null;
let micSource = null;
let micGain = null;
let micMonitorGain = null;
let micEnabled = false;
let isPipActive = false;
let docPipWin = null;

const WORKLET_CODE = `
class CuePadDspProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'bitDepth', defaultValue: 16, minValue: 2, maxValue: 16 },
      { name: 'downsample', defaultValue: 1, minValue: 1, maxValue: 24 },
      { name: 'pitchSemis', defaultValue: 0, minValue: -12, maxValue: 12 }
    ];
  }
  constructor() {
    super();
    this.bufSize = 4096;
    this.ringL = new Float32Array(this.bufSize);
    this.ringR = new Float32Array(this.bufSize);
    this.writeIdx = 0;
    this.grainPhase = 0;
    this.holdCounter = 0;
    this.holdL = 0;
    this.holdR = 0;
  }
  process(inputs, outputs, parameters) {
    const input = inputs[0];
    const output = outputs[0];
    if (!input || input.length === 0) return true;

    const inL = input[0];
    const inR = input[1] || input[0];
    const outL = output[0];
    const outR = output[1] || output[0];

    const bits = parameters.bitDepth[0];
    const down = Math.max(1, Math.round(parameters.downsample[0]));
    const semis = parameters.pitchSemis[0];
    const pitchRatio = Math.pow(2, semis / 12);
    const step = Math.pow(0.5, bits - 1);
    const grainLen = 1024;

    for (let i = 0; i < inL.length; i++) {
      this.ringL[this.writeIdx] = inL[i];
      this.ringR[this.writeIdx] = inR[i];

      let sL, sR;
      if (Math.abs(semis) < 0.01) {
        sL = inL[i];
        sR = inR[i];
      } else {
        const readSpeed = pitchRatio - 1.0;
        this.grainPhase = (this.grainPhase + readSpeed / grainLen + 1.0) % 1.0;
        const p1 = this.grainPhase;
        const p2 = (this.grainPhase + 0.5) % 1.0;

        const idx1 = (this.writeIdx - Math.floor(p1 * grainLen) + this.bufSize) % this.bufSize;
        const idx2 = (this.writeIdx - Math.floor(p2 * grainLen) + this.bufSize) % this.bufSize;

        const w1 = 0.5 - 0.5 * Math.cos(2 * Math.PI * p1);
        const w2 = 0.5 - 0.5 * Math.cos(2 * Math.PI * p2);

        sL = this.ringL[idx1] * w1 + this.ringL[idx2] * w2;
        sR = this.ringR[idx1] * w1 + this.ringR[idx2] * w2;
      }

      if (this.holdCounter % down === 0) {
        this.holdL = bits < 16 ? Math.round(sL / step) * step : sL;
        this.holdR = bits < 16 ? Math.round(sR / step) * step : sR;
      }
      this.holdCounter++;

      outL[i] = this.holdL;
      if (outR !== outL) outR[i] = this.holdR;

      this.writeIdx = (this.writeIdx + 1) % this.bufSize;
    }
    return true;
  }
}
registerProcessor('cuepad-dsp', CuePadDspProcessor);
`;

function makeDistortionCurve(amount) {
  const n = 256;
  const curve = new Float32Array(n);
  if (amount <= 0) {
    for (let i = 0; i < n; i++) curve[i] = (i * 2) / n - 1;
    return curve;
  }
  const k = amount * 2.5;
  for (let i = 0; i < n; i++) {
    const x = (i * 2) / n - 1;
    curve[i] = ((3 + k) * x * 20 * (Math.PI / 180)) / (Math.PI + k * Math.abs(x));
  }
  return curve;
}

function makeReverbImpulse(ctx, seconds = 1.8, decay = 2.5) {
  const len = Math.floor(ctx.sampleRate * seconds);
  const impulse = ctx.createBuffer(2, len, ctx.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const data = impulse.getChannelData(ch);
    for (let i = 0; i < len; i++) {
      data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);
    }
  }
  return impulse;
}

async function ensureAudio() {
  if (!audioCtx) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    audioCtx = new AudioCtx({ latencyHint: 'interactive' });

    samplerBus = audioCtx.createGain();
    fxInput = audioCtx.createGain();
    fxDryGain = audioCtx.createGain();
    fxWetGain = audioCtx.createGain();
    fxOutput = audioCtx.createGain();

    localMonitorGain = audioCtx.createGain();
    broadcastBus = audioCtx.createGain();
    pipStreamDest = audioCtx.createMediaStreamDestination();
    rtcStreamDest = audioCtx.createMediaStreamDestination();

    // FXノード構築
    eqLowNode = audioCtx.createBiquadFilter();
    eqLowNode.type = 'lowshelf';
    eqLowNode.frequency.value = 200;

    eqMidNode = audioCtx.createBiquadFilter();
    eqMidNode.type = 'peaking';
    eqMidNode.frequency.value = 1000;
    eqMidNode.Q.value = 1.0;

    eqHighNode = audioCtx.createBiquadFilter();
    eqHighNode.type = 'highshelf';
    eqHighNode.frequency.value = 4000;

    compNode = audioCtx.createDynamicsCompressor();
    distNode = audioCtx.createWaveShaper();
    distNode.oversample = '2x';

    formantNode = audioCtx.createBiquadFilter();
    formantNode.type = 'peaking';
    formantNode.frequency.value = 1200;
    formantNode.Q.value = 1.8;

    delayNode = audioCtx.createDelay(1.0);
    delayFeedback = audioCtx.createGain();
    delayFeedback.gain.value = 0.35;
    delayWet = audioCtx.createGain();

    reverbNode = audioCtx.createConvolver();
    reverbNode.buffer = makeReverbImpulse(audioCtx);
    reverbWet = audioCtx.createGain();

    // Dryパス & 基本FXチェーン接続
    fxInput.connect(fxDryGain);
    fxDryGain.connect(fxOutput);

    // Wetチェーン: fxInput -> EQ -> Comp -> Dist -> Formant -> (Worklet or direct) -> (Dry + Delay + Reverb) -> fxWetGain -> fxOutput
    fxInput.connect(eqLowNode);
    eqLowNode.connect(eqMidNode);
    eqMidNode.connect(eqHighNode);
    eqHighNode.connect(compNode);
    compNode.connect(distNode);
    distNode.connect(formantNode);

    const connectTail = (tailSource) => {
      tailSource.connect(fxWetGain);

      tailSource.connect(delayNode);
      delayNode.connect(delayFeedback);
      delayFeedback.connect(delayNode);
      delayNode.connect(delayWet);
      delayWet.connect(fxWetGain);

      tailSource.connect(reverbNode);
      reverbNode.connect(reverbWet);
      reverbWet.connect(fxWetGain);
    };

    connectTail(formantNode);
    fxWetGain.connect(fxOutput);

    // Workletを非同期で挿し込む
    if (audioCtx.audioWorklet) {
      try {
        const blob = new Blob([WORKLET_CODE], { type: 'application/javascript' });
        const url = URL.createObjectURL(blob);
        await audioCtx.audioWorklet.addModule(url);
        URL.revokeObjectURL(url);
        dspWorkletNode = new AudioWorkletNode(audioCtx, 'cuepad-dsp');
        formantNode.disconnect();
        formantNode.connect(dspWorkletNode);
        connectTail(dspWorkletNode);
      } catch (e) {
        console.warn('AudioWorklet初期化スキップ:', e);
      }
    }

    samplerBus.connect(fxInput);
    fxOutput.connect(localMonitorGain);
    fxOutput.connect(broadcastBus);

    localMonitorGain.connect(audioCtx.destination);
    broadcastBus.connect(rtcStreamDest);

    applyFxParams();
  }
  if (audioCtx.state === 'suspended') {
    await audioCtx.resume();
  }
}

function applyFxParams() {
  if (!audioCtx || !fxDryGain) return;
  const fx = state.fx;
  const now = audioCtx.currentTime;

  fxDryGain.gain.setTargetAtTime(fx.enabled ? 0 : 1, now, 0.015);
  fxWetGain.gain.setTargetAtTime(fx.enabled ? 1 : 0, now, 0.015);

  eqLowNode.gain.setTargetAtTime(fx.eqLow, now, 0.02);
  eqMidNode.gain.setTargetAtTime(fx.eqMid, now, 0.02);
  eqHighNode.gain.setTargetAtTime(fx.eqHigh, now, 0.02);

  compNode.threshold.setTargetAtTime(fx.compThresh, now, 0.02);
  compNode.ratio.setTargetAtTime(fx.compRatio, now, 0.02);
  distNode.curve = makeDistortionCurve(fx.dist);

  // 簡易フォルマント（共鳴周波数シフト）
  const fFreq = 1200 * Math.pow(2, fx.formant / 12);
  formantNode.frequency.setTargetAtTime(fFreq, now, 0.02);
  formantNode.gain.setTargetAtTime(fx.formant === 0 ? 0 : 6, now, 0.02);

  if (dspWorkletNode) {
    dspWorkletNode.parameters.get('bitDepth').setValueAtTime(fx.bitDepth, now);
    dspWorkletNode.parameters.get('downsample').setValueAtTime(fx.bitRate, now);
    dspWorkletNode.parameters.get('pitchSemis').setValueAtTime(fx.pitch, now);
  }

  delayNode.delayTime.setTargetAtTime(fx.delayTime, now, 0.02);
  delayWet.gain.setTargetAtTime(fx.delayMix, now, 0.02);
  reverbWet.gain.setTargetAtTime(fx.reverbMix, now, 0.02);
}

async function getDecodedBuffer(padId) {
  if (bufferCache.has(padId)) return bufferCache.get(padId);
  const raw = await dbGet('audio', padId);
  if (!raw) return null;
  await ensureAudio();
  const buf = await audioCtx.decodeAudioData(raw.slice(0));
  bufferCache.set(padId, buf);
  return buf;
}

// ファイル読み込み共通関数（ローカル選択 & D&D共用）
async function loadAudioFileToPad(pad, file) {
  if (!pad || !file) return null;
  try {
    const arrBuf = await file.arrayBuffer();
    await ensureAudio();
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
async function togglePad(pad, forceStartAt = null, forceOneShotForPlaylist = false) {
  await ensureAudio();
  if (activeVoices.has(pad.id) && forceStartAt === null && !forceOneShotForPlaylist) {
    stopPad(pad.id, pad.fadeOut);
    return;
  }
  if (activeVoices.has(pad.id)) {
    stopPad(pad.id, 0.02, false);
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

  const useLoop = !forceOneShotForPlaylist && pad.mode === 'loop';
  if (useLoop) {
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
    mode: useLoop ? 'loop' : 'oneshot',
    loopA: src.loopStart,
    loopB: src.loopEnd,
    manualStopped: false
  };
  activeVoices.set(pad.id, voice);

  src.onended = () => {
    const isCurrent = activeVoices.get(pad.id) === voice;
    if (isCurrent) {
      activeVoices.delete(pad.id);
      updatePlayingIndicators();
      if (!voice.manualStopped && playlistState.active && playlistState.currentPadId === pad.id) {
        playNextInPlaylist();
      }
    }
  };
  updatePlayingIndicators();
  updateMediaSessionMeta(pad);
}

function stopPad(padId, fadeOutSec = 0.1, stopPlaylistIfMatch = true) {
  const voice = activeVoices.get(padId);
  if (!voice || !audioCtx) return;

  voice.manualStopped = true;
  if (stopPlaylistIfMatch && playlistState.active && playlistState.currentPadId === padId) {
    stopPlaylist(false);
  }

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
  updatePlayingIndicators();
}

function stopTabPads(tabIdx) {
  const tab = state.tabs[tabIdx];
  if (!tab) return;
  tab.pads.forEach((p) => {
    if (activeVoices.has(p.id)) stopPad(p.id, 0.1, true);
  });
}

function stopAllPads() {
  stopPlaylist(false);
  for (const padId of Array.from(activeVoices.keys())) {
    stopPad(padId, 0.1, false);
  }
}

// ===== 4. 連続再生 / ループ / シャッフル / スキップ / 戻る =====
function getPlaylistTargets(tabIdx) {
  const pads = state.tabs[tabIdx]?.pads || [];
  const audioPads = pads.filter((p) => p.hasAudio);
  const specified = audioPads.filter((p) => p.inPlaylist);
  return specified.length > 0 ? specified : audioPads;
}

async function startPlaylist(tabIdx = state.activeTab) {
  const targets = getPlaylistTargets(tabIdx);
  if (targets.length === 0) {
    alert('連続再生できる音声パッドがありません');
    return;
  }
  playlistState.active = true;
  playlistState.tabIndex = tabIdx;
  playlistState.history = [];

  const mode = document.getElementById('pl-mode').value;
  const firstPad = (mode === 'shuffle' || mode === 'shuffle-loop')
    ? targets[Math.floor(Math.random() * targets.length)]
    : targets[0];

  await playPlaylistPad(firstPad);
  updatePlaylistUI();
}

async function playPlaylistPad(pad) {
  if (playlistState.currentPadId && playlistState.currentPadId !== pad.id) {
    stopPad(playlistState.currentPadId, 0.05, false);
  }
  playlistState.currentPadId = pad.id;
  playlistState.history.push(pad.id);
  if (playlistState.history.length > 50) playlistState.history.shift();
  await togglePad(pad, 0, true);
}

async function playNextInPlaylist(manualSkip = false) {
  if (!playlistState.active) return;
  const targets = getPlaylistTargets(playlistState.tabIndex);
  if (targets.length === 0) {
    stopPlaylist(true);
    return;
  }

  const mode = document.getElementById('pl-mode').value;
  const curIdx = targets.findIndex((p) => p.id === playlistState.currentPadId);

  let nextPad = null;
  if (mode === 'shuffle' || mode === 'shuffle-loop') {
    if (!manualSkip && mode === 'shuffle' && playlistState.history.length >= targets.length) {
      stopPlaylist(true);
      return;
    }
    const candidates = targets.length > 1
      ? targets.filter((p) => p.id !== playlistState.currentPadId)
      : targets;
    nextPad = candidates[Math.floor(Math.random() * candidates.length)];
  } else {
    const nextIdx = curIdx + 1;
    if (nextIdx >= targets.length) {
      if (mode === 'seq-loop' || manualSkip) {
        nextPad = targets[0];
      } else {
        stopPlaylist(true);
        return;
      }
    } else {
      nextPad = targets[nextIdx];
    }
  }

  if (nextPad) await playPlaylistPad(nextPad);
}

async function playPrevInPlaylist() {
  if (!playlistState.active) {
    await startPlaylist(state.activeTab);
    return;
  }
  const targets = getPlaylistTargets(playlistState.tabIndex);
  if (targets.length === 0) return;

  if (playlistState.history.length > 1) {
    playlistState.history.pop();
    const prevId = playlistState.history.pop();
    const prevPad = targets.find((p) => p.id === prevId) || targets[0];
    await playPlaylistPad(prevPad);
  } else {
    const curIdx = targets.findIndex((p) => p.id === playlistState.currentPadId);
    const prevIdx = (curIdx - 1 + targets.length) % targets.length;
    await playPlaylistPad(targets[prevIdx]);
  }
}

function stopPlaylist(stopAudio = true) {
  const prevId = playlistState.currentPadId;
  playlistState.active = false;
  playlistState.currentPadId = null;
  if (stopAudio && prevId && activeVoices.has(prevId)) {
    stopPad(prevId, 0.1, false);
  }
  updatePlaylistUI();
}

function updatePlaylistUI() {
  const btn = document.getElementById('btn-pl-toggle');
  if (!btn) return;
  btn.textContent = playlistState.active ? '⏹ 連続停止' : '▶ 連続再生';
  btn.classList.toggle('on', playlistState.active);
}

// ===== 5. マイク入力 =====
function routeMicNodes() {
  if (!micGain || !audioCtx) return;
  try { micGain.disconnect(); } catch {}
  if (state.fx.applyMic) {
    micGain.connect(fxInput);
  } else {
    micGain.connect(broadcastBus);
    micGain.connect(micMonitorGain);
    micMonitorGain.connect(localMonitorGain);
  }
}

async function toggleMic() {
  await ensureAudio();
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
      routeMicNodes();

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

// ===== 6. PiP (PCは完全ミニ画面 / スマホはMediaSession操作対応PiP) =====
let pipRaf = null;

function updateMediaSessionMeta(pad) {
  if (!('mediaSession' in navigator)) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: pad ? pad.name : 'CuePad',
      artist: state.tabs[state.activeTab]?.name || 'CuePad Sampler'
    });
    navigator.mediaSession.setActionHandler('play', () => {
      if (!playlistState.active) startPlaylist(state.activeTab);
    });
    navigator.mediaSession.setActionHandler('pause', () => stopAllPads());
    navigator.mediaSession.setActionHandler('nexttrack', () => playNextInPlaylist(true));
    navigator.mediaSession.setActionHandler('previoustrack', () => playPrevInPlaylist());
  } catch {}
}

async function togglePiP() {
  await ensureAudio();
  const btn = document.getElementById('btn-pip');

  // PCブラウザ (Document PiP対応時): タブ/パッド/フェーダーそのままの完全ミニ画面を起動
  if ('documentPictureInPicture' in window) {
    if (docPipWin) {
      docPipWin.close();
      return;
    }
    try {
      const appEl = document.getElementById('app');
      const placeholder = document.getElementById('pip-placeholder');
      docPipWin = await window.documentPictureInPicture.requestWindow({ width: 390, height: 560 });

      // スタイルシートをミニ画面へ複製
      [...document.styleSheets].forEach((ss) => {
        try {
          const cssText = [...ss.cssRules].map((r) => r.cssText).join('\n');
          const style = docPipWin.document.createElement('style');
          style.textContent = cssText;
          docPipWin.document.head.appendChild(style);
        } catch {
          if (ss.href) {
            const link = docPipWin.document.createElement('link');
            link.rel = 'stylesheet';
            link.href = ss.href;
            docPipWin.document.head.appendChild(link);
          }
        }
      });

      docPipWin.document.body.appendChild(appEl);
      placeholder.classList.remove('hidden');
      btn.classList.add('on');

      docPipWin.addEventListener('pagehide', () => {
        document.body.appendChild(appEl);
        placeholder.classList.add('hidden');
        btn.classList.remove('on');
        docPipWin = null;
      });
      return;
    } catch (e) {
      console.warn('Document PiP失敗、通常PiPへフォールバック:', e);
    }
  }

  // スマホ等: 通常Video PiP + MediaSession
  const video = document.getElementById('pip-video');
  const canvas = document.getElementById('pip-canvas');
  const ctx = canvas.getContext('2d');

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
    ctx.font = 'bold 20px sans-serif';
    ctx.fillText('CuePad Active', 18, 38);
    ctx.fillStyle = '#eef1f7';
    ctx.font = '15px sans-serif';
    ctx.fillText(`Tab: ${state.tabs[state.activeTab].name}`, 18, 70);
    ctx.fillText(`Playing: ${activeVoices.size} pads | Mic: ${micEnabled ? 'ON' : 'OFF'}`, 18, 98);
    ctx.fillText(`Playlist: ${playlistState.active ? 'ON' : 'OFF'}`, 18, 126);
    ctx.fillStyle = activeVoices.size > 0 ? '#ff3d71' : '#3a4060';
    ctx.fillRect(18, 144, 284, 14);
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
  updateMediaSessionMeta(null);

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
document.getElementById('btn-pip-restore').onclick = () => {
  if (docPipWin) docPipWin.close();
};

// ===== 7. WebRTC (送信側 / 受信側 分離モーダル対応) =====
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
  pc.onconnectionstatechange = () => setRtcStatusAll(pc.connectionState);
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
  await ensureAudio();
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

// ===== 8. UI 描画 & 再生中マーク同期 & マルチタッチフェーダー =====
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

function updatePlayingIndicators() {
  // 各パッドの再生表示同期
  document.querySelectorAll('.pad-cell').forEach((cell) => {
    const padId = cell.dataset.padId;
    cell.classList.toggle('playing', activeVoices.has(padId));
  });
  // 各タブの再生マーク同期
  document.querySelectorAll('.tab-btn').forEach((btn, idx) => {
    const tab = state.tabs[idx];
    const hasPlaying = tab && tab.pads.some((p) => activeVoices.has(p.id));
    const badge = btn.querySelector('.tab-play-badge');
    if (badge) badge.classList.toggle('hidden', !hasPlaying);
  });
}

function renderTabs() {
  const bar = document.getElementById('tab-bar');
  bar.innerHTML = '';
  state.tabs.forEach((tab, idx) => {
    const btn = document.createElement('button');
    btn.className = `tab-btn ${idx === state.activeTab ? 'active' : ''}`;
    const hasPlaying = tab.pads.some((p) => activeVoices.has(p.id));
    btn.innerHTML = `
      <span class="tab-label">${escapeHtml(tab.name)}</span>
      <span class="tab-play-badge ${hasPlaying ? '' : 'hidden'}" title="タブ内全停止">▶</span>
    `;

    // タブ内の再生マークタップでそのタブ内を全停止
    const playBadge = btn.querySelector('.tab-play-badge');
    playBadge.addEventListener('pointerdown', (e) => e.stopPropagation());
    playBadge.addEventListener('click', (e) => {
      e.stopPropagation();
      stopTabPads(idx);
    });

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

    // D&D音声登録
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
      if (!cell.contains(e.relatedTarget)) cell.classList.remove('drag-over');
    });
    cell.addEventListener('drop', async (e) => {
      e.preventDefault();
      cell.classList.remove('drag-over');
      const file = e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) await loadAudioFileToPad(pad, file);
    });

    // 左側：パッド本体
    const trigger = document.createElement('div');
    trigger.className = 'pad-trigger';
    trigger.innerHTML = `
      <div class="pad-top">
        <div class="pad-badges-left">
          <span class="pad-badge ${pad.mode === 'loop' ? 'loop' : ''}">${pad.mode === 'loop' ? 'LOOP' : '1SHOT'}</span>
          <span class="pad-play-mark">▶</span>
        </div>
        <button class="pad-edit-btn" title="パッド設定">⚙</button>
      </div>
      <div class="pad-name-row">
        ${pad.inPlaylist ? '<span class="pad-pl-tag">連</span>' : ''}
        <div class="pad-name">${escapeHtml(pad.name)}</div>
      </div>
      <div class="pad-progress"><div class="pad-progress-bar"></div></div>
    `;

    trigger.querySelector('.pad-edit-btn').addEventListener('pointerdown', (e) => e.stopPropagation());
    trigger.querySelector('.pad-edit-btn').addEventListener('click', (e) => {
      e.stopPropagation();
      openPadEditor(pad);
    });

    // パッド本体：ロングタップまたは右クリックで設定モーダル、通常タップで即時再生/停止
    let padLongTimer = null;
    const cancelPadLong = () => {
      if (padLongTimer) {
        clearTimeout(padLongTimer);
        padLongTimer = null;
      }
    };

    trigger.addEventListener('pointerdown', (e) => {
      if (e.button === 2) return;
      e.preventDefault();
      padLongTimer = setTimeout(() => {
        padLongTimer = null;
        openPadEditor(pad);
      }, 500);

      if (!pad.hasAudio) {
        cancelPadLong();
        openPadEditor(pad);
      } else {
        togglePad(pad);
      }
    });
    trigger.addEventListener('pointerup', cancelPadLong);
    trigger.addEventListener('pointerleave', cancelPadLong);
    trigger.addEventListener('pointercancel', cancelPadLong);
    trigger.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      cancelPadLong();
      openPadEditor(pad);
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
      if (fader.hasPointerCapture(e.pointerId)) updateVolFromPointer(e.clientY);
    });
    fader.addEventListener('pointerup', () => saveMeta());

    cell.appendChild(trigger);
    cell.appendChild(fader);
    grid.appendChild(cell);
  });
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

// ===== 9. パッド詳細編集モーダル & 波形スクロール送り =====
let editingPad = null;
let editingBuffer = null;

async function openPadEditor(pad) {
  editingPad = pad;
  document.getElementById('edit-name').value = pad.name;
  document.getElementById('edit-mode').value = pad.mode;
  document.getElementById('edit-in-playlist').checked = !!pad.inPlaylist;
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
  editingPad.inPlaylist = document.getElementById('edit-in-playlist').checked;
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

// ===== 10. FX UI 同期 =====
function syncFxUiFromState() {
  const fx = state.fx;
  document.getElementById('fx-master-enable').checked = fx.enabled;
  document.getElementById('fx-apply-mic').checked = fx.applyMic;
  document.getElementById('fx-eq-low').value = fx.eqLow;
  document.getElementById('fx-eq-mid').value = fx.eqMid;
  document.getElementById('fx-eq-high').value = fx.eqHigh;
  document.getElementById('fx-comp-thresh').value = fx.compThresh;
  document.getElementById('fx-comp-ratio').value = fx.compRatio;
  document.getElementById('fx-dist').value = fx.dist;
  document.getElementById('fx-bit-depth').value = fx.bitDepth;
  document.getElementById('fx-bit-rate').value = fx.bitRate;
  document.getElementById('fx-pitch').value = fx.pitch;
  document.getElementById('fx-formant').value = fx.formant;
  document.getElementById('fx-delay-time').value = fx.delayTime;
  document.getElementById('fx-delay-mix').value = fx.delayMix;
  document.getElementById('fx-reverb-mix').value = fx.reverbMix;

  document.getElementById('val-eq-low').textContent = fx.eqLow;
  document.getElementById('val-eq-mid').textContent = fx.eqMid;
  document.getElementById('val-eq-high').textContent = fx.eqHigh;
  document.getElementById('val-comp-thresh').textContent = `${fx.compThresh}dB`;
  document.getElementById('val-comp-ratio').textContent = `${fx.compRatio}:1`;
  document.getElementById('val-dist').textContent = fx.dist;
  document.getElementById('val-bit-depth').textContent = `${fx.bitDepth}bit`;
  document.getElementById('val-bit-rate').textContent = `${fx.bitRate}x`;
  document.getElementById('val-pitch').textContent = fx.pitch;
  document.getElementById('val-formant').textContent = fx.formant;
  document.getElementById('val-delay-time').textContent = `${fx.delayTime}s`;
  document.getElementById('val-delay-mix').textContent = `${Math.round(fx.delayMix * 100)}%`;
  document.getElementById('val-reverb-mix').textContent = `${Math.round(fx.reverbMix * 100)}%`;
  document.getElementById('btn-fx').classList.toggle('on', fx.enabled);
}

function bindFxEvents() {
  const map = [
    ['fx-eq-low', 'eqLow'], ['fx-eq-mid', 'eqMid'], ['fx-eq-high', 'eqHigh'],
    ['fx-comp-thresh', 'compThresh'], ['fx-comp-ratio', 'compRatio'],
    ['fx-dist', 'dist'], ['fx-bit-depth', 'bitDepth'], ['fx-bit-rate', 'bitRate'],
    ['fx-pitch', 'pitch'], ['fx-formant', 'formant'],
    ['fx-delay-time', 'delayTime'], ['fx-delay-mix', 'delayMix'], ['fx-reverb-mix', 'reverbMix']
  ];
  map.forEach(([id, key]) => {
    document.getElementById(id).oninput = async (e) => {
      await ensureAudio();
      state.fx[key] = parseFloat(e.target.value);
      syncFxUiFromState();
      applyFxParams();
      saveMeta();
    };
  });
  document.getElementById('fx-master-enable').onchange = async (e) => {
    await ensureAudio();
    state.fx.enabled = e.target.checked;
    syncFxUiFromState();
    applyFxParams();
    saveMeta();
  };
  document.getElementById('fx-apply-mic').onchange = async (e) => {
    await ensureAudio();
    state.fx.applyMic = e.target.checked;
    routeMicNodes();
    saveMeta();
  };
  document.getElementById('btn-fx-reset').onclick = async () => {
    await ensureAudio();
    state.fx = createDefaultFx();
    syncFxUiFromState();
    applyFxParams();
    routeMicNodes();
    saveMeta();
  };
}

// ===== 11. クラウドJSON一括読込 & 設定書出 =====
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

// ===== 12. 初期化 & イベント結線 =====
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function init() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(console.warn);
  }

  const saved = await dbGet('meta', 'appState');
  if (saved && saved.tabs) {
    state = saved;
    if (!state.fx) state.fx = createDefaultFx();
  }

  renderTabs();
  renderGrid();
  syncFxUiFromState();
  bindFxEvents();
  progressLoop();

  document.getElementById('btn-mic').onclick = toggleMic;
  document.getElementById('btn-pip').onclick = togglePiP;
  document.getElementById('btn-stop-all').onclick = stopAllPads;
  document.getElementById('btn-fx').onclick = () => {
    syncFxUiFromState();
    document.getElementById('modal-fx').classList.remove('hidden');
  };

  // 連続再生コントロール
  document.getElementById('btn-pl-toggle').onclick = () => {
    if (playlistState.active) stopPlaylist(true);
    else startPlaylist(state.activeTab);
  };
  document.getElementById('btn-pl-next').onclick = () => {
    if (!playlistState.active) startPlaylist(state.activeTab);
    else playNextInPlaylist(true);
  };
  document.getElementById('btn-pl-prev').onclick = () => playPrevInPlaylist();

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
