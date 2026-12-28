import { describe, expect, it } from "vitest";
import scenes from "../../public/home/scenes.json";
import { monitorTravel } from "./monitor-geometry";

describe("monitor to studio", () => {
  const desktop = { x: 920, y: 423, width: 806.4, height: 504 };

  it("keeps the opening at its measured position until the site fades", () => {
    const start = monitorTravel(desktop, 1440, 900, 0);
    expect(start.portal).toBe("polygon(516.8px 171px,1323.2px 171px,1323.2px 675px,516.8px 675px)");
    expect(monitorTravel(desktop, 1440, 900, .18)).toEqual(start);
    expect(start.backZoom).toBe(1);
    expect(start.frame.zoom).toBe(1);
    expect(start.frame.plane).toBeCloseTo(2016);
    const camera = scenes.lab.camera;
    expect(start.frame.plane * .56 * camera.lens / camera.sensor / camera.focus).toBeCloseTo(desktop.width);
  });

  it.each([
    { screen: desktop, width: 1440, height: 900 },
    { screen: { x: 195, y: 270, width: 342, height: 213.75 }, width: 390, height: 844 },
    { screen: { x: 980, y: 300, width: 594, height: 371.25 }, width: 1536, height: 640 },
  ])("keeps the image in focus and reaches all four edges at $width × $height", ({ screen, width, height }) => {
    const halfway = monitorTravel(screen, width, height, .525);
    expect(halfway.frame.cx).toBeCloseTo((screen.x + width/2) / 2);
    expect(halfway.frame.cy).toBeCloseTo((screen.y + height/2) / 2);
    expect(halfway.backZoom).toBeGreaterThan(1);
    expect(halfway.backZoom).toBeLessThan(halfway.frame.zoom);
    const end = monitorTravel(screen, width, height, .87);
    expect(end.frame.cx).toBeCloseTo(width / 2);
    expect(end.frame.cy).toBeCloseTo(height / 2);
    expect(screen.width * end.frame.zoom).toBeGreaterThan(width);
    expect(screen.height * end.frame.zoom).toBeGreaterThan(height);
    expect(monitorTravel(screen, width, height, 1)).toEqual(end);
  });
});
