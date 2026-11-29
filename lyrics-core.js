/* SoundCloud Lyrics Sync — shared core
 * Используется и расширением (через importScripts), и Node-скриптами (через require).
 * Источники: Genius (текст) + LRCLIB (синхронизированные тайминги).
 * Разбор названий и определение автора — в title-resolver.js.
 */
(function (root, factory) {
  const resolver =
    typeof module === 'object' && module.exports ? require('./title-resolver') : root.SCTitleResolver;

  if (!resolver) throw new Error('title-resolver.js должен быть загружен раньше lyrics-core.js');

  const api = factory(resolver);

  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.SCLyricsCore = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (R) {
  'use strict';

  const { normalizeText, similarity, transliterate, phoneticKey, artistSimilarity, collapseDoubles } = R;

  const CACHE = new Map();
  const CACHE_TTL = 6 * 60 * 60 * 1000;

  const GENIUS_SEARCH_PER_PAGE = 10;
  const ACCEPT_SCORE = 0.6; // ниже — не считаем совпадением по названию/автору
  const STRONG_SCORE = 0.85; // выше — дальше не ищем
  const LYRIC_MATCH_MIN = 0.6; // насколько строка из названия должна совпасть со строкой песни

  /* ------------------------------ Публичное API ------------------------------ */

  /**
   * ctx (необязательно, его собирает background из chrome.storage):
   *   brain    — обученная сеть (lyrics-brain.js), даёт поправку к оценке кандидатов
   *   memory   — {url,title,artist}: пользователь уже подтверждал эту песню для этого трека
   *   rejected — [url]: песни, про которые пользователь сказал «не та»
   */
  async function fetchLyrics(rawTrack, force, ctx) {
    const track = normalizeTrack(rawTrack);

    if (!track.title) return emptyResult();

    const context = ctx || {};
    const key = cacheKey(track);
    const cached = CACHE.get(key);
    if (!force && cached && Date.now() - cached.t < CACHE_TTL) return cached.v;

    const analysis = R.analyzeTrack(track);

    let found = null;
    let geniusError = null;

    // 1) Память: этот трек пользователь уже подтверждал — берём ту же песню, без поиска.
    if (context.memory && context.memory.url) {
      try {
        found = await recallFromMemory(context.memory);
      } catch (err) {
        found = null;
      }
    }

    // 2) Обычный поиск (с поправкой нейросети).
    if (!found) {
      try {
        found = await findGeniusLyrics(track, { analysis, brain: context.brain, rejected: context.rejected });
      } catch (err) {
        geniusError = err;
      }
    }

    let lrclib = null;
    try {
      lrclib = await fetchLrclib(track, lrclibTargets(found, analysis), analysis);
    } catch (err) {
      /* ignore */
    }

    // Сеть/блокировка Genius и ничего другого нет — показываем причину, а не «текст не найден».
    if (!found && !lrclib && geniusError) throw geniusError;

    const result = composeResult(found, lrclib, analysis);

    CACHE.set(key, { t: Date.now(), v: result });
    return result;
  }

  async function recallFromMemory(memory) {
    const page = await geniusPage(memory.url);
    if (!page.lines.length) return null;

    const meta = page.meta || {};
    return {
      lines: page.lines,
      url: memory.url,
      matchedBy: 'memory',
      picked: { title: memory.title || meta.title || '', artist: memory.artist || meta.artist || '', score: 1 },
      learn: null,
    };
  }

  async function fetchGeniusUrl(url, rawTrack) {
    if (!isGeniusUrl(url)) throw new Error('Некорректная ссылка Genius');

    const track = normalizeTrack(rawTrack);
    const page = await geniusPage(url);

    if (!page.lines.length) return emptyResult(url);

    // Название и автор берём со страницы Genius: по ним точно находятся тайминги на LRCLIB.
    const picked = page.meta ? { title: page.meta.title, artist: page.meta.artist, score: 1 } : null;
    const found = { lines: page.lines, url, picked, matchedBy: 'manual', learn: null };

    const analysis = R.analyzeTrack(track);
    if (!track.title) return composeResult(found, null, analysis);

    const lrclib = await fetchLrclib(track, lrclibTargets(found, analysis), analysis).catch(() => null);
    return composeResult(found, lrclib, analysis);
  }

  // После ответа пользователя результат в кэше устарел.
  function forgetCached(rawTrack) {
    const track = normalizeTrack(rawTrack);
    const prefix = [normalizeText(track.artist), normalizeText(track.title)].join('|') + '|';
    for (const key of Array.from(CACHE.keys())) if (key.startsWith(prefix)) CACHE.delete(key);
  }

  function memoryKey(rawTrack) {
    const track = normalizeTrack(rawTrack);
    return [normalizeText(track.title), normalizeText(track.artist)].join('|');
  }

  function emptyResult(geniusUrl) {
    return { source: 'none', synced: false, lines: [], geniusUrl: geniusUrl || '' };
  }

  function composeResult(found, lrclib, analysis) {
    const geniusLines = found && found.lines && found.lines.length ? found.lines : null;
    const geniusUrl = (found && found.url) || '';
    const rescale = makeRescale(lrclib, analysis);
    const learn = (found && found.learn) || undefined;

    let resolved = null;
    if (found && found.picked) {
      resolved = { artist: found.picked.artist, title: found.picked.title, matchedBy: found.matchedBy };
    } else if (!geniusLines && lrclib && lrclib.title) {
      resolved = { artist: lrclib.artist, title: lrclib.title, matchedBy: 'lrclib' };
    }

    if (geniusLines) {
      const baseLines = geniusLines.map((text) => ({ text }));

      if (lrclib && lrclib.synced && lrclib.synced.length) {
        const aligned = alignTimings(baseLines, lrclib.synced);
        if (aligned.ratio >= 0.5) {
          return { source: 'genius+lrclib', synced: true, lines: aligned.lines, geniusUrl, rescale, resolved, learn };
        }
      }

      return { source: 'genius', synced: false, lines: baseLines, geniusUrl, resolved, learn };
    }

    if (lrclib && lrclib.synced && lrclib.synced.length) {
      return { source: 'lrclib', synced: true, lines: lrclib.synced, geniusUrl: '', rescale, resolved };
    }

    if (lrclib && lrclib.plain && lrclib.plain.length) {
      return {
        source: 'lrclib',
        synced: false,
        lines: lrclib.plain.map((text) => ({ text })),
        geniusUrl: '',
        resolved,
      };
    }

    return emptyResult(geniusUrl);
  }

  /* ----------------- Пересчёт таймингов для speedup / slowed ----------------- */

  // Тайминги LRCLIB — от оригинала. У ускоренной версии трек короче, у замедленной длиннее.
  function makeRescale(lrclib, analysis) {
    if (!lrclib || !lrclib.duration || !analysis) return undefined;

    const speed = !!analysis.flags.speed;
    const slow = !!analysis.flags.slow;
    if (!speed && !slow) return undefined;

    return { from: lrclib.duration, speed, slow };
  }

  function rescaleFactor(rescale, duration) {
    if (!rescale || !rescale.from || !(Number(duration) > 5)) return 1;

    const k = Number(duration) / rescale.from;
    if (Math.abs(k - 1) < 0.03 || k < 0.5 || k > 2) return 1;

    // Направление должно совпадать с тегом, иначе это просто другая версия/обрезка.
    if (rescale.speed && !rescale.slow && k > 1) return 1;
    if (rescale.slow && !rescale.speed && k < 1) return 1;

    return k;
  }

  function buildTimedLyrics(result, duration) {
    if (!result || !Array.isArray(result.lines) || !result.lines.length) {
      return { lines: [], synced: false, source: (result && result.source) || 'none' };
    }

    if (result.synced && result.lines.every((line) => typeof line.time === 'number')) {
      const k = rescaleFactor(result.rescale, duration);
      return {
        lines: result.lines.map((line) => ({ text: line.text, time: line.time * k })),
        synced: true,
        source: result.source,
      };
    }

    const seconds = Number(duration) || 0;
    if (seconds > 5) {
      return {
        lines: estimateTimings(result.lines, seconds),
        synced: false,
        source: result.source,
      };
    }

    return {
      lines: result.lines.map((line) => ({ text: line.text, time: null })),
      synced: false,
      source: result.source,
    };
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


  function normalizeTrack(raw) {
    const source = raw || {};
    return {
      title: String(source.title || '').trim(),
      artist: String(source.artist || '').trim(),
      duration: Number(source.duration) || 0,
    };
  }

  function cacheKey(track) {
    return [normalizeText(track.artist), normalizeText(track.title), Math.round(track.duration || 0)].join('|');
  }

  /* ---------------------------- Genius: поиск ---------------------------- */

  const GENIUS_HEADERS = {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 YaBrowser/24.12.0.0 Safari/537.36',
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7',
    Referer: 'https://genius.com/',
  };

  // Один запрос к Genius: песни (в т.ч. найденные по строке текста) и артисты.
  async function geniusSearch(query) {
    const url = 'https://genius.com/api/search/multi?per_page=' + GENIUS_SEARCH_PER_PAGE + '&q=' + encodeURIComponent(query);
    const res = await fetch(url, { credentials: 'omit', headers: GENIUS_HEADERS });
    if (!res.ok) throw new Error('genius search ' + res.status);

    const json = await res.json();
    const songs = [];
    const artists = [];
    const sections = (json && json.response && json.response.sections) || [];

    for (const section of sections) {
      if (!section || !Array.isArray(section.hits)) continue;

      if (section.type === 'artist') {
        for (const hit of section.hits) {
          const r = hit && hit.result;
          if (r && r._type === 'artist' && r.id != null && r.name) artists.push({ id: r.id, name: String(r.name) });
        }
        continue;
      }

      if (section.type !== 'song' && section.type !== 'top_hit' && section.type !== 'lyric') continue;

      for (const hit of section.hits) {
        if (!hit || !hit.result || hit.result._type !== 'song') continue;
        const result = hit.result;
        // В какой секции нашли: lyric = совпала строка текста, top_hit = лучшее по мнению Genius.
        result.__sections = [section.type];
        songs.push(result);
      }
    }

    return { songs, artists };
  }

  async function geniusSearchOnce(query) {
    return (await geniusSearch(query)).songs;
  }

  // Каталог артиста («сначала автор, потом название»): до `pages` страниц по 50 песен, по популярности.
  async function geniusArtistSongs(artistId, pages) {
    const out = [];

    for (let page = 1; page <= (pages || 1); page += 1) {
      const url = `https://genius.com/api/artists/${encodeURIComponent(artistId)}/songs?per_page=50&sort=popularity&page=${page}`;
      const res = await fetch(url, { credentials: 'omit', headers: GENIUS_HEADERS });
      if (!res.ok) throw new Error('genius artist ' + res.status);

      const json = await res.json();
      const response = (json && json.response) || {};

      for (const song of response.songs || []) {
        if (!song || !song.url) continue;
        song._type = 'song';
        song.__sections = ['artist'];
        out.push(song);
      }

      if (!response.next_page) break;
    }

    return out;
  }

  function mergeHit(map, hit) {
    const key = hit.id != null ? 'id:' + hit.id : hit.url || hit.full_title;
    if (!key) return;

    const prev = map.get(key);
    if (!prev) {
      map.set(key, hit);
      return;
    }

    prev.__sections = Array.from(new Set([...(prev.__sections || []), ...(hit.__sections || [])]));
  }

  /* ---------------------------- Genius: скоринг ---------------------------- */

  const VARIANT_RE = new RegExp(
    '(?<![\\p{L}\\p{N}])(?:cover|remix|перевод\\p{L}*|translation|traducci[oó]n|türkçe|turkce|sped\\s*up|slowed|nightcore|reverb|8d|demo|live|acoustic|karaoke|караоке|кавер|ремикс|instrumental|инструментал\\p{L}*|минус)(?![\\p{L}\\p{N}])',
    'iu'
  );

  // На Genius есть «страницы-переводы» с отдельными «артистами» — это не оригинал.
  const TRANSLATION_ARTIST_RE = /^genius\s|(?:^|\s)(?:translations?|romanizations?)(?:\s|$)|перевод/i;

  // Направленное включение. variant — название на Genius, query — что мы ищем.
  //  «By the lips» ⊃ «lips»   → 0.8 (на Genius название длиннее, это нормально)
  //  «Cupsize Велосипед» ⊃ «Велосипед» → 0.55 (лишнее слово в НАШЕМ запросе — скорее всего автор)
  function containment(variant, query) {
    const v = normalizeText(variant);
    const q = normalizeText(query);
    if (!v || !q) return 0;

    if (q.length >= 4 && (' ' + v + ' ').includes(' ' + q + ' ')) return 0.8;
    if (v.length >= 4 && (' ' + q + ' ').includes(' ' + v + ' ')) return 0.55;
    return 0;
  }

  function titleScore(variants, query) {
    let best = 0;
    for (const variant of variants) {
      best = Math.max(best, similarity(variant, query), containment(variant, query));
    }
    return best;
  }

  function clamp(v, lo, hi) {
    return Math.min(hi, Math.max(lo, v));
  }

  // 17 признаков кандидата для нейросети (все в диапазоне ~0..1). Порядок менять нельзя без сброса обучения.
  function buildFeatures(f) {
    const kind = (f.hypothesis && f.hypothesis.kind) || '';
    const tokens = f.analysis.clean ? f.analysis.clean.split(' ').length : 0;
    const qLen = normalizeText((f.hypothesis && f.hypothesis.title) || f.analysis.clean).length;

    return [
      f.t,
      f.a,
      f.hasArtist ? 1 : 0,
      (f.hypothesis && f.hypothesis.prior) || 0,
      f.full,
      f.sections.includes('lyric') ? 1 : 0,
      f.sections.includes('top_hit') ? 1 : 0,
      Math.min(1, Math.log10(1 + f.pageviews) / 7),
      f.variantPenalty ? 1 : 0,
      f.analysis.hadSeparator ? 1 : 0,
      f.analysis.uploaderIsLabel ? 1 : 0,
      Math.min(1, tokens / 8),
      /dash/.test(kind) ? 1 : 0,
      ['uploader', 'edge-uploader', 'script-edge', 'discovered'].includes(kind) ? 1 : 0,
      ['title-only', 'full-string'].includes(kind) ? 1 : 0,
      f.sections.includes('artist') ? 1 : 0,
      Math.min(1, f.titleLen / Math.max(1, qLen)),
    ];
  }

  function scoreHit(hit, hypotheses, analysis, brain) {
    if (!hit || hit._type !== 'song') return null;
    if (hit.instrumental) return null;

    const lyricsState = String(hit.lyrics_state || '').toLowerCase();
    if (lyricsState === 'blocked') return null;

    const artists = R.hitArtists(hit);
    const primary = (hit.primary_artist && hit.primary_artist.name) || '';
    if (TRANSLATION_ARTIST_RE.test(primary)) return null;

    const title = String(hit.title || '');
    const variants = Array.from(
      new Set([title, String(hit.title_with_featured || ''), R.cleanTitleLight(title)].filter(Boolean))
    );

    // Лучшая гипотеза «кто автор / что название» для этого хита.
    let best = { score: 0, hypothesis: null, t: 0, a: 0.5 };

    for (const h of hypotheses) {
      const t = titleScore(variants, h.title);
      let base;
      let a = 0.5;

      if (h.artist) {
        // «A x B» / «A & B» — совпадения хватит по любому из соавторов.
        const wanted = [h.artist, ...R.splitNames(h.artist)];
        a = 0;
        for (const name of artists) for (const w of wanted) a = Math.max(a, artistSimilarity(name, w));

        base = t * 0.6 + a * 0.4;
        // Автор известен, а у хита совсем другой — это тёзка-песня, а не наша.
        if (a < 0.3) base *= 0.6;
      } else {
        base = t * 0.8;
      }

      const weighted = base * (0.75 + 0.25 * h.prior);
      if (weighted > best.score) best = { score: weighted, hypothesis: h, t, a };
    }

    // Запасной вариант: вся строка целиком против «Артист Название» (в любом порядке).
    let full = 0;
    for (const name of artists.slice(0, 1)) {
      full = Math.max(
        similarity(`${name} ${title}`, analysis.clean),
        similarity(`${title} ${name}`, analysis.clean)
      );
    }
    if (full * 0.95 > best.score) {
      best = {
        score: full * 0.95,
        hypothesis: { artist: '', title: analysis.clean, prior: 0, kind: 'full-string' },
        t: full,
        a: full,
      };
    }

    let score = best.score;

    // Ремикс/кавер/перевод/спидап-страница, если этого нет в нашем запросе — штраф.
    // (JS \b не знает кириллицу, поэтому границы заданы через \p{L}.)
    const variantPenalty = VARIANT_RE.test(title) && !VARIANT_RE.test(`${analysis.raw} ${analysis.uploader}`);
    if (variantPenalty) score -= 0.25;

    if (lyricsState === 'complete') score += 0.02;

    const sections = hit.__sections || [];
    const pageviews = Number((hit.stats && hit.stats.pageviews) || 0);
    score += Math.min(0.05, Math.log10(1 + pageviews) / 25);

    if (sections.includes('top_hit')) score += 0.05;

    const features = buildFeatures({
      t: best.t,
      a: best.a,
      hasArtist: !!(best.hypothesis && best.hypothesis.artist),
      hypothesis: best.hypothesis,
      full,
      sections,
      pageviews,
      variantPenalty,
      analysis,
      titleLen: normalizeText(title).length,
    });

    // Нейросеть добавляет поправку к «ручной» оценке (в начале обучения она нулевая).
    const adjusted = brain ? clamp(score + brain.delta(features), -1, 2) : score;

    return { score: adjusted, heuristic: score, features, hypothesis: best.hypothesis, pageviews };
  }

  function rankHits(hits, hypotheses, analysis, options) {
    const opts = options || {};
    const rejected = opts.rejected instanceof Set ? opts.rejected : new Set(opts.rejected || []);
    const rows = [];

    for (const hit of hits) {
      if (hit && hit.url && rejected.has(hit.url)) continue; // пользователь уже сказал «не та»

      const scored = scoreHit(hit, hypotheses, analysis, opts.brain);
      if (!scored) continue;

      const sections = hit.__sections || [];
      const lyricish = sections.includes('lyric');

      rows.push({
        hit,
        score: scored.score,
        heuristic: scored.heuristic,
        features: scored.features,
        hypothesis: scored.hypothesis,
        pageviews: scored.pageviews,
        lyricish,
        // Порядок проверки по тексту: хиты, найденные по строке песни, проверяем в первую очередь.
        order: scored.score + (lyricish ? 0.25 : 0),
      });
    }

    rows.sort((a, b) => b.score - a.score || b.pageviews - a.pageviews);
    return rows;
  }

  // Признаки для «учителя»: пользователь указал правильную песню, которой не было среди кандидатов.
  function featuresForHit(hit, analysis) {
    const hypotheses = R.mergeHypotheses(analysis.hypotheses, R.discoverArtists(analysis, [hit]));
    const scored = scoreHit(hit, hypotheses, analysis, null);
    return scored ? { features: scored.features, heuristic: scored.heuristic } : null;
  }

  /* ---------------------- Обучение на ответах пользователя ---------------------- */

  function candidateSample(candidate, y, w) {
    if (!candidate || !Array.isArray(candidate.features) || !Number.isFinite(candidate.h)) return null;
    return { x: candidate.features, h: candidate.h, y, w };
  }

  // «Да, та песня» → выбранная = 1, остальные кандидаты = 0. «Нет, не та» → выбранная = 0.
  function feedbackSamples(verdict, learn) {
    if (!learn || !learn.picked) return [];
    const out = [];

    if (verdict === 'good') {
      out.push(candidateSample(learn.picked, 1, 1));
      for (const c of learn.candidates || []) if (c.url !== learn.picked.url) out.push(candidateSample(c, 0, 0.5));
    } else if (verdict === 'bad') {
      out.push(candidateSample(learn.picked, 0, 1));
    }

    return out.filter(Boolean);
  }

  // Пользователь прислал правильную ссылку: она = 1, всё, что показывали раньше = 0.
  function teachSamples(rawTrack, target, learn) {
    const analysis = R.analyzeTrack(normalizeTrack(rawTrack));
    const out = [];

    const known = ((learn && learn.candidates) || []).find((c) => c.url === target.url);
    if (known) {
      out.push(candidateSample(known, 1, 1.5));
    } else if (target.title) {
      const f = featuresForHit(
        {
          _type: 'song',
          title: target.title,
          primary_artist: { name: target.artist || '' },
          url: target.url,
          stats: {},
          __sections: ['manual'],
        },
        analysis
      );
      if (f) out.push({ x: f.features, h: f.heuristic, y: 1, w: 1.5 });
    }

    for (const c of (learn && learn.candidates) || []) {
      if (c.url !== target.url) out.push(candidateSample(c, 0, 0.5));
    }

    return out.filter(Boolean);
  }

  /* ------------------ Genius: главный поиск (гипотезы → выдача → текст) ------------------ */

  async function findGeniusLyrics(rawTrack, options) {
    const opts = Object.assign({ maxQueries: 10, wave: 2, maxVerifyMeta: 5, maxVerifyLyric: 6 }, options || {});
    const track = normalizeTrack(rawTrack);
    const analysis = opts.analysis || R.analyzeTrack(track);
    const queries = R.buildQueries(analysis, opts.maxQueries);
    const rankOptions = { brain: opts.brain, rejected: new Set(opts.rejected || []) };

    if (!queries.length) return null;

    const hits = new Map();
    const artistPool = new Map();
    const catalogsFetched = new Set();
    let okSearches = 0;
    let lastError = null;
    let hypotheses = analysis.hypotheses;
    let ranking = [];
    const queriesRun = [];
    const catalogs = [];

    for (let i = 0; i < queries.length; i += opts.wave) {
      const wave = queries.slice(i, i + opts.wave);

      const results = await Promise.all(
        wave.map(async (query) => {
          queriesRun.push(query);
          try {
            const found = await geniusSearch(query);
            okSearches += 1;
            return found;
          } catch (err) {
            lastError = err;
            return { songs: [], artists: [] };
          }
        })
      );

      for (const found of results) {
        for (const hit of found.songs) mergeHit(hits, hit);
        for (const artist of found.artists) artistPool.set(String(artist.id), artist);
      }

      // «Сначала автор»: если Genius знает такого артиста — просматриваем его каталог целиком.
      const wanted = hypotheses.filter((h) => h.artist && h.prior >= 0.5).map((h) => h.artist);
      for (const artist of artistPool.values()) {
        if (catalogsFetched.size >= 2 || catalogsFetched.has(String(artist.id))) continue;

        let match = 0;
        for (const name of wanted) match = Math.max(match, artistSimilarity(artist.name, name));
        if (match < 0.8) continue;

        catalogsFetched.add(String(artist.id));
        try {
          for (const song of await geniusArtistSongs(artist.id, 2)) mergeHit(hits, song);
          catalogs.push(artist.name);
        } catch (err) {
          /* каталог — бонус, не обязательное условие */
        }
      }

      const all = Array.from(hits.values());
      // «Обучение» на выдаче: имена артистов из Genius помогают отрезать автора от названия.
      hypotheses = R.mergeHypotheses(analysis.hypotheses, R.discoverArtists(analysis, all));
      ranking = rankHits(all, hypotheses, analysis, rankOptions);

      if (ranking.length && ranking[0].score >= STRONG_SCORE) break;
    }

    // Все запросы упали (403/429/нет сети) — это ошибка, а не «песни нет».
    if (!okSearches && lastError) throw lastError;
    if (!ranking.length) return null;

    const lineCache = new Map();
    const loadLines = async (hit) => {
      if (!hit || !hit.url) return [];
      if (lineCache.has(hit.url)) return lineCache.get(hit.url);

      let lines = [];
      try {
        lines = await geniusLyrics(hit.url);
      } catch (err) {
        lastError = err;
      }

      lineCache.set(hit.url, lines);
      return lines;
    };

    const describe = (row) => ({
      title: row.hit.title || '',
      artist: (row.hit.primary_artist && row.hit.primary_artist.name) || '',
      url: row.hit.url,
      features: row.features,
      h: Number(row.heuristic.toFixed(4)),
    });

    const build = (entry, lines, matchedBy) => ({
      lines,
      url: entry.hit.url,
      matchedBy,
      picked: { ...describe(entry), score: Number(entry.score.toFixed(4)) },
      hypothesis: entry.hypothesis,
      queries: queriesRun,
      catalogs,
      hypotheses: hypotheses.slice(0, 8),
      candidates: ranking.slice(0, 6).map((row) => ({
        ...describe(row),
        score: Number(row.score.toFixed(4)),
        pageviews: row.pageviews,
        lyric: row.lyricish,
      })),
      // Всё, что нужно сети, чтобы выучить ответ пользователя (уходит в панель и возвращается с «Да/Нет»).
      learn: { matchedBy, picked: describe(entry), candidates: ranking.slice(0, 8).map(describe) },
    });

    // Проход 1: совпадение по автору/названию с достаточной уверенностью.
    const byMeta = ranking.filter((row) => row.score >= ACCEPT_SCORE).slice(0, opts.maxVerifyMeta);

    for (const entry of byMeta) {
      const lines = await loadLines(entry.hit);
      if (lines.length) return build(entry, lines, 'metadata');
    }

    // Проход 2: «название» — это строчка из песни. Берём хиты из поиска по тексту
    // и убеждаемся, что строка реально есть в тексте (иначе лучше вернуть «не найдено», чем чужую песню).
    const rest = ranking
      .filter((row) => !byMeta.includes(row) && (row.lyricish || row.score >= 0.2))
      .sort((a, b) => b.order - a.order)
      .slice(0, opts.maxVerifyLyric);

    for (const entry of rest) {
      const lines = await loadLines(entry.hit);
      if (!lines.length) continue;

      let match = 0;
      for (const query of analysis.lyricQueries) match = Math.max(match, scoreLyricMatch(lines, query));

      if (match >= LYRIC_MATCH_MIN) return build(entry, lines, 'lyric-line');
    }

    return null;
  }

  /* ---------------------------- Genius: страница ---------------------------- */

  function isGeniusUrl(url) {
    try {
      const parsed = new URL(url);
      return (
        parsed.protocol === 'https:' &&
        (parsed.hostname === 'genius.com' || parsed.hostname.endsWith('.genius.com'))
      );
    } catch (err) {
      return false;
    }
  }

  async function geniusPage(url) {
    const res = await fetch(url, {
      credentials: 'omit',
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 YaBrowser/24.12.0.0 Safari/537.36',
        Accept: 'application/json, text/plain, */*',
        'Accept-Language': 'ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7',
        Referer: 'https://genius.com/',
      },
    });
    if (!res.ok) throw new Error('genius page ' + res.status);

    const html = await res.text();
    const lines = [];

    for (const block of extractLyricsBlocks(html)) lines.push(...htmlToLines(block));

    return { lines, meta: extractPageMeta(html) };
  }

  async function geniusLyrics(url) {
    return (await geniusPage(url)).lines;
  }

  // «DJ ZUP RAIii – By the lips Lyrics | Genius Lyrics» → { artist, title }
  function extractPageMeta(html) {
    const og =
      /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i.exec(html) ||
      /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i.exec(html);
    const plain = /<title>([^<]+)<\/title>/i.exec(html);

    let raw = decodeEntities((og && og[1]) || (plain && plain[1]) || '');
    raw = raw.replace(/\s*\|\s*Genius.*$/i, '').replace(/\s+Lyrics\s*$/i, '').trim();

    const parts = raw.split(/\s+[–—-]\s+/);
    if (parts.length < 2) return null;

    const artist = parts[0].trim();
    const title = parts.slice(1).join(' - ').trim();
    return artist && title ? { artist, title } : null;
  }

  function extractLyricsBlocks(html) {
    const openRe = /<div\b[^>]*\bdata-lyrics-container\s*=\s*["']true["'][^>]*>/gi;
    const blocks = [];
    let match;

    while ((match = openRe.exec(html))) {
      const start = match.index;
      let depth = 1;
      let end = html.length;

      const tagRe = /<div\b[^>]*>|<\/div\s*>/gi;
      tagRe.lastIndex = openRe.lastIndex;

      let tag;
      while ((tag = tagRe.exec(html))) {
        if (tag[0][1] === '/') {
          depth -= 1;
          if (depth === 0) {
            end = tagRe.lastIndex;
            break;
          }
        } else {
          depth += 1;
        }
      }

      blocks.push(html.slice(start, end));
      openRe.lastIndex = end;
    }

    return blocks;
  }

  const ENTITIES = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
    hellip: '…',
    mdash: '—',
    ndash: '–',
    lsquo: '‘',
    rsquo: '’',
    ldquo: '“',
    rdquo: '”',
    middot: '·',
  };

  function decodeEntities(text) {
    return String(text)
      .replace(/&#x([0-9a-f]+);/gi, (_, hex) => safeChar(parseInt(hex, 16)))
      .replace(/&#(\d+);/g, (_, dec) => safeChar(parseInt(dec, 10)))
      .replace(/&([a-z]+);/gi, (whole, name) => {
        const value = ENTITIES[name.toLowerCase()];
        return value === undefined ? whole : value;
      });
  }

  function safeChar(code) {
    try {
      return String.fromCodePoint(code);
    } catch (err) {
      return '';
    }
  }

  function stripExcludedElements(html) {
    let result = String(html);
    let guard = 0;

    while (guard < 12) {
      guard += 1;

      const openRe = /<([a-z][a-z0-9-]*)\b[^>]*\bdata-exclude-from-selection\s*=\s*["']true["'][^>]*>/gi;
      const match = openRe.exec(result);
      if (!match) break;

      const tag = match[1].toLowerCase();
      const start = match.index;
      const tagRe = new RegExp(`<${tag}\\b[^>]*>|<\\/${tag}\\s*>`, 'gi');
      tagRe.lastIndex = openRe.lastIndex;

      let depth = 1;
      let end = result.length;
      let tagMatch;

      while ((tagMatch = tagRe.exec(result))) {
        if (tagMatch[0][1] === '/') {
          depth -= 1;
          if (depth === 0) {
            end = tagRe.lastIndex;
            break;
          }
        } else {
          depth += 1;
        }
      }

      result = result.slice(0, start) + result.slice(end);
    }

    return result;
  }

  function htmlToLines(fragment) {
    let text = stripExcludedElements(fragment)
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|section|li)>/gi, '\n')
      .replace(/<[^>]+>/g, '');

    text = decodeEntities(text).replace(/\u00a0/g, ' ');

    const noise = /^(you might also like|\d+\s*embed|embed|lyrics)$/i;

    return text
      .split(/\r?\n/)
      .map((line) => line.replace(/[ \t]+/g, ' ').trim())
      .filter((line) => line && !noise.test(line));
  }


  /* ---------------------------- LRCLIB ---------------------------- */

  // Что искать на LRCLIB: если Genius уже нашёл песню — только её «паспортное» название,
  // иначе — лучшие гипотезы (с меньшим доверием).
  function lrclibTargets(found, analysis) {
    const targets = [];
    const seen = new Set();

    const add = (title, artist) => {
      const t = String(title || '').trim();
      const a = String(artist || '').trim();
      const key = `${normalizeText(a)}|${normalizeText(t)}`;
      if (!t || seen.has(key)) return;
      seen.add(key);
      targets.push({ title: t, artist: a });
    };

    if (found && found.picked) {
      add(found.picked.title, found.picked.artist);
      add(R.cleanTitleLight(found.picked.title), found.picked.artist);
      return targets;
    }

    for (const h of (analysis && analysis.hypotheses) || []) add(h.title, h.artist);
    return targets.slice(0, 4);
  }

  async function fetchLrclib(track, targets, analysis) {
    const base = 'https://lrclib.net/api';
    const list = targets && targets.length ? targets : [{ title: track.title, artist: track.artist }];
    const flags = (analysis && analysis.flags) || {};
    // У ускоренных/замедленных версий длительность другая — точное совпадение по ней только мешает.
    const useDuration = track.duration > 0 && !flags.speed && !flags.slow;

    for (const target of list.slice(0, 3)) {
      if (!target.artist || !target.title) continue;

      const params = new URLSearchParams({ artist_name: target.artist, track_name: target.title });
      if (useDuration) params.set('duration', String(Math.round(track.duration)));

      try {
        const res = await fetch(`${base}/get?${params.toString()}`, { credentials: 'omit' });
        if (!res.ok) continue;

        const data = await res.json();
        if (!data || (!data.syncedLyrics && !data.plainLyrics)) continue;
        if (similarity(data.trackName || '', target.title) < 0.6) continue;

        return toLrclibResult(data);
      } catch (err) {
        /* ignore */
      }
    }

    const queries = [];
    const push = (value) => {
      const q = String(value || '').replace(/\s+/g, ' ').trim();
      if (q && !queries.includes(q)) queries.push(q);
    };

    for (const target of list.slice(0, 3)) {
      push([target.artist, target.title].filter(Boolean).join(' '));
      push(target.title);
    }
    if (analysis && analysis.clean) push(analysis.clean);

    const candidates = [];
    const seen = new Set();

    for (const q of queries.slice(0, 5)) {
      try {
        const res = await fetch(`${base}/search?q=${encodeURIComponent(q)}`, { credentials: 'omit' });
        if (!res.ok) continue;

        const arr = await res.json();
        if (!Array.isArray(arr)) continue;

        for (const item of arr) {
          if (!item || (!item.syncedLyrics && !item.plainLyrics)) continue;
          const key = item.id != null ? `id:${item.id}` : `${item.trackName}|${item.artistName}`;
          if (seen.has(key)) continue;
          seen.add(key);
          candidates.push(item);
        }
      } catch (err) {
        /* ignore */
      }
    }

    const best = pickLrclib(candidates, list, track, flags);
    return best ? toLrclibResult(best) : null;
  }

  function toLrclibResult(data) {
    const synced = data.syncedLyrics ? parseLrc(data.syncedLyrics) : [];
    const plain = String(data.plainLyrics || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    return {
      synced,
      plain,
      duration: Number(data.duration) || 0,
      title: String(data.trackName || ''),
      artist: String(data.artistName || ''),
    };
  }

  function pickLrclib(arr, targets, track, flags) {
    if (!Array.isArray(arr) || !arr.length) return null;

    const hasDuration = track.duration > 0 && !(flags && (flags.speed || flags.slow));

    let best = null;
    let bestScore = -1;

    for (const item of arr) {
      for (const target of targets) {
        const t = similarity(item.trackName || '', target.title || '');
        if (t < 0.5) continue; // название обязано быть похожим, иначе это чужая песня

        const a = target.artist ? artistSimilarity(item.artistName || '', target.artist) : 0.5;
        const d =
          hasDuration && item.duration
            ? Math.min(1, Math.abs(item.duration - track.duration) / Math.max(15, track.duration))
            : 0.5;

        const score = t * 0.6 + a * 0.25 + (1 - d) * 0.15;
        if (score > bestScore) {
          bestScore = score;
          best = item;
        }
      }
    }

    return bestScore >= 0.55 ? best : null;
  }

  function parseLrc(text) {
    const out = [];
    const tagRe = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;

    for (const raw of String(text).split(/\r?\n/)) {
      tagRe.lastIndex = 0;
      const times = [];
      let end = 0;
      let match;

      while ((match = tagRe.exec(raw))) {
        const minutes = Number(match[1]);
        const seconds = Number(match[2]);
        let fraction = 0;

        if (match[3]) {
          fraction = Number(match[3].padEnd(3, '0').slice(0, 3)) / 1000;
        }

        times.push(minutes * 60 + seconds + fraction);
        end = tagRe.lastIndex;
      }

      if (!times.length) continue;

      const lineText = raw.slice(end).replace(/\s+/g, ' ').trim();
      if (!lineText) continue;

      for (const time of times) out.push({ time, text: lineText });
    }

    out.sort((a, b) => a.time - b.time);
    return out;
  }

  /* ------------------------- Выравнивание ------------------------- */

  function alignTimings(lines, lrc) {
    const n = lines.length;
    const m = lrc.length;

    if (!n || !m) return { lines, ratio: 0 };

    const used = new Array(m).fill(false);
    const out = lines.map((line) => ({ ...line }));

    let matches = 0;
    let minJ = 0;

    for (let i = 0; i < n; i += 1) {
      const expected = n > 1 ? (i * (m - 1)) / (n - 1) : 0;
      const ratio = m / n;
      const windowSize = Math.max(3, Math.ceil(3 * Math.max(1, ratio)));
      const from = Math.max(minJ, Math.floor(expected - windowSize));
      const to = Math.min(m - 1, Math.ceil(expected + windowSize));

      let bestJ = -1;
      let bestScore = 0;

      for (let j = from; j <= to; j += 1) {
        if (used[j]) continue;
        const score = similarity(out[i].text, lrc[j].text);
        if (score > bestScore) {
          bestScore = score;
          bestJ = j;
        }
      }

      if (bestJ >= 0 && bestScore >= 0.45) {
        out[i].time = lrc[bestJ].time;
        used[bestJ] = true;
        minJ = bestJ + 1;
        matches += 1;
      }
    }

    const ratio = matches / n;
    if (!matches) return { lines: out, ratio: 0 };

    const known = [];
    for (let i = 0; i < n; i += 1) {
      if (typeof out[i].time === 'number') known.push(i);
    }

    for (let i = 0; i < n; i += 1) {
      if (typeof out[i].time === 'number') continue;

      let prev = -1;
      let next = -1;

      for (const k of known) {
        if (k < i) prev = k;
        else if (k > i) {
          next = k;
          break;
        }
      }

      if (prev >= 0 && next >= 0) {
        const f = (i - prev) / (next - prev);
        out[i].time = out[prev].time + f * (out[next].time - out[prev].time);
      } else if (prev >= 0) {
        out[i].time = out[prev].time + (i - prev) * 2.5;
      } else if (next >= 0) {
        out[i].time = Math.max(0, out[next].time - (next - i) * 2.5);
      }
    }

    return { lines: out, ratio };
  }

  /* --------------------------- Утилиты --------------------------- */

  // Насколько строка `query` (из названия трека) встречается в тексте. 0 — нет, 1 — строка целиком.
  function scoreLyricMatch(lines, query) {
    const base = normalizeText(query);
    if (!base) return 0;

    const targets = [base];
    const collapsedTarget = collapseDoubles(base);
    if (collapsedTarget !== base) targets.push(collapsedTarget);

    const valid = targets.filter((target) => target.split(' ').filter(Boolean).length >= 2);
    if (!valid.length) return 0;

    let best = 0;

    for (const line of lines || []) {
      const text = typeof line === 'string' ? line : line && line.text;
      const norm = normalizeText(text);
      if (!norm) continue;

      // «басс»/«бас» — сравниваем и как есть, и со схлопнутыми повторами.
      const variants = [norm];
      const collapsedLine = collapseDoubles(norm);
      if (collapsedLine !== norm) variants.push(collapsedLine);

      for (const variant of variants) {
        const lineTokens = new Set(variant.split(' '));

        for (const target of valid) {
          const tokens = target.split(' ').filter(Boolean);

          if (variant === target) {
            best = Math.max(best, 1);
            continue;
          }

          if (variant.includes(target)) {
            const ratio = target.length / Math.max(1, variant.length);
            best = Math.max(best, 0.6 + 0.3 * ratio);
            continue;
          }

          if (tokens.length >= 2 && tokens.every((token) => lineTokens.has(token))) {
            const ratio = tokens.length / Math.max(1, lineTokens.size);
            best = Math.max(best, 0.3 + 0.3 * ratio);
            continue;
          }

          if (tokens.length >= 3 && similarity(variant, target) >= 0.75) {
            best = Math.max(best, 0.35);
          }
        }
      }
    }

    return best;
  }

  function lyricContainsLine(lines, query) {
    return scoreLyricMatch(lines, query) > 0;
  }

  return {
    fetchLyrics,
    fetchGeniusUrl,
    findGeniusLyrics,
    buildTimedLyrics,
    rescaleFactor,
    estimateTimings,
    parseLrc,
    alignTimings,
    similarity,
    normalizeText,
    transliterate,
    phoneticKey,
    artistSimilarity,
    lyricContainsLine,
    scoreLyricMatch,
    extractLyricsBlocks,
    htmlToLines,
    geniusLyrics,
    geniusPage,
    geniusSearch,
    geniusSearchOnce,
    geniusArtistSongs,
    rankHits,
    feedbackSamples,
    teachSamples,
    forgetCached,
    memoryKey,
    analyzeTrack: R.analyzeTrack,
    resolver: R,
  };
});
