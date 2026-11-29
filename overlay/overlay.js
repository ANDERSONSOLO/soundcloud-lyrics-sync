/* SoundCloud Lyrics Sync — рендерер оверлея */

(() => {
  const api = window.overlayAPI;

  const el = {
    song: document.getElementById('song'),
    artist: document.getElementById('artist'),
    lyrics: document.getElementById('lyrics'),
    offset: document.getElementById('offset'),
    opacity: document.getElementById('opacity'),
    status: document.getElementById('status'),
    btnLock: document.getElementById('btn-lock'),
    btnHide: document.getElementById('btn-hide'),
    btnQuit: document.getElementById('btn-quit'),
    fbQ: document.getElementById('fb-q'),
    fbLinkRow: document.getElementById('fb-linkrow'),
    fbUrl: document.getElementById('fb-url'),
    fbHint: document.getElementById('fb-hint'),
  };

  const state = {
    config: {
      backgroundOpacity: 0.35,
      fontSize: 20,
      editMode: false,
      offsetByTrack: {},
    },
    playback: null,
    lyrics: null,
    lines: [],
    lineEls: [],
    trackKey: '',
    activeIndex: -1,
    lastPaintAt: 0,
    userScrollAt: 0,
    lastTouchAt: 0,
    opacityTimer: null,
    raf: 0,
  };

  const SECTION_BRACKET = /^\[[^\]]{1,40}\]$/;
  const SECTION_WORD =
    /^(verse|chorus|bridge|intro|outro|pre[- ]?chorus|hook|refrain|припев|куплет|бридж|интро|аутро|пре[- ]?хук|промежуток)\b/i;

  /* ------------------------------ утилиты ------------------------------ */

  function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
  }

  function trackKey(playback) {
    if (!playback) return '';
    const title = String(playback.title || '').trim().toLowerCase();
    const artist = String(playback.artist || '').trim().toLowerCase();
    return title + '|' + artist;
  }

  function isSection(text) {
    const value = String(text || '').trim();
    if (!value) return false;
    return SECTION_BRACKET.test(value) || SECTION_WORD.test(value);
  }

  function sourceLabel(source) {
    if (source === 'genius+lrclib') return 'Genius + LRCLIB';
    if (source === 'genius') return 'Genius';
    if (source === 'lrclib') return 'LRCLIB';
    return '';
  }

  function offsetForTrack() {
    const map = state.config.offsetByTrack || {};
    return Number(map[state.trackKey]) || 0;
  }

  function currentTime() {
    const playback = state.playback;
    if (!playback) return 0;

    let time = Number(playback.currentTime) || 0;

    if (!playback.paused && playback.receivedAt) {
      time += (Date.now() - playback.receivedAt) / 1000;
    }

    const duration = Number(playback.duration) || 0;
    if (duration > 0) time = Math.min(time, duration);

    return Math.max(0, time + offsetForTrack());
  }

  /* ------------------------------ конфиг ------------------------------ */

  function applyConfig(config) {
    if (!config || typeof config !== 'object') return;

    state.config = { ...state.config, ...config };

    document.documentElement.style.setProperty(
      '--bg-alpha',
      String(clamp(Number(state.config.backgroundOpacity) || 0.35, 0.05, 0.95))
    );
    document.documentElement.style.setProperty(
      '--font-size',
      clamp(Number(state.config.fontSize) || 20, 12, 48) + 'px'
    );

    document.body.classList.toggle('edit', !!state.config.editMode);

    if (el.opacity) {
      el.opacity.value = String(Math.round((Number(state.config.backgroundOpacity) || 0.35) * 100));
    }

    updateOffsetLabel();
    updateStatus();
    paint(true);
  }

  /* ---------------------------- воспроизведение ---------------------------- */

  function onPlayback(playback) {
    if (!playback || typeof playback !== 'object') return;

    const previousKey = state.trackKey;
    const nextKey = trackKey(playback);

    state.playback = { ...playback, receivedAt: Date.now() };
    state.trackKey = nextKey;

    el.song.textContent = playback.title || 'Без названия';
    el.artist.textContent = playback.artist || '';

    document.title = [playback.title, playback.artist].filter(Boolean).join(' — ') || 'SoundCloud Lyrics';

    if (previousKey && nextKey !== previousKey) {
      const lyricsKey = (state.lyrics && state.lyrics.trackKey) || '';
      if (lyricsKey && lyricsKey !== nextKey) {
        state.lyrics = {
          loading: true,
          lines: [],
          synced: false,
          source: '',
          error: '',
          trackKey: nextKey,
        };
        clearLyrics('Ищу текст…');
      }
      state.activeIndex = -1;
      showFbHint('');
      if (el.fbLinkRow) el.fbLinkRow.hidden = true;
    }

    updateOffsetLabel();
    updateStatus();
    paint(true);
  }

  /* -------------------------------- текст -------------------------------- */

  function onLyrics(payload) {
    if (!payload || typeof payload !== 'object') return;

    const key = String(payload.trackKey || '');
    const currentKey = state.trackKey;

    if (key && currentKey && key !== currentKey && !payload.loading && !payload.error) {
      return;
    }

    state.lyrics = payload;

    if (!state.trackKey && key) {
      state.trackKey = key;
      updateOffsetLabel();
    }

    if (payload.loading) {
      clearLyrics('Ищу текст…');
      updateStatus();
      return;
    }

    if (payload.error) {
      clearLyrics(payload.error);
      updateStatus();
      return;
    }

    if (!Array.isArray(payload.lines) || !payload.lines.length) {
      clearLyrics('Текст не найден. Можно вставить ссылку Genius в настройках расширения.');
      updateStatus();
      return;
    }

    renderLines(payload.lines);
    updateStatus();
    paint(true);
  }

  function renderLines(lines) {
    state.lines = lines;
    state.lineEls = [];
    state.activeIndex = -1;

    const fragment = document.createDocumentFragment();

    for (const line of lines) {
      const node = document.createElement('div');
      const text = String(line.text || '');

      node.className = 'line' + (isSection(text) ? ' section' : '');
      node.textContent = text;

      fragment.appendChild(node);
      state.lineEls.push(node);
    }

    el.lyrics.textContent = '';
    el.lyrics.appendChild(fragment);
    el.lyrics.scrollTop = 0;
  }

  function clearLyrics(message) {
    state.lines = [];
    state.lineEls = [];
    state.activeIndex = -1;

    el.lyrics.textContent = '';

    const node = document.createElement('div');
    node.className = 'placeholder';
    node.textContent = message || '';
    el.lyrics.appendChild(node);
  }

  /* ------------------------------ отрисовка ------------------------------ */

  function findActiveIndex(time) {
    const lines = state.lines;
    let low = 0;
    let high = lines.length - 1;
    let answer = -1;

    while (low <= high) {
      const middle = (low + high) >> 1;
      const lineTime = lines[middle].time;

      if (typeof lineTime === 'number' && lineTime <= time) {
        answer = middle;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }

    return answer;
  }

  function scrollToLine(index, force) {
    if (!force && Date.now() - state.userScrollAt < 2500) return;

    const node = state.lineEls[index];
    if (!node) return;

    const container = el.lyrics;
    const containerRect = container.getBoundingClientRect();
    const nodeRect = node.getBoundingClientRect();

    const target =
      container.scrollTop +
      (nodeRect.top - containerRect.top) -
      container.clientHeight / 2 +
      nodeRect.height / 2;

    const top = clamp(target, 0, Math.max(0, container.scrollHeight - container.clientHeight));

    container.scrollTo({ top, behavior: 'smooth' });
  }

  function paint(force) {
    const now = Date.now();

    if (!force && now - state.lastPaintAt < 70) return;
    state.lastPaintAt = now;

    if (!state.lines.length) return;

    const index = findActiveIndex(currentTime());

    if (index === state.activeIndex) return;

    if (state.activeIndex >= 0 && state.lineEls[state.activeIndex]) {
      state.lineEls[state.activeIndex].classList.remove('active');
    }

    state.activeIndex = index;

    if (index >= 0 && state.lineEls[index]) {
      state.lineEls[index].classList.add('active');
      scrollToLine(index, force);
    }
  }

  function loop() {
    paint(false);
    state.raf = requestAnimationFrame(loop);
  }

  /* -------------------------------- статус -------------------------------- */

  function updateStatus() {
    if (!el.status) return;

    const playback = state.playback || {};
    const lyrics = state.lyrics || {};
    const parts = [];

    if (playback.title) {
      parts.push(playback.artist ? playback.artist + ' — ' + playback.title : playback.title);
    }

    if (lyrics.loading) {
      parts.push('загрузка…');
    } else if (lyrics.error) {
      parts.push(lyrics.error);
    } else if (Array.isArray(lyrics.lines) && lyrics.lines.length) {
      parts.push(lyrics.synced ? 'синхронизировано' : 'оценка по длительности');
    }

    const source = sourceLabel(lyrics.source);
    if (source) parts.push(source);

    el.status.textContent = parts.join(' · ') || 'Готово';
    updateFeedbackLabel();
  }

  function updateOffsetLabel() {
    if (!el.offset) return;
    const value = offsetForTrack();
    el.offset.textContent = (value >= 0 ? '+' : '') + value.toFixed(1) + 's';
  }

  /* ------------------------- обучение: «та песня?» ------------------------- */

  function showFbHint(text) {
    if (!el.fbHint) return;
    el.fbHint.textContent = text || '';
    el.fbHint.hidden = !text;
  }

  function updateFeedbackLabel() {
    if (!el.fbQ) return;

    const lyrics = state.lyrics || {};

    if (lyrics.loading) el.fbQ.textContent = 'Ищу текст…';
    else if (lyrics.error) el.fbQ.textContent = 'Текст не найден';
    else if (Array.isArray(lyrics.lines) && lyrics.lines.length) el.fbQ.textContent = 'Та песня?';
    else el.fbQ.textContent = 'Текст не найден';
  }

  function sendVerdict(verdict) {
    if (!state.trackKey) {
      showFbHint('Сначала включи трек на SoundCloud.');
      return;
    }

    api.sendFeedback({ type: 'verdict', verdict, trackKey: state.trackKey });
    showFbHint(verdict === 'bad' ? 'Сказал сети: «не та» — ищу другую…' : 'Запомнил, учусь…');
  }

  function toggleLinkRow() {
    if (!el.fbLinkRow) return;

    el.fbLinkRow.hidden = !el.fbLinkRow.hidden;
    if (!el.fbLinkRow.hidden && el.fbUrl) el.fbUrl.focus();
  }

  function submitLink() {
    const url = (el.fbUrl && el.fbUrl.value ? el.fbUrl.value : '').trim();

    if (!/^https:\/\/([a-z0-9-]+\.)?genius\.com\//i.test(url)) {
      showFbHint('Нужна ссылка вида https://genius.com/...-lyrics');
      return;
    }

    if (!state.trackKey) {
      showFbHint('Сначала включи трек на SoundCloud.');
      return;
    }

    api.sendFeedback({ type: 'url', url, trackKey: state.trackKey });

    if (el.fbUrl) el.fbUrl.value = '';
    if (el.fbLinkRow) el.fbLinkRow.hidden = true;
    showFbHint('Отправил правильный текст — сеть учится…');
  }

  /* -------------------------------- действия -------------------------------- */

  function changeOffset(delta) {
    if (!state.trackKey) return;

    const map = { ...(state.config.offsetByTrack || {}) };
    const current = Number(map[state.trackKey]) || 0;
    const next = Math.round((current + delta) * 10) / 10;

    if (Math.abs(next) < 0.05) delete map[state.trackKey];
    else map[state.trackKey] = next;

    state.config.offsetByTrack = map;
    api.setConfig({ offsetByTrack: map });

    updateOffsetLabel();
    paint(true);
  }

  function resetOffset() {
    if (!state.trackKey) return;

    const map = { ...(state.config.offsetByTrack || {}) };
    delete map[state.trackKey];

    state.config.offsetByTrack = map;
    api.setConfig({ offsetByTrack: map });

    updateOffsetLabel();
    paint(true);
  }

  function changeFont(delta) {
    const next = clamp((Number(state.config.fontSize) || 20) + delta, 12, 48);

    state.config.fontSize = next;
    document.documentElement.style.setProperty('--font-size', next + 'px');
    api.setConfig({ fontSize: next });
  }

  function touch() {
    if (!state.config.editMode) return;

    const now = Date.now();
    if (now - state.lastTouchAt < 1000) return;
    state.lastTouchAt = now;
    api.touch();
  }

  function bindUi() {
    if (el.btnLock) el.btnLock.addEventListener('click', () => api.setEditMode(false));
    if (el.btnHide) el.btnHide.addEventListener('click', () => api.hide());
    if (el.btnQuit) el.btnQuit.addEventListener('click', () => api.quit());

    document.querySelectorAll('[data-act]').forEach((button) => {
      button.addEventListener('click', () => {
        const action = button.dataset.act;

        if (action === 'offset-down') changeOffset(-0.5);
        else if (action === 'offset-up') changeOffset(0.5);
        else if (action === 'offset-reset') resetOffset();
        else if (action === 'font-down') changeFont(-1);
        else if (action === 'font-up') changeFont(1);
        else if (action === 'fb-good') sendVerdict('good');
        else if (action === 'fb-bad') sendVerdict('bad');
        else if (action === 'fb-link') toggleLinkRow();
        else if (action === 'fb-link-ok') submitLink();
      });
    });

    if (el.fbUrl) {
      el.fbUrl.addEventListener('keydown', (event) => {
        event.stopPropagation();
        if (event.key === 'Enter') submitLink();
      });
      el.fbUrl.addEventListener('keyup', (event) => event.stopPropagation());
    }

    if (el.opacity) {
      el.opacity.addEventListener('input', () => {
        const value = clamp(Number(el.opacity.value) / 100, 0.05, 0.95);

        state.config.backgroundOpacity = value;
        document.documentElement.style.setProperty('--bg-alpha', String(value));

        clearTimeout(state.opacityTimer);
        state.opacityTimer = setTimeout(() => {
          api.setConfig({ backgroundOpacity: value });
        }, 150);
      });
    }

    el.lyrics.addEventListener(
      'wheel',
      () => {
        state.userScrollAt = Date.now();
      },
      { passive: true }
    );

    el.lyrics.addEventListener(
      'pointerdown',
      () => {
        state.userScrollAt = Date.now();
      },
      { passive: true }
    );

    ['pointermove', 'pointerdown', 'wheel', 'keydown'].forEach((name) => {
      window.addEventListener(name, touch, { passive: true });
    });

    window.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') api.setEditMode(false);
    });

    window.addEventListener('resize', () => {
      if (state.activeIndex >= 0) scrollToLine(state.activeIndex, true);
    });
  }

  /* ------------------------------- запуск ------------------------------- */

  async function init() {
    if (!api) {
      clearLyrics('Оверлей не подключён (preload не загрузился).');
      return;
    }

    bindUi();

    api.onConfig(applyConfig);

    api.onEditMode((enabled) => {
      state.config.editMode = !!enabled;
      document.body.classList.toggle('edit', !!enabled);
      if (enabled) api.touch();
      paint(true);
    });

    api.onPlayback(onPlayback);
    api.onLyrics(onLyrics);

    try {
      const config = await api.getConfig();
      applyConfig(config);
    } catch (err) {
      applyConfig({});
    }

    loop();
  }

  init();
})();
