import { describe, it, expect, vi, afterEach } from "vitest";
import { applicationLabel, dolbyPlaybackLabel, dolbySourceLabel, masterButtonDetail, masterFormatLabels, playbackFormat, resolveSourceFormat, sourceFormatLabel } from "./video-format";
import { sanitizeSourceFormat, sourceFormatFromProbe, sourceFormatForPlayback } from "../../../../shared/video-source-format.cjs";
import { getVideoProject, getVideoProjects, type VideoMaster } from "./directus";

const source = sanitizeSourceFormat({ version: 1, container: "imf", colorModel: "rgb", bitDepth: 12,
  primaries: "smpte432", transfer: "smpte2084", dynamicRange: "pq", range: "full",
  applicationIds: ["http://www.smpte-ra.org/ns/2067-21/2021"],
  dolbyVision: { status: "declared", storage: ["isxd"], validation: "not_validated", playbackUse: "not_applied" } })!;
const master = (id: number, type: VideoMaster["type"], extras: Partial<VideoMaster> = {}) => ({ id, type, hls_video_range: type === "sdr" ? "SDR" : "PQ", ...extras } as VideoMaster);
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("source vs playback display", () => {
  it("does not upgrade HDR10/SDR playback because an IMF declares Dolby metadata", () => {
    expect(sourceFormatLabel(source)).toBe("IMF · RGB / PQ · 12-bit");
    expect(playbackFormat(master(1,"hdr10",{source_format:source}))).toBe("HDR10");
    expect(playbackFormat(master(2,"sdr",{source_format:source}))).toBe("SDR");
    expect(dolbySourceLabel(source)).toContain("内容未验证");
    expect(dolbyPlaybackLabel(source)).toContain("未应用");
    expect(dolbySourceLabel(source,"en")).toContain("not validated");
    expect(applicationLabel(source.applicationIds[0])).toBe("Application 2E (2021)");
  });
  it("does not borrow a replaced parent's identity or guess legacy metadata use", () => {
    const sdr=master(2,"sdr",{derived_from_master_id:1});
    expect(resolveSourceFormat(sdr)).toBeNull();
    expect(resolveSourceFormat(master(3,"hdr10"))).toBeNull();
    expect(sourceFormatLabel(null)).toContain("未记录");
  });
  it("bounds public metadata and strips raw probes, paths, unsupported values and preset claims", () => {
    const cleaned=sanitizeSourceFormat({...source,preset:"Netflix certified",path:"/private/master.mxf",rawProbe:{secret:"private"},dolbyVision:{...source.dolbyVision,storage:["isxd","file:///private"],status:"verified_rpu",validation:"not_validated"}});
    expect(JSON.stringify(cleaned)).not.toMatch(/private|Netflix|rawProbe/);
    expect(cleaned?.dolbyVision.status).toBe("declared");
    expect(cleaned?.preset).toBeNull();
    expect(sourceFormatFromProbe({})).toBeNull();
  });
  it("distinguishes retained RPU from Dolby-assisted SDR generation", () => {
    expect(sourceFormatForPlayback(source,{dolbyMetadata:{profile:"8.1",rpuPresent:true}})?.dolbyVision.playbackUse).toBe("embedded_in_output");
    expect(sourceFormatForPlayback(source,{}, {usesDolbyMetadata:true})?.dolbyVision.playbackUse).toBe("applied_to_conversion");
    expect(sourceFormatForPlayback(source,{}, {usesDolbyMetadata:false})?.dolbyVision.playbackUse).toBe("not_applied");
  });
  it("does not serialize private CMS fields into player props", async () => {
    vi.stubEnv("DIRECTUS_STATIC_TOKEN", "fixture");
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if(String(url).includes("/auth/login")) return new Response(JSON.stringify({data:{access_token:"fixture",expires:3600000}}));
      if (new URL(url).pathname === "/items/video_projects") return Response.json({ data: [{ id: 1, slug: "fixture", published: true, masters: [] }] });
      return Response.json({ data: [{ ...master(1, "hdr10"), project_id: 1, file_url: "/private/original.mov", source_format: { ...source, localPath: "/private" },
        source_probe_json: { filename: "/private/video.mxf" }, notes: "private" }] });
    }));
    const result=await getVideoProject("fixture");
    expect(result?.masters?.[0].source_format?.dolbyVision.storage).toEqual(["isxd"]);
    expect(JSON.stringify(result)).not.toMatch(/private|source_probe_json|notes/);
  });
});

describe("master format labels for cards and the video header", () => {
  it("loads the Dolby fields needed to label a custom P8.4 master on a list card", async () => {
    const custom = master(1, "custom", { project_id: 7, hls_video_range: "HLG", dolby_profile: "8.4", dolby_rpu_present: true });
    vi.stubEnv("DIRECTUS_STATIC_TOKEN", "fixture");
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const fields = new URL(url).searchParams.get("fields")?.split(",") ?? [];
      if (new URL(url).pathname === "/items/video_projects") return Response.json({ data: [{ id: 7, masters: [] }] });
      return Response.json({ data: [Object.fromEntries(Object.entries(custom).filter(([key]) => fields.includes(key)))] });
    }));
    const [project] = await getVideoProjects();
    expect(masterFormatLabels(project.masters)).toEqual(["Dolby Vision"]);
  });

  it("lists each playback format once, SDR first, whatever order the masters arrive in", () => {
    const masters = [master(1, "dolby_vision"), master(2, "hdr10"), master(3, "sdr"), master(4, "hdr10"), master(5, "hlg")];
    expect(masterFormatLabels(masters)).toEqual(["SDR", "HDR10", "HLG", "Dolby Vision"]);
  });

  it("names a custom range by its signal and an unnamed one in Chinese, after the known formats", () => {
    expect(masterFormatLabels([master(1, "custom", { hls_video_range: null }), master(2, "sdr")])).toEqual(["SDR", "自定义"]);
    expect(masterFormatLabels([master(1, "custom")])).toEqual(["PQ HDR"]);
    expect(masterFormatLabels(null)).toEqual([]);
  });
});

describe("master button detail line", () => {
  it("adds size and depth, and names the format only when the label does not", () => {
    const facts = { resolution_height: 2160, bit_depth: 10 };
    expect(masterButtonDetail(master(1, "hdr10", { label: "HDR10 PQ", ...facts }))).toBe("2160p · 10-bit");
    expect(masterButtonDetail(master(2, "hdr10", { label: "导演版", ...facts }))).toBe("HDR10 · 2160p · 10-bit");
    expect(masterButtonDetail(master(3, "dolby_vision", { label: "dolby vision 8.4", resolution_height: 1080, bit_depth: null }))).toBe("1080p");
  });

  it("falls back to the format so the line is never empty", () => {
    expect(masterButtonDetail(master(1, "sdr", { label: "SDR Rec.709", resolution_height: null, bit_depth: null }))).toBe("SDR");
    expect(masterButtonDetail(master(2, "custom", { label: "试验", hls_video_range: null, resolution_height: null, bit_depth: 12 }))).toBe("自定义 · 12-bit");
  });
});
