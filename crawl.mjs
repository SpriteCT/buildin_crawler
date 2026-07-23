#!/usr/bin/env node
/**
 * buildin.ai page crawler → Markdown (Notion-import ready)
 *
 * Гибридный подход:
 *  1) Структура (список страниц, иерархия, имена файлов) строится через
 *     внутренний API buildin.ai — GET /api/docs/{uuid} отдаёт дерево блоков
 *     документа, включая uuid дочерних страниц. Это надёжнее, чем ходить
 *     по <a href> в DOM: нет дублей, нет утечки на лендинг buildin.ai,
 *     дочерние страницы не теряются, даже если ссылка на них лениво
 *     подгружается или спрятана в сайдбаре.
 *  2) Контент каждой страницы рендерится из уже отрисованного браузером DOM
 *     (Playwright + Turndown) — это даёт корректные заголовки, списки,
 *     таблицы, код и т.п. без необходимости вручную разбирать десятки кодов
 *     типов блоков из сырого JSON.
 *  3) Внутренние ссылки между страницами переписываются в относительные
 *     пути на основе карты uuid → .md, построенной на шаге 1 — работают
 *     после импорта, а не только пока сессия и код доступа живы.
 *
 * Установка:
 *   npm init -y && npm pkg set type=module
 *   npm i playwright turndown turndown-plugin-gfm
 *   npx playwright install chromium
 *
 * Запуск:
 *   node crawl.mjs "https://buildin.ai/ВАША_СТРАНИЦА"
 *
 * Первый запуск открывает обычное окно браузера — войдите в аккаунт руками.
 * Сессия сохранится в ./profile, дальше можно ставить HEADLESS = true.
 */

import { chromium } from 'playwright';
import TurndownService from 'turndown';
import { gfm } from 'turndown-plugin-gfm';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

// ─────────────────────────── НАСТРОЙКИ ───────────────────────────

const CFG = {
  START_URL: process.argv[2] || 'https://buildin.ai/ЗАМЕНИТЕ_МЕНЯ',

  OUT_DIR: 'out',
  PROFILE_DIR: './profile',

  HEADLESS: true,           // запуск с --login всегда открывает окно для входа
  MAX_PAGES: 500,           // предохранитель
  PAGE_DELAY_MS: 500,       // пауза между страницами, чтобы не словить рейт-лимит
  API_DELAY_MS: 150,        // пауза между запросами к /api/docs

  DOWNLOAD_IMAGES: true,
  DOWNLOAD_VIDEOS: true,
  MAX_VIDEO_MB: 1000,       // видео крупнее — только ссылкой, без скачивания

  // Контейнер реального содержимого страницы (без шапки/хлебных крошек/лого)
  CONTENT_SELECTOR: '.next-space-page-content',

  // Мусор, который вырезается из контента всегда (подстраховка)
  STRIP_SELECTORS: [
    'script', 'style', 'noscript', 'svg use',
    '[role="toolbar"]', '[role="menu"]', '[role="dialog"]',
    '[contenteditable="false"][data-placeholder]',
  ],
};

// ─────────────────────────── УТИЛИТЫ ───────────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Имя файла/папки, безопасное для Windows, macOS и Linux */
function safeName(str, fallback = 'untitled') {
  let s = (str || '')
    .replace(/[\x00-\x1f]/g, '')
    .replace(/[\\/:*?"<>|#]/g, ' ')   // # ломает ссылки в Notion
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\.+$/, '');
  if (!s) s = fallback;
  if (s.length > 80) s = s.slice(0, 80).trim();
  return s;
}

const PAGE_ID_RE =
  /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})|([0-9a-f]{32})/i;

/** Достаёт UUID как он есть (с дефисами, если они были) — для реальных вызовов API/URL */
function extractUuid(u) {
  const m = String(u).match(PAGE_ID_RE);
  return m ? m[0] : null;
}

/** Достаёт UUID (без дефисов, в нижнем регистре) — только для сравнения/дедупа ссылок */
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

// ─────────────────────────── TURNDOWN ───────────────────────────

const td = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
  bulletListMarker: '-',
  emDelimiter: '_',
});
td.use(gfm);

td.addRule('fencedCode', {
  filter: (node) => node.nodeName === 'PRE',
  replacement: (content, node) => {
    const codeEl = node.querySelector('code') || node;
    const cls = codeEl.getAttribute('class') || '';
    const lang = (cls.match(/language-([\w+#-]+)/) || [, ''])[1];
    const text = codeEl.textContent.replace(/\n$/, '');
    return `\n\n\`\`\`${lang}\n${text}\n\`\`\`\n\n`;
  },
});

td.addRule('todo', {
  filter: (node) =>
    node.nodeName === 'DIV' && node.querySelector(':scope > input[type="checkbox"]'),
  replacement: (content, node) => {
    const box = node.querySelector(':scope > input[type="checkbox"]');
    const mark = box.checked || box.getAttribute('checked') !== null ? 'x' : ' ';
    return `\n- [${mark}] ${content.trim()}\n`;
  },
});

td.addRule('media', {
  filter: ['video', 'iframe', 'audio'],
  replacement: (_c, node) => {
    const src = node.getAttribute('src') || node.getAttribute('data-src') || '';
    if (!src) return '';
    return `\n\n${src}\n\n`;
  },
});

td.addRule('emptyBlocks', {
  filter: (node) =>
    node.nodeName === 'DIV' &&
    !node.textContent.trim() &&
    !node.querySelector('img, video, iframe'),
  replacement: () => '',
});

// ─────────────────────────── СОСТОЯНИЕ ───────────────────────────

const mediaLog = [];
const failed = [];

// ─────────────────────────── ФАЗА 1: СТРУКТУРА ЧЕРЕЗ API ───────────────────────────

async function fetchDocBlocks(ctx, uuid) {
  const res = await ctx.request.get(`${SCOPE.origin}/api/docs/${uuid}`);
  if (!res.ok()) throw new Error(`HTTP ${res.status()}`);
  const json = await res.json();
  if (!json?.data?.blocks) throw new Error('нет data.blocks в ответе API');
  return json.data.blocks;
}

/** Ближайшие дочерние страницы (type 0) и ссылки-на-страницы (type 16),
 *  с проходом через контейнеры (колонки, разделители, абзацы) насквозь. */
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

async function buildTree(ctx, rootUuid) {
  const pages = new Map();      // uuid -> { title, mdPath, dir }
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

    const mdPath = `${candidate}.md`;
    const childDir = candidate;
    pages.set(uuid, { title: base, mdPath, dir: childDir });
    console.log(`  · [${pages.size}] ${base}`);

    for (const childUuid of directChildPages(blocksMap, uuid)) {
      if (!queued.has(childUuid)) {
        queued.add(childUuid);
        queue.push({ uuid: childUuid, parentDir: childDir });
      }
    }

    await sleep(CFG.API_DELAY_MS);
  }

  // uuid (без дефисов) → info, для сопоставления с href в DOM
  const idIndex = new Map();
  for (const [uuid, info] of pages) idIndex.set(pageId(uuid), info);

  return { pages, idIndex };
}

// ─────────────────────────── ФАЗА 2: КОНТЕНТ ЧЕРЕЗ DOM ───────────────────────────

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

async function extractPage(page, stripSelectors, contentSelector) {
  return page.evaluate(
    ({ strip, contentSel }) => {
      const pick = () => {
        const el = document.querySelector(contentSel);
        if (el) return el;
        const cands = ['main', 'article', '[role="main"]'];
        for (const c of cands) {
          const e = document.querySelector(c);
          if (e && e.innerText.trim().length > 50) return e;
        }
        return document.body;
      };

      const root = pick().cloneNode(true);
      strip.forEach((s) => root.querySelectorAll(s).forEach((e) => e.remove()));

      root.querySelectorAll('img[src], video[src], source[src], iframe[src], a[href]')
        .forEach((el) => {
          for (const attr of ['src', 'href']) {
            const v = el.getAttribute(attr);
            if (v && !v.startsWith('data:')) {
              try { el.setAttribute(attr, new URL(v, location.href).href); } catch {}
            }
          }
        });
      root.querySelectorAll('[data-src]').forEach((el) => {
        if (!el.getAttribute('src')) {
          try { el.setAttribute('src', new URL(el.dataset.src, location.href).href); } catch {}
        }
      });

      const images = [...root.querySelectorAll('img')]
        .map((i) => i.currentSrc || i.src)
        .filter((s) => s && !s.startsWith('data:'));

      const videos = [...root.querySelectorAll('video, video source, audio')]
        .map((v) => v.currentSrc || v.src)
        .filter(Boolean);

      const embeds = [...root.querySelectorAll('iframe')]
        .map((f) => f.src)
        .filter(Boolean);

      return { html: root.innerHTML, images, videos, embeds };
    },
    { strip: stripSelectors, contentSel: contentSelector }
  );
}

async function downloadAsset(ctx, url, destDir, kind) {
  try {
    const res = await ctx.request.get(url, { timeout: 120000 });
    if (!res.ok()) throw new Error('HTTP ' + res.status());

    const buf = await res.body();
    const mb = buf.length / 1024 / 1024;
    if (kind === 'video' && mb > CFG.MAX_VIDEO_MB) {
      mediaLog.push(`[skip ${mb.toFixed(0)}MB] ${url}`);
      return null;
    }

    const ctHeader = res.headers()['content-type'] || '';
    const ctExt = ctHeader.includes('png') ? '.png'
      : ctHeader.includes('jpeg') ? '.jpg'
      : ctHeader.includes('gif') ? '.gif'
      : ctHeader.includes('webp') ? '.webp'
      : ctHeader.includes('svg') ? '.svg'
      : ctHeader.includes('mp4') ? '.mp4'
      : ctHeader.includes('webm') ? '.webm'
      : '';

    const ext = extFromUrl(url) || ctExt || (kind === 'video' ? '.mp4' : '.png');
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

/** Переписывает href/src на buildin.ai в относительные пути, если uuid есть в idIndex */
function relinkHtml(html, fromInfo, idIndex) {
  return html.replace(/(href)="([^"]*buildin\.ai[^"]*)"/g, (m, attr, val) => {
    const id = pageId(val);
    if (!id) return m;
    const target = idIndex.get(id);
    if (!target || target === fromInfo) return m;
    let rel = path.relative(path.dirname(fromInfo.mdPath), target.mdPath);
    rel = rel.split(path.sep).map(encodeURIComponent).join('/');
    return `${attr}="${rel}"`;
  });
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

    const data = await extractPage(page, CFG.STRIP_SELECTORS, CFG.CONTENT_SELECTOR);
    let html = data.html;
    const mediaReplacements = []; // [rawUrl, relPath] — применяются и к html, и повторно к итоговому markdown,
                                   // т.к. некоторые видео/файлы встречаются в теле как голый текст, а не как
                                   // src/href атрибут, и не ловятся заменой в html-строке.

    if (CFG.DOWNLOAD_IMAGES) {
      for (const src of [...new Set(data.images)]) {
        const file = await downloadAsset(ctx, src, info.dir, 'img');
        if (file) {
          const rel = `${encodeURIComponent(path.basename(info.dir))}/${file}`;
          html = html.split(src).join(rel);
          mediaReplacements.push([src, rel]);
        }
      }
    }

    const videoNotes = [];
    for (const src of [...new Set(data.videos)]) {
      if (CFG.DOWNLOAD_VIDEOS) {
        const file = await downloadAsset(ctx, src, info.dir, 'video');
        if (file) {
          const rel = `${encodeURIComponent(path.basename(info.dir))}/${file}`;
          videoNotes.push(`- 🎬 [${file}](${rel})`);
          html = html.split(src).join(rel);
          mediaReplacements.push([src, rel]);
          continue;
        }
      }
      videoNotes.push(`- 🎬 ${src}`);
    }
    for (const src of [...new Set(data.embeds)]) {
      videoNotes.push(`- 📺 ${src}`);
    }

    html = relinkHtml(html, info, idIndex);

    let md = td.turndown(html)
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    for (const [src, rel] of mediaReplacements) {
      if (md.includes(src)) md = md.split(src).join(rel);
    }

    if (videoNotes.length) {
      md += `\n\n---\n\n### Медиа\n\n${videoNotes.join('\n')}\n`;
    }
    md += `\n\n---\n\n<!-- source: ${url} -->\n`;

    await fs.mkdir(path.dirname(info.mdPath), { recursive: true });
    await fs.writeFile(info.mdPath, md, 'utf8');

    console.log(`✓ [${i}/${pages.size}] ${info.title}`);
    await sleep(CFG.PAGE_DELAY_MS);
  }
}

// ─────────────────────────── MAIN ───────────────────────────

(async () => {
  if (CFG.START_URL.includes('ЗАМЕНИТЕ_МЕНЯ')) {
    console.error('Укажите адрес: node crawl.mjs "https://buildin.ai/..."');
    process.exit(1);
  }

  if (process.argv.includes('--dry')) {
    CFG.DOWNLOAD_IMAGES = false;
    CFG.DOWNLOAD_VIDEOS = false;
    console.log('Режим --dry: медиа не скачиваются, только структура и текст\n');
  }

  initScope(CFG.START_URL);
  const rootUuid = extractUuid(CFG.START_URL);
  if (!rootUuid) {
    console.error('Не нашёл UUID страницы в адресе.');
    process.exit(1);
  }

  await fs.mkdir(CFG.OUT_DIR, { recursive: true });

  // --login: разовый ручной вход, если сессия в ./profile ещё не сохранена
  // или протухла. Без флага краулер сразу работает headless на её основе.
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

  console.log(`\n— Фаза 2: скачиваем контент (${pages.size} страниц) —`);
  await crawlContent(ctx, page, pages, idIndex);

  const map = [...pages.entries()]
    .map(([uuid, info]) => `${info.mdPath}\t${SCOPE.origin}/${uuid}`)
    .join('\n');
  await fs.writeFile(path.join(CFG.OUT_DIR, '_pages.tsv'), map, 'utf8');
  await fs.writeFile(path.join(CFG.OUT_DIR, '_media.log'), mediaLog.join('\n'), 'utf8');
  if (failed.length) {
    await fs.writeFile(path.join(CFG.OUT_DIR, '_failed.log'), failed.join('\n'), 'utf8');
  }

  console.log(`\nГотово: ${pages.size} страниц за ${((Date.now() - t0) / 1000 / 60).toFixed(1)} мин`);
  console.log(`Ошибок: ${failed.length}  ·  Медиа: ${mediaLog.length}`);
  console.log(`Результат в ./${CFG.OUT_DIR}\n`);

  await ctx.close();
  process.exit(0);
})();
