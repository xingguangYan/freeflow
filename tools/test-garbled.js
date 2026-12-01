'use strict';
// 乱码回归测试（真实浏览器）：用本地 fixture 页模拟 TinyMCE / UEditor / CKEditor，
// 验证 fillIframeEditor 是否把 HTML 语义化写入（表格/段落被解析），而非把标签当文本插入。
const { chromium } = require('playwright');
const path = require('path');
const base = require('../adapters/base');
const PORT = 9911;

const HTML = '<p>第一段正文</p><h2>小标题</h2><table><tr><td>单元格</td></tr></table><p><img src="/materials/x.png"></p>';
const PROBE_TEXT = '第一段正文'; // textOfHtml 的探测头

async function main() {
  const server = await new Promise((resolve) => {
    const http = require('http');
    const s = http.createServer((req, res) => {
      const file = { '/': 'tinymce.html', '/ueditor.html': 'ueditor.html', '/ckeditor.html': 'ckeditor.html' }[req.url] || 'editor-inner.html';
      require('fs').readFile(path.join(__dirname, 'fixtures', file), (e, d) => {
        if (e) { res.statusCode = 404; return res.end('nf'); }
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(d);
      });
    });
    s.listen(PORT, () => resolve(s));
  });
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  let pass = true;
  const check = (name, ok, detail) => { console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok ? '' : '  -> ' + detail)); if (!ok) pass = false; };

  // 1) TinyMCE（博客园）：策略A 必须命中 page 作用域的 window.tinymce
  await page.goto('http://127.0.0.1:' + PORT + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(500);
  const logs1 = [];
  const ok1 = await base.fillIframeEditor(page, 'iframe#editor_ifr', ['body#tinymce', 'body[contenteditable="true"]'], HTML, (...a) => logs1.push(a.join(' ')));
  check('TinyMCE 策略A写入成功', ok1, logs1.join(' | '));
  const tinyBody = await page.locator('iframe#editor_ifr').contentFrame().locator('body').innerHTML();
  check('TinyMCE 内容被解析（含 <p> 与 <table>，而非字面标签）', tinyBody.includes('<p>') && tinyBody.includes('<table>'), JSON.stringify(tinyBody).slice(0, 200));
  check('TinyMymce 未出现乱码（正文里没有可见的 < 标签文本）', !(await page.locator('iframe#editor_ifr').contentFrame().locator('body').innerText()).includes('<p>'), '正文里出现了字面 <p>');
  check('TinyMCE 走官方API（日志含 tinymce）', logs1.some(l => /tinymce/.test(l)), logs1.join(' | '));

  // 2) UEditor（百家号）：策略A 必须命中 page 作用域的 window.UE
  await page.goto('http://127.0.0.1:' + PORT + '/ueditor.html', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(500);
  const logs2 = [];
  const ok2 = await base.fillIframeEditor(page, 'iframe#ueditor_0', ['body', 'body[contenteditable="true"]'], HTML, (...a) => logs2.push(a.join(' ')));
  check('UEditor 策略A写入成功', ok2, logs2.join(' | '));
  const ueBody = await page.locator('iframe#ueditor_0').contentFrame().locator('body').innerHTML();
  check('UEditor 内容被解析（含 <table>）', ueBody.includes('<table>') && ueBody.includes('<p>'), JSON.stringify(ueBody).slice(0, 200));
  check('UEditor 走官方API（日志含 ueditor）', logs2.some(l => /ueditor/.test(l)), logs2.join(' | '));

  // 3) CKEditor（CSDN）：策略A 必须命中 page 作用域的 window.CKEDITOR
  await page.goto('http://127.0.0.1:' + PORT + '/ckeditor.html', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(500);
  const logs3 = [];
  const ok3 = await base.fillIframeEditor(page, 'iframe#cke_wysiwyg_frame', ['body', 'body[contenteditable="true"]'], HTML, (...a) => logs3.push(a.join(' ')));
  check('CKEditor 策略A写入成功', ok3, logs3.join(' | '));
  const ckeBody = await page.locator('iframe#cke_wysiwyg_frame').contentFrame().locator('body').innerHTML();
  check('CKEditor 内容被解析（含 <table>）', ckeBody.includes('<table>') && ckeBody.includes('<p>'), JSON.stringify(ckeBody).slice(0, 200));
  check('CKEditor 走官方API（日志含 ckeditor）', logs3.some(l => /ckeditor/.test(l)), logs3.join(' | '));

  await browser.close();
  server.close();
  console.log(pass ? 'GARBLED_FIX_PASS' : 'GARBLED_FIX_FAIL');
  process.exit(pass ? 0 : 1);
}
main().catch(e => { console.error('test crashed:', e.message); process.exit(1); });
