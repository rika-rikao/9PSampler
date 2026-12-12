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

// file:// やプライベートモード等で IndexedDB が使えない環境向けフォールバック。
// meta は localStorage に、audio はメモリに逃がす（audio は再読込で消える旨を UI 表示）。
let dbBroken = false;
const memStore = { meta: new Map(), audio: new Map() };
function lsGetMeta(key) {
  try { const raw = localStorage.getItem('cuepad_fb_' + key); return raw ? JSON.parse(raw) : undefined; } catch { return undefined; }
}
function lsSetMeta(key, val) {
  try { localStorage.setItem('cuepad_fb_' + key, JSON.stringify(val)); } catch {}
}
async function dbGet(store, key) {
  if (dbBroken) return store === 'meta' ? (lsGetMeta(key) ?? memStore.meta.get(key)) : memStore.audio.get(key);
  let db;
  try { db = await openDB(); } catch { dbBroken = true; return dbGet(store, key); }
  return new Promise((res, rej) => {
    const tx = db.transaction(store, 'readonly');
    const req = tx.objectStore(store).get(key);
    req.onsuccess = () => res(req.result);
    req.onerror = () => rej(req.error);
  });
}

async function dbSet(store, key, val) {
  if (dbBroken) { if (store === 'meta') { lsSetMeta(key, val); memStore.meta.set(key, val); } else memStore.audio.set(key, val); return; }
  let db;
  try { db = await openDB(); } catch { dbBroken = true; return dbSet(store, key, val); }
  return new Promise((res, rej) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).put(val, key);
    tx.oncomplete = () => res();
    tx.onerror = () => rej(tx.error);
  });
}

async function dbDel(store, key) {
  if (dbBroken) { (memStore[store] || memStore.audio).delete(key); if (store === 'meta') { try { localStorage.removeItem('cuepad_fb_' + key); } catch {} } return; }
  let db;
  try { db = await openDB(); } catch { dbBroken = true; return dbDel(store, key); }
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
const DEFAULT_FX_ORDER = ['eq', 'comp', 'dist', 'crusher', 'pitch', 'space', 'binaural'];
const FX_LABELS = {
  eq: '5バンドEQ',
  comp: 'コンプ',
  dist: 'ディストーション',
  crusher: 'ビットクラッシャー',
  pitch: 'ピッチ/Fm',
  space: '空間系(Del/Rev)',
  binaural: 'バイノーラル'
};
// Per-block enable flags in the fx state (v13). Binaural keeps its
// pre-existing binEnabled; space additionally has delay/reverb sub-flags
// (delayEnabled / reverbEnabled) handled inside applyFxParamsToChain.
const FX_BLOCK_FLAGS = {
  eq: 'eqEnabled', comp: 'compEnabled', dist: 'distEnabled',
  crusher: 'crusherEnabled', pitch: 'pitchEnabled', space: 'spaceEnabled'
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
    // Per-block ON/OFF (v13). Absent in old saves -> normalizeFx's
    // Object.assign over defaults fills them with true (unchanged sound).
    eqEnabled: true, compEnabled: true, distEnabled: true,
    crusherEnabled: true, pitchEnabled: true, spaceEnabled: true,
    delayEnabled: true, reverbEnabled: true,
    order: [...DEFAULT_FX_ORDER],
    eqLowFreq: 200,
    eqLow: 0,
    eqMidFreq: 1000,
    eqMid: 0,
    eqHighFreq: 4000,
    eqHigh: 0,
    compThresh: 0,
    compRatio: 1,
    compKnee: 18,
    compAttack: 0.01,
    compRelease: 0.24,
    compMakeup: 0,
    eqLowMidFreq: 400,
    eqLowMid: 0,
    eqLowMidQ: 0.9,
    eqHighMidFreq: 2500,
    eqHighMid: 0,
    eqHighMidQ: 0.9,
    eqMidQ: 1.0,
    dist: 0,
    bitDepth: 16,
    bitRate: 1,
    pitch: 0,
    formant: 0,
    delayTime: 0.25,
    delayMix: 0,
    delayFeedback: 0.35,
    delayDamping: 6500,
    reverbSize: 'medium',
    reverbMix: 0,
    reverbPredelay: 0.02,
    reverbDamping: 0.55,
    // --- Binaural (v2) ---
    binEnabled: true,
    binMode: 'hrtf',      // 'off' | 'hrtf' | 'hrir' | 'crossfeed'
    binAzimuth: 0,        // deg, -180..180 (0=front, +=right)
    binElevation: 0,      // deg, -40..60
    binDistance: 1.2,     // m, 0.25..8
    binRoom: 0.25,        // early-reflection / room amount 0..1 (hrir mode)
    binCrossfeed: 0.35,   // crossfeed amount 0..1
    binOrbit: 0,          // deg/sec auto-orbit, 0=off, -60..60
    binHeadScale: 1.0     // ITD scaling 0.85..1.15 (ear spacing personalisation)
  };
}

// ===== DJ mode: state + pure mapping helpers =====
const DJ_DIVISIONS = [
  { label: '1/1', beats: 1 }, { label: '1/2', beats: 0.5 }, { label: '1/4', beats: 0.25 },
  { label: '1/8', beats: 0.125 }, { label: '1/16', beats: 0.0625 }
];
const DJ_DELAY_DIVS = [
  { label: '1/2', beats: 2 }, { label: '1/4', beats: 1 }, { label: '1/4.', beats: 1.5 },
  { label: '1/8', beats: 0.5 }, { label: '1/8.', beats: 0.75 }, { label: '1/16', beats: 0.25 }
];
function createDefaultDj() {
  return {
    enabled: false,
    bpm: 128,
    filterX: 0,          // -1 (HP) .. 0 (open) .. +1 (LP)
    filterY: 0.25,       // resonance 0..1
    filterHold: false,   // false = spring back to centre on release
    glitchMode: 1,       // 1 repeat / 2 reverse / 3 gate
    glitchDiv: 2,        // index into DJ_DIVISIONS (1/4 beat)
    glitchMix: 0.85,
    glitchHold: false,
    quantize: true,
    delayEnabled: false, // v16: master on/off for the BPM-synced delay
    delaySync: true,
    delayDiv: 3,         // index into DJ_DELAY_DIVS (1/8)
    delayTime: 0.375,
    delayFeedback: 0.38,
    delayMix: 0.0,
    deck1Tab: 0,
    deck2Tab: 0,
    xfade: 0,            // -1 = DISC1 only .. 0 = equal .. +1 = DISC2 only
    syncTarget: 'master', // 'master' (設定BPM) | 'disc1' | 'disc2'
    syncDeck1: false,
    syncDeck2: false,
    pitchMode1: 'vinyl', // 'vinyl' (pitch follows rate) | 'key' (key lock)
    pitchMode2: 'vinyl',
    syncFactor1: 1,      // 0.5 | 1 | 2 (extra multiplier while BPM-synced)
    syncFactor2: 1,
    loopDeck1: false,    // v10: repeat-one (whole track) per deck
    loopDeck2: false
  };
}
// Tempo-sync rate computation (pure).
// Example: track1 bpm=120, track2 bpm=100, target='disc1', syncDeck2=true
//   -> rates [1, 120/100 = 1.2]  (disc2 plays 6/5 faster to match disc1)
// The target deck itself is the reference (rate 1); syncing to 'master'
// uses the global DJ bpm. Missing bpm -> rate 1 (no sync possible).
function djComputeRates(o) {
  const t1 = Number(o.t1Bpm) || 0, t2 = Number(o.t2Bpm) || 0;
  const master = Number(o.masterBpm) || 0;
  let target = 0;
  if (o.target === 'disc1') target = t1;
  else if (o.target === 'disc2') target = t2;
  else target = master;
  const fac = (v) => [0.5, 1, 2].includes(Number(v)) ? Number(v) : 1;
  // v8: per-deck factor (x0.5 / x1 / x2) multiplies the synced rate. The
  // final clamp is widened to 0.25..4 so x2 stays meaningful (with factor 1
  // the classic range 0.5..2 covers almost everything anyway).
  const rate = (syncOn, bpm, isTargetDeck, factor) =>
    (syncOn && !isTargetDeck && target > 0 && bpm > 0)
      ? Math.min(4, Math.max(0.25, (target / bpm) * fac(factor))) : 1;
  return [
    rate(!!o.sync1, t1, o.target === 'disc1', o.factor1),
    rate(!!o.sync2, t2, o.target === 'disc2', o.factor2)
  ];
}
// Beat phase (0..1) of an absolute playback position for a given bpm.
function djBeatPhaseOf(posSec, bpm) {
  const b = Number(bpm) || 0;
  if (b <= 0) return 0;
  const beats = (Number(posSec) || 0) / (60 / b);
  return ((beats % 1) + 1) % 1;
}
// Beat align (頭合わせ): returns the target position whose beat phase
// matches the reference deck's phase, choosing the nearest equivalent
// position (shift within +/-0.5 beat of the target), clamped to >= 0.
// Missing bpm on either side -> target position unchanged.
function djAlignPosition(refPos, refBpm, tgtPos, tgtBpm) {
  const rb = Number(refBpm) || 0, tb = Number(tgtBpm) || 0;
  const tp = Number(tgtPos) || 0;
  if (rb <= 0 || tb <= 0) return Math.max(0, tp);
  const beatT = 60 / tb;
  let diff = djBeatPhaseOf(refPos, rb) - djBeatPhaseOf(tp, tb); // in target beats
  diff = ((diff + 0.5) % 1 + 1) % 1 - 0.5; // wrap to [-0.5, 0.5)
  let aligned = tp + diff * beatT;
  while (aligned < 0) aligned += beatT; // keep phase, stay >= 0
  return aligned;
}
function createDefaultDjTabs() {
  return Array.from({ length: 5 }, (_, i) => ({ name: `List ${i + 1}`, tracks: [] }));
}
function createDefaultDjLib() {
  // v8: playlists are separated per disc (5 tabs each).
  return { disc1: { tabs: createDefaultDjTabs() }, disc2: { tabs: createDefaultDjTabs() } };
}
function normalizeDjTabs(srcTabs) {
  const def = createDefaultDjTabs();
  if (!Array.isArray(srcTabs)) return def;
  return def.map((d, i) => {
    const t = srcTabs[i];
    if (!t) return d;
    return {
      name: typeof t.name === 'string' && t.name ? t.name : d.name,
      tracks: Array.isArray(t.tracks) ? t.tracks.filter((tr) => tr && tr.id).map((tr) => ({
        id: String(tr.id),
        name: String(tr.name || 'track'),
        duration: Number(tr.duration) || 0,
        bpm: Number(tr.bpm) || 0,
        loopA: Number(tr.loopA) || 0,
        loopB: Number(tr.loopB) || 0,
        url: typeof tr.url === 'string' ? tr.url : '',
        srcId: typeof tr.srcId === 'string' ? tr.srcId : '',
        missing: !!tr.missing
      })) : []
    };
  });
}
function normalizeDjLib(lib) {
  // v8 shape: { disc1: {tabs:[5]}, disc2: {tabs:[5]} }.
  // Migration: a v7-or-earlier shared { tabs:[5] } library is copied into
  // BOTH discs (independently), so no existing track disappears from
  // either deck. Audio storage keys ('dj_' + track id) are unchanged.
  if (lib && (lib.disc1 || lib.disc2)) {
    return {
      disc1: { tabs: normalizeDjTabs(lib.disc1 && lib.disc1.tabs) },
      disc2: { tabs: normalizeDjTabs(lib.disc2 && lib.disc2.tabs) }
    };
  }
  if (lib && Array.isArray(lib.tabs)) {
    return {
      disc1: { tabs: normalizeDjTabs(lib.tabs) },
      disc2: { tabs: normalizeDjTabs(lib.tabs) }
    };
  }
  return createDefaultDjLib();
}
// --- Playlist file parsing (pure) ---
// Supports .m3u/.m3u8/.txt (EXTINF), .pls (INI-like) and .json
// (array of strings / {name|title, url|file|path} objects, or {tracks:[...]}).
// Returns [{ name, entry, duration }] in file order; entry is a URL or a
// local path/name as written in the playlist.
function djParsePlaylist(text, fileName) {
  const ext = (String(fileName || '').split('.').pop() || '').toLowerCase();
  const out = [];
  if (ext === 'json') {
    try {
      const data = JSON.parse(text);
      const arr = Array.isArray(data) ? data : (data && Array.isArray(data.tracks) ? data.tracks : []);
      for (const it of arr) {
        if (typeof it === 'string') out.push({ name: '', entry: it, duration: 0 });
        else if (it && typeof it === 'object') {
          const entry = String(it.url || it.file || it.path || it.src || '');
          if (entry) out.push({ name: String(it.name || it.title || ''), entry, duration: Number(it.duration) || 0 });
        }
      }
    } catch {}
    return out;
  }
  if (ext === 'pls') {
    const files = {}, titles = {};
    for (const raw of String(text).split(/\r?\n/)) {
      const m = raw.match(/^\s*(file|title)(\d+)\s*=\s*(.+?)\s*$/i);
      if (m) { if (m[1].toLowerCase() === 'file') files[m[2]] = m[3]; else titles[m[2]] = m[3]; }
    }
    for (const k of Object.keys(files).sort((a, b) => Number(a) - Number(b))) {
      out.push({ name: titles[k] || '', entry: files[k], duration: 0 });
    }
    return out;
  }
  // m3u / m3u8 / txt
  let pending = null;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF:')) {
      const rest = line.slice(8);
      const comma = rest.indexOf(',');
      const dur = comma >= 0 ? parseFloat(rest.slice(0, comma)) : NaN;
      pending = { name: comma >= 0 ? rest.slice(comma + 1).trim() : '', duration: isFinite(dur) && dur > 0 ? dur : 0 };
      continue;
    }
    if (line.startsWith('#')) continue;
    out.push({ name: pending ? pending.name : '', entry: line, duration: pending ? pending.duration : 0 });
    pending = null;
  }
  return out;
}
function djEntryBase(entry) {
  const clean = String(entry || '').split(/[?#]/)[0].replace(/\\/g, '/');
  const seg = clean.split('/').filter(Boolean).pop() || '';
  try { return decodeURIComponent(seg); } catch { return seg; }
}
function djIsPlaylistFile(file) {
  return /\.(m3u8?|pls|txt|json)$/i.test((file && file.name) || '');
}

// Equal-power crossfader gains for DISC1 / DISC2 dominance.
function djXfadeGains(x) {
  const c = Math.min(1, Math.max(-1, Number(x) || 0));
  const ang = (c + 1) * Math.PI / 4;
  return [Math.cos(ang), Math.sin(ang)];
}
// --- BPM estimation (pure: mono samples in, bpm out) ---
// Onset envelope (bass-weighted energy flux) -> autocorrelation over the
// 50..200 BPM lag range, biased normalisation + mild 120 BPM preference to
// suppress octave errors. Returns { bpm, confidence } (bpm rounded to 0.1).
function estimateBpmFromMono(samples, sampleRate) {
  const targetSr = 11025;
  const ds = Math.max(1, Math.round(sampleRate / targetSr));
  const sr = sampleRate / ds;
  const n = Math.floor(samples.length / ds);
  if (n < sr * 8) return { bpm: 0, confidence: 0 };
  // downsample with a one-pole lowpass first (kick/bass drives the beat)
  const mono = new Float32Array(n);
  let lp = 0;
  for (let i = 0; i < n; i++) {
    let acc = 0;
    for (let k = 0; k < ds; k++) acc += samples[i * ds + k] || 0;
    lp += 0.22 * (acc / ds - lp);
    mono[i] = lp;
  }
  // onset envelope: positive energy flux, hop 128 (~11.6 ms)
  const hop = 128, frame = 512;
  const envLen = Math.floor((n - frame) / hop);
  if (envLen < 200) return { bpm: 0, confidence: 0 };
  const env = new Float32Array(envLen);
  let prevE = 0;
  for (let f = 0; f < envLen; f++) {
    let e = 0;
    const base = f * hop;
    for (let i = 0; i < frame; i += 4) { const v = mono[base + i]; e += v * v; }
    env[f] = Math.max(0, e - prevE);
    prevE = e;
  }
  let mean = 0; for (const v of env) mean += v;
  mean /= envLen;
  for (let i = 0; i < envLen; i++) env[i] -= mean;
  const envRate = sr / hop;
  const minLag = Math.floor(envRate * 60 / 200);
  const maxLag = Math.ceil(envRate * 60 / 50);
  let bestLag = 0, bestScore = -Infinity;
  const scores = new Float32Array(maxLag + 1);
  for (let lag = minLag; lag <= maxLag; lag++) {
    let acc = 0;
    for (let i = 0; i + lag < envLen; i++) acc += env[i] * env[i + lag];
    acc /= envLen; // biased: longer lags decay -> fundamental preferred
    const bpm = 60 * envRate / lag;
    const pref = 1 - 0.18 * Math.abs(Math.log2(bpm / 120));
    scores[lag] = acc * pref;
    if (scores[lag] > bestScore) { bestScore = scores[lag]; bestLag = lag; }
  }
  if (!bestLag) return { bpm: 0, confidence: 0 };
  // octave guard: a lag near half/double within 92% of best and closer to
  // the musical centre wins (typical estimator failure mode)
  for (const cand of [Math.round(bestLag / 2), bestLag * 2]) {
    if (cand >= minLag && cand <= maxLag && scores[cand] >= bestScore * 0.92) {
      const bBpm = 60 * envRate / bestLag, cBpm = 60 * envRate / cand;
      if (Math.abs(Math.log2(cBpm / 120)) < Math.abs(Math.log2(bBpm / 120))) bestLag = cand;
    }
  }
  // confidence: peak vs mean absolute score
  let absMean = 0; for (let lag = minLag; lag <= maxLag; lag++) absMean += Math.abs(scores[lag]);
  absMean /= (maxLag - minLag + 1);
  const conf = Math.min(1, Math.max(0, (Math.abs(scores[bestLag]) - absMean) / (Math.abs(scores[bestLag]) + absMean + 1e-12)));
  return { bpm: Math.round(600 * envRate / bestLag) / 10, confidence: Math.round(conf * 100) / 100 };
}
function normalizeDj(dj) {
  const merged = Object.assign(createDefaultDj(), dj || {});
  merged.bpm = Math.min(220, Math.max(50, Number(merged.bpm) || 128));
  merged.glitchDiv = Math.min(DJ_DIVISIONS.length - 1, Math.max(0, merged.glitchDiv | 0));
  merged.delayDiv = Math.min(DJ_DELAY_DIVS.length - 1, Math.max(0, merged.delayDiv | 0));
  if (![1, 2, 3].includes(merged.glitchMode)) merged.glitchMode = 1;
  if (!['master', 'disc1', 'disc2'].includes(merged.syncTarget)) merged.syncTarget = 'master';
  merged.syncDeck1 = !!merged.syncDeck1;
  merged.syncDeck2 = !!merged.syncDeck2;
  merged.loopDeck1 = !!merged.loopDeck1;
  merged.loopDeck2 = !!merged.loopDeck2;
  if (!['vinyl', 'key'].includes(merged.pitchMode1)) merged.pitchMode1 = 'vinyl';
  if (!['vinyl', 'key'].includes(merged.pitchMode2)) merged.pitchMode2 = 'vinyl';
  merged.syncFactor1 = [0.5, 1, 2].includes(Number(merged.syncFactor1)) ? Number(merged.syncFactor1) : 1;
  merged.syncFactor2 = [0.5, 1, 2].includes(Number(merged.syncFactor2)) ? Number(merged.syncFactor2) : 1;
  merged.deck1Tab = Math.min(4, Math.max(0, merged.deck1Tab | 0));
  merged.deck2Tab = Math.min(4, Math.max(0, merged.deck2Tab | 0));
  // v16 migration: saves from before the delay on/off toggle have no
  // delayEnabled; preserve their audible behaviour (Mix > 0 meant on).
  merged.delayEnabled = typeof (dj && dj.delayEnabled) === 'boolean'
    ? dj.delayEnabled
    : (Number(merged.delayMix) || 0) > 0;
  return merged;
}
// One-knob DJ filter mapping. x: -1..1 (left=HP sweep, right=LP sweep),
// y: 0..1 resonance. Returns frequencies for the HP and LP pairs + Q.
function djFilterMapping(x, y) {
  const q = 0.7 + (y * y) * 11.3;
  const ax = Math.abs(x);
  if (ax <= 0.02) return { lpFreq: 18500, hpFreq: 18, q: 0.7, active: false };
  if (x > 0) return { lpFreq: 18500 * Math.pow(55 / 18500, ax), hpFreq: 18, q, active: true };
  return { lpFreq: 18500, hpFreq: 18 * Math.pow(6500 / 18, ax), q, active: true };
}
function djSliceSeconds(bpm, divIdx) {
  return (60 / bpm) * DJ_DIVISIONS[divIdx].beats;
}
function djDelaySeconds(bpm, divIdx) {
  return (60 / bpm) * DJ_DELAY_DIVS[divIdx].beats;
}

function normalizeFx(fx) {
  const def = createDefaultFx();
  const merged = Object.assign(def, fx || {});
  // v1 -> v2 migration: keep the user's existing order, append blocks that
  // did not exist in v1 (e.g. 'binaural') instead of resetting the order.
  if (!Array.isArray(merged.order) || merged.order.length === 0) {
    merged.order = [...DEFAULT_FX_ORDER];
  } else {
    merged.order = merged.order.filter((k) => DEFAULT_FX_ORDER.includes(k));
    for (const k of DEFAULT_FX_ORDER) if (!merged.order.includes(k)) merged.order.push(k);
  }
  if (!REVERB_PRESETS[merged.reverbSize]) merged.reverbSize = 'medium';
  if (!['off', 'hrtf', 'hrir', 'crossfeed'].includes(merged.binMode)) merged.binMode = 'hrtf';
  return merged;
}

// v17: DJ-mode effect pads are an independent bank, separate from the
// sampler tabs. Same pad shape as sampler pads so togglePad()/FX/storage
// work unchanged, but state (state.djPads) and audio keys (djpad_N) are
// their own: editing a sampler tab never changes the DJ pads and vice versa.
function createDefaultDjPads() {
  return Array.from({ length: PAD_COUNT }, (_, p) => ({
    id: `djpad_${p}`,
    name: `DJ Pad ${p + 1}`,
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
  }));
}
function normalizeDjPads(src) {
  const def = createDefaultDjPads();
  if (!Array.isArray(src)) return def;
  return def.map((d, i) => {
    const p = src[i] && typeof src[i] === 'object' ? src[i] : {};
    const merged = Object.assign({}, d, p, { id: d.id });
    merged.name = typeof merged.name === 'string' && merged.name ? merged.name : d.name;
    merged.hasAudio = !!merged.hasAudio;
    merged.mode = merged.mode === 'loop' ? 'loop' : 'oneshot';
    merged.volume = Math.max(0, Math.min(1.5, Number(merged.volume) || 1));
    merged.fx = normalizeFx(merged.fx);
    return merged;
  });
}

function createDefaultState() {
  return {
    activeTab: 0,
    uiScale: 1.0,
    masterVol: 1.0,
    micVol: 1.0,
    micMonitor: false,
    micChannel: 'L', // 'L' | 'stereo' | 'R' — which input channel(s) to use
    commVol: 1.0,
    commMuted: false,
    commSolo: false,
    lowLatencyComm: false,
    lastRtcRole: 'host',
    lastCommMode: 'duplex',
    lastRoomCode: '',
    lastVideoSource: 'none',
    lastVideoQuality: '480p',
    preferH265: true,
    cloudProvider: 'r2',
    cloudUrl: '',
    micFx: createDefaultFx(),
    dj: createDefaultDj(),
    djLib: createDefaultDjLib(),
    djPads: createDefaultDjPads(),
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
let masterLimiter = null;
let localMonitorGain = null;
let broadcastBus = null;
let pipStreamDest = null;
let rtcStreamDest = null;
let rtcRemoteGain = null;

let micStream = null;
let micSource = null;
let micChannelRouter = null;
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
    this.phase = 0;
    this.accL = 0; this.accR = 0; this.accN = 0;
    this.holdL = 0; this.holdR = 0;
  }
  process(inputs, outputs, parameters) {
    const input = inputs[0], output = outputs[0];
    if (!input || input.length === 0) return true;
    const inL = input[0], inR = input[1] || input[0];
    const outL = output[0], outR = output[1] || output[0];
    const bits = parameters.bitDepth[0];
    const down = Math.max(1, Math.round(parameters.downsample[0]));
    const step = Math.pow(0.5, bits - 1);
    // v2: average (boxcar) over the hold period before quantising.
    // v1 sampled a single instant -> strong aliasing / imaging.
    // Averaging is a crude but effective anti-alias pre-filter.
    for (let i = 0; i < inL.length; i++) {
      this.accL += inL[i]; this.accR += inR[i]; this.accN++;
      this.phase++;
      if (this.phase >= down) {
        const mL = this.accL / this.accN, mR = this.accR / this.accN;
        this.holdL = bits < 16 ? Math.round(mL / step) * step : mL;
        this.holdR = bits < 16 ? Math.round(mR / step) * step : mR;
        this.phase = 0; this.accL = 0; this.accR = 0; this.accN = 0;
      }
      outL[i] = this.holdL;
      if (outR !== outL) outR[i] = this.holdR;
    }
    return true;
  }
}

class CuePadPitchProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [{ name: 'pitchSemis', defaultValue: 0, minValue: -12, maxValue: 12,
              automationRate: 'a-rate' }];
  }
  constructor() {
    super();
    // v2: 16384 ring (was 4096) so a 2048 grain + latency fits at 44.1k too,
    // linear interpolation on reads (v1 used integer index -> zipper/alias),
    // per-sample smoothing of the pitch parameter (v1 jumped per block).
    this.bufSize = 16384;
    this.ringL = new Float32Array(this.bufSize);
    this.ringR = new Float32Array(this.bufSize);
    this.writeIdx = 0;
    this.grainPhase = 0;
    this.smoothRatio = 1.0;
  }
  readAt(buf, pos) {
    const n = this.bufSize;
    const i0 = Math.floor(pos);
    const frac = pos - i0;
    const a = buf[((i0 % n) + n) % n];
    const b = buf[(((i0 + 1) % n) + n) % n];
    return a + (b - a) * frac;
  }
  process(inputs, outputs, parameters) {
    const input = inputs[0], output = outputs[0];
    if (!input || input.length === 0) return true;
    const inL = input[0], inR = input[1] || input[0];
    const outL = output[0], outR = output[1] || output[0];
    const semisArr = parameters.pitchSemis;
    const grainLen = 2048;
    for (let i = 0; i < inL.length; i++) {
      this.ringL[this.writeIdx] = inL[i];
      this.ringR[this.writeIdx] = inR[i];
      const semis = semisArr.length > 1 ? semisArr[i] : semisArr[0];
      const target = Math.pow(2, semis / 12);
      this.smoothRatio += (target - this.smoothRatio) * 0.002;
      if (Math.abs(semis) < 0.01) {
        outL[i] = inL[i];
        if (outR !== outL) outR[i] = inR[i];
      } else {
        const readSpeed = this.smoothRatio - 1.0;
        this.grainPhase = (this.grainPhase + readSpeed / grainLen + 1.0) % 1.0;
        const p1 = this.grainPhase;
        const p2 = (this.grainPhase + 0.5) % 1.0;
        const w1 = 0.5 - 0.5 * Math.cos(2 * Math.PI * p1);
        const w2 = 0.5 - 0.5 * Math.cos(2 * Math.PI * p2);
        const pos1 = this.writeIdx - p1 * grainLen;
        const pos2 = this.writeIdx - p2 * grainLen;
        outL[i] = this.readAt(this.ringL, pos1) * w1 + this.readAt(this.ringL, pos2) * w2;
        if (outR !== outL) outR[i] = this.readAt(this.ringR, pos1) * w1 + this.readAt(this.ringR, pos2) * w2;
      }
      this.writeIdx = (this.writeIdx + 1) % this.bufSize;
    }
    return true;
  }
}

class CuePadGlitchProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'active', defaultValue: 0, minValue: 0, maxValue: 1 },
      { name: 'mode', defaultValue: 1, minValue: 1, maxValue: 3 },
      { name: 'sliceLen', defaultValue: 12000, minValue: 128, maxValue: 96000 },
      { name: 'mix', defaultValue: 0.85, minValue: 0, maxValue: 1 },
      { name: 'gateDepth', defaultValue: 0.92, minValue: 0, maxValue: 1 }
    ];
  }
  constructor() {
    super();
    this.bufSize = Math.floor(sampleRate * 2);
    this.ringL = new Float32Array(this.bufSize);
    this.ringR = new Float32Array(this.bufSize);
    this.write = 0;
    this.count = 0;
    this.wet = 0;
    this.wasOn = false;
    this.repStart = 0;
    this.repPos = 0;
    this.revBase = 0;
    this.revPhase = 0;
    this.gateEnv = 1;
  }
  readAt(buf, idx) {
    const n = this.bufSize;
    return buf[((idx % n) + n) % n];
  }
  process(inputs, outputs, parameters) {
    const input = inputs[0], output = outputs[0];
    if (!input || input.length === 0) return true;
    const inL = input[0], inR = input[1] || input[0];
    const outL = output[0], outR = output[1] || output[0];
    const actArr = parameters.active;
    const mode = Math.round(parameters.mode[0]);
    const mix = parameters.mix[0];
    const depth = parameters.gateDepth[0];
    for (let i = 0; i < inL.length; i++) {
      const xL = inL[i], xR = inR[i];
      this.ringL[this.write] = xL;
      this.ringR[this.write] = xR;
      const sliceLen = Math.max(128, Math.round(parameters.sliceLen.length > 1 ? parameters.sliceLen[i] : parameters.sliceLen[0]));
      const on = (actArr.length > 1 ? actArr[i] : actArr[0]) > 0.5;
      // activation ramp ~4 ms: fast enough to feel instant, no click
      const target = on ? mix : 0;
      this.wet += (target - this.wet) * 0.006;
      if (on && !this.wasOn) {
        this.repStart = this.write - sliceLen;
        this.repPos = 0;
        this.revPhase = 0;
        this.revBase = this.write - sliceLen;
      }
      this.wasOn = on;
      let wL = xL, wR = xR;
      if (mode === 1) {
        // BEAT REPEAT: loop the slice captured at activation
        const pos = this.repStart + this.repPos;
        wL = this.readAt(this.ringL, pos);
        wR = this.readAt(this.ringR, pos);
        // 32-sample crossfade at the loop seam to hide the click
        const fadeN = 32;
        if (this.repPos >= sliceLen - fadeN) {
          const f = (this.repPos - (sliceLen - fadeN)) / fadeN;
          wL = wL * (1 - f) + this.readAt(this.ringL, this.repStart) * f;
          wR = wR * (1 - f) + this.readAt(this.ringR, this.repStart) * f;
        }
        this.repPos = (this.repPos + 1) % sliceLen;
      } else if (mode === 2) {
        // REVERSE: play each completed slice backwards
        if (this.revPhase >= sliceLen) {
          this.revPhase = 0;
          this.revBase = this.write - sliceLen;
        }
        const pos = this.revBase + (sliceLen - 1 - this.revPhase);
        wL = this.readAt(this.ringL, pos);
        wR = this.readAt(this.ringR, pos);
        this.revPhase++;
      } else {
        // GATE: rhythmic chop, 50% duty, ~1 ms envelope smoothing
        const phase = this.count % sliceLen;
        const gTarget = phase < sliceLen * 0.5 ? 1 : 1 - depth;
        this.gateEnv += (gTarget - this.gateEnv) * 0.045;
        wL = xL * this.gateEnv;
        wR = xR * this.gateEnv;
      }
      outL[i] = xL * (1 - this.wet) + wL * this.wet;
      if (outR !== outL) outR[i] = xR * (1 - this.wet) + wR * this.wet;
      this.write = (this.write + 1) % this.bufSize;
      this.count++;
    }
    return true;
  }
}

class CuePadScratchProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'rate', defaultValue: 1, minValue: -4, maxValue: 4 },
      { name: 'playing', defaultValue: 0, minValue: 0, maxValue: 1 }
    ];
  }
  constructor() {
    super();
    this.left = null; this.right = null; this.len = 0;
    this.pos = 0;
    this.loopOn = false; this.loopStart = 0; this.loopEnd = 0;
    this.reportCounter = 0;
    this.port.onmessage = (e) => {
      const d = e.data || {};
      if (d.type === 'buffer') {
        this.left = d.left; this.right = d.right || d.left;
        this.len = this.left ? this.left.length : 0;
        this.pos = 0;
      } else if (d.type === 'seek') {
        this.pos = Math.max(0, Math.min(this.len - 1, d.pos || 0));
      } else if (d.type === 'loop') {
        this.loopOn = !!d.on; this.loopStart = d.start || 0; this.loopEnd = d.end || 0;
      }
    };
  }
  readAt(buf, pos) {
    const i0 = Math.floor(pos);
    const frac = pos - i0;
    const a = buf[Math.max(0, Math.min(this.len - 1, i0))];
    const b = buf[Math.max(0, Math.min(this.len - 1, i0 + 1))];
    return a + (b - a) * frac;
  }
  process(inputs, outputs, parameters) {
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const outL = output[0], outR = output[1] || output[0];
    const rateArr = parameters.rate;
    const playing = parameters.playing[0] > 0.5;
    for (let i = 0; i < outL.length; i++) {
      if (!playing || !this.left || this.len < 2) { outL[i] = 0; if (outR !== outL) outR[i] = 0; continue; }
      const rate = rateArr.length > 1 ? rateArr[i] : rateArr[0];
      outL[i] = this.readAt(this.left, this.pos);
      if (outR !== outL) outR[i] = this.readAt(this.right, this.pos);
      this.pos += rate;
      if (this.loopOn && this.loopEnd > this.loopStart + 16) {
        if (rate >= 0 && this.pos >= this.loopEnd) {
          this.pos = this.loopStart + (this.pos - this.loopEnd) % (this.loopEnd - this.loopStart);
        } else if (rate < 0 && this.pos < this.loopStart) {
          this.pos = this.loopEnd - (this.loopStart - this.pos) % (this.loopEnd - this.loopStart);
        }
      }
      if (this.pos >= this.len - 1) this.pos = this.len - 1;
      if (this.pos < 0) this.pos = 0;
    }
    this.reportCounter += outL.length;
    if (this.reportCounter >= 512) {
      this.reportCounter = 0;
      this.port.postMessage({ type: 'pos', pos: this.pos });
    }
    return true;
  }
}

registerProcessor('cuepad-crusher', CuePadCrusherProcessor);
registerProcessor('cuepad-pitch', CuePadPitchProcessor);
registerProcessor('cuepad-glitch', CuePadGlitchProcessor);
registerProcessor('cuepad-scratch', CuePadScratchProcessor);
`;

const _distCurveCache = new Map();
function makeDistortionCurve(amount) {
  // v2: 4096 points (was 256 -> audible stair-stepping on gentle drive),
  // normalised tanh soft-clip with loudness compensation, cached per
  // quantised amount (v1 re-allocated a curve on every parameter change).
  const key = Math.round((Number(amount) || 0) * 2);
  if (_distCurveCache.has(key)) return _distCurveCache.get(key);
  const n = 4096;
  const curve = new Float32Array(n);
  const amt = key / 2;
  if (amt <= 0) {
    for (let i = 0; i < n; i++) curve[i] = (i * 2) / n - 1;
  } else {
    const drive = 1 + amt * 0.09;              // 0..100 -> drive 1..10
    const norm = 1 / Math.tanh(drive);         // keep peak ~unity
    const comp = 1 / Math.sqrt(drive);         // loudness compensation
    for (let i = 0; i < n; i++) {
      const x = (i * 2) / n - 1;
      curve[i] = Math.tanh(drive * x) * norm * (0.35 + 0.65 * comp);
    }
  }
  if (_distCurveCache.size > 64) _distCurveCache.clear();
  _distCurveCache.set(key, curve);
  return curve;
}

function getReverbBuffer(sizeKey = 'medium', damping = 0.55, predelaySec = 0.02) {
  // v2 cache key includes damping/predelay buckets so slider moves don't
  // silently reuse a stale IR.
  const cacheKey = `${sizeKey}|${Math.round(damping * 10)}|${Math.round(predelaySec * 50)}`;
  if (reverbBufferCache.has(cacheKey)) return reverbBufferCache.get(cacheKey);
  const preset = REVERB_PRESETS[sizeKey] || REVERB_PRESETS.medium;
  const sr = audioCtx.sampleRate;
  const len = Math.floor(sr * preset.sec);
  const impulse = audioCtx.createBuffer(2, len, sr);
  const pre = Math.floor(sr * Math.min(0.25, Math.max(0, predelaySec)));
  // Early reflections: sparse taps in the first 80 ms (v1 had none, so the
  // tail sounded detached from the source / no sense of room size).
  const erTaps = [0.011, 0.019, 0.027, 0.038, 0.052, 0.067, 0.079];
  for (let ch = 0; ch < 2; ch++) {
    const data = impulse.getChannelData(ch);
    // Frequency-dependent decay: a one-pole lowpass whose coefficient opens
    // less as time passes -> highs die first, lows linger (real rooms).
    // v1 was raw white noise * envelope: unnaturally bright, metallic tail.
    let lp = 0;
    const damp = Math.min(0.95, Math.max(0.05, damping));
    const base = Math.max(0.12, 1.05 - damp * 0.8); // higher damping = darker overall
    for (let i = 0; i < len; i++) {
      if (i < pre) { data[i] = 0; continue; }
      const t = (i - pre) / Math.max(1, len - pre);
      // alpha (lowpass openness) starts bright and closes over time:
      // early ~0.5*base, late ~0.05*base -> highs decay faster than lows.
      const alpha = (0.05 + 0.45 * Math.pow(1 - t, 1.5)) * base;
      const white = Math.random() * 2 - 1;
      lp += alpha * (white - lp);
      data[i] = lp * Math.pow(1 - t, preset.decay) * 3.2;
    }
    for (let k = 0; k < erTaps.length; k++) {
      const idx = pre + Math.floor(sr * erTaps[k] * (ch === 0 ? 1 : 0.93));
      if (idx < len) data[idx] += (k % 2 === 0 ? 1 : -0.7) * 0.5 * Math.pow(0.72, k);
    }
    // Normalise peak to avoid clipping the convolver on dense material.
    let peak = 0; for (let i = 0; i < len; i++) peak = Math.max(peak, Math.abs(data[i]));
    if (peak > 0.89) { const g = 0.89 / peak; for (let i = 0; i < len; i++) data[i] *= g; }
  }
  reverbBufferCache.set(cacheKey, impulse);
  return impulse;
}

// ---------- Synthetic HRIR (for binaural 'hrir' mode) ----------
// No external dataset needed: Woodworth ITD + ILD + a short damped pinna
// comb. Buckets of 15 degrees keep regeneration cheap; buffers are cached.
// For higher fidelity, load a real SOFA/measured HRIR set later -- the
// convolver pair in the chain does not care where the buffer came from.
const _hrirCache = new Map();
function getHrirBuffer(azDeg, elDeg, headScale = 1.0, room = 0.25) {
  const azB = Math.round(azDeg / 15) * 15;
  const elB = Math.round(elDeg / 15) * 15;
  const key = `${azB}|${elB}|${headScale.toFixed(2)}|${Math.round(room * 10)}`;
  if (_hrirCache.has(key)) return _hrirCache.get(key);
  const sr = audioCtx.sampleRate;
  const len = Math.floor(sr * 0.024); // 24 ms HRIR
  const buf = audioCtx.createBuffer(2, len, sr);
  const az = azB * Math.PI / 180, el = elB * Math.PI / 180;
  const headR = 0.0875 * headScale;               // m
  // Woodworth: ITD = r/c * (theta + sin theta) for the far ear
  const itd = (headR / 343) * (Math.abs(az) + Math.sin(Math.abs(az))) * Math.cos(el);
  const itdSamp = Math.round(itd * sr);
  const ildDb = 12 * Math.sin(az) * Math.cos(el); // simple head-shadow ILD
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    const isRight = ch === 1;
    const far = (az > 0 && !isRight) || (az < 0 && isRight);
    const delay = far ? itdSamp : 0;
    const gainDb = far ? -Math.abs(ildDb) * 0.55 : Math.abs(ildDb) * 0.2;
    const g = Math.pow(10, gainDb / 20);
    // direct pulse smeared by a 6-tap lowpass (head/torso filtering),
    // plus 2 damped room reflections scaled by `room`.
    const taps = [1, 0.72, 0.48, 0.3, 0.17, 0.08];
    for (let k = 0; k < taps.length; k++) if (delay + k < len) d[delay + k] += g * taps[k] * (far ? 0.82 : 1);
    const r1 = delay + Math.floor(sr * 0.006), r2 = delay + Math.floor(sr * 0.013);
    if (r1 < len) d[r1] += g * 0.28 * room;
    if (r2 < len) d[r2] += g * 0.16 * room;
    // pinna notch approximation: small negative tap, elevation dependent
    const notch = delay + 3 + Math.round((30 - elB) / 20);
    if (notch < len) d[notch] -= g * 0.22;
  }
  if (_hrirCache.size > 96) _hrirCache.clear();
  _hrirCache.set(key, buf);
  return buf;
}
function getHrirMonoBuffer(ch, azDeg, elDeg, headScale = 1.0, room = 0.25) {
  // Per-ear mono copy of the synthetic HRIR, so the splitter -> convolver ->
  // merger routing stays strictly mono per ear (a stereo buffer on a
  // mono-fed convolver would leak the opposite ear's response back in).
  const stereo = getHrirBuffer(azDeg, elDeg, headScale, room);
  const key = `mono${ch}|${stereo.__hrirKey || ''}|${azDeg}|${elDeg}`;
  const mono = audioCtx.createBuffer(1, stereo.length, stereo.sampleRate);
  mono.copyToChannel(stereo.getChannelData(ch), 0);
  return mono;
}

function createFxChain(ctx, fxConfig) {
  const input = ctx.createGain();
  const wetEntry = ctx.createGain();
  const dryGain = ctx.createGain();
  const wetGain = ctx.createGain();
  const output = ctx.createGain();

  // v13: explicit channel topology. Until now this worked only by
  // accident of GainNode defaults (channelCount=2, mode 'max',
  // interpretation 'speakers'), which upmix a mono source to dual-mono
  // at the first gain. Explicit 2ch/speakers guarantees the intended
  // path: mono in -> dual-mono -> stereo FX blocks -> stereo out;
  // stereo in passes through unchanged; >2ch in is downmixed to stereo.
  for (const n of [input, output]) {
    n.channelCount = 2;
    n.channelCountMode = 'explicit';
    n.channelInterpretation = 'speakers';
  }

  // DC blocker at the wet entry: distortion/crusher can generate DC offset,
  // which eats headroom and thumps on bypass. 6 Hz highpass is inaudible.
  const dcBlock = ctx.createBiquadFilter();
  dcBlock.type = 'highpass'; dcBlock.frequency.value = 6; dcBlock.Q.value = 0.5;

  input.connect(dryGain);
  dryGain.connect(output);
  input.connect(wetEntry);
  wetEntry.connect(dcBlock);
  wetGain.connect(output);

  // --- EQ: v2 is 5-band (was 3). Low/High shelves + 3 peaking with Q. ---
  const eqLow = ctx.createBiquadFilter(); eqLow.type = 'lowshelf';
  const eqLowMid = ctx.createBiquadFilter(); eqLowMid.type = 'peaking';
  const eqMid = ctx.createBiquadFilter(); eqMid.type = 'peaking';
  const eqHighMid = ctx.createBiquadFilter(); eqHighMid.type = 'peaking';
  const eqHigh = ctx.createBiquadFilter(); eqHigh.type = 'highshelf';
  eqLow.connect(eqLowMid); eqLowMid.connect(eqMid);
  eqMid.connect(eqHighMid); eqHighMid.connect(eqHigh);

  // --- Comp: native detector + explicit makeup gain node (v1 had no makeup,
  // so heavy compression just sounded quieter, never louder/tighter). ---
  const comp = ctx.createDynamicsCompressor();
  const compMakeup = ctx.createGain();
  comp.connect(compMakeup);

  const dist = ctx.createWaveShaper();
  dist.oversample = '4x'; // v1: '2x'. 4x pushes aliasing products down ~12 dB+

  const crusherNode = workletLoaded ? new AudioWorkletNode(ctx, 'cuepad-crusher') : ctx.createGain();
  const pitchNode = workletLoaded ? new AudioWorkletNode(ctx, 'cuepad-pitch') : ctx.createGain();
  const formant = ctx.createBiquadFilter();
  formant.type = 'peaking';
  formant.Q.value = 2.0;
  pitchNode.connect(formant);

  // --- Space: delay with controllable feedback + damping filter in the loop
  // (v1: feedback fixed at 0.35, no damping -> repeats stayed harsh/bright
  // and could not be tuned or safely pushed). ---
  const spaceIn = ctx.createGain();
  const delayDry = ctx.createGain();
  const delay = ctx.createDelay(1.0);
  const delayFb = ctx.createGain(); delayFb.gain.value = 0.35;
  const delayDamp = ctx.createBiquadFilter();
  delayDamp.type = 'lowpass'; delayDamp.frequency.value = 6500; delayDamp.Q.value = 0.4;
  const delayWet = ctx.createGain();
  const delayOut = ctx.createGain();

  spaceIn.connect(delayDry);
  delayDry.connect(delayOut);
  spaceIn.connect(delay);
  delay.connect(delayDamp);
  delayDamp.connect(delayFb);
  delayFb.connect(delay);
  delay.connect(delayWet);
  delayWet.connect(delayOut);

  const reverbDry = ctx.createGain();
  const reverb = ctx.createConvolver();
  reverb.buffer = getReverbBuffer(fxConfig.reverbSize || 'medium', fxConfig.reverbDamping ?? 0.55, fxConfig.reverbPredelay ?? 0.02);
  const reverbWet = ctx.createGain();
  const spaceOut = ctx.createGain();

  delayOut.connect(reverbDry);
  reverbDry.connect(spaceOut);
  delayOut.connect(reverb);
  reverb.connect(reverbWet);
  reverbWet.connect(spaceOut);

  // --- Binaural block (new in v2) ---
  // in -> [plain | PannerNode(HRTF) | HRIR convolver pair | crossfeed] -> out
  // Only one path is at unity at a time (crossfaded in applyFxParamsToChain).
  const binIn = ctx.createGain();
  const binOut = ctx.createGain();
  const binPlain = ctx.createGain();
  binIn.connect(binPlain); binPlain.connect(binOut);

  const binPanner = ctx.createPanner();
  binPanner.panningModel = 'HRTF';
  binPanner.distanceModel = 'inverse';
  binPanner.refDistance = 1; binPanner.maxDistance = 10000; binPanner.rolloffFactor = 1;
  const binHrtfGain = ctx.createGain(); binHrtfGain.gain.value = 0;
  binIn.connect(binPanner); binPanner.connect(binHrtfGain); binHrtfGain.connect(binOut);

  const binSplit = ctx.createChannelSplitter(2);
  const binConvL = ctx.createConvolver();
  const binConvR = ctx.createConvolver();
  const binMerge = ctx.createChannelMerger(2);
  const binHrirGain = ctx.createGain(); binHrirGain.gain.value = 0;
  binIn.connect(binSplit);
  binSplit.connect(binConvL, 0); binSplit.connect(binConvR, 1);
  binConvL.connect(binMerge, 0, 0); binConvR.connect(binMerge, 0, 1);
  binMerge.connect(binHrirGain); binHrirGain.connect(binOut);
  binConvL.buffer = getHrirMonoBuffer(0, fxConfig.binAzimuth || 0, fxConfig.binElevation || 0, fxConfig.binHeadScale || 1, fxConfig.binRoom ?? 0.25);
  binConvR.buffer = getHrirMonoBuffer(1, fxConfig.binAzimuth || 0, fxConfig.binElevation || 0, fxConfig.binHeadScale || 1, fxConfig.binRoom ?? 0.25);

  // Crossfeed (Meier-style): each ear gets a low-passed, slightly delayed,
  // attenuated copy of the opposite channel. Makes headphone playback of
  // hard-panned material sound externalised instead of "inside the skull".
  const binCfSplit = ctx.createChannelSplitter(2);
  const binCfMerge = ctx.createChannelMerger(2);
  const cfDirectL = ctx.createGain(), cfDirectR = ctx.createGain();
  const cfCrossL = ctx.createGain(), cfCrossR = ctx.createGain();
  cfCrossL.gain.value = 0; cfCrossR.gain.value = 0;
  const cfLpL = ctx.createBiquadFilter(); cfLpL.type = 'lowpass'; cfLpL.frequency.value = 700;
  const cfLpR = ctx.createBiquadFilter(); cfLpR.type = 'lowpass'; cfLpR.frequency.value = 700;
  const cfDelayL = ctx.createDelay(0.002); cfDelayL.delayTime.value = 0.00024;
  const cfDelayR = ctx.createDelay(0.002); cfDelayR.delayTime.value = 0.00024;
  const binCfGain = ctx.createGain(); binCfGain.gain.value = 0;
  binIn.connect(binCfSplit);
  binCfSplit.connect(cfDirectL, 0); cfDirectL.connect(binCfMerge, 0, 0);
  binCfSplit.connect(cfDirectR, 1); cfDirectR.connect(binCfMerge, 0, 1);
  binCfSplit.connect(cfLpR, 1); cfLpR.connect(cfDelayR); cfDelayR.connect(cfCrossL); cfCrossL.connect(binCfMerge, 0, 0);
  binCfSplit.connect(cfLpL, 0); cfLpL.connect(cfDelayL); cfDelayL.connect(cfCrossR); cfCrossR.connect(binCfMerge, 0, 1);
  binCfMerge.connect(binCfGain); binCfGain.connect(binOut);

  // Per-block bypass wrappers (v13): wrapIn/wrapOut gains with a dry path
  // around the processor and a wet path through it. applyFxParamsToChain
  // crossfades dry/wet per enable flag (click-free), and
  // reconnectFxOrder only ever rewires wrapOut -> next wrapIn, so bypass
  // and reordering compose. The processor stays fed while bypassed
  // (state/tails stay warm); only its output is faded out. Binaural
  // keeps its internal binEnabled bypass, so its wrapper stays
  // wet=1/dry=0 permanently.
  const wrapBlock = (procIn, procOut) => {
    const wrapIn = ctx.createGain();
    const wrapOut = ctx.createGain();
    const dry = ctx.createGain(); dry.gain.value = 0;
    const wet = ctx.createGain(); wet.gain.value = 1;
    wrapIn.connect(dry); dry.connect(wrapOut);
    wrapIn.connect(procIn);
    procOut.connect(wet); wet.connect(wrapOut);
    return { in: wrapIn, out: wrapOut, dry, wet, procIn, procOut };
  };
  const blocks = {
    eq: wrapBlock(eqLow, eqHigh),
    comp: wrapBlock(comp, compMakeup),
    dist: wrapBlock(dist, dist),
    crusher: wrapBlock(crusherNode, crusherNode),
    pitch: wrapBlock(pitchNode, formant),
    space: wrapBlock(spaceIn, spaceOut),
    binaural: wrapBlock(binIn, binOut)
  };

  const chain = {
    input, wetEntry, dryGain, wetGain, output, dcBlock,
    blocks, eqLow, eqLowMid, eqMid, eqHighMid, eqHigh, comp, compMakeup, dist,
    crusherNode, pitchNode, formant,
    delay, delayDry, delayWet, delayFb, delayDamp,
    reverb, reverbDry, reverbWet,
    binPanner, binPlain, binHrtfGain, binHrirGain, binCfGain, cfCrossL, cfCrossR, binConvL, binConvR,
    _binAzApplied: null,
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
  try { chain.dcBlock.disconnect(); } catch {}
  Object.values(chain.blocks).forEach((b) => {
    try { b.out.disconnect(); } catch {}
  });

  const list = (Array.isArray(order) && order.length)
    ? order.filter((k) => chain.blocks[k])
    : DEFAULT_FX_ORDER;

  let prevOut = chain.dcBlock;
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
  const T = 0.03; // unified smoothing time-constant (v1 mixed 0.015/0.02 and
                  // setValueAtTime for worklets -> zipper noise on drags)

  chain.dryGain.gain.setTargetAtTime(fx.enabled ? 0 : 1, now, 0.015);
  chain.wetGain.gain.setTargetAtTime(fx.enabled ? 1 : 0, now, 0.015);

  // Per-block bypass crossfades (v13)
  for (const key of Object.keys(FX_BLOCK_FLAGS)) {
    const blk = chain.blocks[key];
    if (!blk || !blk.dry) continue;
    const on = fx[FX_BLOCK_FLAGS[key]] !== false;
    blk.wet.gain.setTargetAtTime(on ? 1 : 0, now, T);
    blk.dry.gain.setTargetAtTime(on ? 0 : 1, now, T);
  }

  // EQ (5-band)
  chain.eqLow.frequency.setTargetAtTime(fx.eqLowFreq, now, T);
  chain.eqLow.gain.setTargetAtTime(fx.eqLow, now, T);
  chain.eqLowMid.frequency.setTargetAtTime(fx.eqLowMidFreq ?? 400, now, T);
  chain.eqLowMid.gain.setTargetAtTime(fx.eqLowMid ?? 0, now, T);
  chain.eqLowMid.Q.setTargetAtTime(fx.eqLowMidQ ?? 0.9, now, T);
  chain.eqMid.frequency.setTargetAtTime(fx.eqMidFreq, now, T);
  chain.eqMid.gain.setTargetAtTime(fx.eqMid, now, T);
  chain.eqMid.Q.setTargetAtTime(fx.eqMidQ ?? 1.0, now, T);
  chain.eqHighMid.frequency.setTargetAtTime(fx.eqHighMidFreq ?? 2500, now, T);
  chain.eqHighMid.gain.setTargetAtTime(fx.eqHighMid ?? 0, now, T);
  chain.eqHighMid.Q.setTargetAtTime(fx.eqHighMidQ ?? 0.9, now, T);
  chain.eqHigh.frequency.setTargetAtTime(fx.eqHighFreq, now, T);
  chain.eqHigh.gain.setTargetAtTime(fx.eqHigh, now, T);

  // Comp (full controls + makeup in dB -> linear)
  chain.comp.threshold.setTargetAtTime(fx.compThresh, now, T);
  chain.comp.knee.setTargetAtTime(fx.compKnee ?? 18, now, T);
  chain.comp.ratio.setTargetAtTime(fx.compRatio, now, T);
  chain.comp.attack.setTargetAtTime(fx.compAttack ?? 0.01, now, T);
  chain.comp.release.setTargetAtTime(fx.compRelease ?? 0.24, now, T);
  chain.compMakeup.gain.setTargetAtTime(Math.pow(10, (fx.compMakeup ?? 0) / 20), now, T);

  chain.dist.curve = makeDistortionCurve(fx.dist);

  const fFreq = Math.max(220, Math.min(5500, 1200 * Math.pow(2, fx.formant / 28)));
  chain.formant.frequency.setTargetAtTime(fFreq, now, T);
  chain.formant.gain.setTargetAtTime(fx.formant === 0 ? 0 : Math.min(12, Math.abs(fx.formant) * 0.24), now, T);

  if (workletLoaded) {
    // setTargetAtTime (smoothed) instead of v1's setValueAtTime (steppy)
    if (chain.crusherNode.parameters) {
      chain.crusherNode.parameters.get('bitDepth').setTargetAtTime(fx.bitDepth, now, T);
      chain.crusherNode.parameters.get('downsample').setTargetAtTime(fx.bitRate, now, T);
    }
    if (chain.pitchNode.parameters) {
      chain.pitchNode.parameters.get('pitchSemis').setTargetAtTime(fx.pitch, now, T);
    }
  }

  // Delay (feedback + damping now controllable, clamped for stability)
  const dMix = fx.delayEnabled === false ? 0 : Math.max(0, Math.min(1, fx.delayMix));
  chain.delay.delayTime.setTargetAtTime(fx.delayTime, now, T);
  chain.delayDry.gain.setTargetAtTime(1 - dMix, now, T);
  chain.delayWet.gain.setTargetAtTime(dMix, now, T);
  chain.delayFb.gain.setTargetAtTime(Math.min(0.85, Math.max(0, fx.delayFeedback ?? 0.35)), now, T);
  chain.delayDamp.frequency.setTargetAtTime(fx.delayDamping ?? 6500, now, T);

  // Reverb (IR regenerated only when size/damping/predelay bucket changes)
  const targetRevBuf = getReverbBuffer(fx.reverbSize || 'medium', fx.reverbDamping ?? 0.55, fx.reverbPredelay ?? 0.02);
  if (chain.reverb.buffer !== targetRevBuf) {
    chain.reverb.buffer = targetRevBuf;
  }
  const rMix = fx.reverbEnabled === false ? 0 : Math.max(0, Math.min(1, fx.reverbMix));
  chain.reverbDry.gain.setTargetAtTime(1 - rMix, now, T);
  chain.reverbWet.gain.setTargetAtTime(rMix, now, T);

  // --- Binaural ---
  const binOn = fx.enabled && (fx.binEnabled ?? true) && fx.binMode !== 'off';
  const mode = binOn ? fx.binMode : 'off';
  chain.binPlain.gain.setTargetAtTime(mode === 'off' ? 1 : 0, now, T);
  chain.binHrtfGain.gain.setTargetAtTime(mode === 'hrtf' ? 1 : 0, now, T);
  chain.binHrirGain.gain.setTargetAtTime(mode === 'hrir' ? 1 : 0, now, T);
  chain.binCfGain.gain.setTargetAtTime(mode === 'crossfeed' ? 1 : 0, now, T);
  if (chain.cfCrossL) {
    const cf = Math.max(0, Math.min(1, fx.binCrossfeed ?? 0.35)) * 0.6;
    chain.cfCrossL.gain.setTargetAtTime(cf, now, T);
    chain.cfCrossR.gain.setTargetAtTime(cf, now, T);
  }
  // Position -> Web Audio listener-relative coordinates (front = -Z, right = +X)
  let az = fx.binAzimuth || 0;
  if ((fx.binOrbit || 0) !== 0 && fx._binOrbitBase !== undefined) az = fx._binOrbitAz ?? az;
  const azR = az * Math.PI / 180;
  const elR = (fx.binElevation || 0) * Math.PI / 180;
  const dist = Math.max(0.25, Math.min(8, fx.binDistance ?? 1.2));
  const px = Math.sin(azR) * Math.cos(elR) * dist;
  const py = Math.sin(elR) * dist;
  const pz = -Math.cos(azR) * Math.cos(elR) * dist;
  if (chain.binPanner.positionX) {
    chain.binPanner.positionX.setTargetAtTime(px, now, T);
    chain.binPanner.positionY.setTargetAtTime(py, now, T);
    chain.binPanner.positionZ.setTargetAtTime(pz, now, T);
  } else if (chain.binPanner.setPosition) {
    chain.binPanner.setPosition(px, py, pz);
  }
  // HRIR convolvers: swap buffers only when the 15-degree bucket changes
  const bucket = `${Math.round(az / 15)}|${Math.round((fx.binElevation || 0) / 15)}|${(fx.binHeadScale || 1).toFixed(2)}|${Math.round((fx.binRoom ?? 0.25) * 10)}`;
  if (mode === 'hrir' && chain._binBucket !== bucket) {
    chain._binBucket = bucket;
    chain.binConvL.buffer = getHrirMonoBuffer(0, az, fx.binElevation || 0, fx.binHeadScale || 1, fx.binRoom ?? 0.25);
    chain.binConvR.buffer = getHrirMonoBuffer(1, az, fx.binElevation || 0, fx.binHeadScale || 1, fx.binRoom ?? 0.25);
  }
}

// Auto-orbit driver: advances binAzimuth for the mic chain and live voices
// while binOrbit != 0. Runs only while at least one chain needs it.
let _orbitTimer = null;
function refreshOrbitTimer() {
  const needs = [];
  if (state.micFx && state.micFx.enabled && (state.micFx.binOrbit || 0) !== 0) needs.push(state.micFx);
  for (const v of activeVoices.values()) { const f = v && v.padFxRef; if (f && f.enabled && (f.binOrbit || 0) !== 0) needs.push(f); }
  if (needs.length && !_orbitTimer) {
    let last = performance.now();
    _orbitTimer = setInterval(() => {
      const t = performance.now(); const dt = (t - last) / 1000; last = t;
      const step = (fx) => { fx._binOrbitAz = ((fx._binOrbitAz ?? fx.binAzimuth ?? 0) + (fx.binOrbit || 0) * dt + 540) % 360 - 180; };
      if (state.micFx && (state.micFx.binOrbit || 0) !== 0) { step(state.micFx); if (micFxChain) applyFxParamsToChain(micFxChain, state.micFx); }
      for (const v of activeVoices.values()) { const f = v && v.padFxRef; if (f && (f.binOrbit || 0) !== 0) { step(f); if (v.fxChain) applyFxParamsToChain(v.fxChain, f); } }
    }, 90);
  } else if (!needs.length && _orbitTimer) {
    clearInterval(_orbitTimer); _orbitTimer = null;
  }
}

// ---------- Acceleration capability report (GPU / NPU) ----------
// Honest browser reality (2026): AudioWorkletGlobalScope has no GPU/NPU
// access, so the *realtime* chain cannot run on GPU/NPU in a browser.
// What CAN use them:
//   - WebGPU: offline/bounce rendering, IR & HRIR pre-computation, FFT work
//   - WebNN (navigator.ml) / ONNX Runtime Web 'webnn' EP: neural models
//     (denoise, neural amp/reverb) -- inference, typically offline or
//     chunked, not per-128-sample realtime.
// This function only *detects and reports*; it never fakes acceleration.
function detectAccelCapabilities() {
  // NOTE (v9 fix): never read `AudioContext.prototype.audioWorklet`.
  // On secure contexts (https AND file://) `audioWorklet` is a WebIDL
  // getter on BaseAudioContext.prototype; reading it through the
  // prototype object throws "TypeError: Illegal invocation", which used
  // to kill init() midway (see README v9). Probe an instance if we have
  // one, otherwise fall back to the AudioWorkletNode global, and wrap
  // the whole probe so capability *reporting* can never break the app.
  let workletOk = false;
  try { workletOk = audioCtx ? !!audioCtx.audioWorklet : (typeof AudioWorkletNode !== 'undefined'); } catch { workletOk = false; }
  const caps = {
    webgpu: (() => { try { return !!navigator.gpu; } catch { return false; } })(),
    webnn: (() => { try { return !!(navigator.ml && navigator.ml.createContext); } catch { return false; } })(),
    wasmSimd: (() => { try { return WebAssembly.validate(new Uint8Array([0,97,115,109,1,0,0,0,1,5,1,96,0,1,123,3,2,1,0,10,10,1,8,0,65,0,253,15,26,11])); } catch { return false; } })(),
    audioWorklet: workletOk,
    sampleRate: audioCtx ? audioCtx.sampleRate : null,
    baseLatency: audioCtx ? (audioCtx.baseLatency ?? null) : null,
    outputLatency: audioCtx ? (audioCtx.outputLatency ?? null) : null
  };
  caps.summary = [
    caps.webgpu ? 'WebGPU: 利用可（オフライン/IR計算）' : 'WebGPU: 未対応',
    caps.webnn ? 'WebNN/NPU: 利用可（推論系のみ）' : 'WebNN/NPU: 未対応',
    caps.wasmSimd ? 'WASM SIMD: 利用可' : 'WASM SIMD: 未対応',
    'リアルタイムFX: AudioWorklet (CPU) が現行ブラウザの上限'
  ].join(' / ');
  return caps;
}

// v9: ensureAudio() must never reject. Many UI handlers do
// `await ensureAudio(); <open modal / toggle state>` — a rejection used
// to silently swallow the UI action. Failures are logged and the UI
// continues (audio features degrade, buttons/modals keep working).
let audioInitError = null;
async function ensureAudio() {
  try {
    await ensureAudioInner();
  } catch (e) {
    audioInitError = e;
    console.warn('ensureAudio failed (UI continues without full audio):', e);
  }
}

async function ensureAudioInner() {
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

    // v2 master limiter: v1 had no ceiling at all -- stacked pads + makeup
    // gain + reverb could clip the destination hard. Brickwall-ish settings.
    masterLimiter = audioCtx.createDynamicsCompressor();
    masterLimiter.threshold.value = -3;
    masterLimiter.knee.value = 0;
    masterLimiter.ratio.value = 20;
    masterLimiter.attack.value = 0.002;
    masterLimiter.release.value = 0.24;
    djNodes = createDjChain(audioCtx);
    samplerBus.connect(samplerMasterGain);
    samplerMasterGain.connect(djNodes.input);
    djNodes.output.connect(masterLimiter);
    masterLimiter.connect(localMonitorGain);
    masterLimiter.connect(broadcastBus);

    rtcRemoteGain.connect(localMonitorGain);
    localMonitorGain.connect(audioCtx.destination);
    broadcastBus.connect(rtcStreamDest);

    micFxChain = createFxChain(audioCtx, state.micFx);
    djMicNodes = createDjChain(audioCtx);
    micFxChain.output.connect(djMicNodes.input);
    djMicNodes.output.connect(broadcastBus);
    deckBus1 = audioCtx.createGain();
    deckBus2 = audioCtx.createGain();
    deckBus1.connect(samplerMasterGain);
    deckBus2.connect(samplerMasterGain);
    deckEngines[1] = createDeckEngine(1, deckBus1);
    deckEngines[2] = createDeckEngine(2, deckBus2);
    startDeckWatch();
    djBeatAnchor = audioCtx.currentTime;
    applyDjParams();
    applyCommGains();
  }
  if (audioCtx && audioCtx.state === 'suspended') {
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
    padFxRef: pad.fx,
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
// v14: mic channel selection (L only / stereo / R only), replacing the
// v13 mono downmix. Devices differ in how they present: a plain mono mic,
// a stereo interface with signal only on L (or only on R), or a true
// stereo mic/line input. The router picks the wanted channel(s) and
// always delivers stereo (dual-mono for L/R) to micGain -> FX chain.
function normalizeMicChannel(v) {
  return ['L', 'stereo', 'R'].includes(v) ? v : 'L';
}

function buildMicChannelRouter(ctx, initialMode = 'L') {
  const input = ctx.createGain();
  // 'clamped-max' keeps a mono input mono (a default GainNode would
  // upmix it to dual-mono, and then the splitter's R output would carry
  // signal, so 'R' could never be silent for a mono device).
  input.channelCount = 2;
  input.channelCountMode = 'clamped-max';
  input.channelInterpretation = 'speakers';
  const output = ctx.createGain();
  output.channelCount = 2;
  output.channelCountMode = 'explicit';
  output.channelInterpretation = 'speakers';

  const splitter = ctx.createChannelSplitter(2);
  const gainL = ctx.createGain();
  const gainR = ctx.createGain();
  const gainS = ctx.createGain();
  input.connect(splitter);
  splitter.connect(gainL, 0);
  splitter.connect(gainR, 1);
  input.connect(gainS);
  // gainL/gainR carry 1ch; the explicit-stereo output upmixes them to
  // dual-mono at full level (no -6dB downmix loss like v13).
  gainL.connect(output);
  gainR.connect(output);
  gainS.connect(output);

  const gains = { L: gainL, stereo: gainS, R: gainR };
  function setMode(mode, immediate = false) {
    const m = normalizeMicChannel(mode);
    for (const [key, g] of Object.entries(gains)) {
      const target = key === m ? 1 : 0;
      if (immediate) {
        g.gain.value = target;
      } else {
        g.gain.setTargetAtTime(target, ctx.currentTime, 0.02);
      }
    }
  }
  setMode(initialMode, true);

  return {
    input,
    output,
    setMode,
    dispose() {
      for (const n of [input, splitter, gainL, gainR, gainS, output]) {
        try { n.disconnect(); } catch {}
      }
    }
  };
}

function syncMicChannelUi() {
  const m = normalizeMicChannel(state.micChannel);
  document.querySelectorAll('.mic-seg-btn').forEach((b) => {
    b.classList.toggle('on', b.dataset.micCh === m);
  });
}

function setMicChannel(mode) {
  state.micChannel = normalizeMicChannel(mode);
  syncMicChannelUi();
  if (micChannelRouter) micChannelRouter.setMode(state.micChannel);
  saveMeta();
}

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
      // v14: channel selection router (L / stereo / R) in front of
      // micGain; replaces the v13 mono downmix. micGain itself is
      // explicit stereo so the selected signal reaches the FX chain
      // as stereo (dual-mono for L/R) at full level.
      micChannelRouter = buildMicChannelRouter(audioCtx, normalizeMicChannel(state.micChannel));
      micGain = audioCtx.createGain();
      micGain.channelCount = 2;
      micGain.channelCountMode = 'explicit';
      micGain.channelInterpretation = 'speakers';
      micMonitorGain = audioCtx.createGain();

      micGain.gain.value = state.micVol;
      micMonitorGain.gain.value = state.micMonitor ? 1 : 0;

      micSource.connect(micChannelRouter.input);
      micChannelRouter.output.connect(micGain);
      micGain.connect(micFxChain.input);
      // mic -> per-pad FX -> DJ FX (filter/glitch/delay) -> broadcast/monitor
      if (djMicNodes) djMicNodes.output.connect(micMonitorGain);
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
    if (micChannelRouter) { micChannelRouter.dispose(); micChannelRouter = null; }
    if (micGain) micGain.disconnect();
    if (djMicNodes && micMonitorGain) {
      try { djMicNodes.output.disconnect(micMonitorGain); } catch {}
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
        pInfo.mediaEl.volume = Math.max(0, Math.min(1, effectiveComm * (pInfo.peerVol ?? 1)));
      }
    });
  }

  if (!audioCtx) return;
  const now = audioCtx.currentTime;
  if (broadcastBus) broadcastBus.gain.setTargetAtTime(effectiveComm, now, 0.015);
  if (rtcRemoteGain) rtcRemoteGain.gain.setTargetAtTime(isAppleMobile ? 0 : effectiveComm, now, 0.015);
  if (samplerBus) samplerBus.gain.setTargetAtTime(state.commSolo ? 0 : 1, now, 0.015);
}

// Comm mixer (v13): per-peer receive volume, shown only when 2+ peers are
// sending audio to us (1:1 keeps just the master COMM fader). Driven off
// the peers Map, so it is signaling-agnostic: broker rooms, manual 1:1,
// and any future multi-peer manual mode all share it.
let _commMixerSig = '';
function commPeerLabel(id, pInfo) {
  const modeTxt = pInfo.mode === 'send' ? '送信のみ' : (pInfo.mode === 'recv' ? '受信のみ' : '送受信');
  const name = id === 'manual_peer' ? '手動接続の相手' : `相手 (${String(id).slice(3, 7)})`;
  return `${name} · ${modeTxt}`;
}
function renderCommMixer() {
  const block = $('comm-mixer-block');
  const list = $('comm-mixer-list');
  if (!block || !list) return;
  const receiving = [...peers.entries()].filter(([, p]) => p && p.mode !== 'recv');
  const show = receiving.length >= 2;
  block.classList.toggle('hidden', !show);
  if (!show) { _commMixerSig = ''; list.innerHTML = ''; return; }
  // Rebuild only when the peer set changes, so an in-progress fader drag
  // is not destroyed by unrelated status updates.
  const sig = receiving.map(([id]) => id).join('|');
  if (sig === _commMixerSig && list.children.length === receiving.length) return;
  _commMixerSig = sig;
  list.innerHTML = '';
  receiving.forEach(([id, pInfo]) => {
    if (pInfo.peerVol === undefined) pInfo.peerVol = 1;
    const row = uiDoc().createElement('div');
    row.className = 'comm-mixer-row';
    const lab = uiDoc().createElement('span');
    lab.className = 'comm-mixer-lab';
    lab.textContent = commPeerLabel(id, pInfo);
    const fader = uiDoc().createElement('input');
    fader.type = 'range'; fader.min = '0'; fader.max = '1.5'; fader.step = '0.01';
    fader.value = String(pInfo.peerVol);
    fader.dataset.peerId = id;
    const val = uiDoc().createElement('span');
    val.className = 'comm-mixer-val';
    val.textContent = `${Math.round(pInfo.peerVol * 100)}%`;
    fader.oninput = (e) => {
      const v = parseFloat(e.target.value);
      pInfo.peerVol = v;
      val.textContent = `${Math.round(v * 100)}%`;
      if (pInfo.peerGain && audioCtx) {
        pInfo.peerGain.gain.setTargetAtTime(v, audioCtx.currentTime, 0.015);
      }
      if (isAppleMobile) applyCommGains();
    };
    row.appendChild(lab); row.appendChild(fader); row.appendChild(val);
    list.appendChild(row);
  });
}

function boostOpusSdp(sdp, lowLatency = false) {
  let out = sdp.replace(
    /a=fmtp:(\d+) (.+)/g,
    (m, pt, params) => {
      if (!params.includes('minptime')) return m;
      let p = `${params};stereo=1;sprop-stereo=1;maxaveragebitrate=128000`;
      if (lowLatency) {
        // 10ms packetisation, no in-band FEC / DTX (both add delay)
        p = p.replace(/minptime=\d+/, 'minptime=10');
        if (!p.includes('maxptime=')) p += ';maxptime=10';
        p += ';useinbandfec=0;usedtx=0';
      }
      return `a=fmtp:${pt} ${p}`;
    }
  );
  if (lowLatency) {
    out = out.replace(/(m=audio [^\r\n]+)(\r\n)/, (m, line, eol) => `${line}${eol}a=ptime:10${eol}`);
  }
  return out;
}
// Low-latency mode: pin the receiver jitter buffer to the minimum
// (jitterBufferTarget / legacy playoutDelayHint). null restores the
// browser default. Applies live to existing receivers.
function applyLowLatencyToReceivers(pc) {
  if (!pc) return;
  const on = state.lowLatencyComm === true;
  try {
    pc.getReceivers().forEach((r) => {
      try { r.jitterBufferTarget = on ? 0 : null; } catch {}
      try { r.playoutDelayHint = on ? 0 : null; } catch {}
    });
  } catch {}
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
  if (pInfo.peerGain) {
    try { pInfo.peerGain.disconnect(); } catch {}
    pInfo.peerGain = null;
  }
  if (pInfo.mediaEl) pInfo.mediaEl.srcObject = null;
  if (pInfo.tileEl) pInfo.tileEl.remove();
  if (pInfo.pc) {
    try { pInfo.pc.close(); } catch {}
  }
  peers.delete(remotePeerId);
  renderVideoStage();
  renderCommMixer();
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
  renderCommMixer();
}

function setRtcStatusAll(text, stateOverride = null) {
  if ($('rtc-status')) $('rtc-status').textContent = `状態: ${text}`;
  updateCommVisuals(stateOverride || text);
}

function disconnectRtc(keepStatusText = null) {
  try { stopManualScan(); } catch {}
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

function createPeerForRemote(remotePeerId, remoteMode, iceServersOverride) {
  cleanupPeer(remotePeerId);

  const pc = new RTCPeerConnection({
    iceServers: iceServersOverride || [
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
    peerGain: null,
    peerVol: 1,
    tileEl: null,
    mediaEl: null
  };
  peers.set(remotePeerId, pInfo);
  renderCommMixer();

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
    applyLowLatencyToReceivers(pc);

    if (ev.track.kind === 'audio' && !isAppleMobile) {
      if (pInfo.audioSrc) { try { pInfo.audioSrc.disconnect(); } catch {} }
      const audioOnlyStream = new MediaStream([ev.track]);
      pInfo.audioSrc = audioCtx.createMediaStreamSource(audioOnlyStream);
      // Per-peer gain for the comm mixer (v13). Master comm volume/mute
      // stays downstream on rtcRemoteGain.
      if (!pInfo.peerGain) {
        pInfo.peerGain = audioCtx.createGain();
        pInfo.peerGain.gain.value = pInfo.peerVol ?? 1;
      }
      pInfo.audioSrc.connect(pInfo.peerGain);
      pInfo.peerGain.connect(rtcRemoteGain);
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
            let sdp = boostOpusSdp(offer.sdp, state.lowLatencyComm === true);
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
          let sdp = boostOpusSdp(answer.sdp, state.lowLatencyComm === true);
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

// ===== Serverless manual signaling (QR / text) =====
// For LANs where no external broker/STUN is reachable (e.g. school LANs).
// Non-trickle: the full SDP (with host candidates only, iceServers: [])
// is exchanged as one compressed blob, shown as a QR code and as text.
// Flow: A creates an offer blob -> B pastes it and gets an answer blob ->
// A pastes the answer. After that the existing WebRTC media path runs
// peer-to-peer inside the LAN; no server is involved at any point.
const MANUAL_PEER_ID = 'manual_peer';

function b64urlEncode(bytes) {
  let bin = '';
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlDecode(text) {
  const b64 = String(text).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
async function encodeSignalPayload(obj) {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  try {
    if (typeof CompressionStream === 'function') {
      const buf = await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer();
      return 'CPZ1.' + b64urlEncode(new Uint8Array(buf));
    }
  } catch {}
  return 'CPJ1.' + b64urlEncode(bytes);
}
async function decodeSignalPayload(text) {
  const t = String(text || '').trim();
  if (t.startsWith('{')) return JSON.parse(t);
  const dot = t.indexOf('.');
  if (dot < 0) throw new Error('bad format');
  const tag = t.slice(0, dot);
  const bytes = b64urlDecode(t.slice(dot + 1));
  let raw;
  if (tag === 'CPZ1') {
    if (typeof DecompressionStream !== 'function') throw new Error('no DecompressionStream');
    raw = await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer();
  } else if (tag === 'CPJ1') {
    raw = bytes;
  } else {
    throw new Error('unknown tag');
  }
  const obj = JSON.parse(new TextDecoder().decode(raw));
  if (!obj || obj.v !== 1 || !obj.sdp || typeof obj.sdp.sdp !== 'string') throw new Error('bad payload');
  return obj;
}
function waitIceComplete(pc, timeoutMs = 4500) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => { pc.removeEventListener('icegatheringstatechange', onCh); resolve(); };
    const onCh = () => { if (pc.iceGatheringState === 'complete') done(); };
    pc.addEventListener('icegatheringstatechange', onCh);
    setTimeout(done, timeoutMs);
  });
}
function renderManualQr(text) {
  const canvas = $('manual-qr');
  if (!canvas) return false;
  try {
    if (typeof qrcode !== 'function') throw new Error('no qr lib');
    const qr = qrcode(0, 'L');
    qr.addData(text, 'Byte');
    qr.make();
    const n = qr.getModuleCount();
    const scale = Math.max(2, Math.floor(600 / n));
    const pad = scale * 3;
    canvas.width = n * scale + pad * 2;
    canvas.height = canvas.width;
    const g = canvas.getContext('2d');
    g.fillStyle = '#ffffff';
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.fillStyle = '#000000';
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
      if (qr.isDark(r, c)) g.fillRect(pad + c * scale, pad + r * scale, scale, scale);
    }
    canvas.classList.remove('hidden');
    return true;
  } catch {
    canvas.classList.add('hidden');
    return false;
  }
}
function showManualOutput(text) {
  const out = $('manual-out');
  if (out) out.value = text;
  const qrOk = renderManualQr(text);
  const note = $('manual-qr-note');
  if (note) note.textContent = qrOk ? '' : '（情報量が多いためQRは表示できません。テキストをコピーして渡してください）';
}
async function manualSetupContext() {
  const role = $('rtc-role-select').value;
  const mode = $('rtc-mode-select').value;
  const videoSource = $('rtc-video-source').value;
  const videoQuality = $('rtc-video-quality').value;
  const preferH265 = $('rtc-prefer-h265').checked;
  await ensureAudio();
  disconnectRtc('手動接続を準備中...');
  currentRtcRole = role;
  currentCommMode = mode;
  currentRoomCode = '手動接続';
  state.lastRtcRole = role;
  state.lastCommMode = mode;
  state.lastVideoSource = videoSource;
  state.lastVideoQuality = videoQuality;
  state.preferH265 = preferH265;
  saveMeta();
  if (videoSource !== 'none' && mode !== 'recv') {
    try {
      setRtcStatusAll('カメラ / 画面を取得中...');
      await startLocalVideo(videoSource, videoQuality);
    } catch (err) {
      uiAlert('映像の取得に失敗しました: ' + err.message);
      throw err;
    }
  }
  return { role, mode, preferH265 };
}
async function createManualOffer() {
  const { preferH265 } = await manualSetupContext();
  const pInfo = createPeerForRemote(MANUAL_PEER_ID, 'duplex', []);
  const offer = await pInfo.pc.createOffer();
  let sdp = boostOpusSdp(offer.sdp, state.lowLatencyComm === true);
  sdp = boostVideoCodecSdp(sdp, preferH265);
  await pInfo.pc.setLocalDescription({ type: 'offer', sdp });
  await waitIceComplete(pInfo.pc);
  const text = await encodeSignalPayload({ v: 1, kind: 'offer', mode: currentCommMode, sdp: pInfo.pc.localDescription });
  showManualOutput(text);
  setRtcStatusAll('接続情報を発行しました。QRかテキストを相手に渡し、返ってきた応答情報を下の欄に貼ってください');
}
async function applyManualInput() {
  const inEl = $('manual-in');
  const text = inEl ? inEl.value : '';
  if (!text.trim()) return uiAlert('相手から受け取った情報を貼り付けてください');
  let payload;
  try {
    payload = await decodeSignalPayload(text);
  } catch {
    return uiAlert('読み取れませんでした。接続情報のテキスト全体を、そのまま貼り付けてください');
  }
  if (payload.kind === 'offer') {
    const myMode = $('rtc-mode-select').value;
    if (!shouldConnectPair(myMode, payload.mode)) {
      return uiAlert('送受信モードの組み合わせが合わないため接続できません（送信のみ同士／受信のみ同士は接続しません）');
    }
    const { preferH265 } = await manualSetupContext();
    const pInfo = createPeerForRemote(MANUAL_PEER_ID, payload.mode, []);
    await pInfo.pc.setRemoteDescription(payload.sdp);
    const answer = await pInfo.pc.createAnswer();
    let sdp = boostOpusSdp(answer.sdp, state.lowLatencyComm === true);
    sdp = boostVideoCodecSdp(sdp, preferH265);
    await pInfo.pc.setLocalDescription({ type: 'answer', sdp });
    await waitIceComplete(pInfo.pc);
    const outText = await encodeSignalPayload({ v: 1, kind: 'answer', mode: currentCommMode, sdp: pInfo.pc.localDescription });
    showManualOutput(outText);
    setRtcStatusAll('応答情報を作成しました。QRかテキストを相手に渡してください（相手が適用すると接続が始まります）');
  } else if (payload.kind === 'answer') {
    const pInfo = peers.get(MANUAL_PEER_ID);
    if (!pInfo) return uiAlert('先に「① 接続情報を作成」を押してください');
    if (pInfo.pc.signalingState !== 'have-local-offer') return uiAlert('この応答情報は今の状態では適用できません。接続情報を作り直してください');
    await pInfo.pc.setRemoteDescription(payload.sdp);
    setRtcStatusAll('応答を適用しました。P2P経路を確立中...');
  } else {
    return uiAlert('形式が違うようです（接続情報／応答情報ではありません）');
  }
}
let manualScanState = null;
function stopManualScan() {
  if (!manualScanState) return;
  if (manualScanState.timer) clearInterval(manualScanState.timer);
  if (manualScanState.stream) manualScanState.stream.getTracks().forEach((t) => t.stop());
  manualScanState = null;
  const v = $('manual-scan-video');
  if (v) { v.srcObject = null; v.classList.add('hidden'); }
  const b = $('btn-manual-scan-stop');
  if (b) b.classList.add('hidden');
}
async function startManualScan() {
  if (!('BarcodeDetector' in window)) {
    return uiAlert('このブラウザはQR読み取り（BarcodeDetector）に未対応です。テキストを貼り付けてください（Chrome系ブラウザで利用できます）');
  }
  stopManualScan();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
  } catch (e) {
    return uiAlert('カメラを開けませんでした: ' + e.message);
  }
  const video = $('manual-scan-video');
  video.srcObject = stream;
  video.classList.remove('hidden');
  $('btn-manual-scan-stop').classList.remove('hidden');
  await video.play().catch(() => {});
  const detector = new BarcodeDetector({ formats: ['qr_code'] });
  const stateRef = { stream, timer: null };
  manualScanState = stateRef;
  stateRef.timer = setInterval(async () => {
    if (manualScanState !== stateRef) return;
    try {
      const codes = await detector.detect(video);
      if (codes && codes.length && codes[0].rawValue) {
        const val = codes[0].rawValue;
        stopManualScan();
        const inEl = $('manual-in');
        if (inEl) inEl.value = val;
        setRtcStatusAll('QRを読み取りました。「貼り付けた情報を適用」を押してください');
      }
    } catch {}
  }, 350);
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


// Glitch algorithm on the main thread, used only when AudioWorklet is
// unavailable (notably some file:// environments). Same behaviour as the
// worklet version, at ScriptProcessor block granularity.
class GlitchEngineCore {
  constructor(sampleRate) {
    this.bufSize = Math.floor(sampleRate * 2);
    this.ringL = new Float32Array(this.bufSize);
    this.ringR = new Float32Array(this.bufSize);
    this.write = 0; this.count = 0; this.wet = 0; this.wasOn = false;
    this.repStart = 0; this.repPos = 0; this.revBase = 0; this.revPhase = 0; this.gateEnv = 1;
  }
  readAt(buf, idx) { const n = this.bufSize; return buf[((idx % n) + n) % n]; }
  processBlock(inL, inR, outL, outR, prm) {
    const mode = Math.round(prm.mode), mix = prm.mix, depth = prm.gateDepth;
    for (let i = 0; i < inL.length; i++) {
      const xL = inL[i], xR = inR[i];
      this.ringL[this.write] = xL; this.ringR[this.write] = xR;
      const sliceLen = Math.max(128, Math.round(prm.sliceLen));
      const on = prm.active > 0.5;
      this.wet += ((on ? mix : 0) - this.wet) * 0.006;
      if (on && !this.wasOn) { this.repStart = this.write - sliceLen; this.repPos = 0; this.revPhase = 0; this.revBase = this.write - sliceLen; }
      this.wasOn = on;
      let wL = xL, wR = xR;
      if (mode === 1) {
        const pos = this.repStart + this.repPos;
        wL = this.readAt(this.ringL, pos); wR = this.readAt(this.ringR, pos);
        const fadeN = 32;
        if (this.repPos >= sliceLen - fadeN) {
          const f = (this.repPos - (sliceLen - fadeN)) / fadeN;
          wL = wL * (1 - f) + this.readAt(this.ringL, this.repStart) * f;
          wR = wR * (1 - f) + this.readAt(this.ringR, this.repStart) * f;
        }
        this.repPos = (this.repPos + 1) % sliceLen;
      } else if (mode === 2) {
        if (this.revPhase >= sliceLen) { this.revPhase = 0; this.revBase = this.write - sliceLen; }
        const pos = this.revBase + (sliceLen - 1 - this.revPhase);
        wL = this.readAt(this.ringL, pos); wR = this.readAt(this.ringR, pos);
        this.revPhase++;
      } else {
        const phase = this.count % sliceLen;
        const gT = phase < sliceLen * 0.5 ? 1 : 1 - depth;
        this.gateEnv += (gT - this.gateEnv) * 0.045;
        wL = xL * this.gateEnv; wR = xR * this.gateEnv;
      }
      outL[i] = xL * (1 - this.wet) + wL * this.wet;
      outR[i] = xR * (1 - this.wet) + wR * this.wet;
      this.write = (this.write + 1) % this.bufSize;
      this.count++;
    }
  }
}
function createGlitchFallbackNode(ctx) {
  const core = new GlitchEngineCore(ctx.sampleRate);
  const node = ctx.createScriptProcessor(1024, 2, 2);
  const mkParam = (v) => ({ value: v,
    setValueAtTime(v2) { this.value = v2; },
    setTargetAtTime(v2) { this.value = v2; },
    cancelScheduledValues() {} });
  const params = {
    active: mkParam(0), mode: mkParam(1), sliceLen: mkParam(12000),
    mix: mkParam(0.85), gateDepth: mkParam(0.92)
  };
  node.parameters = { get: (name) => params[name] };
  node.onaudioprocess = (e) => {
    const inL = e.inputBuffer.getChannelData(0);
    const inR = e.inputBuffer.numberOfChannels > 1 ? e.inputBuffer.getChannelData(1) : inL;
    const outL = e.outputBuffer.getChannelData(0);
    const outR = e.outputBuffer.numberOfChannels > 1 ? e.outputBuffer.getChannelData(1) : outL;
    core.processBlock(inL, inR, outL, outR, {
      active: params.active.value, mode: params.mode.value,
      sliceLen: params.sliceLen.value, mix: params.mix.value, gateDepth: params.gateDepth.value
    });
  };
  return node;
}

// ===== 11.5 DJモード (マスター段: 可変フィルター / グリッチ / BPM同期) =====
let djNodes = null;
let djMicNodes = null;
let deckBus1 = null, deckBus2 = null;
let djBeatAnchor = 0;      // audioCtx.currentTime of the current bar's beat 1
let djDisplayRunning = false;
const djTapTimes = [];

function createDjChain(ctx) {
  const input = ctx.createGain();
  const dry = ctx.createGain();
  const wetIn = ctx.createGain();
  const output = ctx.createGain();
  input.connect(dry); dry.connect(output);
  input.connect(wetIn);

  // Variable filter: HP pair -> LP pair (each pair = 24 dB/oct total)
  const hp1 = ctx.createBiquadFilter(); hp1.type = 'highpass';
  const hp2 = ctx.createBiquadFilter(); hp2.type = 'highpass';
  const lp1 = ctx.createBiquadFilter(); lp1.type = 'lowpass';
  const lp2 = ctx.createBiquadFilter(); lp2.type = 'lowpass';
  wetIn.connect(hp1); hp1.connect(hp2); hp2.connect(lp1); lp1.connect(lp2);

  let glitch;
  if (workletLoaded) glitch = new AudioWorkletNode(ctx, 'cuepad-glitch');
  else if (ctx.createScriptProcessor) { try { glitch = createGlitchFallbackNode(ctx); } catch { glitch = ctx.createGain(); } }
  else glitch = ctx.createGain();
  lp2.connect(glitch);

  // BPM-synced delay
  const dDry = ctx.createGain();
  const delay = ctx.createDelay(2.0);
  const dFb = ctx.createGain();
  const dDamp = ctx.createBiquadFilter(); dDamp.type = 'lowpass'; dDamp.frequency.value = 6000;
  const dWet = ctx.createGain();
  const wetOut = ctx.createGain();
  glitch.connect(dDry); dDry.connect(wetOut);
  glitch.connect(delay); delay.connect(dDamp); dDamp.connect(dFb); dFb.connect(delay);
  delay.connect(dWet); dWet.connect(wetOut);
  wetOut.connect(output);

  const analyser = ctx.createAnalyser();
  analyser.fftSize = 2048;
  analyser.smoothingTimeConstant = 0.78;
  output.connect(analyser);

  return { input, dry, wetIn, output, hp1, hp2, lp1, lp2, glitch, delay, dFb, dWet, analyser };
}

function djBeatLen() { return 60 / (normalizeDj(state.dj).bpm || 128); }

function applyDjToChain(nodes, dj) {
  if (!nodes || !audioCtx) return;
  const now = audioCtx.currentTime, T = 0.03;
  nodes.dry.gain.setTargetAtTime(dj.enabled ? 0 : 1, now, 0.015);
  nodes.wetIn.gain.setTargetAtTime(dj.enabled ? 1 : 0, now, 0.015);
  const m = djFilterMapping(dj.filterX, dj.filterY);
  for (const f of [nodes.hp1, nodes.hp2]) {
    f.frequency.setTargetAtTime(m.hpFreq, now, T);
    f.Q.setTargetAtTime(Math.max(0.7, m.q * 0.72), now, T);
  }
  for (const f of [nodes.lp1, nodes.lp2]) {
    f.frequency.setTargetAtTime(m.lpFreq, now, T);
    f.Q.setTargetAtTime(Math.max(0.7, m.q * 0.72), now, T);
  }
  if (nodes.glitch.parameters) {
    nodes.glitch.parameters.get('mode').setTargetAtTime(dj.glitchMode, now, T);
    nodes.glitch.parameters.get('mix').setTargetAtTime(dj.glitchMix, now, T);
    nodes.glitch.parameters.get('sliceLen').setTargetAtTime(
      Math.max(128, Math.floor(audioCtx.sampleRate * djSliceSeconds(dj.bpm, dj.glitchDiv))), now, T);
  }
  const dSec = dj.delaySync ? djDelaySeconds(dj.bpm, dj.delayDiv) : dj.delayTime;
  nodes.delay.delayTime.setTargetAtTime(Math.min(1.9, dSec), now, T);
  nodes.dFb.gain.setTargetAtTime(Math.min(0.85, dj.delayFeedback), now, T);
  nodes.dWet.gain.setTargetAtTime(dj.delayEnabled ? Math.max(0, Math.min(1, dj.delayMix)) : 0, now, T);
}
function applyDjParams() {
  if (!audioCtx) return;
  const dj = normalizeDj(state.dj);
  state.dj = dj;
  applyDjToChain(djNodes, dj);
  applyDjToChain(djMicNodes, dj);
  if (deckBus1 && deckBus2) {
    const [g1, g2] = djXfadeGains(dj.xfade);
    const now = audioCtx.currentTime;
    deckBus1.gain.setTargetAtTime(g1, now, 0.02);
    deckBus2.gain.setTargetAtTime(g2, now, 0.02);
  }
  applyDjSync();
  const chip = $('btn-dj');
  if (chip) chip.classList.toggle('on', dj.enabled);
  syncDjUi();
}
function applyDjSync() {
  const dj = normalizeDj(state.dj);
  const t1 = djDeckTrack(1), t2 = djDeckTrack(2);
  const [r1, r2] = djComputeRates({
    t1Bpm: t1 ? t1.bpm : 0, t2Bpm: t2 ? t2.bpm : 0,
    masterBpm: dj.bpm, target: dj.syncTarget,
    sync1: dj.syncDeck1, sync2: dj.syncDeck2,
    factor1: dj.syncFactor1, factor2: dj.syncFactor2
  });
  for (const no of [1, 2]) {
    const eng = deckEngines[no];
    const want = no === 1 ? dj.pitchMode1 : dj.pitchMode2;
    if (eng && eng.pitchMode !== want) eng.setPitchMode(want);
    const pmSw = $(`dj${no}-pitch-mode`);
    const pmLab = $(`dj${no}-pitch-label`);
    if (pmSw || pmLab) {
      const eff = eng ? eng.effectivePitchMode() : want;
      // The switch shows the REQUESTED mode (user intent); the label shows
      // when the browser cannot actually honour KEY LOCK.
      if (pmSw && 'checked' in pmSw) pmSw.checked = want === 'key';
      if (pmLab) {
        pmLab.textContent = eff === 'key' ? '🎵 KEY LOCK' : (want === 'key' ? '🎵 KEY LOCK（非対応）' : '💿 VINYL');
        pmLab.title = want === 'key' && eff !== 'key'
          ? 'このブラウザは preservesPitch 非対応のため VINYL で再生しています'
          : '再生速度でピッチが変わる VINYL / 変わらない KEY LOCK を切替';
      }
    }
  }
  for (const [no, r] of [[1, r1], [2, r2]]) {
    const eng = deckEngines[no];
    if (eng && Math.abs(eng.tempoRate - r) > 0.0005) { eng.tempoRate = r; eng.pushRate(); }
  }
  const info = $('dj-sync-info');
  if (info) {
    const tgt = dj.syncTarget === 'master' ? `設定BPM ${Math.round(dj.bpm * 10) / 10}` : (dj.syncTarget === 'disc1' ? 'DISC1' : 'DISC2');
    info.textContent = `SYNC先: ${tgt} / DISC1 ×${r1.toFixed(3)} / DISC2 ×${r2.toFixed(3)}`;
  }
  for (const no of [1, 2]) {
    const b = $(`dj${no}-sync`);
    if (b) { const on = no === 1 ? dj.syncDeck1 : dj.syncDeck2; if ('checked' in b) b.checked = on; else b.classList.toggle('on', on); }
    const fac = no === 1 ? dj.syncFactor1 : dj.syncFactor2;
    document.querySelectorAll(`.dj-factor-btn[data-deck="${no}"]`).forEach((fb) => {
      fb.classList.toggle('on', Number(fb.dataset.factor) === fac);
    });
    const rateEl = $(`dj${no}-rate`);
    if (rateEl) {
      const r = no === 1 ? r1 : r2;
      const on = no === 1 ? dj.syncDeck1 : dj.syncDeck2;
      rateEl.textContent = on && r !== 1 ? `SYNC ×${r.toFixed(3)}` : (r !== 1 ? `×${r.toFixed(3)}` : '');
    }
  }
}

// 頭合わせ: align the non-reference deck's beat phase to the reference
// deck (SYNC target deck, or DISC1 when the target is 設定BPM). Seeks the
// target deck; if it is playing it keeps playing from the aligned spot.
function beatAlignDecks() {
  const dj = normalizeDj(state.dj);
  const refNo = dj.syncTarget === 'disc2' ? 2 : 1;
  const tgtNo = refNo === 1 ? 2 : 1;
  const refTr = djDeckTrack(refNo), tgtTr = djDeckTrack(tgtNo);
  if (!djDecks[refNo].buffer || !djDecks[tgtNo].buffer) { uiAlert('両方のDISCに曲をロードしてください'); return; }
  if (!refTr || !tgtTr || !(refTr.bpm > 0) || !(tgtTr.bpm > 0)) { uiAlert('両方の曲のBPMが必要です（BPM推定を実行してください）'); return; }
  const newPos = djAlignPosition(djDeckPosition(refNo), refTr.bpm, djDeckPosition(tgtNo), tgtTr.bpm);
  const eng = deckEngines[tgtNo];
  if (eng) eng.seek(newPos);
  djDecks[tgtNo].offset = newPos;
  renderDjDecks();
}

function djBeatPhase() {
  if (!audioCtx) return { beat: 0, phase: 0 };
  const pos = (audioCtx.currentTime - djBeatAnchor) / djBeatLen();
  const beat = Math.floor(pos);
  return { beat, phase: pos - beat, barBeat: ((beat % 4) + 4) % 4 };
}
function djResetBeat() {
  if (audioCtx) djBeatAnchor = audioCtx.currentTime;
}
// Momentary glitch activation. With quantize on, activation is scheduled on
// the AudioParam timeline at the next slice boundary of the beat clock, so
// repeats land on the grid instead of whenever the finger happened to land.
function setDjGlitchActive(on) {
  if (!audioCtx) return;
  const dj = normalizeDj(state.dj);
  for (const nodes of [djNodes, djMicNodes]) {
    if (!nodes || !nodes.glitch.parameters) continue;
    const param = nodes.glitch.parameters.get('active');
  const now = audioCtx.currentTime;
  param.cancelScheduledValues(now);
  if (on && dj.enabled && dj.quantize) {
    const slice = djSliceSeconds(dj.bpm, dj.glitchDiv);
    const pos = (now - djBeatAnchor) / slice;
    const next = (Math.floor(pos) + 1) * slice + djBeatAnchor;
    param.setValueAtTime(0, now);
    param.setValueAtTime(1, Math.max(now + 0.005, next));
    } else {
      param.setValueAtTime(on && dj.enabled ? 1 : 0, now);
    }
  }
  const pad = $('dj-glitch-pad');
  if (pad) pad.classList.toggle('active', !!on);
}
function djTapTempo() {
  const t = performance.now();
  while (djTapTimes.length && t - djTapTimes[0] > 2000) djTapTimes.shift();
  djTapTimes.push(t);
  if (djTapTimes.length >= 2) {
    const iv = [];
    for (let i = 1; i < djTapTimes.length; i++) iv.push(djTapTimes[i] - djTapTimes[i - 1]);
    const avg = iv.reduce((a, b) => a + b, 0) / iv.length;
    const bpm = Math.round(Math.min(220, Math.max(50, 60000 / avg)));
    state.dj = normalizeDj(state.dj);
    state.dj.bpm = bpm;
    applyDjParams();
    saveMeta();
  }
  const tapBtn = $('dj-tap');
  if (tapBtn) { tapBtn.classList.add('hit'); setTimeout(() => tapBtn.classList.remove('hit'), 90); }
}

// ---- DJ display (spectrum + waveform + filter curve + beat) ----
function djDrawDisplay() {
  const cv = $('dj-display');
  if (!cv || !djNodes) return;
  const g = cv.getContext('2d');
  const W = cv.width, H = cv.height;
  g.clearRect(0, 0, W, H);
  g.fillStyle = 'rgba(10,12,22,0.92)';
  g.fillRect(0, 0, W, H);
  const an = djNodes.analyser;
  const freq = new Uint8Array(an.frequencyBinCount);
  an.getByteFrequencyData(freq);
  const bars = 56;
  for (let i = 0; i < bars; i++) {
    const idx = Math.floor(Math.pow(i / bars, 1.7) * freq.length * 0.72);
    const v = freq[idx] / 255;
    const h = Math.max(2, v * (H - 26));
    const hue = 265 - v * 90;
    g.fillStyle = `hsl(${hue} 85% ${38 + v * 26}%)`;
    g.fillRect(4 + i * ((W - 8) / bars), H - 14 - h, (W - 8) / bars - 2, h);
  }
  // waveform overlay
  const td = new Uint8Array(an.fftSize);
  an.getByteTimeDomainData(td);
  g.strokeStyle = 'rgba(255,255,255,0.65)';
  g.lineWidth = 1.4;
  g.beginPath();
  for (let i = 0; i < W; i++) {
    const v = td[Math.floor(i / W * td.length)] / 255;
    const y = 8 + (1 - v) * (H * 0.42);
    if (i === 0) g.moveTo(i, y); else g.lineTo(i, y);
  }
  g.stroke();
  // filter response overlay (the actual biquad response of LP2)
  const dj = normalizeDj(state.dj);
  if (dj.enabled && djFilterMapping(dj.filterX, dj.filterY).active) {
    const n = 96;
    const freqs = new Float32Array(n), mag = new Float32Array(n), ph = new Float32Array(n);
    for (let i = 0; i < n; i++) freqs[i] = 20 * Math.pow(1000, i / (n - 1));
    try {
      djNodes.lp2.getFrequencyResponse(freqs, mag, ph);
      const magH = new Float32Array(n);
      djNodes.hp2.getFrequencyResponse(freqs, magH, ph);
      g.strokeStyle = '#ffd166';
      g.lineWidth = 2;
      g.beginPath();
      for (let i = 0; i < n; i++) {
        const m = Math.min(1.4, mag[i] * magH[i]);
        const x = 4 + (i / (n - 1)) * (W - 8);
        const y = H - 14 - (m / 1.4) * (H - 26);
        if (i === 0) g.moveTo(x, y); else g.lineTo(x, y);
      }
      g.stroke();
    } catch {}
  }
  // beat dots + bar progress
  const { phase, barBeat } = djBeatPhase();
  for (let i = 0; i < 4; i++) {
    g.beginPath();
    g.arc(W - 76 + i * 18, 14, 6, 0, Math.PI * 2);
    g.fillStyle = i === barBeat ? (i === 0 ? '#ff5d7a' : '#ffd166') : 'rgba(255,255,255,0.18)';
    g.fill();
  }
  g.fillStyle = 'rgba(255,255,255,0.85)';
  g.fillRect(4, H - 8, (W - 8) * ((barBeat + phase) / 4), 3);
}
let djFrameCount = 0;
function djDisplayLoop() {
  const modal = $('modal-dj');
  if (!modal || modal.classList.contains('hidden')) { djDisplayRunning = false; return; }
  djDrawDisplay();
  djFrameCount++;
  for (const no of [1, 2]) {
    const d = djDecks[no];
    const disc = $(`dj${no}-disc`);
    if (disc && d.buffer) disc.style.transform = `rotate(${((djDeckPosition(no) / 1.8) * 360) % 360}deg)`;
    if (d.scratching && performance.now() - d.lastMoveAt > 80) {
      const eng = deckEngines[no];
      if (eng && Math.abs(eng.scratchRate) > 0.02) { eng.scratchRate *= 0.55; eng.pushRate(); }
    }
  }
  if (djFrameCount % 6 === 0) {
    for (const no of [1, 2]) {
      const d = djDecks[no];
      const timeEl = $(`dj${no}-time`);
      if (timeEl) timeEl.textContent = d.buffer ? `${djFmtTime(djDeckPosition(no))} / ${djFmtTime(d.buffer.duration)}` : '0:00 / 0:00';
      const fill = $(`dj${no}-prog-fill`);
      if (fill) fill.style.width = d.buffer ? `${Math.min(100, djDeckPosition(no) / d.buffer.duration * 100)}%` : '0%';
    }
  }
  if (djFrameCount % 30 === 0) refreshDjMiniPads();
  requestAnimationFrame(djDisplayLoop);
}
function startDjDisplay() {
  if (djDisplayRunning) return;
  djDisplayRunning = true;
  requestAnimationFrame(djDisplayLoop);
}

// ---- XY pads ----
function bindDjXyPad(padId, opts) {
  const pad = $(padId);
  if (!pad) return;
  let pid = null;
  const toNorm = (e) => {
    const r = pad.getBoundingClientRect();
    const nx = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    const ny = Math.min(1, Math.max(0, (e.clientY - r.top) / r.height));
    return { nx, ny };
  };
  pad.addEventListener('pointerdown', (e) => {
    pid = e.pointerId;
    pad.setPointerCapture(pid);
    const { nx, ny } = toNorm(e);
    opts.onDown && opts.onDown(nx, ny);
  });
  pad.addEventListener('pointermove', (e) => {
    if (pid === null || e.pointerId !== pid) return;
    const { nx, ny } = toNorm(e);
    opts.onMove && opts.onMove(nx, ny);
  });
  const end = (e) => {
    if (pid === null || e.pointerId !== pid) return;
    pid = null;
    opts.onUp && opts.onUp();
  };
  pad.addEventListener('pointerup', end);
  pad.addEventListener('pointercancel', end);
}
function setDjPadDot(padId, dotId, nx, ny) {
  const dot = $(dotId);
  if (dot) { dot.style.left = `${nx * 100}%`; dot.style.top = `${ny * 100}%`; }
}
// Crossfader glow fill: DISC1 side (v<0) fills green from the left edge to
// the thumb, DISC2 side (v>0) fills red from the thumb to the right edge;
// glow strength scales with |v|. Driven via CSS custom properties so both
// WebKit and Firefox track pseudo-elements can paint it.
function updateXfadeFill(v) {
  const el = $('dj-xfade');
  if (!el) return;
  const val = Math.max(-1, Math.min(1, Number(v) || 0));
  // Fill reaches the thumb centre: native thumb travel is inset by half the
  // 26px cap on each side, so map the value onto that range.
  const w = el.clientWidth || 200;
  const pct = ((13 + ((val + 1) / 2) * Math.max(0, w - 26)) / w) * 100;
  const a = Math.abs(val);
  let from = pct, to = pct, color = 'rgba(0,0,0,0)';
  if (val < 0) { from = 0; to = pct; color = `rgba(48,230,110,${(0.55 + 0.45 * a).toFixed(3)})`; }
  else if (val > 0) { from = pct; to = 100; color = `rgba(255,64,48,${(0.55 + 0.45 * a).toFixed(3)})`; }
  el.style.setProperty('--xf-from', from.toFixed(2) + '%');
  el.style.setProperty('--xf-to', to.toFixed(2) + '%');
  el.style.setProperty('--xf-fill', color);
  el.style.setProperty('--xf-glow', a.toFixed(3));
}
// v16: yellow fill/glow on the delay faders while the delay is on. The fill
// runs from the left edge to the thumb centre (thumb travel is inset by half
// the 20px cap) and its density/glow scale with the fader's normalised value.
function updateDelayFaderFill(el, value, max, enabled) {
  if (!el) return;
  const ratio = Math.max(0, Math.min(1, (Number(value) || 0) / (Number(max) || 1)));
  const w = el.clientWidth || 200;
  const pct = ((10 + ratio * Math.max(0, w - 20)) / w) * 100;
  el.style.setProperty('--delay-fill-pct', pct.toFixed(2) + '%');
  el.style.setProperty('--delay-fill-alpha', enabled ? (0.35 + 0.65 * ratio).toFixed(3) : '0');
  el.style.setProperty('--delay-glow', enabled ? ratio.toFixed(3) : '0');
}
function syncDjUi() {
  const dj = normalizeDj(state.dj);
  const setT = (id, t) => { const el = $(id); if (el) el.textContent = t; };
  const setV = (id, v) => { const el = $(id); if (el) el.value = v; };
  setT('dj-bpm-val', String(Math.round(dj.bpm * 10) / 10));
  setV('dj-bpm-slider', dj.bpm);
  const onSw = $('dj-enable');
  if (onSw) { if ('checked' in onSw) onSw.checked = dj.enabled; else { onSw.textContent = dj.enabled ? 'DJ ON' : 'DJ OFF'; onSw.classList.toggle('on', dj.enabled); } }
  for (const no of [1, 2]) {
    const lp = $(`dj${no}-loop`);
    if (lp && 'checked' in lp) lp.checked = no === 1 ? dj.loopDeck1 : dj.loopDeck2;
  }
  setT('dj-filter-val', (() => {
    const m = djFilterMapping(dj.filterX, dj.filterY);
    if (!m.active) return 'OPEN';
    return dj.filterX > 0 ? `LP ${Math.round(m.lpFreq)}Hz Q${m.q.toFixed(1)}` : `HP ${Math.round(m.hpFreq)}Hz Q${m.q.toFixed(1)}`;
  })());
  setDjPadDot('dj-filter-pad', 'dj-filter-dot', (dj.filterX + 1) / 2, 1 - dj.filterY);
  setT('dj-glitch-val', `${['', 'REPEAT', 'REVERSE', 'GATE'][dj.glitchMode]} ${DJ_DIVISIONS[dj.glitchDiv].label} · ${Math.round(dj.glitchMix * 100)}%`);
  setDjPadDot('dj-glitch-pad', 'dj-glitch-dot', dj.glitchDiv / (DJ_DIVISIONS.length - 1), 1 - dj.glitchMix);
  document.querySelectorAll('.dj-mode-btn').forEach((b) => {
    b.classList.toggle('on', Number(b.dataset.mode) === dj.glitchMode);
  });
  const fh = $('dj-filter-hold'); if (fh) fh.checked = dj.filterHold;
  const gh = $('dj-glitch-hold'); if (gh) gh.checked = dj.glitchHold;
  const qz = $('dj-quantize'); if (qz) qz.checked = dj.quantize;
  const de = $('dj-delay-enable'); if (de) de.checked = dj.delayEnabled;
  const dBlock = $('dj-delay-block'); if (dBlock) dBlock.classList.toggle('delay-on', dj.delayEnabled);
  updateDelayFaderFill($('dj-delay-fb'), dj.delayFeedback, 0.85, dj.delayEnabled);
  updateDelayFaderFill($('dj-delay-mix'), dj.delayMix, 1, dj.delayEnabled);
  const ds = $('dj-delay-sync'); if (ds) ds.checked = dj.delaySync;
  setV('dj-delay-div', dj.delayDiv);
  setV('dj-delay-fb', dj.delayFeedback);
  setV('dj-delay-mix', dj.delayMix);
  setT('dj-delay-val', dj.delaySync
    ? `${DJ_DELAY_DIVS[dj.delayDiv].label} = ${djDelaySeconds(dj.bpm, dj.delayDiv).toFixed(3)}s`
    : `${dj.delayTime.toFixed(2)}s (手動)`);
  const xfEl = $('dj-xfade'); if (xfEl && document.activeElement !== xfEl) xfEl.value = dj.xfade;
  updateXfadeFill(dj.xfade);
  setV('dj-sync-target', dj.syncTarget);
  setT('dj-xfade-val', dj.xfade === 0 ? 'CENTER' : (dj.xfade < 0 ? `DISC1 ${Math.round((1 + dj.xfade) * 100)}%` : `DISC2 ${Math.round((1 - dj.xfade) * 100)}%`));
  setT('val-dj-delay-fb', `${Math.round(dj.delayFeedback * 100)}%`);
  setT('val-dj-delay-mix', `${Math.round(dj.delayMix * 100)}%`);
}

// ===== Scratch engine (deck playback core) =====
// Same playback logic in three hosts: AudioWorklet (best), ScriptProcessor
// (file:// fallback), BufferSource (last resort, no scratch).
class ScratchEngineCore {
  constructor(sampleRate) {
    this.sr = sampleRate;
    this.left = null; this.right = null; this.len = 0; this.pos = 0;
    this.loopOn = false; this.loopStart = 0; this.loopEnd = 0;
  }
  load(l, r) { this.left = l; this.right = r || l; this.len = l ? l.length : 0; this.pos = 0; }
  readAt(buf, pos) {
    const i0 = Math.floor(pos), frac = pos - i0;
    const a = buf[Math.max(0, Math.min(this.len - 1, i0))];
    const b = buf[Math.max(0, Math.min(this.len - 1, i0 + 1))];
    return a + (b - a) * frac;
  }
  processBlock(outL, outR, rate, playing) {
    for (let i = 0; i < outL.length; i++) {
      if (!playing || !this.left || this.len < 2) { outL[i] = 0; outR[i] = 0; continue; }
      outL[i] = this.readAt(this.left, this.pos);
      outR[i] = this.readAt(this.right, this.pos);
      this.pos += rate;
      if (this.loopOn && this.loopEnd > this.loopStart + 16) {
        if (rate >= 0 && this.pos >= this.loopEnd) this.pos = this.loopStart + (this.pos - this.loopEnd) % (this.loopEnd - this.loopStart);
        else if (rate < 0 && this.pos < this.loopStart) this.pos = this.loopEnd - (this.loopStart - this.pos) % (this.loopEnd - this.loopStart);
      }
      if (this.pos >= this.len - 1) this.pos = this.len - 1;
      if (this.pos < 0) this.pos = 0;
    }
  }
}
const deckEngines = { 1: null, 2: null };
// Key lock relies on the browser's preservesPitch (support varies:
// Chrome/Edge yes, Firefox via mozPreservesPitch, Safari historically no).
let _keyLockSupportedCache = null;
function keyLockSupported(ctx) {
  if (_keyLockSupportedCache !== null) return _keyLockSupportedCache;
  try {
    const probe = ctx.createBufferSource();
    _keyLockSupportedCache = ('preservesPitch' in probe) || ('mozPreservesPitch' in probe) || ('webkitPreservesPitch' in probe);
  } catch { _keyLockSupportedCache = false; }
  return _keyLockSupportedCache;
}
function createDeckEngine(no, destBus) {
  const ctx = audioCtx;
  const sr = ctx.sampleRate;
  const eng = {
    mode: 'none', tempoRate: 1, scratchRate: 1, playing: false, dur: 0,
    pitchMode: 'vinyl',       // requested: 'vinyl' | 'key'
    backend: 'scratch',       // active playback backend: 'scratch' | 'key'
    _keySrc: null, _keyBasePos: 0, _keyStartedAt: 0, _dest: destBus,
    _loopOn: false, _loopA: 0, _loopB: 0,
    _repPos: 0, _repAt: 0, _pausedPos: 0, _buffer: null,
    effRate() { return this.tempoRate * this.scratchRate; },
    keySupported() { return keyLockSupported(ctx); },
    effectivePitchMode() {
      if (this.pitchMode !== 'key') return 'vinyl';
      if (this.mode === 'source') return 'key'; // BufferSource IS the key path
      return this.keySupported() ? 'key' : 'vinyl';
    },
    setPitchMode(m) {
      const want = m === 'key' ? 'key' : 'vinyl';
      if (this.pitchMode === want) return;
      this.pitchMode = want;
      if (!this.playing || !this._buffer) return;
      // switch backend live, preserving position
      const pos = this.getPos();
      this._stopBackend();
      this.backend = (this.effectivePitchMode() === 'key' && !djDecks[no].scratching) ? 'key' : 'scratch';
      this._startBackend(pos);
    },
    _startBackend(pos) {
      if (this.backend === 'key' && this.mode !== 'source') this._startKey(pos);
      else if (this.mode === 'worklet') {
        this.node.port.postMessage({ type: 'seek', pos: Math.floor(pos * sr) });
        this._repPos = pos; this._repAt = ctx.currentTime;
        this.node.parameters.get('playing').setValueAtTime(1, ctx.currentTime);
      } else if (this.mode === 'script') {
        this.core.pos = Math.floor(pos * sr); this._pausedPos = pos;
      } else if (this.mode === 'source') {
        this._startSrc(pos);
      }
    },
    _stopBackend() {
      if (this._keySrc) this._stopKey();
      if (this.mode === 'worklet') this.node.parameters.get('playing').setValueAtTime(0, ctx.currentTime);
      else if (this.mode === 'source') this._stopSrc();
      // script mode: the audio callback checks backend/playing, nothing to stop
    },
    _startKey(pos) {
      this._stopKey();
      if (!this._buffer) return;
      const src = ctx.createBufferSource();
      src.buffer = this._buffer;
      try { src.preservesPitch = true; } catch {}
      try { if ('mozPreservesPitch' in src) src.mozPreservesPitch = true; } catch {}
      try { if ('webkitPreservesPitch' in src) src.webkitPreservesPitch = true; } catch {}
      const r = Math.min(4, Math.max(0.05, this.effRate()));
      src.playbackRate.value = r;
      if (this._loopOn && this._loopB > this._loopA + 0.01) {
        src.loop = true; src.loopStart = this._loopA; src.loopEnd = this._loopB;
      }
      src.connect(this._dest);
      this._keyBasePos = pos; this._keyStartedAt = ctx.currentTime;
      try { src.start(ctx.currentTime, pos); } catch { return; }
      this._keySrc = src;
    },
    _stopKey() {
      if (this._keySrc) { try { this._keySrc.onended = null; this._keySrc.stop(); } catch {} try { this._keySrc.disconnect(); } catch {} this._keySrc = null; }
    },
    // Scratch takes over temporarily (vinyl behaviour) even in key mode.
    enterScratch() {
      if (this.backend === 'key' && this.playing) {
        const pos = this.getPos();
        this._stopKey();
        this.backend = 'scratch';
        this._startBackend(pos);
      }
    },
    exitScratch() {
      if (this.pitchMode === 'key' && this.effectivePitchMode() === 'key' && this.playing && this.backend === 'scratch') {
        const pos = this.getPos();
        this._stopBackend();
        this.backend = 'key';
        this._startBackend(pos);
      }
    },
    load(buffer) {
      this._stopKey();
      this.backend = 'scratch';
      this._buffer = buffer;
      this.dur = buffer ? buffer.duration : 0;
      this._repPos = 0; this._pausedPos = 0; this._repAt = ctx.currentTime;
      if (this.mode === 'worklet') {
        if (buffer) {
          const left = buffer.getChannelData(0).slice(0);
          const right = (buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : buffer.getChannelData(0)).slice(0);
          this.node.port.postMessage({ type: 'buffer', left, right }, [left.buffer, right.buffer]);
        } else {
          this.node.port.postMessage({ type: 'buffer', left: null, right: null });
        }
      } else if (this.mode === 'script') {
        this.core.load(buffer ? buffer.getChannelData(0) : null, buffer && buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : null);
      } else if (this.mode === 'source') {
        this._stopSrc(); this._basePos = 0; this._startedAt = ctx.currentTime;
      }
      this.setLoop(this._loopA, this._loopB, this._loopOn);
    },
    setLoop(a, b, on) {
      this._loopA = a; this._loopB = b; this._loopOn = !!on;
      if (this._keySrc) {
        this._keySrc.loop = !!on;
        if (on) { this._keySrc.loopStart = a; this._keySrc.loopEnd = b; }
      }
      if (this.mode === 'worklet') this.node.port.postMessage({ type: 'loop', on: !!on, start: Math.floor(a * sr), end: Math.floor(b * sr) });
      else if (this.mode === 'script') { this.core.loopOn = !!on; this.core.loopStart = Math.floor(a * sr); this.core.loopEnd = Math.floor(b * sr); }
      else if (this.mode === 'source' && this._src) { this._src.loop = !!on; if (on) { this._src.loopStart = a; this._src.loopEnd = b; } }
    },
    play() {
      if (!this._buffer) return;
      const pos = this.getPos();
      this.backend = (this.effectivePitchMode() === 'key' && !(djDecks[no] && djDecks[no].scratching)) ? 'key' : 'scratch';
      this.playing = true;
      this._startBackend(pos);
      if (this.mode === 'worklet' && this.backend === 'key') {
        // keep the scratch worklet silent while the key source plays
        this.node.parameters.get('playing').setValueAtTime(0, ctx.currentTime);
        this._pausedPos = pos;
      }
    },
    pause() {
      const p = this.getPos();
      this._stopBackend();
      if (this.mode === 'worklet') this._pausedPos = p;
      else if (this.mode === 'source') this._basePos = p;
      else if (this.mode === 'script') { this._pausedPos = p; this.core.pos = Math.floor(p * sr); }
      this.playing = false;
    },
    seek(sec) {
      const v = Math.max(0, Math.min(this.dur || 0, sec));
      if (this.playing && this.backend === 'key' && this.mode !== 'source') {
        this._startKey(v); // BufferSource cannot seek: restart at position
        return;
      }
      if (this.mode === 'worklet') {
        this.node.port.postMessage({ type: 'seek', pos: Math.floor(v * sr) });
        this._repPos = v; this._repAt = ctx.currentTime; this._pausedPos = v;
      } else if (this.mode === 'script') {
        this.core.pos = Math.floor(v * sr); this._pausedPos = v;
      } else if (this.mode === 'source') {
        this._basePos = v;
        if (this.playing) this._startSrc(v);
      }
      if (!this.playing) this._pausedPos = v;
    },
    getPos() {
      if (!this._buffer) return 0;
      let pos;
      if (this.backend === 'key' && this.mode !== 'source') {
        pos = this.playing && this._keySrc
          ? this._keyBasePos + (ctx.currentTime - this._keyStartedAt) * this.effRate()
          : this._pausedPos;
      }
      else if (this.mode === 'script') pos = this.core.pos / sr;
      else if (!this.playing) pos = (this.mode === 'source' ? this._basePos : this._pausedPos);
      else if (this.mode === 'worklet') pos = this._repPos + (ctx.currentTime - this._repAt) * this.effRate();
      else pos = this._basePos + (ctx.currentTime - this._startedAt) * this.effRate();
      if (this._loopOn && this._loopB > this._loopA + 0.01 && pos >= this._loopB) {
        pos = this._loopA + (pos - this._loopA) % (this._loopB - this._loopA);
      }
      return Math.max(0, Math.min(this.dur || 0, pos));
    },
    pushRate() {
      const r = Math.min(4, Math.max(-4, this.effRate()));
      if (this.backend === 'key' && this.mode !== 'source') {
        if (this._keySrc) {
          this._keyBasePos = this.getPos(); this._keyStartedAt = ctx.currentTime;
          this._keySrc.playbackRate.setTargetAtTime(Math.min(4, Math.max(0.05, r)), ctx.currentTime, 0.03);
        }
        return;
      }
      if (this.mode === 'worklet') {
        this.node.parameters.get('rate').setTargetAtTime(r, ctx.currentTime, 0.012);
        this._repPos = this.getPos(); this._repAt = ctx.currentTime;
      } else if (this.mode === 'source' && this.playing && this._src) {
        this._basePos = this.getPos(); this._startedAt = ctx.currentTime;
        this._src.playbackRate.setTargetAtTime(Math.max(0.05, r), ctx.currentTime, 0.03);
      }
      // script mode reads effRate() every block: nothing to push
    },
    // source-mode helpers
    _src: null, _basePos: 0, _startedAt: 0,
    _startSrc(pos) {
      this._stopSrc();
      if (!this._buffer) return;
      const src = ctx.createBufferSource();
      src.buffer = this._buffer;
      if (this.pitchMode === 'key') {
        try { src.preservesPitch = true; } catch {}
        try { if ('mozPreservesPitch' in src) src.mozPreservesPitch = true; } catch {}
        try { if ('webkitPreservesPitch' in src) src.webkitPreservesPitch = true; } catch {}
      }
      const r = Math.max(0.05, this.effRate());
      src.playbackRate.value = r;
      if (this._loopOn) { src.loop = true; src.loopStart = this._loopA; src.loopEnd = this._loopB; }
      src.connect(destBus);
      this._basePos = pos; this._startedAt = ctx.currentTime;
      if (this._loopOn) src.start(ctx.currentTime, pos);
      else src.start(ctx.currentTime, pos, Math.max(0.05, (this.dur - pos) / r));
      this._src = src;
    },
    _stopSrc() {
      if (this._src) { try { this._src.onended = null; this._src.stop(); } catch {} try { this._src.disconnect(); } catch {} this._src = null; }
    }
  };
  if (workletLoaded) {
    try {
      const node = new AudioWorkletNode(ctx, 'cuepad-scratch', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
      node.connect(destBus);
      eng.mode = 'worklet'; eng.node = node;
      node.port.onmessage = (e) => {
        if (e.data && e.data.type === 'pos') { eng._repPos = e.data.pos / sr; eng._repAt = ctx.currentTime; }
      };
      return eng;
    } catch {}
  }
  if (ctx.createScriptProcessor) {
    try {
      const core = new ScratchEngineCore(sr);
      const node = ctx.createScriptProcessor(1024, 1, 2);
      const silence = ctx.createBufferSource();
      silence.buffer = ctx.createBuffer(1, sr, sr);
      silence.loop = true;
      const sg = ctx.createGain(); sg.gain.value = 0;
      silence.connect(sg); sg.connect(node); silence.start();
      node.onaudioprocess = (e) => {
        const outL = e.outputBuffer.getChannelData(0);
        const outR = e.outputBuffer.numberOfChannels > 1 ? e.outputBuffer.getChannelData(1) : outL;
        core.processBlock(outL, outR, Math.min(4, Math.max(-4, eng.effRate())), eng.playing && eng.backend === 'scratch');
      };
      node.connect(destBus);
      eng.mode = 'script'; eng.node = node; eng.core = core;
      return eng;
    } catch {}
  }
  eng.mode = 'source';
  return eng;
}
function handleDeckEnded(no) {
  const d = djDecks[no];
  const eng = deckEngines[no];
  // v10: repeat-one — restart the same track instead of advancing.
  const djNow = normalizeDj(state.dj);
  const loopOne = no === 1 ? djNow.loopDeck1 : djNow.loopDeck2;
  const curTr = djDeckTrack(no);
  if (loopOne && curTr && d.buffer) {
    d.playing = false;
    const startAt = curTr.loopA > 0 ? curTr.loopA : 0;
    if (eng) { eng.pause(); eng.seek(startAt); }
    d.offset = startAt;
    playDjDeck(no);
    renderDjDecks();
    return;
  }
  d.playing = false;
  if (eng) { eng.pause(); eng.seek(0); }
  d.offset = 0;
  const list = djDeckTracks(no);
  const idx = list.findIndex((t) => t.id === d.trackId);
  if (idx >= 0 && idx + 1 < list.length) { loadDjTrack(no, list[idx + 1].id, true); return; }
  renderDjDecks();
}
let deckWatchStarted = false;
function startDeckWatch() {
  if (deckWatchStarted) return;
  deckWatchStarted = true;
  setInterval(() => {
    for (const no of [1, 2]) {
      const d = djDecks[no];
      const eng = deckEngines[no];
      if (!d.playing || !eng || !d.buffer) continue;
      const tr = djDeckTrack(no);
      const loopOn = !!(tr && tr.loopB > tr.loopA + 0.01);
      if (!loopOn && eng.getPos() >= d.buffer.duration - 0.08) handleDeckEnded(no);
    }
  }, 250);
}

// ===== DJ decks (DISC1 / DISC2, padモードとは別枠の再生リスト) =====
const djDecks = {
  1: { buffer: null, trackId: null, offset: 0, playing: false, scratching: false, scratchRate: 1, lastPointerAngle: 0, lastMoveAt: 0, wasPlayingBeforeScratch: false },
  2: { buffer: null, trackId: null, offset: 0, playing: false, scratching: false, scratchRate: 1, lastPointerAngle: 0, lastMoveAt: 0, wasPlayingBeforeScratch: false }
};
function djEsc(t) { return String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function djFmtTime(sec) {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60), ss = Math.floor(sec % 60);
  return `${m}:${String(ss).padStart(2, '0')}`;
}
function djDeckTabIdx(no) { const dj = normalizeDj(state.dj); return no === 1 ? dj.deck1Tab : dj.deck2Tab; }
function djDeckLib(no) { state.djLib = normalizeDjLib(state.djLib); return no === 1 ? state.djLib.disc1 : state.djLib.disc2; }
function djDeckTracks(no) { return djDeckLib(no).tabs[djDeckTabIdx(no)].tracks; }
function djDeckTrack(no) {
  const id = djDecks[no].trackId;
  if (!id) return null;
  for (const tab of djDeckLib(no).tabs) {
    const tr = tab.tracks.find((t) => t.id === id);
    if (tr) return tr;
  }
  return null;
}
function djDeckPosition(no) {
  const d = djDecks[no];
  if (!d.buffer) return 0;
  const eng = deckEngines[no];
  if (eng) return eng.getPos();
  return Math.min(d.offset, d.buffer.duration);
}
function djStopDeck(no) {
  const d = djDecks[no];
  const eng = deckEngines[no];
  if (eng) eng.pause();
  d.playing = false;
}

function findDjTrack(no, trackId) {
  for (const tab of djDeckLib(no).tabs) {
    const tr = tab.tracks.find((t) => t.id === trackId);
    if (tr) return tr;
  }
  return null;
}
async function loadDjTrack(no, trackId, autoplay = false) {
  await ensureAudio();
  djStopDeck(no);
  const d = djDecks[no];
  const trPre = findDjTrack(no, trackId);
  if (trPre && trPre.missing && !trPre.url) { uiAlert('この曲はプレイリストに名前だけ登録されています。同じ名前の音声ファイルを「＋曲追加」で追加してください。'); return; }
  const audioKey = 'dj_' + (trPre && trPre.srcId ? trPre.srcId : trackId);
  let buffer = await getDecodedBuffer(audioKey);
  if (!buffer && trPre && trPre.url) {
    try {
      const res = await fetch(trPre.url);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const ab = await res.arrayBuffer();
      await dbSet('audio', 'dj_' + trackId, ab);
      buffer = await getDecodedBuffer('dj_' + trackId);
    } catch (e) {
      uiAlert('URLから読み込めませんでした（ネットワーク／CORSの可能性があります）: ' + trPre.url);
      return;
    }
  }
  if (!buffer) { uiAlert('音声データが見つかりませんでした'); return; }
  d.buffer = buffer;
  d.trackId = trackId;
  const tr = djDeckTrack(no);
  const eng = deckEngines[no];
  if (eng) {
    eng.setLoop(tr ? tr.loopA : 0, tr ? tr.loopB : 0, !!(tr && tr.loopB > tr.loopA + 0.01));
    eng.load(buffer);
    eng.setLoop(tr ? tr.loopA : 0, tr ? tr.loopB : 0, !!(tr && tr.loopB > tr.loopA + 0.01));
  }
  d.offset = tr && tr.loopA > 0 ? tr.loopA : 0;
  if (eng) eng.seek(d.offset);
  applyDjSync();
  if (autoplay) playDjDeck(no);
  renderDjDecks();
}
function playDjDeck(no) {
  const d = djDecks[no];
  const eng = deckEngines[no];
  if (!d.buffer || !audioCtx || !eng) return;
  const tr = djDeckTrack(no);
  eng.setLoop(tr ? tr.loopA : 0, tr ? tr.loopB : 0, !!(tr && tr.loopB > tr.loopA + 0.01));
  if (eng.getPos() >= d.buffer.duration - 0.08) eng.seek(tr && tr.loopA > 0 ? tr.loopA : 0);
  eng.play();
  d.playing = true;
  renderDjDecks();
}
function pauseDjDeck(no) {
  const d = djDecks[no];
  if (!d.playing) return;
  d.offset = djDeckPosition(no);
  djStopDeck(no);
  renderDjDecks();
}
function cueDjDeck(no) {
  const d = djDecks[no];
  const tr = djDeckTrack(no);
  d.offset = tr && tr.loopA > 0 ? tr.loopA : 0;
  const eng = deckEngines[no];
  if (eng) eng.seek(d.offset);
  renderDjDecks();
}
function setDjAB(no, which) {
  const tr = djDeckTrack(no);
  if (!tr) return;
  const pos = Math.round(djDeckPosition(no) * 100) / 100;
  if (which === 'A') {
    tr.loopA = pos;
    if (tr.loopB && tr.loopB <= tr.loopA) tr.loopB = 0;
  } else {
    tr.loopB = pos;
    if (tr.loopB <= tr.loopA + 0.05) tr.loopB = tr.loopA + 0.05;
  }
  const eng = deckEngines[no];
  if (eng) eng.setLoop(tr.loopA, tr.loopB, tr.loopB > tr.loopA + 0.01);
  saveMeta();
  renderDjDecks();
}
function clearDjAB(no) {
  const tr = djDeckTrack(no);
  if (!tr) return;
  tr.loopA = 0; tr.loopB = 0;
  const eng = deckEngines[no];
  if (eng) eng.setLoop(0, 0, false);
  saveMeta();
  renderDjDecks();
}
function estimateBpmFromBuffer(buffer) {
  const maxLen = Math.floor(buffer.sampleRate * 90);
  const len = Math.min(buffer.length, maxLen);
  const start = Math.max(0, Math.floor((buffer.length - len) / 2));
  const mono = new Float32Array(len);
  const ch0 = buffer.getChannelData(0);
  const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : ch0;
  for (let i = 0; i < len; i++) mono[i] = (ch0[start + i] + ch1[start + i]) * 0.5;
  return estimateBpmFromMono(mono, buffer.sampleRate);
}
async function addDjAudioTrack(no, file, meta = {}) {
  await ensureAudio();
  const list = djDeckTracks(no);
  const arrBuf = await file.arrayBuffer();
  const id = `trk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  await dbSet('audio', 'dj_' + id, arrBuf);
  const buf = await audioCtx.decodeAudioData(arrBuf.slice(0));
  bufferCache.set('dj_' + id, buf);
  const tr = { id, name: meta.name || file.name.replace(/\.[^.]+$/, ''), duration: Math.round(buf.duration * 10) / 10, bpm: 0, loopA: 0, loopB: 0, url: '', srcId: '', missing: false };
  list.push(tr);
  renderDjDecks();
  setTimeout(() => {
    try { const est = estimateBpmFromBuffer(buf); if (est.bpm > 0) { tr.bpm = est.bpm; saveMeta(); applyDjSync(); renderDjDecks(); } } catch {}
  }, 30);
  return tr;
}
async function addDjTracks(no, files) {
  if (!files || !files.length) return;
  const all = [...files];
  const playlistFiles = all.filter(djIsPlaylistFile);
  const audioFiles = all.filter((f) => !djIsPlaylistFile(f));
  if (!playlistFiles.length) {
    for (const file of audioFiles) {
      try { await addDjAudioTrack(no, file); }
      catch (e) { uiAlert('読み込めないファイルがありました: ' + file.name); }
    }
    saveMeta();
    renderDjDecks();
    return;
  }
  // Playlist import: match entries against audio files chosen together,
  // tracks already in this deck, and http(s) URLs.
  const byName = new Map();
  for (const f of audioFiles) {
    byName.set(f.name.toLowerCase(), f);
    byName.set(f.name.replace(/\.[^.]+$/, '').toLowerCase(), f);
  }
  const usedFiles = new Set();
  let addedAudio = 0;
  for (const pf of playlistFiles) {
    let entries = [];
    try { entries = djParsePlaylist(await pf.text(), pf.name); }
    catch (e) { uiAlert('プレイリストを読み込めませんでした: ' + pf.name); continue; }
    if (!entries.length) { uiAlert('プレイリストに曲が見つかりませんでした: ' + pf.name); continue; }
    // NOTE: do not cache the tracks array here — renderDjDecks() rebuilds
    // state.djLib via normalizeDjLib(), which replaces the arrays. Always
    // push through a fresh djDeckTracks(no) lookup.
    let ok = 0, miss = 0;
    for (const ent of entries) {
      const base = djEntryBase(ent.entry);
      const title = ent.name || base.replace(/\.[^.]+$/, '') || ent.entry;
      try {
        if (/^https?:\/\//i.test(ent.entry)) {
          djDeckTracks(no).push({ id: `trk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`, name: title, duration: ent.duration || 0, bpm: 0, loopA: 0, loopB: 0, url: ent.entry, srcId: '', missing: false });
          ok++;
        } else if (byName.has(base.toLowerCase()) || byName.has(base.replace(/\.[^.]+$/, '').toLowerCase())) {
          const f = byName.get(base.toLowerCase()) || byName.get(base.replace(/\.[^.]+$/, '').toLowerCase());
          await addDjAudioTrack(no, f, { name: title });
          usedFiles.add(f);
          ok++;
        } else {
          const existing = djDeckLib(no).tabs.flatMap((t) => t.tracks).find((t) => !t.missing && (t.name.toLowerCase() === title.toLowerCase() || t.name.toLowerCase() === base.replace(/\.[^.]+$/, '').toLowerCase()));
          if (existing) {
            djDeckTracks(no).push({ id: `trk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`, name: title, duration: existing.duration, bpm: existing.bpm, loopA: 0, loopB: 0, url: existing.url || '', srcId: existing.srcId || existing.id, missing: false });
            ok++;
          } else {
            djDeckTracks(no).push({ id: `trk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`, name: title, duration: ent.duration || 0, bpm: 0, loopA: 0, loopB: 0, url: '', srcId: '', missing: true });
            miss++;
          }
        }
      } catch (e) { miss++; }
      renderDjDecks();
    }
    uiAlert(`プレイリスト「${pf.name}」を反映しました: ${ok}曲を追加` + (miss ? `（うち${miss}曲は音声が見つからず名前のみ登録。音声ファイルも一緒に選ぶと紐付きます）` : ''));
  }
  // Audio files not referenced by any playlist are appended as usual.
  for (const f of audioFiles) {
    if (usedFiles.has(f)) continue;
    try { await addDjAudioTrack(no, f); addedAudio++; }
    catch (e) { uiAlert('読み込めないファイルがありました: ' + f.name); }
  }
  saveMeta();
  renderDjDecks();
}
async function estimateDjDeckBpm(no, applyGlobal = true) {
  const d = djDecks[no];
  const tr = djDeckTrack(no);
  if (!d.buffer || !tr) return;
  const est = estimateBpmFromBuffer(d.buffer);
  if (est.bpm > 0) {
    tr.bpm = est.bpm;
    if (applyGlobal) {
      state.dj = normalizeDj(state.dj);
      state.dj.bpm = est.bpm;
      applyDjParams();
    }
    saveMeta();
  } else {
    uiAlert('BPMを推定できませんでした（無音に近い／拍が弱い素材かもしれません）');
  }
  renderDjDecks();
}
function renameDjListPrompt(no, tabIdx = null) {
  const idx = tabIdx === null ? djDeckTabIdx(no) : tabIdx;
  const tab = djDeckLib(no).tabs[idx];
  if (!tab) return;
  const next = uiPrompt(`DISC${no} のリスト名を入力してください`, tab.name);
  if (next !== null) {
    tab.name = next.trim() || `List ${idx + 1}`;
    saveMeta();
    renderDjDecks();
  }
}
function renderDjDecks() {
  state.djLib = normalizeDjLib(state.djLib);
  for (const no of [1, 2]) {
    const tabsEl = $(`dj${no}-tabs`);
    const listEl = $(`dj${no}-list`);
    if (!tabsEl || !listEl) continue;
    const cur = djDeckTabIdx(no);
    tabsEl.innerHTML = djDeckLib(no).tabs.map((t, i) =>
      `<button class="dj-list-tab ${i === cur ? 'on' : ''}" data-deck="${no}" data-tab="${i}"><span class="dj-list-tab-name">${djEsc(t.name)}</span><span class="dj-list-tab-count">(${t.tracks.length})</span></button>`).join('');
    tabsEl.querySelectorAll('.dj-list-tab').forEach((b) => {
      b.onclick = () => {
        state.dj = normalizeDj(state.dj);
        if (no === 1) state.dj.deck1Tab = Number(b.dataset.tab); else state.dj.deck2Tab = Number(b.dataset.tab);
        saveMeta(); renderDjDecks();
      };
      b.ondblclick = () => renameDjListPrompt(no, Number(b.dataset.tab));
      b.title = `${djDeckLib(no).tabs[Number(b.dataset.tab)].name} (${djDeckLib(no).tabs[Number(b.dataset.tab)].tracks.length}曲) — クリックで切替 / ダブルクリックで名前変更`;
    });
    const tracks = djDeckTracks(no);
    const d = djDecks[no];
    listEl.innerHTML = tracks.length ? tracks.map((t, i) =>
      `<div class="dj-track ${t.id === d.trackId ? 'loaded' : ''}" data-id="${t.id}">
        <span class="dj-track-name">${i + 1}. ${djEsc(t.name)}</span>
        <span class="dj-track-meta">${t.missing ? '音声なし · ' : ''}${t.url ? 'URL · ' : ''}${djFmtTime(t.duration)}${t.bpm ? ` · ${t.bpm}bpm` : ''}${t.loopB > t.loopA ? ` · A-B ${djFmtTime(t.loopA)}–${djFmtTime(t.loopB)}` : ''}</span>
        <button class="btn-mini dj-track-del" data-id="${t.id}" title="削除">✕</button>
      </div>`).join('')
      : '<div class="dj-track-empty">曲がありません。「＋曲追加」から音声ファイル／プレイリスト（.m3u/.pls/.json）を選んでください。</div>';
    listEl.querySelectorAll('.dj-track').forEach((row) => {
      row.onclick = (e) => {
        if (e.target.classList.contains('dj-track-del')) return;
        loadDjTrack(no, row.dataset.id, djDecks[no].playing);
      };
    });
    listEl.querySelectorAll('.dj-track-del').forEach((b) => {
      b.onclick = async () => {
        const id = b.dataset.id;
        const tab = djDeckLib(no).tabs[djDeckTabIdx(no)];
        const removedTr = tab.tracks.find((t) => t.id === id);
        tab.tracks = tab.tracks.filter((t) => t.id !== id);
        if (djDecks[no].trackId === id) { djStopDeck(no); djDecks[no].trackId = null; djDecks[no].buffer = null; const _e = deckEngines[no]; if (_e) _e.load(null); }
        // Only delete the stored audio when no other entry references it
        // (playlist imports can share one audio via srcId).
        const audioId = removedTr && removedTr.srcId ? removedTr.srcId : id;
        const stillUsed = djDeckLib(1).tabs.concat(djDeckLib(2).tabs).some((tb) => tb.tracks.some((t) => t.id === audioId || t.srcId === audioId));
        if (!stillUsed) { bufferCache.delete('dj_' + audioId); await dbDel('audio', 'dj_' + audioId); }
        saveMeta(); renderDjDecks();
      };
    });
    const nowEl = $(`dj${no}-now`);
    const tr = djDeckTrack(no);
    const djForLoop = normalizeDj(state.dj);
    const loopOne = no === 1 ? djForLoop.loopDeck1 : djForLoop.loopDeck2;
    if (nowEl) nowEl.textContent = tr ? `${tr.name}${tr.bpm ? ` (${tr.bpm} BPM)` : ''}${loopOne ? ' · 🔁LOOP中' : ''}` : '未ロード';
    const loopBadge = $(`dj${no}-loop-badge`);
    if (loopBadge) loopBadge.classList.toggle('hidden', !loopOne);
    const loopSw = $(`dj${no}-loop`);
    if (loopSw && 'checked' in loopSw) loopSw.checked = loopOne;
    const deckEl = listEl.closest('.dj-deck');
    if (deckEl) deckEl.classList.toggle('looping', loopOne);
    const playBtn = $(`dj${no}-play`);
    if (playBtn) playBtn.textContent = d.playing ? '⏸ 一時停止' : '▶ 再生';
    const abEl = $(`dj${no}-ab-info`);
    if (abEl) abEl.textContent = tr && tr.loopB > tr.loopA ? `A ${djFmtTime(tr.loopA)} → B ${djFmtTime(tr.loopB)}（ループ中）` : (tr && tr.loopA ? `A ${djFmtTime(tr.loopA)}（B未設定）` : 'A-B 未設定');
  }
}
let djPadPendingIdx = -1;
function djPads() {
  state.djPads = normalizeDjPads(state.djPads);
  return state.djPads;
}
async function loadDjPadFile(idx, file) {
  const pad = djPads()[idx];
  if (!pad || !file) return;
  await ensureAudio();
  const wasDefaultName = /^DJ Pad \d+$/.test(pad.name || '');
  const decoded = await loadAudioFileToPad(pad, file);
  if (!decoded) return;
  if (wasDefaultName) pad.name = file.name.replace(/\.[^.]+$/, '');
  saveMeta();
  renderDjMiniPads();
}
async function editDjPad(idx) {
  const pad = djPads()[idx];
  if (!pad) return;
  const choice = uiPrompt(
    `DJパッド「${pad.name}」の編集\n1: 音声を設定／差し替え\n2: 名前を変更\n3: 音声を削除\n（空欄／キャンセルで閉じる）`,
    ''
  );
  if (choice === null) return;
  const c = choice.trim();
  if (c === '1') {
    djPadPendingIdx = idx;
    const input = $('dj-minipad-file');
    if (input) input.click();
  } else if (c === '2') {
    const name = uiPrompt('DJパッドの名前', pad.name);
    if (name !== null && name.trim()) {
      pad.name = name.trim();
      saveMeta();
      renderDjMiniPads();
    }
  } else if (c === '3') {
    if (activeVoices.has(pad.id)) stopPad(pad.id, 0.05, false);
    pad.hasAudio = false;
    pad.fileName = '';
    bufferCache.delete(pad.id);
    await dbDel('audio', pad.id);
    saveMeta();
    renderDjMiniPads();
  }
}
function renderDjMiniPads() {
  const wrap = $('dj-minipads');
  if (!wrap) return;
  wrap.innerHTML = '';
  const pads = djPads();
  const tabLab = $('dj-minipad-tab');
  if (tabLab) {
    const withAudio = pads.filter((p) => p.hasAudio).length;
    tabLab.textContent = `（DJ専用・音声あり ${withAudio}/${pads.length}）`;
  }
  const fileInput = $('dj-minipad-file');
  if (fileInput && !fileInput.dataset.bound) {
    fileInput.dataset.bound = '1';
    fileInput.onchange = async (e) => {
      const file = e.target.files && e.target.files[0];
      const idx = djPadPendingIdx;
      djPadPendingIdx = -1;
      e.target.value = '';
      if (file && idx >= 0) await loadDjPadFile(idx, file);
    };
  }
  pads.forEach((pad, i) => {
    const b = uiDoc().createElement('button');
    b.type = 'button';
    b.className = 'dj-minipad';
    b.dataset.idx = i;
    b.title = pad.hasAudio
      ? `${pad.name} を発音／停止（長押し／右クリックで編集）`
      : `${pad.name} は空です。タップで音声を設定`;
    let longTimer = null;
    let longFired = false;
    b.addEventListener('pointerdown', () => {
      longFired = false;
      longTimer = setTimeout(() => { longTimer = null; longFired = true; editDjPad(i); }, 550);
    });
    const cancelLong = () => { if (longTimer) { clearTimeout(longTimer); longTimer = null; } };
    b.addEventListener('pointerup', cancelLong);
    b.addEventListener('pointerleave', cancelLong);
    b.addEventListener('pointercancel', cancelLong);
    b.addEventListener('contextmenu', (e) => { e.preventDefault(); cancelLong(); editDjPad(i); });
    b.addEventListener('dragover', (e) => { e.preventDefault(); b.classList.add('drag-over'); });
    b.addEventListener('dragleave', () => b.classList.remove('drag-over'));
    b.addEventListener('drop', async (e) => {
      e.preventDefault();
      b.classList.remove('drag-over');
      const file = e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) await loadDjPadFile(i, file);
    });
    b.onclick = async () => {
      if (longFired) { longFired = false; return; }
      if (!pad.hasAudio) {
        djPadPendingIdx = i;
        const input = $('dj-minipad-file');
        if (input) input.click();
        return;
      }
      const wasPlaying = activeVoices.has(pad.id);
      await ensureAudio();
      await togglePad(pad);
      refreshDjMiniPads();
      if (!wasPlaying && !activeVoices.has(pad.id)) {
        uiAlert(`「${pad.name}」の音声データが見つかりませんでした。\n長押し／右クリックの編集から音声を設定し直してください。`);
      }
    };
    wrap.appendChild(b);
  });
  refreshDjMiniPads();
}
function refreshDjMiniPads() {
  const wrap = $('dj-minipads');
  if (!wrap) return;
  const pads = djPads();
  wrap.querySelectorAll('.dj-minipad').forEach((b, i) => {
    const pad = pads[i];
    if (!pad) return;
    b.textContent = pad.hasAudio ? pad.name : `＋ ${pad.name}`;
    b.classList.toggle('on', activeVoices.has(pad.id));
    b.classList.toggle('empty', !pad.hasAudio);
  });
}
function bindDjDisc(no) {
  const el = $(`dj${no}-disc`);
  if (!el) return;
  let pid = null;
  const angleOf = (e) => {
    const r = el.getBoundingClientRect();
    return Math.atan2(e.clientY - (r.top + r.height / 2), e.clientX - (r.left + r.width / 2));
  };
  el.addEventListener('pointerdown', async (e) => {
    await ensureAudio();
    const d = djDecks[no], eng = deckEngines[no];
    if (!eng || !d.buffer) return;
    pid = e.pointerId;
    try { el.setPointerCapture(pid); } catch {}
    d.scratching = true;
    eng.enterScratch(); // key-lock decks scratch with the vinyl engine
    d.wasPlayingBeforeScratch = d.playing;
    d.lastPointerAngle = angleOf(e);
    d.lastMoveAt = performance.now();
    eng.scratchRate = 0;
    eng.pushRate();
    if (!d.playing) eng.play(); // cue-scratch audition while paused
    el.classList.add('grabbing');
  });
  el.addEventListener('pointermove', (e) => {
    if (pid === null || e.pointerId !== pid) return;
    const d = djDecks[no], eng = deckEngines[no];
    if (!eng) return;
    const now = performance.now();
    const a = angleOf(e);
    let delta = a - d.lastPointerAngle;
    while (delta > Math.PI) delta -= 2 * Math.PI;
    while (delta < -Math.PI) delta += 2 * Math.PI;
    const dt = Math.max(1, now - d.lastMoveAt) / 1000;
    const revPerSec = (delta / (2 * Math.PI)) / dt;
    const target = Math.max(-4, Math.min(4, revPerSec / (1 / 1.8)));
    eng.scratchRate = eng.scratchRate * 0.45 + target * 0.55;
    eng.pushRate();
    d.lastPointerAngle = a;
    d.lastMoveAt = now;
  });
  const end = (e) => {
    if (pid === null || e.pointerId !== pid) return;
    pid = null;
    const d = djDecks[no], eng = deckEngines[no];
    d.scratching = false;
    el.classList.remove('grabbing');
    if (eng) {
      eng.scratchRate = 1;
      eng.pushRate();
      if (!d.wasPlayingBeforeScratch) { d.offset = eng.getPos(); eng.pause(); }
      else eng.exitScratch(); // back to key-lock playback if that mode is on
    }
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
}
// Full-screen / landscape turntable layout toggle. Fullscreen and
// orientation lock are best-effort: if the browser rejects them the
// .dj-wide class alone still switches to the turntable layout.
let djWideOn = false;
async function toggleDjLayout() {
  const modal = $('modal-dj');
  const card = modal ? modal.querySelector('.dj-card') : null;
  djWideOn = !djWideOn;
  if (card) card.classList.toggle('dj-wide', djWideOn);
  if (modal) modal.classList.toggle('dj-wide', djWideOn);
  const btn = $('dj-layout-btn');
  if (btn) btn.textContent = djWideOn ? '📱 通常レイアウト' : '🖥 横長/全画面';
  if (djWideOn) {
    try { if (modal && modal.requestFullscreen && !document.fullscreenElement) await modal.requestFullscreen(); } catch {}
    try { if (screen.orientation && screen.orientation.lock) await screen.orientation.lock('landscape'); } catch {}
  } else {
    try { if (document.fullscreenElement) await document.exitFullscreen(); } catch {}
    try { if (screen.orientation && screen.orientation.unlock) screen.orientation.unlock(); } catch {}
  }
}
function bindDjDeckEvents() {
  const syncTargetEl = $('dj-sync-target');
  if (syncTargetEl) syncTargetEl.onchange = (e) => {
    state.dj = normalizeDj(state.dj);
    state.dj.syncTarget = e.target.value;
    applyDjParams(); saveMeta();
  };
  for (const no of [1, 2]) {
    bindDjDisc(no);
    const syncSw = $(`dj${no}-sync`);
    if (syncSw) syncSw.onchange = async (e) => {
      const val = !!e.target.checked; // capture before any await (applyDjSync rewrites .checked from state)
      await ensureAudio();
      state.dj = normalizeDj(state.dj);
      if (no === 1) state.dj.syncDeck1 = val; else state.dj.syncDeck2 = val;
      applyDjParams(); saveMeta();
    };
    const loopSw = $(`dj${no}-loop`);
    if (loopSw) loopSw.onchange = (e) => {
      state.dj = normalizeDj(state.dj);
      if (no === 1) state.dj.loopDeck1 = !!e.target.checked; else state.dj.loopDeck2 = !!e.target.checked;
      saveMeta(); renderDjDecks();
    };
    const renameBtn = $(`dj${no}-rename`);
    if (renameBtn) renameBtn.onclick = () => renameDjListPrompt(no);
    $(`dj${no}-play`).onclick = async () => {
      await ensureAudio();
      const d = djDecks[no];
      if (d.playing) pauseDjDeck(no);
      else if (d.buffer) playDjDeck(no);
      else { const t = djDeckTracks(no)[0]; if (t) loadDjTrack(no, t.id, true); }
    };
    $(`dj${no}-cue`).onclick = () => cueDjDeck(no);
    $(`dj${no}-a`).onclick = () => setDjAB(no, 'A');
    $(`dj${no}-b`).onclick = () => setDjAB(no, 'B');
    $(`dj${no}-ab-clear`).onclick = () => clearDjAB(no);
    $(`dj${no}-bpm`).onclick = () => estimateDjDeckBpm(no, true);
    $(`dj${no}-add`).onclick = () => $(`dj${no}-file`).click();
    $(`dj${no}-file`).onchange = async (e) => { await addDjTracks(no, [...e.target.files]); e.target.value = ''; };
  }
  const alignBtn = $('dj-beat-align');
  if (alignBtn) alignBtn.onclick = async () => { await ensureAudio(); beatAlignDecks(); };
  const layoutBtn = $('dj-layout-btn');
  if (layoutBtn) layoutBtn.onclick = () => toggleDjLayout();
  document.querySelectorAll('.dj-factor-btn').forEach((fb) => {
    fb.onclick = async () => {
      await ensureAudio();
      state.dj = normalizeDj(state.dj);
      const no = Number(fb.dataset.deck), f = Number(fb.dataset.factor);
      if (no === 1) state.dj.syncFactor1 = f; else state.dj.syncFactor2 = f;
      applyDjParams(); saveMeta();
    };
  });
  for (const no of [1, 2]) {
    const pm = $(`dj${no}-pitch-mode`);
    if (pm) pm.onchange = async (e) => {
      const next = e.target.checked ? 'key' : 'vinyl'; // capture before any await
      await ensureAudio();
      state.dj = normalizeDj(state.dj);
      if (no === 1) state.dj.pitchMode1 = next; else state.dj.pitchMode2 = next;
      applyDjParams(); saveMeta();
    };
  }
  const xf = $('dj-xfade');
  if (xf) xf.oninput = (e) => {
    state.dj = normalizeDj(state.dj);
    state.dj.xfade = parseFloat(e.target.value);
    updateXfadeFill(state.dj.xfade);
    applyDjParams();
  };
  if (xf) xf.onchange = () => saveMeta();
  const xc = $('dj-xfade-center');
  if (xc) xc.onclick = () => {
    state.dj = normalizeDj(state.dj);
    state.dj.xfade = 0;
    if (xf) xf.value = 0;
    updateXfadeFill(0);
    applyDjParams(); saveMeta();
  };
}


function bindDjEvents() {
  bindDjDeckEvents();
  const upd = (fn) => { state.dj = normalizeDj(state.dj); fn(state.dj); applyDjParams(); saveMeta(); };
  const djEnableEl = $('dj-enable');
  if (djEnableEl && 'checked' in djEnableEl) djEnableEl.onchange = async (e) => { const val = !!e.target.checked; await ensureAudio(); upd((dj) => { dj.enabled = val; if (dj.enabled) djResetBeat(); }); };
  else if (djEnableEl) djEnableEl.onclick = async () => { await ensureAudio(); upd((dj) => { dj.enabled = !dj.enabled; if (dj.enabled) djResetBeat(); }); };
  $('dj-tap').onclick = async () => { await ensureAudio(); djTapTempo(); };
  $('dj-beat-reset').onclick = async () => { await ensureAudio(); djResetBeat(); };
  $('dj-bpm-slider').oninput = (e) => upd((dj) => { dj.bpm = parseFloat(e.target.value); });
  $('dj-bpm-minus').onclick = () => upd((dj) => { dj.bpm = Math.max(50, dj.bpm - 1); });
  $('dj-bpm-plus').onclick = () => upd((dj) => { dj.bpm = Math.min(220, dj.bpm + 1); });
  document.querySelectorAll('.dj-mode-btn').forEach((b) => {
    b.onclick = async () => { await ensureAudio(); upd((dj) => { dj.glitchMode = Number(b.dataset.mode); }); };
  });
  $('dj-filter-hold').onchange = (e) => upd((dj) => { dj.filterHold = e.target.checked; });
  $('dj-glitch-hold').onchange = (e) => upd((dj) => { dj.glitchHold = e.target.checked; });
  $('dj-quantize').onchange = (e) => upd((dj) => { dj.quantize = e.target.checked; });
  const delayEnableEl = $('dj-delay-enable');
  if (delayEnableEl) delayEnableEl.onchange = (e) => {
    const val = !!e.target.checked; // capture before upd() re-syncs the UI
    // v17: on/off and fader values are independent. Toggling never moves
    // Mix/Feedback, and moving a fader never toggles the delay.
    upd((dj) => { dj.delayEnabled = val; });
  };
  $('dj-delay-sync').onchange = (e) => upd((dj) => { dj.delaySync = e.target.checked; });
  $('dj-delay-div').onchange = (e) => upd((dj) => { dj.delayDiv = parseInt(e.target.value, 10); });
  $('dj-delay-fb').oninput = (e) => upd((dj) => { dj.delayFeedback = parseFloat(e.target.value); });
  $('dj-delay-mix').oninput = (e) => upd((dj) => { dj.delayMix = parseFloat(e.target.value); });

  const applyFilterTouch = (nx, ny) => upd((dj) => {
    dj.filterX = nx * 2 - 1;
    dj.filterY = 1 - ny;
    if (!dj.enabled) dj.enabled = true;
  });
  bindDjXyPad('dj-filter-pad', {
    onDown: async (nx, ny) => { await ensureAudio(); applyFilterTouch(nx, ny); },
    onMove: applyFilterTouch,
    onUp: () => { const dj = normalizeDj(state.dj); if (!dj.filterHold) upd((d) => { d.filterX = 0; }); }
  });
  const applyGlitchTouch = (nx, ny) => {
    state.dj = normalizeDj(state.dj);
    state.dj.glitchDiv = Math.round(nx * (DJ_DIVISIONS.length - 1));
    state.dj.glitchMix = 1 - ny;
    applyDjParams();
  };
  bindDjXyPad('dj-glitch-pad', {
    onDown: async (nx, ny) => { await ensureAudio(); state.dj = normalizeDj(state.dj); if (!state.dj.enabled) { state.dj.enabled = true; applyDjParams(); } applyGlitchTouch(nx, ny); setDjGlitchActive(true); },
    onMove: (nx, ny) => { applyGlitchTouch(nx, ny); },
    onUp: () => { const dj = normalizeDj(state.dj); if (!dj.glitchHold) { setDjGlitchActive(false); saveMeta(); } }
  });
}

// ===== 12. FXモーダル =====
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
  setTimeout(refreshOrbitTimer, 0);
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
    const blkFlag = FX_BLOCK_FLAGS[key];
    const blockOff = blkFlag ? fx[blkFlag] === false : (key === 'binaural' && fx.binEnabled === false);
    chip.className = 'fx-order-node' + (blockOff ? ' fx-off' : '');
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
  $('val-dist').textContent = `${fx.dist}%`;
  $('val-bit-depth').textContent = `${fx.bitDepth}bit`;
  $('val-bit-rate').textContent = `${fx.bitRate}x`;
  $('val-pitch').textContent = `${fx.pitch > 0 ? '+' : ''}${fx.pitch}半音`;
  $('val-formant').textContent = `${fx.formant > 0 ? '+' : ''}${fx.formant}`;
  $('val-delay-time').textContent = `${Math.round(fx.delayTime * 1000)}ms`;
  $('val-delay-mix').textContent = `${Math.round(fx.delayMix * 100)}%`;
  $('val-reverb-mix').textContent = `${Math.round(fx.reverbMix * 100)}%`;

  // --- v2 controls (guarded: older cached HTML without these ids is ignored) ---
  const setV = (id, v) => { const el = $(id); if (el) el.value = v; };
  const setT = (id, t) => { const el = $(id); if (el) el.textContent = t; };
  setV('fx-eq-lowmid-freq', fx.eqLowMidFreq ?? 400); setV('fx-eq-lowmid', fx.eqLowMid ?? 0);
  setV('fx-eq-highmid-freq', fx.eqHighMidFreq ?? 2500); setV('fx-eq-highmid', fx.eqHighMid ?? 0);
  setV('fx-comp-knee', fx.compKnee ?? 18); setV('fx-comp-attack', fx.compAttack ?? 0.01);
  setV('fx-comp-release', fx.compRelease ?? 0.24); setV('fx-comp-makeup', fx.compMakeup ?? 0);
  setV('fx-delay-feedback', fx.delayFeedback ?? 0.35); setV('fx-delay-damping', fx.delayDamping ?? 6500);
  setV('fx-reverb-predelay', fx.reverbPredelay ?? 0.02); setV('fx-reverb-damping', fx.reverbDamping ?? 0.55);
  setT('val-eq-lowmid-freq', `${fx.eqLowMidFreq ?? 400}Hz`); setT('val-eq-lowmid', `${fx.eqLowMid ?? 0}dB`);
  setT('val-eq-highmid-freq', `${fx.eqHighMidFreq ?? 2500}Hz`); setT('val-eq-highmid', `${fx.eqHighMid ?? 0}dB`);
  setT('val-comp-knee', `${fx.compKnee ?? 18}dB`); setT('val-comp-attack', `${Math.round((fx.compAttack ?? 0.01) * 1000)}ms`);
  setT('val-comp-release', `${Math.round((fx.compRelease ?? 0.24) * 1000)}ms`); setT('val-comp-makeup', `${fx.compMakeup ?? 0}dB`);
  setT('val-delay-feedback', `${Math.round((fx.delayFeedback ?? 0.35) * 100)}%`); setT('val-delay-damping', `${fx.delayDamping ?? 6500}Hz`);
  setT('val-reverb-predelay', `${Math.round((fx.reverbPredelay ?? 0.02) * 1000)}ms`); setT('val-reverb-damping', `${Math.round((fx.reverbDamping ?? 0.55) * 100)}%`);
  // binaural
  const binEn = $('fx-bin-enable'); if (binEn) binEn.checked = fx.binEnabled ?? true;
  // Per-block ON/OFF toggles (v13)
  const setChk = (id, v) => { const el = $(id); if (el) el.checked = v !== false; };
  setChk('fx-eq-enable', fx.eqEnabled); setChk('fx-comp-enable', fx.compEnabled);
  setChk('fx-dist-enable', fx.distEnabled); setChk('fx-crusher-enable', fx.crusherEnabled);
  setChk('fx-pitch-enable', fx.pitchEnabled); setChk('fx-space-enable', fx.spaceEnabled);
  setChk('fx-delay-enable', fx.delayEnabled); setChk('fx-reverb-enable', fx.reverbEnabled);
  setV('fx-bin-mode', fx.binMode || 'hrtf');
  setV('fx-bin-azimuth', fx.binAzimuth ?? 0); setV('fx-bin-elevation', fx.binElevation ?? 0);
  setV('fx-bin-distance', fx.binDistance ?? 1.2); setV('fx-bin-room', fx.binRoom ?? 0.25);
  setV('fx-bin-crossfeed', fx.binCrossfeed ?? 0.35); setV('fx-bin-orbit', fx.binOrbit ?? 0);
  setV('fx-bin-head', fx.binHeadScale ?? 1.0);
  setT('val-bin-azimuth', `${fx.binAzimuth ?? 0}°`); setT('val-bin-elevation', `${fx.binElevation ?? 0}°`);
  setT('val-bin-distance', `${(fx.binDistance ?? 1.2)}m`); setT('val-bin-room', `${Math.round((fx.binRoom ?? 0.25) * 100)}%`);
  setT('val-bin-crossfeed', `${Math.round((fx.binCrossfeed ?? 0.35) * 100)}%`); setT('val-bin-orbit', `${fx.binOrbit ?? 0}°/s`);
  setT('val-bin-head', `${(fx.binHeadScale ?? 1).toFixed(2)}x`);
  const acc = $('fx-accel-status');
  if (acc && !acc.dataset.done) {
    acc.dataset.done = '1';
    try { acc.textContent = detectAccelCapabilities().summary; }
    catch (e) { console.warn('capability probe failed:', e); acc.textContent = '対応状況: 取得失敗'; }
  }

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
    ['fx-delay-time', 'delayTime'], ['fx-delay-mix', 'delayMix'], ['fx-reverb-mix', 'reverbMix'],
    ['fx-eq-lowmid-freq', 'eqLowMidFreq'], ['fx-eq-lowmid', 'eqLowMid'],
    ['fx-eq-highmid-freq', 'eqHighMidFreq'], ['fx-eq-highmid', 'eqHighMid'],
    ['fx-comp-knee', 'compKnee'], ['fx-comp-attack', 'compAttack'],
    ['fx-comp-release', 'compRelease'], ['fx-comp-makeup', 'compMakeup'],
    ['fx-delay-feedback', 'delayFeedback'], ['fx-delay-damping', 'delayDamping'],
    ['fx-reverb-predelay', 'reverbPredelay'], ['fx-reverb-damping', 'reverbDamping'],
    ['fx-bin-azimuth', 'binAzimuth'], ['fx-bin-elevation', 'binElevation'],
    ['fx-bin-distance', 'binDistance'], ['fx-bin-room', 'binRoom'],
    ['fx-bin-crossfeed', 'binCrossfeed'], ['fx-bin-orbit', 'binOrbit'],
    ['fx-bin-head', 'binHeadScale']
  ];
  map.forEach(([id, key]) => {
    const el = $(id); if (!el) return;
    el.oninput = async (e) => {
      await ensureAudio();
      const fx = getTargetFxObj();
      fx[key] = parseFloat(e.target.value);
      syncFxUiFromState();
      applyCurrentTargetFxRealtime(false);
      saveMeta();
    };
  });
  const binModeEl = $('fx-bin-mode');
  if (binModeEl) binModeEl.onchange = async (e) => {
    await ensureAudio();
    const fx = getTargetFxObj();
    fx.binMode = e.target.value;
    syncFxUiFromState();
    applyCurrentTargetFxRealtime(false);
    saveMeta();
  };
  const binEnEl = $('fx-bin-enable');
  if (binEnEl) binEnEl.onchange = async (e) => {
    const on = !!e.target.checked; // capture before await (v10 race)
    await ensureAudio();
    const fx = getTargetFxObj();
    fx.binEnabled = on;
    applyCurrentTargetFxRealtime(false);
    renderFxOrderFlow();
    saveMeta();
  };
  // Per-block ON/OFF toggles (v13). Capture checked BEFORE await:
  // syncFxUiFromState writes .checked back from state and would stomp a
  // just-toggled switch whose handler had not resumed yet (v10 race).
  const blockToggles = [
    ['fx-eq-enable', 'eqEnabled'], ['fx-comp-enable', 'compEnabled'],
    ['fx-dist-enable', 'distEnabled'], ['fx-crusher-enable', 'crusherEnabled'],
    ['fx-pitch-enable', 'pitchEnabled'], ['fx-space-enable', 'spaceEnabled'],
    ['fx-delay-enable', 'delayEnabled'], ['fx-reverb-enable', 'reverbEnabled']
  ];
  blockToggles.forEach(([id, flag]) => {
    const el = $(id); if (!el) return;
    el.onchange = async (e) => {
      const on = !!e.target.checked;
      await ensureAudio();
      const fx = getTargetFxObj();
      fx[flag] = on;
      applyCurrentTargetFxRealtime(false);
      renderFxOrderFlow();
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
  if (Array.isArray(json.djPads)) {
    state.djPads = normalizeDjPads(json.djPads);
    for (let p = 0; p < state.djPads.length; p++) {
      const src = json.djPads[p] || {};
      const dst = state.djPads[p];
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
        await dbSet('audio', dst.id, await audioRes.arrayBuffer());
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
  renderDjMiniPads();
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

      const exportPads = [];
      for (const tab of exportState.tabs) exportPads.push(...tab.pads);
      if (Array.isArray(exportState.djPads)) exportPads.push(...exportState.djPads);
      for (let p = 0; p < exportPads.length; p++) {
        {
          const pad = exportPads[p];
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
  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
    navigator.serviceWorker.register('./sw.js').catch(console.warn);
  }
  if (location.protocol === 'file:') {
    const note = document.createElement('div');
    note.style.cssText = 'padding:6px 10px;font-size:12px;background:#3a2b12;color:#ffd166;text-align:center;';
    note.textContent = '📁 file:// スタンドアロン動作中：Service Worker は無効、保存は localStorage / メモリ限定（音声データは再読込で消える場合があります）。グリッチは互換エンジンで動作します。';
    const shell = document.getElementById('app');
    if (shell) shell.prepend(note);
  }

  // v9: a corrupt/legacy saved state (or a storage failure) must not
  // abort init — fall back to defaults and keep binding the UI.
  let saved = null;
  try {
    saved = await dbGet('meta', 'appState');
  } catch (e) {
    console.warn('saved state load failed, using defaults:', e);
  }
  try {
  if (saved && saved.tabs) {
    state = Object.assign(createDefaultState(), saved);
    state.micFx = normalizeFx(saved.micFx || saved.fx);
    state.dj = normalizeDj(saved.dj);
    state.djLib = normalizeDjLib(saved.djLib);
    state.djPads = normalizeDjPads(saved.djPads);
    // ★古いバージョンの値('sender'/'receiver')をマイグレーション補正
    if (!['host', 'guest'].includes(state.lastRtcRole)) state.lastRtcRole = 'host';
    if (!['send', 'recv', 'duplex'].includes(state.lastCommMode)) state.lastCommMode = 'duplex';
    state.micChannel = normalizeMicChannel(state.micChannel);
    state.tabs.forEach((tab) => {
      tab.pads.forEach((p) => { p.fx = normalizeFx(p.fx); });
    });
  }
  } catch (e) {
    console.warn('saved state migration failed, using defaults:', e);
    state = createDefaultState();
  }

  // v9: run each init phase in isolation. Before this, a single throw
  // (the detectAccelCapabilities "Illegal invocation") aborted init()
  // here and left every button/modal handler below unbound.
  const step = (name, fn) => { try { fn(); } catch (e) { console.error(`init step "${name}" failed:`, e); } };
  step('applyUiScale', () => applyUiScale(state.uiScale || 1.0));
  step('renderTabs', renderTabs);
  step('renderGrid', renderGrid);
  step('updatePlaylistUI', updatePlaylistUI);
  step('syncFxUiFromState', syncFxUiFromState);
  step('bindFxEvents', bindFxEvents);
  step('bindStorageEvents', bindStorageEvents);
  step('updateCommVisuals', updateCommVisuals);
  step('progressLoop', progressLoop);

  $('ui-scale').oninput = (e) => applyUiScale(parseFloat(e.target.value));
  $('ui-scale').onchange = () => saveMeta();
  $('btn-ui-scale-reset').onclick = () => {
    applyUiScale(1.0);
    saveMeta();
  };

  $('btn-dj').onclick = async () => {
    // v9: open the modal FIRST. Audio init must never gate UI visibility.
    $('modal-dj').classList.remove('hidden');
    await ensureAudio();
    syncDjUi();
    renderDjDecks();
    renderDjMiniPads();
    refreshDjMiniPads();
    startDjDisplay();
  };
  try { bindDjEvents(); } catch (e) { console.error('bindDjEvents failed:', e); }
  try { syncDjUi(); } catch (e) { console.error('syncDjUi failed:', e); }
  $('btn-mic').onclick = toggleMic;
  document.querySelectorAll('.mic-seg-btn').forEach((b) => {
    b.onclick = () => setMicChannel(b.dataset.micCh);
  });
  syncMicChannelUi();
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
    const llcEl = $('rtc-low-latency');
    if (llcEl) llcEl.checked = state.lowLatencyComm === true;
    $('host-invite-block').classList.toggle('hidden', safeRole !== 'host');
    renderCommMixer();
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
  const llTgl = $('rtc-low-latency');
  if (llTgl) llTgl.onchange = (e) => {
    state.lowLatencyComm = !!e.target.checked;
    saveMeta();
    peers.forEach((p) => applyLowLatencyToReceivers(p.pc));
    setRtcStatusAll(state.lowLatencyComm ? '低遅延モード ON（接続中のジッタバッファは即時、Opus 10ms化は次の接続から）' : '低遅延モード OFF');
  };
  const mo = $('btn-manual-offer');
  if (mo) mo.onclick = async () => { try { await createManualOffer(); } catch (e) { setRtcStatusAll('手動接続エラー: ' + e.message); } };
  const ma = $('btn-manual-apply');
  if (ma) ma.onclick = async () => { try { await applyManualInput(); } catch (e) { setRtcStatusAll('手動接続エラー: ' + e.message); } };
  const mc = $('btn-manual-copy');
  if (mc) mc.onclick = async () => {
    const out = $('manual-out');
    if (!out || !out.value) return uiAlert('先に接続情報を作成してください');
    out.select();
    let copied = false;
    try { await navigator.clipboard.writeText(out.value); copied = true; } catch {}
    if (!copied) { try { copied = document.execCommand('copy'); } catch {} }
    setRtcStatusAll(copied ? '接続情報をコピーしました' : 'コピーできませんでした（欄の内容を手動でコピーしてください）');
  };
  const ms = $('btn-manual-scan');
  if (ms) ms.onclick = () => startManualScan();
  const mss = $('btn-manual-scan-stop');
  if (mss) mss.onclick = () => stopManualScan();
  $('btn-rtc-disconnect-modal').onclick = () => disconnectRtc();

  try { setupGuestModeFromUrl(); } catch (e) { console.warn('guest mode setup failed:', e); }
}

// v9 safety net: modal closing must work even if some init phase or
// per-button binding failed. Delegated handlers registered at top
// level (independent of init): any .btn-close[data-close] click hides
// its modal, and Esc hides the topmost visible modal.
document.addEventListener('click', (e) => {
  const btn = e.target && e.target.closest ? e.target.closest('.btn-close[data-close]') : null;
  if (!btn) return;
  const target = document.getElementById(btn.dataset.close);
  if (target) target.classList.add('hidden');
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  const visible = [...document.querySelectorAll('[id^="modal-"]')].filter((m) => !m.classList.contains('hidden'));
  if (visible.length) visible[visible.length - 1].classList.add('hidden');
});

init().catch((e) => console.error('init failed (UI safety net still active):', e));
