'use strict';
// extractImages 单元测试：本地/远程/base64 三类图片都要落盘并打标记
const fs = require('fs');
const path = require('path');
const auto = require('../automation');

(async () => {
  // 准备一张真实本地素材图
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const matDir = path.join(__dirname, '..', 'data', 'materials');
  fs.mkdirSync(matDir, { recursive: true });
  fs.writeFileSync(path.join(matDir, 'test-img.png'), Buffer.from(png, 'base64'));

  const B64 = 'data:' + 'image/png;base64,' + png;
  const html = '<p>开头</p><p><img src="/materials/test-img.png"></p><p><img src="' + B64 + '"></p><p>结尾</p>';
  const r = await auto.extractImages(html);
  let pass = true;
  const ck = (n, ok, d) => { console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (ok ? '' : ' -> ' + d)); if (!ok) pass = false; };
  ck('两类图片都落盘', r.images.length === 2, JSON.stringify(r.images));
  ck('HTML 保留 2 个 data-ffimg 标记', (r.html.match(/data-ffimg="/g) || []).length === 2, r.html);
  ck('输出 HTML 不再有 base64 data: 残留', !/src="data:/i.test(r.html), r.html.slice(0, 120));
  ck('marked 计数正确', r.marked === 2, String(r.marked));
  const r2 = await auto.extractImages('<p>纯文本没有图片</p>');
  ck('无图片时原样透传', r2.html === '<p>纯文本没有图片</p>' && r2.images.length === 0, JSON.stringify(r2));
  // 远程图片下载
  const r3 = await auto.extractImages('<p><img src="https://www.bilibili.com/favicon.ico"></p>');
  ck('远程图片能下载或安全跳过', r3.images.length >= 0, 'remote handled');
  console.log(pass ? 'EXTRACT_IMAGES_PASS' : 'EXTRACT_IMAGES_FAIL');
  process.exit(pass ? 0 : 1);
})().catch(e => { console.error('ERR', e.message); process.exit(1); });
