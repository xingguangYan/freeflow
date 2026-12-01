'use strict';
// 浏览器自动化引擎。
// - 每个账号一个独立 user-data-dir（profiles/<accountId>），登录态存本地磁盘。
// - 发布固定为「有头」模式：平台随时可能弹验证码/确认，人可以接管。
// - 填充策略：平台专属候选 -> 通用启发式 -> 手动模式（内容已进剪贴板）。
// - v1.9.2 起：登录/发布一律用程序自带的浏览器内核（./browsers），不再依赖系统 Chrome。
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
// 内置浏览器内核：./browsers 由打包 CI 或「账号」页「安装浏览器内核」下载。
// 目录里有 chromium 内核才锁定它，否则回落到用户级缓存（从源码运行也行）。
const BUNDLED = path.join(__dirname, 'browsers');
try {
  if (fs.existsSync(BUNDLED) && fs.readdirSync(BUNDLED).some(d => /^chromium/.test(d)) && !process.env.PLAYWRIGHT_BROWSERS_PATH) {
    process.env.PLAYWRIGHT_BROWSERS_PATH = BUNDLED;
  }
} catch { /* */ }
const { chromium } = require('playwright');
const { DATA, MATERIALS } = require('./store');
const adapters = require('./adapters');
const base = require('./adapters/base');

// 平台适配器：独立 adapter 文件优先，缺失时回落 platforms.js 配置
function adapterOf(platform) { try { return adapters.get(platform && platform.id); } catch { return null; } }
function sel(platform, key, generic) {
  const ad = adapterOf(platform);
  const extra = ad && Array.isArray(ad[key]) ? ad[key] : [];
  return [...extra, ...((platform && platform[key]) || []), ...(generic || [])];
}
function publishTextsOf(platform) {
  const ad = adapterOf(platform);
  return [...((ad && ad.publishTexts) || []), ...((platform && platform.publishTexts) || [])];
}
function adapterLog(platform) {
  const ad = adapterOf(platform);
  const id = (platform && platform.id) || 'unknown';
  return (...args) => console.log('[adapter:' + id + ']', ...args);
}

const PROFILES = path.join(DATA, 'profiles');
fs.mkdirSync(PROFILES, { recursive: true });

// 与当前系统一致的 UA，减少被平台识别为自动化浏览器的概率
const UA = process.platform === 'darwin'
  ? 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36'
  : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36';
// macOS 上全选/粘贴是 ⌘（Meta），Windows/Linux 上是 Ctrl
const KMOD = process.platform === 'darwin' ? 'Meta' : 'Control';

function profileDir(accountId) { return path.join(PROFILES, accountId); }

// 只杀命令行里带着该 profile 目录的残留 Chrome，不影响用户自己开的窗口。
function killLingerChrome(dir) {
  let killed = 0;
  try {
    if (process.platform === 'win32') {
      const psCmd = `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -like '*${dir.replace(/'/g, "''")}*' } | Select-Object -ExpandProperty ProcessId`;
      const out = execSync(`powershell -NoProfile -Command "${psCmd}"`, { encoding: 'utf8', timeout: 10000, windowsHide: true });
      for (const pid of out.split(/\s+/).map(Number).filter(Number.isInteger)) {
        try { execSync(`taskkill /F /PID ${pid}`, { stdio: 'ignore', windowsHide: true }); killed++; } catch { /* 进程可能已退出 */ }
      }
    } else {
      // macOS/Linux：杀命令行含该 profile 的 Chrome/Chromium（不影响用户自己开的窗口）
      try { execSync(`pkill -f "Google Chrome.*${dir.replace(/[.*+?^${}()|[\\]/g, '\\\\$&')}"`, { stdio: 'ignore', timeout: 10000 }); } catch { /* */ }
      try { execSync(`pkill -f "Chromium.*${dir.replace(/[.*+?^${}()|[\\]/g, '\\\\$&')}"`, { stdio: 'ignore', timeout: 10000 }); } catch { /* */ }
      killed = 1; // pkill 不回数，保守视为已清理
    }
  } catch { /* 没有 PowerShell 或没有残留进程 */ }
  return killed;
}

// macOS 上判断系统 Chrome 是否存在（/Applications 或 ~/Applications）
function chromeInstalled() {
  const home = require('os').homedir();
  const paths = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    path.join(home, 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
    '/Applications/Chromium.app/Contents/MacOS/Chromium'
  ];
  // Windows：用户级（%LOCALAPPDATA%）与两个 Program Files 位置都查一遍
  const winRoots = [process.env.LOCALAPPDATA, process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)']].filter(Boolean);
  for (const root of winRoots) paths.push(path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  return paths.some(p => { try { return fs.existsSync(p); } catch { return false; } });
}
// 删掉 POSIX 风格的 profile 锁文件（Windows 上一般不需要，但留着无害）。
function clearProfileLock(dir) {
  for (const f of ['SingletonLock', 'SingletonCookie', 'SingletonSocket', 'Singleton']) {
    try { fs.rmSync(path.join(dir, f), { force: true }); } catch { /* */ }
  }
}

async function launch(accountId) {
  const opts = {
    headless: false,
    viewport: { width: 1280, height: 880 },
    userAgent: UA,
    permissions: ['clipboard-read', 'clipboard-write'],
    args: ['--disable-blink-features=AutomationControlled']
  };
  const dir = profileDir(accountId);
  let lastErr = null;
  let forceBundledRetry = false;
  // 启动失败最常见的原因是：上一次的 Chrome 没退干净，profile 目录被锁。清残留后重试。
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      // v1.9.2 起默认用自带内核：不依赖系统浏览器、开箱即用、版本可控。
      // 高级用户可用 FREEFLOW_BROWSER=chrome 改回系统 Chrome；若系统 Chrome 找不到会自动回落。
      const forceChrome = process.env.FREEFLOW_BROWSER === 'chrome';
      const wantBundled = forceChrome ? forceBundledRetry : true;
      if (!wantBundled) {
        const ctx = await chromium.launchPersistentContext(dir, { ...opts, channel: 'chrome' });
        await restoreLoginState(ctx, dir);
        return ctx;
      }
      // 剩下交给 playwright 自己解析注册表里已下载的 chromium；没下载会抛出带安装提示的错误
      const ctx = await chromium.launchPersistentContext(dir, opts);
      await restoreLoginState(ctx, dir);
      return ctx;
    } catch (e) {
      lastErr = e;
      if (/not found|install (chrome|chromium)|Executable path|executable doesn't exist/i.test(String(e.message || ''))) forceBundledRetry = true;
      const n = killLingerChrome(dir);
      clearProfileLock(dir);
      console.warn(`[launch] 第 ${attempt + 1} 次启动失败（${String(e.message).split('\n')[0]}），清理残留 Chrome ${n} 个后重试`);
      await new Promise(r => setTimeout(r, 1200));
    }
  }
  const m = String((lastErr || {}).message || '');
  if (forceBundledRetry || /not found|install (chrome|chromium)|Executable path|executable doesn't exist/i.test(m)) {
    throw new Error('没有可用的浏览器内核：请在「账号」页点「安装浏览器内核」下载（约150MB，只需一次）；已下载过则可能是内核不完整，重装一次即可');
  }
  throw lastErr || new Error('浏览器启动失败');
}

// 关闭 context，带超时保护，防止 close 卡住下一次启动。
async function closeCtx(ctx) {
  if (!ctx) return;
  try {
    await Promise.race([
      new Promise(resolve => { ctx.close().then(resolve).catch(resolve); }),
      new Promise(r => setTimeout(r, 4000))
    ]);
  } catch { /* */ }
}

// ---------- 登录态判断 ----------
// cookie 是最可靠的信号：profile 里的登录 cookie 只有真登上才会有。
async function hasLoginCookies(ctx, platform) {
  try {
    const need = platform.loginCookies || [];
    if (!need.length) return false;
    const cookies = await ctx.cookies();
    const names = new Set(cookies.map(c => c.name));
    // 保守判断：要求所有声明 cookie 都在。need.some 曾把匿名会话/WAF cookie
    // （如华为云 HWWAFSESID）误判成登录态，导致登录窗口提前关闭。
    return need.every(n => names.has(n));
  } catch { return false; }
}
// 页面是否仍展示「登录」入口按钮（有 → 处于未登录态）。
// 只匹配文案恰为 登录/登陆/Log in/Sign in 的可见元素，避免误伤正文里的「登录已失效」等提示。
async function pageHasLoginEntry(page) {
  try {
    return await page.evaluate(() => {
      const RE = /^(登录|登陆|Log\s?in|Sign\s?in)$/i;
      const els = document.querySelectorAll('button, a, [role="button"], span, div');
      for (const el of els) {
        const t = (el.textContent || '').trim();
        if (t.length > 12 || !RE.test(t)) continue;
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) return true;
      }
      return false;
    });
  } catch { return false; }
}
// 页面是否已有用户态特征（头像区/退出登录/个人中心文案）
async function pageHasUserChrome(page) {
  try {
    const txt = await page.evaluate(() => ((document.body && document.body.innerText) || '').slice(0, 4000));
    return /退出登录|注销|个人中心|我的主页/.test(txt);
  } catch { return false; }
}
// URL 还停留在鉴权路径（登录/注册/注销）→ 一定还没登完
function onAuthPath(url) {
  return /login|signin|sign[-_]?in|passport|logout|register/i.test(url || '');
}
// 汇总登录成功选择器：适配器声明 > platforms.js 声明
function loginSuccessSelectorsOf(platform) {
  const ad = adapterOf(platform);
  const sels = (ad && ad.loginSuccessSelectors) || (platform && platform.loginSuccessSelectors) || [];
  return Array.isArray(sels) ? sels : [];
}
async function looksLoggedIn(ctx, platform, url) {
  try { if (platform.loggedInUrl && platform.loggedInUrl.test(url || '')) return true; } catch { /* 正则异常 */ }
  return await hasLoginCookies(ctx, platform);
}
// 页面文字里的登录墙（cookie 可能还在，但服务端已让会话失效）
async function pageHasLoginWall(page) {
  try {
    const txt = await page.evaluate(() => ((document.body && document.body.innerText) || '').slice(0, 600));
    return /请重新登录|请先登录|扫码登录|登录已失效|登录失效|登录已过期|登录过期/.test(txt);
  } catch { return false; }
}
// 发布时判断是否撞登录墙：网址像登录页，或页面直接提示重新登录。
async function hitLoginWall(ctx, platform, page) {
  const url = page.url();
  if (onAuthPath(url)) return true;
  return await pageHasLoginWall(page);
}
// 带页面上下文的登录判断：URL 命中后台优先，其次排除登录墙，最后才看 cookie。
async function checkLoggedIn(ctx, platform, page) {
  const url = page.url();
  // 0) 还在鉴权路径上 → 未登录（此前登录页自身命中 loggedInUrl 即被误判成功）
  if (onAuthPath(url)) return false;
  // 1) 目标发布页关键元素出现（最强信号：如腾讯云标题输入框、华为云「写博客」按钮）
  for (const s of loginSuccessSelectorsOf(platform)) {
    try {
      const loc = page.locator(s).first();
      if (await loc.count().catch(() => false) && await loc.isVisible().catch(() => false)) return true;
    } catch { /* 跨域/瞬时失败 */ }
  }
  if (await pageHasLoginWall(page)) return false;
  // 2) URL 命中后台，且页面上「登录」入口按钮已消失（排除用首页当登录入口的平台）
  try {
    if (platform.loggedInUrl && platform.loggedInUrl.test(url) && !(await pageHasLoginEntry(page))) return true;
  } catch { /* */ }
  // 3) 用户态特征（头像区/退出登录/个人中心）
  if (await pageHasUserChrome(page)) return true;
  // 4) cookie 兜底
  return await hasLoginCookies(ctx, platform);
}

// 正文里的本地图片（/materials/xxx）平台不认，转成 base64 内联进 HTML。
function inlineLocalImages(html) {
  return String(html || '').replace(/src="(\/materials\/[^"]+)"/g, (m, url) => {
    try {
      const file = path.join(MATERIALS, path.basename(url));
      const buf = fs.readFileSync(file);
      let ext = path.extname(file).slice(1).toLowerCase();
      if (ext === 'jpeg') ext = 'jpg';
      const mime = ext === 'jpg' ? 'jpeg' : (ext === 'svg' ? 'svg+xml' : ext);
      return `src="data:image/${mime};base64,${buf.toString('base64')}"`;
    } catch { return m; }
  });
}

async function clickIfAny(page, texts, timeout = 4000) {
  for (const t of texts) {
    try {
      const loc = page.locator(`button:has-text("${t}"), a:has-text("${t}"), .btn:has-text("${t}")`).first();
      await loc.waitFor({ state: 'visible', timeout: 1500 });
      await loc.click({ timeout });
      return t;
    } catch { /* 试下一个候选 */ }
    try {
      // 有些平台的可点元素是 span/div，而不是 button/a
      const loc = page.getByText(t, { exact: true });
      const n = await loc.count();
      for (let i = 0; i < n; i++) {
        const el = loc.nth(i);
        const box = await el.boundingBox().catch(() => null);
        if (box && box.x >= 0 && box.y >= 0 && box.width > 0 && box.height > 0) {
          await el.click({ timeout, force: true });
          return t;
        }
      }
    } catch { /* */ }
  }
  return null;
}

async function waitForPopup(ctx, page, timeout = 5000) {
  try {
    const popup = await ctx.waitForEvent('page', { timeout });
    await popup.waitForLoadState('domcontentloaded').catch(() => {});
    return popup;
  } catch { return page; }
}

// 正文图片落位（第 1 阶段）：把 HTML 里的 <img> 统一改成 [data-ffimg] 标记，
// 并把图片（本地 /materials/、远程 http(s)://、base64 data:）落盘为本地真实文件。
// 富文本粘贴只带标记（不带 base64/本地路径——那是乱码与裂图根因）；
// 第 2 阶段由 base.insertImagesAtMarkers 在编辑器里按标记逐张粘贴真实文件，走平台上传通道。
// 正文图片落位（第 1 阶段）：把 HTML 里的 <img> 替换成 [data-ffimg] 占位段落，
// 并把图片（本地 /materials/、远程 http(s)://、base64 data:）落盘为本地真实文件。
// 富文本粘贴只带占位段落（绝不再带 base64/本地路径 src——那是「一串字母乱码」的根因）；
// 第 2 阶段由 base.insertImagesAtMarkers 在占位处逐张粘贴真实文件，走平台图床上传通道。
async function extractImages(html) {
  const srcs = [];
  String(html || '').replace(/<img([^>]*)src="([^"]+)"([^>]*)>/gi, (m, pre, src) => { srcs.push(src); return m; });
  if (!srcs.length) return { html: String(html || ''), images: [] };
  const tmpDir = path.join(MATERIALS, 'ff-img-tmp');
  try { fs.mkdirSync(tmpDir, { recursive: true }); } catch { /* */ }
  const files = []; // 下标与 srcs 一致；null = 无法落盘（对应 img 保留原样）
  for (const src of srcs) {
    let local = null;
    try {
      if (/^\/materials\//.test(src)) {
        const f = path.join(MATERIALS, path.basename(src.split('?')[0]));
        if (fs.existsSync(f)) local = f;
      } else if (/^data:image\//i.test(src)) {
        const dm = /^data:image\/(png|jpe?g|gif|webp);base64,(.+)$/i.exec(src);
        if (dm) {
          const e = dm[1].toLowerCase().replace('jpeg', 'jpg');
          local = path.join(tmpDir, 'img' + files.length + '.' + e);
          fs.writeFileSync(local, Buffer.from(dm[2], 'base64'));
        }
      } else if (/^https?:\/\//i.test(src)) {
        const proto = src.startsWith('https') ? require('https') : require('http');
        local = await new Promise(resolve => {
          try {
            const req = proto.get(src, { timeout: 20000 }, r => {
              if (r.statusCode !== 200 || !/image/i.test(r.headers['content-type'] || '')) return resolve(null);
              const chunks = [];
              r.on('data', d => chunks.push(d));
              r.on('end', () => {
                const e = String((r.headers['content-type'] || 'image/png').split(';')[0]).split('/')[1].toLowerCase().replace('jpeg', 'jpg').replace('svg+xml', 'png');
                const f = path.join(tmpDir, 'img' + files.length + '.' + e);
                try { fs.writeFileSync(f, Buffer.concat(chunks)); resolve(f); } catch { resolve(null); }
              });
            });
            req.on('timeout', () => { req.destroy(); resolve(null); });
            req.on('error', () => resolve(null));
          } catch { resolve(null); }
        });
      }
    } catch { local = null; }
    files.push(local);
  }
  // 同步替换：能落盘的换成占位段落（下标即 data-ffimg）；不能的保留原 img（fixImageLinks 兜底）
  let cursor = 0;
  const out = String(html || '').replace(/<img([^>]*)src="([^"]+)"([^>]*)>/gi, (m, pre, src) => {
    const i = cursor++;
    if (files[i] && src === srcs[i]) return '<p data-ffimg="' + i + '">「图片' + (i + 1) + '，待上传」</p>';
    return m;
  });
  const images = files; // 保留下标对齐：data-ffimg=N ↔ images[N]，null 由插入阶段跳过
  return { html: out, images, marked: files.filter(Boolean).length };
}

// ---------- HTML <-> 文本/Markdown ----------
function htmlToText(html) {
  return String(html || '')
    .replace(/<\/(p|div|h1|h2|h3|h4|li|tr)>/gi, '\n')
    .replace(/<br[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/\n{3,}/g, '\n\n').trim();
}
function htmlToMd(html) {
  let s = String(html || '');
  s = s.replace(/<h([1-4])[^>]*>([\s\S]*?)<\/h\1>/gi, (m, n, t) => '\n' + '#'.repeat(+n) + ' ' + htmlToText(t) + '\n');
  s = s.replace(/<(strong|b)>([\s\S]*?)<\/\1>/gi, '**$2**');
  s = s.replace(/<(em|i)>([\s\S]*?)<\/\1>/gi, '*$2*');
  s = s.replace(/<img[^>]*src="([^"]+)"[^>]*>/gi, (m, src) => `\n![](${src})\n`);
  s = s.replace(/<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, '[$2]($1)');
  return htmlToText(s).replace(/\n{3,}/g, '\n\n').trim();
}
// Markdown 载荷图片清理：data: 与 /materials/ 的图片链接在平台侧无法解析，
// 发布出来就是一串 base64 字母（乱码）或裂图。替换为占位文字，并返回清理数量。
function sanitizeMdImages(md) {
  let removed = 0;
  const out = String(md || '').replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (m, alt, src) => {
    if (!/^(data:|\/materials\/|file:)/i.test(src)) return m;
    removed++;
    return alt ? `「图片：${alt}」` : '「图片」';
  });
  return { md: out, removed };
}
// Markdown -> HTML（用于「Markdown 文章发到富文本平台」）
function mdToHtml(md) {
  const escHtml = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const inline = s => s
    .replace(/!\[([^\]]*)\]\(([^)]+)\)/g, '<img src="$2" alt="$1">')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*]+)\*/g, '<em>$1</em>');
  const lines = String(md || '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let inCode = false, codeBuf = [], listType = null;
  const closeList = () => { if (listType) { out.push(`</${listType}>`); listType = null; } };
  for (const line of lines) {
    if (/^```/.test(line.trim())) {
      if (!inCode) { inCode = true; codeBuf = []; closeList(); }
      else { inCode = false; out.push(`<pre><code>${escHtml(codeBuf.join('\n'))}</code></pre>`); }
      continue;
    }
    if (inCode) { codeBuf.push(line); continue; }
    if (!line.trim()) { closeList(); continue; }
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) { closeList(); out.push(`<h${h[1].length}>${inline(escHtml(h[2]))}</h${h[1].length}>`); continue; }
    if (/^(-{3,}|\*{3,})$/.test(line.trim())) { closeList(); out.push('<hr>'); continue; }
    const ul = /^\s*[-*+]\s+(.*)$/.exec(line);
    const ol = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (ul || ol) {
      const type = ul ? 'ul' : 'ol';
      if (listType !== type) { closeList(); out.push(`<${type}>`); listType = type; }
      out.push(`<li>${inline(escHtml((ul || ol)[1]))}</li>`);
      continue;
    }
    closeList();
    const bq = /^>\s?(.*)$/.exec(line);
    if (bq) { out.push(`<blockquote>${inline(escHtml(bq[1]))}</blockquote>`); continue; }
    out.push(`<p>${inline(escHtml(line))}</p>`);
  }
  if (inCode) out.push(`<pre><code>${escHtml(codeBuf.join('\n'))}</code></pre>`);
  closeList();
  return out.join('\n');
}

// ---------- 填充 ----------
async function pickVisible(page, selectors, skip) {
  for (const s of selectors) {
    try {
      const locs = page.locator(s);
      const n = await locs.count();
      for (let i = 0; i < n; i++) {
        const loc = locs.nth(i);
        if (!(await loc.isVisible().catch(() => false))) continue;
        if (skip && await skip(loc)) continue;
        return loc;
      }
    } catch { /* 继续候选 */ }
  }
  return null;
}
// 在主文档和所有 iframe 里找可见元素（公众号编辑器在 iframe 里）。
async function pickVisibleIn(page, selectors, skip) {
  const scopes = [page];
  try {
    for (const f of page.frames()) if (f !== page.mainFrame()) scopes.push(f);
  } catch { /* */ }
  for (const scope of scopes) {
    try {
      const loc = await pickVisible(scope, selectors, skip);
      if (loc) return { scope, loc };
    } catch { /* 跨域 iframe 可能读不到 */ }
  }
  return null;
}
// 百家号等平台的标题本身是 contenteditable，通用正文选择器会先误中标题；命中标题元素时跳过
async function isTitleEl(loc) {
  try {
    const sig = await loc.evaluate(el => [el.id, String(el.className), el.getAttribute('placeholder') || '', el.getAttribute('aria-label') || ''].join(' '));
    return /标题|题目|title/i.test(sig);
  } catch { return false; }
}
// 等编辑器真正渲染出来，再开始填。返回 {title, content} 或 null。
async function waitForEditor(page, platform, timeoutMs = 25000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (page.isClosed && page.isClosed()) return null;
    const t = await pickVisibleIn(page, sel(platform, 'titleSelectors', GENERIC_TITLE));
    const c = await pickVisibleIn(page, sel(platform, 'contentSelectors', GENERIC_CONTENT));
    if (t || c) return { title: !!t, content: !!c };
    await page.waitForTimeout(1000).catch(() => {});
  }
  return null;
}
// 把 HTML 放进剪贴板再 Ctrl+V，ProseMirror / Draft.js / Quill 都能正确接收。
async function pasteHtml(page, html) {
  try {
    const text = htmlToText(html);
    await page.evaluate(async ({ html, text }) => {
      const item = new ClipboardItem({
        'text/html': new Blob([html], { type: 'text/html' }),
        'text/plain': new Blob([text], { type: 'text/plain' })
      });
      await navigator.clipboard.write([item]);
    }, { html, text });
    return true;
  } catch { return false; }
}
const GENERIC_TITLE = [
  'input[name="title"]', '#title', '.article-title input',
  'input[placeholder*="标题"]', 'textarea[placeholder*="标题"]',
  'input[placeholder*="题目"]', 'input[aria-label*="标题"]', '.title-input'
];
const GENERIC_CONTENT = [
  '[contenteditable="true"]', '.ProseMirror', '.ql-editor', '.edui-body-container',
  'textarea[placeholder*="正文"]', 'textarea[placeholder*="内容"]', 'textarea'
];

async function fillTitle(page, platform, title) {
  // 平台标题长度限制：超长标题截断，避免被平台静默截断或填充失败
  const max = platform.titleMax || 0;
  let t = String(title || '');
  if (max && t.length > max) t = t.slice(0, Math.max(1, max - 1)) + '…';
  const ad = adapterOf(platform);
  if (ad && typeof ad.fillTitle === 'function') {
    const ok = await ad.fillTitle(page, t, adapterLog(platform)).catch(() => false);
    if (ok) return true;
  }
  const hit = await pickVisibleIn(page, sel(platform, 'titleSelectors', GENERIC_TITLE));
  if (!hit) {
    // 有的平台标题框是隐藏的真实输入框（如 CSDN），直接写值
    for (const s of sel(platform, 'titleSelectors', GENERIC_TITLE)) {
      try {
        const loc = page.locator(s).first();
        if (await loc.count() > 0) {
          await loc.evaluate((el, v) => {
            el.value = v;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          }, t);
          return true;
        }
      } catch { /* 继续 */ }
    }
    return false;
  }
  const { loc } = hit;
  const tag = await loc.evaluate(el => el.tagName).catch(() => 'INPUT');
  if (tag === 'TEXTAREA' || tag === 'INPUT') {
    await loc.click({ timeout: 3000 }).catch(() => {});
    await loc.fill(t, { timeout: 5000 }).catch(async () => {
      await loc.evaluate((el, v) => { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); }, t);
    });
  } else {
    await loc.evaluate((el, v) => { el.textContent = v; el.dispatchEvent(new Event('input', { bubbles: true })); }, t);
  }
  return true;
}

async function fillContent(page, platform, html) {
  const isMd = platform.contentType === 'markdown';
  // Markdown 载荷必须先清掉 data:/materials/ 图片：平台编辑器收到这种链接，发布出来就是一串字母或裂图
  const mdSan = sanitizeMdImages(htmlToMd(html));
  if (mdSan.removed > 0) adapterLog(platform)(`Markdown 载荷清理：${mdSan.removed} 张本地/base64 图片已替换为占位符`);
  const payload = isMd ? mdSan.md : html;
  const probe = htmlToText(payload).replace(/\s+/g, '');
  if (!probe) return false;
  const head = probe.slice(0, 30), tail = probe.slice(-20);
  const ad = adapterOf(platform);
  if (ad && typeof ad.fillContent === 'function') {
    const ok = await ad.fillContent(page, { html, md: mdSan.md, probe, head, tail }, adapterLog(platform)).catch(() => false);
    if (ok) return true;
    adapterLog(platform)('适配器注入未成功，回退通用逻辑');
  }
  // 富文本平台若是 UEditor（CSDN / 公众号），先走官方实例 API，比模拟粘贴可靠得多
  if (!isMd && await ueFill(page, payload, head, tail, probe.length)) return true;
  const candidates = sel(platform, 'contentSelectors', GENERIC_CONTENT);
  // 标题/摘要都不能当正文：CSDN 的摘要框曾把整篇正文吞进去
  const isNotContent = async loc => {
    if (await isTitleEl(loc)) return true;
    try {
      const sig = [await loc.getAttribute('id'), await loc.getAttribute('class'), await loc.getAttribute('placeholder'), await loc.getAttribute('aria-label')].join(' ');
      return /摘要|sammary|summary|概述|简介|description/i.test(sig);
    } catch { return false; }
  };
  const hit = await pickVisibleIn(page, candidates, isNotContent);
  if (!hit) return false;
  const { loc } = hit;
  // 草稿保护：编辑器里已有无关内容时不覆盖，交给手动模式
  const before = await loc.evaluate(el => (el.innerText || el.value || '').trim()).catch(() => '');
  const beforeNorm = before.replace(/\s+/g, '');
  if (beforeNorm.length > 10 && !beforeNorm.includes(head)) return false;
  const tag = await loc.evaluate(el => el.tagName).catch(() => 'DIV');
  // 校验：正文的开头与结尾都要落进编辑器，且长度不能被平台吞掉一半以上
  const present = async () => {
    const cur = await loc.evaluate(el => (el.innerText || el.value || '').replace(/\s+/g, '')).catch(() => '');
    if (!cur) return false;
    if (head && !cur.includes(head)) return false;
    if (tail && !cur.includes(tail)) return false;
    return cur.length >= probe.length * 0.55;
  };
  let ok = false;
  if (tag === 'TEXTAREA' || tag === 'INPUT') {
    // 纯文本输入框（如小红书正文）不能塞 HTML 源码，富文本要转成纯文本再写入
    const tp = isMd ? payload : htmlToText(html);
    // 策略1：原生 setter 赋值（React/Vue 受控组件也认）
    await loc.evaluate((el, v) => {
      const proto = Object.getPrototypeOf(el);
      const setter = (Object.getOwnPropertyDescriptor(proto, 'value') || {}).set;
      if (setter) setter.call(el, v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }, tp);
    ok = await present();
    if (!ok) {
      // 策略2：聚焦后键盘整体替换（CodeMirror6 / 手写编辑器认这条）
      await loc.click({ timeout: 3000 }).catch(() => {});
      await page.keyboard.press(KMOD + '+A').catch(() => {});
      await page.keyboard.press('Delete').catch(() => {});
      await page.keyboard.insertText(tp).catch(() => {});
      ok = await present();
    }
    if (!ok) {
      // 策略3：execCommand 插入（部分自研编辑器只认原生输入事件）
      await loc.evaluate((el, v) => {
        el.focus();
        el.value = '';
        el.dispatchEvent(new Event('input', { bubbles: true }));
        document.execCommand('insertText', false, v);
      }, tp).catch(() => {});
      ok = await present();
    }
  } else {
    await loc.evaluate(el => el.focus()).catch(() => {});
    await page.keyboard.press(KMOD + '+A').catch(() => {});
    await page.keyboard.press('Delete').catch(() => {});
    await page.waitForTimeout(150);
    if (isMd) {
      await page.keyboard.insertText(payload).catch(() => {});
      ok = await present();
    } else {
      // 策略1：剪贴板富文本粘贴（保留格式）
      if (await pasteHtml(page, payload)) {
        await page.keyboard.press(KMOD + '+V').catch(() => {});
        await page.waitForTimeout(800);
        ok = await present();
      }
      // 策略2：execCommand 直接插 HTML（Quill / UEditor 内框都认）
      if (!ok) {
        await loc.evaluate((el, h) => {
          el.focus();
          document.execCommand('selectAll', false);
          document.execCommand('delete', false);
          document.execCommand('insertHTML', false, h);
        }, payload).catch(() => {});
        await page.waitForTimeout(300);
        ok = await present();
      }
      if (!ok) {
        // 策略3：编辑器拒收 HTML 时退化为插入纯文本
        await page.keyboard.press(KMOD + '+A').catch(() => {});
        await page.keyboard.press('Delete').catch(() => {});
        await page.keyboard.insertText(htmlToText(payload)).catch(() => {});
        ok = await present();
      }
    }
  }
  if (ok) {
    // 防串校验：任何「摘要/summary」字段里出现正文开头，视为注入错误
    try {
      const leaked = await page.evaluate(h => {
        const els = [...document.querySelectorAll('textarea,input,[contenteditable="true"]')];
        return els.some(el => {
          const sig = [el.id, el.className, el.getAttribute('placeholder'), el.getAttribute('aria-label')].join(' ');
          if (!/摘要|sammary|summary|概述|简介|description/i.test(sig)) return false;
          const v = (el.value !== undefined ? el.value : el.innerText || '').replace(/\s+/g, '');
          return h && v.includes(h);
        });
      }, head).catch(() => false);
      if (leaked) { console.warn('[fill] 检测到正文写入摘要框，已中止自动填充'); return false; }
    } catch { /* 忽略校验异常 */ }
  }
  return ok;
}

// UEditor（CSDN 富文本、公众号）用实例 API 写正文并立即回读校验
async function ueFill(page, html, head, tail, probeLen) {
  try {
    return !!await page.evaluate((p) => {
      const U = window.UE;
      if (!U || typeof U.getEditor !== 'function') return false;
      let inst = null;
      try {
        const eds = U.getEditors ? U.getEditors() : null;
        if (eds) { const k = Object.keys(eds); if (k.length) inst = eds[k[0]]; }
      } catch { /* */ }
      if (!inst) { try { inst = U.getEditor('ueditor_0'); } catch { /* */ } }
      if (!inst || typeof inst.setContent !== 'function') return false;
      inst.setContent(p.html);
      const txt = String(inst.getContentTxt ? inst.getContentTxt() : '').replace(/\s+/g, '');
      if (p.head && !txt.includes(p.head)) return false;
      if (p.tail && !txt.includes(p.tail)) return false;
      return txt.length >= p.len * 0.5;
    }, { html, head, tail, len: probeLen });
  } catch { return false; }
}

// 发布结果等待：「发布中」就继续等，出现成功提示或跳转到后台页视为成功
async function waitForPublishSuccess(page, startUrl, timeoutMs = 20000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (page.isClosed && page.isClosed()) return { ok: false, how: 'closed' };
    let txt = '';
    try { txt = await page.evaluate(() => ((document.body && document.body.innerText) || '').slice(0, 4000)); } catch { /* 跨域瞬时失败，重试 */ }
    if (/发布中|正在发布|提交中|上传中/.test(txt)) { await page.waitForTimeout(800).catch(() => {}); continue; }
    if (/发布成功|已发布|发布完成|提交成功|投稿成功/.test(txt)) return { ok: true, how: 'success' };
    const url = page.url();
    if (url !== startUrl && /success|published|manage|list|detail|article|content|draft|\/p\/|\/post\//.test(url)) return { ok: true, how: 'jump' };
    await page.waitForTimeout(800).catch(() => {});
  }
  return { ok: false, how: 'timeout' };
}

// 发布前排版检查：富文本平台里不应残留 Markdown 符号、段落结构不能丢、图片要带进去。
// 返回 { level: 'ok' | 'warn' | 'bad', issues: [] }
async function checkEditorFormatting(page, platform, html) {
  const issues = [];
  if (!platform || platform.contentType !== 'richtext') return { level: 'ok', issues };
  const hit = await pickVisibleIn(page, [...(platform.contentSelectors || []), ...GENERIC_CONTENT], isTitleEl);
  if (!hit) return { level: 'warn', issues: ['排版检查：未找到编辑器，无法核对'] };
  const { loc } = hit;
  const info = await loc.evaluate(el => {
    const txt = (el.innerText || el.value || '').replace(/\r/g, '');
    const hasBlock = !!el.querySelector('p, h1, h2, h3, h4, h5, h6, ul, ol, blockquote, pre, table');
    const pre = el.querySelector('pre');
    const preTxt = pre ? pre.innerText : '';
    const codeTxt = Array.from(el.querySelectorAll('code')).map(c => c.innerText).join('\n');
    const ignore = preTxt + '\n' + codeTxt;
    const rest = txt.split('\n').filter(l => !ignore.includes(l)).join('\n');
    return {
      hasBlock, img: !!el.querySelector('img'),
      mdHead: /(^|\n)\s{0,3}#{1,6}\s+\S/.test(rest),
      mdBold: /\*\*[^*\n]+\*\*/.test(rest),
      mdImg: /!\[[^\]]*\]\(/.test(rest),
      mdLink: /\[[^\]\n]+\]\([^)]+\)/.test(rest),
      len: txt.replace(/\s+/g, '').length
    };
  }).catch(() => null);
  if (!info) return { level: 'warn', issues: ['排版检查：无法读取编辑器内容'] };
  const mdHits = Object.entries({ '标题#': info.mdHead, '加粗**': info.mdBold, '图片![]()': info.mdImg, '链接[]()': info.mdLink }).filter(([, v]) => v).map(([k]) => k);
  const hadImg = /<img/i.test(String(html || ''));
  if (mdHits.length) {
    // 残留 Markdown 符号 = 富文本没被正确接收，直接发出去会乱码
    issues.push('正文退化为纯文本并残留 Markdown 符号（' + mdHits.join('、') + '）');
    return { level: 'bad', issues, info };
  }
  if (!info.hasBlock && info.len > 60) issues.push('正文未生成段落结构，排版可能堆成一段');
  if (hadImg && !info.img) issues.push('正文中的图片没有带进编辑器（平台可能不支持粘贴图片，需手动补图）');
  return { level: issues.length ? 'warn' : 'ok', issues, info };
}

async function uploadCover(page, platform, coverPath) {
  const candidates = sel(platform, 'coverSelectors', [platform.coverInput || 'input[type="file"]']);
  for (const s of candidates) {
    try {
      // 文件输入框通常是隐藏的，setInputFiles 不需要它可见
      const loc = page.locator(s).first();
      if (await loc.count() > 0) { await loc.setInputFiles(coverPath); return true; }
    } catch { /* 尝试下一个候选 */ }
  }
  try {
    const hit = await pickVisibleIn(page, candidates);
    if (hit) { await hit.loc.setInputFiles(coverPath); return true; }
  } catch { /* 无图位就算了 */ }
  return false;
}

// 发布/确认按钮文案：平台专属优先，通用中文兜底，再补英文（海外平台）
const DEFAULT_PUBLISH_TEXTS = ['预览并发布', '发布文章', '发布作品', '发布视频', '发布笔记', '立即投稿', '发表', '发布', '提交', 'Publish', 'Post', 'Submit'];
const DEFAULT_CONFIRM_TEXTS = ['发布文章', '发布', '发表', '确认发布', '确定发布', '仍要发布', '继续发布', '确定', '确认', 'Publish', 'Confirm'];
// 在候选按钮里按文案找一个可见可点的（角色匹配 -> 精确文案 -> 模糊文案 -> div/span 假按钮）
async function tryClickButtonText(pageOrDlg, t) {
  try {
    const rb = pageOrDlg.getByRole('button', { name: t, exact: true }).first();
    if (await rb.count() > 0 && await rb.isVisible().catch(() => false)) {
      try { await rb.evaluate(el => el.click()); return t; }
      catch { try { await rb.click({ timeout: 4000, force: true }); return t; } catch { /* 继续其他策略 */ } }
    }
    const exact = pageOrDlg.locator(`button:text-is("${t}"), a:text-is("${t}")`).first();
    if (await exact.count() > 0 && await exact.isVisible().catch(() => false)) {
      await exact.click({ timeout: 5000 });
      return t;
    }
    const loc = pageOrDlg.locator(`button:has-text("${t}"):not(:has-text("设置")):not(:has-text("草稿")), .btn:has-text("${t}"):not(:has-text("设置")), a:has-text("${t}"):not(:has-text("设置"))`).first();
    if (await loc.count() > 0 && await loc.isVisible().catch(() => false)) {
      await loc.click({ timeout: 5000 });
      return t;
    }
    // 有些平台用 div/span 当按钮（如小红书「发布笔记」）
    const any = pageOrDlg.getByText(t, { exact: true });
    const n = await any.count();
    for (let i = 0; i < Math.min(n, 10); i++) {
      const el = any.nth(i);
      const box = await el.boundingBox().catch(() => null);
      if (!box || box.x < 0 || box.y < 0) continue;
      const clickable = await el.evaluate(e => {
        const s = String(e.className || '') + ' ' + String((e.parentElement && e.parentElement.className) || '');
        return /btn|publish|submit|button/i.test(s);
      }).catch(() => false);
      if (clickable) { await el.click({ timeout: 5000, force: true }); return t; }
    }
  } catch { /* 继续候选 */ }
  return null;
}
async function clickPublish(page, platform) {
  // 1) 平台专属选择器（最精确，不受文案改版影响）
  for (const s of sel(platform, 'publishSelectors', [])) {
    try {
      const loc = page.locator(s).first();
      if (await loc.count() > 0 && await loc.isVisible().catch(() => false)) {
        await loc.scrollIntoViewIfNeeded().catch(() => {});
        try { await loc.evaluate(el => el.click()); return s; }
        catch { try { await loc.click({ timeout: 4000, force: true }); return s; } catch { /* 继续 */ } }
      }
    } catch { /* 继续候选 */ }
  }
  // 2) 文案匹配：顺序很重要，先试更具体的文案，避免误点「发布设置」
  for (const t of [...publishTextsOf(platform), ...DEFAULT_PUBLISH_TEXTS]) {
    const hit = await tryClickButtonText(page, t);
    if (hit) return hit;
  }
  return null;
}
// 按钮可能在上传/渲染后才出现，重试等待
async function clickPublishRetry(page, timeoutMs = 15000, platform) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const t = await clickPublish(page, platform);
    if (t) return t;
    await page.waitForTimeout(1000).catch(() => {});
  }
  return null;
}
// 直接对按钮派发完整 pointer/mouse 事件（绕过浮层遮挡）
async function clickTextButton(page, text) {
  try {
    const rb = page.getByRole('button', { name: text, exact: true }).first();
    if (await rb.count() > 0 && await rb.isVisible().catch(() => false)) {
      await rb.scrollIntoViewIfNeeded().catch(() => {});
      await rb.evaluate(el => {
        const r = el.getBoundingClientRect();
        const opts = { bubbles: true, cancelable: true, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2, button: 0 };
        el.dispatchEvent(new PointerEvent('pointerdown', { ...opts, pointerId: 1, isPrimary: true }));
        el.dispatchEvent(new MouseEvent('mousedown', opts));
        el.dispatchEvent(new PointerEvent('pointerup', { ...opts, pointerId: 1, isPrimary: true }));
        el.dispatchEvent(new MouseEvent('mouseup', opts));
        el.dispatchEvent(new MouseEvent('click', opts));
      });
      return true;
    }
  } catch { /* 继续 */ }
  return false;
}
// 头条：先「预览」，再在预览态点「发布」
async function clickPreviewThenPublish(page) {
  if (!(await clickTextButton(page, '预览'))) return null;
  await page.waitForTimeout(2500);
  if (await clickTextButton(page, '发布')) return '预览→发布';
  return '预览';
}
// 发布后的二次确认弹窗（B站/CSDN 常见）
async function clickConfirm(page, platform) {
  const texts = [...((platform && platform.confirmTexts) || []), ...DEFAULT_CONFIRM_TEXTS];
  // 优先在可见弹窗内点（CSDN 的确认按钮也叫「发布文章」）
  const dialogs = page.locator('[role="dialog"]:visible, .el-dialog:visible, .modal:visible, .ant-modal:visible');
  const dn = await dialogs.count().catch(() => 0);
  if (dn > 0) {
    const dlg = dialogs.nth(dn - 1);
    for (const t of texts) {
      const hit = await tryClickButtonText(dlg, t);
      if (hit) return hit;
    }
  }
  for (const t of texts) {
    try {
      const rb = page.getByRole('button', { name: t, exact: true }).first();
      if (await rb.count() > 0 && await rb.isVisible().catch(() => false)) {
        try { await rb.evaluate(el => el.click()); return t; }
        catch { try { await rb.click({ timeout: 4000, force: true }); return t; } catch { /* 继续 */ } }
      }
      const loc = page.locator(`button:text-is("${t}"), .btn:text-is("${t}")`).first();
      if (await loc.count() > 0 && await loc.isVisible().catch(() => false)) {
        await loc.click({ timeout: 5000 });
        return t;
      }
    } catch { /* 继续 */ }
  }
  return null;
}

// ---------- 视频 ----------
// ---------- 媒体上传（视频 / 音频） ----------
async function uploadMedia(page, platform, mediaPath, kind = 'video') {
  // 候选选择器：平台指定的上传位 > 按媒体类型匹配 accept > 通用 file input
  const typeHint = kind === 'audio' ? 'audio' : 'video';
  const sels = platform.uploadInput
    ? [platform.uploadInput]
    : ['input[type="file"][accept~="' + typeHint + '"]', 'input[type="file"][accept*="' + typeHint + '"]', 'input[type="file"]'];
  for (const sel of sels) {
    try {
      const loc = page.locator(sel).first();
      if (await loc.count() > 0) { await loc.setInputFiles(mediaPath); return true; }
    } catch { /* 换下个选择器 */ }
    try {
      const hit = await pickVisibleIn(page, [sel]);
      if (hit) { await hit.loc.setInputFiles(mediaPath); return true; }
    } catch { /* 换下个选择器 */ }
  }
  return false;
}
async function uploadVideo(page, platform, videoPath) {
  return uploadMedia(page, platform, videoPath, 'video');
}

const GENERIC_DESC = [
  'textarea[placeholder*="描述"]', 'textarea[placeholder*="简介"]', 'textarea[placeholder*="文案"]',
  'textarea[placeholder*="说明"]', 'div[contenteditable="true"]', 'textarea'
];
async function fillDesc(page, platform, text) {
  const hit = await pickVisibleIn(page, [...(platform.descSelectors || []), ...GENERIC_DESC]);
  if (!hit) return false;
  const { loc } = hit;
  const tag = await loc.evaluate(el => el.tagName).catch(() => 'TEXTAREA');
  if (tag === 'TEXTAREA' || tag === 'INPUT') {
    await loc.evaluate((el, v) => {
      const proto = Object.getPrototypeOf(el);
      const setter = (Object.getOwnPropertyDescriptor(proto, 'value') || {}).set;
      if (setter) setter.call(el, v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }, text);
  } else {
    await loc.evaluate((el, v) => {
      el.focus();
      document.execCommand('selectAll', false);
      document.execCommand('delete', false);
      document.execCommand('insertText', false, v);
    }, text);
  }
  return true;
}
const GENERIC_TAGS = ['input[placeholder*="标签"]', 'input[placeholder*="话题"]', 'input[placeholder*="标签/话题"]'];
async function fillTags(page, platform, tags) {
  if (!tags) return false;
  const ad = adapterOf(platform);
  if (ad && typeof ad.fillTags === 'function') {
    const ok = await ad.fillTags(page, tags, adapterLog(platform)).catch(() => false);
    if (ok) return true;
    adapterLog(platform)('适配器标签注入未成功，回退通用逻辑');
  }
  const hit = await pickVisibleIn(page, sel(platform, 'tagSelectors', GENERIC_TAGS));
  if (!hit) return false;
  const { loc } = hit;
  await loc.fill(tags, { timeout: 4000 }).catch(async () => {
    await loc.evaluate((el, v) => { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); }, tags);
  });
  await page.keyboard.press('Enter').catch(() => {});
  return true;
}
 
 // 发布后阅后校验：打开发布/预览页正文，检查表格、代码块语言标注、图片 URL 是否完整。
 // 静默损坏（接口 200 但内容丢失）必须通过阅读回渲染页面才能发现。
 async function verifyPublishedContent(page, expectedHtml, platform) {
   const report = { ok: true, issues: [], tables: 0, codeBlocks: 0, images: 0 };
   try {
     const bodyHtml = await page.evaluate(() => document.body && document.body.innerHTML || '');
     if (!bodyHtml) { report.ok = false; report.issues.push('页面正文为空'); return report; }
     const tables = (bodyHtml.match(/<table[\s\S]*?<\/table>/gi) || []).length;
     const codeBlocks = (bodyHtml.match(/<pre[\s\S]*?<\/pre>/gi) || []).length;
     const imgs = (bodyHtml.match(/<img[^>]+src="([^"]+)"/gi) || []).length;
     report.tables = tables; report.codeBlocks = codeBlocks; report.images = imgs;
     const expectedTables = (expectedHtml.match(/<table[\s\S]*?<\/table>/gi) || []).length;
     const expectedCode = (expectedHtml.match(/<pre[\s\S]*?<\/pre>/gi) || []).length;
     const expectedImgs = (expectedHtml.match(/<img[^>]+src="([^"]+)"/gi) || []).length;
     if (expectedTables > 0 && tables === 0) { report.ok = false; report.issues.push('表格被吞（期望 ' + expectedTables + '，实测 0）'); }
     if (expectedCode > 0 && codeBlocks === 0) { report.ok = false; report.issues.push('代码块被吞（期望 ' + expectedCode + '，实测 0）'); }
     if (expectedImgs > 0 && imgs === 0) { report.ok = false; report.issues.push('图片被吞/未上传到图床（期望 ' + expectedImgs + '，实测 0）'); }
     const localOrData = (bodyHtml.match(/src="(?:\/materials\/|data:)/gi) || []).length;
     if (localOrData > 0) { report.ok = false; report.issues.push('存在本地路径或 base64 图片，未迁移到平台图床（' + localOrData + ' 处）'); }
   } catch (e) { report.ok = false; report.issues.push('阅后校验异常：' + e.message); }
   return report;
 }
 
 // 截图并抛出带截图路径的错误，禁止静默跳过
 async function failWithScreenshot(page, where, message) {
   let shot = null;
   try {
     const dir = 'tools/screenshots';
     const fs = require('fs');
     if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
     shot = path.join(dir, where + '-' + Date.now() + '.png');
     await page.screenshot({ path: shot, fullPage: true }).catch(() => {});
   } catch { /* */ }
   const err = new Error(message + (shot ? ' [截图 ' + shot + ']' : ''));
   err.screenshot = shot;
   throw err;
 }
 
 // 图片"本地 → 平台图床"：向编辑器发送真实图片文件剪贴板 + Ctrl+V，
 // 触发平台自身的图片上传流程（富文本编辑器通用）。本地路径/base64 不再直接留在正文里。
 async function pasteImageFile(page, loc, imagePath) {
   try {
     await loc.click({ timeout: 4000 }).catch(() => {});
     await loc.evaluate(el => el.focus()).catch(() => {});
     const buf = await fs.promises.readFile(imagePath);
     const ext = path.extname(imagePath).toLowerCase().replace('.', '');
     const mime = ext === 'jpg' ? 'image/jpeg' : (ext === 'png' ? 'image/png' : (ext === 'gif' ? 'image/gif' : 'application/octet-stream'));
     const b64 = buf.toString('base64');
     const ok = await page.evaluate(async ({ b64, mime }) => {
       try {
         const bin = atob(b64);
         const arr = new Uint8Array(bin.length);
         for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
         const blob = new Blob([arr], { type: mime });
         const item = new ClipboardItem({ [mime]: blob });
         await navigator.clipboard.write([item]);
         return true;
       } catch { return false; }
     }, { b64, mime });
     if (!ok) return false;
     await page.keyboard.press('Control+V').catch(() => {});
     await page.waitForTimeout(1000);
     return true;
   } catch { return false; }
 }

// 云平台（阿里/腾讯/华为）登录态在 Chromium 强杀（taskkill /F、窗口被 X 掉）时会丢失：
// cookie 只在优雅退出时落盘。把 storageState 显式存成 JSON，启动时回灌，解决「登陆后没有记忆」。
async function saveLoginState(ctx, accountId) {
  try {
    const st = await ctx.storageState();
    fs.writeFileSync(path.join(profileDir(accountId), 'state.json'), JSON.stringify(st), 'utf8');
    return true;
  } catch { return false; }
}
async function restoreLoginState(ctx, dir) {
  try {
    const f = path.join(dir, 'state.json');
    if (!fs.existsSync(f)) return;
    const st = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (Array.isArray(st.cookies) && st.cookies.length) await ctx.addCookies(st.cookies);
  } catch { /* 回灌失败不阻塞发布 */ }
}

module.exports = {
  launch, profileDir, clickIfAny, waitForPopup, pickVisible, closeCtx,
  pickVisibleIn, waitForEditor, pasteHtml,
  hasLoginCookies, looksLoggedIn, hitLoginWall, checkLoggedIn, pageHasLoginWall, inlineLocalImages,
  pageHasLoginEntry, pageHasUserChrome, onAuthPath, loginSuccessSelectorsOf,
  htmlToText, htmlToMd, mdToHtml, fillTitle, fillContent, uploadCover, clickPublish, clickPublishRetry, clickConfirm,
  clickTextButton, clickPreviewThenPublish,
 waitForPublishSuccess,
 checkEditorFormatting,
  verifyPublishedContent, failWithScreenshot, pasteImageFile,
  insertImagesAtMarkers: base.insertImagesAtMarkers,
  extractImages,
  saveLoginState,
  fixImageLinks: base.fixImageLinks,
  sanitizeMdImages,
  uploadVideo, uploadMedia, fillDesc, fillTags, GENERIC_DESC, GENERIC_TAGS,
  GENERIC_TITLE, GENERIC_CONTENT,
  adapterOf, adapterLog
};
