import { describe, expect, it, vi } from "vitest";
import * as zarr from "zarrita";
import type { DimensionRoles } from "../src/dimensions.js";
import { createTileSource } from "../src/zarr-tiles.js";
import type { ZarrLevel } from "../src/zarr-tileset.js";
import type { ArraySpec } from "./helpers.js";
import { createArray } from "./helpers.js";

/** A level over `arr`: the chunk grid is the tile grid. */
function levelOf(
  arr: zarr.Array<zarr.DataType, zarr.Readable>,
  yAxis: number,
  xAxis: number,
): ZarrLevel {
  return {
    path: ".",
    array: arr,
    affine: [1, 0, 0, 0, -1, 0],
    width: arr.shape[xAxis]!,
    height: arr.shape[yAxis]!,
    tileWidth: arr.chunks[xAxis]!,
    tileHeight: arr.chunks[yAxis]!,
  };
}

const roles = (
  yAxis: number,
  xAxis: number,
  bandAxis: number | null,
  bandCount: number,
  pins: Array<[number, number]> = [],
): DimensionRoles => ({
  yAxis,
  xAxis,
  bandAxis,
  pins: new Map(pins),
  bandCount,
});

const signal = () => new AbortController().signal;

/** `[2, 5, 7]` uint16, chunks of 3 rows × 4 columns, value = b·100 + r·10 + c. */
const bandYX: ArraySpec = {
  path: "a",
  shape: [2, 5, 7],
  chunkShape: [2, 3, 4],
  dimensionNames: ["band", "y", "x"],
  fill: (b, r, c) => b * 100 + r * 10 + c,
};

describe("createTileSource", () => {
  it("reads one chunk as band planes", async () => {
    const arr = await createArray(zarr.root(), bandYX);
    const source = createTileSource(
      [levelOf(arr, 1, 2)],
      roles(1, 2, 0, 2),
      "uint16",
    );
    expect(source.tileCount(0)).toEqual({ x: 2, y: 2 });
    const tile = await source.fetchTile(0, 0, 0, { signal: signal() });
    expect(tile).toMatchObject({ width: 4, height: 3, mask: null });
    expect(tile.planes).toHaveLength(2);
    expect(Array.from(tile.planes[0]!)).toEqual([
      0, 1, 2, 3, 10, 11, 12, 13, 20, 21, 22, 23,
    ]);
    expect(Array.from(tile.planes[1]!)).toEqual(
      [0, 1, 2, 3, 10, 11, 12, 13, 20, 21, 22, 23].map((v) => v + 100),
    );
    expect(tile.planes[0]).toBeInstanceOf(Uint16Array);
  });

  it("clips the tile at the array edge", async () => {
    const arr = await createArray(zarr.root(), bandYX);
    const source = createTileSource(
      [levelOf(arr, 1, 2)],
      roles(1, 2, 0, 2),
      "uint16",
    );
    const tile = await source.fetchTile(0, 1, 1, { signal: signal() });
    expect(tile).toMatchObject({ width: 3, height: 2 });
    expect(Array.from(tile.planes[1]!)).toEqual([134, 135, 136, 144, 145, 146]);
  });

  it("pins the selected index of every non-spatial, non-band axis", async () => {
    const arr = await createArray(zarr.root(), {
      path: "t",
      shape: [2, 2, 5, 7],
      chunkShape: [1, 2, 3, 4],
      dimensionNames: ["time", "band", "y", "x"],
      fill: (t, b, r, c) => t * 1000 + b * 100 + r * 10 + c,
    });
    const source = createTileSource(
      [levelOf(arr, 2, 3)],
      roles(2, 3, 1, 2, [[0, 1]]),
      "uint16",
    );
    const tile = await source.fetchTile(0, 0, 0, { signal: signal() });
    expect(tile.planes).toHaveLength(2);
    expect(tile.planes[0]![0]).toBe(1000);
    expect(tile.planes[1]![5]).toBe(1111);
  });

  it("yields one plane for an array without a band axis", async () => {
    const arr = await createArray(zarr.root(), {
      path: "p",
      shape: [5, 7],
      chunkShape: [3, 4],
      dimensionNames: ["y", "x"],
      fill: (r, c) => r * 10 + c,
    });
    const source = createTileSource(
      [levelOf(arr, 0, 1)],
      roles(0, 1, null, 1),
      "uint16",
    );
    const tile = await source.fetchTile(0, 1, 0, { signal: signal() });
    expect(tile).toMatchObject({ width: 3, height: 3 });
    expect(tile.planes).toHaveLength(1);
    expect(Array.from(tile.planes[0]!)).toEqual([
      4, 5, 6, 14, 15, 16, 24, 25, 26,
    ]);
  });

  it("narrows float64 planes to float32", async () => {
    const arr = await createArray(zarr.root(), {
      ...bandYX,
      dtype: "float64",
      fill: (b, r, c) => b + r / 10 + c / 100,
    });
    const source = createTileSource(
      [levelOf(arr, 1, 2)],
      roles(1, 2, 0, 2),
      "float64",
    );
    const tile = await source.fetchTile(0, 0, 0, { signal: signal() });
    expect(tile.planes[0]).toBeInstanceOf(Float32Array);
    expect(tile.planes[1]![1]).toBeCloseTo(1.01, 5);
  });

  it("reads a missing chunk as the fill value", async () => {
    const arr = await createArray(zarr.root(), {
      ...bandYX,
      fillValue: 7,
      fill: undefined,
    });
    const source = createTileSource(
      [levelOf(arr, 1, 2)],
      roles(1, 2, 0, 2),
      "uint16",
    );
    const tile = await source.fetchTile(0, 0, 0, { signal: signal() });
    expect(Array.from(tile.planes[0]!)).toEqual(Array(12).fill(7));
  });

  it("maps z = 0 to the coarsest level", async () => {
    const root = zarr.root();
    const fine = await createArray(root, bandYX);
    const coarse = await createArray(root, {
      ...bandYX,
      path: "c",
      shape: [2, 3, 4],
      chunkShape: [2, 3, 4],
      fill: (b) => b + 50,
    });
    const source = createTileSource(
      [levelOf(fine, 1, 2), levelOf(coarse, 1, 2)],
      roles(1, 2, 0, 2),
      "uint16",
    );
    expect(source.tileCount(0)).toEqual({ x: 1, y: 1 });
    expect(source.tileCount(1)).toEqual({ x: 2, y: 2 });
    const tile = await source.fetchTile(0, 0, 0, { signal: signal() });
    expect(tile.planes[1]![0]).toBe(51);
  });

  it("rejects with an AbortError when the signal is aborted", async () => {
    const arr = await createArray(zarr.root(), bandYX);
    const getChunk = vi.spyOn(arr, "getChunk");
    const source = createTileSource(
      [levelOf(arr, 1, 2)],
      roles(1, 2, 0, 2),
      "uint16",
    );
    const ac = new AbortController();
    ac.abort();
    await expect(
      source.fetchTile(0, 0, 0, { signal: ac.signal }),
    ).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(getChunk).not.toHaveBeenCalled();
  });

  it("reports a result whose shape is not the expected band stack", async () => {
    const arr = await createArray(zarr.root(), bandYX);
    // Three bands claimed for a two-band array.
    const source = createTileSource(
      [levelOf(arr, 1, 2)],
      roles(1, 2, 0, 3),
      "uint16",
    );
    await expect(
      source.fetchTile(0, 0, 0, { signal: signal() }),
    ).rejects.toThrow(/read as \[2, 3, 4\], expected \[3, 3, 4\]/);
  });
});
