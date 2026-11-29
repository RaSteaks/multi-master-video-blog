---
title: 关于本站
summary: 一个自托管的影像博客：发布文章、视频项目与相簿，并在浏览器里切换对比同一作品的多个母版。
note: 复制为 content/about.md 后再编辑；about.md 不提交到 Git。frontmatter 里的 note 不会显示在页面上。
---

## 这是什么

Multi Master Video Blog 运行在作者自己的服务器上，支持文章发布、HLS 自适应播放，以及在 SDR、HDR10、HLG 和杜比视界之间切换对比同一作品的不同母版。

## 技术栈

- 前端：Next.js 与 React
- 内容管理：Directus CMS
- 上传与转码：Node.js API 调用 FFmpeg
- 浏览器播放：Shaka Player（HLS）
- 反向代理：Nginx 提供 HTTPS

## 联系

这是一个个人项目，欢迎通过首页的 GitHub 或哔哩哔哩联系我。
