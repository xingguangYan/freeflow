# 自由发 · Freeflow

### Multi-platform publishing tool for creators · Runs locally · Free & open source

**[中文文档](README_CN.md)** · English

> China mirror: [gitcode.com/qq_31988139/freeflow](https://gitcode.com/qq_31988139/freeflow)

![Windows](https://img.shields.io/badge/-Windows-0078D4?logo=windows)
![macOS](https://img.shields.io/badge/-macOS-000000?logo=apple)
![Android](https://img.shields.io/badge/-Android-3DDC84?logo=android)
![iOS](https://img.shields.io/badge/-iOS-000000?logo=apple)
![Node.js](https://img.shields.io/badge/-Node.js-339933?logo=nodedotjs)
![MIT](https://img.shields.io/badge/license-MIT-22C55E)

Freeflow drives **your own accounts** through browser automation. It cracks nothing, routes nothing through third-party servers, and keeps every login state, asset, and publish record on your own machine.

---

## Latest release: v1.9.9

**v1.9.9 highlights**

- **Rich-text garbling fixed at the root (the big one)**: published articles used to carry literal HTML tags or a wall of base64 letters. Root cause: the official editor APIs (TinyMCE `tinymce.activeEditor.setContent` / UEditor `UE.getEditor().setContent` / CKEditor `setData`) were probed **inside the editor iframe**, but those libraries live in the **parent page**, so every probe silently failed and the code fell back to plain-text insertion. Probing now runs in the parent scope first, falls back to the frame, then to a real `text/html` clipboard paste — verified against live TinyMCE / UEditor / CKEditor fixtures (`tools/test-garbled.js`, `tools/test-img-pipeline.js`)
- **Body images now really transfer**: a two-stage image pipeline — `extractImages` converts every `<img>` (local `/materials/`, remote `https://`, or base64 `data:`) into a real downloaded file plus a `[data-ffimg]` placeholder paragraph, then `insertImagesAtMarkers` pastes each file through the platform editor’s own upload channel. No base64 blob or local path ever reaches a platform draft again; images that the editor cannot accept stay as clearly marked placeholders with a warning
- **Data collection handles the login wall**: `stats.collect` now detects a login wall and waits for you to finish logging in (same DOM-state polling as publishing), then reloads and re-collects, instead of returning "not logged in" immediately. Data-center URLs updated (Juejin creator center, cnblogs admin, new cloud platforms)
- **Cloud platforms keep you logged in**: Aliyun / Tencent Cloud / Huawei Cloud no longer forget your login after the app exits. The login state is now captured with `storageState` right after login completes and re-injected on every browser launch, because Chromium only persists cookies on a graceful exit and a force-killed window lost them
- **New platform: 知识星球 (zsxq)** — 60 platforms in total

> Older release notes: [GitHub Releases](https://github.com/xingguangYan/freeflow/releases).

---

## Key features

- **Fully local**: no cloud backend; login states and content stay on your machine
- **Operates your own accounts**: publishes by automating each platform's own web editor; nothing is cracked
- **59 platforms**: 44 Chinese + 15 overseas (incl. Huawei Cloud / Tencent Cloud / Aliyun / 51CTO / OSChina / InfoQ developer blogs)
- **Built-in browser core**: no system Chrome required — unzip and run
- **Web edition**: any browser on the LAN can drive the desktop engine at `http://<desktop-IP>:8917/web`
- **Three-tier fallback**: platform selectors → generic heuristics → clipboard manual mode, always with an explicit failure message
- **Free & open source**: MIT license

---

## Platform coverage

- **Chinese article (30)**: WeChat Official Account, Toutiao, Baijiahao, Zhihu, Xiaohongshu, Bilibili Columns, Jianshu, CSDN, Weibo, Sohu, NetEase, Dayuhao, Yidian, Sina Kandian, Kuaichuan, Dongfang, Phoenix, Meipian, Autohome, CNBlogs, Juejin, SegmentFault, Baidu Tieba, Xueqiu, Douban, Huawei Cloud Dev, Tencent Cloud Dev, Aliyun Dev, 51CTO, OSChina, InfoQ
- **Chinese video (13)**: Douyin, Kuaishou, Bilibili Video, Xigua, Haokan, WeChat Channels, Zhihu Video, iQIYI, Penguin, Sohu Video, AcFun, Youku, Weibo Video
- **Overseas (15)**: Medium, Dev.to, LinkedIn, Reddit, Hashnode, Substack, Tumblr, Pinterest, X, Facebook, YouTube, TikTok, Vimeo, Dailymotion, Instagram

Per-platform entries, login requirements and verification status: [PLATFORM_MATRIX.md](PLATFORM_MATRIX.md).

---

## Download & install

### Windows

Get `freeflow-win64.zip` from [Releases](https://github.com/xingguangYan/freeflow/releases/latest), unzip and run `自由发\自由发.exe`. Portable, with the browser core bundled.

### macOS

- Apple Silicon: `freeflow-mac-arm64.zip` / `.dmg`
- Intel: `freeflow-mac-x64.zip` / `.dmg`

If macOS blocks the first launch: right-click the app → Open, or run `xattr -cr /Applications/自由发.app`.

### Android / iOS

- Android: `freeflow-android.apk`, allow unknown-source installs
- iOS: `freeflow-ios.ipa`, sign with Sideloadly / AltStore (free signing lasts 7 days)

The phone build is a "pocket editor + remote": join the same Wi-Fi and enter the desktop address (e.g. `192.168.1.10:8917`) in the status pill; accounts and publishing run on the desktop engine.

### Web edition (v1.9.7+)

The public website: **<https://xingguangyan.github.io/freeflow/>** — open it from any browser, no install needed. It works standalone (write, browser-local drafts, Markdown/HTML export); to publish, connect it to your running desktop engine with the bar at the top — `http://localhost:8917` on the same machine, `http://<desktop-IP>:8917` from another device on the LAN. Execution still happens on the desktop engine, so all login states stay on your machine.

China-hosted mirror (ModelScope Space): **<https://modelscope.cn/studios/xg346049806/freeflow>** — the same web UI served from ModelScope's free Gradio hosting (`modelspace/` in this repo); handy when GitHub Pages is slow to reach from mainland China.

Self-host note: with the desktop app running it's also served directly at `http://<desktop-IP>:8917/web` on your network.

### Run from source

```bash
git clone https://github.com/xingguangYan/freeflow.git
cd freeflow
npm install
npm run pack
```

Requires Node.js 20+.

---

## Quick start

1. **Log in**: Accounts tab → pick a platform → add account → scan the QR code
2. **Write**: Articles tab, choose article / video / audio, write in rich text or Markdown
3. **Publish**: tick target accounts → preview → publish now or schedule
4. **Semi-automatic platforms**: a few (e.g. WeChat Official Account) need the final click/QR confirm from you

---

## Data directory & upgrades

All user data (login states, cookies, drafts, assets, task history, configs) lives in the `data/` folder next to the app. Upgrading replaces program files only — **never delete `data/`**; the whole folder is portable.

---

## Business inquiries

- [xingguangyan0703@gmail.com](mailto:xingguangyan0703@gmail.com)
- [346049806@qq.com](mailto:346049806@qq.com)

Platform adapters, bug reports, custom development, teams and private deployments are all welcome by email.

---

## Legal & boundaries

- Only operate accounts you own or are authorized to operate
- Some platforms' terms of service restrict automation; you use this tool at your own risk
- No cracked code or authorization from any commercial software
- Assets and text remain the property of their authors

---

## License

MIT License · Copyright (c) 2025 xingguangYan
