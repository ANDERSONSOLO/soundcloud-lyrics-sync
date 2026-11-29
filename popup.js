const $ = (id) => document.getElementById(id);

let activeTab = null;
let currentTrack = { title: '', artist: '' };

function getActiveTab() {
  return new Promise((resolve) => {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      resolve(tabs && tabs[0] ? tabs[0] : null);
    });
  });
}

function sendToTab(tabId, message) {
  return new Promise((resolve) => {
    try {
      chrome.tabs.sendMessage(tabId, message, (response) => {
        if (chrome.runtime.lastError) resolve(null);
        else resolve(response);
      });
    } catch (err) {
      resolve(null);
    }
  });
}

function isSoundCloud(url) {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.hostname === 'soundcloud.com' || parsed.hostname.endsWith('.soundcloud.com');
  } catch (err) {
    return false;
  }
}

function setHint(text) {
  $('hint').textContent = text;
}

function renderState(state) {
  const track = (state && state.track) || {};
  currentTrack = { title: track.title || '', artist: track.artist || '' };

  $('song').textContent = track.title || '—';
  $('artist').textContent = track.artist || '';
  $('enabled').checked = state.enabled !== false;

  let badge = 'Ожидание';
  if (state.loading) badge = 'Загрузка…';
  else if (state.hasLyrics) {
    if (state.source === 'genius+lrclib') badge = 'Genius + синхрон';
    else if (state.source === 'genius') badge = 'Genius (оценка)';
    else if (state.source === 'lrclib') badge = state.synced ? 'LRCLIB синхрон' : 'LRCLIB';
    else badge = 'Текст найден';
  } else if (state.status) {
    badge = state.status;
  }

  $('badge').textContent = badge;
  setHint(state.enabled ? 'Панель активна на странице SoundCloud.' : 'Панель скрыта. Alt+L — показать.');
}

async function refresh() {
  if (!activeTab) return;

  const state = await sendToTab(activeTab.id, { type: 'scg-get-state' });
  if (state && state.ok) renderState(state);
}

function sendToBackground(message) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message, (response) => {
        if (chrome.runtime.lastError) resolve(null);
        else resolve(response);
      });
    } catch (err) {
      resolve(null);
    }
  });
}

async function refreshBrain() {
  const res = await sendToBackground({ type: 'scg-brain-stats' });
  if (!res || !res.ok) {
    $('brain').textContent = 'недоступно';
    return;
  }

  const s = res.stats;
  $('brain').textContent = `${s.architecture || 'MLP'} · ${s.params || 0} параметров · ${s.examples || 0} исправлений · ${s.samples || 0} примеров · память: ${s.remembered || 0}`;
}

async function init() {
  refreshBrain();

  $('brainReset').addEventListener('click', async () => {
    if (!confirm('Забыть всё, чему научилась сеть, и все запомненные песни?')) return;
    await sendToBackground({ type: 'scg-brain-reset' });
    refreshBrain();
  });

  const stored = await chrome.storage.local.get({ enabled: false, fontSize: 16, autoScroll: true });

  $('enabled').checked = stored.enabled !== false;
  $('autoScroll').checked = stored.autoScroll !== false;
  $('fontSize').value = String(stored.fontSize || 16);
  $('fontVal').textContent = (stored.fontSize || 16) + 'px';

  $('enabled').addEventListener('change', (event) => {
    chrome.storage.local.set({ enabled: event.target.checked });
  });

  $('autoScroll').addEventListener('change', (event) => {
    chrome.storage.local.set({ autoScroll: event.target.checked });
  });

  $('fontSize').addEventListener('input', (event) => {
    const value = Number(event.target.value);
    $('fontVal').textContent = value + 'px';
    chrome.storage.local.set({ fontSize: value });
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.enabled) $('enabled').checked = changes.enabled.newValue !== false;
    if (changes.autoScroll) $('autoScroll').checked = changes.autoScroll.newValue !== false;
    if (changes.fontSize) {
      const value = Number(changes.fontSize.newValue) || 16;
      $('fontSize').value = String(value);
      $('fontVal').textContent = value + 'px';
    }
  });

  activeTab = await getActiveTab();

  if (!activeTab || !isSoundCloud(activeTab.url)) {
    $('badge').textContent = 'SoundCloud не открыт';
    setHint('Открой soundcloud.com и включи трек.');
    $('reload').disabled = true;
    $('genius').disabled = true;
    $('loadUrl').disabled = true;
    $('geniusUrl').disabled = true;
    return;
  }

  $('reload').addEventListener('click', async () => {
    await sendToTab(activeTab.id, { type: 'scg-reload' });
    setTimeout(refresh, 700);
  });

  $('genius').addEventListener('click', () => {
    const query = [currentTrack.title, currentTrack.artist].filter(Boolean).join(' ').trim();
    const url = query
      ? 'https://genius.com/search?q=' + encodeURIComponent(query)
      : 'https://genius.com';
    chrome.tabs.create({ url });
  });

  const loadManualUrl = async () => {
    const url = $('geniusUrl').value.trim();
    if (!url) return;

    if (!/^https:\/\/([a-z0-9-]+\.)?genius\.com\//i.test(url)) {
      setHint('Нужна ссылка вида https://genius.com/...');
      return;
    }

    const response = await sendToTab(activeTab.id, { type: 'scg-load-genius-url', url });
    if (!response || !response.ok) {
      setHint('Не удалось отправить ссылку. Обнови страницу SoundCloud.');
      return;
    }

    setHint('Загружаю текст по ссылке…');
    setTimeout(refresh, 900);
  };

  $('loadUrl').addEventListener('click', loadManualUrl);
  $('geniusUrl').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') loadManualUrl();
  });

  const state = await sendToTab(activeTab.id, { type: 'scg-get-state' });

  if (state && state.ok) {
    renderState(state);
  } else {
    setHint('Обнови страницу SoundCloud, чтобы расширение подключилось.');
  }

  setInterval(refresh, 1000);
}

init();
