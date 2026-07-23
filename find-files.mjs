#!/usr/bin/env node
/**
 * buildin.ai file finder & downloader — рекурсивно обходит дерево страниц
 * через тот же внутренний API, что и crawl.mjs / crawl-html.mjs
 * (GET /api/docs/{uuid}), и находит вложенные файлы (блоки типа "file":
 * pdf, zip, docx, pptx и т.д.), которые НЕ являются картинками/видео и
 * поэтому не скачиваются основными краулерами.
 *
 * По умолчанию сразу скачивает найденные файлы на диск, повторяя структуру
 * страниц (папки как в out-html). В список для ручного скачивания
 * (files-todo.tsv) попадает только то, что скачать не удалось: ошибка сети,
 * файл больше MAX_FILE_MB, либо явно указан --list-only.
 *
 * Прямая ссылка строится из data.ossName файлового блока:
 *   https://cdn2.buildin.ai/<url-encoded ossName>
 *
 * Установка (если ещё не сделано для соседних скриптов):
 *   npm install
 *   npx playwright install chromium
 *
 * Запуск:
 *   node find-files.mjs "https://buildin.ai/ВАША_СТРАНИЦА"
 *   node find-files.mjs "https://buildin.ai/ВАША_СТРАНИЦА" --ext pdf,zip,docx
 *   node find-files.mjs "https://buildin.ai/ВАША_СТРАНИЦА" --list-only
 *   node find-files.mjs "https://buildin.ai/ВАША_СТРАНИЦА" --login   (первый вход)
 *
 * Использует ту же сохранённую сессию в ./profile, что и остальные скрипты.
 */

import { chromium } from 'playwright';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

// ─────────────────────────── НАСТРОЙКИ ───────────────────────────

const CFG = {
  START_URL: process.argv[2] || 'https://buildin.ai/ЗАМЕНИТЕ_МЕНЯ',
  PROFILE_DIR: './profile',
  OUT_DIR: 'out-files',
  TODO_FILE: 'files-todo.tsv', // список файлов, которые не удалось скачать автоматически
  MAX_PAGES: 1000,
  API_DELAY_MS: 150,
  FILE_DELAY_MS: 200,
  MAX_FILE_MB: 500, // файлы крупнее — только в список, без скачивания
  MAX_FILE_BASENAME: 50, // символов в имени файла без учёта расширения
  FILE_BLOCK_TYPE: 14, // тип блока-вложения в buildin.ai (data.display === "file")
  CDN_HOST: 'https://cdn2.buildin.ai/',
};

// ─────────────────────────── УТИЛИТЫ ───────────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sanitizeChars(str) {
  return (str || '')
    .replace(/[\x00-\x1f]/g, '')
    .replace(/[\\/:*?"<>|#]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\.+$/, '');
}

function safeName(str, fallback = 'untitled') {
  let s = sanitizeChars(str);
  if (!s) s = fallback;
  if (s.length > 80) s = s.slice(0, 80).trim();
  return s;
}

const hash6 = (s) => createHash('sha1').update(s).digest('hex').slice(0, 6);

/** Часто имя вложения в buildin.ai хранится в процентном (URL) кодировании,
 *  иногда даже дважды (%2530... → %30... → 0) — раскодируем, пока строка
 *  меняется, с ограничением на случай мусора, похожего на %XX. */
function decodeMaybe(s) {
  if (typeof s !== 'string') return s;
  for (let i = 0; i < 4 && /%[0-9A-Fa-f]{2}/.test(s); i++) {
    let next;
    try { next = decodeURIComponent(s); } catch { break; }
    if (next === s) break;
    s = next;
  }
  return s;
}

/** Имя файла для диска: раскодировать %XX, укоротить длинное имя, сохранив
 *  расширение (обрезка "вслепую", как в safeName, ломала бы escape-последо-
 *  вательности и хвост типа ".mp4"). */
function safeFileName(rawName, fallbackExt) {
  const decoded = decodeMaybe(rawName || '');
  const cleaned = sanitizeChars(decoded) || 'file';

  const dot = cleaned.lastIndexOf('.');
  const hasExt = dot > 0 && cleaned.length - dot <= 8;
  let base = hasExt ? cleaned.slice(0, dot) : cleaned;
  let ext = hasExt ? cleaned.slice(dot) : (fallbackExt ? `.${fallbackExt}` : '');

  if (base.length > CFG.MAX_FILE_BASENAME) {
    base = base.slice(0, CFG.MAX_FILE_BASENAME).trim() + '~' + hash6(decoded);
  }
  return base + ext.toLowerCase();
}

const PAGE_ID_RE =
  /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})|([0-9a-f]{32})/i;

function extractUuid(u) {
  const m = String(u).match(PAGE_ID_RE);
  return m ? m[0] : null;
}

const SCOPE = { origin: null, code: null };

function initScope(startUrl) {
  const x = new URL(startUrl);
  SCOPE.origin = x.origin;
  SCOPE.code = x.searchParams.get('code');
  console.log(`Источник: ${SCOPE.origin}  (code=${SCOPE.code || '—'})`);
}

function ossUrl(ossName) {
  return CFG.CDN_HOST + ossName.split('/').map(encodeURIComponent).join('%2F');
}

function humanSize(bytes) {
  if (bytes == null || Number.isNaN(bytes)) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = bytes, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(1)}${units[i]}`;
}

function tsvEscape(s) {
  return String(s ?? '').replace(/[\t\r\n]+/g, ' ').trim();
}

// ─────────────────────────── API ───────────────────────────

async function fetchDocBlocks(ctx, uuid) {
  const res = await ctx.request.get(`${SCOPE.origin}/api/docs/${uuid}`);
  if (!res.ok()) throw new Error(`HTTP ${res.status()}`);
  const json = await res.json();
  if (!json?.data?.blocks) throw new Error('нет data.blocks в ответе API');
  return json.data.blocks;
}

/** Ближайшие дочерние страницы (type 0) и ссылки-на-страницы (type 16),
 *  с проходом через контейнеры насквозь — как в crawl.mjs/crawl-html.mjs. */
function directChildPages(blocksMap, rootUuid) {
  const result = [];
  function walk(uuid, isRoot) {
    const node = blocksMap[uuid];
    if (!node) return;
    if (!isRoot) {
      if (node.type === 0) { result.push(uuid); return; }
      if (node.type === 16) {
        const ref = node.data?.ref?.uuid;
        if (ref) result.push(ref);
        return;
      }
    }
    for (const child of node.subNodes || []) walk(child, false);
  }
  walk(rootUuid, true);
  return result;
}

/** Файловые блоки (вложения) внутри blocksMap текущей страницы.
 *  data.display: "image"/"video" — рендерятся в DOM как <img>/<video> и уже
 *  скачиваются crawl-html.mjs; берём только display === "file" (общая
 *  файл-карточка без src в DOM: pdf, zip, docx, dmg, reg и т.п.), иначе
 *  получим дублирование того, что уже есть в out-html. */
function extractFileBlocks(blocksMap) {
  const out = [];
  for (const node of Object.values(blocksMap)) {
    if (node?.type !== CFG.FILE_BLOCK_TYPE || !node.data?.ossName) continue;
    if (node.data.display !== 'file') continue;
    const name = decodeMaybe(
      node.title?.trim() ||
      (node.data.segments || []).map((s) => s.text).join('') ||
      node.data.ossName.split('/').pop()
    );
    out.push({
      name,
      ext: (node.data.extName || name.split('.').pop() || '').toLowerCase(),
      size: node.data.size,
      url: ossUrl(node.data.ossName),
    });
  }
  return out;
}

async function downloadFile(ctx, url, destPath) {
  const res = await ctx.request.get(url, { timeout: 120000 });
  if (!res.ok()) throw new Error(`HTTP ${res.status()}`);
  const buf = await res.body();
  await fs.mkdir(path.dirname(destPath), { recursive: true });
  await fs.writeFile(destPath, buf);
  return buf.length;
}

// ─────────────────────────── ОБХОД ДЕРЕВА + ПОИСК/СКАЧИВАНИЕ ФАЙЛОВ ───────────────────────────

async function findAndDownload(ctx, rootUuid, extFilter, listOnly) {
  const downloaded = [];
  const todo = []; // не скачано: превышен размер или ошибка
  const failedPages = [];
  const usedNames = new Set();
  const queue = [{ uuid: rootUuid, parentDir: CFG.OUT_DIR, breadcrumb: '' }];
  const queued = new Set([rootUuid]);
  let visited = 0;

  while (queue.length && visited < CFG.MAX_PAGES) {
    const { uuid, parentDir, breadcrumb } = queue.shift();
    visited++;

    let blocksMap;
    try {
      blocksMap = await fetchDocBlocks(ctx, uuid);
    } catch (e) {
      failedPages.push(`[api] ${uuid} — ${e.message}`);
      continue;
    }

    const self = blocksMap[uuid];
    const title = self?.title?.trim() || 'Untitled';
    let base = safeName(title);
    let candidateDir = path.join(parentDir, base);
    if (usedNames.has(candidateDir.toLowerCase())) {
      base = `${base} (${uuid.slice(0, 8)})`;
      candidateDir = path.join(parentDir, base);
    }
    usedNames.add(candidateDir.toLowerCase());
    const crumb = breadcrumb ? `${breadcrumb} / ${base}` : base;

    console.log(`  · [${visited}] ${crumb}`);

    const pageUrl = `${SCOPE.origin}/share/${uuid}${SCOPE.code ? `?code=${SCOPE.code}` : ''}`;
    const files = extractFileBlocks(blocksMap).filter(
      (f) => !extFilter || extFilter.includes(f.ext)
    );

    for (const f of files) {
      const mb = (f.size || 0) / 1024 / 1024;
      const tooBig = f.size != null && mb > CFG.MAX_FILE_MB;

      if (listOnly || tooBig) {
        todo.push({ pagePath: crumb, pageUrl, reason: tooBig ? `>${CFG.MAX_FILE_MB}MB` : 'list-only', ...f });
        console.log(`      ↳ [список] ${f.name}  (${humanSize(f.size)})`);
        continue;
      }

      const destPath = path.join(candidateDir, safeFileName(f.name, f.ext));
      try {
        const bytes = await downloadFile(ctx, f.url, destPath);
        downloaded.push({ pagePath: crumb, pageUrl, ...f, destPath, bytes });
        console.log(`      ↳ [ok] ${f.name}  (${humanSize(bytes)})`);
      } catch (e) {
        todo.push({ pagePath: crumb, pageUrl, reason: e.message, ...f });
        console.log(`      ↳ [FAIL] ${f.name} — ${e.message}`);
      }
      await sleep(CFG.FILE_DELAY_MS);
    }

    for (const childUuid of directChildPages(blocksMap, uuid)) {
      if (!queued.has(childUuid)) {
        queued.add(childUuid);
        queue.push({ uuid: childUuid, parentDir: candidateDir, breadcrumb: crumb });
      }
    }

    await sleep(CFG.API_DELAY_MS);
  }

  return { downloaded, todo, visited, failedPages };
}

// ─────────────────────────── MAIN ───────────────────────────

(async () => {
  if (CFG.START_URL.includes('ЗАМЕНИТЕ_МЕНЯ')) {
    console.error('Укажите адрес: node find-files.mjs "https://buildin.ai/..."');
    process.exit(1);
  }

  const extArg = process.argv.find((a) => a.startsWith('--ext'));
  let extFilter = null;
  if (extArg) {
    const val = extArg.includes('=') ? extArg.split('=')[1] : process.argv[process.argv.indexOf(extArg) + 1];
    if (val) extFilter = val.split(',').map((s) => s.trim().toLowerCase().replace(/^\./, '')).filter(Boolean);
  }
  if (extFilter) console.log(`Фильтр расширений: ${extFilter.join(', ')}`);

  const listOnly = process.argv.includes('--list-only');
  if (listOnly) console.log('Режим --list-only: файлы не скачиваются, только список.');

  initScope(CFG.START_URL);
  const rootUuid = extractUuid(CFG.START_URL);
  if (!rootUuid) {
    console.error('Не нашёл UUID страницы в адресе.');
    process.exit(1);
  }

  if (!listOnly) await fs.mkdir(CFG.OUT_DIR, { recursive: true });

  const LOGIN_MODE = process.argv.includes('--login');

  const ctx = await chromium.launchPersistentContext(CFG.PROFILE_DIR, {
    headless: LOGIN_MODE ? false : true,
    viewport: { width: 1440, height: 1000 },
  });

  const page = ctx.pages()[0] || (await ctx.newPage());

  if (LOGIN_MODE) {
    console.log('\n▸ Откроется браузер. Если увидите форму входа — залогиньтесь.');
    console.log('▸ Затем вернитесь сюда и нажмите Enter.\n');
    await page.goto(CFG.START_URL).catch(() => {});
    await new Promise((r) => process.stdin.once('data', r));
  }

  const t0 = Date.now();

  console.log('\n— Обходим дерево страниц через API, ищем и скачиваем файлы —');
  const { downloaded, todo, visited, failedPages } = await findAndDownload(ctx, rootUuid, extFilter, listOnly);

  if (todo.length) {
    const header = ['page_path', 'file_name', 'ext', 'size', 'size_bytes', 'reason', 'url', 'page_url'].join('\t');
    const rows = todo.map((r) =>
      [r.pagePath, r.name, r.ext, humanSize(r.size), r.size ?? '', r.reason, r.url, r.pageUrl]
        .map(tsvEscape)
        .join('\t')
    );
    await fs.writeFile(CFG.TODO_FILE, [header, ...rows].join('\n'), 'utf8');
  }

  if (failedPages.length) {
    await fs.writeFile(CFG.TODO_FILE.replace(/\.tsv$/, '') + '.pages-failed.log', failedPages.join('\n'), 'utf8');
  }

  const byExt = new Map();
  let totalBytes = 0;
  for (const r of downloaded) {
    byExt.set(r.ext, (byExt.get(r.ext) || 0) + 1);
    totalBytes += r.bytes || 0;
  }

  console.log(`\nГотово: осмотрено ${visited} страниц за ${((Date.now() - t0) / 1000 / 60).toFixed(1)} мин`);
  console.log(`Скачано файлов: ${downloaded.length}  ·  Суммарный размер: ${humanSize(totalBytes)}`);
  if (byExt.size) {
    console.log('По типам: ' + [...byExt.entries()].map(([e, n]) => `${e || '?'}=${n}`).join(', '));
  }
  if (downloaded.length) console.log(`Файлы сохранены в ./${CFG.OUT_DIR}`);
  if (todo.length) console.log(`Не скачано (список для ручного скачивания): ${todo.length} → ./${CFG.TODO_FILE}`);
  if (failedPages.length) console.log(`Ошибок API страниц: ${failedPages.length}`);
  console.log('');

  await ctx.close();
  process.exit(0);
})();
