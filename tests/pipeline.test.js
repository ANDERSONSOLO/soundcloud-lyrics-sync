/* Запуск: node --test tests
 * Сеть не нужна: Genius и LRCLIB подменены (mock fetch).
 * Тексты песен в моках — выдуманные заглушки, не настоящие.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const R = require('../title-resolver');
const core = require('../lyrics-core');

/* ------------------------------ mock-инфраструктура ------------------------------ */

function song(id, title, artist, extra = {}) {
  return {
    _type: 'song',
    id,
    title,
    title_with_featured: title,
    primary_artist: { name: artist },
    featured_artists: [],
    url: `https://genius.com/song-${id}-lyrics`,
    stats: { pageviews: extra.pageviews || 1000 },
    lyrics_state: 'complete',
  };
}

function page(lines, og) {
  const head = og ? `<head><meta property="og:title" content="${og}"></head>` : '';
  return `<html>${head}<body><div data-lyrics-container="true">${lines.join('<br/>')}</div></body></html>`;
}

/**
 * search: (query) => { top_hit?, song?, lyric? } — массивы result-объектов
 * pages: { [url]: [lines] }
 * lrclib: { get?: (url)=>obj|null, search?: (q)=>array }
 */
function installFetch({ search, pages = {}, lrclib = {}, geniusStatus = 200, artistSongs = {}, og = {} }) {
  const calls = [];

  globalThis.fetch = async (input) => {
    const url = String(input);
    calls.push(url);

    if (url.startsWith('https://genius.com/api/search/multi')) {
      if (geniusStatus !== 200) return new Response('blocked', { status: geniusStatus });
      const q = decodeURIComponent(new URL(url).searchParams.get('q'));
      const found = search(q) || {};
      const sections = Object.entries(found).map(([type, results]) => ({
        type,
        hits: results.map((result) => ({ result: JSON.parse(JSON.stringify(result)) })),
      }));
      return new Response(JSON.stringify({ response: { sections } }), { status: 200 });
    }

    if (url.startsWith('https://genius.com/api/artists/')) {
      const id = url.split('/api/artists/')[1].split('/')[0];
      const songs = artistSongs[id];
      if (!songs) return new Response('nope', { status: 404 });
      return new Response(JSON.stringify({ response: { songs: JSON.parse(JSON.stringify(songs)), next_page: null } }), {
        status: 200,
      });
    }

    if (url.startsWith('https://genius.com/')) {
      const lines = pages[url];
      if (!lines) return new Response('nope', { status: 404 });
      return new Response(page(lines, og[url]), { status: 200 });
    }

    if (url.startsWith('https://lrclib.net/api/get')) {
      const data = lrclib.get ? lrclib.get(url) : null;
      return data ? new Response(JSON.stringify(data), { status: 200 }) : new Response('{}', { status: 404 });
    }

    if (url.startsWith('https://lrclib.net/api/search')) {
      const q = decodeURIComponent(new URL(url).searchParams.get('q'));
      const data = lrclib.search ? lrclib.search(q) : [];
      return new Response(JSON.stringify(data), { status: 200 });
    }

    return new Response('?', { status: 404 });
  };

  return calls;
}

/* ------------------------------ 1. «Мозг»: разбор названия ------------------------------ */

test('чистит speedup/hoodtrap/скобки и запоминает флаги', () => {
  const a = R.analyzeTrack({ title: 'Мы наваливаем басс (Брудское и спидап)', artist: 'паблик' });
  assert.equal(a.clean, 'Мы наваливаем басс');
  assert.equal(a.flags.speed, true);

  const b = R.analyzeTrack({ title: 'Cupsize - Велосипед (speed up) [hoodtrap]', artist: 'HOODTRAP MUSIC' });
  assert.equal(b.clean, 'Cupsize Велосипед');
  assert.equal(b.flags.speed, true);

  const c = R.analyzeTrack({ title: 'Грибы - Копы | slowed + reverb', artist: 'xxx' });
  assert.equal(c.clean, 'Грибы Копы');
  assert.equal(c.flags.slow, true);
});

test('слово bass/басс само по себе — не тег', () => {
  const a = R.analyzeTrack({ title: 'Bass Down Low', artist: '' });
  assert.equal(a.clean, 'Bass Down Low');
});

test('если вычистили всё — откатывается (песня «Phonk»)', () => {
  const a = R.analyzeTrack({ title: 'Phonk', artist: 'dj x' });
  assert.equal(a.clean, 'Phonk');
});

test('«Велосипед Cupsize» + загрузчик Cupsize → автор Cupsize, название Велосипед', () => {
  const a = R.analyzeTrack({ title: 'Велосипед Cupsize', artist: 'Cupsize Official' });
  assert.deepEqual([a.hypotheses[0].artist, a.hypotheses[0].title], ['Cupsize', 'Велосипед']);
});

test('«Велосипед Cupsize» при лейбле-загрузчике → автор по смене алфавита', () => {
  const a = R.analyzeTrack({ title: 'Велосипед Cupsize', artist: 'Phonk Nation' });
  assert.equal(a.uploaderIsLabel, true);
  const top = a.hypotheses.find((h) => h.kind === 'script-edge' && h.artist === 'Cupsize');
  assert.ok(top, 'ожидалась гипотеза Cupsize → Велосипед');
  assert.equal(top.title, 'Велосипед');
});

test('капсайзы ≈ Cupsize (фонетика)', () => {
  assert.ok(R.artistSimilarity('Капсайзы', 'Cupsize') >= 0.85);
  assert.ok(R.artistSimilarity('Грибы', 'Cupsize') < 0.5);
});

test('автор «открывается» из выдачи Genius (Грибы + Копы)', () => {
  const analysis = R.analyzeTrack({ title: 'Грибы Копы', artist: 'какой-то паблик' });
  const found = R.discoverArtists(analysis, [song(1, 'Копы', 'Грибы')]);
  assert.deepEqual([found[0].artist, found[0].title], ['Грибы', 'Копы']);
});

test('кириллические «басс/бас» схлопываются, латиница не портится', () => {
  assert.equal(R.collapseDoubles('Мы наваливаем басс'), 'Мы наваливаем бас');
  assert.equal(R.collapseDoubles('Trap Queen'), 'Trap Queen');
});

/* ------------------------------ 2. Поиск на Genius ------------------------------ */

test('Велосипед Cupsize: находит нужную песню, пропускает перевод и тёзку', async () => {
  const good = song(1, 'Велосипед', 'Капсайзы', { pageviews: 5000 });
  const translation = song(2, 'Велосипед (Russian Translation)', 'Genius Russian Translations', { pageviews: 99999 });
  const namesake = song(3, 'Велосипед', 'Совсем Другой Артист', { pageviews: 900000 });

  installFetch({
    search: () => ({ song: [translation, namesake, good] }),
    pages: {
      [good.url]: ['строка один', 'строка два'],
      [namesake.url]: ['чужой текст'],
      [translation.url]: ['перевод'],
    },
  });

  const found = await core.findGeniusLyrics({ title: 'Велоспипед Cupsize', artist: 'Cupsize', duration: 180 });

  assert.ok(found, 'должен найти');
  assert.equal(found.picked.artist, 'Капсайзы');
  assert.equal(found.url, good.url);
});

test('строка из песни: «Мы наваливаем басс (…спидап)» → песня из выдачи по тексту', async () => {
  const target = song(10, 'Копы', 'Грибы', { pageviews: 100 });
  const decoy = song(11, 'Мы', 'Случайный Артист', { pageviews: 5000000 });

  installFetch({
    search: () => ({ lyric: [target], song: [decoy] }),
    pages: {
      [target.url]: ['заглушка', 'мы наваливаем бас', 'ещё заглушка'],
      [decoy.url]: ['совсем другой текст'],
    },
  });

  const found = await core.findGeniusLyrics({
    title: 'Мы наваливаем басс (Брудское и спидап)',
    artist: 'какой-то паблик',
    duration: 150,
  });

  assert.ok(found);
  assert.equal(found.picked.title, 'Копы');
  assert.equal(found.matchedBy, 'lyric-line');
});

test('чужая песня не подсовывается, если строки нет в тексте (старый баг)', async () => {
  const wrong = song(20, 'Мы', 'Случайный Артист', { pageviews: 9000000 });

  installFetch({
    search: () => ({ lyric: [wrong], song: [wrong] }),
    pages: { [wrong.url]: ['вообще другая песня', 'ни слова про то'] },
  });

  const found = await core.findGeniusLyrics({ title: 'Мы наваливаем басс (спидап)', artist: 'паблик' });
  assert.equal(found, null);
});

test('тёзка с чужим автором отклоняется, когда автор известен', async () => {
  const namesake = song(30, 'Велосипед', 'Совсем Другой Артист', { pageviews: 9000000 });

  installFetch({
    search: () => ({ song: [namesake] }),
    pages: { [namesake.url]: ['чужой текст'] },
  });

  const found = await core.findGeniusLyrics({ title: 'Cupsize - Велосипед (speed up)', artist: 'xxx' });
  assert.equal(found, null);
});

test('Genius блокирует (403): ошибка, а не «не найдено»', async () => {
  installFetch({ search: () => ({}), geniusStatus: 403 });
  await assert.rejects(core.fetchLyrics({ title: 'Копы', artist: 'Грибы' }, true), /genius search 403/);
});

/* ------------------------------ 3. Весь пайплайн + тайминги ------------------------------ */

test('speedup: тайминги LRCLIB пересчитываются под длительность ускоренного трека', async () => {
  const hit = song(40, 'Велосипед', 'Cupsize', { pageviews: 5000 });
  const lines = ['строка один', 'строка два', 'строка три'];

  installFetch({
    search: () => ({ song: [hit] }),
    pages: { [hit.url]: lines },
    lrclib: {
      // оригинал длится 200 с; в нашем speedup — 160 с (ускорение ×1.25)
      get: () => ({
        trackName: 'Велосипед',
        artistName: 'Cupsize',
        duration: 200,
        syncedLyrics: '[00:10.00] строка один\n[00:50.00] строка два\n[01:40.00] строка три',
      }),
    },
  });

  const result = await core.fetchLyrics(
    { title: 'Cupsize - Велосипед (speed up)', artist: 'HOODTRAP MUSIC', duration: 160 },
    true
  );

  assert.equal(result.source, 'genius+lrclib');
  assert.equal(result.synced, true);
  assert.equal(result.resolved.title, 'Велосипед');
  assert.ok(result.rescale, 'должен быть пересчёт');

  const timed = core.buildTimedLyrics(result, 160);
  assert.ok(Math.abs(timed.lines[0].time - 8) < 0.01, `ожидали 8с, получили ${timed.lines[0].time}`);
  assert.ok(Math.abs(timed.lines[2].time - 80) < 0.01);

  // без правильной длительности — остаются оригинальные тайминги
  const same = core.buildTimedLyrics(result, 200);
  assert.ok(Math.abs(same.lines[0].time - 10) < 0.01);
});

test('rescaleFactor не трогает тайминги, если направление не совпадает с тегом', () => {
  // тег speedup, а трек ДЛИННЕЕ оригинала — значит это не ускорение
  assert.equal(core.rescaleFactor({ from: 160, speed: true, slow: false }, 200), 1);
  assert.equal(core.rescaleFactor({ from: 200, speed: true, slow: false }, 160), 0.8);
  assert.equal(core.rescaleFactor({ from: 200, speed: false, slow: true }, 240), 1.2);
});

test('LRCLIB: песня с другим названием не принимается', async () => {
  installFetch({
    search: () => ({}),
    lrclib: {
      search: () => [
        { id: 1, trackName: 'Совсем другое', artistName: 'Другой', duration: 180, syncedLyrics: '[00:01.00] чужое' },
      ],
    },
  });

  const result = await core.fetchLyrics({ title: 'Cupsize - Велосипед', artist: 'xxx', duration: 180 }, true);
  assert.equal(result.source, 'none');
});


/* ------------------------------ 4. Реальные провалы пользователя ------------------------------ */

test('«DJ ZUP RAIii - lips»: на Genius «By the lips» находится через каталог артиста', async () => {
  const noise = [
    song(100, 'Lips', 'Какой-то Артист', { pageviews: 5000000 }),
    song(101, 'Lips', 'Ещё Один Артист', { pageviews: 3000000 }),
  ];
  const right = song(102, 'By the lips', 'DJ ZUP RAIii', { pageviews: 300 });
  delete right.stats; // у песни из каталога может не быть статистики

  const calls = installFetch({
    search: (q) => {
      const out = { song: noise };
      if (/zup/i.test(q) && !/lips/i.test(q)) out.artist = [{ _type: 'artist', id: 77, name: 'DJ ZUP RAIii' }];
      return out;
    },
    artistSongs: { 77: [right] },
    pages: { [noise[0].url]: ['чужой текст'], [noise[1].url]: ['тоже чужой'], [right.url]: ['строка один', 'строка два'] },
  });

  const found = await core.findGeniusLyrics({
    title: 'DJ ZUP RAIii - lips (bass b',
    artist: 'undernicotine',
    duration: 120,
  });

  assert.ok(found, 'раньше здесь было «текст не найден»');
  assert.equal(found.picked.title, 'By the lips');
  assert.equal(found.picked.artist, 'DJ ZUP RAIii');
  assert.deepEqual(found.catalogs, ['DJ ZUP RAIii']);
  assert.ok(calls.some((u) => u.includes('/api/artists/77/songs')));
});

test('«Все, что нас не убивает - Speed up x Bass boost»: одинокий «x» больше не мешает', async () => {
  const a = R.analyzeTrack({ title: 'Все, что нас не убивает - Speed up x Bass boost', artist: 'killswat' });
  assert.equal(a.clean, 'Все, что нас не убивает');
  assert.equal(a.flags.speed, true);
  assert.ok(a.hypotheses.every((h) => h.title !== 'x' && h.artist !== 'x'));

  const hit = song(200, 'Всё, что нас не убивает', 'Какой-то Артист', { pageviews: 4000 });
  const calls = installFetch({
    search: () => ({ song: [hit] }),
    pages: { [hit.url]: ['строка один', 'строка два'] },
  });

  const found = await core.findGeniusLyrics({
    title: 'Все, что нас не убивает - Speed up x Bass boost',
    artist: 'killswat',
    duration: 140,
  });

  assert.ok(found, 'раньше здесь было «текст не найден»');
  assert.equal(found.picked.title, 'Всё, что нас не убивает'); // ё/е не мешает
  assert.ok(!calls.some((u) => /q=[^&]*%20x(%20|&|$)/.test(u)), 'в запросах не должно быть висящего «x»');
});

/* ------------------------------ 5. Обучение, память, «не та песня» ------------------------------ */

const { createBrain } = require('../lyrics-brain');

test('«не та песня»: отклонённая не показывается снова, берётся следующая', async () => {
  const first = song(300, 'Копы', 'Грибы', { pageviews: 90000 });
  const second = song(301, 'Копы', 'Грибы (live)', { pageviews: 1000 });

  installFetch({
    search: () => ({ song: [first, second] }),
    pages: { [first.url]: ['первый текст'], [second.url]: ['второй текст'] },
  });

  const track = { title: 'Грибы - Копы', artist: 'xxx', duration: 130 };
  const one = await core.fetchLyrics(track, true);
  assert.equal(one.geniusUrl, first.url);

  const two = await core.fetchLyrics(track, true, { rejected: [first.url] });
  assert.notEqual(two.geniusUrl, first.url);
});

test('нейросеть: ответ «не та» понижает оценку, «та» — повышает; поведение до обучения не меняется', async () => {
  const hit = song(310, 'Копы', 'Грибы', { pageviews: 90000 });
  installFetch({ search: () => ({ song: [hit] }), pages: { [hit.url]: ['текст'] } });

  const track = { title: 'Грибы - Копы', artist: 'xxx', duration: 130 };
  const brain = createBrain();

  const before = await core.fetchLyrics(track, true, { brain });
  const baseline = await core.fetchLyrics(track, true);
  assert.deepEqual(before.learn.picked.features, baseline.learn.picked.features);
  assert.equal(brain.delta(before.learn.picked.features), 0, 'необученная сеть не меняет оценку');

  const bad = core.feedbackSamples('bad', before.learn);
  assert.equal(bad.length, 1);
  brain.train(bad, { epochs: 60 });
  const afterBad = brain.delta(before.learn.picked.features);
  assert.ok(afterBad < -0.05, `после «не та» ожидали заметный минус, получили ${afterBad}`);

  const good = core.feedbackSamples('good', before.learn);
  brain.train(good, { epochs: 200 });
  const afterGood = brain.delta(before.learn.picked.features);
  assert.ok(afterGood > afterBad, 'после «та» оценка должна вырасти');
});

test('учитель: правильная ссылка Genius обучает сеть и записывается как положительный пример', async () => {
  const right = { url: 'https://genius.com/Dj-zup-raiii-by-the-lips-lyrics', title: 'By the lips', artist: 'DJ ZUP RAIii' };
  const samples = core.teachSamples({ title: 'DJ ZUP RAIii - lips (bass b', artist: 'undernicotine' }, right, null);

  assert.equal(samples.length, 1);
  assert.equal(samples[0].y, 1);
  assert.equal(samples[0].x.length, 17);

  const brain = createBrain();
  const before = brain.delta(samples[0].x);
  brain.train(samples, { epochs: 80 });
  assert.ok(brain.delta(samples[0].x) > before);
});

test('память: подтверждённая песня берётся сразу, без поиска', async () => {
  const url = 'https://genius.com/Dj-zup-raiii-by-the-lips-lyrics';
  const calls = installFetch({
    search: () => ({}),
    pages: { [url]: ['строка один', 'строка два'] },
    og: { [url]: 'DJ ZUP RAIii – By the lips Lyrics | Genius Lyrics' },
  });

  const result = await core.fetchLyrics(
    { title: 'DJ ZUP RAIii - lips (bass b', artist: 'undernicotine', duration: 100 },
    true,
    { memory: { url, title: 'By the lips', artist: 'DJ ZUP RAIii' } }
  );

  assert.equal(result.geniusUrl, url);
  assert.equal(result.resolved.matchedBy, 'memory');
  assert.ok(!calls.some((u) => u.includes('/api/search/multi')), 'поиск не должен запускаться');
});

test('ссылка Genius вручную: название и автор берутся со страницы (og:title)', async () => {
  const url = 'https://genius.com/Dj-zup-raiii-by-the-lips-lyrics';
  installFetch({
    search: () => ({}),
    pages: { [url]: ['строка один'] },
    og: { [url]: 'DJ ZUP RAIii – By the lips Lyrics | Genius Lyrics' },
  });

  const result = await core.fetchGeniusUrl(url, { title: 'DJ ZUP RAIii - lips', artist: 'u', duration: 100 });
  assert.equal(result.resolved.artist, 'DJ ZUP RAIii');
  assert.equal(result.resolved.title, 'By the lips');
});
