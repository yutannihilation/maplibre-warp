import type { ProjectionDefinition } from "@developmentseed/proj";
import { projectionFunctions } from "@yutannihilation/maplibre-warp-raster";
import { describe, expect, it } from "vitest";
import type { ZarrLevel } from "../src/zarr-tileset.js";
import { tileWindow, zarrToDescriptor } from "../src/zarr-tileset.js";

const wgs84: ProjectionDefinition = {
  title: "WGS 84",
  projName: "longlat",
  ellps: "WGS84",
  datumCode: "WGS84",
  units: "degree",
  a: 6378137,
} as ProjectionDefinition;

/** A level without an array: the tileset only reads the geometry. */
const level = (path: string, size: number, tile: number): ZarrLevel => ({
  path,
  array: {} as never,
  affine: [360 / size, 0, -180, 0, -360 / size, 90],
  width: size,
  height: size / 2,
  tileWidth: tile,
  tileHeight: tile,
});

describe("zarrToDescriptor", () => {
  it("orders levels coarsest first and sizes tiles by chunk", () => {
    const fns = projectionFunctions(wgs84);
    const descriptor = zarrToDescriptor(
      [level("0", 1440, 256), level("1", 720, 128), level("2", 360, 64)],
      fns,
    );
    expect(descriptor.levels).toHaveLength(3);
    expect(descriptor.levels[0]).toMatchObject({
      tileWidth: 64,
      tileHeight: 64,
      matrixWidth: 6,
      matrixHeight: 3,
    });
    expect(descriptor.levels[2]).toMatchObject({
      tileWidth: 256,
      matrixWidth: 6,
      matrixHeight: 3,
    });
    // Coarse pixels are bigger.
    expect(descriptor.levels[0]!.metersPerPixel).toBeGreaterThan(
      descriptor.levels[2]!.metersPerPixel,
    );
    expect(descriptor.projectedBounds).toEqual([-180, -90, 180, 90]);
    expect(descriptor.projectTo3857).toBe(fns.projectTo3857);
  });

  it("needs at least one level", () => {
    expect(() => zarrToDescriptor([], projectionFunctions(wgs84))).toThrow(
      RangeError,
    );
  });
});

describe("tileWindow", () => {
  const l = level("0", 1000, 256);

  it("covers whole chunks inside the array", () => {
    expect(tileWindow(l, 1, 0)).toEqual({
      rowStart: 0,
      rowEnd: 256,
      colStart: 256,
      colEnd: 512,
    });
  });

  it("clips the last row and column of chunks at the array edge", () => {
    // 1000 wide: the fourth chunk column holds 232 pixels; 500 tall: the
    // second chunk row holds 244.
    expect(tileWindow(l, 3, 1)).toEqual({
      rowStart: 256,
      rowEnd: 500,
      colStart: 768,
      colEnd: 1000,
    });
  });

  it("rejects tiles outside the grid", () => {
    expect(() => tileWindow(l, 4, 0)).toThrow(RangeError);
    expect(() => tileWindow(l, 0, 2)).toThrow(RangeError);
    expect(() => tileWindow(l, -1, 0)).toThrow(RangeError);
    expect(() => tileWindow(l, 0.5, 0)).toThrow(RangeError);
  });
});
