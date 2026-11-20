import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

// Release regression (2026-11-16 production smoke test): the world map opened on London at zoom 3,
// so its first bounded request covered only Europe and showed "0 postings in view" when every
// posting was elsewhere. It must open on the whole world.
describe("world map starting view", () => {
  const src = (f: string) => fs.readFileSync(path.join(process.cwd(), f), "utf8");
  it("WorldMapSection passes a whole-world initial view to MapView", () => {
    const s = src("src/components/map/WorldMapSection.tsx");
    expect(s).toMatch(/initialView=\{WORLD_START\}/);
    const m = s.match(/WORLD_START[^=]*=\s*\{\s*center:\s*\[(-?[\d.]+),\s*(-?[\d.]+)\],\s*zoom:\s*([\d.]+)\s*\}/);
    expect(m).not.toBeNull();
    expect(Number(m![3])).toBeLessThanOrEqual(1);
  });
  it("the first request covers the whole world until the map has fitted to its first pins", () => {
    const s = src("src/components/map/WorldMapSection.tsx");
    expect(s).toMatch(/WHOLE_WORLD: Bounds = \{ west: -180, south: -85, east: 180, north: 85 \}/);
    expect(s).toMatch(/bounds: fitted \? bounds : WHOLE_WORLD/);
    expect(s).toMatch(/onFirstFit=\{\(\) => setFitted\(true\)\}/);
    const m = src("src/components/map/MapView.tsx");
    expect(m).toMatch(/postings\.length > 0\) \{\s*fittedRef\.current = true;/);
    expect(m).not.toMatch(/if \(postings\.length > 1\)/); // one pin also fits
    expect(m).toMatch(/firstFitRef\.current\?\.\(\)/);
  });
  it("MapView uses initialView only when it has no postings yet", () => {
    const s = src("src/components/map/MapView.tsx");
    expect(s).toMatch(/first \? \[first\.lng, first\.lat\] : initialViewRef\.current\?\.center/);
    expect(s).toMatch(/zoom: first \? 12 : initialViewRef\.current\?\.zoom/);
  });

  it("the home map opens on the world on a first visit (no saved centre, no alert home)", () => {
    const s = src("src/components/map/HomeMap.tsx");
    // A world-view constant at zoom <= 1.
    const m = s.match(/WORLD_START[^=]*=\s*\{\s*center:\s*\[(-?[\d.]+),\s*(-?[\d.]+)\],\s*zoom:\s*([\d.]+)\s*\}/);
    expect(m).not.toBeNull();
    expect(Number(m![3])).toBeLessThanOrEqual(1);
    // With neither a saved centre nor an alert home, the camera starts on the world view.
    expect(s).toMatch(/const start = saved \?\? homePoint;/);
    expect(s).toMatch(/start \? \[start\.lng, start\.lat\] : WORLD_START\.center/);
    expect(s).toMatch(/start \? TOWN_ZOOM : WORLD_START\.zoom/);
  });

  it("scroll-wheel zoom is off on both maps (drag-pan and the zoom buttons stay)", () => {
    for (const f of ["src/components/map/MapView.tsx", "src/components/map/HomeMap.tsx"]) {
      const s = src(f);
      expect(s).toMatch(/map\.scrollZoom\.disable\(\)/);
      // The navigation control (zoom buttons) is still added; drag-pan is never disabled.
      expect(s).toMatch(/NavigationControl/);
      expect(s).not.toMatch(/dragPan\.disable/);
    }
  });
});
