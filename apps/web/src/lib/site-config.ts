function envText(name: string, fallback: string) {
  const value = process.env[name]?.trim();
  return value || fallback;
}

/** Env files keep a value on one line, so a literal `\\n` in it marks a line break. */
function envLines(name: string, fallback: string) {
  return envText(name, fallback).replace(/\\n/g, "\n");
}

function envList(name: string, fallback: string[]) {
  const value = process.env[name]?.trim();
  if (!value) return fallback;

  return value
    .split("|")
    .map((item) => item.trim())
    .filter(Boolean);
}

export const siteConfig = {
  title: envText("SITE_TITLE", "Multi Master Video Blog"),
  description: envText(
    "SITE_DESCRIPTION",
    "自托管的影像博客：技术文章、可切换多个母版的视频，以及 SDR / HDR 相簿。",
  ),
  articleTocLabel: envText("SITE_ARTICLE_TOC_LABEL", "目录"),
  home: {
    summary: envText(
      "SITE_HOME_SUMMARY",
      "A cinema-grade media platform for articles, HLS video playback, HDR metadata, and seamless switching between SDR, HDR10, HLG, and Dolby Vision masters.",
    ),
    profileName: envText("SITE_HOME_PROFILE_NAME", "创作者"),
    profileRole: envText("SITE_HOME_PROFILE_ROLE", "影像 · 写作 · 网页"),
    profileBio: envLines(
      "SITE_HOME_PROFILE_BIO",
      "视频项目、技术笔记与网页影像实验的个人档案。",
    ),
    profileInitials: envText("SITE_HOME_PROFILE_INITIALS", "MM"),
    avatarUrl: envText("SITE_HOME_AVATAR_URL", ""),
    githubUrl: envText("SITE_GITHUB_URL", "https://github.com/RaSteaks"),
    bilibiliUrl: envText("SITE_BILIBILI_URL", "https://space.bilibili.com/"),
    collectionTitle: envText("SITE_HOME_COLLECTION_TITLE", "站内栏目"),
    collectionSummary: envText(
      "SITE_HOME_COLLECTION_SUMMARY",
      "视频、文章、相簿与本站说明。",
    ),
    // Labels match the header navigation, so a section keeps one name everywhere.
    collectionBlogLabel: envText("SITE_HOME_COLLECTION_BLOG_LABEL", "视频"),
    collectionPostLabel: envText("SITE_HOME_COLLECTION_POST_LABEL", "文章"),
    collectionAlbumLabel: envText(
      "SITE_HOME_COLLECTION_ALBUM_LABEL",
      "相簿",
    ),
    collectionAboutLabel: envText("SITE_HOME_COLLECTION_ABOUT_LABEL", "关于"),
    // Empty shows an arrow; a value set here replaces it.
    collectionAboutValue: envText("SITE_HOME_COLLECTION_ABOUT_VALUE", ""),
  },
  about: {
    title: envText("SITE_ABOUT_TITLE", "关于本站"),
    summary: envText(
      "SITE_ABOUT_SUMMARY",
      "一个自托管的影像博客，写给在意画面质量的创作者：发布文章、视频项目与相簿，并在浏览器里切换对比同一作品的多个母版。",
    ),
    whatTitle: envText("SITE_ABOUT_WHAT_TITLE", "这是什么"),
    whatBody: envText(
      "SITE_ABOUT_WHAT_BODY",
      "Multi Master Video Blog 运行在作者自己的服务器上，支持文章发布、HLS 自适应播放，以及在 SDR、HDR10、HLG 和杜比视界之间切换对比同一作品的不同母版。",
    ),
    techTitle: envText("SITE_ABOUT_TECH_TITLE", "技术栈"),
    techStack: envList("SITE_ABOUT_TECH_STACK", [
      "前端：Next.js 与 React",
      "内容管理：Directus CMS",
      "上传与转码：Node.js API 调用 FFmpeg",
      "浏览器播放：Shaka Player（HLS）",
      "反向代理：Nginx 提供 HTTPS",
    ]),
    contactTitle: envText("SITE_ABOUT_CONTACT_TITLE", "联系"),
    contactBody: envText(
      "SITE_ABOUT_CONTACT_BODY",
      "这是一个个人项目，欢迎通过首页的 GitHub 或哔哩哔哩联系我。",
    ),
  },
};
