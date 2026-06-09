"use strict";

// --- CONSTANTS ---
const THEME_FALLBACK = "#00000030";

const NUM_ZONES = 6;
const MAX_POINTS = 30;
const MIN_TRI_RENDER_PX = 64; // skip tiny triangles (area in px²)
const MAX_DPR = 1.5; // cap pixel density for GPU headroom
const GRID_COLS = 5;
const GRID_ROWS = 2;

// Sky column keyframes (synced to bgVideo.currentTime % bgVideo.duration)
const SKY_GROW_START = 24;
const SKY_GROW_END = 29;
const SKY_AT_35 = 35;
const SKY_AT_40 = 40;
const SKY_AT_43 = 43;
const SKY_EXIT_END = 49;
const BG_DURATION_FALLBACK = 72.192;

const THEME_WATER = 0;
const THEME_LEAVES = 1;
const THEME_SKY = 2;
const SKY_COVER_ZOOM = 1.08; // extra zoom so triangles stay filled after letterbox trim
const NUM_THEMES = 3;

const THEME_VIDEO_POOLS = [
  [
    "media/soundtoy_rush/water/water01.mp4",
    "media/soundtoy_rush/water/water02.mp4",
    "media/soundtoy_rush/water/water03.mp4",
  ],
  [
    "media/soundtoy_rush/leaves/leaf01.mp4",
    "media/soundtoy_rush/leaves/leaf02.mp4",
    "media/soundtoy_rush/leaves/leaf03.mp4",
  ],
  ["media/soundtoy_rush/sky/sky01.mp4", "media/soundtoy_rush/sky/sky02.mp4"],
];
const ALL_CLIP_SRCS = THEME_VIDEO_POOLS.flat();
const POOL_PRELOAD_GAP_MS = 350;

const AUDIO_SONS = "media/sons";
const STEM_AUDIO_SRCS = [
  `${AUDIO_SONS}/water01.wav`,
  `${AUDIO_SONS}/water02.wav`,
  `${AUDIO_SONS}/water03.wav`,
  `${AUDIO_SONS}/leaf01.wav`,
  `${AUDIO_SONS}/leaf02.wav`,
  `${AUDIO_SONS}/leaf03.wav`,
  `${AUDIO_SONS}/sky01.wav`,
  `${AUDIO_SONS}/sky02.wav`,
];
const STEM_AUDIO_SKY_ALT = `${AUDIO_SONS}/sky02.wav`;

function videoToAudioSrc(videoSrc) {
  const base = videoSrc.split("/").pop().replace(".mp4", "");
  return `${AUDIO_SONS}/${base}.wav`;
}

// quand on atteint ce nombre de points, la scène se relance (restart).
// élevé mais raisonnable (sous MAX_POINTS).
const RESTART_POINTS = 26;
const RESTART_DOT_FADE_MS = 650;
const RESTART_DOT_STAGGER_MS = 130;
const RESTART_PAGE_FADE_MS = 900;
const RESTART_FADE_KEY = "restartFadeIn";
const AUDIO_UNLOCK_KEY = "audioUnlocked";
const MASTER_VOLUME = 2.5;
const STEM_AREA_GAIN = 35;
const STEM_THEME_FLOOR = 0.65; // niveau mini quand un stem thème est actif
let restarting = false;
let restartAnim = null;

// --- VIDEO SOURCES (visuel uniquement, muettes) ---
const bgVideo = document.getElementById("bgVideo");

// one hidden <video> + frame buffer per clip URL; each triangle picks from theme pools
const clipVideos = new Map();
const clipFrames = new Map();
const triClip = new Map(); // "id-id-id" -> { src, theme }
let poolPreloadTimer = null;

let compositeCanvas = null;
let compositeCtx = null;
let retriangulatePending = false;

const SKY_RECORDING_STORAGE_KEY = "skyRecording";
const SKY_RECORDING_URL = "media/sky-recording/sky-recording.json";
let recordMode = false;
let skyRecording = null;
let recordEvents = [];
let recordLiveCols = new Set();

// --- AUDIO STEMS (media/sons, alignés sur les clips vidéo) ---
const stems = [];
const stemIndexBySrc = new Map();
const stemStates = [];
const stemGains = [];
const stemFilters = [];
const stemWobble = [];
const stemCombs = [];

// --- WEB AUDIO ---
let audioCtx = null;
let masterGain = null;
let waterLFO = null;

function ensureStemAudio(src) {
  const existing = stemIndexBySrc.get(src);
  if (existing !== undefined) return stems[existing];

  const a = document.createElement("audio");
  a.src = src;
  a.preload = "metadata";
  a.loop = true;
  a.className = "media-hidden";
  document.body.appendChild(a);

  const idx = stems.length;
  stems.push(a);
  stemIndexBySrc.set(src, idx);
  stemStates.push(false);
  stemGains.push(null);
  stemFilters.push(null);
  stemWobble.push(null);
  stemCombs.push(null);
  return a;
}

function initStems() {
  for (const src of STEM_AUDIO_SRCS) ensureStemAudio(src);
}

// --- CANVAS / STATE ---
const canvas = document.getElementById("canvas");
const ctx = canvas.getContext("2d", { alpha: false, willReadFrequently: true });

let W = 0,
  H = 0,
  CX = 0,
  CY = 0,
  MAXR = 0;

let points = [];
let triangles = [];

let dragging = null,
  hovered = null;
let dragEffectStartTime = 0;

let touchStartTime = 0,
  touchStartPos = null;

let started = false;

// --- CANVAS RESIZE ---
function resize() {
  const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
  W = window.innerWidth;
  H = window.innerHeight;
  canvas.width = Math.floor(W * dpr);
  canvas.height = Math.floor(H * dpr);
  canvas.style.width = W + "px";
  canvas.style.height = H + "px";
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  CX = W / 2;
  CY = H / 2;
  MAXR = Math.sqrt(CX * CX + CY * CY);

  if (!compositeCanvas) {
    compositeCanvas = document.createElement("canvas");
    compositeCtx = compositeCanvas.getContext("2d", {
      alpha: false,
      willReadFrequently: true,
    });
  }
  compositeCanvas.width = W;
  compositeCanvas.height = H;

  for (const p of points) p.update(true);
  retriangulate();
}

// --- ZONE CALC (audio stems only) ---
function zoneAt(x, y) {
  const dx = x - CX,
    dy = y - CY;
  const d = Math.sqrt(dx * dx + dy * dy);
  const t = d / MAXR;
  return Math.min(NUM_ZONES - 1, Math.max(0, Math.floor(t * NUM_ZONES)));
}

function getCycleDuration() {
  return bgVideo?.duration > 0 ? bgVideo.duration : BG_DURATION_FALLBACK;
}

function cycleTime() {
  const t =
    bgVideo && Number.isFinite(bgVideo.currentTime) ? bgVideo.currentTime : 0;
  const dur = getCycleDuration();
  return ((t % dur) + dur) % dur;
}

// 0-indexed column indices where sky is active at time t (hard-coded fallback)
function defaultSkyColsAtTime(t) {
  if (t < SKY_GROW_START) return [];

  if (t < SKY_GROW_END) {
    const step = Math.min(
      2,
      Math.floor(((t - SKY_GROW_START) / (SKY_GROW_END - SKY_GROW_START)) * 3),
    );
    if (step === 0) return [3]; // col 4
    if (step === 1) return [2]; // col 3
    return [1]; // col 2
  }

  if (t < SKY_AT_35) return [1]; // col 2
  if (t < SKY_AT_40) return [1, 2]; // cols 2,3
  if (t < SKY_AT_43) return [1, 2, 3]; // cols 2,3,4

  if (t < SKY_EXIT_END) {
    const local = t - SKY_AT_43;
    const span = SKY_EXIT_END - SKY_AT_43;
    if (local < span / 4) return [2, 3]; // snap cols 3,4
    if (local < span / 2) return [2]; // col 3
    if (local < (span * 3) / 4) return [3]; // col 4
    return []; // outside
  }

  return [];
}

function replaySkyColsFromEvents(events, t) {
  const cols = new Set();
  if (!events) return [];
  for (const e of events) {
    if (e.t > t) break;
    if (cols.has(e.col)) cols.delete(e.col);
    else cols.add(e.col);
  }
  return [...cols];
}

function skyColsAtTime(t) {
  if (recordMode) return replaySkyColsFromEvents(recordEvents, t);
  if (skyRecording?.events?.length)
    return replaySkyColsFromEvents(skyRecording.events, t);
  return defaultSkyColsAtTime(t);
}

function skyTimeForLookup() {
  if (recordMode) {
    return bgVideo && Number.isFinite(bgVideo.currentTime)
      ? bgVideo.currentTime
      : 0;
  }
  return cycleTime();
}

function isSkyColumn(col) {
  return skyColsAtTime(skyTimeForLookup()).includes(col);
}

function toggleSkyColumn(col) {
  if (!recordMode || col < 0 || col >= GRID_COLS) return;
  const t = bgVideo?.currentTime ?? 0;
  recordEvents.push({ t, col });
  if (recordLiveCols.has(col)) recordLiveCols.delete(col);
  else recordLiveCols.add(col);
}

function downloadSkyRecording(data) {
  const blob = new Blob([JSON.stringify(data, null, 2)], {
    type: "application/json",
  });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "sky-recording.json";
  a.click();
  URL.revokeObjectURL(a.href);
}

function finishSkyRecording() {
  if (!recordMode) return;

  recordEvents.sort((a, b) => a.t - b.t);
  const data = {
    version: 1,
    duration: bgVideo?.duration > 0 ? bgVideo.duration : getCycleDuration(),
    events: recordEvents.slice(),
  };

  skyRecording = data;
  try {
    localStorage.setItem(SKY_RECORDING_STORAGE_KEY, JSON.stringify(data));
  } catch (e) {}

  downloadSkyRecording(data);

  recordMode = false;
  recordEvents = [];
  recordLiveCols.clear();

  if (bgVideo) {
    bgVideo.loop = true;
    bgVideo.pause();
  }

  const btn = document.getElementById("recordSky");
  if (btn) {
    btn.classList.remove("recording");
    btn.textContent = "Record";
  }

  canvas.style.cursor = "crosshair";
}

async function startSkyRecording() {
  if (recordMode) return;

  recordMode = true;
  recordEvents = [];
  recordLiveCols.clear();
  dragging = null;

  for (const vid of clipVideos.values()) vid.pause();

  if (bgVideo) {
    bgVideo.loop = false;
    bgVideo.currentTime = 0;
    const p = bgVideo.play();
    if (p && p.catch) p.catch(() => {});
  }

  const btn = document.getElementById("recordSky");
  if (btn) {
    btn.classList.add("recording");
    btn.textContent = "Recording…";
  }

  canvas.style.cursor = "pointer";
}

async function loadSkyRecording() {
  try {
    const res = await fetch(SKY_RECORDING_URL);
    if (res.ok) {
      skyRecording = await res.json();
      if (skyRecording?.events) skyRecording.events.sort((a, b) => a.t - b.t);
      return;
    }
  } catch (e) {}

  try {
    const raw = localStorage.getItem(SKY_RECORDING_STORAGE_KEY);
    if (raw) {
      skyRecording = JSON.parse(raw);
      if (skyRecording?.events) skyRecording.events.sort((a, b) => a.t - b.t);
    }
  } catch (e) {}
}

function colAt(ccx) {
  const c = Math.floor((ccx / Math.max(1, W)) * GRID_COLS);
  return Math.min(GRID_COLS - 1, Math.max(0, c));
}

function isSkyClipSrc(src) {
  return THEME_VIDEO_POOLS[THEME_SKY].includes(src);
}

function getClipFrame(src) {
  if (!clipFrames.has(src)) {
    const canvas = document.createElement("canvas");
    clipFrames.set(src, {
      canvas,
      // pas de willReadFrequently : Chrome fige drawImage(video) sur canvas CPU
      ctx: canvas.getContext("2d"),
      w: 0,
      h: 0,
      contentRect: null,
      contentRectSrc: null,
    });
  }
  return clipFrames.get(src);
}

function ensureSkyVideoPump(src) {
  const vid = clipVideos.get(src);
  if (!vid || vid.__skyPumpActive) return;
  vid.__skyPumpActive = true;

  const tick = () => {
    if (!clipVideos.has(src)) {
      vid.__skyPumpActive = false;
      return;
    }
    if (vid.paused || vid.ended) safePlay(vid);
    if (typeof vid.requestVideoFrameCallback === "function") {
      vid.requestVideoFrameCallback(tick);
    } else {
      requestAnimationFrame(tick);
    }
  };

  if (typeof vid.requestVideoFrameCallback === "function") {
    vid.requestVideoFrameCallback(tick);
  } else {
    requestAnimationFrame(tick);
  }
}

function safePlay(v) {
  if (!v) return;
  const p = v.play();
  if (p && p.catch) p.catch(() => {});
}

function redrawClipFrame(src, v) {
  const frame = getClipFrame(src);
  if (!v.videoWidth || !v.videoHeight) return;
  if (frame.w !== v.videoWidth || frame.h !== v.videoHeight) {
    frame.w = v.videoWidth;
    frame.h = v.videoHeight;
    frame.canvas.width = frame.w;
    frame.canvas.height = frame.h;
    frame.contentRect = null;
    frame.contentRectSrc = null;
  }
  frame.ctx.drawImage(v, 0, 0, frame.w, frame.h);
}

function ensureClipVideo(src) {
  if (clipVideos.has(src)) return clipVideos.get(src);

  const v = document.createElement("video");
  v.preload = "auto";
  v.playsInline = true;
  v.muted = true;
  v.loop = true;
  v.src = src;
  v.className = "media-hidden";
  document.body.appendChild(v);

  const onFrameReady = () => {
    redrawClipFrame(src, v);
    safePlay(v);
  };

  v.addEventListener("loadeddata", onFrameReady, { passive: true });
  v.addEventListener("canplay", onFrameReady, { passive: true });
  v.addEventListener("stalled", () => safePlay(v), { passive: true });
  v.addEventListener(
    "error",
    () => {
      try {
        v.load();
      } catch (e) {}
      safePlay(v);
    },
    { passive: true },
  );

  clipVideos.set(src, v);
  getClipFrame(src);
  safePlay(v);
  if (isSkyClipSrc(src)) ensureSkyVideoPump(src);
  return v;
}

function pickRandomFromPool(pool, avoid) {
  if (!pool?.length) return null;
  if (pool.length === 1) return pool[0];
  let pick = pool[Math.floor(Math.random() * pool.length)];
  if (pick !== avoid) return pick;
  const alt = pool.filter((p) => p !== avoid);
  return alt[Math.floor(Math.random() * alt.length)];
}

function triKey(t) {
  return [t[0].id, t[1].id, t[2].id].sort((a, b) => a - b).join("-");
}

function clipForTriangle(t) {
  const ccx = (t[0].x + t[1].x + t[2].x) / 3;
  const ccy = (t[0].y + t[1].y + t[2].y) / 3;
  const theme = themeForTriangle(ccx, ccy);
  const key = triKey(t);
  let e = triClip.get(key);
  if (!e || e.theme !== theme) {
    const src = pickRandomFromPool(THEME_VIDEO_POOLS[theme], e?.src);
    e = { src, theme };
    triClip.set(key, e);
    if (src) ensureClipVideo(src);
  }
  return e.src;
}

function collectNeededClipSrcs() {
  const needed = new Set();
  for (const t of triangles) {
    const src = clipForTriangle(t);
    if (src) needed.add(src);
  }
  // keep sky decoders warm while sky columns are lit (hidden <video> throttling)
  if (skyColsAtTime(skyTimeForLookup()).length) {
    for (const src of THEME_VIDEO_POOLS[THEME_SKY]) needed.add(src);
  }
  return needed;
}

// thème vidéo : grille 5x2, sky columns animées sur la boucle bg
function themeForTriangle(ccx, ccy) {
  if (ccy >= H / 2) return THEME_WATER;
  if (isSkyColumn(colAt(ccx))) return THEME_SKY;
  return THEME_LEAVES;
}

// --- POINT CLASS ---
class Point {
  static _nextId = 0;

  constructor(x, y) {
    this.id = Point._nextId++;
    this.x = x;
    this.y = y;
    this.lastZone = -1;
    this.bornAt = performance.now();
    this.ghost = false;
    this.removing = false;
    this.removeStart = 0;
  }

  update(force) {
    this.lastZone = zoneAt(this.x, this.y);
  }

  dispose() {}
}

// --- DELAUNAY ---
function delaunay(pts) {
  if (pts.length < 3) return [];

  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;

  for (const p of pts) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }

  const range = Math.max(maxX - minX, maxY - minY, 1) * 20 + 1000;
  const mx = (minX + maxX) / 2,
    my = (minY + maxY) / 2;

  const sa = { x: mx - range, y: my - range, _s: true };
  const sb = { x: mx + range, y: my - range, _s: true };
  const sc = { x: mx, y: my + range, _s: true };

  let tris = [[sa, sb, sc]];

  for (const p of pts) {
    const bad = [];
    for (const t of tris) {
      if (inCircumcircle(p, t[0], t[1], t[2])) bad.push(t);
    }

    const polygon = [];
    for (let i = 0; i < bad.length; i++) {
      const t = bad[i];
      for (let j = 0; j < 3; j++) {
        const e0 = t[j],
          e1 = t[(j + 1) % 3];
        let shared = false;
        for (let k = 0; k < bad.length && !shared; k++) {
          if (k === i) continue;
          const t2 = bad[k];
          for (let m = 0; m < 3; m++) {
            const f0 = t2[m],
              f1 = t2[(m + 1) % 3];
            if ((e0 === f0 && e1 === f1) || (e0 === f1 && e1 === f0)) {
              shared = true;
              break;
            }
          }
        }
        if (!shared) polygon.push([e0, e1]);
      }
    }

    tris = tris.filter((t) => bad.indexOf(t) === -1);
    for (const e of polygon) tris.push([e[0], e[1], p]);
  }

  return tris.filter((t) => !t[0]._s && !t[1]._s && !t[2]._s);
}

function inCircumcircle(p, a, b, c) {
  const ax = a.x - p.x,
    ay = a.y - p.y;
  const bx = b.x - p.x,
    by = b.y - p.y;
  const cx = c.x - p.x,
    cy = c.y - p.y;

  const det =
    ax * (by * (cx * cx + cy * cy) - cy * (bx * bx + by * by)) -
    ay * (bx * (cx * cx + cy * cy) - cx * (bx * bx + by * by)) +
    (ax * ax + ay * ay) * (bx * cy - by * cx);

  const orient = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
  if (orient > 0) return det > 0;
  if (orient < 0) return det < 0;
  return false;
}

// --- AUDIO HELPERS ---
// Downmix L+R and send equally to both speakers (fixes left-only stems / mono routing).
function createBalancedStereo(ctx) {
  const splitter = ctx.createChannelSplitter(2);
  const merger = ctx.createChannelMerger(2);
  const leftMix = ctx.createGain();
  const rightMix = ctx.createGain();
  leftMix.gain.value = 0.5;
  rightMix.gain.value = 0.5;

  splitter.connect(leftMix, 0);
  splitter.connect(rightMix, 1);
  leftMix.connect(merger, 0, 0);
  rightMix.connect(merger, 0, 0);
  leftMix.connect(merger, 0, 1);
  rightMix.connect(merger, 0, 1);

  return { input: splitter, output: merger };
}

const COMB_TAPS_PER_STEM = 4;
const COMB_DELAY_MIN = 0.003;
const COMB_DELAY_MAX = 0.038;

// banque de peignes en parallèle (dry partagé + taps delay/feedback indépendants).
function createCombBank(ctx, tapCount) {
  const input = ctx.createGain();
  const output = ctx.createGain();
  const dry = ctx.createGain();
  dry.gain.value = 1;
  input.connect(dry);
  dry.connect(output);

  const taps = [];
  for (let i = 0; i < tapCount; i++) {
    const delay = ctx.createDelay(0.5);
    const feedback = ctx.createGain();
    const wet = ctx.createGain();
    const startDelay =
      COMB_DELAY_MIN + Math.random() * (COMB_DELAY_MAX - COMB_DELAY_MIN);

    wet.gain.value = 0;
    feedback.gain.value = 0.18 + Math.random() * 0.38;
    delay.delayTime.value = startDelay;

    input.connect(delay);
    delay.connect(feedback);
    feedback.connect(delay);
    delay.connect(wet);
    wet.connect(output);

    taps.push({
      delay,
      feedback,
      wet,
      delayTarget: startDelay,
      nextDelayRetargetAt: 0,
      nextFeedbackRetargetAt: 0,
    });
  }

  return { input, output, taps };
}

function rampGain(node, target, time) {
  const now = audioCtx.currentTime;
  node.gain.cancelScheduledValues(now);
  node.gain.setValueAtTime(node.gain.value, now);
  node.gain.linearRampToValueAtTime(target, now + time);
}

// aire d'un triangle (1/2 |produit vectoriel|)
function triArea(t) {
  return (
    Math.abs(
      (t[1].x - t[0].x) * (t[2].y - t[0].y) -
        (t[2].x - t[0].x) * (t[1].y - t[0].y),
    ) * 0.5
  );
}

// volume de chaque stem ~ aire des triangles qui affichent son clip vidéo associé
function updateStemsFromPoints() {
  if (!stems.length) return;

  const stemAreas = new Array(stems.length).fill(0);
  let skyThemeArea = 0;
  const screen = Math.max(1, W * H);
  const MIN_AREA_FRAC = 0.004;

  for (const t of triangles) {
    const ccx = (t[0].x + t[1].x + t[2].x) / 3;
    const ccy = (t[0].y + t[1].y + t[2].y) / 3;
    const area = triArea(t);
    const videoSrc = clipForTriangle(t);
    if (videoSrc) {
      const audioSrc = videoToAudioSrc(videoSrc);
      const idx = stemIndexBySrc.get(audioSrc);
      if (idx !== undefined) stemAreas[idx] += area;
    }
    if (themeForTriangle(ccx, ccy) === THEME_SKY) skyThemeArea += area;
  }

  const skyAltIdx = stemIndexBySrc.get(STEM_AUDIO_SKY_ALT);
  const stemLevels = new Array(stems.length).fill(0);

  for (let i = 0; i < stems.length; i++) {
    const areaFrac = stemAreas[i] / screen;
    if (areaFrac >= MIN_AREA_FRAC) {
      stemLevels[i] = Math.min(
        1,
        Math.max(STEM_THEME_FLOOR, areaFrac * STEM_AREA_GAIN),
      );
    }
  }

  if (skyAltIdx !== undefined && skyThemeArea / screen >= MIN_AREA_FRAC) {
    stemLevels[skyAltIdx] = Math.max(
      stemLevels[skyAltIdx],
      Math.min(
        1,
        Math.max(STEM_THEME_FLOOR, (skyThemeArea / screen) * STEM_AREA_GAIN),
      ),
    );
  }

  if (!audioCtx) return;

  for (let i = 0; i < stems.length; i++) {
    const gainNode = stemGains[i];
    if (!gainNode) continue;
    rampGain(gainNode, stemLevels[i], 0.25);
    stemStates[i] = stemLevels[i] > 0.001;
  }
}

function wakeClipVideo(src) {
  const v = ensureClipVideo(src);
  if (v.preload === "metadata") v.preload = "auto";
  if (v.paused || v.ended || v.error) safePlay(v);
  if (isSkyClipSrc(src)) ensureSkyVideoPump(src);
  return v;
}

// charge le reste du pool en arrière-plan, un clip à la fois (évite le mur Pending)
function schedulePoolPreload() {
  if (poolPreloadTimer) clearTimeout(poolPreloadTimer);
  const queue = ALL_CLIP_SRCS.filter((src) => !clipVideos.has(src));
  // sky en tête : évite un ciel figé quand les colonnes s'allument
  queue.sort((a, b) => {
    const as = isSkyClipSrc(a) ? 0 : 1;
    const bs = isSkyClipSrc(b) ? 0 : 1;
    return as - bs;
  });
  if (!queue.length) return;

  const step = () => {
    const src = queue.shift();
    if (src) wakeClipVideo(src);
    if (queue.length) {
      poolPreloadTimer = setTimeout(step, POOL_PRELOAD_GAP_MS);
    } else {
      poolPreloadTimer = null;
    }
  };

  poolPreloadTimer = setTimeout(step, POOL_PRELOAD_GAP_MS);
}

// garde bg + clips visibles en lecture (watchdog, sans pause)
function updateClipActivation() {
  if (bgVideo && (bgVideo.paused || bgVideo.ended)) safePlay(bgVideo);

  for (const src of collectNeededClipSrcs()) wakeClipVideo(src);

  // clips déjà créés (preload en file) : évite qu'ils restent gelés offscreen
  for (const v of clipVideos.values()) {
    if (v.paused || v.ended || v.error) safePlay(v);
  }
}

const DRAG_FADE_IN_SEC = 0.42;

function getDragBlend(now) {
  if (!dragEffectStartTime) return 0;
  const t = (now - dragEffectStartTime) / DRAG_FADE_IN_SEC;
  const clamped = Math.min(1, Math.max(0, t));
  return clamped * clamped * (3 - 2 * clamped); // smoothstep
}

function initCombBank(bank, now) {
  if (!bank) return;
  for (const tap of bank.taps) {
    tap.delayTarget =
      COMB_DELAY_MIN + Math.random() * (COMB_DELAY_MAX - COMB_DELAY_MIN);
    tap.delay.delayTime.setValueAtTime(tap.delayTarget, now);
    tap.nextDelayRetargetAt = now + 0.15 + Math.random() * 0.45;
    tap.feedback.gain.setValueAtTime(0.15 + Math.random() * 0.45, now);
    tap.nextFeedbackRetargetAt = now + 0.35 + Math.random() * 0.9;
  }
}

function updateCombPositions(now, blend) {
  if (blend <= 0) return;
  for (const bank of stemCombs) {
    if (!bank) continue;
    for (const tap of bank.taps) {
      if (now >= tap.nextDelayRetargetAt) {
        tap.delayTarget =
          COMB_DELAY_MIN + Math.random() * (COMB_DELAY_MAX - COMB_DELAY_MIN);
        tap.nextDelayRetargetAt = now + 0.4 + Math.random() * 1.5;
        const smoothTc = 0.5 + Math.random() * 1.2;
        tap.delay.delayTime.cancelScheduledValues(now);
        tap.delay.delayTime.setValueAtTime(tap.delay.delayTime.value, now);
        tap.delay.delayTime.setTargetAtTime(tap.delayTarget, now, smoothTc);
      }
      if (now >= tap.nextFeedbackRetargetAt) {
        tap.nextFeedbackRetargetAt = now + 0.65 + Math.random() * 2.1;
        tap.feedback.gain.setTargetAtTime(
          0.14 + Math.random() * 0.46,
          now,
          0.4 + Math.random() * 0.75,
        );
      }
    }
  }
}

function beginDragEffect() {
  if (!audioCtx) return;
  const now = audioCtx.currentTime;
  dragEffectStartTime = now;
  for (const bank of stemCombs) initCombBank(bank, now);
}

// effet au drag : immersion progressive sous l'eau.
//  - tenir / glisser n'importe quel point = tous les stems passent en passe-bas profond
//  - position verticale du point = profondeur globale (bas de l'écran = plus profond)
//  - vitesse du geste = turbulence : la coupure ondule (clapot) + résonne
//  - fade-in doux à l'accrochage + banque de peignes dont les positions dérivent en continu
// au relâchement, tout remonte ensemble à la surface (filtres grands ouverts).
function applyDragModulation(point, speed) {
  if (!audioCtx) return;

  const now = audioCtx.currentTime;
  const blend = getDragBlend(now);

  // énergie du geste 0..1
  const speedNorm = Math.min(1, speed / 55);
  const energy = Math.pow(speedNorm, 0.7);

  // profondeur selon la hauteur à l'écran : haut = proche surface, bas = abysse.
  const depth = Math.max(0, Math.min(1, point.y / Math.max(1, H)));
  const SURFACE_FREQ = 2400; // Hz, juste sous la surface
  const ABYSS_FREQ = 380; // Hz, tout au fond (très étouffé)
  const targetFreq = SURFACE_FREQ + (ABYSS_FREQ - SURFACE_FREQ) * depth;

  // résonance "sous-marine" + clapot qui augmentent avec le mouvement
  const targetQ = 1.4 + energy * 3.2;
  const targetWobble = 60 + energy * 260; // amplitude Hz de l'ondulation du LFO
  const combWet = blend * (0.26 + depth * 0.2 + energy * 0.16);

  const REST_FREQ = 20000;
  const REST_Q = 0.7;
  const freq = REST_FREQ + (targetFreq - REST_FREQ) * blend;
  const q = REST_Q + (targetQ - REST_Q) * blend;
  const wobble = targetWobble * blend;

  const tc = 0.08; // immersion fluide
  updateCombPositions(now, blend);

  // un seul geste pilote TOUS les stems en même temps -> son cohérent, pas brouillon
  for (let idx = 0; idx < stemFilters.length; idx++) {
    const f = stemFilters[idx];
    if (f) {
      f.frequency.setTargetAtTime(freq, now, tc);
      f.Q.setTargetAtTime(q, now, tc);
    }
    const w = stemWobble[idx];
    if (w) w.gain.setTargetAtTime(wobble, now, tc);
    const bank = stemCombs[idx];
    if (bank) {
      const tapWet = (combWet / bank.taps.length) * 1.35;
      for (const tap of bank.taps) {
        tap.wet.gain.setTargetAtTime(tapWet, now, tc);
      }
    }
  }
}

// au relâchement : le son remonte à la surface (filtre grand ouvert, plus de clapot).
function resetPan() {
  if (!audioCtx) return;
  const now = audioCtx.currentTime;
  dragEffectStartTime = 0;

  const REST_FREQ = 20000; // grand ouvert = timbre naturel
  const REST_Q = 0.7;

  stemFilters.forEach((f) => {
    if (!f) return;
    f.frequency.setTargetAtTime(REST_FREQ, now, 0.35); // remontée douce
    f.Q.setTargetAtTime(REST_Q, now, 0.35);
  });
  stemWobble.forEach((w) => {
    if (w) w.gain.setTargetAtTime(0, now, 0.3);
  });
  stemCombs.forEach((bank) => {
    if (!bank) return;
    for (const tap of bank.taps) {
      tap.wet.gain.setTargetAtTime(0, now, 0.35);
    }
  });
}

// --- RETRIANGULATE ---
function activePoints() {
  return points.filter((p) => !p.ghost);
}

function dedupePoints(pts, minDist = 0.75) {
  const out = [];
  for (const p of pts) {
    let tooClose = false;
    for (const q of out) {
      if (Math.hypot(p.x - q.x, p.y - q.y) < minDist) {
        tooClose = true;
        break;
      }
    }
    if (!tooClose) out.push(p);
  }
  return out;
}

function pruneTriClip() {
  const active = new Set(triangles.map(triKey));
  for (const key of triClip.keys()) {
    if (!active.has(key)) triClip.delete(key);
  }
}

function retriangulate() {
  triangles = delaunay(dedupePoints(activePoints()));
  pruneTriClip();
  updateStemsFromPoints();
}

function scheduleRetriangulate() {
  if (retriangulatePending) return;
  retriangulatePending = true;
  requestAnimationFrame(() => {
    retriangulatePending = false;
    retriangulate();
  });
}

// --- HASH TRIANGLE → VIDÉO SAMPLE ---
function hashTriangle(t) {
  const x = t[0].x + t[1].x * 3.13 + t[2].x * 7.21;
  const y = t[0].y * 2.71 + t[1].y * 5.97 + t[2].y * 11.11;
  return (Math.sin(x * 0.01 + y * 0.02) * 43758.5453) % 1;
}

function hash2Triangle(t) {
  const h = hashTriangle(t);
  const h2 = (Math.sin(h * 12.9898) * 43758.5453) % 1;
  return [Math.abs(h), Math.abs(h2)];
}

function rowLuma(data, w, y, step) {
  let sum = 0;
  let n = 0;
  for (let x = 0; x < w; x += step) {
    const i = (y * w + x) * 4;
    sum += data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114;
    n++;
  }
  return n ? sum / n : 0;
}

function colLuma(data, w, h, x, step) {
  let sum = 0;
  let n = 0;
  for (let y = 0; y < h; y += step) {
    const i = (y * w + x) * 4;
    sum += data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114;
    n++;
  }
  return n ? sum / n : 0;
}

// trim baked-in letterbox once per clip
function detectContentRect(ctx, w, h) {
  let data;
  try {
    data = ctx.getImageData(0, 0, w, h).data;
  } catch (e) {
    return { x: 0, y: 0, w, h };
  }
  const step = Math.max(1, Math.floor(w / 80));
  const threshold = 16;

  let top = 0;
  for (let y = 0; y < h; y++) {
    if (rowLuma(data, w, y, step) > threshold) {
      top = y;
      break;
    }
  }

  let bottom = h - 1;
  for (let y = h - 1; y >= 0; y--) {
    if (rowLuma(data, w, y, step) > threshold) {
      bottom = y;
      break;
    }
  }

  let left = 0;
  for (let x = 0; x < w; x++) {
    if (colLuma(data, w, h, x, step) > threshold) {
      left = x;
      break;
    }
  }

  let right = w - 1;
  for (let x = w - 1; x >= 0; x--) {
    if (colLuma(data, w, h, x, step) > threshold) {
      right = x;
      break;
    }
  }

  const cw = Math.max(1, right - left + 1);
  const ch = Math.max(1, bottom - top + 1);
  if (cw < w * 0.45 || ch < h * 0.45) return { x: 0, y: 0, w, h };
  return { x: left, y: top, w: cw, h: ch };
}

function ensureSkyContentRect(frame, srcKey) {
  if (!frame.w || !frame.h) return { x: 0, y: 0, w: frame.w, h: frame.h };
  if (frame.contentRectSrc !== srcKey) {
    frame.contentRect = detectContentRect(frame.ctx, frame.w, frame.h);
    frame.contentRectSrc = srcKey;
  }
  return frame.contentRect || { x: 0, y: 0, w: frame.w, h: frame.h };
}

function coverSourceRect(cr, destW, destH, u, v, zoom = 1) {
  const destAspect = Math.max(1, destW) / Math.max(1, destH);
  const srcAspect = cr.w / cr.h;
  let cropW;
  let cropH;

  if (srcAspect > destAspect) {
    cropH = cr.h / zoom;
    cropW = cropH * destAspect;
  } else {
    cropW = cr.w / zoom;
    cropH = cropW / destAspect;
  }

  cropW = Math.min(cr.w, cropW);
  cropH = Math.min(cr.h, cropH);

  const slackX = Math.max(0, cr.w - cropW);
  const slackY = Math.max(0, cr.h - cropH);

  return {
    sx: cr.x + slackX * u,
    sy: cr.y + slackY * v,
    sw: cropW,
    sh: cropH,
  };
}

function skyCropRect(frame, vid, srcKey) {
  if (frame.w > 0 && frame.h > 0) return ensureSkyContentRect(frame, srcKey);
  if (vid?.videoWidth && vid?.videoHeight) {
    return { x: 0, y: 0, w: vid.videoWidth, h: vid.videoHeight };
  }
  return null;
}

function drawSkyVideoSample(cctx, frame, vid, srcKey, t, minX, minY, w, h) {
  const [u, v] = hash2Triangle(t);

  // vidéo live en plein cadre (décode hors écran plus fiable sans recadrage letterbox)
  if (vid && vid.readyState >= 2 && vid.videoWidth && vid.videoHeight) {
    const full = { x: 0, y: 0, w: vid.videoWidth, h: vid.videoHeight };
    const { sx, sy, sw, sh } = coverSourceRect(
      full,
      w,
      h,
      u,
      v,
      SKY_COVER_ZOOM,
    );
    cctx.drawImage(vid, sx, sy, sw, sh, minX, minY, w, h);
    return true;
  }

  const cr = skyCropRect(frame, vid, srcKey);
  if (!cr) return false;

  const { sx, sy, sw, sh } = coverSourceRect(cr, w, h, u, v, SKY_COVER_ZOOM);
  if (frame.w > 0 && frame.h > 0) {
    cctx.drawImage(frame.canvas, sx, sy, sw, sh, minX, minY, w, h);
    return true;
  }

  return false;
}

function drawVideoSample(cctx, theme, src, t, minX, minY, w, h) {
  if (!src) return false;

  const frame = getClipFrame(src);
  const vid = clipVideos.get(src);

  if (theme === THEME_SKY) {
    return drawSkyVideoSample(cctx, frame, vid, src, t, minX, minY, w, h);
  }

  const [u, v] = hash2Triangle(t);

  if (frame.w > 0 && frame.h > 0) {
    const sWidth = frame.w / 3;
    const sHeight = frame.h / 3;
    cctx.drawImage(
      frame.canvas,
      (frame.w - sWidth) * u,
      (frame.h - sHeight) * v,
      sWidth,
      sHeight,
      minX,
      minY,
      w,
      h,
    );
    return true;
  }

  // repli : 1ère frame pas encore dans le buffer (preload / decode en cours)
  if (vid && vid.readyState >= 2 && vid.videoWidth && vid.videoHeight) {
    const sWidth = vid.videoWidth / 3;
    const sHeight = vid.videoHeight / 3;
    cctx.drawImage(
      vid,
      (vid.videoWidth - sWidth) * u,
      (vid.videoHeight - sHeight) * v,
      sWidth,
      sHeight,
      minX,
      minY,
      w,
      h,
    );
    return true;
  }

  return false;
}

function updateClipFrames() {
  const needed = collectNeededClipSrcs();
  for (const src of needed) {
    const vid = clipVideos.get(src) || ensureClipVideo(src);
    const frame = getClipFrame(src);
    if (vid.readyState < 2 || !vid.videoWidth || !vid.videoHeight) continue;

    if (frame.w !== vid.videoWidth || frame.h !== vid.videoHeight) {
      frame.w = vid.videoWidth;
      frame.h = vid.videoHeight;
      frame.canvas.width = frame.w;
      frame.canvas.height = frame.h;
      frame.contentRect = null;
      frame.contentRectSrc = null;
    }

    const wasSky = isSkyClipSrc(src);
    const prevCt = wasSky ? frame.__skyCt : null;
    frame.ctx.drawImage(vid, 0, 0, frame.w, frame.h);
    if (wasSky) {
      ensureSkyVideoPump(src);
      const ct = vid.currentTime;
      if (prevCt == null || Math.abs(ct - prevCt) > 0.04) {
        frame.contentRect = null;
        frame.contentRectSrc = null;
      }
      frame.__skyCt = ct;
    }
  }
}

// --- RENDER ---
function render() {
  if (!compositeCtx) {
    requestAnimationFrame(render);
    return;
  }

  compositeCtx.clearRect(0, 0, W, H);

  if (
    bgVideo &&
    bgVideo.readyState >= 2 &&
    bgVideo.videoWidth &&
    bgVideo.videoHeight
  ) {
    compositeCtx.drawImage(
      bgVideo,
      0,
      0,
      bgVideo.videoWidth,
      bgVideo.videoHeight,
      0,
      0,
      W,
      H,
    );
  } else {
    compositeCtx.fillStyle = "#000";
    compositeCtx.fillRect(0, 0, W, H);
  }

  updateClipActivation();
  updateClipFrames();

  for (const t of triangles) {
    const ccx = (t[0].x + t[1].x + t[2].x) / 3;
    const ccy = (t[0].y + t[1].y + t[2].y) / 3;
    const theme = themeForTriangle(ccx, ccy);
    const src = clipForTriangle(t);

    const minX = Math.min(t[0].x, t[1].x, t[2].x);
    const maxX = Math.max(t[0].x, t[1].x, t[2].x);
    const minY = Math.min(t[0].y, t[1].y, t[2].y);
    const maxY = Math.max(t[0].y, t[1].y, t[2].y);
    const w = maxX - minX;
    const h = maxY - minY;
    if (triArea(t) < MIN_TRI_RENDER_PX) continue;

    compositeCtx.save();

    compositeCtx.beginPath();
    compositeCtx.moveTo(t[0].x, t[0].y);
    compositeCtx.lineTo(t[1].x, t[1].y);
    compositeCtx.lineTo(t[2].x, t[2].y);
    compositeCtx.closePath();
    compositeCtx.clip();

    if (!drawVideoSample(compositeCtx, theme, src, t, minX, minY, w, h)) {
      compositeCtx.fillStyle = THEME_FALLBACK;
      compositeCtx.fill();
    }

    compositeCtx.restore();
  }

  // un seul passage filtre / frame au lieu d'un par drawImage
  ctx.filter = "grayscale(100%) contrast(120%)";
  ctx.drawImage(compositeCanvas, 0, 0, W, H);
  ctx.filter = "none";

  if (restartAnim) updateRestartAnim(performance.now());

  // maintient le fade-in de l'effet drag même si le point ne bouge pas
  if (dragging && !recordMode && !restarting) applyDragModulation(dragging, 0);

  requestAnimationFrame(render);
}

function easeOutCubic(t) {
  return 1 - Math.pow(1 - t, 3);
}

function updateRestartAnim(now) {
  if (!restartAnim) return;

  let meshDirty = false;
  while (
    restartAnim.idx < restartAnim.queue.length &&
    now >= restartAnim.nextAt
  ) {
    const p = restartAnim.queue[restartAnim.idx++];
    if (!points.includes(p)) continue;
    p.ghost = true;
    p.removing = true;
    p.removeStart = now;
    restartAnim.nextAt += RESTART_DOT_STAGGER_MS;
    meshDirty = true;
  }
  if (meshDirty) retriangulate();

  const toRemove = [];
  for (const p of points) {
    if (!p.removing) continue;
    const t = Math.min(1, (now - p.removeStart) / RESTART_DOT_FADE_MS);
    if (t >= 1) toRemove.push(p);
  }

  if (toRemove.length) {
    for (const p of toRemove) p.dispose();
    points = points.filter((p) => !toRemove.includes(p));
    retriangulate();
  }

  const queueDone = restartAnim.idx >= restartAnim.queue.length;
  if (queueDone && points.length === 0) {
    restartAnim = null;
    fadePageToBlackThenSoftRestart();
  }
}

function getRestartOverlay() {
  return document.getElementById("restartFade");
}

function resetRestartOverlay() {
  const overlay = getRestartOverlay();
  document.documentElement.removeAttribute("data-restart-fade");
  if (!overlay) return;
  overlay.style.opacity = "0";
  overlay.style.pointerEvents = "none";
}

async function ensureAudioAwake() {
  if (!started) {
    await startAudio();
    return;
  }
  if (!audioCtx) return;

  try {
    if (audioCtx.state === "suspended") await audioCtx.resume();
  } catch (e) {}

  if (masterGain) {
    const now = audioCtx.currentTime;
    masterGain.gain.cancelScheduledValues(now);
    masterGain.gain.setValueAtTime(MASTER_VOLUME, now);
  }

  for (const a of stems) {
    if (!a) continue;
    if (a.paused || a.ended) {
      const p = a.play();
      if (p?.catch) p.catch(() => {});
    }
  }

  updateStemsFromPoints();
  if (started) unmuteBgVideo();
}

function softRestartScene() {
  triClip.clear();
  dragging = null;
  hovered = null;
  dragEffectStartTime = 0;
  restarting = false;
  restartAnim = null;
  resetPan();
  restartBgVideo();
  resetField();
  primeNeededClips();
  ensureAudioAwake();
}

function fadePageToBlackThenSoftRestart() {
  const overlay = getRestartOverlay();
  if (!overlay) {
    softRestartScene();
    return;
  }

  overlay.style.pointerEvents = "auto";
  const start = performance.now();

  function tick(now) {
    const t = Math.min(1, (now - start) / RESTART_PAGE_FADE_MS);
    overlay.style.opacity = String(easeOutCubic(t));

    if (audioCtx && masterGain) {
      masterGain.gain.setTargetAtTime(
        MASTER_VOLUME * (1 - t),
        audioCtx.currentTime,
        0.03,
      );
    }
    if (bgVideo) bgVideo.volume = Math.max(0, 1 - t);

    if (t < 1) {
      requestAnimationFrame(tick);
    } else {
      softRestartScene();
      fadePageInAfterReload();
    }
  }

  requestAnimationFrame(tick);
}

function fadePageInAfterReload() {
  const overlay = getRestartOverlay();
  if (!overlay) {
    resetRestartOverlay();
    return;
  }

  document.documentElement.removeAttribute("data-restart-fade");
  overlay.style.opacity = "1";
  overlay.style.pointerEvents = "none";

  const start = performance.now();
  function tick(now) {
    const t = Math.min(1, (now - start) / RESTART_PAGE_FADE_MS);
    overlay.style.opacity = String(1 - easeOutCubic(t));
    if (t < 1) {
      requestAnimationFrame(tick);
    } else {
      resetRestartOverlay();
    }
  }
  requestAnimationFrame(tick);

  // garde-fou : ne jamais laisser l'overlay bloquer l'affichage (Chrome / bfcache)
  setTimeout(resetRestartOverlay, RESTART_PAGE_FADE_MS + 250);
}

// --- INTERACTION HELPERS ---
function findNearestPoint(x, y, threshold) {
  threshold = threshold || 22;
  let best = null,
    bestD = threshold;
  for (const p of points) {
    if (p.ghost) continue;
    const d = Math.hypot(p.x - x, p.y - y);
    if (d < bestD) {
      best = p;
      bestD = d;
    }
  }
  return best;
}

function getPos(e) {
  const rect = canvas.getBoundingClientRect();
  const t =
    (e.touches && e.touches[0]) ||
    (e.changedTouches && e.changedTouches[0]) ||
    e;
  return { x: t.clientX - rect.left, y: t.clientY - rect.top };
}

function tryAdd(x, y) {
  if (restarting) return;
  if (points.length >= MAX_POINTS) return;
  const p = new Point(x, y);
  points.push(p);
  retriangulate();

  // assez de points -> on relance la scène
  if (points.length >= RESTART_POINTS) triggerRestart();
}

// relance : points disparaissent un par un, fondu au noir, puis refresh page.
function triggerRestart() {
  if (restarting) return;
  restarting = true;
  dragging = null;
  hovered = null;
  resetPan();

  const queue = [...points].sort((a, b) => a.bornAt - b.bornAt);
  restartAnim = {
    queue,
    idx: 0,
    nextAt: performance.now() + RESTART_DOT_STAGGER_MS,
  };
}

function tryRemove(p) {
  p.dispose();
  points = points.filter((q) => q !== p);
  retriangulate();
}

// --- MOUSE ---
canvas.addEventListener("mousedown", async (e) => {
  if (restarting) return;
  if (recordMode) {
    const pos = getPos(e);
    if (pos.y < H / 2 && e.button === 0) toggleSkyColumn(colAt(pos.x));
    return;
  }
  if (!started) await startAudio();
  else ensureAudioAwake();
  const pos = getPos(e);
  const p = findNearestPoint(pos.x, pos.y);
  if (p) {
    if (e.shiftKey || e.button === 2) tryRemove(p);
    else {
      dragging = p;
      beginDragEffect();
      applyDragModulation(p, 0);
    }
  } else if (e.button === 0) {
    tryAdd(pos.x, pos.y);
  }
});

canvas.addEventListener("mousemove", (e) => {
  if (recordMode || restarting) return;
  const pos = getPos(e);
  if (dragging) {
    const oldX = dragging.x;
    const oldY = dragging.y;

    dragging.x = pos.x;
    dragging.y = pos.y;
    dragging.update(false);

    const dx = dragging.x - oldX;
    const dy = dragging.y - oldY;
    const speed = Math.hypot(dx, dy);

    applyDragModulation(dragging, speed);

    scheduleRetriangulate();
  } else {
    hovered = findNearestPoint(pos.x, pos.y);
    canvas.style.cursor = hovered ? "grab" : "crosshair";
  }
});

window.addEventListener("mouseup", () => {
  dragging = null;
  resetPan();
});

canvas.addEventListener("contextmenu", (e) => e.preventDefault());

// --- TOUCH ---
canvas.addEventListener(
  "touchstart",
  async (e) => {
    e.preventDefault();
    if (restarting) return;
    if (recordMode) {
      const pos = getPos(e);
      if (pos.y < H / 2) toggleSkyColumn(colAt(pos.x));
      return;
    }
    if (!started) await startAudio();
    else ensureAudioAwake();
    const pos = getPos(e);
    const p = findNearestPoint(pos.x, pos.y, 28);
    if (p) {
      dragging = p;
      touchStartTime = performance.now();
      touchStartPos = pos;
      beginDragEffect();
      applyDragModulation(p, 0);
    } else {
      tryAdd(pos.x, pos.y);
    }
  },
  { passive: false },
);

canvas.addEventListener(
  "touchmove",
  (e) => {
    e.preventDefault();
    if (recordMode || restarting) return;
    if (!dragging) return;
    const pos = getPos(e);

    const oldX = dragging.x;
    const oldY = dragging.y;

    dragging.x = pos.x;
    dragging.y = pos.y;
    dragging.update(false);

    const dx = dragging.x - oldX;
    const dy = dragging.y - oldY;
    const speed = Math.hypot(dx, dy);

    applyDragModulation(dragging, speed);

    scheduleRetriangulate();
  },
  { passive: false },
);

canvas.addEventListener("touchend", () => {
  if (dragging && touchStartTime) {
    const dt = performance.now() - touchStartTime;
    const moved = Math.hypot(
      dragging.x - touchStartPos.x,
      dragging.y - touchStartPos.y,
    );
    if (dt > 550 && moved < 14) tryRemove(dragging);
  }
  dragging = null;
  touchStartTime = 0;
  resetPan();
});

// --- VIDEO PLAYBACK ---
function muteBgVideoForAutoplay() {
  if (!bgVideo) return;
  bgVideo.muted = true;
  safePlay(bgVideo);
}

function unmuteBgVideo() {
  if (!bgVideo) return;
  bgVideo.muted = false;
  bgVideo.volume = 1;
  safePlay(bgVideo);
}

function restartBgVideo() {
  if (!bgVideo) return;
  bgVideo.loop = true;
  try {
    bgVideo.currentTime = 0;
  } catch (e) {}
  if (started) unmuteBgVideo();
  else muteBgVideoForAutoplay();
}

function primeBgVideo() {
  if (started) unmuteBgVideo();
  else muteBgVideoForAutoplay();
}

// clips visibles tout de suite, le reste du pool en file d'attente douce
function primeNeededClips() {
  primeBgVideo();
  for (const src of collectNeededClipSrcs()) wakeClipVideo(src);
  updateStemsFromPoints();
  schedulePoolPreload();
}

function primeVideos() {
  primeNeededClips();
}

// --- AUDIO STEMS : tous en lecture, fond audible, autres en sourdine jusqu'aux triangles ---
async function startAudio() {
  if (started) return;
  started = true;
  sessionStorage.setItem(AUDIO_UNLOCK_KEY, "1");
  initStems();

  audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  try {
    await audioCtx.resume();
  } catch (e) {}

  masterGain = audioCtx.createGain();
  masterGain.gain.value = MASTER_VOLUME;
  const stereoOut = createBalancedStereo(audioCtx);
  masterGain.connect(stereoOut.input);
  stereoOut.output.connect(audioCtx.destination);

  // connecter chaque stem audio : source -> stemGain -> banque peignes -> filtre passe-bas -> master
  // le gain    = volume (piloté par l'aire des triangles)
  // les peignes = plusieurs taps en parallèle, positions lissées en continu au drag
  // le filtre  = effet de drag underwater (coupure pilotée par applyDragModulation)
  // un LFO partagé fait onduler la coupure (clapot), via un gain de wobble par stem.
  waterLFO = audioCtx.createOscillator();
  waterLFO.type = "sine";
  waterLFO.frequency.value = 3.5; // Hz, ondulation lente type "eau"
  waterLFO.start();

  stems.forEach((a, i) => {
    if (!a) return;
    try {
      const source = audioCtx.createMediaElementSource(a);

      const gainNode = audioCtx.createGain();
      gainNode.gain.value = 0;

      // filtre passe-bas grand ouvert au repos (timbre naturel)
      const filter = audioCtx.createBiquadFilter();
      filter.type = "lowpass";
      filter.frequency.value = 20000;
      filter.Q.value = 0.7;

      // gain de wobble : module la coupure du filtre (0 = pas de clapot)
      const wobble = audioCtx.createGain();
      wobble.gain.value = 0;
      waterLFO.connect(wobble);
      wobble.connect(filter.frequency); // ajouté à la fréquence de coupure

      const combBank = createCombBank(audioCtx, COMB_TAPS_PER_STEM);

      source.connect(gainNode);
      gainNode.connect(combBank.input);
      combBank.output.connect(filter);
      filter.connect(masterGain);

      stemFilters[i] = filter;
      stemWobble[i] = wobble;
      stemCombs[i] = combBank;
      stemGains[i] = gainNode;

      try {
        a.currentTime = 0;
      } catch (e) {}
      const p = a.play();
      if (p && p.catch) p.catch((err) => console.warn("stem play:", a.id, err));
    } catch (e) {
      console.warn("stem audio:", a && a.id, e);
    }
  });

  unmuteBgVideo();
  updateStemsFromPoints();
}

// resync léger : on recale les stems SILENCIEUX sur stem0 (master)
// -> quand ils remontent, ils sont en phase, sans clic audible
function resyncStems() {
  if (!audioCtx || !started) return;
  const master = stems[0];
  if (!master || master.readyState < 2 || !master.duration) return;

  const t = master.currentTime;
  for (let i = 1; i < stems.length; i++) {
    const a = stems[i];
    if (!a || a.readyState < 2 || !a.duration) continue;
    if (stemStates[i]) continue; // on ne touche pas un stem audible
    const drift = Math.abs(a.currentTime - t);
    if (drift > 0.12 && drift < a.duration - 0.12) {
      try {
        a.currentTime = t;
      } catch (e) {}
    }
  }
}
setInterval(resyncStems, 4000);

// reprend le contexte audio si l'onglet a été mis en pause
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && audioCtx && audioCtx.state === "suspended") {
    audioCtx.resume();
  }
});

// --- RESET FIELD ---
function clearField() {
  for (const p of points) p.dispose();
  points = [];
  triangles = [];
  retriangulate();
}

function resetField() {
  clearField();
  const n = 7;
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2 + Math.PI / n;
    const r = MAXR * (0.05 + Math.random() * 0.15);
    const p = new Point(CX + Math.cos(a) * r, CY + Math.sin(a) * r);
    points.push(p);
  }
  const center = new Point(CX, CY);
  points.push(center);
  retriangulate();
}

const resetBtn = document.getElementById("reset");
if (resetBtn) resetBtn.addEventListener("click", resetField);

const recordSkyBtn = document.getElementById("recordSky");
if (recordSkyBtn) recordSkyBtn.addEventListener("click", startSkyRecording);

if (bgVideo) {
  bgVideo.addEventListener("ended", finishSkyRecording);
}

window.addEventListener("keydown", (e) => {
  if (!recordMode) return;
  if (e.key >= "1" && e.key <= "5") {
    toggleSkyColumn(+e.key - 1);
    e.preventDefault();
  }
});

// --- START OVERLAY ---
const startOverlay = document.getElementById("startOverlay");
const startOverlayInner = document.getElementById("startOverlayInner");

if (startOverlayInner) {
  startOverlayInner.addEventListener("click", async () => {
    await startAudio();

    if (startOverlay) {
      startOverlay.style.opacity = "0";
      startOverlay.style.pointerEvents = "none";
      setTimeout(() => {
        if (startOverlay.parentNode) {
          startOverlay.parentNode.removeChild(startOverlay);
        }
      }, 400);
    }
  });
}

// --- INIT ---
window.addEventListener("resize", resize);

async function init() {
  const fadingIn = sessionStorage.getItem(RESTART_FADE_KEY) === "1";
  const audioUnlocked = sessionStorage.getItem(AUDIO_UNLOCK_KEY) === "1";
  if (fadingIn) sessionStorage.removeItem(RESTART_FADE_KEY);
  else resetRestartOverlay();

  try {
    await loadSkyRecording();
    initStems();
    resize();
    resetField();
    primeVideos();
    render();
  } catch (e) {
    console.error("init failed:", e);
    render();
  }

  if (audioUnlocked || fadingIn) {
    try {
      await startAudio();
      await ensureAudioAwake();
    } catch (e) {
      console.warn("auto-start audio:", e);
    }
  }

  if (fadingIn) fadePageInAfterReload();
}

init();

window.addEventListener("pageshow", (e) => {
  if (e.persisted) resetRestartOverlay();
});
