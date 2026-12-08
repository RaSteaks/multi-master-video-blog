// The same legacy original can appear on the photo and in its rendition rows.
export type AlbumVersion = { file: string; name: string; tags: string[] };

export function namedAlbumVersions(rows: ReadonlyArray<{
  file: string | null; name?: string | null; tags?: string[] | null;
}>): AlbumVersion[] {
  const versions = new Map<string, AlbumVersion>();
  for (const row of rows) {
    const name = row.name?.trim();
    if (row.file && name && !versions.has(row.file)) {
      versions.set(row.file, { file: row.file, name, tags: row.tags ?? [] });
    }
  }
  return [...versions.values()];
}
