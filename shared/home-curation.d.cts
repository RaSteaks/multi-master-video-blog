export type HomeSection = "photos" | "videos" | "posts" | "projects";
export type HomeMode = "auto" | "manual" | "mixed";
export type HomeRule = { mode: HomeMode; ids: number[] };
export type HomeProfile = Partial<Record<"intro" | "work" | "contact" | "github" | "bilibili", string>>;
export type HomeCuration = Record<HomeSection, HomeRule> & {
  summaries: Record<number, string>;
  profile: HomeProfile;
};
export const HOME_LIMITS: Readonly<Record<HomeSection, number>>;
export const HOME_MODES: readonly HomeMode[];
export const PROFILE_LIMITS: Readonly<Record<keyof HomeProfile, number>>;
export function readHomeCuration(input: unknown, strict?: boolean): HomeCuration;
export function homeSelection<T extends { id: number }>(section: HomeSection, rule: HomeRule, choices: T[], automatic: T[]): T[];
