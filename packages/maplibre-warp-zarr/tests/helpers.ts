/**
 * In-memory Zarr stores for the tests: zarrita writes v3 metadata and
 * chunks into a `Map`, so nothing touches the network or the disk.
 */

import * as zarr from "zarrita";

export type MemoryStore = Map<string, Uint8Array>;

/** `fill(indices...)` → value, in C order, as a chunk zarrita can `set`. */
function filled<T extends zarr.NumberDataType>(
  shape: number[],
  ctor: new (n: number) => zarr.TypedArray<T>,
  fill: (...index: number[]) => number,
): zarr.Chunk<T> {
  const size = shape.reduce((a, b) => a * b, 1);
  const data = new ctor(size);
  const stride = shape.map((_, i) =>
    shape.slice(i + 1).reduce((a, b) => a * b, 1),
  );
  for (let flat = 0; flat < size; flat++) {
    const index = stride.map((s, i) => Math.floor(flat / s) % shape[i]!);
    data[flat] = fill(...index);
  }
  return { data, shape, stride };
}

export interface ArraySpec {
  path: string;
  shape: number[];
  chunkShape: number[];
  dtype?: zarr.NumberDataType;
  dimensionNames?: string[];
  attributes?: Record<string, unknown>;
  fillValue?: number;
  /** Values to write; omitted → the array stays empty (every chunk missing). */
  fill?: (...index: number[]) => number;
}

const CTORS: Record<
  string,
  new (
    n: number,
  ) => zarr.TypedArray<zarr.NumberDataType>
> = {
  uint8: Uint8Array,
  int8: Int8Array,
  uint16: Uint16Array,
  int16: Int16Array,
  int32: Int32Array,
  uint32: Uint32Array,
  float32: Float32Array,
  float64: Float64Array,
};

/** Create (and fill) one array under `root`. */
export async function createArray(
  root: zarr.Location<MemoryStore>,
  spec: ArraySpec,
): Promise<zarr.Array<zarr.NumberDataType, MemoryStore>> {
  const dtype = spec.dtype ?? "uint16";
  const arr = await zarr.create(root.resolve(spec.path), {
    shape: spec.shape,
    chunkShape: spec.chunkShape,
    dtype,
    dimensionNames: spec.dimensionNames,
    attributes: spec.attributes,
    fillValue: spec.fillValue,
  });
  if (spec.fill) {
    await zarr.set(arr, null, filled(spec.shape, CTORS[dtype]!, spec.fill));
  }
  return arr;
}

/** A root group with `attributes` and the given child arrays. */
export async function createGroup(
  attributes: Record<string, unknown>,
  arrays: ArraySpec[],
): Promise<{ store: MemoryStore; group: zarr.Group<MemoryStore> }> {
  const store: MemoryStore = new Map();
  const root = zarr.root(store);
  const group = await zarr.create(root, { attributes });
  for (const spec of arrays) {
    await createArray(root, spec);
  }
  return { store, group };
}

/** GeoZarr attributes for a `[band, y, x]` pyramid of two levels in WGS 84. */
export function pyramidAttrs(): Record<string, unknown> {
  return {
    "proj:code": "EPSG:4326",
    "spatial:dimensions": ["y", "x"],
    multiscales: {
      layout: [
        {
          asset: "0",
          "spatial:transform": [1, 0, -180, 0, -1, 90],
          "spatial:shape": [180, 360],
        },
        {
          asset: "1",
          "spatial:transform": [2, 0, -180, 0, -2, 90],
          "spatial:shape": [90, 180],
        },
      ],
    },
  };
}

/** The two levels of {@link pyramidAttrs}: 3 bands, 64-pixel chunks. */
export function pyramidArrays(
  fill: (band: number, row: number, col: number) => number = (b, r, c) =>
    b * 10000 + r * 100 + c,
): ArraySpec[] {
  return [
    {
      path: "0",
      shape: [3, 180, 360],
      chunkShape: [3, 64, 64],
      dimensionNames: ["band", "y", "x"],
      fill,
    },
    {
      path: "1",
      shape: [3, 90, 180],
      chunkShape: [3, 64, 64],
      dimensionNames: ["band", "y", "x"],
      fill: (b, r, c) => fill(b, 2 * r, 2 * c),
    },
  ];
}
