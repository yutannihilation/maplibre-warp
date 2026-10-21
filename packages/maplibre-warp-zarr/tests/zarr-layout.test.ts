import { describe, expect, it } from "vitest";
import type { DataType } from "zarrita";
import { layoutFromArray, toPlane } from "../src/zarr-layout.js";

/** zarrita admits "float16" to DataType only with a Float16Array runtime. */
const dt = (name: string): DataType => name as DataType;

const info = (
  overrides: Partial<Parameters<typeof layoutFromArray>[0]> = {},
) => ({
  dtype: "float32" as const,
  fillValue: null,
  attrs: {},
  bandCount: 1,
  ...overrides,
});

describe("layoutFromArray sample type", () => {
  it("maps every supported dtype onto the texture table", () => {
    const cases = [
      ["int8", "sint", 8],
      ["uint8", "unorm", 8],
      ["int16", "sint", 16],
      ["uint16", "unorm", 16],
      ["int32", "sint", 32],
      ["uint32", "unorm", 32],
      ["float32", "float", 32],
      ["float64", "float", 32],
      ["float16", "float", 32],
      ["bool", "unorm", 8],
    ] as const;
    for (const [dtype, kind, bits] of cases) {
      expect(layoutFromArray(info({ dtype: dt(dtype) }))).toMatchObject({
        kind,
        bits,
      });
    }
  });

  it("refuses dtypes no texture can hold", () => {
    for (const dtype of ["int64", "uint64", "v2:U4", "v2:object"] as const) {
      expect(() => layoutFromArray(info({ dtype: dtype as never }))).toThrow(
        RangeError,
      );
      expect(() => layoutFromArray(info({ dtype: dtype as never }))).toThrow(
        dtype,
      );
    }
  });

  it("takes a finite fill value as nodata and nothing else", () => {
    expect(layoutFromArray(info({ fillValue: -9999 })).nodata).toBe(-9999);
    expect(layoutFromArray(info({ fillValue: 0 })).nodata).toBe(0);
    expect(layoutFromArray(info({ fillValue: Number.NaN })).nodata).toBeNull();
    expect(layoutFromArray(info({ fillValue: null })).nodata).toBeNull();
    expect(
      layoutFromArray(info({ dtype: "bool", fillValue: true })).nodata,
    ).toBe(1);
    expect(
      layoutFromArray(info({ dtype: "bool", fillValue: false })).nodata,
    ).toBe(0);
  });

  it("reads CF scale_factor and add_offset for every band", () => {
    const layout = layoutFromArray(
      info({ bandCount: 3, attrs: { scale_factor: 0.01, add_offset: -5 } }),
    );
    expect(layout.scales).toEqual([0.01, 0.01, 0.01]);
    expect(layout.offsets).toEqual([-5, -5, -5]);
    expect(
      layoutFromArray(info({ attrs: { scale_factor: "0.01" } })),
    ).toMatchObject({
      scales: [],
      offsets: [],
    });
  });

  it("has no colormap and converts by band count", () => {
    const layout = layoutFromArray(info({ bandCount: 4 }));
    expect(layout.colormap).toBeNull();
    expect(layout.bandCount).toBe(4);
    expect(layout.colorConversion(1)).toBe("gray");
    expect(layout.colorConversion(3)).toBe("rgb");
    expect(layout.colorConversion(4)).toBe("rgb");
  });
});

describe("layoutFromArray band selection", () => {
  it("defaults one band to grey and three to RGB, otherwise needs bands", () => {
    expect(layoutFromArray(info({ bandCount: 1 })).resolveBands()).toEqual([0]);
    expect(layoutFromArray(info({ bandCount: 3 })).resolveBands()).toEqual([
      0, 1, 2,
    ]);
    expect(() =>
      layoutFromArray(info({ bandCount: 2 })).resolveBands(),
    ).toThrow(/2-band array has no default composite; pass `bands`/);
    expect(() =>
      layoutFromArray(info({ bandCount: 64 })).resolveBands(),
    ).toThrow(RangeError);
  });

  it("validates an explicit selection against the band count and copies it", () => {
    const layout = layoutFromArray(info({ bandCount: 64 }));
    const bands = [10, 20, 30];
    const resolved = layout.resolveBands(bands);
    expect(resolved).toEqual(bands);
    expect(resolved).not.toBe(bands);
    expect(() => layout.resolveBands([64])).toThrow(/out of range/);
    expect(() => layout.resolveBands([0, 1])).toThrow(RangeError);
  });
});

describe("toPlane", () => {
  it("passes directly supported arrays through without copying", () => {
    const u16 = new Uint16Array([1, 2]);
    expect(toPlane(u16, "uint16")).toBe(u16);
    const f32 = new Float32Array([1.5]);
    expect(toPlane(f32, "float32")).toBe(f32);
    const i8 = new Int8Array([-1]);
    expect(toPlane(i8, "int8")).toBe(i8);
  });

  it("narrows float64 and float16 to float32", () => {
    const plane = toPlane(new Float64Array([1.5, -2]), "float64");
    expect(plane).toBeInstanceOf(Float32Array);
    expect(Array.from(plane)).toEqual([1.5, -2]);
    const half = toPlane(new Float32Array([0.5]) as never, dt("float16"));
    expect(half).toBeInstanceOf(Float32Array);
    expect(Array.from(half)).toEqual([0.5]);
  });

  it("turns booleans into 0/1 bytes", () => {
    // zarrita's BoolArray exposes `get(i)` and a length.
    const bools = {
      length: 3,
      get: (i: number) => [true, false, true][i]!,
    };
    const plane = toPlane(bools as never, "bool");
    expect(plane).toBeInstanceOf(Uint8Array);
    expect(Array.from(plane)).toEqual([1, 0, 1]);
  });

  it("refuses unsupported dtypes", () => {
    expect(() => toPlane(new BigInt64Array(1) as never, "int64")).toThrow(
      RangeError,
    );
  });
});
