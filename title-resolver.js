/* SoundCloud Lyrics Sync — title resolver («лёгкий локальный ИИ»)
 *
 * Это не нейросеть и ничего не скачивает: чистая эвристика, ~0 мс и 0 КБ моделей.
 * Что делает:
 *   1. Вычищает из названия мусор: speedup, slowed, hoodtrap, nightcore, [скобки], feat., prod. и т.п.
 *      (флаги speedup/slowed запоминаются — они нужны для пересчёта таймингов).
 *   2. Сначала определяет АВТОРА, потом НАЗВАНИЕ. Строит несколько гипотез с весами:
 *        «Artist - Title», «Title - Artist», «Title Artist» (по загрузчику / по смене алфавита),
 *        «название — это строчка из песни» (автора нет).
 *   3. После первых результатов Genius «учится» на них: имена артистов из выдачи
 *      используются как словарь, чтобы отрезать автора от названия (Грибы + Копы).
 *
 * Работает и в расширении (importScripts → self.SCTitleResolver), и в Node (require).
 */
(function (root, factory) {
  const api = factory();

  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.SCTitleResolver = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /* ------------------------------------------------------------------ */
  /* Текстовые утилиты                                                   */
  /* ------------------------------------------------------------------ */

  function normalizeText(value) {
    return String(value || '')
      .toLowerCase()
      .replace(/ё/g, 'е')
      .replace(/\[[^\]]*\]/g, ' ')
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // «басс» → «бас», «дааа» → «да». Только кириллица: в латинице двойные буквы обычно настоящие (Queen).
  function collapseDoubles(value) {
    return String(value || '').replace(/([\u0400-\u04FF])\1+/giu, '$1');
  }

  // Dice по биграммам: устойчив к опечаткам и перестановке слов.
  function similarity(a, b) {
    const x = normalizeText(a);
    const y = normalizeText(b);

    if (!x && !y) return 0;
    if (x === y) return 1;
    if (x.length < 2 || y.length < 2) return 0;

    const xMap = new Map();
    const yMap = new Map();

    for (let i = 0; i < x.length - 1; i += 1) {
      const gram = x.slice(i, i + 2);
      xMap.set(gram, (xMap.get(gram) || 0) + 1);
    }
    for (let i = 0; i < y.length - 1; i += 1) {
      const gram = y.slice(i, i + 2);
      yMap.set(gram, (yMap.get(gram) || 0) + 1);
    }

    let intersection = 0;
    for (const [gram, count] of xMap) {
      intersection += Math.min(count, yMap.get(gram) || 0);
    }

    const total = x.length - 1 + (y.length - 1);
    return total ? (2 * intersection) / total : 0;
  }

  const TRANSLIT_MAP = {
    а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i',
    й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't',
    у: 'u', ф: 'f', х: 'h', ц: 'c', ч: 'ch', ш: 'sh', щ: 'sch', ъ: '', ы: 'y', ь: '',
    э: 'e', ю: 'yu', я: 'ya',
  };

  function transliterate(value) {
    return String(value || '')
      .toLowerCase()
      .split('')
      .map((ch) => (TRANSLIT_MAP[ch] !== undefined ? TRANSLIT_MAP[ch] : ch))
      .join('');
  }

  // «Скелет» звучания: капсайзы ≈ Cupsize (оба → kpsz).
  function phoneticKey(value) {
    let s = transliterate(value).replace(/[^a-z0-9]/g, '');
    if (!s) return '';

    s = s
      .replace(/ph/g, 'f')
      .replace(/ck/g, 'k')
      .replace(/qu/g, 'k')
      .replace(/c(?=[aou])/g, 'k')
      .replace(/c(?=[eiy])/g, 's')
      .replace(/c/g, 'k')
      .replace(/x/g, 'ks');

    const skeleton = s.replace(/[aeiouy]/g, '');
    return skeleton || s;
  }

  function artistSimilarity(a, b) {
    const base = similarity(a, b);
    if (base >= 0.95) return base;

    const pa = phoneticKey(a);
    const pb = phoneticKey(b);
    // Слишком короткий «скелет» совпадает у кучи разных имён — не доверяем.
    if (pa.length < 3 || pb.length < 3) return base;

    return Math.max(base, similarity(pa, pb) * 0.92);
  }

  function scriptOf(token) {
    const cyr = /[\u0400-\u04FF]/.test(token);
    const lat = /[A-Za-z]/.test(token);
    if (cyr && !lat) return 'cyr';
    if (lat && !cyr) return 'lat';
    return cyr && lat ? 'mix' : 'other';
  }

  function squash(value) {
    return String(value || '').replace(/\s+/g, ' ').trim();
  }

  function trimJunk(value) {
    return squash(value).replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  }

  /* ------------------------------------------------------------------ */
  /* Словарь мусорных тегов                                              */
  /* ------------------------------------------------------------------ */

  const WB_BEFORE = '(?<![\\p{L}\\p{N}])';
  const WB_AFTER = '(?![\\p{L}\\p{N}])';

  // Однозначные теги — вырезаются из любого места названия.
  const ANY_TAG_DEFS = [
    {
      flag: 'speed',
      src: String.raw`speed\s*[-_.]?\s*up(?:ed)?|sped\s*[-_.]?\s*up|сп[иеэ]д\s*[-_.]?\s*ап+|night\s*core|найт\s*кор`,
    },
    {
      flag: 'slow',
      src: String.raw`slowed(?:\s*(?:\+|&|and|n|x)?\s*reverb(?:ed)?)?|slow\s*(?:\+|&)\s*reverb|слоу(?:ед|д)?(?:\s*[+&]?\s*рев\p{L}*)?`,
    },
    {
      flag: 'fx',
      src: String.raw`hood\s*[-_]?\s*trap|худ\s*[-_]?\s*тр[эе]п|bass\s*[-_]?\s*boost(?:ed)?|бас+\s*[-_]?\s*буст(?:ед)?|(?:8|16)d(?:\s*audio)?|type\s*beat`,
    },
    {
      flag: 'media',
      src: String.raw`official\s*(?:music\s*)?(?:video|audio|lyrics?\s*video|clip|visuali[sz]er)|(?:lyrics?|music)\s*video|video\s*clip|free\s*download|скачать|премьера\s*клипа`,
    },
  ];

  // Слова-«метки» — вырезаются только с краёв названия (иначе можно задеть настоящее название).
  // start: true — можно резать и в начале.
  const EDGE_TAG_DEFS = [
    { flag: 'speed', start: true, src: String.raw`ускоренн\p{L}*|ускорен\p{L}*|быстрая\s+версия` },
    { flag: 'slow', start: true, src: String.raw`замедленн\p{L}*|медленная\s+версия` },
    { flag: 'reverb', start: false, src: String.raw`reverb(?:ed)?|реверб\p{L}*` },
    { flag: 'remix', start: false, src: String.raw`remix(?:ed)?|ремикс|re-?edit|bootleg|mashup|мэшап|edit|flip|rework|vip` },
    { flag: 'cover', start: false, src: String.raw`cover|кавер` },
    { flag: 'genre', start: false, src: String.raw`phonk|фонк|trap|тр[эе]п|трап|drill|дрилл|hyperpop|lo-?fi` },
    {
      flag: 'media',
      start: true,
      src: String.raw`official|video|audio|lyrics?|clip|клип|видео|аудио|hd|hq|4k|1080p|mv|премьера|новинка|snippet|preview`,
    },
    { flag: 'year', start: false, src: String.raw`(?:19|20)\d{2}` },
  ];

  function compileTag(def, edge) {
    const core = `${WB_BEFORE}(?:${def.src})${WB_AFTER}`;
    return {
      flag: def.flag,
      once: new RegExp(core, 'iu'),
      all: new RegExp(core, 'giu'),
      end: edge ? new RegExp(`${WB_BEFORE}(?:${def.src})[^\\p{L}\\p{N}]*$`, 'iu') : null,
      start: edge && def.start ? new RegExp(`^[^\\p{L}\\p{N}]*(?:${def.src})${WB_AFTER}`, 'iu') : null,
    };
  }

  const ANY_TAGS = ANY_TAG_DEFS.map((def) => compileTag(def, false));
  const EDGE_TAGS = EDGE_TAG_DEFS.map((def) => compileTag(def, true));

  function markFlag(flags, flag) {
    if (flag === 'media' || flag === 'year' || flag === 'genre') return;
    flags[flag] = true;
  }

  function detectFlags(text, flags) {
    for (const tag of ANY_TAGS) if (tag.once.test(text)) markFlag(flags, tag.flag);
    for (const tag of EDGE_TAGS) if (tag.once.test(text)) markFlag(flags, tag.flag);
  }

  function stripAnyTags(text, flags) {
    let s = text;
    for (const tag of ANY_TAGS) {
      if (tag.once.test(s)) {
        markFlag(flags, tag.flag);
        s = s.replace(tag.all, ' ');
      }
    }
    return s;
  }

  function stripEdgeTags(text, flags) {
    let s = trimJunk(text);

    for (let guard = 0; guard < 8; guard += 1) {
      let changed = false;

      for (const tag of EDGE_TAGS) {
        if (tag.end && tag.end.test(s)) {
          markFlag(flags, tag.flag);
          s = trimJunk(s.replace(tag.end, ' '));
          changed = true;
        }
        if (tag.start && tag.start.test(s)) {
          markFlag(flags, tag.flag);
          s = trimJunk(s.replace(tag.start, ' '));
          changed = true;
        }
      }

      if (!changed || !s) break;
    }

    return s;
  }

  /* ------------------------------------------------------------------ */
  /* Скобки, feat., prod.                                                */
  /* ------------------------------------------------------------------ */

  const BRACKET_RE = /\([^()]*\)|\[[^\[\]]*\]|\{[^{}]*\}|（[^（）]*）|【[^【】]*】|「[^「」]*」|『[^『』]*』/g;

  function stripBrackets(text) {
    let s = String(text || '');
    const inner = [];

    for (let i = 0; i < 4; i += 1) {
      let found = false;
      s = s.replace(BRACKET_RE, (match) => {
        found = true;
        inner.push(match.slice(1, -1));
        return ' ';
      });
      if (!found) break;
    }

    // Незакрытая скобка в конце: «Песня (Брутское и спидап»
    s = s.replace(/[(\[{（【][^)\]}）】]*$/u, (match) => {
      inner.push(match.slice(1));
      return ' ';
    });

    return { text: s, inner };
  }

  const FEAT_RE = new RegExp(
    `${WB_BEFORE}(?:feat(?:uring)?\\.?|ft\\.?|при\\s+уч(?:астии|\\.)?|с\\s+уч\\.)\\s+([^()\\[\\]|]+?)(?=\\s+[-–—]\\s+|\\s*[(\\[|]|$)`,
    'iu'
  );

  function splitNames(value) {
    return String(value || '')
      .split(/\s*[,&+×]\s*|\s+(?:x|х|and|и)\s+/i)
      .map(trimJunk)
      .filter(Boolean);
  }

  function extractFeats(text) {
    let s = String(text || '');
    const feats = [];

    for (let guard = 0; guard < 3; guard += 1) {
      const match = FEAT_RE.exec(s);
      if (!match) break;
      feats.push(...splitNames(match[1]));
      s = s.slice(0, match.index) + ' ' + s.slice(match.index + match[0].length);
    }

    return { text: s, feats };
  }

  const PROD_RE = new RegExp(`${WB_BEFORE}(?:prod\\.?|produced)(?:\\s+by)?\\.?\\s+[^|()\\[\\]]*$`, 'iu');

  /* ------------------------------------------------------------------ */
  /* Разбор названия                                                     */
  /* ------------------------------------------------------------------ */

  // Что остаётся после вырезания тегов: «Speed up x Bass boost» → «x» → пусто.
  const DANGLING_START = /^[^\p{L}\p{N}]*(?:(?:x|х|and|и|vs|with)(?![\p{L}\p{N}])|[&+×])[^\p{L}\p{N}]*/iu;
  const DANGLING_END = /[^\p{L}\p{N}]*(?:(?<![\p{L}\p{N}])(?:x|х|and|и|vs|with)|[&+×])[^\p{L}\p{N}]*$/iu;

  function stripDangling(text) {
    let s = String(text || '');

    for (let i = 0; i < 3; i += 1) {
      const next = s.replace(DANGLING_START, '').replace(DANGLING_END, '');
      if (next === s) break;
      s = next;
    }

    return s;
  }

  const SEP_RE = /\s+[-–—‒―−]+\s+|\s*[|•·｜]\s*|\s+\/{1,2}\s+/;

  function prepareTitle(raw, flags) {
    let s = String(raw || '')
      .replace(/[\u200b-\u200f\u2060\ufeff]/g, '')
      .replace(/_/g, ' ');
    s = squash(s);

    const brackets = stripBrackets(s);
    s = brackets.text;

    const feats = [];
    for (const piece of brackets.inner) {
      detectFlags(piece, flags);
      feats.push(...extractFeats(piece).feats);
    }

    const featPass = extractFeats(s);
    s = featPass.text;
    feats.push(...featPass.feats);

    s = s.replace(PROD_RE, ' ');

    const parts = [];

    for (const piece of s.split(SEP_RE)) {
      const before = trimJunk(piece);
      let part = stripEdgeTags(stripAnyTags(piece, flags), flags);

      // Если из части вырезали теги, а она осталась «Название x» / «x Название» — убираем висящий союз.
      if (trimJunk(part) !== before) part = stripDangling(part);

      part = trimJunk(part);
      if (part) parts.push(part);
    }

    return { parts, feats, bracketText: brackets.inner.join(' ') };
  }

  const LABEL_RE = new RegExp(
    `${WB_BEFORE}(?:records?|recordings|label|entertainment|promo|channel|network|nation|archive|reposts?|uploads?|mixes|hub|media|tv|radio|vibes|phonk|hoodtrap|trap|drill|beats|collective|team|squad|world|zone|club|page|fans?|community|paradise|empire|cloud|lyrics|sounds?|рекордс|лейбл|паблик|канал|репосты?|подборка|сообщество|фан|фанат\\p{L}*)${WB_AFTER}`,
    'iu'
  );

  function cleanUploader(value) {
    let s = squash(String(value || '').replace(/_/g, ' '));
    s = stripBrackets(s).text;
    s = s.replace(/\s*[-–—]\s*topic$/i, ' ');
    s = stripAnyTags(s, {});
    s = s.replace(
      new RegExp(`${WB_BEFORE}(?:official|music|records|recordings|channel|beats|productions?|prod)[^\\p{L}\\p{N}]*$`, 'iu'),
      ' '
    );
    return trimJunk(s);
  }

  function stripArtistFromTitle(title, artist) {
    const tokens = squash(title).split(' ').filter(Boolean);
    if (!artist || tokens.length < 2) return squash(title);

    const maxK = Math.min(4, tokens.length - 1);
    for (let k = 1; k <= maxK; k += 1) {
      if (artistSimilarity(tokens.slice(0, k).join(' '), artist) >= 0.85) return tokens.slice(k).join(' ');
      if (artistSimilarity(tokens.slice(-k).join(' '), artist) >= 0.85) return tokens.slice(0, -k).join(' ');
    }

    return squash(title);
  }

  /**
   * Главная функция. На входе — то, что видит SoundCloud:
   *   { title: 'Велосипед Cupsize (speed up) [hoodtrap]', artist: 'Cupsize Official' }
   * («artist» на SoundCloud — это ЗАГРУЗЧИК, настоящий автор может быть в названии).
   */
  function analyzeTrack(rawTrack) {
    const track = rawTrack || {};
    const rawTitle = squash(track.title);
    const flags = {};

    let prepared = prepareTitle(rawTitle, flags);

    // Всё вырезали (например, песня называется «Phonk») — откатываемся к минимальной чистке.
    if (!prepared.parts.length) {
      const fallback = trimJunk(stripBrackets(rawTitle).text) || trimJunk(rawTitle);
      prepared = { parts: fallback ? [fallback] : [], feats: prepared.feats, bracketText: prepared.bracketText };
    }

    const parts = prepared.parts;
    const clean = squash(parts.join(' '));
    const uploader = cleanUploader(track.artist);
    const uploaderIsLabel = !!uploader && LABEL_RE.test(uploader);

    const hyps = new Map();
    const add = (artist, title, prior, kind) => {
      const a = trimJunk(artist);
      const t = trimJunk(title);
      if (!t) return;

      const key = `${normalizeText(a)}|${normalizeText(t)}`;
      const prev = hyps.get(key);
      if (!prev || prev.prior < prior) hyps.set(key, { artist: a, title: t, prior, kind });
    };

    if (parts.length >= 2) {
      const first = parts[0];
      const last = parts[parts.length - 1];
      const rest = parts.slice(1).join(' - ');
      const head = parts.slice(0, -1).join(' - ');

      let forward = 0.9;
      let reverse = 0.5;

      if (uploader) {
        const sFirst = artistSimilarity(first, uploader);
        const sLast = artistSimilarity(last, uploader);

        if (sFirst >= 0.8) forward = 1;
        else if (sLast >= 0.8) {
          reverse = 0.95;
          forward = 0.45;
        }
      }

      add('', parts.join(' '), 0.35, 'title-only');
      add(first, rest, forward, 'artist-dash-title');
      if (parts.length > 2) add(first, last, forward - 0.2, 'artist-dash-last');
      add(last, head, reverse, 'title-dash-artist');
    } else if (parts.length === 1) {
      const part = parts[0];
      const tokens = part.split(' ').filter(Boolean);

      // «Название-Артист» без пробелов вокруг дефиса (слабая гипотеза).
      const tight = part.split(/[-–—]/).map(trimJunk).filter(Boolean);
      if (tight.length === 2 && tight[0].length >= 3 && tight[1].length >= 3) {
        add(tight[0], tight[1], 0.4, 'tight-dash');
        add(tight[1], tight[0], 0.3, 'tight-dash-rev');
      }

      if (tokens.length >= 2) {
        // Автор похож на загрузчика и стоит с краю: «Велосипед Cupsize» + загрузчик «Cupsize».
        if (uploader) {
          const maxK = Math.min(4, tokens.length - 1);
          for (let k = 1; k <= maxK; k += 1) {
            const prefix = tokens.slice(0, k).join(' ');
            const suffix = tokens.slice(-k).join(' ');

            if (artistSimilarity(prefix, uploader) >= 0.8) add(prefix, tokens.slice(k).join(' '), 0.95, 'edge-uploader');
            if (artistSimilarity(suffix, uploader) >= 0.8) add(suffix, tokens.slice(0, -k).join(' '), 0.95, 'edge-uploader');
          }
        }

        // Смена алфавита на краю: «Велосипед Cupsize» (кириллица + латиница).
        const scripts = tokens.map(scriptOf);
        for (let k = 1; k <= Math.min(2, tokens.length - 1); k += 1) {
          const headScripts = new Set(scripts.slice(0, k));
          const tailScripts = new Set(scripts.slice(k));
          const lastScripts = new Set(scripts.slice(-k));
          const initScripts = new Set(scripts.slice(0, -k));

          const pure = (set) => set.size === 1 && (set.has('lat') || set.has('cyr'));

          if (pure(headScripts) && pure(tailScripts) && [...headScripts][0] !== [...tailScripts][0]) {
            const latinHead = headScripts.has('lat');
            add(tokens.slice(0, k).join(' '), tokens.slice(k).join(' '), latinHead ? 0.55 : 0.4, 'script-edge');
          }
          if (pure(lastScripts) && pure(initScripts) && [...lastScripts][0] !== [...initScripts][0]) {
            const latinTail = lastScripts.has('lat');
            add(tokens.slice(-k).join(' '), tokens.slice(0, -k).join(' '), latinTail ? 0.55 : 0.4, 'script-edge');
          }
        }
      }

      // Автор = загрузчик (если это не лейбл/паблик — доверяем больше).
      if (uploader) add(uploader, stripArtistFromTitle(part, uploader), uploaderIsLabel ? 0.3 : 0.75, 'uploader');

      // Автора нет вообще: название может быть строчкой из песни.
      add('', part, 0.6, 'title-only');
    }

    const hypotheses = Array.from(hyps.values()).sort((a, b) => b.prior - a.prior);
    const lyricQueries = [];

    if (clean) {
      lyricQueries.push(clean);
      const collapsed = collapseDoubles(clean);
      if (collapsed !== clean) lyricQueries.push(collapsed);
    }

    return {
      raw: rawTitle,
      clean,
      parts,
      hadSeparator: parts.length >= 2,
      flags,
      feats: Array.from(new Set(prepared.feats)),
      uploader,
      uploaderIsLabel,
      hypotheses,
      lyricQueries,
    };
  }

  /* ------------------------------------------------------------------ */
  /* Запросы и «обучение» на выдаче Genius                               */
  /* ------------------------------------------------------------------ */

  function buildQueries(analysis, limit) {
    const out = [];
    const seen = new Set();

    const push = (value) => {
      const q = squash(value);
      const key = normalizeText(q);
      if (!q || !key || seen.has(key)) return;
      seen.add(key);
      out.push(q);
    };

    // 1) как ввёл бы человек в строку поиска; 2) по гипотезам; 3) только название; 4) хвосты.
    push(analysis.clean);

    const hyps = analysis.hypotheses;
    for (const h of hyps.slice(0, 6)) push(h.artist ? `${h.artist} ${h.title}` : h.title);

    // Сначала автор: имя артиста само по себе — по нему берём каталог артиста на Genius.
    const artistsSeen = new Set();
    for (const h of hyps) {
      if (!h.artist || h.prior < 0.5) continue;
      const key = normalizeText(h.artist);
      if (artistsSeen.has(key)) continue;
      artistsSeen.add(key);
      push(h.artist);
      if (artistsSeen.size >= 2) break;
    }

    for (const h of hyps.slice(0, 5)) push(h.title);

    // Транслитерация всего очищенного названия помогает, когда SoundCloud и Genius
    // используют разные алфавиты. Исходный запрос при этом сохраняется первым.
    if (/[\u0400-\u04FF]/.test(analysis.clean)) {
      const latinTitle = transliterate(analysis.clean).replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
      if (latinTitle && normalizeText(latinTitle) !== normalizeText(analysis.clean)) push(latinTitle);
    }

    const top = hyps[0];
    if (top && top.artist && /[\u0400-\u04FF]/.test(top.artist)) {
      const latin = transliterate(top.artist).replace(/[^a-z0-9\s]/g, ' ');
      push(`${latin} ${top.title}`);
    }

    push(collapseDoubles(analysis.clean));

    return out.slice(0, Math.max(1, limit || 10));
  }

  function hitArtists(hit) {
    const names = [];
    const primary = hit && hit.primary_artist && hit.primary_artist.name;
    if (primary) names.push(String(primary));

    for (const featured of (hit && hit.featured_artists) || []) {
      if (featured && featured.name) names.push(String(featured.name));
    }

    const expanded = [];
    for (const name of names) {
      expanded.push(name);
      const pieces = splitNames(name);
      if (pieces.length > 1) expanded.push(...pieces);
    }

    return Array.from(new Set(expanded));
  }

  function cleanTitleLight(title) {
    return trimJunk(extractFeats(stripBrackets(title).text).text);
  }

  // Артисты из выдачи Genius → словарь. Если имя совпало с краем строки, это автор.
  function discoverArtists(analysis, hits) {
    const tokens = analysis.clean.split(' ').filter(Boolean);
    if (tokens.length < 2) return [];

    const names = new Map();
    for (const hit of hits || []) {
      for (const name of hitArtists(hit)) {
        const key = normalizeText(name);
        if (key.length >= 3) names.set(key, name);
      }
    }

    const found = [];
    const maxK = Math.min(4, tokens.length - 1);

    for (const name of names.values()) {
      for (let k = 1; k <= maxK; k += 1) {
        const prefix = tokens.slice(0, k).join(' ');
        const suffix = tokens.slice(-k).join(' ');

        if (artistSimilarity(name, prefix) >= 0.82) {
          found.push({ artist: name, title: tokens.slice(k).join(' '), prior: 0.9, kind: 'discovered' });
        }
        if (artistSimilarity(name, suffix) >= 0.82) {
          found.push({ artist: name, title: tokens.slice(0, -k).join(' '), prior: 0.9, kind: 'discovered' });
        }
      }
    }

    return found;
  }

  function mergeHypotheses(base, extra) {
    const map = new Map();

    for (const h of [...(base || []), ...(extra || [])]) {
      if (!h || !h.title) continue;
      const key = `${normalizeText(h.artist)}|${normalizeText(h.title)}`;
      const prev = map.get(key);
      if (!prev || prev.prior < h.prior) map.set(key, h);
    }

    return Array.from(map.values()).sort((a, b) => b.prior - a.prior);
  }

  return {
    normalizeText,
    collapseDoubles,
    similarity,
    transliterate,
    phoneticKey,
    artistSimilarity,
    analyzeTrack,
    buildQueries,
    discoverArtists,
    mergeHypotheses,
    hitArtists,
    cleanTitleLight,
    splitNames,
  };
});
