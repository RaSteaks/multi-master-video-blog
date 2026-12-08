import { describe, expect, it } from "vitest";
import { PORTFOLIO_CROP_LIMIT, portfolioFit } from "./home-portfolio";

describe("homepage portfolio fit", () => {
  it("fills the screen when that hides at most a sixth of the work", () => {
    expect(portfolioFit(1500, 1000, 1280, 880)).toBe("fill");
    expect(portfolioFit(1600, 900, 1920, 1080)).toBe("fill");
    // Exactly at the limit still fills.
    expect(portfolioFit(1000, 1000, 1200, 1000)).toBe("fill");
    expect(1 - 1000 / 1200).toBeCloseTo(PORTFOLIO_CROP_LIMIT);
  });

  it("shows the whole work when filling would hide more", () => {
    // A 3:4 illustration in a wide desktop window would lose about 60% of its height.
    expect(portfolioFit(1500, 2000, 2000, 1092)).toBe("whole");
    // A landscape photo on a tall phone.
    expect(portfolioFit(1500, 1000, 390, 760)).toBe("whole");
    expect(portfolioFit(1000, 1000, 1201, 1000)).toBe("whole");
  });

  it("decides again after rotation", () => {
    expect(portfolioFit(1000, 1500, 390, 600)).toBe("fill");
    expect(portfolioFit(1000, 1500, 600, 390)).toBe("whole");
  });

  it("fills when the work's size is not known yet", () => {
    expect(portfolioFit(0, 0, 1280, 800)).toBe("fill");
    expect(portfolioFit(1200, 800, 0, 0)).toBe("fill");
  });
});
