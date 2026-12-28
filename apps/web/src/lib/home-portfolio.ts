import { assetUrl } from "./asset-url";

export type PortfolioFrame = { id: number; albumId: number; albumTitle?: string; albumSlug?: string; file: string; caption: string; point: [number, number] };
export type PortfolioFeed = { minSeconds: number; maxSeconds: number; frames: PortfolioFrame[] };

export function portfolioRound(frames: PortfolioFrame[], previous?: number) {
  const round = [...frames];
  for (let i = round.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [round[i], round[j]] = [round[j], round[i]];
  }
  if (round.length > 1 && round[0].id === previous) {
    const j = 1 + Math.floor(Math.random() * (round.length - 1));
    [round[0], round[j]] = [round[j], round[0]];
  }
  return round;
}

export function portfolioImage(frame: PortfolioFrame, size: "small" | "medium" | "large") {
  const key = { small: "album-thumb-sm", medium: "album-thumb", large: "portfolio-screen" } as const;
  return assetUrl(frame.file, key[size])!;
}

/** Filling the screen may hide at most this share of a work; beyond it the work is shown whole. */
export const PORTFOLIO_CROP_LIMIT = 1 / 6;

export type PortfolioFit = "fill" | "whole";

/** Fill the screen when the work is close to its shape; otherwise show all of it. */
export function portfolioFit(workWidth: number, workHeight: number, screenWidth: number, screenHeight: number): PortfolioFit {
  const work = workWidth / workHeight;
  const screen = screenWidth / screenHeight;
  if (!(work > 0 && screen > 0 && Number.isFinite(work) && Number.isFinite(screen))) return "fill";
  const kept = Math.min(work / screen, screen / work);
  return 1 - kept <= PORTFOLIO_CROP_LIMIT + 1e-9 ? "fill" : "whole";
}
