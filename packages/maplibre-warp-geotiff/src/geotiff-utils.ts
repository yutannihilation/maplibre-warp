// Adapted from @developmentseed/deck.gl-raster (MIT, Development Seed):
// packages/deck.gl-geotiff/src/geotiff/geotiff.ts (fetchGeoTIFF)

import type {
  ConcurrencyLimiter,
  Priority,
  RasterArray,
  RasterTypedArray,
  Tile,
} from "@developmentseed/geotiff";
import { GeoTIFF } from "@developmentseed/geotiff";
import type { PlanarTile } from "@yutannihilation/maplibre-warp-raster";
import { allocateLike } from "@yutannihilation/maplibre-warp-raster";

/**
 * One `width × height` plane per band, whichever layout the tile was decoded
 * in. A band-separate array already is that, and so is a single-band
 * pixel-interleaved one; both are returned without a copy. A multi-band
 * pixel-interleaved array is de-interleaved in a single pass. These planes are
 * the layers of the tile's `TEXTURE_2D_ARRAY`.
 */
export function bandPlanes(array: RasterArray): RasterTypedArray[] {
  const { width, height, count } = array;
  const size = width * height;
  if (array.layout === "band-separate") {
    if (array.bands.length !== count) {
      throw new RangeError(
        `band-separate array has ${array.bands.length} planes, count says ${count}`,
      );
    }
    for (const [b, plane] of array.bands.entries()) {
      if (plane.length !== size) {
        throw new RangeError(
          `plane ${b} has ${plane.length} samples, expected ${width}×${height}`,
        );
      }
    }
    return array.bands;
  }
  const { data } = array;
  if (data.length !== size * count) {
    throw new RangeError(
      `pixel-interleaved array has ${data.length} samples, expected ${width}×${height}×${count}`,
    );
  }
  if (count === 1) {
    return [data];
  }
  const planes: RasterTypedArray[] = [];
  // One band at a time: a strided read into a sequential write keeps each
  // output plane hot in cache.
  for (let b = 0; b < count; b++) {
    const plane = allocateLike(data, size);
    for (let i = 0, j = b; i < size; i++, j += count) {
      plane[i] = data[j]!;
    }
    planes.push(plane);
  }
  return planes;
}

/**
 * A decoded tile as the renderer's {@link PlanarTile}: one plane per band
 * (see {@link bandPlanes}), the decoded size and the validity mask.
 */
export function planarTile(tile: Tile): PlanarTile {
  const { array } = tile;
  const { width, height, mask } = array;
  return { width, height, planes: bandPlanes(array), mask };
}

export async function fetchGeoTIFF(
  input: GeoTIFF | string | URL | ArrayBuffer,
  options: {
    concurrencyLimiter?: ConcurrencyLimiter | null;
    getPriority?: () => Priority;
    signal?: AbortSignal;
  } = {},
): Promise<GeoTIFF> {
  if (typeof input === "string" || input instanceof URL) {
    return await GeoTIFF.fromUrl(input, options);
  }
  if (input instanceof ArrayBuffer) {
    return await GeoTIFF.fromArrayBuffer(input);
  }
  return input;
}
