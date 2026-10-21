import { describe, expect, it } from "vitest";
import {
  resolveContourBands,
  resolveContourOptions,
} from "../src/renderer/contour-options.js";

describe("resolveContourOptions validation", () => {
  const base = { thresholds: [1, 2], bands: { colors: ["#000", "#fff"] } };

  it("accepts a valid configuration", () => {
    expect(() => resolveContourOptions(base)).not.toThrow();
    expect(() =>
      resolveContourOptions({ thresholds: [1], fill: "none" }),
    ).not.toThrow();
    expect(() =>
      resolveContourOptions({ ...base, fill: "gradient" }),
    ).not.toThrow();
  });

  it("rejects every configuration error before any I/O", () => {
    expect(() =>
      resolveContourOptions({ ...base, thresholds: [2, 1] }),
    ).toThrow(RangeError);
    expect(() =>
      resolveContourOptions({
        ...base,
        thresholds: Array.from({ length: 65 }, (_, i) => i),
      }),
    ).toThrow(RangeError);
    expect(() =>
      resolveContourOptions({ ...base, bands: { colors: ["red", "#fff"] } }),
    ).toThrow(RangeError);
    expect(() =>
      resolveContourOptions({ ...base, bands: { colors: ["#000"] } }),
    ).toThrow(RangeError);
    expect(() =>
      resolveContourOptions({ ...base, lines: { color: "blue" } }),
    ).toThrow(RangeError);
    expect(() =>
      resolveContourOptions({
        ...base,
        lines: { majorColor: "hsl(0 0% 0%)" },
      }),
    ).toThrow(RangeError);
    expect(() =>
      resolveContourOptions({ thresholds: [1], fill: "none", lines: false }),
    ).toThrow(RangeError);
    expect(() =>
      resolveContourOptions({
        ...base,
        fill: "solid" as unknown as "bands",
      }),
    ).toThrow(RangeError);
    expect(() =>
      resolveContourOptions({
        thresholds: [1],
        bands: { colors: [], includeUpper: false },
      }),
    ).toThrow(RangeError);
    expect(() => resolveContourOptions({ ...base, band: -1 })).toThrow(
      RangeError,
    );
    expect(() => resolveContourOptions({ ...base, band: 1.5 })).toThrow(
      RangeError,
    );
    expect(() =>
      resolveContourOptions({ ...base, lines: { width: -1 } }),
    ).toThrow(RangeError);
  });

  it("checks the band index against the band count when known", () => {
    expect(() => resolveContourOptions({ ...base, band: 2 }, 2)).toThrow(
      RangeError,
    );
    expect(() => resolveContourOptions({ ...base, band: 1 }, 2)).not.toThrow();
  });
});

describe("resolveContourBands", () => {
  it("returns the band model with colours, empty without bands", () => {
    expect(
      resolveContourBands({
        thresholds: [1, 2],
        bands: {
          colors: (t) => `rgb(${Math.round(t * 255)}, 0, 0)`,
          includeLower: true,
        },
      }),
    ).toEqual([
      { band: 0, max: 1, color: "rgb(0, 0, 0)" },
      { band: 1, min: 1, max: 2, color: "rgb(128, 0, 0)" },
      { band: 2, min: 2, color: "rgb(255, 0, 0)" },
    ]);
    expect(resolveContourBands({ thresholds: [1], fill: "none" })).toEqual([]);
    expect(resolveContourBands({ thresholds: [1] })).toEqual([]);
    expect(
      resolveContourBands({
        thresholds: [1, 2],
        fill: "gradient",
        bands: { colors: ["#000", "#fff"] },
      }),
    ).toEqual([]);
  });
});
