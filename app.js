// ===== 0. PiPウィンドウ切り替え対応のDOM参照ヘルパー =====
let docPipWin = null;
const uiDoc = () => (docPipWin ? docPipWin.document : document);
const uiWin = () => (docPipWin || window);
const $ = (id) => uiDoc().getElementById(id);
const qsa = (sel) => uiDoc().querySelectorAll(sel);
const uiAlert = (msg) => uiWin().alert(msg);
const uiPrompt = (msg, def) => uiWin().prompt(msg, def);

// ===== 1. IndexedDB ラッパー =====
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

// ===== 2. アプリ状態管理 (5タブ × 9パッド + マイクFX + パッド個別FX) =====
const TAB_COUNT = 5;
const PAD_COUNT = 9;
const DEFAULT_FX_ORDER = ['eq', 'comp', 'dist', 'crusher', 'pitch', 'space'];
const FX_LABELS = {
  eq: 'EQ',
  comp: 'Comp',
  dist: 'Dist',
  crusher: 'BitCr',
  pitch: 'Pitch/Fm',
  space: 'Del/Rev'
};
const REVERB_PRESETS = {
  small: { sec: 0.6, decay: 3.5 },
  medium: { sec: 1.8, decay: 2.5 },
  large: { sec: 3.8, decay: 2.0 },
  huge: { sec: 6.0, decay: 1.5 }
};

const CLOUD_PROVIDERS = {
  r2: {
    loginUrl: 'https://dash.cloudflare.com/',
    corsDocUrl: 'https://developers.cloudflare.com/r2/buckets/cors/',
    placeholder: 'https://pub-xxxx.r2.dev/cuepad-preset.json',
    guide: 'R2でバケットを作成 →「Settings」→「Public Development URL」を有効化し、「CORS Policy」に下の設定を貼り付けてください。',
    corsSnippet: '[\n  {\n    "AllowedOrigins": ["*"],\n    "AllowedMethods": ["GET", "HEAD"],\n    "AllowedHeaders": ["*"]\n  }\n]'
  },
  supabase: {
    loginUrl: 'https://supabase.com/dashboard',
    corsDocUrl: 'https://supabase.com/docs/guides/storage',
    placeholder: 'https://xxxx.supabase.co/storage/v1/object/public/cuepad/cuepad-preset.json',
    guide: 'Storageで「Public bucket」をONにしてバケットを作成するだけで、標準でCORS読込が許可されます（設定JSON不要）。',
    corsSnippet: ''
  },
  firebase: {
    loginUrl: 'https://console.firebase.google.com/',
    corsDocUrl: 'https://firebase.google.com/docs/storage/web/download-files#cors_configuration',
    placeholder: 'https://firebasestorage.googleapis.com/v0/b/xxxx/o/cuepad-preset.json?alt=media',
    guide: 'Firebase Storageを有効化後、Google Cloud Shell等で下のCORS設定を適用し、アップロードしたファイルのダウンロードURLを貼ってください。',
    corsSnippet: '[\n  {\n    "origin": ["*"],\n    "method": ["GET"],\n    "maxAgeSeconds": 3600\n  }\n]'
  },
  s3: {
    loginUrl: 'https://s3.console.aws.amazon.com/',
    corsDocUrl: 'https://docs.aws.amazon.com/AmazonS3/latest/userguide/cors.html',
    placeholder: 'https://my-bucket.s3.ap-northeast-1.amazonaws.com/cuepad-preset.json',
    guide: 'バケットの「アクセス許可」からパブリック読取を許可し、「Cross-Origin Resource Sharing (CORS)」の編集欄に下の設定を貼ってください。',
    corsSnippet: '[\n  {\n    "AllowedHeaders": ["*"],\n    "AllowedMethods": ["GET", "HEAD"],\n    "AllowedOrigins": ["*"],\n    "ExposeHeaders": []\n  }\n]'
  },
  custom: {
    loginUrl: 'https://developer.mozilla.org/ja/docs/Web/HTTP/CORS',
    corsDocUrl: 'https://developer.mozilla.org/ja/docs/Web/HTTP/CORS',
    placeholder: 'https://your-server.example.com/cuepad-preset.json',
    guide: 'ご自身のサーバー等でHTTPレスポンスヘッダ「Access-Control-Allow-Origin: *」を付与してファイルを公開してください。',
    corsSnippet: 'Access-Control-Allow-Origin: *'
  }
};

function createDefaultFx() {
  return {
    enabled: false,
    order: [...DEFAULT_FX_ORDER],
    eqLowFreq: 200,
    eqLow: 0,
    eqMidFreq: 1000,
    eqMid: 0,
    eqHighFreq: 4000,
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
    reverbSize: 'medium',
    reverbMix: 0
  };
}

function normalizeFx(fx) {
  const def = createDefaultFx();
  const merged = Object.assign(def, fx || {});
  if (!Array.isArray(merged.order) || merged.order.length !== DEFAULT_FX_ORDER.length) {
    merged.order = [...DEFAULT_FX_ORDER];
  }
  if (!REVERB_PRESETS[merged.reverbSize]) merged.reverbSize = 'medium';
  return merged;
}

function createDefaultState() {
  return {
    activeTab: 0,
    masterVol: 1.0,
    micVol: 1.0,
    micMonitor: false,
    cloudProvider: 'r2',
    cloudUrl: '',
    micFx: createDefaultFx(),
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
        sourceUrl: '',
        fx: createDefaultFx()
      }))
    }))
  };
}

let state = createDefaultState();
const bufferCache = new Map();
const activeVoices = new Map();
const reverbBufferCache = new Map();

const playlistState = {
  active: false,
  tabIndex: 0,
  currentPadId: null,
  history: []
};

// ===== 3. Web Audio & ダイナミック順序変更可能FXエンジン =====
let audioCtx = null;
let workletLoaded = false;
let samplerBus = null;
let localMonitorGain = null;
let broadcastBus = null;
let pipStreamDest = null;
let rtcStreamDest = null;

let micStream = null;
let micSource = null;
let micGain = null;
let micMonitorGain = null;
let micFxChain = null;
let micEnabled = false;
let isPipActive = false;

const WORKLET_CODE = `
class CuePadCrusherProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'bitDepth', defaultValue: 16, minValue: 2, maxValue: 16 },
      { name: 'downsample', defaultValue: 1, minValue: 1, maxValue: 24 }
    ];
  }
  constructor() {
    super();
    this.holdCounter = 0;
    this.holdL = 0;
    this.holdR = 0;
  }
  process(inputs, outputs, parameters) {
    const input = inputs[0], output = outputs[0];
    if (!input || input.length === 0) return true;
    const inL = input[0], inR = input[1] || input[0];
    const outL = output[0], outR = output[1] || output[0];
    const bits = parameters.bitDepth[0];
    const down = Math.max(1, Math.round(parameters.downsample[0]));
    const step = Math.pow(0.5, bits - 1);

    for (let i = 0; i < inL.length; i++) {
      if (this.holdCounter % down === 0) {
        this.holdL = bits < 16 ? Math.round(inL[i] / step) * step : inL[i];
        this.holdR = bits < 16 ? Math.round(inR[i] / step) * step : inR[i];
      }
      this.holdCounter++;
      outL[i] = this.holdL;
      if (outR !== outL) outR[i] = this.holdR;
    }
    return true;
  }
}

class CuePadPitchProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [{ name: 'pitchSemis', defaultValue: 0, minValue: -12, maxValue: 12 }];
  }
  constructor() {
    super();
    this.bufSize = 4096;
    this.ringL = new Float32Array(this.bufSize);
    this.ringR = new Float32Array(this.bufSize);
    this.writeIdx = 0;
    this.grainPhase = 0;
  }
  process(inputs, outputs, parameters) {
    const input = inputs[0], output = outputs[0];
    if (!input || input.length === 0) return true;
    const inL = input[0], inR = input[1] || input[0];
    const outL = output[0], outR = output[1] || output[0];
    const semis = parameters.pitchSemis[0];
    const pitchRatio = Math.pow(2, semis / 12);
    const grainLen = 1024;

    for (let i = 0; i < inL.length; i++) {
      this.ringL[this.writeIdx] = inL[i];
      this.ringR[this.writeIdx] = inR[i];
      if (Math.abs(semis) < 0.01) {
        outL[i] = inL[i];
        if (outR !== outL) outR[i] = inR[i];
      } else {
        const readSpeed = pitchRatio - 1.0;
        this.grainPhase = (this.grainPhase + readSpeed / grainLen + 1.0) % 1.0;
        const p1 = this.grainPhase;
        const p2 = (this.grainPhase + 0.5) % 1.0;
        const idx1 = (this.writeIdx - Math.floor(p1 * grainLen) + this.bufSize) % this.bufSize;
        const idx2 = (this.writeIdx - Math.floor(p2 * grainLen) + this.bufSize) % this.bufSize;
        const w1 = 0.5 - 0.5 * Math.cos(2 * Math.PI * p1);
        const w2 = 0.5 - 0.5 * Math.cos(2 * Math.PI * p2);
        outL[i] = this.ringL[idx1] * w1 + this.ringL[idx2] * w2;
        if (outR !== outL) outR[i] = this.ringR[idx1] * w1 + this.ringR[idx2] * w2;
      }
      this.writeIdx = (this.writeIdx + 1) % this.bufSize;
    }
    return true;
  }
}

registerProcessor('cuepad-crusher', CuePadCrusherProcessor);
registerProcessor('cuepad-pitch', CuePadPitchProcessor);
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

function getReverbBuffer(sizeKey = 'medium') {
  if (reverbBufferCache.has(sizeKey)) return reverbBufferCache.get(sizeKey);
  const preset = REVERB_PRESETS[sizeKey] || REVERB_PRESETS.medium;
  const len = Math.floor(audioCtx.sampleRate * preset.sec);
  const impulse = audioCtx.createBuffer(2, len, audioCtx.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const data = impulse.getChannelData(ch);
    for (let i = 0; i < len; i++) {
      data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, preset.decay);
    }
  }
  reverbBufferCache.set(sizeKey, impulse);
  return impulse;
}

function createFxChain(ctx, fxConfig) {
  const input = ctx.createGain();
  const wetEntry = ctx.createGain();
  const dryGain = ctx.createGain();
  const wetGain = ctx.createGain();
  const output = ctx.createGain();

  input.connect(dryGain);
  dryGain.connect(output);
  input.connect(wetEntry);
  wetGain.connect(output);

  const eqLow = ctx.createBiquadFilter(); eqLow.type = 'lowshelf';
  const eqMid = ctx.createBiquadFilter(); eqMid.type = 'peaking'; eqMid.Q.value = 1.0;
  const eqHigh = ctx.createBiquadFilter(); eqHigh.type = 'highshelf';
  eqLow.connect(eqMid);
  eqMid.connect(eqHigh);

  const comp = ctx.createDynamicsCompressor();
  const dist = ctx.createWaveShaper();
  dist.oversample = '2x';

  const crusherNode = workletLoaded ? new AudioWorkletNode(ctx, 'cuepad-crusher') : ctx.createGain();
  const pitchNode = workletLoaded ? new AudioWorkletNode(ctx, 'cuepad-pitch') : ctx.createGain();
  const formant = ctx.createBiquadFilter();
  formant.type = 'peaking';
  formant.Q.value = 2.0;
  pitchNode.connect(formant);

  const spaceIn = ctx.createGain();
  const delayDry = ctx.createGain();
  const delay = ctx.createDelay(1.0);
  const delayFb = ctx.createGain(); delayFb.gain.value = 0.35;
  const delayWet = ctx.createGain();
  const delayOut = ctx.createGain();

  spaceIn.connect(delayDry);
  delayDry.connect(delayOut);
  spaceIn.connect(delay);
  delay.connect(delayFb);
  delayFb.connect(delay);
  delay.connect(delayWet);
  delayWet.connect(delayOut);

  const reverbDry = ctx.createGain();
  const reverb = ctx.createConvolver();
  reverb.buffer = getReverbBuffer(fxConfig.reverbSize || 'medium');
  const reverbWet = ctx.createGain();
  const spaceOut = ctx.createGain();

  delayOut.connect(reverbDry);
  reverbDry.connect(spaceOut);
  delayOut.connect(reverb);
  reverb.connect(reverbWet);
  reverbWet.connect(spaceOut);

  const blocks = {
    eq: { in: eqLow, out: eqHigh },
    comp: { in: comp, out: comp },
    dist: { in: dist, out: dist },
    crusher: { in: crusherNode, out: crusherNode },
    pitch: { in: pitchNode, out: formant },
    space: { in: spaceIn, out: spaceOut }
  };

  const chain = {
    input, wetEntry, dryGain, wetGain, output,
    blocks, eqLow, eqMid, eqHigh, comp, dist,
    crusherNode, pitchNode, formant,
    delay, delayDry, delayWet,
    reverb, reverbDry, reverbWet,
    dispose() {
      try { input.disconnect(); } catch {}
      try { output.disconnect(); } catch {}
      Object.values(blocks).forEach((b) => { try { b.out.disconnect(); } catch {} });
    }
  };

  reconnectFxOrder(chain, fxConfig.order);
  applyFxParamsToChain(chain, fxConfig);
  return chain;
}

function reconnectFxOrder(chain, order) {
  try { chain.wetEntry.disconnect(); } catch {}
  Object.values(chain.blocks).forEach((b) => {
    try { b.out.disconnect(); } catch {}
  });

  const list = Array.isArray(order) && order.length === DEFAULT_FX_ORDER.length
    ? order
    : DEFAULT_FX_ORDER;

  let prevOut = chain.wetEntry;
  list.forEach((key) => {
    const blk = chain.blocks[key];
    if (blk) {
      prevOut.connect(blk.in);
      prevOut = blk.out;
    }
  });
  prevOut.connect(chain.wetGain);
}

function applyFxParamsToChain(chain, fx) {
  if (!chain || !audioCtx) return;
  const now = audioCtx.currentTime;

  chain.dryGain.gain.setTargetAtTime(fx.enabled ? 0 : 1, now, 0.015);
  chain.wetGain.gain.setTargetAtTime(fx.enabled ? 1 : 0, now, 0.015);

  chain.eqLow.frequency.setTargetAtTime(fx.eqLowFreq, now, 0.02);
  chain.eqLow.gain.setTargetAtTime(fx.eqLow, now, 0.02);
  chain.eqMid.frequency.setTargetAtTime(fx.eqMidFreq, now, 0.02);
  chain.eqMid.gain.setTargetAtTime(fx.eqMid, now, 0.02);
  chain.eqHigh.frequency.setTargetAtTime(fx.eqHighFreq, now, 0.02);
  chain.eqHigh.gain.setTargetAtTime(fx.eqHigh, now, 0.02);

  chain.comp.threshold.setTargetAtTime(fx.compThresh, now, 0.02);
  chain.comp.ratio.setTargetAtTime(fx.compRatio, now, 0.02);
  chain.dist.curve = makeDistortionCurve(fx.dist);

  const fFreq = Math.max(220, Math.min(5500, 1200 * Math.pow(2, fx.formant / 28)));
  chain.formant.frequency.setTargetAtTime(fFreq, now, 0.02);
  chain.formant.gain.setTargetAtTime(fx.formant === 0 ? 0 : Math.min(12, Math.abs(fx.formant) * 0.24), now, 0.02);

  if (workletLoaded) {
    if (chain.crusherNode.parameters) {
      chain.crusherNode.parameters.get('bitDepth').setValueAtTime(fx.bitDepth, now);
      chain.crusherNode.parameters.get('downsample').setValueAtTime(fx.bitRate, now);
    }
    if (chain.pitchNode.parameters) {
      chain.pitchNode.parameters.get('pitchSemis').setValueAtTime(fx.pitch, now);
    }
  }

  const dMix = Math.max(0, Math.min(1, fx.delayMix));
  chain.delay.delayTime.setTargetAtTime(fx.delayTime, now, 0.02);
  chain.delayDry.gain.setTargetAtTime(1 - dMix, now, 0.02);
  chain.delayWet.gain.setTargetAtTime(dMix, now, 0.02);

  const targetRevBuf = getReverbBuffer(fx.reverbSize || 'medium');
  if (chain.reverb.buffer !== targetRevBuf) {
    chain.reverb.buffer = targetRevBuf;
  }
  const rMix = Math.max(0, Math.min(1, fx.reverbMix));
  chain.reverbDry.gain.setTargetAtTime(1 - rMix, now, 0.02);
  chain.reverbWet.gain.setTargetAtTime(rMix, now, 0.02);
}

async function ensureAudio() {
  if (!audioCtx) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    audioCtx = new AudioCtx({ latencyHint: 'interactive' });

    samplerBus = audioCtx.createGain();
    samplerBus.gain.value = state.masterVol;
    localMonitorGain = audioCtx.createGain();
    broadcastBus = audioCtx.createGain();
    pipStreamDest = audioCtx.createMediaStreamDestination();
    rtcStreamDest = audioCtx.createMediaStreamDestination();

    if (audioCtx.audioWorklet) {
      try {
        const blob = new Blob([WORKLET_CODE], { type: 'application/javascript' });
        const url = URL.createObjectURL(blob);
        await audioCtx.audioWorklet.addModule(url);
        URL.revokeObjectURL(url);
        workletLoaded = true;
      } catch (e) {
        console.warn('AudioWorklet初期化スキップ:', e);
      }
    }

    samplerBus.connect(localMonitorGain);
    samplerBus.connect(broadcastBus);
    localMonitorGain.connect(audioCtx.destination);
    broadcastBus.connect(rtcStreamDest);

    micFxChain = createFxChain(audioCtx, state.micFx);
  }
  if (audioCtx.state === 'suspended') {
    await audioCtx.resume();
  }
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
    updatePlaylistUI();
    return decoded;
  } catch (err) {
    uiAlert(`音声ファイルの読み込みに失敗しました: ${err.message}`);
    return null;
  }
}

// パッド再生・停止（1shotでもA-B区間を共用）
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

  const fxChain = createFxChain(audioCtx, normalizeFx(pad.fx));
  src.connect(gain);
  gain.connect(fxChain.input);
  fxChain.output.connect(samplerBus);

  const a = Math.max(0, Math.min(pad.loopA || 0, buffer.duration));
  const b = (pad.loopB > a) ? Math.min(pad.loopB, buffer.duration) : buffer.duration;

  let offset;
  if (forceStartAt !== null) {
    offset = Math.max(0, Math.min(forceStartAt, buffer.duration - 0.01));
  } else {
    const s = pad.startSec || 0;
    offset = (s >= a && s < b) ? s : a;
  }

  const useLoop = !forceOneShotForPlaylist && pad.mode === 'loop';
  if (useLoop) {
    src.loop = true;
    src.loopStart = a;
    src.loopEnd = b;
    src.start(now, offset);
  } else {
    src.loop = false;
    const endTarget = (offset < b) ? b : buffer.duration;
    const playDur = Math.max(0.02, endTarget - offset);
    src.start(now, offset, playDur);
    if (pad.fadeOut > 0 && playDur > pad.fadeOut) {
      gain.gain.setValueAtTime(targetVol, now + playDur - pad.fadeOut);
      gain.gain.linearRampToValueAtTime(0.0001, now + playDur);
    }
  }

  const voice = {
    source: src,
    gain,
    fxChain,
    startedAt: now,
    offset,
    duration: buffer.duration,
    mode: useLoop ? 'loop' : 'oneshot',
    loopA: a,
    loopB: b,
    manualStopped: false
  };
  activeVoices.set(pad.id, voice);

  src.onended = () => {
    const isCurrent = activeVoices.get(pad.id) === voice;
    voice.fxChain.dispose();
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

// ===== 4. 連続再生（無指定時はオフ） =====
function getPlaylistTargets(tabIdx) {
  const pads = state.tabs[tabIdx]?.pads || [];
  return pads.filter((p) => p.hasAudio && p.inPlaylist);
}

async function startPlaylist(tabIdx = state.activeTab) {
  const targets = getPlaylistTargets(tabIdx);
  if (targets.length === 0) {
    uiAlert('連続再生対象のパッドが指定されていません。\nパッド設定内の「連続 / シャッフル再生の対象に指定する」にチェックを入れてください。');
    return;
  }
  playlistState.active = true;
  playlistState.tabIndex = tabIdx;
  playlistState.history = [];

  const mode = $('pl-mode').value;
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
  await togglePad(pad, pad.loopA || 0, true);
}

async function playNextInPlaylist(manualSkip = false) {
  if (!playlistState.active) return;
  const targets = getPlaylistTargets(playlistState.tabIndex);
  if (targets.length === 0) {
    stopPlaylist(true);
    return;
  }

  const mode = $('pl-mode').value;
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
  const btn = $('btn-pl-toggle');
  const info = $('pl-target-info');
  const targets = getPlaylistTargets(state.activeTab);

  if (info) {
    if (targets.length === 0) {
      info.textContent = '対象: 未指定(OFF)';
      info.classList.add('empty');
    } else {
      info.textContent = `対象: ${targets.length}個`;
      info.classList.remove('empty');
    }
  }
  if (btn) {
    btn.textContent = playlistState.active ? '⏹ 停止' : '▶ 連続再生';
    btn.classList.toggle('on', playlistState.active);
  }
}

// ===== 5. マイク入力 =====
async function toggleMic() {
  await ensureAudio();
  const btn = $('btn-mic');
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

      micGain.gain.value = state.micVol;
      micMonitorGain.gain.value = state.micMonitor ? 1 : 0;

      micSource.connect(micGain);
      micGain.connect(micFxChain.input);
      micFxChain.output.connect(broadcastBus);
      micFxChain.output.connect(micMonitorGain);
      micMonitorGain.connect(localMonitorGain);

      micEnabled = true;
      btn.textContent = 'ON';
      btn.classList.add('on');
    } catch (e) {
      uiAlert('マイクの取得に失敗しました: ' + e.message);
    }
  } else {
    if (micStream) micStream.getTracks().forEach((t) => t.stop());
    if (micSource) micSource.disconnect();
    if (micGain) micGain.disconnect();
    if (micFxChain) {
      try { micFxChain.output.disconnect(); } catch {}
    }
    micEnabled = false;
    btn.textContent = 'OFF';
    btn.classList.remove('on');
  }
}

// ===== 6. PiP =====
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
  const btn = $('btn-pip');

  if ('documentPictureInPicture' in window) {
    if (docPipWin) {
      docPipWin.close();
      return;
    }
    try {
      const shellEl = document.getElementById('app-shell');
      const placeholder = document.getElementById('pip-placeholder');
      const newPipWin = await window.documentPictureInPicture.requestWindow({ width: 440, height: 580 });

      [...document.styleSheets].forEach((ss) => {
        try {
          const cssText = [...ss.cssRules].map((r) => r.cssText).join('\n');
          const style = newPipWin.document.createElement('style');
          style.textContent = cssText;
          newPipWin.document.head.appendChild(style);
        } catch {
          if (ss.href) {
            const link = newPipWin.document.createElement('link');
            link.rel = 'stylesheet';
            link.href = ss.href;
            newPipWin.document.head.appendChild(link);
          }
        }
      });

      newPipWin.document.body.appendChild(shellEl);
      docPipWin = newPipWin;
      placeholder.classList.remove('hidden');
      btn.classList.add('on');

      newPipWin.addEventListener('pagehide', () => {
        docPipWin = null;
        document.body.appendChild(shellEl);
        placeholder.classList.add('hidden');
        document.getElementById('btn-pip').classList.remove('on');
      });
      return;
    } catch (e) {
      console.warn('Document PiP失敗、通常PiPへフォールバック:', e);
    }
  }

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
    uiAlert('PiP開始に失敗しました: ' + e.message);
    exitPipCleanup();
  }
}

function exitPipCleanup() {
  isPipActive = false;
  cancelAnimationFrame(pipRaf);
  const btn = $('btn-pip');
  if (btn) btn.classList.remove('on');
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
  $('rtc-status').textContent = `状態: ${text}`;
  $('rtc-sender-status').textContent = `状態: ${text}`;
  $('rtc-receiver-status').textContent = `状態: ${text}`;
  $('receiver-status').textContent = text;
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
    $('receiver-banner').classList.remove('hidden');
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

  $('rtc-sender-offer-box').value = JSON.stringify(peer.localDescription);
  setRtcStatusAll('Offer生成済み（受信側へ渡してください）');
}

async function rtcAcceptOffer() {
  const txt = $('rtc-receiver-offer-box').value.trim();
  if (!txt) return uiAlert('送信側のOfferテキストを貼り付けてください');
  const peer = createPeer();
  await peer.setRemoteDescription(JSON.parse(txt));
  const answer = await peer.createAnswer();
  answer.sdp = boostOpusSdp(answer.sdp);
  await peer.setLocalDescription(answer);
  await gatherIceComplete(peer);

  $('rtc-receiver-answer-box').value = JSON.stringify(peer.localDescription);
  setRtcStatusAll('Answer生成済み（送信側へ返してください）');
}

async function rtcApplyAnswer() {
  const txt = $('rtc-sender-answer-box').value.trim();
  if (!txt || !pc) return uiAlert('先にOfferを作成し、受信側のAnswerを貼り付けてください');
  await pc.setRemoteDescription(JSON.parse(txt));
  setRtcStatusAll('接続試行中...');
}

// ===== 8. UI 描画 & 再生中マーク同期 & マルチタッチ縦フェーダー =====
function saveMeta() {
  dbSet('meta', 'appState', state);
}

function renameTabPrompt(idx) {
  const current = state.tabs[idx].name;
  const next = uiPrompt(`タブ ${idx + 1} の名前を入力してください`, current);
  if (next !== null) {
    state.tabs[idx].name = next.trim() || `Set ${idx + 1}`;
    saveMeta();
    renderTabs();
  }
}

function updatePlayingIndicators() {
  qsa('.pad-cell').forEach((cell) => {
    const padId = cell.dataset.padId;
    cell.classList.toggle('playing', activeVoices.has(padId));
  });
  qsa('.tab-btn').forEach((btn, idx) => {
    const tab = state.tabs[idx];
    const hasPlaying = tab && tab.pads.some((p) => activeVoices.has(p.id));
    const badge = btn.querySelector('.tab-play-badge');
    if (badge) badge.classList.toggle('hidden', !hasPlaying);
  });
}

function renderTabs() {
  const bar = $('tab-bar');
  bar.innerHTML = '';
  state.tabs.forEach((tab, idx) => {
    const btn = uiDoc().createElement('button');
    btn.className = `tab-btn ${idx === state.activeTab ? 'active' : ''}`;
    const hasPlaying = tab.pads.some((p) => activeVoices.has(p.id));
    btn.innerHTML = `
      <span class="tab-label">${escapeHtml(tab.name)}</span>
      <span class="tab-play-badge ${hasPlaying ? '' : 'hidden'}" title="タブ内全停止">▶</span>
    `;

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
      updatePlaylistUI();
    };
    bar.appendChild(btn);
  });
}

function renderGrid() {
  const grid = $('pad-grid');
  grid.innerHTML = '';
  const pads = state.tabs[state.activeTab].pads;

  pads.forEach((pad) => {
    const cell = uiDoc().createElement('div');
    cell.className = `pad-cell ${pad.hasAudio ? '' : 'empty'} ${activeVoices.has(pad.id) ? 'playing' : ''}`;
    cell.dataset.padId = pad.id;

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

    const fxOn = !!(pad.fx && pad.fx.enabled);
    const trigger = uiDoc().createElement('div');
    trigger.className = 'pad-trigger';
    trigger.innerHTML = `
      <div class="pad-top">
        <div class="pad-badges-left">
          <button type="button" class="pad-badge ${pad.mode === 'loop' ? 'loop' : ''}" title="再生モード切替">${pad.mode === 'loop' ? 'LOOP' : '1SHOT'}</button>
          <span class="pad-play-mark">▶</span>
        </div>
        <div class="pad-top-right">
          <button type="button" class="pad-fx-btn ${fxOn ? 'on' : ''}" title="パッドFX ON/OFF">FX</button>
          <button type="button" class="pad-edit-btn" title="パッド設定">⚙️</button>
        </div>
      </div>
      <div class="pad-name-row">
        ${pad.inPlaylist ? '<span class="pad-pl-tag">連</span>' : ''}
        <div class="pad-name">${escapeHtml(pad.name)}</div>
      </div>
      <div class="pad-progress" title="ドラッグでシーク">
        <div class="pad-progress-track">
          <div class="pad-progress-bar"></div>
        </div>
      </div>
    `;

    const modeBtn = trigger.querySelector('.pad-badge');
    modeBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
    modeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      pad.mode = pad.mode === 'loop' ? 'oneshot' : 'loop';
      saveMeta();
      renderGrid();
    });

    const fxBtn = trigger.querySelector('.pad-fx-btn');
    fxBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
    fxBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      pad.fx = normalizeFx(pad.fx);
      pad.fx.enabled = !pad.fx.enabled;
      const v = activeVoices.get(pad.id);
      if (v && v.fxChain) {
        applyFxParamsToChain(v.fxChain, pad.fx);
      }
      saveMeta();
      renderGrid();
    });

    const editBtn = trigger.querySelector('.pad-edit-btn');
    editBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
    editBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openPadEditor(pad);
    });

    const progWrap = trigger.querySelector('.pad-progress');
    const progBar = trigger.querySelector('.pad-progress-bar');
    const seekOnPad = async (clientX, shouldPlay) => {
      if (!pad.hasAudio) return;
      const buf = await getDecodedBuffer(pad.id);
      if (!buf) return;
      const rect = progWrap.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      const sec = Number((ratio * buf.duration).toFixed(2));
      progBar.style.width = `${ratio * 100}%`;
      if (shouldPlay || activeVoices.has(pad.id)) {
        await togglePad(pad, sec);
      } else {
        pad.startSec = sec;
        saveMeta();
      }
    };
    progWrap.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      progWrap.setPointerCapture(e.pointerId);
      seekOnPad(e.clientX, true);
    });
    progWrap.addEventListener('pointermove', (e) => {
      if (progWrap.hasPointerCapture(e.pointerId)) {
        seekOnPad(e.clientX, false);
      }
    });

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

    const fader = uiDoc().createElement('div');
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

function bindRackFader(el, maxVal, initialVal, onUpdate, onEnd) {
  const setVisual = (val) => {
    const pct = Math.max(0, Math.min(1, val / maxVal)) * 100;
    el.querySelector('.pad-fader-fill').style.height = `${pct}%`;
    el.querySelector('.pad-fader-thumb').style.bottom = `clamp(10px, ${pct}%, calc(100% - 10px))`;
  };
  setVisual(initialVal);

  const handleY = (clientY) => {
    const rect = el.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (rect.bottom - clientY) / rect.height));
    const val = Number((ratio * maxVal).toFixed(2));
    setVisual(val);
    onUpdate(val);
  };

  el.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    el.setPointerCapture(e.pointerId);
    handleY(e.clientY);
  });
  el.addEventListener('pointermove', (e) => {
    if (el.hasPointerCapture(e.pointerId)) handleY(e.clientY);
  });
  el.addEventListener('pointerup', () => onEnd());
}

function progressLoop() {
  if (audioCtx) {
    const now = audioCtx.currentTime;
    activeVoices.forEach((v, padId) => {
      const cell = uiDoc().querySelector(`.pad-cell[data-pad-id="${padId}"] .pad-progress-bar`);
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

// ===== 9. パッド詳細編集モーダル & 波形ズーム & ボックス連動カーソル =====
let editingPad = null;
let editingBuffer = null;
let waveZoom = 1;
let waveViewStartRatio = 0;
let activeWaveTarget = 'start';

function setActiveWaveTarget(target) {
  activeWaveTarget = target;
  const map = {
    start: 'edit-start',
    loopA: 'edit-loop-a',
    loopB: 'edit-loop-b'
  };
  qsa('.wave-target-box').forEach((el) => el.classList.remove('wave-target-active'));
  const activeEl = $(map[target]);
  if (activeEl) activeEl.classList.add('wave-target-active');
}

function updateWaveZoomUI() {
  $('wave-zoom-label').textContent = `${waveZoom.toFixed(1)}x`;
  const scroll = $('wave-scroll');
  const maxStart = Math.max(0, 1 - 1 / waveZoom);
  waveViewStartRatio = Math.min(waveViewStartRatio, maxStart);
  scroll.max = maxStart.toFixed(4);
  scroll.value = waveViewStartRatio.toFixed(4);
  scroll.disabled = maxStart <= 0;
}

async function openPadEditor(pad) {
  editingPad = pad;
  waveZoom = 1;
  waveViewStartRatio = 0;
  setActiveWaveTarget('start');
  updateWaveZoomUI();

  $('edit-name').value = pad.name;
  $('edit-mode').value = pad.mode;
  $('edit-in-playlist').checked = !!pad.inPlaylist;
  $('edit-start').value = pad.startSec || 0;
  $('edit-loop-a').value = pad.loopA || 0;
  $('edit-loop-b').value = pad.loopB || 0;
  $('edit-fade-in').value = pad.fadeIn || 0;
  $('edit-fade-out').value = pad.fadeOut ?? 0.2;
  $('edit-file-info').textContent = pad.hasAudio ? (pad.fileName || '音声設定済み') : '未設定';

  $('modal-pad').classList.remove('hidden');
  editingBuffer = pad.hasAudio ? await getDecodedBuffer(pad.id) : null;
  drawWaveform();
}

function drawWaveform() {
  const canvas = $('wave-canvas');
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
  const dur = editingBuffer.duration;
  const spanRatio = 1 / waveZoom;
  const startRatio = Math.max(0, Math.min(1 - spanRatio, waveViewStartRatio));
  const endRatio = Math.min(1, startRatio + spanRatio);

  const sampleStart = Math.floor(startRatio * data.length);
  const sampleEnd = Math.floor(endRatio * data.length);
  const visibleSamples = Math.max(1, sampleEnd - sampleStart);
  const step = Math.max(1, Math.floor(visibleSamples / w));
  const amp = h / 2;

  ctx.fillStyle = '#00e5ff';
  for (let i = 0; i < w; i++) {
    const base = sampleStart + Math.floor((i / w) * visibleSamples);
    let min = 1.0, max = -1.0;
    for (let j = 0; j < step; j++) {
      const val = data[base + j] || 0;
      if (val < min) min = val;
      if (val > max) max = val;
    }
    ctx.fillRect(i, (1 + min) * amp, 1, Math.max(1, (max - min) * amp));
  }

  const viewStartSec = startRatio * dur;
  const viewSpanSec = (endRatio - startRatio) * dur;
  const secToX = (sec) => ((sec - viewStartSec) / viewSpanSec) * w;

  const startSec = parseFloat($('edit-start').value) || 0;
  const loopA = parseFloat($('edit-loop-a').value) || 0;
  const loopB = parseFloat($('edit-loop-b').value) || dur;

  const xA = secToX(loopA);
  const xB = secToX(loopB);
  ctx.fillStyle = 'rgba(0, 230, 118, 0.22)';
  ctx.fillRect(xA, 0, Math.max(2, xB - xA), h);
  ctx.fillStyle = '#00e676';
  ctx.fillRect(xA, 0, 2, h);
  ctx.fillRect(xB, 0, 2, h);

  const xS = secToX(startSec);
  ctx.fillStyle = '#ff3d71';
  ctx.fillRect(xS, 0, 3, h);
}

// ===== 10. FXモーダル =====
let currentFxTarget = 'mic';

function getTargetFxObj() {
  if (currentFxTarget === 'pad' && editingPad) {
    editingPad.fx = normalizeFx(editingPad.fx);
    return editingPad.fx;
  }
  state.micFx = normalizeFx(state.micFx);
  return state.micFx;
}

function applyCurrentTargetFxRealtime(rewireOrder = false) {
  const fx = getTargetFxObj();
  if (currentFxTarget === 'mic') {
    if (micFxChain) {
      if (rewireOrder) reconnectFxOrder(micFxChain, fx.order);
      applyFxParamsToChain(micFxChain, fx);
    }
    $('btn-mic-fx-toggle').classList.toggle('on', fx.enabled);
  } else if (editingPad) {
    const v = activeVoices.get(editingPad.id);
    if (v && v.fxChain) {
      if (rewireOrder) reconnectFxOrder(v.fxChain, fx.order);
      applyFxParamsToChain(v.fxChain, fx);
    }
    renderGrid();
  }
}

function renderFxOrderFlow() {
  const fx = getTargetFxObj();
  const wrap = $('fx-order-flow');
  wrap.innerHTML = '';

  fx.order.forEach((key, idx) => {
    if (idx > 0) {
      const arrow = uiDoc().createElement('span');
      arrow.className = 'fx-order-arrow';
      arrow.textContent = '➡';
      wrap.appendChild(arrow);
    }
    const chip = uiDoc().createElement('div');
    chip.className = 'fx-order-node';
    chip.innerHTML = `
      <button type="button" class="btn-mini" ${idx === 0 ? 'disabled' : ''}>◀</button>
      <span>${FX_LABELS[key] || key}</span>
      <button type="button" class="btn-mini" ${idx === fx.order.length - 1 ? 'disabled' : ''}>▶</button>
    `;
    const [btnLeft, , btnRight] = chip.children;
    btnLeft.onclick = async () => {
      if (idx === 0) return;
      await ensureAudio();
      [fx.order[idx - 1], fx.order[idx]] = [fx.order[idx], fx.order[idx - 1]];
      renderFxOrderFlow();
      applyCurrentTargetFxRealtime(true);
      saveMeta();
    };
    btnRight.onclick = async () => {
      if (idx === fx.order.length - 1) return;
      await ensureAudio();
      [fx.order[idx + 1], fx.order[idx]] = [fx.order[idx], fx.order[idx + 1]];
      renderFxOrderFlow();
      applyCurrentTargetFxRealtime(true);
      saveMeta();
    };
    wrap.appendChild(chip);
  });
}

function syncFxUiFromState() {
  const fx = getTargetFxObj();
  $('fx-modal-title').textContent =
    currentFxTarget === 'mic'
      ? 'エフェクター (マイク / インプット用)'
      : `エフェクター (パッド: ${editingPad?.name || ''})`;

  $('fx-master-enable').checked = fx.enabled;
  $('fx-eq-low-freq').value = fx.eqLowFreq;
  $('fx-eq-low').value = fx.eqLow;
  $('fx-eq-mid-freq').value = fx.eqMidFreq;
  $('fx-eq-mid').value = fx.eqMid;
  $('fx-eq-high-freq').value = fx.eqHighFreq;
  $('fx-eq-high').value = fx.eqHigh;
  $('fx-comp-thresh').value = fx.compThresh;
  $('fx-comp-ratio').value = fx.compRatio;
  $('fx-dist').value = fx.dist;
  $('fx-bit-depth').value = fx.bitDepth;
  $('fx-bit-rate').value = fx.bitRate;
  $('fx-pitch').value = fx.pitch;
  $('fx-formant').value = fx.formant;
  $('fx-delay-time').value = fx.delayTime;
  $('fx-delay-mix').value = fx.delayMix;
  $('fx-reverb-size').value = fx.reverbSize || 'medium';
  $('fx-reverb-mix').value = fx.reverbMix;

  $('val-eq-low-freq').textContent = `${fx.eqLowFreq}Hz`;
  $('val-eq-low').textContent = `${fx.eqLow}dB`;
  $('val-eq-mid-freq').textContent = `${fx.eqMidFreq}Hz`;
  $('val-eq-mid').textContent = `${fx.eqMid}dB`;
  $('val-eq-high-freq').textContent = `${fx.eqHighFreq}Hz`;
  $('val-eq-high').textContent = `${fx.eqHigh}dB`;
  $('val-comp-thresh').textContent = `${fx.compThresh}dB`;
  $('val-comp-ratio').textContent = `${fx.compRatio}:1`;
  $('val-dist').textContent = fx.dist;
  $('val-bit-depth').textContent = `${fx.bitDepth}bit`;
  $('val-bit-rate').textContent = `${fx.bitRate}x`;
  $('val-pitch').textContent = fx.pitch;
  $('val-formant').textContent = fx.formant;
  $('val-delay-time').textContent = `${fx.delayTime}s`;
  $('val-delay-mix').textContent = `${Math.round(fx.delayMix * 100)}%`;
  $('val-reverb-mix').textContent = `${Math.round(fx.reverbMix * 100)}%`;

  renderFxOrderFlow();
  $('btn-mic-fx-toggle').classList.toggle('on', state.micFx.enabled);
}

function bindFxEvents() {
  const map = [
    ['fx-eq-low-freq', 'eqLowFreq'], ['fx-eq-low', 'eqLow'],
    ['fx-eq-mid-freq', 'eqMidFreq'], ['fx-eq-mid', 'eqMid'],
    ['fx-eq-high-freq', 'eqHighFreq'], ['fx-eq-high', 'eqHigh'],
    ['fx-comp-thresh', 'compThresh'], ['fx-comp-ratio', 'compRatio'],
    ['fx-dist', 'dist'], ['fx-bit-depth', 'bitDepth'], ['fx-bit-rate', 'bitRate'],
    ['fx-pitch', 'pitch'], ['fx-formant', 'formant'],
    ['fx-delay-time', 'delayTime'], ['fx-delay-mix', 'delayMix'], ['fx-reverb-mix', 'reverbMix']
  ];
  map.forEach(([id, key]) => {
    $(id).oninput = async (e) => {
      await ensureAudio();
      const fx = getTargetFxObj();
      fx[key] = parseFloat(e.target.value);
      syncFxUiFromState();
      applyCurrentTargetFxRealtime(false);
      saveMeta();
    };
  });
  $('fx-reverb-size').onchange = async (e) => {
    await ensureAudio();
    const fx = getTargetFxObj();
    fx.reverbSize = e.target.value;
    applyCurrentTargetFxRealtime(false);
    saveMeta();
  };
  $('fx-master-enable').onchange = async (e) => {
    await ensureAudio();
    const fx = getTargetFxObj();
    fx.enabled = e.target.checked;
    syncFxUiFromState();
    applyCurrentTargetFxRealtime(false);
    saveMeta();
  };
  $('btn-fx-reset').onclick = async () => {
    await ensureAudio();
    const fresh = createDefaultFx();
    if (currentFxTarget === 'mic') state.micFx = fresh;
    else if (editingPad) editingPad.fx = fresh;
    syncFxUiFromState();
    applyCurrentTargetFxRealtime(true);
    saveMeta();
  };
}

// ===== 11. クラウドガイド更新・読込・保存💾 =====
function updateCloudProviderUI() {
  const key = state.cloudProvider || 'r2';
  const info = CLOUD_PROVIDERS[key] || CLOUD_PROVIDERS.r2;
  $('cloud-provider').value = key;
  $('cloud-login-link').href = info.loginUrl;
  $('cloud-cors-doc').href = info.corsDocUrl;
  $('cloud-guide-text').textContent = info.guide;
  $('cloud-url').placeholder = info.placeholder;

  const wrap = $('cloud-cors-snippet-wrap');
  if (info.corsSnippet) {
    wrap.classList.remove('hidden');
    $('cloud-cors-snippet').textContent = info.corsSnippet;
  } else {
    wrap.classList.add('hidden');
  }
}

function bindStorageEvents() {
  $('cloud-provider').onchange = (e) => {
    state.cloudProvider = e.target.value;
    saveMeta();
    updateCloudProviderUI();
  };

  $('btn-copy-cors').onclick = () => {
    uiWin().navigator.clipboard.writeText($('cloud-cors-snippet').textContent);
    $('cloud-status').textContent = 'CORS設定用テキストをコピーしました！';
  };

  $('cloud-url').oninput = (e) => {
    state.cloudUrl = e.target.value;
    saveMeta();
  };

  $('btn-load-cloud').onclick = async () => {
    const url = $('cloud-url').value.trim();
    const status = $('cloud-status');
    if (!url) return;

    state.cloudUrl = url;
    saveMeta();

    try {
      status.textContent = 'プリセット取得中...';
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (!json.tabs) throw new Error('不正なプリセット形式です');

      for (let t = 0; t < Math.min(TAB_COUNT, json.tabs.length); t++) {
        state.tabs[t].name = json.tabs[t].name || state.tabs[t].name;
        const pads = json.tabs[t].pads || [];
        for (let p = 0; p < Math.min(PAD_COUNT, pads.length); p++) {
          const src = pads[p];
          const dst = state.tabs[t].pads[p];
          Object.assign(dst, src, { id: dst.id });
          dst.fx = normalizeFx(dst.fx);

          if (src.audioUrl) {
            status.textContent = `音声取得中: ${dst.name}...`;
            const audioRes = await fetch(src.audioUrl);
            if (!audioRes.ok) throw new Error(`音声取得失敗 (${src.audioUrl})`);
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
      updatePlaylistUI();
      status.textContent = 'クラウド読込完了！';
    } catch (e) {
      status.textContent = `エラー: ${e.message}（CORS許可やURLを確認してください）`;
    }
  };

  $('btn-export-json').onclick = () => {
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
    const a = uiDoc().createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'cuepad-preset.json';
    a.click();
  };
}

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
    state = Object.assign(createDefaultState(), saved);
    state.micFx = normalizeFx(saved.micFx || saved.fx);
    state.tabs.forEach((tab) => {
      tab.pads.forEach((p) => { p.fx = normalizeFx(p.fx); });
    });
  }

  renderTabs();
  renderGrid();
  updatePlaylistUI();
  syncFxUiFromState();
  bindFxEvents();
  bindStorageEvents();
  progressLoop();

  $('btn-mic').onclick = toggleMic;
  $('btn-pip').onclick = togglePiP;
  $('btn-stop-all').onclick = stopAllPads;

  $('btn-mic-fx-toggle').onclick = async () => {
    await ensureAudio();
    state.micFx = normalizeFx(state.micFx);
    state.micFx.enabled = !state.micFx.enabled;
    if (micFxChain) applyFxParamsToChain(micFxChain, state.micFx);
    $('btn-mic-fx-toggle').classList.toggle('on', state.micFx.enabled);
    if (!$('modal-fx').classList.contains('hidden') && currentFxTarget === 'mic') {
      syncFxUiFromState();
    }
    saveMeta();
  };
  $('btn-mic-fx-edit').onclick = () => {
    currentFxTarget = 'mic';
    syncFxUiFromState();
    $('modal-fx').classList.remove('hidden');
  };
  $('btn-pad-fx').onclick = () => {
    if (!editingPad) return;
    currentFxTarget = 'pad';
    syncFxUiFromState();
    $('modal-fx').classList.remove('hidden');
  };

  bindRackFader(
    $('fader-mic'),
    2.0,
    state.micVol,
    (val) => {
      state.micVol = val;
      if (micGain && audioCtx) {
        micGain.gain.setTargetAtTime(val, audioCtx.currentTime, 0.015);
      }
    },
    () => saveMeta()
  );

  const masterLabel = $('master-vol-label');
  masterLabel.textContent = `${Math.round(state.masterVol * 100)}%`;
  bindRackFader(
    $('fader-master'),
    1.5,
    state.masterVol,
    (val) => {
      state.masterVol = val;
      masterLabel.textContent = `${Math.round(val * 100)}%`;
      if (samplerBus && audioCtx) {
        samplerBus.gain.setTargetAtTime(val, audioCtx.currentTime, 0.015);
      }
    },
    () => saveMeta()
  );

  const micMonEl = $('mic-monitor');
  micMonEl.checked = !!state.micMonitor;
  micMonEl.onchange = (e) => {
    state.micMonitor = e.target.checked;
    if (micMonitorGain && audioCtx) {
      micMonitorGain.gain.setTargetAtTime(state.micMonitor ? 1 : 0, audioCtx.currentTime, 0.015);
    }
    saveMeta();
  };

  $('btn-pl-toggle').onclick = () => {
    if (playlistState.active) stopPlaylist(true);
    else startPlaylist(state.activeTab);
  };
  $('btn-pl-next').onclick = () => {
    if (!playlistState.active) startPlaylist(state.activeTab);
    else playNextInPlaylist(true);
  };
  $('btn-pl-prev').onclick = () => playPrevInPlaylist();

  const waveCanvas = $('wave-canvas');
  const seekFromWave = (clientX) => {
    if (!editingBuffer || !editingPad) return;
    const rect = waveCanvas.getBoundingClientRect();
    const ratioInView = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const dur = editingBuffer.duration;
    const spanRatio = 1 / waveZoom;
    const viewStartSec = waveViewStartRatio * dur;
    const viewSpanSec = spanRatio * dur;
    const sec = Number((viewStartSec + ratioInView * viewSpanSec).toFixed(2));

    if (activeWaveTarget === 'loopA') {
      $('edit-loop-a').value = sec;
    } else if (activeWaveTarget === 'loopB') {
      $('edit-loop-b').value = sec;
    } else {
      $('edit-start').value = sec;
      if (activeVoices.has(editingPad.id)) {
        togglePad(editingPad, sec);
      }
    }
    drawWaveform();
  };
  waveCanvas.addEventListener('pointerdown', (e) => {
    waveCanvas.setPointerCapture(e.pointerId);
    seekFromWave(e.clientX);
  });
  waveCanvas.addEventListener('pointermove', (e) => {
    if (waveCanvas.hasPointerCapture(e.pointerId)) seekFromWave(e.clientX);
  });

  $('btn-wave-in').onclick = () => {
    waveZoom = Math.min(20, Number((waveZoom * 1.5).toFixed(2)));
    updateWaveZoomUI();
    drawWaveform();
  };
  $('btn-wave-out').onclick = () => {
    waveZoom = Math.max(1, Number((waveZoom / 1.5).toFixed(2)));
    if (waveZoom < 1.1) waveZoom = 1;
    updateWaveZoomUI();
    drawWaveform();
  };
  $('btn-wave-reset').onclick = () => {
    waveZoom = 1;
    waveViewStartRatio = 0;
    updateWaveZoomUI();
    drawWaveform();
  };
  $('wave-scroll').oninput = (e) => {
    waveViewStartRatio = parseFloat(e.target.value) || 0;
    drawWaveform();
  };

  $('edit-start').addEventListener('focus', () => setActiveWaveTarget('start'));
  $('edit-loop-a').addEventListener('focus', () => setActiveWaveTarget('loopA'));
  $('edit-loop-b').addEventListener('focus', () => setActiveWaveTarget('loopB'));
  ['edit-start', 'edit-loop-a', 'edit-loop-b', 'edit-mode'].forEach((id) => {
    $(id).addEventListener('change', drawWaveform);
  });

  $('edit-file').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file || !editingPad) return;
    const decoded = await loadAudioFileToPad(editingPad, file);
    if (!decoded) return;

    $('edit-name').value = editingPad.name;
    $('edit-loop-b').value = editingPad.loopB;
    $('edit-file-info').textContent = `${file.name} (${decoded.duration.toFixed(1)}s)`;
    editingBuffer = decoded;
    drawWaveform();
  });

  $('btn-save-pad').onclick = () => {
    if (!editingPad) return;
    editingPad.name = $('edit-name').value || 'Pad';
    editingPad.mode = $('edit-mode').value;
    editingPad.inPlaylist = $('edit-in-playlist').checked;
    editingPad.startSec = parseFloat($('edit-start').value) || 0;
    editingPad.loopA = parseFloat($('edit-loop-a').value) || 0;
    editingPad.loopB = parseFloat($('edit-loop-b').value) || 0;
    editingPad.fadeIn = parseFloat($('edit-fade-in').value) || 0;
    editingPad.fadeOut = parseFloat($('edit-fade-out').value) || 0;
    saveMeta();
    renderGrid();
    updatePlaylistUI();
    $('modal-pad').classList.add('hidden');
  };

  $('btn-test-play').onclick = () => {
    if (!editingPad || !editingPad.hasAudio) return;
    editingPad.mode = $('edit-mode').value;
    editingPad.startSec = parseFloat($('edit-start').value) || 0;
    editingPad.loopA = parseFloat($('edit-loop-a').value) || 0;
    editingPad.loopB = parseFloat($('edit-loop-b').value) || 0;
    editingPad.fadeIn = parseFloat($('edit-fade-in').value) || 0;
    editingPad.fadeOut = parseFloat($('edit-fade-out').value) || 0;
    togglePad(editingPad);
  };

  $('btn-clear-pad').onclick = async () => {
    if (!editingPad) return;
    stopPad(editingPad.id, 0);
    await dbDel('audio', editingPad.id);
    bufferCache.delete(editingPad.id);

    const pIdx = parseInt(editingPad.id.split('_p')[1], 10);
    const defaultName = `Pad ${Number.isNaN(pIdx) ? 1 : pIdx + 1}`;
    editingPad.hasAudio = false;
    editingPad.fileName = '';
    editingPad.name = defaultName;
    editingPad.startSec = 0;
    editingPad.loopA = 0;
    editingPad.loopB = 0;

    $('edit-name').value = defaultName;
    $('edit-file-info').textContent = '未設定';
    $('edit-start').value = 0;
    $('edit-loop-a').value = 0;
    $('edit-loop-b').value = 0;

    editingBuffer = null;
    saveMeta();
    renderGrid();
    updatePlaylistUI();
    drawWaveform();
  };

  // ヘッダーの「読込・保存💾」「通信📡」モーダル開く
  $('btn-storage').onclick = () => {
    $('cloud-url').value = state.cloudUrl || '';
    updateCloudProviderUI();
    $('modal-storage').classList.remove('hidden');
  };
  $('btn-comm').onclick = () => {
    $('modal-comm').classList.remove('hidden');
  };

  qsa('.btn-close').forEach((btn) => {
    btn.onclick = () => $(btn.dataset.close).classList.add('hidden');
  });

  // WebRTC モーダル切り替え＆実行ボタン
  $('btn-open-rtc-sender').onclick = () => {
    $('modal-comm').classList.add('hidden');
    $('modal-rtc-sender').classList.remove('hidden');
  };
  $('btn-open-rtc-receiver').onclick = () => {
    $('modal-comm').classList.add('hidden');
    $('modal-rtc-receiver').classList.remove('hidden');
  };

  $('btn-rtc-create-offer').onclick = rtcCreateOffer;
  $('btn-rtc-accept-offer').onclick = rtcAcceptOffer;
  $('btn-rtc-apply-answer').onclick = rtcApplyAnswer;

  $('btn-rtc-copy-offer').onclick = () => {
    uiWin().navigator.clipboard.writeText($('rtc-sender-offer-box').value);
  };
  $('btn-rtc-copy-answer').onclick = () => {
    uiWin().navigator.clipboard.writeText($('rtc-receiver-answer-box').value);
  };
}

init();
