"use client";

import { useState } from "react";
import { UploadVideoForm } from "@/components/UploadVideoForm";

export type Lang = "en" | "zh";

const pageText = {
  en: {
    title: "Upload Video",
    summary:
      "Choose where to store a video master or add a Bilibili link to your project.",
  },
  zh: {
    title: "上传视频",
    summary: "选择存储目标并上传视频母版，或粘贴 Bilibili 链接添加播放版本。",
  },
};

export function UploadPageClient({ initialProjectId, initialSessionId }: { initialProjectId?: string; initialSessionId?: string }) {
  // Preserve the target across locale changes; the form loads its current CMS details.
  const [lang, setLang] = useState<Lang>("zh");
  const text = pageText[lang];

  return (
    <>
      <main className="shell page-stack upload-page">
      <div className="upload-page-intro">
        <header className="page-header upload-page-header">
          <h1>{initialProjectId ? (lang === "zh" ? "添加视频母版" : "Add video master") : text.title}</h1>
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

      <UploadVideoForm key={initialSessionId} lang={lang} initialProjectId={initialProjectId} initialSessionId={initialSessionId} />
    </main>
    </>
  );
}
