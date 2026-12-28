"use client";

import { useState } from "react";
import { UploadVideoForm } from "@/components/UploadVideoForm";

export type Lang = "en" | "zh";
export type VideoFormMode = "new" | "append" | "edit";

const pageText = {
  en: {
    title: "Upload Video", edit: "Edit video", append: "Add a version",
    summary:
      "Upload a file, add a Bilibili link or edit an existing video.",
  },
  zh: {
    title: "上传视频", edit: "编辑视频", append: "添加播放版本",
    summary: "上传视频母版、添加 Bilibili 链接，或编辑已有作品和播放版本。",
  },
};

export function UploadPageClient({ initialProjectId, initialSessionId, initialEdit }: { initialProjectId?: string; initialSessionId?: string; initialEdit: boolean }) {
  // Preserve the target across locale changes; the form loads its current CMS details.
  const [lang, setLang] = useState<Lang>("zh");
  const text = pageText[lang];
  const startMode = initialProjectId ? "append" : "new";
  const [mode, setMode] = useState<VideoFormMode>(initialEdit ? "edit" : startMode);

  return (
    <main className="shell page-stack upload-page" data-video-mode={mode}>
      <div className="upload-page-intro">
        <header className="page-header upload-page-header">
          <h1>{mode === "new" ? text.title : text[mode]}</h1>
          <p className="summary">{text.summary}</p>
        </header>

        <div className="lang-switcher" role="group" aria-label="Language / 语言">
          <button
            className={lang === "zh" ? "active" : ""}
            onClick={() => setLang("zh")}
            aria-pressed={lang === "zh"}
          >
            中文
          </button>
          <button
            className={lang === "en" ? "active" : ""}
            onClick={() => setLang("en")}
            aria-pressed={lang === "en"}
          >
            English
          </button>
        </div>
      </div>

      <UploadVideoForm projectMode={mode} onMode={setMode} lang={lang}
        initialProjectId={initialProjectId} initialSessionId={initialSessionId} initialEdit={initialEdit} />
    </main>
  );
}
