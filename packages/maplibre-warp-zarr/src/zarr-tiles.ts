/**
 * The renderer's tile source over zarrita: one tile is one chunk of one
 * level, read as a band stack with every other axis pinned.
 */

import type {
  PlanarTile,
  PlanarTileSource,
} from "@yutannihilation/maplibre-warp-raster";
import * as zarr from "zarrita";
import type { DimensionRoles } from "./dimensions.js";
import { toPlane } from "./zarr-layout.js";
import type { ZarrLevel } from "./zarr-tileset.js";
import { tileWindow } from "./zarr-tileset.js";

type Selection = (null | number | zarr.Slice)[];

/** One selection entry per array axis for the chunk window `w`. */
function selectionFor(
  level: ZarrLevel,
  roles: DimensionRoles,
  w: ReturnType<typeof tileWindow>,
): Selection {
  return level.array.shape.map((_, axis) => {
    if (axis === roles.yAxis) {
      return zarr.slice(w.rowStart, w.rowEnd);
    }
    if (axis === roles.xAxis) {
      return zarr.slice(w.colStart, w.colEnd);
    }
    if (axis === roles.bandAxis) {
      return null;
    }
    return roles.pins.get(axis) ?? 0;
  });
}

/**
 * A {@link PlanarTileSource} over `levels` (finest first, as the store
 * lists them; `z = 0` is the coarsest). No batched fetch: zarrita's `get`
 * already fetches a region's chunks concurrently, and range coalescing is
 * the store's business.
 */
export function createTileSource(
  levels: readonly ZarrLevel[],
  roles: DimensionRoles,
  dtype: zarr.DataType,
): PlanarTileSource {
  const coarsestFirst = [...levels].reverse();
  const levelAt = (z: number): ZarrLevel => {
    const level = coarsestFirst[z];
    if (!level) {
      throw new RangeError(`no level ${z}; the tileset has ${levels.length}`);
    }
    return level;
  };
  const { bandAxis, bandCount } = roles;

  return {
    tileCount: (z) => {
      const level = levelAt(z);
      return {
        x: Math.ceil(level.width / level.tileWidth),
        y: Math.ceil(level.height / level.tileHeight),
      };
    },
    fetchTile: async (z, x, y, { signal }): Promise<PlanarTile> => {
      const level = levelAt(z);
      const w = tileWindow(level, x, y);
      const width = w.colEnd - w.colStart;
      const height = w.rowEnd - w.rowStart;
      const arr = level.array as zarr.Array<zarr.NumberDataType, zarr.Readable>;
      const { data, shape } = await zarr.get(
        arr,
        selectionFor(level, roles, w),
        {
          signal,
        },
      );
      const expected =
        bandAxis === null ? [height, width] : [bandCount, height, width];
      if (
        shape.length !== expected.length ||
        shape.some((n, i) => n !== expected[i])
      ) {
        throw new Error(
          `tile (${z}, ${x}, ${y}) read as [${shape.join(", ")}], expected [${expected.join(", ")}]`,
        );
      }
      const size = width * height;
      const planes: PlanarTile["planes"] = [];
      for (let b = 0; b < bandCount; b++) {
        const slab =
          bandAxis === null ? data : data.subarray(b * size, (b + 1) * size);
        planes.push(toPlane(slab, dtype));
      }
      return { width, height, planes, mask: null };
    },
  };
}
