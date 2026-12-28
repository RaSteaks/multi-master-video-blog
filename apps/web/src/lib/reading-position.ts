export type ReadingPosition = { sectionId: string; fingerprint: string; fraction: number };
export type ReadingBlock = { id: string; sectionId: string; fingerprint: string };

export function parseReadingPosition(raw: string | null): ReadingPosition | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value === "object" && value && "sectionId" in value && typeof value.sectionId === "string"
      && "fingerprint" in value && typeof value.fingerprint === "string"
      && "fraction" in value && typeof value.fraction === "number" && value.fraction >= 0 && value.fraction <= 1) {
      return { sectionId: value.sectionId, fingerprint: value.fingerprint, fraction: value.fraction };
    }
  } catch { /* Discard malformed storage left by another version. */ }
  return null;
}

/** Prefer the same section for repeated text. A uniquely matching block can survive
 * a chapter rename; ambiguous matches fall back to the saved section start. */
export function resolveReadingPosition(saved: ReadingPosition, blocks: ReadingBlock[]) {
  const matches = blocks.filter(block => block.fingerprint === saved.fingerprint);
  const local = matches.filter(block => block.sectionId === saved.sectionId);
  const match = local.length === 1 ? local[0] : matches.length === 1 ? matches[0] : undefined;
  if (match) return { id: match.id, sectionId: match.sectionId, fraction: saved.fraction };
  const section = blocks.find(block => block.id === saved.sectionId);
  return section ? { id: section.id, sectionId: section.id, fraction: 0 } : null;
}
