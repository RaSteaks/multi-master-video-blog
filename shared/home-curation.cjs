// A home slot references an existing public item. Never store a copy of its
// title, file or destination: withdrawing the item must withdraw the slot.
const HOME_LIMITS = { photos: 12, videos: 5, posts: 4, projects: 3 };
const HOME_MODES = ["auto", "manual", "mixed"];
const PROFILE_LIMITS = { intro: 300, work: 180, contact: 120, github: 300, bilibili: 300 };

function invalid(message) {
  throw Object.assign(new Error(message), { statusCode: 400 });
}

function validId(id) {
  return Number.isSafeInteger(id) && id > 0;
}

function readHomeCuration(input, strict = false) {
  // PATCH replaces the complete curation. Reject a truncated editor payload
  // instead of silently clearing summaries or the author's biography.
  if (strict && [input?.summaries, input?.profile].some(value => !value || typeof value !== "object" || Array.isArray(value))) {
    invalid("策展设置不完整，请重新加载后再保存。");
  }
  const result = {};
  for (const [key, limit] of Object.entries(HOME_LIMITS)) {
    const group = input?.[key];
    const mode = HOME_MODES.includes(group?.mode) ? group.mode : "auto";
    const raw = Array.isArray(group?.ids) ? group.ids : [];
    const ids = [...new Set(raw.filter(validId))].slice(0, limit);
    if (strict && (mode !== group?.mode || !Array.isArray(group?.ids) || ids.length !== raw.length)) {
      invalid("策展模式、数量或作品编号无效，请检查选片。");
    }
    result[key] = { mode, ids };
  }
  const summaries = {};
  for (const [key, value] of Object.entries(input?.summaries ?? {})) {
    if (!result.posts.ids.some(id => String(id) === key) || typeof value !== "string" || value.length > 180) {
      if (strict) invalid("摘要仅用于已选文章，每篇最多 180 字。");
      continue;
    }
    if (value.trim()) summaries[key] = value.trim();
  }
  const profile = {};
  for (const [key, limit] of Object.entries(PROFILE_LIMITS)) {
    const value = input?.profile?.[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || value.length > limit) {
      if (strict) invalid("简介或联系方式过长，请检查后重试。");
      continue;
    }
    const text = value.trim();
    if (!text) continue;
    if (key === "github" || key === "bilibili") {
      let url;
      try { url = new URL(text); } catch { /* Handle invalid and unsafe links identically. */ }
      if (url?.protocol !== "https:" || url.username || url.password) {
        if (strict) invalid("联系方式请填写有效的 HTTPS 链接。");
        continue;
      }
    }
    profile[key] = text;
  }
  return { ...result, summaries, profile };
}

// Both lists must already be filtered for publication by the content owner.
// Manual slots deliberately stay empty when a work is no longer available.
function homeSelection(section, rule, choices, automatic) {
  const byId = new Map(choices.map(item => [item.id, item]));
  const pinned = rule.mode === "auto" ? [] : rule.ids.flatMap(id => byId.has(id) ? [byId.get(id)] : []);
  const used = new Set(pinned.map(item => item.id));
  const fill = rule.mode === "manual" ? [] : automatic.filter(item => !used.has(item.id));
  return [...pinned, ...fill].slice(0, HOME_LIMITS[section]);
}

module.exports = { HOME_LIMITS, HOME_MODES, PROFILE_LIMITS, readHomeCuration, homeSelection };
