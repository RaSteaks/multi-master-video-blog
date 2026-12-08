"use client";

import { useRef, useState } from "react";
import { albumApiRequest, uploadAlbumFormData, type ManagedPhoto } from "@/lib/album-management";

export function PhotoVersionEditor({ photo, token, onSaved }: {
  photo: ManagedPhoto; token: string; onSaved: (photo: ManagedPhoto) => Promise<void>;
}) {
  const originals = new Map<string, string>([[photo.sdrImage, "SDR"]]);
  if (photo.hdrImage) originals.set(photo.hdrImage, photo.hdrTransfer?.toUpperCase() || "HDR");
  for (const row of photo.renditions) {
    originals.set(row.file, row.versionName || originals.get(row.file) || row.kind.toUpperCase());
  }
  const [selected, setSelected] = useState("");
  const [name, setName] = useState("");
  const [tags, setTags] = useState("");
  const [upload, setUpload] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const endpoint = `/api/albums/${photo.albumId}/photos/${photo.id}/versions`;

  function select(file: string) {
    const row = photo.renditions.find(item => item.file === file && item.versionName);
    setSelected(file);
    setName(row?.versionName || "");
    setTags(row?.tags?.join("，") || "");
    setMessage("");
    setUpload(null);
  }

  async function save() {
    if (busy || !name.trim() || (!selected && !upload)) return;
    setBusy(true);
    setMessage("");
    const metadata = { name: name.trim(), tags: tags.split(/[,，\n]/).map(tag => tag.trim()).filter(Boolean) };
    try {
      let result: { photo: ManagedPhoto };
      if (selected) {
        result = await albumApiRequest(endpoint, token, {
          method: "PATCH", body: JSON.stringify({ ...metadata, fileId: selected })
        });
      } else if (upload) {
        const data = new FormData();
        data.append("manifest", JSON.stringify(metadata));
        data.append("sdrFiles", upload, upload.name);
        result = await uploadAlbumFormData(endpoint, token, data);
      } else return;
      await onSaved(result.photo);
      if (!selected) {
        setUpload(null);
        setName("");
        setTags("");
        if (fileInput.current) fileInput.current.value = "";
      }
      setMessage("版本已保存");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "版本保存失败");
    } finally {
      setBusy(false);
    }
  }

  return <fieldset className="album-manual-hdr album-version-editor" disabled={busy}
    onKeyDown={event => {
      if (event.key === "Enter" && !event.nativeEvent.isComposing && event.target instanceof HTMLInputElement && event.target.type === "text") {
        event.preventDefault();
        void save();
      }
    }}>
    <legend>照片版本</legend>
    <label>管理版本<select value={selected} onChange={event => select(event.target.value)}>
      <option value="">新增独立版本</option>
      {[...originals].map(([file, label]) => <option key={file} value={file}>{label}</option>)}
    </select></label>
    {!selected && <label>版本原图<input type="file" ref={fileInput} accept="image/jpeg,image/png,image/webp,image/avif"
      onChange={event => setUpload(event.target.files?.[0] || null)} /></label>}
    <label>版本名<input type="text" maxLength={160} value={name} onChange={event => setName(event.target.value)} /></label>
    <label>自由标签（可选，用逗号分隔）<input type="text" value={tags} onChange={event => setTags(event.target.value)} /></label>
    <button type="button" className="album-action-button" disabled={!name.trim() || (!selected && !upload)} onClick={() => void save()}>
      {busy ? "正在保存版本…" : selected ? "保存版本信息" : "新增版本"}
    </button>
    {message && <p role="status">{message}</p>}
  </fieldset>;
}
