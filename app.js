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

// ===== 2. アプリ状態管理 =====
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
const VIDEO_PROFILES = {
  '360p': { width: 640, height: 360, bitrate: 400000 },
  '480p': { width: 854, height: 480, bitrate: 1000000 },
  '720p': { width: 1280, height: 720, bitrate: 2000000 }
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
    uiScale: 1.0,
    masterVol: 1.0,
    micVol: 1.0,
    micMonitor: false,
    commVol: 1.0,
    commMuted: false,
    commSolo: false,
    lastRtcRole: 'host',
    lastCommMode: 'duplex',
    lastRoomCode: '',
    lastVideoSource: 'none',
    lastVideoQuality: '480p',
    preferH265: true,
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

function applyUiScale(scale) {
  const s = Math.max(0.6, Math.min(1.5, Number(scale) || 1.0));
  state.uiScale = s;
  const appEl = $('app');
  const outerEl = $('app-scale-outer');
  if (appEl && outerEl) {
    appEl.style.transform = `scale(${s})`;
    if (s <= 1) {
      appEl.style.width = `${100 / s}%`;
      appEl.style.height = `${100 / s}%`;
      outerEl.style.overflow = 'hidden';
    } else {
      appEl.style.width = '100%';
      appEl.style.height = '100%';
      outerEl.style.overflow = 'auto';
    }
  }
  const slider = $('ui-scale');
  const label = $('btn-ui-scale-reset');
  if (slider) slider.value = s;
  if (label) label.textContent = `${Math.round(s * 100)}%`;
}

// ===== 3. Web Audio & FXエンジン =====
let audioCtx = null;
let workletLoaded = false;
let samplerBus = null;
let samplerMasterGain = null;
let localMonitorGain = null;
let broadcastBus = null;
let pipStreamDest = null;
let rtcStreamDest = null;
let rtcRemoteGain = null;

let micStream = null;
let micSource = null;
let micGain = null;
let micMonitorGain = null;
let micFxChain = null;
let micEnabled = false;
let isPipActive = false;

const isAppleMobile = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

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
    samplerMasterGain = audioCtx.createGain();
    samplerMasterGain.gain.value = state.masterVol;

    localMonitorGain = audioCtx.createGain();
    broadcastBus = audioCtx.createGain();
    rtcRemoteGain = audioCtx.createGain();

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

    samplerBus.connect(samplerMasterGain);
    samplerMasterGain.connect(localMonitorGain);
    samplerMasterGain.connect(broadcastBus);

    rtcRemoteGain.connect(localMonitorGain);
    localMonitorGain.connect(audioCtx.destination);
    broadcastBus.connect(rtcStreamDest);

    micFxChain = createFxChain(audioCtx, state.micFx);
    applyCommGains();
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

// ===== 4. 連続再生 =====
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
  const guestBtn = $('btn-guest-mic');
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
      if (guestBtn) { guestBtn.textContent = 'Mic ON'; guestBtn.classList.add('on'); }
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
    if (guestBtn) { guestBtn.textContent = 'Mic OFF'; guestBtn.classList.remove('on'); }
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
      const newPipWin = await window.documentPictureInPicture.requestWindow({ width: 460, height: 600 });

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
    ctx.fillText(`Comm: ${currentCommMode || 'OFF'} (${peers.size} peers)`, 18, 126);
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

// ===== 7. マルチピアWebRTC（バグ修正版：new状態保護 / 3ブローカー自動切替 / 映像要素再利用） =====
const MQTT_BROKERS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
  'wss://test.mosquitto.org:8081/mqtt'
];
const myPeerId = `cp_${Math.random().toString(36).slice(2, 10)}`;

const peers = new Map();
let currentRtcRole = null;
let currentCommMode = null;
let currentRoomCode = '';
let sigWs = null;
let sigBc = null;
let sigKeepAlive = null;
let sigHelloTimer = null;
let sigConnectTimeout = null;
let sigTopic = '';
let sigActive = false;
let localPreviewTile = null;

let localCamStream = null;
let localScreenStream = null;
let localVideoStream = null;
let camFacingMode = 'user';
let mixTimer = null;
let mixCamVideoEl = null;
let mixScreenVideoEl = null;

function encodeVarInt(n) {
  const out = [];
  do {
    let d = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) d |= 0x80;
    out.push(d);
  } while (n > 0);
  return out;
}

function mqttEncodeString(str) {
  const b = new TextEncoder().encode(str);
  const out = new Uint8Array(2 + b.length);
  out[0] = (b.length >> 8) & 0xff;
  out[1] = b.length & 0xff;
  out.set(b, 2);
  return out;
}

function mqttPacket(typeByte, body) {
  const rem = encodeVarInt(body.length);
  const out = new Uint8Array(1 + rem.length + body.length);
  out[0] = typeByte;
  out.set(rem, 1);
  out.set(body, 1 + rem.length);
  return out;
}

async function makeRoomTopic(roomCode) {
  const raw = `cuepad-rtc-v2:${roomCode.trim()}`;
  if (window.crypto && crypto.subtle) {
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
    const hex = [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
    return `cuepad/v2/${hex.slice(0, 24)}`;
  }
  return `cuepad/v2/${encodeURIComponent(raw)}`;
}

function closeSignaling() {
  sigActive = false;
  if (sigConnectTimeout) { clearTimeout(sigConnectTimeout); sigConnectTimeout = null; }
  if (sigKeepAlive) { clearInterval(sigKeepAlive); sigKeepAlive = null; }
  if (sigHelloTimer) { clearInterval(sigHelloTimer); sigHelloTimer = null; }
  if (sigBc) { try { sigBc.close(); } catch {} sigBc = null; }
  if (sigWs) { try { sigWs.close(); } catch {} sigWs = null; }
}

function sendSignalMsg(payload) {
  const json = JSON.stringify(payload);
  if (sigBc) {
    try { sigBc.postMessage(json); } catch {}
  }
  if (sigWs && sigWs.readyState === WebSocket.OPEN && sigTopic) {
    const tBytes = mqttEncodeString(sigTopic);
    const pBytes = new TextEncoder().encode(json);
    const body = new Uint8Array(tBytes.length + pBytes.length);
    body.set(tBytes, 0);
    body.set(pBytes, tBytes.length);
    sigWs.send(mqttPacket(0x30, body));
  }
}

async function openSignaling(roomCode, onReady, onMessage) {
  closeSignaling();
  sigActive = true;
  sigTopic = await makeRoomTopic(roomCode);

  if ('BroadcastChannel' in window) {
    sigBc = new BroadcastChannel(sigTopic);
    sigBc.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.from !== myPeerId) onMessage(msg);
      } catch {}
    };
  }

  let brokerIdx = 0;

  const tryConnect = () => {
    if (!sigActive) return;
    if (brokerIdx >= MQTT_BROKERS.length) {
      setRtcStatusAll('シグナリングサーバーに接続できません（同一ブラウザ内通信のみ待機中）', 'connecting');
      onReady(); // BroadcastChannel用には動くようにしておく
      return;
    }
    const url = MQTT_BROKERS[brokerIdx];
    setRtcStatusAll(`中継サーバー接続中 (${brokerIdx + 1}/${MQTT_BROKERS.length})...`, 'connecting');

    let ws;
    try {
      ws = new WebSocket(url, 'mqtt');
    } catch {
      brokerIdx++;
      tryConnect();
      return;
    }
    ws.binaryType = 'arraybuffer';
    sigWs = ws;
    let acked = false;

    if (sigConnectTimeout) clearTimeout(sigConnectTimeout);
    sigConnectTimeout = setTimeout(() => {
      if (!acked && sigActive && sigWs === ws) {
        brokerIdx++;
        try { ws.close(); } catch {}
        tryConnect();
      }
    }, 3500);

    let rxBuf = new Uint8Array(0);
    const appendRx = (chunk) => {
      const next = new Uint8Array(rxBuf.length + chunk.length);
      next.set(rxBuf, 0);
      next.set(chunk, rxBuf.length);
      rxBuf = next;
    };

    ws.onopen = () => {
      const cid = mqttEncodeString(myPeerId);
      const vh = new Uint8Array([0x00, 0x04, 0x4d, 0x51, 0x54, 0x54, 0x04, 0x02, 0x00, 0x3c]);
      const connBody = new Uint8Array(vh.length + cid.length);
      connBody.set(vh, 0);
      connBody.set(cid, vh.length);
      ws.send(mqttPacket(0x10, connBody));
    };

    ws.onmessage = (ev) => {
      appendRx(new Uint8Array(ev.data));
      while (rxBuf.length >= 2) {
        let mult = 1, remLen = 0, pos = 1, hasMore = true;
        while (hasMore) {
          if (pos >= rxBuf.length) return;
          const b = rxBuf[pos++];
          remLen += (b & 127) * mult;
          mult *= 128;
          hasMore = (b & 128) !== 0;
        }
        const totalLen = pos + remLen;
        if (rxBuf.length < totalLen) return;

        const pktType = rxBuf[0] >> 4;
        const flags = rxBuf[0] & 0x0f;
        const body = rxBuf.subarray(pos, totalLen);
        rxBuf = rxBuf.subarray(totalLen);

        if (pktType === 2) {
          acked = true;
          if (sigConnectTimeout) { clearTimeout(sigConnectTimeout); sigConnectTimeout = null; }
          const tBytes = mqttEncodeString(sigTopic);
          const subBody = new Uint8Array(2 + tBytes.length + 1);
          subBody[0] = 0x00; subBody[1] = 0x01;
          subBody.set(tBytes, 2);
          subBody[2 + tBytes.length] = 0x00;
          ws.send(mqttPacket(0x82, subBody));

          sigKeepAlive = setInterval(() => {
            if (ws.readyState === WebSocket.OPEN) ws.send(new Uint8Array([0xc0, 0x00]));
          }, 25000);
          setRtcStatusAll(`合言葉 [${roomCode}] で相手を探しています...`, 'connecting');
          onReady();
        } else if (pktType === 3) {
          const tLen = (body[0] << 8) | body[1];
          let payOff = 2 + tLen;
          if (((flags >> 1) & 0x03) > 0) payOff += 2;
          const text = new TextDecoder().decode(body.subarray(payOff));
          try {
            const msg = JSON.parse(text);
            if (msg.from !== myPeerId) onMessage(msg);
          } catch {}
        }
      }
    };

    const failOver = () => {
      if (!acked && sigActive && sigWs === ws) {
        if (sigConnectTimeout) { clearTimeout(sigConnectTimeout); sigConnectTimeout = null; }
        brokerIdx++;
        try { ws.close(); } catch {}
        tryConnect();
      }
    };
    ws.onerror = failOver;
    ws.onclose = failOver;
  };

  tryConnect();
}

function stopLocalVideo() {
  if (mixTimer) { clearInterval(mixTimer); mixTimer = null; }
  if (mixCamVideoEl) { mixCamVideoEl.srcObject = null; mixCamVideoEl = null; }
  if (mixScreenVideoEl) { mixScreenVideoEl.srcObject = null; mixScreenVideoEl = null; }
  if (localCamStream) { localCamStream.getTracks().forEach((t) => t.stop()); localCamStream = null; }
  if (localScreenStream) { localScreenStream.getTracks().forEach((t) => t.stop()); localScreenStream = null; }
  if (localVideoStream) { localVideoStream.getTracks().forEach((t) => t.stop()); localVideoStream = null; }
  if (localPreviewTile) { localPreviewTile.remove(); localPreviewTile = null; }
  const flipBtn = $('btn-flip-cam');
  if (flipBtn) flipBtn.classList.add('hidden');
  renderVideoStage();
}

async function startLocalVideo(sourceType, qualityKey) {
  stopLocalVideo();
  if (!sourceType || sourceType === 'none' || currentCommMode === 'recv') return null;

  const prof = VIDEO_PROFILES[qualityKey] || VIDEO_PROFILES['480p'];

  if (sourceType === 'camera') {
    localCamStream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: prof.width }, height: { ideal: prof.height }, frameRate: { ideal: 24 }, facingMode: camFacingMode },
      audio: false
    });
    localVideoStream = localCamStream;
    $('btn-flip-cam').classList.remove('hidden');
  } else if (sourceType === 'screen') {
    if (!navigator.mediaDevices.getDisplayMedia) {
      throw new Error('このブラウザ/OSは画面共有に対応していません（iOS Safari非対応）');
    }
    localScreenStream = await navigator.mediaDevices.getDisplayMedia({
      video: { width: { ideal: prof.width }, height: { ideal: prof.height }, frameRate: { ideal: 24 } },
      audio: false
    });
    localScreenStream.getVideoTracks()[0].onended = () => {
      if (currentCommMode && currentCommMode !== 'recv') {
        state.lastVideoSource = 'none';
        stopLocalVideo();
      }
    };
    localVideoStream = localScreenStream;
  } else if (sourceType === 'both') {
    if (!navigator.mediaDevices.getDisplayMedia) {
      throw new Error('このブラウザ/OSは画面共有に対応していません（iOS Safari非対応）');
    }
    localScreenStream = await navigator.mediaDevices.getDisplayMedia({
      video: { width: { ideal: prof.width }, height: { ideal: prof.height }, frameRate: { ideal: 24 } },
      audio: false
    });
    localCamStream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 320 }, height: { ideal: 180 }, frameRate: { ideal: 24 }, facingMode: camFacingMode },
      audio: false
    });
    $('btn-flip-cam').classList.remove('hidden');

    const canvas = document.getElementById('mix-video-canvas');
    canvas.width = prof.width;
    canvas.height = prof.height;
    const ctx = canvas.getContext('2d');

    mixScreenVideoEl = document.createElement('video');
    mixScreenVideoEl.muted = true;
    mixScreenVideoEl.playsInline = true;
    mixScreenVideoEl.srcObject = localScreenStream;
    await mixScreenVideoEl.play().catch(() => {});

    mixCamVideoEl = document.createElement('video');
    mixCamVideoEl.muted = true;
    mixCamVideoEl.playsInline = true;
    mixCamVideoEl.srcObject = localCamStream;
    await mixCamVideoEl.play().catch(() => {});

    mixTimer = setInterval(() => {
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      if (mixScreenVideoEl && mixScreenVideoEl.readyState >= 2) {
        ctx.drawImage(mixScreenVideoEl, 0, 0, canvas.width, canvas.height);
      }
      if (mixCamVideoEl && mixCamVideoEl.readyState >= 2) {
        const w = Math.round(canvas.width * 0.28);
        const h = Math.round(w * 9 / 16);
        const x = canvas.width - w - 12;
        const y = canvas.height - h - 12;
        ctx.fillStyle = '#00e5ff';
        ctx.fillRect(x - 2, y - 2, w + 4, h + 4);
        ctx.drawImage(mixCamVideoEl, x, y, w, h);
      }
    }, Math.round(1000 / 24));

    localVideoStream = canvas.captureStream(24);
    localScreenStream.getVideoTracks()[0].onended = () => stopLocalVideo();
  }

  renderVideoStage();
  return localVideoStream;
}

// 既存<video>要素を再生成せず維持する（音声・映像途切れ防止）
function renderVideoStage() {
  const stage = $('video-stage');
  const grid = $('video-grid');
  if (!stage || !grid) return;

  let hasAnyVideo = false;

  if (localVideoStream && localVideoStream.getVideoTracks().length > 0) {
    hasAnyVideo = true;
    if (!localPreviewTile) {
      localPreviewTile = uiDoc().createElement('div');
      localPreviewTile.className = 'video-tile';
      const v = uiDoc().createElement('video');
      v.muted = true;
      v.playsInline = true;
      v.autoplay = true;
      v.srcObject = localVideoStream;
      v.play().catch(() => {});
      const lbl = uiDoc().createElement('div');
      lbl.className = 'video-tile-label';
      lbl.textContent = '自分 (送信プレビュー)';
      localPreviewTile.appendChild(v);
      localPreviewTile.appendChild(lbl);
      grid.appendChild(localPreviewTile);
    } else if (!grid.contains(localPreviewTile)) {
      grid.appendChild(localPreviewTile);
    }
  } else if (localPreviewTile) {
    localPreviewTile.remove();
    localPreviewTile = null;
  }

  peers.forEach((pInfo, rPeerId) => {
    if (!pInfo.remoteStream) return;
    const hasVid = pInfo.remoteStream.getVideoTracks().length > 0;
    if (hasVid) hasAnyVideo = true;

    if (!pInfo.tileEl) {
      const tile = uiDoc().createElement('div');
      const v = uiDoc().createElement('video');
      v.playsInline = true;
      v.autoplay = true;
      v.muted = !isAppleMobile;
      v.srcObject = pInfo.remoteStream;
      v.play().catch(() => {});

      const lbl = uiDoc().createElement('div');
      lbl.className = 'video-tile-label';
      lbl.textContent = `相手 (${rPeerId.slice(3, 7)})`;
      tile.appendChild(v);
      tile.appendChild(lbl);

      pInfo.tileEl = tile;
      pInfo.mediaEl = v;
      grid.appendChild(tile);
    }
    pInfo.tileEl.className = hasVid ? 'video-tile' : 'hidden';
  });

  stage.classList.toggle('hidden', !hasAnyVideo);
  applyCommGains();
}

function applyCommGains() {
  const effectiveComm = state.commMuted ? 0 : state.commVol;

  if (isAppleMobile) {
    peers.forEach((pInfo) => {
      if (pInfo.mediaEl) {
        pInfo.mediaEl.muted = !!state.commMuted;
        pInfo.mediaEl.volume = Math.max(0, Math.min(1, effectiveComm));
      }
    });
  }

  if (!audioCtx) return;
  const now = audioCtx.currentTime;
  if (broadcastBus) broadcastBus.gain.setTargetAtTime(effectiveComm, now, 0.015);
  if (rtcRemoteGain) rtcRemoteGain.gain.setTargetAtTime(isAppleMobile ? 0 : effectiveComm, now, 0.015);
  if (samplerBus) samplerBus.gain.setTargetAtTime(state.commSolo ? 0 : 1, now, 0.015);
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

function boostVideoCodecSdp(sdp, preferH265) {
  if (!preferH265) return sdp;
  const lines = sdp.split('\r\n');
  const mLineIdx = lines.findIndex((l) => l.startsWith('m=video '));
  if (mLineIdx === -1) return sdp;

  const h265Pts = [];
  lines.forEach((l) => {
    const m = l.match(/^a=rtpmap:(\d+)\s+(H265|HEVC)\/90000/i);
    if (m) h265Pts.push(m[1]);
  });
  if (h265Pts.length === 0) return sdp;

  const parts = lines[mLineIdx].split(' ');
  const header = parts.slice(0, 3);
  const pts = parts.slice(3);
  const reordered = [
    ...h265Pts.filter((p) => pts.includes(p)),
    ...pts.filter((p) => !h265Pts.includes(p))
  ];
  lines[mLineIdx] = [...header, ...reordered].join(' ');
  return lines.join('\r\n');
}

async function applyVideoBitrate(pc, qualityKey) {
  const prof = VIDEO_PROFILES[qualityKey] || VIDEO_PROFILES['480p'];
  for (const sender of pc.getSenders()) {
    if (sender.track && sender.track.kind === 'video') {
      try {
        const params = sender.getParameters();
        if (!params.encodings || params.encodings.length === 0) {
          params.encodings = [{}];
        }
        params.encodings[0].maxBitrate = prof.bitrate;
        await sender.setParameters(params);
      } catch {}
    }
  }
}

function cleanupPeer(remotePeerId) {
  const pInfo = peers.get(remotePeerId);
  if (!pInfo) return;
  if (pInfo.audioSrc) {
    try { pInfo.audioSrc.disconnect(); } catch {}
  }
  if (pInfo.mediaEl) pInfo.mediaEl.srcObject = null;
  if (pInfo.tileEl) pInfo.tileEl.remove();
  if (pInfo.pc) {
    try { pInfo.pc.close(); } catch {}
  }
  peers.delete(remotePeerId);
  renderVideoStage();
}

function getConnectedCount() {
  let c = 0;
  peers.forEach((p) => { if (p.pc && p.pc.connectionState === 'connected') c++; });
  return c;
}

function updateCommVisuals(statusOverride = null) {
  const banner = $('comm-banner');
  const badge = $('comm-badge');
  const detail = $('receiver-status');
  const rackTitle = $('comm-rack-title');
  const connBtn = $('btn-comm-conn');
  const commChip = $('btn-comm');

  const connectedCount = getConnectedCount();
  const isAlive = sigActive || peers.size > 0;

  banner.classList.remove('sending', 'receiving', 'duplex', 'idle');
  rackTitle.classList.remove('sending', 'receiving', 'duplex');
  connBtn.classList.remove('on', 'disconnect');

  const modeClass = currentCommMode === 'send' ? 'sending' : (currentCommMode === 'recv' ? 'receiving' : 'duplex');
  const modeIcon = currentCommMode === 'send' ? '📡 送信中' : (currentCommMode === 'recv' ? '📥 受信中' : '🔄 送受信中');
  const rackLabel = currentCommMode === 'send' ? 'SEND' : (currentCommMode === 'recv' ? 'RCV' : 'DUPLEX');

  if (connectedCount > 0) {
    banner.classList.add(modeClass);
    badge.textContent = `${modeIcon} (${connectedCount}名)`;
    detail.textContent = `[${currentRoomCode}] ${currentRtcRole === 'host' ? 'ホスト' : 'ゲスト'}`;
    rackTitle.textContent = rackLabel;
    rackTitle.classList.add(modeClass);
    connBtn.textContent = '切断';
    connBtn.classList.add('disconnect');
    commChip.classList.add('on');
  } else if (isAlive) {
    banner.classList.add(modeClass);
    badge.textContent = currentCommMode === 'send' ? '📡 送信待機中...' : (currentCommMode === 'recv' ? '📥 受信待機中...' : '🔄 送受信待機中...');
    detail.textContent = statusOverride || `合言葉: ${currentRoomCode}`;
    rackTitle.textContent = rackLabel;
    connBtn.textContent = '切断';
    connBtn.classList.add('disconnect');
    commChip.classList.remove('on');
  } else {
    banner.classList.add('idle');
    badge.textContent = '通信: 未接続';
    detail.textContent = (state.lastRoomCode)
      ? `前回: ${state.lastCommMode} [${state.lastRoomCode}]`
      : '待機中';
    rackTitle.textContent = 'COMM';
    connBtn.textContent = state.lastRoomCode ? '再接続' : '接続';
    commChip.classList.remove('on');
  }

  $('btn-comm-mute').classList.toggle('on', state.commMuted);
  $('btn-comm-solo').classList.toggle('on', state.commSolo);
}

function setRtcStatusAll(text, stateOverride = null) {
  if ($('rtc-status')) $('rtc-status').textContent = `状態: ${text}`;
  updateCommVisuals(stateOverride || text);
}

function disconnectRtc(keepStatusText = null) {
  closeSignaling();
  Array.from(peers.keys()).forEach((id) => cleanupPeer(id));
  stopLocalVideo();
  setRtcStatusAll(keepStatusText || '切断されました');
}

function shouldConnectPair(myMode, theirMode) {
  if (myMode === 'recv' && theirMode === 'recv') return false;
  if (myMode === 'send' && theirMode === 'send') return false;
  return true;
}

function amIOfferer(myId, myMode, theirId, theirMode) {
  if (myMode === 'send' && theirMode !== 'send') return true;
  if (theirMode === 'send' && myMode !== 'send') return false;
  if (myMode === 'duplex' && theirMode === 'recv') return true;
  if (myMode === 'recv' && theirMode === 'duplex') return false;
  return myId < theirId;
}

function createPeerForRemote(remotePeerId, remoteMode) {
  cleanupPeer(remotePeerId);

  const pc = new RTCPeerConnection({
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
      { urls: 'stun:stun.cloudflare.com:3478' }
    ]
  });
  const pInfo = {
    pc,
    mode: remoteMode,
    createdAt: Date.now(),
    pendingCandidates: [],
    remoteStream: new MediaStream(),
    audioSrc: null,
    tileEl: null,
    mediaEl: null
  };
  peers.set(remotePeerId, pInfo);

  if (currentCommMode === 'send' || currentCommMode === 'duplex') {
    rtcStreamDest.stream.getAudioTracks().forEach((t) => pc.addTrack(t, rtcStreamDest.stream));
    if (localVideoStream) {
      localVideoStream.getVideoTracks().forEach((t) => pc.addTrack(t, localVideoStream));
    }
  }

  pc.onicecandidate = (ev) => {
    if (ev.candidate) {
      sendSignalMsg({ type: 'candidate', from: myPeerId, to: remotePeerId, candidate: ev.candidate });
    }
  };

  pc.onconnectionstatechange = () => {
    const st = pc.connectionState;
    if (st === 'connected') {
      applyVideoBitrate(pc, state.lastVideoQuality || '480p');
      setRtcStatusAll(`接続完了 (${getConnectedCount()}名と通信中)`);
      if ($('modal-comm')) $('modal-comm').classList.add('hidden');
    } else if (st === 'failed' || st === 'closed') {
      cleanupPeer(remotePeerId);
      setRtcStatusAll(`相手との接続が切れました (${st})`);
    } else {
      updateCommVisuals(st);
    }
  };

  pc.ontrack = async (ev) => {
    await ensureAudio();
    pInfo.remoteStream.addTrack(ev.track);

    if (ev.track.kind === 'audio' && !isAppleMobile) {
      if (pInfo.audioSrc) { try { pInfo.audioSrc.disconnect(); } catch {} }
      const audioOnlyStream = new MediaStream([ev.track]);
      pInfo.audioSrc = audioCtx.createMediaStreamSource(audioOnlyStream);
      pInfo.audioSrc.connect(rtcRemoteGain);
    }
    ev.track.onended = () => renderVideoStage();
    renderVideoStage();
  };

  return pInfo;
}

async function flushCandidatesFor(pInfo) {
  if (!pInfo || !pInfo.pc.remoteDescription) return;
  while (pInfo.pendingCandidates.length > 0) {
    const c = pInfo.pendingCandidates.shift();
    try { await pInfo.pc.addIceCandidate(c); } catch {}
  }
}

async function startRoomConnection({ roomCode, role, mode, videoSource, videoQuality, preferH265 }) {
  const cleanRoom = (roomCode || '').trim();
  if (!cleanRoom) return uiAlert('合言葉を入力してください');

  await ensureAudio();
  disconnectRtc('準備中...');

  currentRtcRole = role;
  currentCommMode = mode;
  currentRoomCode = cleanRoom;

  state.lastRtcRole = role;
  state.lastCommMode = mode;
  state.lastRoomCode = cleanRoom;
  state.lastVideoSource = videoSource;
  state.lastVideoQuality = videoQuality;
  state.preferH265 = preferH265;
  saveMeta();

  try {
    if (videoSource !== 'none' && mode !== 'recv') {
      setRtcStatusAll('カメラ / 画面を取得中...');
      await startLocalVideo(videoSource, videoQuality);
    }
  } catch (err) {
    setRtcStatusAll(`映像取得エラー: ${err.message}`);
    return uiAlert(`映像の取得に失敗しました: ${err.message}`);
  }

  await openSignaling(
    cleanRoom,
    () => {
      if (sigHelloTimer) clearInterval(sigHelloTimer);
      const sendPresence = () => {
        sendSignalMsg({ type: 'presence', from: myPeerId, role: currentRtcRole, mode: currentCommMode });
      };
      sendPresence();
      sigHelloTimer = setInterval(sendPresence, 2200);
    },
    async (msg) => {
      try {
        if (msg.to && msg.to !== myPeerId) return;

        if (msg.type === 'presence') {
          if (!shouldConnectPair(currentCommMode, msg.mode)) return;
          const existing = peers.get(msg.from);
          // ★修正：'new' 状態も含めて交渉中の接続を破棄しない！
          if (existing && !['failed', 'closed', 'disconnected'].includes(existing.pc.connectionState)) {
            return;
          }

          if (amIOfferer(myPeerId, currentCommMode, msg.from, msg.mode)) {
            setRtcStatusAll('相手を発見！接続を開始しています...', 'connecting');
            const pInfo = createPeerForRemote(msg.from, msg.mode);
            const offer = await pInfo.pc.createOffer();
            let sdp = boostOpusSdp(offer.sdp);
            sdp = boostVideoCodecSdp(sdp, state.preferH265);
            await pInfo.pc.setLocalDescription({ type: 'offer', sdp });
            sendSignalMsg({ type: 'offer', from: myPeerId, to: msg.from, mode: currentCommMode, sdp: pInfo.pc.localDescription });
          } else {
            setRtcStatusAll('相手を発見！相手からの応答を待っています...', 'connecting');
          }
        } else if (msg.type === 'offer') {
          if (!shouldConnectPair(currentCommMode, msg.mode)) return;
          const existing = peers.get(msg.from);
          if (existing && existing.pc.connectionState === 'connected') return;

          setRtcStatusAll('接続要求を受信！応答中...', 'connecting');
          const pInfo = createPeerForRemote(msg.from, msg.mode);
          await pInfo.pc.setRemoteDescription(msg.sdp);
          await flushCandidatesFor(pInfo);
          const answer = await pInfo.pc.createAnswer();
          let sdp = boostOpusSdp(answer.sdp);
          sdp = boostVideoCodecSdp(sdp, state.preferH265);
          await pInfo.pc.setLocalDescription({ type: 'answer', sdp });
          sendSignalMsg({ type: 'answer', from: myPeerId, to: msg.from, mode: currentCommMode, sdp: pInfo.pc.localDescription });
        } else if (msg.type === 'answer') {
          const pInfo = peers.get(msg.from);
          if (pInfo && pInfo.pc.signalingState === 'have-local-offer') {
            await pInfo.pc.setRemoteDescription(msg.sdp);
            await flushCandidatesFor(pInfo);
            setRtcStatusAll('P2P経路を確立中...', 'connecting');
          }
        } else if (msg.type === 'candidate') {
          const pInfo = peers.get(msg.from);
          if (pInfo) {
            if (pInfo.pc.remoteDescription) {
              await pInfo.pc.addIceCandidate(msg.candidate);
            } else {
              pInfo.pendingCandidates.push(msg.candidate);
            }
          }
        }
      } catch (err) {
        setRtcStatusAll(`接続エラー: ${err.message}`);
      }
    }
  );
}

async function replayLastRtcConnection() {
  if (!state.lastRoomCode) {
    $('modal-comm').classList.remove('hidden');
    return;
  }
  const safeRole = ['host', 'guest'].includes(state.lastRtcRole) ? state.lastRtcRole : 'host';
  const safeMode = ['send', 'recv', 'duplex'].includes(state.lastCommMode) ? state.lastCommMode : 'duplex';
  await startRoomConnection({
    roomCode: state.lastRoomCode,
    role: safeRole,
    mode: safeMode,
    videoSource: state.lastVideoSource || 'none',
    videoQuality: state.lastVideoQuality || '480p',
    preferH265: state.preferH265 !== false
  });
}

// ===== 8. 高速音声エンコード (Ogg Opus / ADTS AAC) & Store ZIP パッケージ =====
const OGG_CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let j = 0; j < 8; j++) r = (r & 0x80000000) ? ((r << 1) ^ 0x04c11db7) : (r << 1);
    t[i] = r >>> 0;
  }
  return t;
})();

function oggCrc32(bytes) {
  let crc = 0;
  for (let i = 0; i < bytes.length; i++) {
    crc = ((crc << 8) ^ OGG_CRC_TABLE[((crc >>> 24) ^ bytes[i]) & 0xff]) >>> 0;
  }
  return crc >>> 0;
}

function buildOggPage(packets, serial, seq, granulePos, headerType) {
  const segVals = [];
  let payloadLen = 0;
  for (const pkt of packets) {
    let rem = pkt.length;
    while (rem >= 255) {
      segVals.push(255);
      rem -= 255;
    }
    segVals.push(rem);
    payloadLen += pkt.length;
  }
  const headerLen = 27 + segVals.length;
  const page = new Uint8Array(headerLen + payloadLen);
  const view = new DataView(page.buffer);

  page.set([0x4f, 0x67, 0x67, 0x53], 0);
  page[4] = 0;
  page[5] = headerType;
  view.setUint32(6, granulePos & 0xffffffff, true);
  view.setUint32(10, Math.floor(granulePos / 0x100000000), true);
  view.setUint32(14, serial, true);
  view.setUint32(18, seq, true);
  view.setUint32(22, 0, true);
  page[26] = segVals.length;
  for (let i = 0; i < segVals.length; i++) page[27 + i] = segVals[i];

  let off = headerLen;
  for (const pkt of packets) {
    page.set(pkt, off);
    off += pkt.length;
  }
  view.setUint32(22, oggCrc32(page), true);
  return page;
}

function muxOggOpus(chunks, channels) {
  const serial = Math.floor(Math.random() * 0x7fffffff);
  const pages = [];
  let seq = 0;

  const opusHead = new Uint8Array(19);
  const hv = new DataView(opusHead.buffer);
  opusHead.set([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64], 0);
  opusHead[8] = 1;
  opusHead[9] = channels;
  hv.setUint16(10, 312, true);
  hv.setUint32(12, 48000, true);
  hv.setInt16(16, 0, true);
  opusHead[18] = 0;
  pages.push(buildOggPage([opusHead], serial, seq++, 0, 0x02));

  const vendor = new TextEncoder().encode('CuePad');
  const opusTags = new Uint8Array(8 + 4 + vendor.length + 4);
  const tv = new DataView(opusTags.buffer);
  opusTags.set([0x4f, 0x70, 0x75, 0x73, 0x54, 0x61, 0x67, 0x73], 0);
  tv.setUint32(8, vendor.length, true);
  opusTags.set(vendor, 12);
  tv.setUint32(12 + vendor.length, 0, true);
  pages.push(buildOggPage([opusTags], serial, seq++, 0, 0x00));

  let granule = 0;
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i];
    granule += Math.max(960, Math.round(((c.duration || 20000) / 1e6) * 48000));
    const flags = i === chunks.length - 1 ? 0x04 : 0x00;
    pages.push(buildOggPage([c.data], serial, seq++, granule, flags));
  }

  const total = pages.reduce((a, b) => a + b.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of pages) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function muxAdtsAac(chunks, channels) {
  const freqIdx = 3;
  const profile = 1;
  let total = 0;
  for (const c of chunks) total += 7 + c.data.length;

  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    const fl = 7 + c.data.length;
    out[off + 0] = 0xff;
    out[off + 1] = 0xf1;
    out[off + 2] = ((profile & 0x03) << 6) | ((freqIdx & 0x0f) << 2) | ((channels & 0x04) >> 2);
    out[off + 3] = ((channels & 0x03) << 6) | ((fl & 0x1800) >> 11);
    out[off + 4] = (fl & 0x07f8) >> 3;
    out[off + 5] = ((fl & 0x0007) << 5) | 0x1f;
    out[off + 6] = 0xfc;
    out.set(c.data, off + 7);
    off += fl;
  }
  return out;
}

async function encodeAudioBuffer(audioBuf, codecType, channels) {
  const targetRate = 48000;
  const bitrate = channels === 2 ? 80000 : 40000;

  const frameLen = Math.max(1, Math.ceil(audioBuf.duration * targetRate));
  const offCtx = new OfflineAudioContext(channels, frameLen, targetRate);
  const src = offCtx.createBufferSource();
  src.buffer = audioBuf;
  src.connect(offCtx.destination);
  src.start(0);
  const rendered = await offCtx.startRendering();

  if (typeof AudioEncoder !== 'undefined') {
    const codecStr = codecType === 'aac' ? 'mp4a.40.2' : 'opus';
    const support = await AudioEncoder.isConfigSupported({
      codec: codecStr,
      sampleRate: targetRate,
      numberOfChannels: channels,
      bitrate
    }).catch(() => ({ supported: false }));

    if (support.supported) {
      const encodedChunks = [];
      let encErr = null;
      const encoder = new AudioEncoder({
        output: (chunk) => {
          const buf = new Uint8Array(chunk.byteLength);
          chunk.copyTo(buf);
          encodedChunks.push({ data: buf, duration: chunk.duration });
        },
        error: (e) => { encErr = e; }
      });

      encoder.configure({
        codec: codecStr,
        sampleRate: targetRate,
        numberOfChannels: channels,
        bitrate
      });

      const blockFrames = 4800;
      const totalSamples = rendered.length;
      for (let pos = 0; pos < totalSamples; pos += blockFrames) {
        const count = Math.min(blockFrames, totalSamples - pos);
        const planar = new Float32Array(count * channels);
        for (let ch = 0; ch < channels; ch++) {
          const chData = rendered.getChannelData(ch);
          planar.set(chData.subarray(pos, pos + count), ch * count);
        }
        const ad = new AudioData({
          format: 'f32-planar',
          sampleRate: targetRate,
          numberOfFrames: count,
          numberOfChannels: channels,
          timestamp: Math.round((pos / targetRate) * 1e6),
          data: planar
        });
        encoder.encode(ad);
        ad.close();
      }

      await encoder.flush();
      encoder.close();
      if (encErr) throw encErr;

      if (codecType === 'aac') {
        return { ext: 'aac', data: muxAdtsAac(encodedChunks, channels) };
      }
      return { ext: 'opus', data: muxOggOpus(encodedChunks, channels) };
    }
  }
  return null;
}

const ZIP_CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function zipCrc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = ZIP_CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZip(entries) {
  const enc = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const ent of entries) {
    const nameBytes = enc.encode(ent.name);
    const data = ent.data;
    const crc = zipCrc32(data);

    const lh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, 0, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lh.set(nameBytes, 30);

    localParts.push(lh, data);

    const ch = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    ch.set(nameBytes, 46);
    centralParts.push(ch);

    offset += lh.length + data.length;
  }

  const centralSize = centralParts.reduce((a, b) => a + b.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  const totalSize = offset + centralSize + 22;
  const out = new Uint8Array(totalSize);
  let p = 0;
  for (const part of localParts) { out.set(part, p); p += part.length; }
  for (const part of centralParts) { out.set(part, p); p += part.length; }
  out.set(eocd, p);
  return out;
}

function readZip(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  const view = new DataView(arrayBuffer);
  const dec = new TextDecoder();

  let eocdOff = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOff = i;
      break;
    }
  }
  if (eocdOff < 0) throw new Error('ZIP形式を認識できません');

  const count = view.getUint16(eocdOff + 10, true);
  let cdOff = view.getUint32(eocdOff + 16, true);
  const files = new Map();

  for (let i = 0; i < count; i++) {
    if (view.getUint32(cdOff, true) !== 0x02014b50) break;
    const method = view.getUint16(cdOff + 10, true);
    const compSize = view.getUint32(cdOff + 20, true);
    const nameLen = view.getUint16(cdOff + 28, true);
    const extraLen = view.getUint16(cdOff + 30, true);
    const commentLen = view.getUint16(cdOff + 32, true);
    const localOff = view.getUint32(cdOff + 42, true);

    const name = dec.decode(bytes.subarray(cdOff + 46, cdOff + 46 + nameLen));
    const lhNameLen = view.getUint16(localOff + 26, true);
    const lhExtraLen = view.getUint16(localOff + 28, true);
    const dataStart = localOff + 30 + lhNameLen + lhExtraLen;

    if (method === 0) {
      files.set(name, bytes.slice(dataStart, dataStart + compSize));
    }
    cdOff += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

// ===== 9. UI 描画 =====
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

// ===== 10. パッド詳細編集モーダル =====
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

// ===== 11. FXモーダル =====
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

// ===== 12. 読込・保存💾 =====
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

async function applyImportedPreset(json, audioMap = null, baseUrl = null, statusEl = null) {
  if (!json || !json.tabs) throw new Error('不正なプリセット形式です');
  stopAllPads();

  for (let t = 0; t < Math.min(TAB_COUNT, json.tabs.length); t++) {
    state.tabs[t].name = json.tabs[t].name || state.tabs[t].name;
    const pads = json.tabs[t].pads || [];
    for (let p = 0; p < Math.min(PAD_COUNT, pads.length); p++) {
      const src = pads[p];
      const dst = state.tabs[t].pads[p];
      Object.assign(dst, src, { id: dst.id });
      dst.fx = normalizeFx(dst.fx);

      if (audioMap && src.audioUrl) {
        const keyName = src.audioUrl.replace(/^\.\//, '');
        const audioData = audioMap.get(keyName) || audioMap.get(src.audioUrl);
        if (audioData) {
          await dbSet('audio', dst.id, audioData.buffer.slice(audioData.byteOffset, audioData.byteOffset + audioData.byteLength));
          bufferCache.delete(dst.id);
          dst.hasAudio = true;
          dst.fileName = keyName.split('/').pop();
        }
      } else if (baseUrl && src.audioUrl) {
        if (statusEl) statusEl.textContent = `音声取得中: ${dst.name}...`;
        const resolvedUrl = new URL(src.audioUrl, baseUrl).href;
        const audioRes = await fetch(resolvedUrl);
        if (!audioRes.ok) throw new Error(`音声取得失敗 (${resolvedUrl})`);
        const arrBuf = await audioRes.arrayBuffer();
        await dbSet('audio', dst.id, arrBuf);
        bufferCache.delete(dst.id);
        dst.hasAudio = true;
        dst.fileName = resolvedUrl.split('/').pop();
      }
    }
  }
  saveMeta();
  renderTabs();
  renderGrid();
  updatePlaylistUI();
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

  $('btn-import-local').onchange = async (e) => {
    const file = e.target.files[0];
    const status = $('local-io-status');
    if (!file) return;
    try {
      status.textContent = '読み込み中...';
      if (file.name.toLowerCase().endsWith('.zip')) {
        const files = readZip(await file.arrayBuffer());
        const presetBytes = files.get('cuepad-preset.json');
        if (!presetBytes) throw new Error('ZIP内に cuepad-preset.json が見つかりません');
        const json = JSON.parse(new TextDecoder().decode(presetBytes));
        await applyImportedPreset(json, files, null, status);
        status.textContent = 'ローカルZIP（設定＋全音声）を復元しました！';
      } else {
        const json = JSON.parse(await file.text());
        await applyImportedPreset(json, null, null, status);
        status.textContent = 'ローカルJSONを読み込みました！';
      }
    } catch (err) {
      status.textContent = `読込エラー: ${err.message}`;
    } finally {
      e.target.value = '';
    }
  };

  $('btn-export-cloud-zip').onclick = async () => {
    const codec = $('cloud-export-codec').value;
    const channels = parseInt($('cloud-export-ch').value, 10);
    const status = $('cloud-export-status');

    try {
      await ensureAudio();
      const exportState = JSON.parse(JSON.stringify(state));
      const zipEntries = [];

      for (let t = 0; t < exportState.tabs.length; t++) {
        for (let p = 0; p < exportState.tabs[t].pads.length; p++) {
          const pad = exportState.tabs[t].pads[p];
          if (!pad.hasAudio) continue;

          status.textContent = `変換中 (${codec.toUpperCase()} ${channels === 2 ? '80k St' : '40k Mono'}): ${pad.name}...`;
          const buf = await getDecodedBuffer(pad.id);
          if (!buf) continue;

          const encoded = await encodeAudioBuffer(buf, codec, channels);
          if (encoded) {
            const relPath = `audio/${pad.id}.${encoded.ext}`;
            pad.audioUrl = `./${relPath}`;
            zipEntries.push({ name: relPath, data: encoded.data });
          } else {
            const raw = await dbGet('audio', pad.id);
            if (raw) {
              const origExt = (pad.fileName && pad.fileName.includes('.')) ? pad.fileName.split('.').pop() : 'dat';
              const relPath = `audio/${pad.id}.${origExt}`;
              pad.audioUrl = `./${relPath}`;
              zipEntries.push({ name: relPath, data: new Uint8Array(raw) });
            }
          }
        }
      }

      const jsonBytes = new TextEncoder().encode(JSON.stringify(exportState, null, 2));
      zipEntries.unshift({ name: 'cuepad-preset.json', data: jsonBytes });

      status.textContent = 'ZIPパッケージ生成中...';
      const zipData = buildZip(zipEntries);
      const blob = new Blob([zipData], { type: 'application/zip' });
      const a = uiDoc().createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `cuepad-cloud-${codec}-${channels === 2 ? '80k' : '40k'}.zip`;
      a.click();

      status.textContent = `完了！(${zipEntries.length - 1}個の音声を変換して書き出しました)`;
    } catch (err) {
      status.textContent = `変換エラー: ${err.message}`;
    }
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
      await applyImportedPreset(json, null, url, status);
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

// ===== 13. 初期化 & イベント結線 =====
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function setupGuestModeFromUrl() {
  const params = new URLSearchParams(location.search);
  const role = params.get('role');
  const room = params.get('room');
  if (role !== 'guest' || !room) return;

  const mode = params.get('mode') || 'duplex';
  const exp = parseInt(params.get('exp') || '0', 10);

  $('guest-view').classList.remove('hidden');
  $('tab-bar').classList.add('hidden');
  uiDoc().querySelector('.playlist-strip').classList.add('hidden');
  $('pad-grid').classList.add('hidden');

  if (exp > 0 && Date.now() / 1000 > exp) {
    $('guest-exp-label').textContent = '有効期限切れ';
    $('guest-mode-desc').textContent = 'このゲスト専用一時URLは有効期限が切れています。ホストに新しいURLを発行してもらってください。';
    $('btn-guest-connect').disabled = true;
    return;
  }

  const modeLabel = mode === 'send' ? '送信のみ' : (mode === 'recv' ? '受信のみ' : '送受信コラボ');
  $('guest-exp-label').textContent = exp > 0 ? `期限: ${new Date(exp * 1000).toLocaleString()}` : '無期限';
  $('guest-mode-desc').textContent = `合言葉 [${room}] / あなたの役割: ゲスト (${modeLabel})`;

  if (mode === 'recv') {
    $('guest-video-src').disabled = true;
    $('btn-guest-apply-video').disabled = true;
  }

  $('btn-guest-connect').onclick = () => {
    startRoomConnection({
      roomCode: room,
      role: 'guest',
      mode,
      videoSource: $('guest-video-src').value,
      videoQuality: '480p',
      preferH265: true
    });
  };
  $('btn-guest-disconnect').onclick = () => disconnectRtc();
  $('btn-guest-mic').onclick = toggleMic;
  $('btn-guest-apply-video').onclick = async () => {
    if (sigActive) {
      await startRoomConnection({
        roomCode: room,
        role: 'guest',
        mode,
        videoSource: $('guest-video-src').value,
        videoQuality: '480p',
        preferH265: true
      });
    }
  };
  $('btn-guest-show-sampler').onclick = () => {
    $('tab-bar').classList.remove('hidden');
    uiDoc().querySelector('.playlist-strip').classList.remove('hidden');
    $('pad-grid').classList.remove('hidden');
    $('guest-view').classList.add('hidden');
  };
}

async function init() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(console.warn);
  }

  const saved = await dbGet('meta', 'appState');
  if (saved && saved.tabs) {
    state = Object.assign(createDefaultState(), saved);
    state.micFx = normalizeFx(saved.micFx || saved.fx);
    // ★古いバージョンの値('sender'/'receiver')をマイグレーション補正
    if (!['host', 'guest'].includes(state.lastRtcRole)) state.lastRtcRole = 'host';
    if (!['send', 'recv', 'duplex'].includes(state.lastCommMode)) state.lastCommMode = 'duplex';
    state.tabs.forEach((tab) => {
      tab.pads.forEach((p) => { p.fx = normalizeFx(p.fx); });
    });
  }

  applyUiScale(state.uiScale || 1.0);
  renderTabs();
  renderGrid();
  updatePlaylistUI();
  syncFxUiFromState();
  bindFxEvents();
  bindStorageEvents();
  updateCommVisuals();
  progressLoop();

  $('ui-scale').oninput = (e) => applyUiScale(parseFloat(e.target.value));
  $('ui-scale').onchange = () => saveMeta();
  $('btn-ui-scale-reset').onclick = () => {
    applyUiScale(1.0);
    saveMeta();
  };

  $('btn-mic').onclick = toggleMic;
  $('btn-pip').onclick = togglePiP;
  $('btn-stop-all').onclick = stopAllPads;

  $('btn-video-expand').onclick = () => {
    $('video-stage').classList.toggle('expanded');
  };
  $('btn-flip-cam').onclick = async () => {
    camFacingMode = camFacingMode === 'user' ? 'environment' : 'user';
    if (currentCommMode && sigActive) {
      await startRoomConnection({
        roomCode: currentRoomCode,
        role: currentRtcRole,
        mode: currentCommMode,
        videoSource: state.lastVideoSource,
        videoQuality: state.lastVideoQuality,
        preferH265: state.preferH265
      });
    }
  };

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

  const commLabel = $('comm-vol-label');
  commLabel.textContent = `${Math.round(state.commVol * 100)}%`;
  bindRackFader(
    $('fader-comm'),
    1.5,
    state.commVol,
    (val) => {
      state.commVol = val;
      commLabel.textContent = `${Math.round(val * 100)}%`;
      applyCommGains();
    },
    () => saveMeta()
  );

  $('btn-comm-mute').onclick = async () => {
    await ensureAudio();
    state.commMuted = !state.commMuted;
    applyCommGains();
    updateCommVisuals();
    saveMeta();
  };

  $('btn-comm-solo').onclick = async () => {
    await ensureAudio();
    state.commSolo = !state.commSolo;
    applyCommGains();
    updateCommVisuals();
    saveMeta();
  };

  $('btn-comm-conn').onclick = async () => {
    const isAlive = sigActive || peers.size > 0;
    if (isAlive) {
      disconnectRtc();
    } else {
      await replayLastRtcConnection();
    }
  };

  const masterLabel = $('master-vol-label');
  masterLabel.textContent = `${Math.round(state.masterVol * 100)}%`;
  bindRackFader(
    $('fader-master'),
    1.5,
    state.masterVol,
    (val) => {
      state.masterVol = val;
      masterLabel.textContent = `${Math.round(val * 100)}%`;
      if (samplerMasterGain && audioCtx) {
        samplerMasterGain.gain.setTargetAtTime(val, audioCtx.currentTime, 0.015);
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

  $('btn-storage').onclick = () => {
    $('cloud-url').value = state.cloudUrl || '';
    updateCloudProviderUI();
    $('modal-storage').classList.remove('hidden');
  };

  $('btn-comm').onclick = () => {
    if (!$('rtc-room-input').value) {
      $('rtc-room-input').value = state.lastRoomCode || `cue-${Math.floor(1000 + Math.random() * 9000)}`;
    }
    const safeRole = ['host', 'guest'].includes(state.lastRtcRole) ? state.lastRtcRole : 'host';
    const safeMode = ['send', 'recv', 'duplex'].includes(state.lastCommMode) ? state.lastCommMode : 'duplex';
    $('rtc-role-select').value = safeRole;
    $('rtc-mode-select').value = safeMode;
    $('rtc-video-source').value = state.lastVideoSource || 'none';
    $('rtc-video-quality').value = state.lastVideoQuality || '480p';
    $('rtc-prefer-h265').checked = state.preferH265 !== false;
    $('host-invite-block').classList.toggle('hidden', safeRole !== 'host');
    $('modal-comm').classList.remove('hidden');
  };

  $('rtc-role-select').onchange = (e) => {
    $('host-invite-block').classList.toggle('hidden', e.target.value !== 'host');
  };

  qsa('.btn-close').forEach((btn) => {
    btn.onclick = () => $(btn.dataset.close).classList.add('hidden');
  });

  $('btn-rtc-gen-room').onclick = () => {
    $('rtc-room-input').value = `cue-${Math.floor(1000 + Math.random() * 9000)}`;
  };

  $('btn-rtc-gen-invite').onclick = async () => {
    let room = $('rtc-room-input').value.trim();
    if (!room) {
      room = `cue-${Math.floor(1000 + Math.random() * 9000)}`;
      $('rtc-room-input').value = room;
    }

    const hostMode = $('rtc-mode-select').value;
    let guestMode = $('rtc-invite-guest-mode').value;
    if (guestMode === 'auto') {
      guestMode = hostMode === 'send' ? 'recv' : (hostMode === 'recv' ? 'send' : 'duplex');
    }
    const ttl = parseInt($('rtc-invite-ttl').value, 10);
    const exp = ttl > 0 ? Math.floor(Date.now() / 1000) + ttl : 0;

    const url = new URL(location.href);
    url.search = '';
    url.searchParams.set('room', room);
    url.searchParams.set('role', 'guest');
    url.searchParams.set('mode', guestMode);
    if (exp > 0) url.searchParams.set('exp', String(exp));

    const inviteUrl = url.toString();
    const box = $('rtc-invite-url-box');
    box.value = inviteUrl;
    box.focus();
    box.select();

    let copied = false;
    try {
      await uiWin().navigator.clipboard.writeText(inviteUrl);
      copied = true;
    } catch {}
    setRtcStatusAll(copied ? 'ゲスト用一時URLを発行＆コピーしました' : 'ゲスト用一時URLを発行しました（上の欄からコピーしてください）');
  };

  $('btn-rtc-start').onclick = async () => {
    await startRoomConnection({
      roomCode: $('rtc-room-input').value,
      role: $('rtc-role-select').value,
      mode: $('rtc-mode-select').value,
      videoSource: $('rtc-video-source').value,
      videoQuality: $('rtc-video-quality').value,
      preferH265: $('rtc-prefer-h265').checked
    });
  };

  $('btn-rtc-replay').onclick = replayLastRtcConnection;
  $('btn-rtc-disconnect-modal').onclick = () => disconnectRtc();

  setupGuestModeFromUrl();
}

init();
