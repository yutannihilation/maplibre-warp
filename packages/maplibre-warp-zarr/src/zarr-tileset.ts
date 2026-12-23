/**
 * The level pyramid as the traversal sees it, and the chunk window of a
 * tile. One tile is one chunk, so the grid is the array's chunk grid.
 */

import type { ProjectionFunctions } from "@yutannihilation/maplibre-warp-raster";
import {
  AffineTileset,
  AffineTilesetLevel,
} from "@yutannihilation/maplibre-warp-raster";
import type * as zarr from "zarrita";
import type { Affine6 } from "./geozarr.js";

/** One opened level. */
export interface ZarrLevel {
  path: string;
  array: zarr.Array<zarr.DataType, zarr.Readable>;
  affine: Affine6;
  width: number;
  height: number;
  /** Chunk extent along x and y: the tile size. Inner chunks when sharded. */
  tileWidth: number;
  tileHeight: number;
}

/**
 * Build the descriptor from levels listed finest first, as `parseGeoZarr`
 * returns them: the traversal wants them coarsest first.
 */
export function zarrToDescriptor(
  levels: readonly ZarrLevel[],
  fns: ProjectionFunctions,
): AffineTileset {
  if (levels.length === 0) {
    throw new RangeError("a Zarr tileset needs at least one level");
  }
  const { mpu, ...projections } = fns;
  return new AffineTileset({
    levels: [...levels].reverse().map(
      (level) =>
        new AffineTilesetLevel({
          affine: level.affine,
          arrayWidth: level.width,
          arrayHeight: level.height,
          tileWidth: level.tileWidth,
          tileHeight: level.tileHeight,
          mpu,
        }),
    ),
    ...projections,
  });
}

export interface TileWindow {
  rowStart: number;
  rowEnd: number;
  colStart: number;
  colEnd: number;
}

/** The pixel rows and columns of chunk `(x, y)`, clipped at the array edge. */
export function tileWindow(
  level: Pick<ZarrLevel, "width" | "height" | "tileWidth" | "tileHeight">,
  x: number,
  y: number,
): TileWindow {
  const { width, height, tileWidth, tileHeight } = level;
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0) {
    throw new RangeError(
      `tile indices must be non-negative integers, got (${x}, ${y})`,
    );
  }
  const rowStart = y * tileHeight;
  const colStart = x * tileWidth;
  if (rowStart >= height || colStart >= width) {
    throw new RangeError(
      `tile (${x}, ${y}) lies outside a ${width} × ${height} level of ${tileWidth} × ${tileHeight} chunks`,
    );
  }
  return {
    rowStart,
    rowEnd: Math.min(rowStart + tileHeight, height),
    colStart,
    colEnd: Math.min(colStart + tileWidth, width),
  };
}
