/* Локальный отладочный инструмент: прогоняет название трека через ТОТ ЖЕ поиск, что и расширение
 * (title-resolver.js + lyrics-core.js), и печатает, что именно он понял и выбрал.
 *
 * Использование:
 *   node scripts/genius-fetch.js "Велосипед Cupsize"
 *   node scripts/genius-fetch.js "Мы наваливаем басс (Брудское и спидап)::имя загрузчика"
 *   node scripts/genius-fetch.js "Cupsize - Велосипед (speed up)" "Грибы - Копы"
 *
 * «::» отделяет название от имени загрузчика на SoundCloud (необязательно).
 * Флаг --lines выводит весь текст, по умолчанию печатаются только первые 8 строк.
 *
 * Genius блокирует fetch из Node (403), поэтому запросы идут через curl.
 */
const { execFile } = require('child_process');

const CURL = process.platform === 'win32' ? 'curl.exe' : 'curl';

function curlFetch(url, options = {}) {
  return new Promise((resolve, reject) => {
    const headers = options.headers || {};
    const args = ['-s', '-L', '--compressed', '--max-time', '30'];

    for (const [key, value] of Object.entries(headers)) {
      args.push('-H', `${key}: ${value}`);
    }

    args.push('-w', '\n%{http_code}', url);

    execFile(CURL, args, { maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(`curl failed: ${err.message} ${stderr || ''}`.trim()));
        return;
      }

      const idx = stdout.lastIndexOf('\n');
      const status = idx >= 0 ? Number(stdout.slice(idx + 1).trim()) : 0;
      const body = idx >= 0 ? stdout.slice(0, idx) : stdout;
      const accept = String(headers.Accept || headers.accept || '');
      const contentType = /json/i.test(accept) ? 'application/json' : 'text/html';

      resolve(new Response(body, { status, headers: { 'content-type': contentType } }));
    });
  });
}

globalThis.fetch = curlFetch;

const core = require('../lyrics-core');

function parseSpec(spec) {
  const [title, uploader] = String(spec).split('::');
  return { title: String(title || '').trim(), artist: String(uploader || '').trim(), duration: 0 };
}

async function searchTrack(spec, showAll) {
  const track = parseSpec(spec);
  const analysis = core.analyzeTrack(track);

  const out = {
    input: spec,
    understood: {
      clean: analysis.clean,
      flags: Object.keys(analysis.flags),
      uploader: analysis.uploader,
      uploaderLooksLikeLabel: analysis.uploaderIsLabel,
      hypotheses: analysis.hypotheses.map((h) => ({
        artist: h.artist,
        title: h.title,
        prior: h.prior,
        kind: h.kind,
      })),
    },
  };

  // Для отладки ищем щедрее, чем расширение (больше запросов и проверок).
  const found = await core.findGeniusLyrics(track, {
    analysis,
    maxQueries: 12,
    maxVerifyMeta: 4,
    maxVerifyLyric: 6,
  });

  if (found) {
    return {
      ...out,
      source: 'genius',
      matchedBy: found.matchedBy,
      picked: found.picked,
      url: found.url,
      queriesRun: found.queries,
      candidates: found.candidates,
      lines: showAll ? found.lines : found.lines.slice(0, 8),
      totalLines: found.lines.length,
    };
  }

  // Genius ничего не дал — смотрим, что скажет LRCLIB (как в расширении).
  const fallback = await core.fetchLyrics(track, true);

  return {
    ...out,
    source: fallback.source,
    picked: fallback.resolved || null,
    lines: (showAll ? fallback.lines : fallback.lines.slice(0, 8)).map((line) => line.text),
    totalLines: fallback.lines.length,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const showAll = args.includes('--lines');
  const specs = args.filter((arg) => !arg.startsWith('--'));

  if (!specs.length) {
    console.error('Использование: node scripts/genius-fetch.js "Название трека[::загрузчик]" [--lines]');
    process.exit(1);
  }

  const results = [];

  for (const spec of specs) {
    try {
      results.push(await searchTrack(spec, showAll));
    } catch (err) {
      results.push({ input: spec, source: 'error', error: String((err && err.message) || err) });
    }
  }

  console.log(JSON.stringify({ results }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
