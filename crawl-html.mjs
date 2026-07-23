#!/usr/bin/env node
/**
 * buildin.ai page crawler → полный офлайн-дамп: HTML-снимки страниц.
 *
 * Каждая страница сохраняется как самостоятельный .html-файл — точная копия
 * отрендеренного DOM, с локально скачанными CSS, шрифтами, картинками и
 * видео и переписанными на относительные пути внутренними ссылками.
 * Открывается офлайн в браузере и выглядит так же, как на сайте.
 *
 * Помимо картинок/видео (которые рендерятся как <img>/<video> и попадают
 * в DOM), buildin.ai умеет вкладывать произвольные файлы (pdf, zip, docx,
 * exe и т.п.) отдельным блоком-карточкой без src в DOM — такие вложения
 * скачиваются через внутренний API (data.ossName → прямая ссылка на CDN),
 * а сама карточка в HTML оборачивается в <a href="локальный файл">, чтобы
 * по клику открывался уже скачанный файл. Вложения крупнее MAX_FILE_MB не
 * скачиваются — попадают в _files-todo.tsv со ссылкой для ручного скачивания.
 *
 * Структура страниц (дерево, имена файлов) строится через внутренний API
 * buildin.ai (GET /api/docs/{uuid}).
 *
 * Запуск:
 *   node crawl-html.mjs "https://buildin.ai/ВАША_СТРАНИЦА"
 *   node crawl-html.mjs "https://buildin.ai/ВАША_СТРАНИЦА" --login   (первый вход)
 */

import { chromium } from 'playwright';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

// ─────────────────────────── НАСТРОЙКИ ───────────────────────────

const CFG = {
  START_URL: process.argv[2] || 'https://buildin.ai/ЗАМЕНИТЕ_МЕНЯ',

  OUT_DIR: 'out-html',
  PROFILE_DIR: './profile',

  HEADLESS: true,
  MAX_PAGES: 500,
  PAGE_DELAY_MS: 500,
  API_DELAY_MS: 150,

  DOWNLOAD_VIDEOS: true,
  MAX_VIDEO_MB: 1000,

  DOWNLOAD_FILES: true,
  MAX_FILE_MB: 500,
  FILE_BLOCK_TYPE: 14, // тип блока-вложения в buildin.ai (data.display === "file")
  CDN_HOST: 'https://cdn2.buildin.ai/',

  CONTENT_SELECTOR: '.next-space-page-content',
};

// ─────────────────────────── УТИЛИТЫ ───────────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Имя папки для одного прогона (локальные дата и время) — чтобы несколько
 *  запусков не перезаписывали файлы друг друга внутри OUT_DIR. */
function runFolderName() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
}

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

/** Часто имя вложения в buildin.ai хранится в процентном (URL) кодировании,
 *  иногда даже дважды — раскодируем, пока строка меняется (с ограничением
 *  на случай мусора, похожего на %XX). */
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

/** Имя файла-вложения для диска: раскодировать %XX, укоротить длинное имя,
 *  сохранив расширение (слепая обрезка ломала бы escape-последовательности
 *  и хвост типа ".mp4"). */
function safeFileName(rawName, fallbackExt) {
  const decoded = decodeMaybe(rawName || '');
  const cleaned = sanitizeChars(decoded) || 'file';

  const dot = cleaned.lastIndexOf('.');
  const hasExt = dot > 0 && cleaned.length - dot <= 8;
  let base = hasExt ? cleaned.slice(0, dot) : cleaned;
  let ext = hasExt ? cleaned.slice(dot) : (fallbackExt ? `.${fallbackExt}` : '');

  const MAX_BASENAME = 50;
  if (base.length > MAX_BASENAME) {
    base = base.slice(0, MAX_BASENAME).trim() + '~' + hash6(decoded);
  }
  return base + ext.toLowerCase();
}

const PAGE_ID_RE =
  /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})|([0-9a-f]{32})/i;

function extractUuid(u) {
  const m = String(u).match(PAGE_ID_RE);
  return m ? m[0] : null;
}

function pageId(u) {
  const id = extractUuid(u);
  return id ? id.replace(/-/g, '').toLowerCase() : null;
}

const SCOPE = { origin: null, code: null };

function initScope(startUrl) {
  const x = new URL(startUrl);
  SCOPE.origin = x.origin;
  SCOPE.code = x.searchParams.get('code');
  console.log(`Источник: ${SCOPE.origin}  (code=${SCOPE.code || '—'})`);
}

function extFromUrl(u, fallback = '') {
  try {
    const p = new URL(u).pathname;
    const m = p.match(/\.([a-zA-Z0-9]{1,5})$/);
    return m ? '.' + m[1].toLowerCase() : fallback;
  } catch {
    return fallback;
  }
}

const hash8 = (s) => createHash('sha1').update(s).digest('hex').slice(0, 8);
const hash6 = (s) => createHash('sha1').update(s).digest('hex').slice(0, 6);

function ossUrl(ossName) {
  return CFG.CDN_HOST + ossName.split('/').map(encodeURIComponent).join('%2F');
}

function tsvEscape(s) {
  return String(s ?? '').replace(/[\t\r\n]+/g, ' ').trim();
}

// ─────────────────────────── СОСТОЯНИЕ ───────────────────────────

const mediaLog = [];
const failed = [];
const filesTodo = []; // вложения, которые не удалось/не стали скачивать автоматически

// ─────────────────────────── ФАЗА 1: СТРУКТУРА ЧЕРЕЗ API ───────────────────────────

async function fetchDocBlocks(ctx, uuid) {
  const res = await ctx.request.get(`${SCOPE.origin}/api/docs/${uuid}`);
  if (!res.ok()) throw new Error(`HTTP ${res.status()}`);
  const json = await res.json();
  if (!json?.data?.blocks) throw new Error('нет data.blocks в ответе API');
  return json.data.blocks;
}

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

/** Файловые блоки-вложения (не картинки/видео — те рендерятся в DOM как
 *  <img>/<video> и скачиваются отдельно через collected.images/videos).
 *  display === "file" — общая файл-карточка без src в DOM. */
function extractFileBlocks(blocksMap) {
  const out = [];
  for (const [blockUuid, node] of Object.entries(blocksMap)) {
    if (node?.type !== CFG.FILE_BLOCK_TYPE || !node.data?.ossName) continue;
    if (node.data.display !== 'file') continue;
    const name = decodeMaybe(
      node.title?.trim() ||
      (node.data.segments || []).map((s) => s.text).join('') ||
      node.data.ossName.split('/').pop()
    );
    out.push({
      blockUuid,
      name,
      ext: (node.data.extName || name.split('.').pop() || '').toLowerCase(),
      size: node.data.size,
      url: ossUrl(node.data.ossName),
    });
  }
  return out;
}

async function buildTree(ctx, rootUuid) {
  const pages = new Map();      // uuid -> { title, htmlPath, dir, mediaDir, fileBlocks }
  const usedNames = new Set();
  const queue = [{ uuid: rootUuid, parentDir: CFG.OUT_DIR }];
  const queued = new Set([rootUuid]);

  while (queue.length && pages.size < CFG.MAX_PAGES) {
    const { uuid, parentDir } = queue.shift();
    if (pages.has(uuid)) continue;

    let blocksMap;
    try {
      blocksMap = await fetchDocBlocks(ctx, uuid);
    } catch (e) {
      failed.push(`[api] ${uuid} — ${e.message}`);
      continue;
    }

    const self = blocksMap[uuid];
    const title = self?.title?.trim() || 'Untitled';

    let base = safeName(title);
    let candidate = path.join(parentDir, base);
    if (usedNames.has(candidate.toLowerCase())) {
      base = `${base} ${hash8(uuid)}`;
      candidate = path.join(parentDir, base);
    }
    usedNames.add(candidate.toLowerCase());

    const htmlPath = `${candidate}.html`;
    const childDir = candidate;
    const mediaDir = path.join(childDir, '_media');
    const fileBlocks = extractFileBlocks(blocksMap);
    pages.set(uuid, { title: base, htmlPath, dir: childDir, mediaDir, fileBlocks });
    console.log(`  · [${pages.size}] ${base}`);

    for (const childUuid of directChildPages(blocksMap, uuid)) {
      if (!queued.has(childUuid)) {
        queued.add(childUuid);
        queue.push({ uuid: childUuid, parentDir: childDir });
      }
    }

    await sleep(CFG.API_DELAY_MS);
  }

  const idIndex = new Map();
  for (const [uuid, info] of pages) idIndex.set(pageId(uuid), info);

  return { pages, idIndex };
}

// ─────────────────────────── ОБЩИЕ АССЕТЫ (CSS/шрифты) ───────────────────────────

const SHARED_DIR = () => path.join(CFG.OUT_DIR, '_shared');
const sharedCssCache = new Map();   // абсолютный url css → относительный путь от OUT_DIR
const sharedAssetCache = new Map(); // абсолютный url (шрифт/иконка из css) → относительный путь от OUT_DIR

async function fetchBuffer(ctx, url) {
  const res = await ctx.request.get(url, { timeout: 60000 });
  if (!res.ok()) throw new Error('HTTP ' + res.status());
  return { buf: await res.body(), contentType: res.headers()['content-type'] || '' };
}

/** Скачивает CSS, находит внутри url(...) (шрифты/иконки/бэкграунды), скачивает и их,
 *  переписывает пути в тексте CSS на относительные (от папки _shared/css). */
async function processCss(ctx, cssUrl) {
  if (sharedCssCache.has(cssUrl)) return sharedCssCache.get(cssUrl);

  let text;
  try {
    const { buf } = await fetchBuffer(ctx, cssUrl);
    text = buf.toString('utf8');
  } catch (e) {
    mediaLog.push(`[FAIL css] ${cssUrl} — ${e.message}`);
    return null;
  }

  const cssDir = path.join(SHARED_DIR(), 'css');
  const assetsDir = path.join(SHARED_DIR(), 'css-assets');
  await fs.mkdir(cssDir, { recursive: true });

  const urlRe = /url\(\s*(['"]?)([^'")]+)\1\s*\)/g;
  const replacements = [];
  let m;
  while ((m = urlRe.exec(text))) {
    const raw = m[2];
    if (raw.startsWith('data:')) continue;
    let abs;
    try { abs = new URL(raw, cssUrl).href; } catch { continue; }
    replacements.push({ raw, abs });
  }

  for (const { raw, abs } of [...new Map(replacements.map((r) => [r.abs, r])).values()]) {
    let rel = sharedAssetCache.get(abs);
    if (!rel) {
      try {
        const { buf } = await fetchBuffer(ctx, abs);
        const ext = extFromUrl(abs, '.bin');
        const name = `asset-${hash8(abs)}${ext}`;
        await fs.mkdir(assetsDir, { recursive: true });
        await fs.writeFile(path.join(assetsDir, name), buf);
        rel = `../css-assets/${name}`; // относительно _shared/css/*.css
        sharedAssetCache.set(abs, rel);
        mediaLog.push(`[ok css-asset] ${name}  ←  ${abs}`);
      } catch (e) {
        mediaLog.push(`[FAIL css-asset] ${abs} — ${e.message}`);
        continue;
      }
    }
    text = text.split(raw).join(rel);
  }

  const name = `style-${hash8(cssUrl)}.css`;
  await fs.writeFile(path.join(cssDir, name), text, 'utf8');
  const relFromOut = path.join('_shared', 'css', name).split(path.sep).join('/');
  sharedCssCache.set(cssUrl, relFromOut);
  mediaLog.push(`[ok css] ${name}  ←  ${cssUrl}`);
  return relFromOut;
}

// ─────────────────────────── СТРАНИЦА: ЖДАТЬ, СКАЧАТЬ АССЕТЫ, ПЕРЕПИСАТЬ ССЫЛКИ ───────────────────────────

async function expandToggles(page) {
  for (let round = 0; round < 3; round++) {
    const clicked = await page.evaluate(() => {
      const sel = '[aria-expanded="false"], .toggle-arrow[data-collapsed="true"]';
      const els = [...document.querySelectorAll(sel)];
      els.forEach((e) => { try { e.click(); } catch {} });
      return els.length;
    }).catch(() => 0);
    if (!clicked) break;
    await page.waitForTimeout(600);
  }
}

async function scrollEverything(page) {
  await page.evaluate(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const scrollers = [document.scrollingElement, ...document.querySelectorAll('*')]
      .filter((el) => {
        if (!el || (!(el instanceof Element) && el !== document.scrollingElement)) return false;
        const s = el === document.scrollingElement ? null : getComputedStyle(el);
        const ok = !s || ['auto', 'scroll', 'overlay'].includes(s.overflowY);
        return ok && el.scrollHeight > el.clientHeight + 100;
      })
      .slice(0, 5);
    for (const el of scrollers) {
      let prev = -1, guard = 0;
      while (prev !== el.scrollHeight && guard++ < 100) {
        prev = el.scrollHeight;
        el.scrollTop = el.scrollHeight;
        await sleep(500);
      }
      el.scrollTop = 0;
      await sleep(200);
    }
  });
}

async function downloadMedia(ctx, url, destDir, kind) {
  try {
    const { buf, contentType } = await fetchBuffer(ctx, url);
    const mb = buf.length / 1024 / 1024;
    if (kind === 'video' && mb > CFG.MAX_VIDEO_MB) {
      mediaLog.push(`[skip ${mb.toFixed(0)}MB] ${url}`);
      return null;
    }
    const ctExt = contentType.includes('png') ? '.png'
      : contentType.includes('jpeg') ? '.jpg'
      : contentType.includes('gif') ? '.gif'
      : contentType.includes('webp') ? '.webp'
      : contentType.includes('svg') ? '.svg'
      : contentType.includes('mp4') ? '.mp4'
      : contentType.includes('webm') ? '.webm'
      : '';
    const ext = extFromUrl(url) || ctExt || (kind === 'video' ? '.mp4' : '.bin');
    const name = `${kind}-${hash8(url)}${ext}`;
    await fs.mkdir(destDir, { recursive: true });
    await fs.writeFile(path.join(destDir, name), buf);
    mediaLog.push(`[ok ${mb.toFixed(1)}MB] ${name}  ←  ${url}`);
    return name;
  } catch (e) {
    mediaLog.push(`[FAIL] ${url} — ${e.message}`);
    return null;
  }
}

/** Скачивает файл-вложение (pdf/zip/docx/exe и т.п.) по прямой ссылке CDN.
 *  Крупнее MAX_FILE_MB — пропускаем и логируем для ручного скачивания. */
async function downloadFileAttachment(ctx, f, destDir) {
  const mb = (f.size || 0) / 1024 / 1024;
  if (f.size != null && mb > CFG.MAX_FILE_MB) {
    mediaLog.push(`[skip ${mb.toFixed(0)}MB] ${f.url}`);
    return null;
  }
  try {
    const { buf } = await fetchBuffer(ctx, f.url);
    const name = safeFileName(f.name, f.ext);
    await fs.mkdir(destDir, { recursive: true });
    await fs.writeFile(path.join(destDir, name), buf);
    mediaLog.push(`[ok ${(buf.length / 1024 / 1024).toFixed(1)}MB] ${name}  ←  ${f.url}`);
    return name;
  } catch (e) {
    mediaLog.push(`[FAIL file] ${f.url} — ${e.message}`);
    return null;
  }
}

async function crawlContent(ctx, page, pages, idIndex) {
  let i = 0;
  for (const [uuid, info] of pages) {
    i++;
    const url = `${SCOPE.origin}/share/${uuid}${SCOPE.code ? `?code=${SCOPE.code}` : ''}`;

    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForSelector(CFG.CONTENT_SELECTOR, { timeout: 20000 }).catch(() => {});
      await page.waitForTimeout(800);
      await expandToggles(page);
      await scrollEverything(page);
      await page.waitForTimeout(400);
    } catch (e) {
      failed.push(`${url} — ${e.message}`);
      continue;
    }

    // 1) собрать список внешних CSS и медиа прямо в браузере
    const collected = await page.evaluate(() => {
      const cssHrefs = [...document.querySelectorAll('link[rel="stylesheet"][href]')]
        .map((l) => l.href);
      const images = [...document.querySelectorAll('img[src]')]
        .map((i) => i.currentSrc || i.src)
        .filter((s) => s && !s.startsWith('data:'));
      const videos = [...document.querySelectorAll('video[src], video source[src], audio[src]')]
        .map((v) => v.currentSrc || v.src)
        .filter(Boolean);
      return { cssHrefs: [...new Set(cssHrefs)], images: [...new Set(images)], videos: [...new Set(videos)] };
    });

    // 2) скачать/обработать CSS (общие для всех страниц, кэшируются по url)
    const cssRelMap = {}; // originalHref -> относительный путь от OUT_DIR
    for (const href of collected.cssHrefs) {
      const rel = await processCss(ctx, href);
      if (rel) cssRelMap[href] = rel;
    }

    // 3) скачать картинки/видео этой страницы
    const mediaRelMap = {}; // originalSrc -> относительный путь от OUT_DIR (через _media этой страницы)
    for (const src of collected.images) {
      const file = await downloadMedia(ctx, src, info.mediaDir, 'img');
      if (file) {
        mediaRelMap[src] = path
          .join(path.basename(info.dir), '_media', file)
          .split(path.sep).join('/');
      }
    }
    for (const src of collected.videos) {
      if (!CFG.DOWNLOAD_VIDEOS) continue;
      const file = await downloadMedia(ctx, src, info.mediaDir, 'video');
      if (file) {
        mediaRelMap[src] = path
          .join(path.basename(info.dir), '_media', file)
          .split(path.sep).join('/');
      }
    }

    // 3.5) скачать файловые вложения этой страницы (pdf/zip/docx/exe и т.п. —
    // рендерятся в DOM как карточка без src, поэтому не попадают в images/videos выше)
    const fileRelMap = {}; // uuid блока-вложения -> относительный путь от папки страницы
    for (const f of info.fileBlocks || []) {
      let file = null;
      if (CFG.DOWNLOAD_FILES) file = await downloadFileAttachment(ctx, f, info.mediaDir);
      if (file) {
        fileRelMap[f.blockUuid] = path
          .join(path.basename(info.dir), '_media', file)
          .split(path.sep).join('/');
      } else {
        filesTodo.push({ pagePath: info.title, pageUrl: url, name: f.name, ext: f.ext, size: f.size, url: f.url });
      }
    }

    // 4) карта внутренних страниц: uuid -> относительный путь к .html от текущей страницы
    const linkRelMap = {}; // uuid без дефисов -> относительный путь
    for (const [targetUuid, targetInfo] of pages) {
      if (targetInfo === info) continue;
      let rel = path.relative(path.dirname(info.htmlPath), targetInfo.htmlPath);
      rel = rel.split(path.sep).join('/');
      linkRelMap[pageId(targetUuid)] = rel;
    }

    // 5) применить все замены прямо в живом DOM и получить финальный HTML
    const htmlPathDir = path.dirname(info.htmlPath).split(path.sep).join('/');
    const outRootAbs = path.resolve(CFG.OUT_DIR).split(path.sep).join('/');
    const pageDirAbs = path.resolve(htmlPathDir).split(path.sep).join('/');

    const finalHtml = await page.evaluate(
      ({ cssRelMap, mediaRelMap, linkRelMap, fileRelMap, pageDirAbs, outRootAbs, pageIdRe }) => {
        function relFromOutRootToPageDir(outRelPath) {
          // outRelPath — путь относительно корня OUT_DIR (для CSS/шрифтов), нужно
          // выразить его относительно папки текущей страницы.
          const outSegs = outRootAbs.split('/').filter(Boolean);
          const pageSegs = pageDirAbs.split('/').filter(Boolean);
          let common = 0;
          while (common < outSegs.length && common < pageSegs.length && outSegs[common] === pageSegs[common]) common++;
          const up = pageSegs.length - common;
          const down = outSegs.slice(common).concat(outRelPath.split('/'));
          return Array(Math.max(up, 0)).fill('..').concat(down).join('/');
        }

        // script'ы убираем — офлайн-снимок не должен пытаться выполнять живое SPA
        document.querySelectorAll('script').forEach((s) => s.remove());

        document.querySelectorAll('link[rel="stylesheet"][href]').forEach((l) => {
          const rel = cssRelMap[l.href];
          if (rel) l.setAttribute('href', relFromOutRootToPageDir(rel));
        });

        // mediaRelMap уже посчитан относительно папки самой страницы (dirname(htmlPath)) —
        // в отличие от cssRelMap, здесь relFromOutRootToPageDir применять не нужно.
        document.querySelectorAll('img[src]').forEach((el) => {
          const src = el.currentSrc || el.src;
          const rel = mediaRelMap[src];
          if (rel) el.setAttribute('src', rel);
        });
        document.querySelectorAll('video[src], video source[src], audio[src]').forEach((el) => {
          const src = el.currentSrc || el.src;
          const rel = mediaRelMap[src];
          if (rel) el.setAttribute('src', rel);
        });

        const re = new RegExp(pageIdRe, 'i');
        document.querySelectorAll('a[href]').forEach((a) => {
          const m = a.getAttribute('href')?.match(re);
          if (!m) return;
          const id = (m[0] || '').replace(/-/g, '').toLowerCase();
          const rel = linkRelMap[id];
          if (rel) a.setAttribute('href', rel);
        });

        // файлы-вложения (pdf/zip/docx и т.п.) рендерятся как карточка без
        // src — оборачиваем её содержимое в <a> на скачанный локальный файл
        Object.entries(fileRelMap).forEach(([blockId, rel]) => {
          const el = document.querySelector(`[data-block-id="${blockId}"]`);
          if (!el || el.querySelector(':scope > a[data-local-file]')) return;
          const link = document.createElement('a');
          link.href = rel;
          link.setAttribute('download', '');
          link.setAttribute('data-local-file', '');
          link.style.display = 'block';
          link.style.textDecoration = 'none';
          link.style.color = 'inherit';
          while (el.firstChild) link.appendChild(el.firstChild);
          el.appendChild(link);
        });

        return document.documentElement.outerHTML;
      },
      {
        cssRelMap,
        mediaRelMap,
        linkRelMap,
        fileRelMap,
        pageDirAbs,
        outRootAbs,
        pageIdRe: PAGE_ID_RE.source,
      }
    );

    await fs.mkdir(path.dirname(info.htmlPath), { recursive: true });
    await fs.writeFile(info.htmlPath, '<!DOCTYPE html>\n' + finalHtml, 'utf8');

    console.log(`✓ [${i}/${pages.size}] ${info.title}`);
    await sleep(CFG.PAGE_DELAY_MS);
  }
}

// ─────────────────────────── MAIN ───────────────────────────

(async () => {
  if (CFG.START_URL.includes('ЗАМЕНИТЕ_МЕНЯ')) {
    console.error('Укажите адрес: node crawl-html.mjs "https://buildin.ai/..."');
    process.exit(1);
  }

  initScope(CFG.START_URL);
  const rootUuid = extractUuid(CFG.START_URL);
  if (!rootUuid) {
    console.error('Не нашёл UUID страницы в адресе.');
    process.exit(1);
  }

  CFG.OUT_DIR = path.join(CFG.OUT_DIR, runFolderName());
  await fs.mkdir(CFG.OUT_DIR, { recursive: true });
  console.log(`Папка прогона: ./${CFG.OUT_DIR}`);

  const LOGIN_MODE = process.argv.includes('--login');

  const ctx = await chromium.launchPersistentContext(CFG.PROFILE_DIR, {
    headless: LOGIN_MODE ? false : CFG.HEADLESS,
    viewport: { width: 1440, height: 1000 },
    acceptDownloads: true,
  });

  const page = ctx.pages()[0] || (await ctx.newPage());

  if (LOGIN_MODE) {
    console.log('\n▸ Откроется браузер. Если увидите форму входа — залогиньтесь.');
    console.log('▸ Затем вернитесь сюда и нажмите Enter.\n');
    await page.goto(CFG.START_URL).catch(() => {});
    await new Promise((r) => process.stdin.once('data', r));
  }

  const t0 = Date.now();

  console.log('\n— Фаза 1: строим дерево страниц через API —');
  const { pages, idIndex } = await buildTree(ctx, rootUuid);

  console.log(`\n— Фаза 2: сохраняем HTML-снимки (${pages.size} страниц) —`);
  await crawlContent(ctx, page, pages, idIndex);

  const map = [...pages.entries()]
    .map(([uuid, info]) => `${info.htmlPath}\t${SCOPE.origin}/share/${uuid}`)
    .join('\n');
  await fs.writeFile(path.join(CFG.OUT_DIR, '_pages.tsv'), map, 'utf8');
  await fs.writeFile(path.join(CFG.OUT_DIR, '_media.log'), mediaLog.join('\n'), 'utf8');
  if (failed.length) {
    await fs.writeFile(path.join(CFG.OUT_DIR, '_failed.log'), failed.join('\n'), 'utf8');
  }
  if (filesTodo.length) {
    const header = ['page_path', 'file_name', 'ext', 'size_bytes', 'url', 'page_url'].join('\t');
    const rows = filesTodo.map((r) =>
      [r.pagePath, r.name, r.ext, r.size ?? '', r.url, r.pageUrl].map(tsvEscape).join('\t')
    );
    await fs.writeFile(path.join(CFG.OUT_DIR, '_files-todo.tsv'), [header, ...rows].join('\n'), 'utf8');
  }

  console.log(`\nГотово: ${pages.size} страниц за ${((Date.now() - t0) / 1000 / 60).toFixed(1)} мин`);
  console.log(`Ошибок: ${failed.length}  ·  Медиа/CSS-событий: ${mediaLog.length}`);
  if (filesTodo.length) {
    console.log(`Вложения крупнее ${CFG.MAX_FILE_MB}MB или с ошибкой (ручное скачивание): ${filesTodo.length} → _files-todo.tsv`);
  }
  console.log(`Результат в ./${CFG.OUT_DIR}\n`);

  await ctx.close();
  process.exit(0);
})();
