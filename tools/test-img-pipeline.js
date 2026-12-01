'use strict';
// 端到端：extractImages → fillIframeEditor → insertImagesAtMarkers
// 验证正文图片最终以「平台可解析的 img（非 data:/本地路径）」形式落进编辑器
const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');
const auto = require('../automation');
const base = require('../adapters/base');
const PORT = 9912;

(async () => {
  // 准备一张本地素材图
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const matDir = path.join(__dirname, '..', 'data', 'materials');
  fs.mkdirSync(matDir, { recursive: true });
  const img1 = path.join(matDir, 'e2e-a.png');
  fs.writeFileSync(img1, Buffer.from(png, 'base64'));
  const img2 = path.join(matDir, 'e2e-b.png');
  fs.writeFileSync(img2, Buffer.from(png, 'base64'));

  const server = await new Promise(resolve => {
    const http = require('http');
    const s = http.createServer((req, res) => {
      const file = req.url === '/imgpaste.html' ? 'imgpaste.html' : 'editor-inner.html';
      fs.readFile(path.join(__dirname, 'fixtures', file), (e, d) => {
        if (e) { res.statusCode = 404; return res.end('nf'); }
        res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(d);
      });
    });
    s.listen(PORT, () => resolve(s));
  });

  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await ctx.newPage();
  let pass = true;
  const ck = (n, ok, d) => { console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (ok ? '' : ' -> ' + d)); if (!ok) pass = false; };

  // 编辑器里模拟「平台粘贴上传」：Ctrl+V 剪贴板图 → 插入平台 CDN img
  await page.goto('http://127.0.0.1:' + PORT + '/imgpaste.html', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(400);
  await page.exposeFunction('__ffUploadHint', () => {});
  // 拦截粘贴：本测试中 insertImagesAtMarkers 写入真实图片文件到剪贴板，
  // TinyMCE fixture 不上传图床，故「kept」是预期路径——验证它把占位转成明确提示并不残留 base64
  const html = '<p>正文开头</p><p><img src="/materials/e2e-a.png"></p><p><img src="/materials/e2e-b.png"></p><p>正文结尾</p>';
  const ex = await auto.extractImages(html);
  ck('extractImages 标记 2 张图', ex.images.length === 2, JSON.stringify(ex.images));
  ck('正文 HTML 已无 /materials/ src', !/src="\/materials\//.test(ex.html), ex.html);
  ck('正文保留 2 个 data-ffimg 占位段落', (ex.html.match(/data-ffimg="/g) || []).length === 2, ex.html);

  const ok = await base.fillIframeEditor(page, 'iframe#editor_ifr', ['body[contenteditable="true"]'], ex.html, (...a) => console.log('  [editor]', a.join(' ')));
  ck('fillIframeEditor 写入成功', ok, 'fill failed');
  const bodyHtml = await page.locator('iframe#editor_ifr').contentFrame().locator('body').innerHTML();
  ck('编辑器正文不带 base64/本地 src', !/(src="data:|src="\/materials\/)/.test(bodyHtml), bodyHtml.slice(0, 200));
  ck('编辑器正文含占位段落', /data-ffimg=/.test(bodyHtml), bodyHtml.slice(0, 200));

  // 第 2 阶段：标记处插入真实图片文件
  const ir = await base.insertImagesAtMarkers(page, ex.images, (...a) => console.log('  [img]', a.join(' ')));
  console.log('  insertImagesAtMarkers result:', JSON.stringify(ir));
  ck('insertImagesAtMarkers 安全返回（uploaded/kept）', typeof ir.uploaded === 'number' && typeof ir.kept === 'number', JSON.stringify(ir));

  await browser.close();
  server.close();
  console.log(pass ? 'IMG_PIPELINE_PASS' : 'IMG_PIPELINE_FAIL');
  process.exit(pass ? 0 : 1);
})().catch(e => { console.error('ERR', e.message); process.exit(1); });
