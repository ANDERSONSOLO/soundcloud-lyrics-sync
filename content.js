/* SoundCloud Lyrics Sync — content script
 * Следит за проигрыванием на soundcloud.com, подгружает текст и
 * автоматически прокручивает его синхронно с треком.
 */
(function () {
  'use strict';

  if (window.top !== window) return;
  if (window.__scgInjected) return;
  window.__scgInjected = true;

  const DEFAULTS = { enabled: false, fontSize: 16, autoScroll: true, panelPos: null };

  const settings = { enabled: false, fontSize: 16, autoScroll: true };

  const state = {
    trackKey: null,
    trackMeta: { title: '', artist: '' },
    result: null,
    timed: [],
    lineEls: [],
    activeIndex: -1,
    currentTime: 0,
    duration: 0,
    offset: 0,
    loading: false,
    fbDone: false,
    linkOpen: false,
    status: '',
  };

  const refs = {};
  let userScrollUntil = 0;
  let lastStateSent = 0;
  let loadToken = 0;

  /* ------------------------- Состояние плеера ------------------------- */

  function pickAudio() {
    const audios = Array.from(document.querySelectorAll('audio'));
    let fallback = null;

    for (const audio of audios) {
      if (!audio) continue;
      const duration = Number(audio.duration);
      if (isFinite(duration) && duration > 0) {
        if (!fallback) fallback = audio;
        if (!audio.paused && audio.currentTime > 0) return audio;
      }
    }

    if (fallback) return fallback;
    for (const audio of audios) if (audio) return audio;
    return null;
  }

  function parseClock(text) {
    const match = String(text || '').match(/(\d{1,3}):(\d{2})/);
    if (!match) return 0;
    return Number(match[1]) * 60 + Number(match[2]);
  }

  function getDomTimes() {
    const totalEl = document.querySelector('[class*="timeTotal"]');
    const passedEl = document.querySelector('[class*="timePassed"]');
    return {
      total: totalEl ? parseClock(totalEl.textContent) : 0,
      passed: passedEl ? parseClock(passedEl.textContent) : 0,
    };
  }

  function getPlaybackState() {
    const audio = pickAudio();
    let currentTime = 0;
    let duration = 0;
    let paused = true;

    if (audio) {
      currentTime = Number(audio.currentTime) || 0;
      duration = isFinite(audio.duration) ? Number(audio.duration) : 0;
      paused = !!audio.paused;
    }

    const dom = getDomTimes();
    if (!duration && dom.total) duration = dom.total;
    if (!currentTime && dom.passed) currentTime = dom.passed;

    return { currentTime, duration, paused };
  }

  function cleanTitle(value) {
    return String(value || '')
      .replace(/^Stream\s+/i, '')
      .replace(/\s*\|\s*Listen online.*$/i, '')
      .replace(/\s*\|\s*Free Listening.*$/i, '')
      .replace(/\s*[–—]\s*SoundCloud$/i, '')
      .replace(/\s*\|\s*SoundCloud$/i, '')
      .trim();
  }

  function cleanArtist(value) {
    return String(value || '')
      .replace(/^by\s+/i, '')
      .trim();
  }

  function getMeta() {
    let title = '';
    let artist = '';

    if (navigator.mediaSession && navigator.mediaSession.metadata) {
      const md = navigator.mediaSession.metadata;
      title = md.title || '';
      artist = md.artist || '';
    }

    if (!title) {
      const el = document.querySelector(
        '.playbackSoundBadge__titleLink, a.playbackSoundBadge__titleLink, .playbackSoundBadge__title'
      );
      if (el) title = (el.getAttribute('title') || el.textContent || '').trim();
    }

    if (!artist) {
      const el = document.querySelector(
        '.playbackSoundBadge__lightLink, .playbackSoundBadge__additional a'
      );
      if (el) artist = (el.getAttribute('title') || el.textContent || '').trim();
    }

    if (!title) {
      const match = document.title.match(/^(.*?)\s+by\s+(.*?)\s*(?:\||$)/i);
      if (match) {
        title = match[1];
        artist = artist || match[2];
      } else {
        title = document.title.split('|')[0];
      }
    }

    if (!artist && /\s+-\s+/.test(title)) {
      const parts = title.split(' - ');
      if (parts.length >= 2) {
        artist = parts[0].trim();
        title = parts.slice(1).join(' - ').trim();
      }
    }

    return { title: cleanTitle(title), artist: cleanArtist(artist) };
  }

  function trackKey(meta) {
    return `${meta.title.toLowerCase()}|${meta.artist.toLowerCase()}`;
  }

  /* --------------------------- Загрузка текста --------------------------- */

  function send(message) {
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage(message, (response) => {
          const error = chrome.runtime.lastError;
          if (error) reject(new Error(error.message));
          else resolve(response);
        });
      } catch (err) {
        reject(err);
      }
    });
  }

  async function loadLyrics(meta, duration, force, geniusUrl) {
    if (!meta.title && !geniusUrl) {
      setStatus('Ожидание трека…');
      return;
    }

    // Новый запрос вытесняет предыдущий: устаревший ответ отбрасывается по токену.
    const token = ++loadToken;
    const prevLearn = state.result && state.result.learn ? state.result.learn : null;
    state.loading = true;
    state.fbDone = false;
    state.result = null;
    state.timed = [];
    state.activeIndex = -1;
    state.trackMeta = meta;

    setTrack(meta);
    if (refs.fb) {
      refs.fb.hidden = true; // пока ищем — вопрос не показываем
      refs.fbRow.hidden = true;
    }
    renderLyricsMessage('Ищу текст…');
    setStatus(geniusUrl ? 'Genius по ссылке…' : 'Genius + LRCLIB…');

    try {
      const response = await send(
        geniusUrl
          ? {
              type: 'fetchGeniusUrl',
              url: geniusUrl,
              track: { title: meta.title, artist: meta.artist, duration },
              learn: prevLearn,
            }
          : {
              type: 'fetchLyrics',
              track: { title: meta.title, artist: meta.artist, duration },
              force: !!force,
            }
      );

      if (token !== loadToken) return;
      if (!response || !response.ok) throw new Error((response && response.error) || 'Ошибка запроса');

      const data = response.data;
      state.result = data;
      state.duration = duration;

      if (!data || !data.lines || !data.lines.length) {
        renderLyricsMessage('Текст не найден. Вставь ссылку на Genius (🔗) — я запомню и научусь.');
        setStatus('Не найдено');
        state.linkOpen = true;
        renderFeedback();
        return;
      }

      rebuildTimed();
      renderLyrics();
      setStatus(sourceLabel(data) + resolvedLabel(data));
      state.linkOpen = false;
      renderFeedback();
    } catch (err) {
      if (token !== loadToken) return;
      renderLyricsMessage('Не удалось загрузить текст.');
      setStatus('Ошибка: ' + ((err && err.message) || err));
      renderFeedback();
    } finally {
      if (token === loadToken) state.loading = false;
    }
  }

  function sourceLabel(data) {
    if (!data) return '—';
    if (data.source === 'genius+lrclib') return 'Genius + синхрон LRCLIB';
    if (data.source === 'genius') return 'Genius (оценка таймингов)';
    if (data.source === 'lrclib') return data.synced ? 'LRCLIB (синхрон)' : 'LRCLIB';
    return '—';
  }

  function resolvedLabel(data) {
    const r = data && data.resolved;
    if (!r || !r.title) return '';
    const mark = r.matchedBy === 'memory' || r.matchedBy === 'manual' ? ' ✓' : '';
    return ' · ' + [r.artist, r.title].filter(Boolean).join(' — ') + mark;
  }

  /* ---------------- «Та песня?» — обучение на ответах пользователя ---------------- */

  function renderFeedback() {
    if (!refs.fb) return;

    const hasLyrics = !!(state.result && state.result.lines && state.result.lines.length);
    const trusted = hasLyrics && state.result.resolved && ['memory', 'manual'].includes(state.result.resolved.matchedBy);

    refs.fbQ.textContent = state.fbDone
      ? 'Запомнил ✓ спасибо, учусь'
      : !hasLyrics
        ? 'Текст не нашёл'
        : trusted
          ? 'Запомненная песня'
          : 'Та песня?';

    refs.fbGood.hidden = state.fbDone || !hasLyrics || trusted;
    refs.fbBad.hidden = state.fbDone || !hasLyrics;
    refs.fbLink.hidden = false;
    refs.fbRow.hidden = !state.linkOpen;
    refs.fb.hidden = false;
  }

  async function sendFeedback(verdict) {
    const meta = state.trackMeta || getMeta();
    const result = state.result || {};

    try {
      await send({
        type: 'scg-feedback',
        verdict,
        track: { title: meta.title, artist: meta.artist, duration: state.duration },
        learn: result.learn || null,
        url: result.geniusUrl || '',
      });
    } catch (err) {
      setStatus('Не удалось сохранить ответ: ' + ((err && err.message) || err));
      return false;
    }

    return true;
  }

  async function onFeedbackGood() {
    if (!(await sendFeedback('good'))) return;
    state.fbDone = true;
    state.linkOpen = false;
    renderFeedback();
  }

  async function onFeedbackBad() {
    if (!(await sendFeedback('bad'))) return;
    setStatus('Понял, ищу другую…');
    loadLyrics(getMeta(), getPlaybackState().duration, true);
  }

  function onFeedbackLinkSubmit() {
    const url = (refs.fbInput.value || '').trim();

    if (!/^https:\/\/([a-z0-9-]+\.)?genius\.com\//i.test(url)) {
      setStatus('Нужна ссылка вида https://genius.com/...-lyrics');
      return;
    }

    refs.fbInput.value = '';
    state.linkOpen = false;
    loadLyrics(getMeta(), getPlaybackState().duration, true, url);
  }

  /* --------- Фидбек из Electron-оверлея (та же логика обучения) --------- */

  const OVERLAY_FEEDBACK_URL = 'http://127.0.0.1:17873/feedback';
  let lastFeedbackId = 0;
  let feedbackPollBusy = false;

  async function applyOverlayCommand(cmd) {
    const meta = state.trackMeta && state.trackMeta.title ? state.trackMeta : getMeta();
    const key = trackKey(meta);

    // Команда для другого трека — значит трек уже переключили, не применяем.
    if (cmd.trackKey && cmd.trackKey !== key) return;

    if (cmd.type === 'url' && cmd.url) {
      if (!/^https:\/\/([a-z0-9-]+\.)?genius\.com\//i.test(cmd.url)) return;
      state.linkOpen = false;
      loadLyrics(meta, state.duration || getPlaybackState().duration, true, cmd.url);
    } else if (cmd.verdict === 'good') {
      await onFeedbackGood();
    } else if (cmd.verdict === 'bad') {
      await onFeedbackBad();
    }
  }

  async function pollOverlayFeedback() {
    if (feedbackPollBusy) return;
    feedbackPollBusy = true;

    try {
      const res = await fetch(OVERLAY_FEEDBACK_URL, { cache: 'no-store' });
      if (!res.ok) return;

      const data = await res.json();
      const commands = data && Array.isArray(data.commands) ? data.commands : [];

      for (const cmd of commands) {
        if (!cmd || typeof cmd.id !== 'number' || cmd.id <= lastFeedbackId) continue;
        lastFeedbackId = cmd.id;
        // Совсем старые команды (например, после перезагрузки вкладки) не повторяем.
        if (typeof cmd.at === 'number' && Date.now() - cmd.at > 15000) continue;
        await applyOverlayCommand(cmd);
      }
    } catch (err) {
      /* оверлей не запущен — просто ждём */
    } finally {
      feedbackPollBusy = false;
    }
  }

  // Тайминги LRCLIB — от оригинала. Для speedup/slowed растягиваем под длительность этого трека.
  function rescaleFactor(rescale, duration) {
    if (!rescale || !rescale.from || !(Number(duration) > 5)) return 1;

    const k = Number(duration) / rescale.from;
    if (Math.abs(k - 1) < 0.03 || k < 0.5 || k > 2) return 1;
    if (rescale.speed && !rescale.slow && k > 1) return 1;
    if (rescale.slow && !rescale.speed && k < 1) return 1;

    return k;
  }

  function rebuildTimed() {
    if (!state.result) {
      state.timed = [];
      return;
    }

    const lines = state.result.lines || [];

    if (state.result.synced && lines.every((line) => typeof line.time === 'number')) {
      const k = rescaleFactor(state.result.rescale, state.duration);
      state.timed = lines.map((line) => ({ text: line.text, time: line.time * k }));
      return;
    }

    if (state.duration > 5) {
      state.timed = estimateTimings(lines, state.duration);
    } else {
      state.timed = lines.map((line) => ({ text: line.text, time: null }));
    }
  }

  function estimateTimings(lines, duration) {
    const start = Math.max(0, duration * 0.03);
    const end = Math.max(start + 1, duration - Math.max(1, duration * 0.02));

    const weights = lines.map((line) => {
      const text = String(line.text || '').trim();
      if (!text) return 0.5;
      if (/^\[.*\]$/.test(text)) return 1.5;
      return Math.max(4, Math.min(42, text.length)) + 2;
    });

    const total = weights.reduce((sum, value) => sum + value, 0) || 1;
    const span = end - start;
    let acc = 0;

    return lines.map((line, index) => {
      const time = start + (acc / total) * span;
      acc += weights[index];
      return { text: line.text, time };
    });
  }

  /* ----------------------------- Отрисовка ----------------------------- */

  function isSection(text) {
    return /^\s*\[.*\]\s*$/.test(String(text || ''));
  }

  function renderLyrics() {
    const box = refs.lyrics;
    if (!box) return;

    box.innerHTML = '';
    state.lineEls = [];
    state.activeIndex = -1;

    const fragment = document.createDocumentFragment();

    state.timed.forEach((line, index) => {
      const el = document.createElement('div');
      el.className = 'scg-line' + (isSection(line.text) ? ' scg-section' : '');
      el.textContent = line.text || '♪';
      el.dataset.index = String(index);
      el.title = 'Клик — перейти к этой строке';
      fragment.appendChild(el);
      state.lineEls.push(el);
    });

    box.appendChild(fragment);
    box.scrollTop = 0;
  }

  function renderLyricsMessage(text) {
    const box = refs.lyrics;
    if (!box) return;

    box.innerHTML = '';
    const el = document.createElement('div');
    el.className = 'scg-placeholder';
    el.textContent = text;
    box.appendChild(el);

    state.lineEls = [];
    state.activeIndex = -1;
  }

  function setTrack(meta) {
    if (refs.song) refs.song.textContent = meta.title || '—';
    if (refs.artist) refs.artist.textContent = meta.artist || '—';
  }

  function setStatus(text) {
    state.status = text;
    if (refs.status) refs.status.textContent = text;
  }

  /* --------------------------- Синхронизация --------------------------- */

  function findActive(time) {
    const arr = state.timed;
    let low = 0;
    let high = arr.length - 1;
    let answer = -1;

    while (low <= high) {
      const mid = (low + high) >> 1;
      const value = arr[mid].time;
      if (typeof value === 'number' && value <= time) {
        answer = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }

    return answer;
  }

  function isUserScrolling() {
    return Date.now() < userScrollUntil;
  }

  function scrollToLine(el) {
    const box = refs.lyrics;
    if (!box || !el) return;

    const boxRect = box.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    const delta = elRect.top - boxRect.top - (box.clientHeight - elRect.height) / 2;

    box.scrollTo({ top: Math.max(0, box.scrollTop + delta), behavior: 'smooth' });
  }

  function updateActive(force) {
    if (!state.enabled || !state.timed.length) return;

    const time = (state.currentTime || 0) + (state.offset || 0);
    const index = findActive(time);

    if (!force && index === state.activeIndex) return;

    if (state.activeIndex >= 0 && state.lineEls[state.activeIndex]) {
      state.lineEls[state.activeIndex].classList.remove('scg-active');
    }

    state.activeIndex = index;

    if (index >= 0 && state.lineEls[index]) {
      state.lineEls[index].classList.add('scg-active');
      if (settings.autoScroll && !isUserScrolling()) {
        scrollToLine(state.lineEls[index]);
      }
    }
  }

  function seekToLine(index) {
    const line = state.timed[index];
    if (!line || typeof line.time !== 'number') return;

    const audio = pickAudio();
    if (!audio) return;

    try {
      audio.currentTime = Math.max(0, line.time - (state.offset || 0));
    } catch (err) {
      /* ignore */
    }
  }

  function openGenius() {
    const meta = state.trackMeta && state.trackMeta.title ? state.trackMeta : getMeta();
    const query = [meta.title, meta.artist].filter(Boolean).join(' ').trim();
    const url = query
      ? 'https://genius.com/search?q=' + encodeURIComponent(query)
      : 'https://genius.com';
    window.open(url, '_blank', 'noopener');
  }

  function sendOverlayState(playback, meta) {
    try {
      chrome.runtime.sendMessage(
        {
          type: 'scg-state',
          state: {
            title: meta.title || '',
            artist: meta.artist || '',
            currentTime: playback.currentTime || 0,
            duration: playback.duration || 0,
            paused: !!playback.paused,
            url: location.href,
          },
        },
        () => {
          void chrome.runtime.lastError;
        }
      );
    } catch (err) {
      /* extension context may be reloading */
    }
  }

  function tick() {
    const now = Date.now();
    const playback = getPlaybackState();

    if (now - lastStateSent > 450) {
      lastStateSent = now;
      const meta = getMeta();
      const key = trackKey(meta);

      if (key !== state.trackKey && meta.title) {
        state.trackKey = key;
        state.trackMeta = meta;
        state.offset = 0;
        updateOffsetLabel();
        loadOffsetFor(key);
        loadLyrics(meta, playback.duration, false);
      }

      sendOverlayState(playback, meta);
    }

    if (playback.duration && Math.abs(playback.duration - (state.duration || 0)) > 1) {
      state.duration = playback.duration;
      if (state.result && (!state.result.synced || state.result.rescale)) {
        rebuildTimed();
        renderLyrics();
      }
    }

    state.currentTime = playback.currentTime;
    if (state.enabled) updateActive();
  }

  /* ------------------------------- Настройки ------------------------------- */

  function updateOffsetLabel() {
    if (!refs.offset) return;
    const value = state.offset || 0;
    refs.offset.textContent = (value >= 0 ? '+' : '') + value.toFixed(1) + 's';
  }

  function loadOffsetFor(key) {
    chrome.storage.local.get({ offsets: {} }, (value) => {
      if (state.trackKey !== key) return;
      const offsets = value.offsets || {};
      state.offset = Number(offsets[key]) || 0;
      updateOffsetLabel();
      updateActive(true);
    });
  }

  function saveOffset() {
    if (!state.trackKey) return;

    chrome.storage.local.get({ offsets: {} }, (value) => {
      const offsets = value.offsets || {};
      if (state.offset) offsets[state.trackKey] = state.offset;
      else delete offsets[state.trackKey];
      chrome.storage.local.set({ offsets });
    });
  }

  function changeOffset(delta) {
    state.offset = Math.round((state.offset + delta) * 10) / 10;
    updateOffsetLabel();
    saveOffset();
    updateActive(true);
  }

  function applySettings() {
    if (!refs.panel) return;

    refs.panel.classList.toggle('scg-hidden', !settings.enabled);
    refs.panel.style.setProperty('--scg-font', settings.fontSize + 'px');

    if (refs.autoBtn) {
      refs.autoBtn.textContent = settings.autoScroll ? 'Авто ✓' : 'Авто ✕';
      refs.autoBtn.classList.toggle('scg-on', settings.autoScroll);
    }
  }

  function applyPanelPos(pos) {
    if (!refs.panel || !pos) return;

    const width = refs.panel.offsetWidth || 360;
    const left = Math.min(Math.max(0, Number(pos.left) || 0), Math.max(0, window.innerWidth - width));
    const top = Math.min(Math.max(0, Number(pos.top) || 0), Math.max(0, window.innerHeight - 60));

    refs.panel.style.left = left + 'px';
    refs.panel.style.top = top + 'px';
    refs.panel.style.right = 'auto';
  }

  function onStorageChanged(changes, area) {
    if (area !== 'local') return;

    if (changes.enabled) settings.enabled = changes.enabled.newValue !== false;
    if (changes.fontSize) settings.fontSize = Number(changes.fontSize.newValue) || 16;
    if (changes.autoScroll) settings.autoScroll = changes.autoScroll.newValue !== false;
    if (changes.panelPos && changes.panelPos.newValue) applyPanelPos(changes.panelPos.newValue);

    applySettings();
  }

  /* --------------------------------- UI --------------------------------- */

  function buildPanel() {
    const panel = document.createElement('div');
    panel.id = 'scg-panel';
    panel.classList.add('scg-hidden');
    panel.innerHTML = [
      '<div class="scg-head">',
      '  <div class="scg-brand"><span class="scg-dot"></span>SC Lyrics</div>',
      '  <div class="scg-head-btns">',
      '    <button class="scg-btn" data-act="reload" title="Обновить текст">↻</button>',
      '    <button class="scg-btn" data-act="min" title="Свернуть">–</button>',
      '    <button class="scg-btn" data-act="close" title="Скрыть (Alt+L)">×</button>',
      '  </div>',
      '</div>',
      '<div class="scg-track">',
      '  <div class="scg-song">—</div>',
      '  <div class="scg-artist">—</div>',
      '</div>',
      '<div class="scg-lyrics"></div>',
      '<div class="scg-feedback" hidden>',
      '  <span class="scg-fb-q">Та песня?</span>',
      '  <button class="scg-btn" data-act="fb-good" title="Запомнить и учиться на этом">👍 Да</button>',
      '  <button class="scg-btn" data-act="fb-bad" title="Это не она — найти другую">👎 Нет</button>',
      '  <button class="scg-btn" data-act="fb-link" title="Вставить ссылку на Genius">🔗</button>',
      '</div>',
      '<div class="scg-linkrow" hidden>',
      '  <input class="scg-link" type="url" placeholder="https://genius.com/...-lyrics" autocomplete="off">',
      '  <button class="scg-btn" data-act="fb-link-ok">OK</button>',
      '</div>',
      '<div class="scg-controls">',
      '  <div class="scg-row">',
      '    <button class="scg-btn" data-act="offset-down">−0.5s</button>',
      '    <span class="scg-offset">+0.0s</span>',
      '    <button class="scg-btn" data-act="offset-up">+0.5s</button>',
      '    <button class="scg-btn" data-act="offset-reset">сброс</button>',
      '  </div>',
      '  <div class="scg-row">',
      '    <button class="scg-btn" data-act="font-down">A−</button>',
      '    <button class="scg-btn" data-act="font-up">A+</button>',
      '    <button class="scg-btn scg-on" data-act="auto">Авто ✓</button>',
      '    <button class="scg-btn" data-act="genius" title="Открыть поиск Genius">Genius</button>',
      '  </div>',
      '</div>',
      '<div class="scg-status">Готово</div>',
    ].join('');

    document.documentElement.appendChild(panel);

    refs.panel = panel;
    refs.head = panel.querySelector('.scg-head');
    refs.lyrics = panel.querySelector('.scg-lyrics');
    refs.song = panel.querySelector('.scg-song');
    refs.artist = panel.querySelector('.scg-artist');
    refs.offset = panel.querySelector('.scg-offset');
    refs.status = panel.querySelector('.scg-status');
    refs.autoBtn = panel.querySelector('[data-act="auto"]');
    refs.fb = panel.querySelector('.scg-feedback');
    refs.fbQ = panel.querySelector('.scg-fb-q');
    refs.fbGood = panel.querySelector('[data-act="fb-good"]');
    refs.fbBad = panel.querySelector('[data-act="fb-bad"]');
    refs.fbLink = panel.querySelector('[data-act="fb-link"]');
    refs.fbRow = panel.querySelector('.scg-linkrow');
    refs.fbInput = panel.querySelector('.scg-link');

    // Горячие клавиши SoundCloud (пробел, стрелки) не должны срабатывать, пока печатаем ссылку.
    refs.fbInput.addEventListener('keydown', (event) => {
      event.stopPropagation();
      if (event.key === 'Enter') onFeedbackLinkSubmit();
    });
    refs.fbInput.addEventListener('keyup', (event) => event.stopPropagation());
  }

  function initDrag() {
    const head = refs.head;
    if (!head) return;

    let dragging = false;
    let startX = 0;
    let startY = 0;
    let baseLeft = 0;
    let baseTop = 0;

    head.addEventListener('pointerdown', (event) => {
      if (event.target.closest('button')) return;

      const rect = refs.panel.getBoundingClientRect();
      dragging = true;
      startX = event.clientX;
      startY = event.clientY;
      baseLeft = rect.left;
      baseTop = rect.top;

      try {
        head.setPointerCapture(event.pointerId);
      } catch (err) {
        /* ignore */
      }

      refs.panel.classList.add('scg-dragging');
      event.preventDefault();
    });

    head.addEventListener('pointermove', (event) => {
      if (!dragging) return;

      const left = Math.min(
        Math.max(0, baseLeft + event.clientX - startX),
        Math.max(0, window.innerWidth - 60)
      );
      const top = Math.min(
        Math.max(0, baseTop + event.clientY - startY),
        Math.max(0, window.innerHeight - 40)
      );

      refs.panel.style.left = left + 'px';
      refs.panel.style.top = top + 'px';
      refs.panel.style.right = 'auto';
    });

    const finish = () => {
      if (!dragging) return;
      dragging = false;
      refs.panel.classList.remove('scg-dragging');

      const rect = refs.panel.getBoundingClientRect();
      chrome.storage.local.set({ panelPos: { left: rect.left, top: rect.top } });
    };

    head.addEventListener('pointerup', finish);
    head.addEventListener('pointercancel', finish);
  }

  function initButtons() {
    refs.panel.addEventListener('click', (event) => {
      const button = event.target.closest('[data-act]');
      if (!button) return;

      const action = button.dataset.act;

      if (action === 'close') {
        settings.enabled = false;
        chrome.storage.local.set({ enabled: false });
        applySettings();
      } else if (action === 'min') {
        refs.panel.classList.toggle('scg-min');
      } else if (action === 'reload') {
        const playback = getPlaybackState();
        loadLyrics(getMeta(), playback.duration, true);
      } else if (action === 'offset-down') {
        changeOffset(-0.5);
      } else if (action === 'offset-up') {
        changeOffset(0.5);
      } else if (action === 'offset-reset') {
        state.offset = 0;
        updateOffsetLabel();
        saveOffset();
        updateActive(true);
      } else if (action === 'font-down') {
        settings.fontSize = Math.max(11, settings.fontSize - 1);
        chrome.storage.local.set({ fontSize: settings.fontSize });
        applySettings();
      } else if (action === 'font-up') {
        settings.fontSize = Math.min(28, settings.fontSize + 1);
        chrome.storage.local.set({ fontSize: settings.fontSize });
        applySettings();
      } else if (action === 'auto') {
        settings.autoScroll = !settings.autoScroll;
        chrome.storage.local.set({ autoScroll: settings.autoScroll });
        applySettings();
      } else if (action === 'genius') {
        openGenius();
      } else if (action === 'fb-good') {
        onFeedbackGood();
      } else if (action === 'fb-bad') {
        onFeedbackBad();
      } else if (action === 'fb-link') {
        state.linkOpen = !state.linkOpen;
        renderFeedback();
        if (state.linkOpen) refs.fbInput.focus();
      } else if (action === 'fb-link-ok') {
        onFeedbackLinkSubmit();
      }
    });
  }

  function initScrollGuards() {
    const box = refs.lyrics;
    if (!box) return;

    const mark = () => {
      userScrollUntil = Date.now() + 3500;
    };

    box.addEventListener('wheel', mark, { passive: true });
    box.addEventListener('touchstart', mark, { passive: true });
    box.addEventListener('pointerdown', (event) => {
      if (event.target === box) mark();
    });

    box.addEventListener('click', (event) => {
      const line = event.target.closest('.scg-line');
      if (!line) return;
      seekToLine(Number(line.dataset.index));
    });
  }

  function initResize() {
    window.addEventListener('resize', () => {
      if (!refs.panel) return;

      const rect = refs.panel.getBoundingClientRect();
      if (rect.right > window.innerWidth || rect.bottom > window.innerHeight) {
        const left = Math.max(0, Math.min(rect.left, window.innerWidth - 80));
        const top = Math.max(0, Math.min(rect.top, window.innerHeight - 60));
        refs.panel.style.left = left + 'px';
        refs.panel.style.top = top + 'px';
        refs.panel.style.right = 'auto';
      }
    });
  }

  function initHotkey() {
    window.addEventListener('keydown', (event) => {
      if (!event.altKey) return;

      const key = String(event.key || '').toLowerCase();
      if (key === 'l' || key === 'д') {
        settings.enabled = !settings.enabled;
        chrome.storage.local.set({ enabled: settings.enabled });
        applySettings();
      }
    });
  }

  function initMessages() {
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      if (!message || typeof message !== 'object') return;

      if (message.type === 'scg-get-state') {
        sendResponse({
          ok: true,
          enabled: settings.enabled,
          track: state.trackMeta,
          source: (state.result && state.result.source) || '',
          synced: !!(state.result && state.result.synced),
          status: state.status || '',
          hasLyrics: state.timed.length > 0,
          loading: state.loading,
        });
      } else if (message.type === 'scg-reload') {
        const playback = getPlaybackState();
        loadLyrics(getMeta(), playback.duration, true);
        sendResponse({ ok: true });
      } else if (message.type === 'scg-load-genius-url') {
        loadLyrics(getMeta(), state.duration, true, message.url);
        sendResponse({ ok: true });
      } else if (message.type === 'scg-toggle') {
        settings.enabled = !settings.enabled;
        chrome.storage.local.set({ enabled: settings.enabled });
        applySettings();
        sendResponse({ ok: true, enabled: settings.enabled });
      }
    });
  }

  /* -------------------------------- Старт -------------------------------- */

  function init() {
    if (document.getElementById('scg-panel')) return;

    buildPanel();
    initDrag();
    initButtons();
    initScrollGuards();
    initResize();
    initHotkey();
    initMessages();

    chrome.storage.local.get(DEFAULTS, (value) => {
      settings.enabled = value.enabled !== false;
      settings.fontSize = Number(value.fontSize) || 16;
      settings.autoScroll = value.autoScroll !== false;

      applySettings();
      if (value.panelPos) applyPanelPos(value.panelPos);
      updateOffsetLabel();
    });

    chrome.storage.onChanged.addListener(onStorageChanged);

    setStatus('Готово');
    updateOffsetLabel();
    tick();
    setInterval(tick, 120);

    pollOverlayFeedback();
    setInterval(pollOverlayFeedback, 1500);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
