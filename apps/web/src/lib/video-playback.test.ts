import { describe, expect, it } from "vitest";
import { embeddedVideo, getDefaultMaster, getSdrFallback, isPlayableMaster, playbackErrorMessage } from "./video-playback";
import { parseBilibiliVideo } from "../../../../shared/bilibili-video.cjs";

function master(id: number, type: "sdr" | "dolby_vision" | "custom", overrides = {}) {
  return {
    id, type, is_default: false, verification_status: "ready", hls_url: `/media/${id}/master.m3u8`,
    derived_from_master_id: null, ...overrides,
  };
}

describe("video master selection and automatic SDR fallback", () => {
  it("rebuilds the official player from a BV page, preserving parts but not share or player overrides", () => {
    const link = parseBilibiliVideo(" www.bilibili.com/video/BV1B7411m7LV?p=2&t=65.8&spm=tracking&autoplay=1 ");
    expect(link?.url).toBe("https://www.bilibili.com/video/BV1B7411m7LV/?p=2&t=65");
    expect(link?.embedUrl).toBe("https://player.bilibili.com/player.html?bvid=BV1B7411m7LV&p=2&t=65&autoplay=0&danmaku=0");
    expect(parseBilibiliVideo("https://m.bilibili.com/video/BV1B7411m7LV/?p=2&cid=123")?.url)
      .toBe("https://www.bilibili.com/video/BV1B7411m7LV/?cid=123");
    for (const input of ["https://bilibili.com.invalid/video/BV1B7411m7LV", "https://evil@www.bilibili.com/video/BV1B7411m7LV",
      "https://www.bilibili.com/video/BVbad", "javascript:alert(1)", "bilibili.com/video/BV1B7411m7LV?p=-5",
      "www.bilibili.com/video/BV1B7411m7LV?t=abc", null]) {
      expect(parseBilibiliVideo(input)).toBeNull();
    }
  });

  it("allows an official embed as the default without claiming SDR verification or trusting a CMS URL", () => {
    const link = { ...master(5, "custom"), file_url: "https://www.bilibili.com/video/BV1B7411m7LV/",
      processing_mode: "bilibili", hls_url: null, verification_status: null, status: "ready", is_default: true };
    expect(getDefaultMaster([master(1, "sdr"), link])).toBe(link);
    expect(embeddedVideo(link)?.bvid).toBe("BV1B7411m7LV");
    expect(isPlayableMaster({ ...link, hls_url: "" })).toBe(true);
    const dolby = master(1, "dolby_vision");
    expect(getSdrFallback([link, dolby], dolby)).toBeUndefined();
    expect(isPlayableMaster({ ...link, file_url: "https://example.com/video/BV1B7411m7LV" })).toBe(false);
    expect(isPlayableMaster({ ...link, status: "archived" })).toBe(false);
    expect(isPlayableMaster({ ...link, verification_status: "quarantine" })).toBe(false);
  });
  it("retains Shaka diagnostics even though Shaka errors are not native Error instances", () => {
    const error = { message: "Shaka Error 3015", code: 3015, severity: 2 };
    expect(error instanceof Error).toBe(false);
    expect(playbackErrorMessage(error)).toBe("Shaka Error 3015");
    expect(playbackErrorMessage({ code: 4025 })).toContain("4025");
  });
  it("defaults to verified SDR when no explicit default exists", () => {
    expect(getDefaultMaster([master(1, "dolby_vision"), master(2, "sdr")])?.id).toBe(2);
    expect(getDefaultMaster([master(1, "dolby_vision", { is_default: true }), master(2, "sdr")])?.id).toBe(1);
  });

  it("prefers the SDR derived from the failed Dolby master", () => {
    const dv = master(1, "dolby_vision");
    expect(getSdrFallback([
      master(2, "sdr", { is_default: true }), master(3, "sdr", { derived_from_master_id: 1 }), dv,
    ], dv)?.id).toBe(3);
  });

  it("uses another verified SDR if the paired derivative is unavailable", () => {
    const dv = master(1, "dolby_vision");
    expect(getSdrFallback([
      dv, master(2, "sdr", { derived_from_master_id: 1, verification_status: "rejected" }),
      master(3, "sdr", { is_default: true }),
    ], dv)?.id).toBe(3);
  });

  it("cannot loop back to HDR or use an empty/unverified SDR source", () => {
    const dv = master(1, "dolby_vision");
    const sdr = master(2, "sdr");
    expect(getSdrFallback([dv, sdr], sdr)).toBeUndefined();
    expect(getSdrFallback([dv], dv)).toBeUndefined();
    expect(getSdrFallback([dv, master(2, "sdr", { hls_url: "" })], dv)).toBeUndefined();
    expect(isPlayableMaster(master(2, "sdr", { verification_status: "quarantine" }))).toBe(false);
  });
  it("includes verified custom SDR masters in defaults and fatal-error fallback without looping", () => {
    const dv = master(1, "dolby_vision");
    const custom = master(2, "custom", { hls_video_range: "SDR" });
    // Initial selection and error recovery must recognize the same SDR eligibility.
    expect(getDefaultMaster([dv, custom])).toBe(custom);
    expect(getSdrFallback([dv, custom], dv)).toBe(custom);
    expect(getSdrFallback([dv, custom, master(3, "sdr")], custom)).toBeUndefined();
    for (const candidate of [master(2, "custom"), master(2, "custom", { hls_video_range: "PQ" }),
      master(2, "custom", { hls_video_range: "SDR", verification_status: "quarantine" })]) {
      expect(getSdrFallback([dv, candidate], dv)).toBeUndefined();
    }
  });
});
