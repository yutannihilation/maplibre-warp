import { describe, expect, it } from "vitest";

import {
  channelMap,
  resolveImageryOptions,
  resolveRescale,
  sampleTypeMax,
  validateBandList,
  validateImageryOptions,
  validateRescale,
} from "../src/renderer/imagery.js";
import type { SampleLayout } from "../src/renderer/sample-layout.js";

describe("channelMap", () => {
  it("maps the selection onto RGBA layers, -1 for none", () => {
    expect(Array.from(channelMap([6]))).toEqual([6, -1, -1, -1]);
    expect(Array.from(channelMap([4, 2, 1]))).toEqual([4, 2, 1, -1]);
    expect(Array.from(channelMap([0, 1, 2, 3]))).toEqual([0, 1, 2, 3]);
  });
});

describe("validateBandList", () => {
  it("checks only what can be known without the file", () => {
    expect(() => validateBandList([12])).not.toThrow();
    expect(() => validateBandList([0, 1])).toThrow(RangeError);
    expect(() => validateBandList([-1])).toThrow(RangeError);
    expect(() => validateBandList([1.5, 2, 3])).toThrow(RangeError);
  });

  it("checks against the band count when known", () => {
    expect(() => validateBandList([4], 4)).toThrow(/out of range/);
    expect(() => validateBandList([3], 4)).not.toThrow();
  });
});

describe("validateRescale", () => {
  it("normalises a pair or a list of pairs", () => {
    expect(validateRescale([0, 2000])).toEqual([[0, 2000]]);
    expect(
      validateRescale([
        [0, 1],
        [2, 3],
        [4, 5],
      ]),
    ).toHaveLength(3);
  });

  it("rejects malformed stretches", () => {
    expect(() => validateRescale([2000, 0])).toThrow(/max must exceed min/);
    expect(() => validateRescale([0, 0])).toThrow(/max must exceed min/);
    expect(() => validateRescale([0, NaN])).toThrow(/finite/);
    expect(() =>
      validateRescale([
        [0, 1],
        [0, 1],
      ]),
    ).toThrow(/one per colour channel/);
    expect(() =>
      validateRescale([[0, 1, 2] as unknown as [number, number]]),
    ).toThrow(/two finite numbers/);
  });
});

describe("validateImageryOptions", () => {
  it("cross-checks the stretch against the selection when both are given", () => {
    expect(() =>
      validateImageryOptions({ bands: [4, 2, 1], rescale: [0, 1] }),
    ).not.toThrow();
    expect(() =>
      validateImageryOptions({
        bands: [4, 2, 1],
        rescale: [
          [0, 1],
          [0, 1],
          [0, 1],
        ],
      }),
    ).not.toThrow();
    expect(() =>
      validateImageryOptions({
        bands: [6],
        rescale: [
          [0, 1],
          [0, 1],
          [0, 1],
        ],
      }),
    ).toThrow(/1 colour channel/);
    // Either alone is checked for shape only.
    expect(() => validateImageryOptions({ bands: [12] })).not.toThrow();
    expect(() => validateImageryOptions({ rescale: [1, 0] })).toThrow(
      RangeError,
    );
  });
});

describe("resolveRescale", () => {
  const uint16 = {
    selectedCount: 3,
    bits: 16 as const,
    kind: "unorm" as const,
    denorm: 1,
  };

  it("needs no module for 8-bit unsigned samples and demands one otherwise", () => {
    expect(
      resolveRescale(undefined, { ...uint16, bits: 8, denorm: 255 }),
    ).toBeNull();
    expect(() => resolveRescale(undefined, uint16)).toThrow(/needs `rescale`/);
    expect(() =>
      resolveRescale(undefined, { ...uint16, bits: 32, kind: "float" }),
    ).toThrow(/32-bit float/);
  });

  it("broadcasts one pair to every colour channel", () => {
    const resolved = resolveRescale([0, 2000], uint16)!;
    expect(Array.from(resolved.min)).toEqual([0, 0, 0]);
    expect(Array.from(resolved.max)).toEqual([2000, 2000, 2000]);
  });

  it("keeps per-channel pairs in selection order", () => {
    const resolved = resolveRescale(
      [
        [300, 1500],
        [400, 1200],
        [300, 800],
      ],
      uint16,
    )!;
    expect(Array.from(resolved.min)).toEqual([300, 400, 300]);
    expect(Array.from(resolved.max)).toEqual([1500, 1200, 800]);
  });

  it("expresses the stretch in sampled units for normalised textures", () => {
    const resolved = resolveRescale([51, 204], {
      selectedCount: 1,
      bits: 8,
      kind: "unorm",
      denorm: 255,
    })!;
    expect(resolved.min[0]).toBeCloseTo(51 / 255);
    expect(resolved.max[0]).toBeCloseTo(204 / 255);
  });

  it("rejects three pairs for a single grey band", () => {
    expect(() =>
      resolveRescale(
        [
          [0, 1],
          [0, 1],
          [0, 1],
        ],
        { ...uint16, selectedCount: 1 },
      ),
    ).toThrow(/1 colour channel/);
  });
});

describe("sampleTypeMax", () => {
  it("is the largest value of the sample type", () => {
    expect(sampleTypeMax(8, "unorm")).toBe(255);
    expect(sampleTypeMax(16, "unorm")).toBe(65535);
    expect(sampleTypeMax(16, "sint")).toBe(32767);
    expect(sampleTypeMax(32, "float")).toBe(1);
  });
});

/** A layout like Maxar WorldView-3: eight uint16 bands, grey by default. */
function layout(overrides: Partial<SampleLayout> = {}): SampleLayout {
  return {
    bandCount: 8,
    bits: 16,
    kind: "unorm",
    nodata: null,
    scales: [],
    offsets: [],
    colormap: null,
    resolveBands: (bands) => {
      if (bands === undefined) {
        throw new RangeError("no default composite; pass `bands`");
      }
      validateBandList(bands, 8);
      return [...bands];
    },
    colorConversion: (selectedCount) => (selectedCount >= 3 ? "rgb" : "gray"),
    ...overrides,
  };
}

describe("resolveImageryOptions", () => {
  it("resolves selection, channel map, stretch and colour together", () => {
    const resolved = resolveImageryOptions(
      { bands: [4, 2, 1], rescale: [0, 2000] },
      layout(),
    );
    expect(Array.from(resolved.channelMap)).toEqual([4, 2, 1, -1]);
    expect(Array.from(resolved.rescale!.max)).toEqual([2000, 2000, 2000]);
    expect(resolved.color).toBe("rgb");
  });

  it("asks the layout for the default selection and the colour conversion", () => {
    const resolved = resolveImageryOptions(
      { rescale: [0, 1] },
      layout({
        resolveBands: () => [6],
        colorConversion: () => "gray-inverted",
      }),
    );
    expect(Array.from(resolved.channelMap)).toEqual([6, -1, -1, -1]);
    expect(resolved.color).toBe("gray-inverted");
  });

  it("expresses the stretch in sampled units for 8-bit unsigned layouts", () => {
    const resolved = resolveImageryOptions(
      { bands: [0], rescale: [51, 204] },
      layout({ bits: 8 }),
    );
    expect(resolved.rescale!.min[0]).toBeCloseTo(51 / 255);
    expect(resolved.rescale!.max[0]).toBeCloseTo(204 / 255);
  });

  it("propagates the layout's refusals", () => {
    expect(() => resolveImageryOptions({}, layout())).toThrow(/pass `bands`/);
    expect(() =>
      resolveImageryOptions({ bands: [8], rescale: [0, 1] }, layout()),
    ).toThrow(/out of range/);
  });
});
