import { expect, it } from "vitest";
import { namedAlbumVersions } from "./album-versions";

it("offers each named original once and retains same-format files with shared tags", () => {
  expect(namedAlbumVersions([
    { file: "unnamed", name: " " },
    { file: null, name: "缺少原图" },
    { file: "first", name: "暖调 V1", tags: ["SDR"] },
    { file: "first", name: "重复引用" },
    { file: "second", name: "暖调 V2", tags: ["SDR"] },
    { file: "log", name: "原始 Log" }
  ])).toEqual([
    { file: "first", name: "暖调 V1", tags: ["SDR"] },
    { file: "second", name: "暖调 V2", tags: ["SDR"] },
    { file: "log", name: "原始 Log", tags: [] }
  ]);
});
