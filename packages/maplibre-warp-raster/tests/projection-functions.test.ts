import type { ProjectionDefinition } from "@developmentseed/proj";
import { describe, expect, it } from "vitest";
import { projectionFunctions } from "../src/projection-functions.js";

/** WGS 84 as `@developmentseed/proj` resolves it: units in the singular. */
const wgs84: ProjectionDefinition = {
  title: "WGS 84",
  projName: "longlat",
  ellps: "WGS84",
  datumCode: "WGS84",
  units: "degree",
  a: 6378137,
} as ProjectionDefinition;

describe("projectionFunctions", () => {
  it("builds the four converters and metres per unit from a definition", () => {
    const fns = projectionFunctions(wgs84);
    // 2π · a / 360 for a degree-based CRS.
    expect(fns.mpu).toBeCloseTo((2 * Math.PI * 6378137) / 360, 3);
    const [x, y] = fns.projectTo3857(10, 45);
    expect(x).toBeCloseTo(1113194.9079, 3);
    expect(y).toBeCloseTo(5621521.4862, 3);
    const [lng, lat] = fns.projectFrom3857(x, y);
    expect(lng).toBeCloseTo(10, 9);
    expect(lat).toBeCloseTo(45, 9);
    expect(fns.projectTo4326(10, 45)).toEqual([10, 45]);
    expect(fns.projectFrom4326(10, 45)).toEqual([10, 45]);
  });

  it("clamps the forward to 3857 at the poles instead of returning NaN", () => {
    const fns = projectionFunctions(wgs84);
    const [, y] = fns.projectTo3857(0, 90);
    expect(Number.isFinite(y)).toBe(true);
  });

  it("refuses a definition without units", () => {
    expect(() =>
      projectionFunctions({
        ...wgs84,
        units: undefined,
      } as ProjectionDefinition),
    ).toThrow(/units/);
  });
});
