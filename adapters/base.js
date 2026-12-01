'use strict';
// 适配器公共能力：分步日志、iframe 查找、弹窗处理、发布前检查
const fs = require('fs');
const path = require('path');
function logger(id) {
  return (...args) => console.log('[adapter:' + id + ']', ...args);
}
function uniq(arr) { return [...new Set((arr || []).filter(Boolean))]; }
// 在主文档和所有 iframe 中查找第一个可见元素
async function findInFrames(page, selectors, skip) {
  const scopes = [page];
  try { for (const f of page.frames()) if (f !== page.mainFrame()) scopes.push(f); } catch { /* */ }
  for (const scope of scopes) {
    for (const s of selectors) {
      try {
        const loc = scope.locator(s).first();
        if (await loc.count() && await loc.isVisible().catch(() => false)) {
          if (skip && await skip(loc)) continue;
          return { scope, loc, selector: s };
        }
      } catch { /* 跨域 iframe */ }
    }
  }
  return null;
}
// 点击文案按钮（弹窗/声明/确认）
async function clickByTexts(page, texts, log) {
  for (const t of texts || []) {
    try {
      const loc = page.locator('button:has-text("' + t + '"), [role="button"]:has-text("' + t + '")').first();
      if (await loc.count() && await loc.isVisible().catch(() => false)) {
        await loc.click({ timeout: 3000 }).catch(() => {});
        if (log) log('点击弹窗按钮：' + t);
        return true;
      }
    } catch { /* 继续 */ }
  }
  return false;
}
// 默认发布前检查：标题与正文是否已有内容；封面是否必需由适配器声明
async function defaultPreflight(page, adapter, log, ctx) {
  const issues = [];
  const title = await findInFrames(page, adapter.titleSelectors || [], null);
  if (title) {
    const v = await title.loc.evaluate(el => (el.value !== undefined ? el.value : el.innerText || '').trim()).catch(() => '');
    if (!v) issues.push('标题为空');
    else if (log) log('发布前检查：标题已填写');
  } else issues.push('未找到标题框');
  // iframe 元素本身没有文本：正文必须进 frame 内查，或直接复用填充阶段的校验结果
  let bodyOk = !!(ctx && ctx.filledContent);
  if (bodyOk) { if (log) log('发布前检查：正文已由填充阶段验证'); }
  else {
    const scopes = [page];
    try { for (const f of page.frames()) if (f !== page.mainFrame()) scopes.push(f); } catch { /* */ }
    for (const scope of scopes) {
      try {
        const body = await scope.locator(adapter.contentSelectors && adapter.contentSelectors.length ? adapter.contentSelectors.join(',') : '[contenteditable="true"]').first();
        if (await body.count()) {
          const v = await body.evaluate(el => (el.value !== undefined ? el.value : el.innerText || '').trim()).catch(() => '');
          if (v) { bodyOk = true; break; }
        }
        const cm = scope.locator('.CodeMirror-code, .cm-content').first();
        if (await cm.count() && (await cm.innerText().catch(() => '')).trim()) { bodyOk = true; break; }
      } catch { /* 跨域 frame */ }
    }
    if (!bodyOk) issues.push('正文为空');
    else if (log) log('发布前检查：正文已填写（frame 扫描）');
  }
  if (adapter.requiredCover) {
    const cover = await findInFrames(page, adapter.coverSelectors || [], null);
    if (!cover) issues.push('未找到封面上传控件');
  }
  return { ok: issues.length === 0, issues };
}
module.exports = { logger, uniq, findInFrames, clickByTexts, defaultPreflight };

// 聚焦可编辑元素并整体替换文本（Lexical / CodeMirror / contenteditable 通用）
async function replaceText(page, loc, text, log) {
  try {
    await loc.click({ timeout: 4000 }).catch(() => {});
    await loc.evaluate(el => { el.focus(); }).catch(() => {});
    await page.keyboard.press('Control+A').catch(() => {});
    await page.keyboard.press('Delete').catch(() => {});
    await page.keyboard.insertText(text).catch(() => {});
    await page.waitForTimeout(400);
    if (log) log('已注入文本（' + text.length + ' 字）');
    const got = await loc.evaluate(el => (el.value !== undefined ? el.value : el.innerText || '')).catch(() => '');
    return got.replace(/\s+/g, '').includes(text.replace(/\s+/g, '').slice(0, 30));
  } catch { return false; }
}
// iframe 内富文本注入：先定位 iframe 的 contentFrame，再找内部 body
async function fillIframeEditor(page, iframeSelector, innerSelectors, html, log) {
  const iframe = page.locator(iframeSelector).first();
  if (!(await iframe.count().catch(() => 0))) { if (log) log('未找到 iframe: ' + iframeSelector); return false; }
  let frame = null;
  try { frame = await iframe.contentFrame(); } catch { frame = null; }
  if (!frame) { if (log) log('无法进入 iframe: ' + iframeSelector); return false; }
  const probe = textOfHtml(html);
  const head = probe.slice(0, 24);
  // 策略A：编辑器官方 API（TinyMCE / UEditor / CKEditor）——语义化写入，
  // 段落/表格/代码块/列表被正确解析，不会把 HTML 标签当字面文本（乱码根因就是 insertText(html)）。
  // 关键点：tinymce / UE / CKEDITOR 库对象挂在「父页面」而不是编辑器 iframe 里，
  // 必须先在 page 作用域探测，再在 frame 作用域兜底，否则策略 A 永远不生效。
  const probeEditorApi = (p) => {
    const txtOf = (h) => String(h || '').replace(/<[^>]+>/g, '').replace(/&nbsp;/gi, ' ').replace(/\s+/g, '');
    const okProbe = (t) => { const s = txtOf(t); return p.head ? s.includes(p.head) : s.length >= p.len * 0.5; };
    // TinyMCE（博客园等）
    try {
      if (window.tinymce && window.tinymce.activeEditor && typeof window.tinymce.activeEditor.setContent === 'function') {
        window.tinymce.activeEditor.setContent(p.html);
        if (okProbe(window.tinymce.activeEditor.getContent())) return 'tinymce';
      }
    } catch { /* */ }
    // UEditor（百家号 / CSDN / 公众号）
    try {
      const U = window.UE;
      if (U && typeof U.getEditor === 'function') {
        let inst = null;
        try { const eds = U.getEditors ? U.getEditors() : null; if (eds) { const kk = Object.keys(eds); if (kk.length) inst = eds[kk[0]]; } } catch { /* */ }
        if (!inst) { try { inst = U.getEditor('ueditor_0'); } catch { /* */ } }
        if (inst && typeof inst.setContent === 'function') {
          inst.setContent(p.html);
          if (okProbe(inst.getContent ? inst.getContent() : '')) return 'ueditor';
        }
      }
    } catch { /* */ }
    // CKEditor 4
    try {
      if (window.CKEDITOR && window.CKEDITOR.instances) {
        const kk = Object.keys(window.CKEDITOR.instances);
        if (kk.length) {
          const ed = window.CKEDITOR.instances[kk[0 ]];
          if (ed && typeof ed.setData === 'function') { ed.setData(p.html); if (okProbe(ed.getData ? ed.getData() : '')) return 'ckeditor'; }
        }
      }
    } catch { /* */ }
    return null;
  };
  try {
    let how = await page.evaluate(probeEditorApi, { html, head, len: probe.length }).catch(() => null);
    if (!how) how = await frame.evaluate(probeEditorApi, { html, head, len: probe.length }).catch(() => null);
    if (how) { if (log) log('官方编辑器 API 注入成功：' + how); return true; }
    if (log) log('官方 API 不可用或校验未过，降级剪贴板粘贴');
  } catch { /* 跨域/瞬时失败 */ }
  // 策略B：剪贴板真实粘贴 text/html（insertText 是纯文本，HTML 标签会被当字面量插入——乱码）
  for (const s of innerSelectors) {
    const loc = frame.locator(s).first();
    if (!(await loc.count().catch(() => 0))) continue;
    const ok = await pasteRichInFrame(page, frame, loc, html, probe, log);
    if (ok) { if (log) log('iframe 剪贴板粘贴成功: ' + iframeSelector + ' -> ' + s); return true; }
  }
  // 策略C：直接 innerHTML 赋值并派发 input 事件（兜底）
  for (const s of innerSelectors) {
    const loc = frame.locator(s).first();
    if (!(await loc.count().catch(() => 0))) continue;
    try {
      await loc.evaluate((el, h) => { el.innerHTML = h; el.dispatchEvent(new Event('input', { bubbles: true })); }, html).catch(() => {});
      await page.waitForTimeout(400);
      const got = await frame.evaluate(() => (document.body && document.body.innerText || '').replace(/\s+/g, '')).catch(() => '');
      if (head && got.includes(head)) { if (log) log('iframe innerHTML 注入成功: ' + s); return true; }
    } catch { /* */ }
  }
  if (log) log('iframe 富文本注入全部失败（已尝试 官方API/剪贴板/innerHTML）');
  return false;
}
module.exports.fillIframeEditor = fillIframeEditor;

// 把 HTML 压成纯文本探测串（去标签/实体/空白），用于填充后校验是否真的写进去
function textOfHtml(html) {
  return String(html || '').replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/\s+/g, '').trim();
}
module.exports.textOfHtml = textOfHtml;

// 在 iframe 内做剪贴板富文本粘贴：聚焦 → 全选清空 → 写 text/html 到剪贴板 → Ctrl+V
async function pasteRichInFrame(page, frame, loc, html, probe, log) {
  try {
    await loc.click({ timeout: 4000 }).catch(() => {});
    await loc.evaluate(el => { el.focus(); }).catch(() => {});
    await page.keyboard.press('Control+A').catch(() => {});
    await page.keyboard.press('Delete').catch(() => {});
    const okClip = await page.evaluate(async ({ html, text }) => {
      try {
        const item = new ClipboardItem({
          'text/html': new Blob([html], { type: 'text/html' }),
          'text/plain': new Blob([text], { type: 'text/plain' })
        });
        await navigator.clipboard.write([item]);
        return true;
      } catch { return false; }
    }, { html, text: probe });
    if (!okClip) { if (log) log('iframe 内写剪贴板失败'); return false; }
    await page.keyboard.press('Control+V').catch(() => {});
    await page.waitForTimeout(900);
    const got = await frame.evaluate(() => (document.body && document.body.innerText || '').replace(/\s+/g, '')).catch(() => '');
    return !!(probe && got.includes(probe.slice(0, 20)));
  } catch { return false; }
}
module.exports.pasteRichInFrame = pasteRichInFrame;

// 正文图片落位：在 [data-ffimg] 占位段落处，把本地图片通过平台编辑器自己的粘贴上传通道插进去。
// 绝不用 base64/data:（那是「一串字母乱码」的根因），也不留本地 /materials/ 路径（平台侧必裂图）。
async function insertImagesAtMarkers(page, images, log) {
  const out = { uploaded: 0, kept: 0 };
  if (!images || !images.length) return out;
  const scopes = [page];
  try { for (const f of page.frames()) if (f !== page.mainFrame()) scopes.push(f); } catch { /* */ }
  for (const scope of scopes) {
    let markers = [];
    try { markers = await scope.$$('[data-ffimg]'); } catch { /* 跨域 frame */ }
    for (const m of markers) {
      let idx = -1;
      try { idx = parseInt(String(await m.getAttribute('data-ffimg')), 10); } catch { /* */ }
      const img = Number.isInteger(idx) ? images[idx] : null;
      if (!img) continue;
      try {
        await m.scrollIntoViewIfNeeded().catch(() => {});
        await m.click({ timeout: 4000 }).catch(() => {});
        const buf = await fs.promises.readFile(img);
        const ext = path.extname(img).toLowerCase().replace('.', '');
        const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : (ext === 'png' ? 'image/png' : (ext === 'gif' ? 'image/gif' : (ext === 'webp' ? 'image/webp' : 'image/png')));
        const b64 = buf.toString('base64');
        const wrote = await page.evaluate(async ({ b64, mime }) => {
          try {
            const bin = atob(b64);
            const arr = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
            const blob = new Blob([arr], { type: mime });
            const item = new ClipboardItem({ [mime]: blob });
            await navigator.clipboard.write([item]);
            return true;
          } catch { return false; }
        }, { b64, mime }).catch(() => false);
        if (!wrote) { out.kept++; if (log) log('图片写剪贴板失败，保留占位：' + path.basename(img)); continue; }
        await page.keyboard.press('Control+V').catch(() => {});
        await page.waitForTimeout(1600); // 给平台上传留时间
        // 只有 frame 里确实新增了平台可解析的 img（src 非 data:/本地），才移除占位
        const placed = await scope.evaluate(() => {
          const imgs = [...document.querySelectorAll('img')];
          return imgs.filter(i => !/^(data:|\/materials\/|file:)/i.test(String(i.getAttribute('src') || ''))).length;
        }).catch(() => 0);
        if (placed > 0) {
          await m.evaluate(el => { try { el.remove(); } catch { /* */ } }).catch(() => {});
          out.uploaded++;
          if (log) log('图片已通过编辑器上传并插入：' + path.basename(img));
        } else { out.kept++; if (log) log('编辑器未接管粘贴图片，保留占位：' + path.basename(img)); }
      } catch { out.kept++; /* 单张失败不影响其它 */ }
    }
  }
  return out;
}
module.exports.insertImagesAtMarkers = insertImagesAtMarkers;

// 富文本粘贴：把 HTML 放进剪贴板后在目标编辑器内 Ctrl+V（CKEditor/TinyMCE/UEditor 都认）
async function pasteRich(page, loc, html, text, log) {
  try {
    await loc.click({ timeout: 4000 }).catch(() => {});
    await loc.evaluate(el => el.focus()).catch(() => {});
    await page.keyboard.press('Control+A').catch(() => {});
    await page.keyboard.press('Delete').catch(() => {});
    const okClip = await page.evaluate(async ({ html, text }) => {
      try {
        const item = new ClipboardItem({
          'text/html': new Blob([html], { type: 'text/html' }),
          'text/plain': new Blob([text], { type: 'text/plain' })
        });
        await navigator.clipboard.write([item]);
        return true;
      } catch { return false; }
    }, { html, text });
    if (!okClip) return false;
    await page.keyboard.press('Control+V').catch(() => {});
    await page.waitForTimeout(800);
    const got = await loc.evaluate(el => (el.innerText || el.value || '').replace(/\s+/g, '')).catch(() => '');
    const probe = String(text || '').replace(/\s+/g, '').slice(0, 24);
    if (log) log('富文本粘贴' + (got.includes(probe) ? '成功' : '后校验未通过'));
    return got.includes(probe);
  } catch { return false; }
}
module.exports.pasteRich = pasteRich;
 
 // CDP 剪贴板真实粘贴：把 HTML/纯文本写入剪贴板，再向目标元素发送 Ctrl+V，
 // 让 Monaco / CodeMirror6 等编辑器把它当作用户粘贴（element.value 对它们无效）。
 async function pasteClipboardHtml(page, loc, html, text, log) {
   try {
     await loc.click({ timeout: 4000 }).catch(() => {});
     await loc.evaluate(el => el.focus()).catch(() => {});
     await page.keyboard.press('Control+A').catch(() => {});
     await page.keyboard.press('Delete').catch(() => {});
     const okClip = await page.evaluate(async ({ html, text }) => {
       try {
         const item = new ClipboardItem({
           'text/html': new Blob([html], { type: 'text/html' }),
           'text/plain': new Blob([text || ''], { type: 'text/plain' })
         });
         await navigator.clipboard.write([item]);
         return true;
       } catch { return false; }
     }, { html, text });
     if (!okClip) { if (log) log('写入剪贴板失败'); return false; }
     await page.keyboard.press('Control+V').catch(() => {});
     await page.waitForTimeout(800);
     const got = await loc.evaluate(el => (el.innerText || el.value || '').replace(/\s+/g, '')).catch(() => '');
     const probe = String(text || '').replace(/\s+/g, '').slice(0, 24);
     if (log) log('CDP 剪贴板粘贴' + (got.includes(probe) ? '成功' : '后校验未通过'));
     return got.includes(probe);
   } catch { return false; }
 }
 module.exports.pasteClipboardHtml = pasteClipboardHtml;
 
 // 加载平台选择器 JSON 配置（platforms/<id>.json），缺失则回退空对象；
 // 平台改版时只需改 JSON，无需动业务逻辑。
 const CONFIG_DIR = path.join(__dirname, '..', 'platforms');
 const configCache = new Map();
 function loadPlatformConfig(id) {
   if (!id) return {};
   if (configCache.has(id)) return configCache.get(id);
   let cfg = {};
   try {
     const p = path.join(CONFIG_DIR, id + '.json');
     if (fs.existsSync(p)) cfg = JSON.parse(fs.readFileSync(p, 'utf8'));
   } catch { /* 平台无 JSON 配置，使用适配器内置选择器 */ }
   configCache.set(id, cfg);
   return cfg;
 }
 module.exports.loadPlatformConfig = loadPlatformConfig;

// 填充后图片链路修复：扫描主文档与全部 iframe 中的 <img>，
// 凡 src/data-src 仍是本地路径（/materials/、file:）或 data: URI 的，一律替换为占位文字——
// 这类图片在平台侧永远无法解析，发布后只会裂图或变成一串 base64 字母（乱码）。
// 已被平台上传成功的图片 src 已是平台 CDN 地址，不受影响。
async function fixImageLinks(page) {
  const report = { fixed: 0, skipped: 0 };
  const scopes = [page];
  try { for (const f of page.frames()) if (f !== page.mainFrame()) scopes.push(f); } catch { /* */ }
  const badSrc = s => /^(data:|\/materials\/|file:)/i.test(String(s || ''));
  for (const scope of scopes) {
    try {
      const imgs = await scope.$$('img');
      for (const el of imgs) {
        let src = '', dataSrc = '';
        try { src = await el.getAttribute('src') || ''; } catch { /* */ }
        try { dataSrc = await el.getAttribute('data-src') || ''; } catch { /* */ }
        if (badSrc(src) || (!src && badSrc(dataSrc))) {
          await el.evaluate(node => {
            try {
              const ph = document.createTextNode('「图片占位符」');
              if (node.parentElement) node.parentElement.replaceChild(ph, node);
              else node.remove();
            } catch { /* */ }
          }).catch(() => {});
          report.fixed++;
        } else { report.skipped++; }
      }
    } catch { /* 跨域 frame 不可读，跳过 */ }
  }
  return report;
}
module.exports.fixImageLinks = fixImageLinks;
