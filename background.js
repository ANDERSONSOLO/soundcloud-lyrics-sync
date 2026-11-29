/* SoundCloud Lyrics Sync — background service worker
 * - отвечает на запросы текста от встроенной панели;
 * - пересылает состояние плеера и готовый текст во внешний Electron-оверлей.
 */

importScripts('title-resolver.js', 'lyrics-brain.js', 'lyrics-core.js');

const core = self.SCLyricsCore;
const brainLib = self.SCLyricsBrain;

/* ------------------- Обучение: нейросеть, память, отклонённые песни ------------------- */

const STORE_DEFAULTS = { scBrain: null, scSamples: [], scMemory: {}, scRejected: {} };
const MAX_SAMPLES = 1800;
const MAX_MEMORY = 500;

function loadStore() {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get(STORE_DEFAULTS, (value) => resolve(Object.assign({}, STORE_DEFAULTS, value || {})));
    } catch (err) {
      resolve(Object.assign({}, STORE_DEFAULTS));
    }
  });
}

function saveStore(patch) {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.set(patch, () => {
        void chrome.runtime.lastError;
        resolve();
      });
    } catch (err) {
      resolve();
    }
  });
}

// Всё, что поиску нужно знать об обучении: сеть, подтверждённая песня, отклонённые.
async function buildContext(track) {
  const store = await loadStore();
  const key = core.memoryKey(track);

  return {
    brain: brainLib.createBrain(store.scBrain),
    memory: store.scMemory[key] || null,
    rejected: store.scRejected[key] || [],
  };
}

function trimMemory(memory) {
  const keys = Object.keys(memory);
  if (keys.length <= MAX_MEMORY) return memory;

  keys.sort((a, b) => (memory[a].t || 0) - (memory[b].t || 0));
  for (const key of keys.slice(0, keys.length - MAX_MEMORY)) delete memory[key];
  return memory;
}

// Дообучаем сеть на накопленном буфере (до 1200 примеров), сохраняя старые наблюдения.
async function learnFromSamples(store, newSamples) {
  const samples = (store.scSamples || []).concat(newSamples || []).slice(-MAX_SAMPLES);
  const brain = brainLib.createBrain(store.scBrain);

  if (newSamples && newSamples.length) {
    brain.noteExamples(1);
    // Replay всей ограниченной истории не даёт сети забывать старые исправления.
    // Небольшой шаг обучения важнее резкого изменения весов после одного ответа.
    brain.train(samples, { epochs: 10, lr: 0.012, l2: 0.0012, clip: 1.5 });
  }

  return { scBrain: brain.toJSON(), scSamples: samples };
}

async function handleFeedback(msg) {
  const track = normalizeTrack(msg.track);
  const key = core.memoryKey(track);
  const learn = msg.learn || null;
  const url = (learn && learn.picked && learn.picked.url) || String(msg.url || '');
  const store = await loadStore();

  const memory = store.scMemory;
  const rejected = store.scRejected;

  if (msg.verdict === 'good') {
    if (url) {
      const picked = (learn && learn.picked) || {};
      memory[key] = { url, title: picked.title || msg.title || '', artist: picked.artist || msg.artist || '', t: Date.now() };
    }
    if (rejected[key]) rejected[key] = rejected[key].filter((u) => u !== url);
  } else if (msg.verdict === 'bad') {
    if (url) rejected[key] = Array.from(new Set([...(rejected[key] || []), url])).slice(-20);
    delete memory[key];
  } else {
    return { ok: false, error: 'unknown verdict' };
  }

  const learned = await learnFromSamples(store, core.feedbackSamples(msg.verdict, learn));
  await saveStore(Object.assign({ scMemory: trimMemory(memory), scRejected: rejected }, learned));

  core.forgetCached(track);
  return { ok: true };
}

// Пользователь вставил правильную ссылку: запоминаем её и учим сеть («вот эта — правильная»).
async function handleTaught(track, result, url, learn) {
  if (!result || !result.lines || !result.lines.length) return;

  const key = core.memoryKey(track);
  const store = await loadStore();
  const resolved = result.resolved || {};

  store.scMemory[key] = { url, title: resolved.title || '', artist: resolved.artist || '', t: Date.now() };
  if (store.scRejected[key]) store.scRejected[key] = store.scRejected[key].filter((u) => u !== url);

  const learned = await learnFromSamples(
    store,
    core.teachSamples(track, { url, title: resolved.title, artist: resolved.artist }, learn)
  );

  await saveStore(Object.assign({ scMemory: trimMemory(store.scMemory), scRejected: store.scRejected }, learned));
  core.forgetCached(track);
}

async function brainStats() {
  const store = await loadStore();
  const stats = brainLib.createBrain(store.scBrain).stats();

  return {
    steps: stats.steps,
    examples: stats.examples,
    params: stats.params,
    architecture: stats.architecture,
    samples: (store.scSamples || []).length,
    remembered: Object.keys(store.scMemory).length,
    rejected: Object.values(store.scRejected).reduce((n, list) => n + list.length, 0),
  };
}

const OVERLAY_BASES = ['http://127.0.0.1:17873', 'http://localhost:17873'];

let overlayBaseIndex = 0;
let overlayRetryAt = 0;
let overlayOnline = false;

let lastResult = null;
let lastTimed = null;
let lastTrackKey = '';
let lastDuration = 0;
let requestSeq = 0;

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'fetchLyrics') {
    const track = normalizeTrack(msg.track);
    const seq = ++requestSeq;

    postLoading(track);

    buildContext(track)
      .then((ctx) => core.fetchLyrics(track, !!msg.force, ctx))
      .then((data) => {
        // Ответ на уже неактуальный трек (пользователь переключил) в оверлей не отправляем.
        if (seq === requestSeq) handleLyricsFetched(track, data);
        sendResponse({ ok: true, data });
      })
      .catch((err) => {
        if (seq === requestSeq) postLyricsError(track, err);
        sendResponse({ ok: false, error: (err && err.message) || String(err) });
      });

    return true;
  }

  if (msg.type === 'fetchGeniusUrl') {
    const track = normalizeTrack(msg.track);
    const seq = ++requestSeq;

    postLoading(track);

    core
      .fetchGeniusUrl(msg.url, track)
      .then(async (data) => {
        // Ссылку дал сам пользователь — это эталон: запоминаем и учим на ней сеть.
        try {
          await handleTaught(track, data, msg.url, msg.learn);
        } catch (err) {
          /* обучение не должно ломать показ текста */
        }
        if (seq === requestSeq) handleLyricsFetched(track, data);
        sendResponse({ ok: true, data });
      })
      .catch((err) => {
        if (seq === requestSeq) postLyricsError(track, err);
        sendResponse({ ok: false, error: (err && err.message) || String(err) });
      });

    return true;
  }

  if (msg.type === 'scg-feedback') {
    handleFeedback(msg)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: (err && err.message) || String(err) }));
    return true;
  }

  if (msg.type === 'scg-brain-stats') {
    brainStats()
      .then((stats) => sendResponse({ ok: true, stats }))
      .catch((err) => sendResponse({ ok: false, error: (err && err.message) || String(err) }));
    return true;
  }

  if (msg.type === 'scg-brain-reset') {
    saveStore({ scBrain: null, scSamples: [], scMemory: {}, scRejected: {} }).then(() => sendResponse({ ok: true }));
    return true;
  }

  if (msg.type === 'scg-state') {
    handlePlaybackState(msg.state);
    return;
  }
});

function normalizeTrack(raw) {
  const source = raw || {};
  return {
    title: String(source.title || '').trim(),
    artist: String(source.artist || '').trim(),
    duration: Number(source.duration) || 0,
  };
}

function trackKey(track) {
  return `${String(track.title || '').toLowerCase()}|${String(track.artist || '').toLowerCase()}`;
}

function handleLyricsFetched(track, result) {
  lastResult = result;
  lastTrackKey = trackKey(track);
  lastDuration = Number(track.duration) || 0;
  lastTimed = core.buildTimedLyrics(result, lastDuration);
  postLyrics();
}

function handlePlaybackState(raw) {
  if (!raw || typeof raw !== 'object') return;

  const state = {
    title: String(raw.title || ''),
    artist: String(raw.artist || ''),
    currentTime: Number(raw.currentTime) || 0,
    duration: Number(raw.duration) || 0,
    paused: !!raw.paused,
    url: String(raw.url || ''),
    updatedAt: Date.now(),
  };

  postToOverlay('/state', state);

  // Оценённые тайминги и пересчёт под speedup/slowed зависят от реальной длительности трека.
  if (lastResult && (!lastResult.synced || lastResult.rescale)) {
    const key = trackKey(state);
    const duration = state.duration;

    if (key === lastTrackKey && duration > 5 && Math.abs(duration - lastDuration) > 1) {
      lastDuration = duration;
      lastTimed = core.buildTimedLyrics(lastResult, duration);
      postLyrics();
    }
  }
}

function postLyrics() {
  if (!lastTimed) return;

  postToOverlay('/lyrics', {
    loading: false,
    lines: lastTimed.lines,
    synced: lastTimed.synced,
    source: lastTimed.source,
    geniusUrl: (lastResult && lastResult.geniusUrl) || '',
    trackKey: lastTrackKey,
    error: '',
  });
}

function postLoading(track) {
  postToOverlay('/lyrics', {
    loading: true,
    lines: [],
    synced: false,
    source: '',
    geniusUrl: '',
    trackKey: trackKey(track),
    error: '',
  });
}

function postLyricsError(track, err) {
  postToOverlay('/lyrics', {
    loading: false,
    lines: [],
    synced: false,
    source: '',
    geniusUrl: '',
    trackKey: trackKey(track),
    error: (err && err.message) || (err ? String(err) : '') || 'Не удалось найти текст',
  });
}

async function postToOverlay(path, payload) {
  if (Date.now() < overlayRetryAt) return false;

  const base = OVERLAY_BASES[overlayBaseIndex];

  try {
    const res = await fetch(base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (!res.ok) throw new Error('overlay ' + res.status);

    overlayRetryAt = 0;

    const wasOffline = !overlayOnline;
    overlayOnline = true;

    if (wasOffline && path !== '/lyrics') postLyrics();
    return true;
  } catch (err) {
    overlayOnline = false;
    overlayBaseIndex = (overlayBaseIndex + 1) % OVERLAY_BASES.length;
    overlayRetryAt = Date.now() + 5000;
    return false;
  }
}
