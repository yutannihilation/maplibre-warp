/**
 * A Zarr array's samples as the renderer's {@link SampleLayout}, and the
 * conversion of a decoded chunk into a plane the texture table accepts.
 * Pure.
 */

import type {
  RasterTypedArray,
  SampleLayout,
} from "@yutannihilation/maplibre-warp-raster";
import { validateBandList } from "@yutannihilation/maplibre-warp-raster";
import type { DataType } from "zarrita";

/**
 * Texture kind and width per dtype; absent dtypes are refused. Keyed by
 * string because zarrita only admits `"float16"` to its `DataType` union
 * when the runtime has `Float16Array`.
 */
const SAMPLE_TYPES: Record<
  string,
  { kind: SampleLayout["kind"]; bits: SampleLayout["bits"] } | undefined
> = {
  int8: { kind: "sint", bits: 8 },
  uint8: { kind: "unorm", bits: 8 },
  int16: { kind: "sint", bits: 16 },
  uint16: { kind: "unorm", bits: 16 },
  int32: { kind: "sint", bits: 32 },
  uint32: { kind: "unorm", bits: 32 },
  float32: { kind: "float", bits: 32 },
  // Narrowed to float32 at load, see `toPlane`.
  float64: { kind: "float", bits: 32 },
  float16: { kind: "float", bits: 32 },
  // 0/1 bytes at load.
  bool: { kind: "unorm", bits: 8 },
};

function sampleType(dtype: DataType): {
  kind: SampleLayout["kind"];
  bits: SampleLayout["bits"];
} {
  const type = SAMPLE_TYPES[dtype];
  if (!type) {
    throw new RangeError(
      `dtype ${JSON.stringify(dtype)} cannot be drawn; supported: ${Object.keys(SAMPLE_TYPES).join(", ")}`,
    );
  }
  return type;
}

export interface ArrayInfo {
  dtype: DataType;
  attrs: Readonly<Record<string, unknown>>;
  bandCount: number;
  /**
   * The caller's nodata: a value, `null` for none, or `undefined` to read
   * the array's CF attributes.
   */
  nodata?: number | null;
}

/** A finite number, repeated per band, or no entries. */
function perBand(value: unknown, bandCount: number): number[] {
  return typeof value === "number" && Number.isFinite(value)
    ? Array<number>(bandCount).fill(value)
    : [];
}

/**
 * The value that marks missing samples, or `null`. The caller's choice
 * wins; otherwise the CF `_FillValue` attribute, then `missing_value`.
 *
 * The array's `fill_value` is not read: it is what an unwritten chunk
 * decodes to, every Zarr v3 array has one (0 unless the writer said
 * otherwise), and taking it as nodata would discard real zeros. A store
 * that does use it as a sentinel says so through the attribute or the
 * caller's option. NaN needs neither, since the shader treats a NaN tap as
 * missing.
 */
function resolveNodata(info: ArrayInfo): number | null {
  if (info.nodata !== undefined) {
    if (info.nodata !== null && !Number.isFinite(info.nodata)) {
      throw new RangeError(
        `nodata must be a finite number or null, got ${info.nodata}`,
      );
    }
    return info.nodata;
  }
  for (const key of ["_FillValue", "missing_value"]) {
    const value = info.attrs[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
  }
  return null;
}

/**
 * The layout of an array: the sample type from its dtype, nodata as
 * {@link resolveNodata} finds it, CF `scale_factor`/`add_offset` for
 * contours, no palette, and band defaults by count alone since Zarr has no
 * photometric tag.
 */
export function layoutFromArray(info: ArrayInfo): SampleLayout {
  const { kind, bits } = sampleType(info.dtype);
  const { bandCount, attrs } = info;
  const nodata = resolveNodata(info);
  return {
    bandCount,
    bits,
    kind,
    nodata,
    scales: perBand(attrs.scale_factor, bandCount),
    offsets: perBand(attrs.add_offset, bandCount),
    colormap: null,
    resolveBands: (bands) => {
      if (bands !== undefined) {
        validateBandList(bands, bandCount);
        return [...bands];
      }
      if (bandCount === 1) {
        return [0];
      }
      if (bandCount === 3) {
        return [0, 1, 2];
      }
      throw new RangeError(
        `a ${bandCount}-band array has no default composite; pass \`bands\``,
      );
    },
    colorConversion: (selectedCount) => (selectedCount >= 3 ? "rgb" : "gray"),
  };
}

/** The shape of zarrita's `BoolArray`, as far as the conversion needs. */
interface BoolLike {
  length: number;
  get(index: number): boolean;
}

/**
 * A decoded chunk's data as a plane the texture table accepts: the same
 * array for the directly supported dtypes, a float32 copy of float64 and
 * float16, 0/1 bytes for booleans.
 */
export function toPlane(
  data: ArrayLike<unknown>,
  dtype: DataType,
): RasterTypedArray {
  switch (dtype as string) {
    case "int8":
    case "uint8":
    case "int16":
    case "uint16":
    case "int32":
    case "uint32":
    case "float32":
      return data as RasterTypedArray;
    case "float64":
    case "float16":
      return Float32Array.from(data as ArrayLike<number>);
    case "bool": {
      const bools = data as unknown as BoolLike;
      const out = new Uint8Array(bools.length);
      for (let i = 0; i < out.length; i++) {
        out[i] = bools.get(i) ? 1 : 0;
      }
      return out;
    }
    default:
      throw new RangeError(`dtype ${JSON.stringify(dtype)} cannot be drawn`);
  }
}
