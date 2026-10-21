import { Photometric, SampleFormat } from "@cogeotiff/core";
import type { GeoTIFF, Tile } from "@developmentseed/geotiff";
import type { ProjectionDefinition } from "@developmentseed/proj";
import { describe, expect, it, vi } from "vitest";

import { COGLayer } from "../src/cog-layer.js";

const geotiff = "https://example.com/dem.tif";

describe("COGLayer opacity", () => {
  it("defaults to 1 and validates the range", () => {
    expect(new COGLayer({ id: "o1", geotiff }).opacity).toBe(1);
    expect(new COGLayer({ id: "o2", geotiff, opacity: 0.25 }).opacity).toBe(
      0.25,
    );
    expect(() => new COGLayer({ id: "o3", geotiff, opacity: 1.5 })).toThrow(
      RangeError,
    );
    expect(() => new COGLayer({ id: "o4", geotiff, opacity: NaN })).toThrow(
      RangeError,
    );
  });

  it("setOpacity replaces the value and rejects out-of-range input", () => {
    const layer = new COGLayer({ id: "o5", geotiff });
    layer.setOpacity(0.5);
    expect(layer.opacity).toBe(0.5);
    expect(() => layer.setOpacity(-0.1)).toThrow(RangeError);
    expect(layer.opacity).toBe(0.5);
  });
});

describe("COGLayer options", () => {
  it("validates contour and imagery options in the constructor", () => {
    expect(
      () =>
        new COGLayer({
          id: "a",
          geotiff,
          contour: { thresholds: [1], fill: "none", lines: false },
        }),
    ).toThrow(RangeError);
    expect(() => new COGLayer({ id: "b", geotiff, bands: [0, 1] })).toThrow(
      RangeError,
    );
  });

  it("has no source before the COG has opened", () => {
    expect(new COGLayer({ id: "c", geotiff }).source).toBeUndefined();
  });
});

const wgs84: ProjectionDefinition = {
  title: "WGS 84",
  projName: "longlat",
  ellps: "WGS84",
  datumCode: "WGS84",
  units: "degree",
  a: 6378137,
} as ProjectionDefinition;

/**
 * An opened one-degree world DEM with one overview, as far as `openSource`
 * reads it: tags, georeferencing, the pyramid and the tile fetchers.
 */
function fakeGeoTiff() {
  const tile = (x: number, y: number, size: number): Tile => ({
    x,
    y,
    array: {
      layout: "pixel-interleaved",
      width: size,
      height: size,
      count: 1,
      data: new Float32Array(size * size).fill(10 * x + y),
      mask: null,
      transform: [1, 0, -180, 0, -1, 90],
      crs: 4326,
      nodata: null,
    },
  });
  const image = (size: number, tileSize: number) => ({
    width: 2 * size,
    height: size,
    tileWidth: tileSize,
    tileHeight: tileSize,
    transform: [180 / size, 0, -180, 0, -180 / size, 90] as const,
    tileCount: { x: Math.ceil((2 * size) / tileSize), y: 1 },
    fetchTile: vi.fn(async (x: number, y: number) => tile(x, y, tileSize)),
    fetchTiles: vi.fn(async (xy: Array<[number, number]>) =>
      xy.map(([x, y]) => tile(x, y, tileSize)),
    ),
  });
  const full = image(180, 90);
  const overview = image(90, 90);
  return {
    ...full,
    overviews: [overview],
    full,
    overview,
    crs: 4326,
    cachedTags: {
      sampleFormat: [SampleFormat.Float],
      bitsPerSample: Uint16Array.from([32]),
      samplesPerPixel: 1,
      photometric: Photometric.MinIsBlack,
      colorMap: undefined,
      nodata: -9999,
    },
    scales: [1],
    offsets: [0],
    image: { fetch: vi.fn(async () => null) },
  };
}

describe("COGLayer openSource", () => {
  const open = async (layer: COGLayer, signal?: AbortSignal) =>
    (
      layer as unknown as {
        openSource(ctx: object): Promise<{
          projection: ProjectionDefinition;
          descriptor: { levels: unknown[] };
          layout: { bandCount: number; kind: string; nodata: number | null };
          tiles: {
            tileCount(z: number): { x: number; y: number };
            fetchTile(
              z: number,
              x: number,
              y: number,
              o: { signal: AbortSignal },
            ): Promise<{ width: number; planes: ArrayLike<number>[] }>;
            fetchTiles(
              z: number,
              xy: Array<[number, number]>,
              o: { signal: AbortSignal },
            ): Promise<Array<{ width: number }>>;
          };
        } | null>;
      }
    ).openSource({
      gl: {},
      map: {},
      signal: signal ?? new AbortController().signal,
    });
  const pool = { name: "pool" } as never;

  it("describes the file's CRS, pyramid, samples and tiles", async () => {
    const file = fakeGeoTiff();
    const epsgResolver = vi.fn(async () => wgs84);
    const layer = new COGLayer({
      id: "s",
      geotiff: file as unknown as GeoTIFF,
      epsgResolver,
      pool,
      contour: { thresholds: [1], fill: "none" },
    });
    const source = (await open(layer))!;
    expect(epsgResolver).toHaveBeenCalledWith(4326);
    expect(source.projection).toBe(wgs84);
    // The overview first, then the full image.
    expect(source.descriptor.levels).toHaveLength(2);
    expect(source.layout).toMatchObject({
      bandCount: 1,
      kind: "float",
      nodata: -9999,
    });
    expect(layer.source).toBe(file);
    // A contour layer never reads ExtraSamples.
    expect(file.image.fetch).not.toHaveBeenCalled();

    // Level 0 is the overview, level 1 the full image; tiles come back as
    // band planes, decoded in the given pool and clipped at the edge.
    expect(source.tiles.tileCount(0)).toEqual({ x: 2, y: 1 });
    expect(source.tiles.tileCount(1)).toEqual({ x: 4, y: 1 });
    const signal = new AbortController().signal;
    const tile = await source.tiles.fetchTile(1, 3, 0, { signal });
    expect(file.full.fetchTile).toHaveBeenCalledWith(3, 0, {
      boundless: false,
      pool,
      signal,
    });
    expect(tile.width).toBe(90);
    expect(tile.planes[0]![0]).toBe(30);
    const batch = await source.tiles.fetchTiles(
      0,
      [
        [0, 0],
        [1, 0],
      ],
      { signal },
    );
    expect(file.overview.fetchTiles).toHaveBeenCalledWith(
      [
        [0, 0],
        [1, 0],
      ],
      { boundless: false, pool, signal },
    );
    expect(batch).toHaveLength(2);
  });

  it("reads ExtraSamples for imagery and reports the open file", async () => {
    const file = fakeGeoTiff();
    const onGeoTIFFLoad = vi.fn();
    const layer = new COGLayer({
      id: "s2",
      geotiff: file as unknown as GeoTIFF,
      epsgResolver: async () => wgs84,
      pool,
      rescale: [0, 1],
      onGeoTIFFLoad,
    });
    await open(layer);
    expect(file.image.fetch).toHaveBeenCalledTimes(1);
    // The load callback fires from the base class, after the options have
    // been checked against the file.
    expect(onGeoTIFFLoad).not.toHaveBeenCalled();
    (
      layer as unknown as {
        onSourceOpened(info: object): void;
      }
    ).onSourceOpened({
      projection: wgs84,
      geographicBounds: { west: -180, south: -90, east: 180, north: 90 },
    });
    expect(onGeoTIFFLoad).toHaveBeenCalledWith(file, {
      projection: wgs84,
      geographicBounds: { west: -180, south: -90, east: 180, north: 90 },
    });
  });

  it("returns null once the signal has aborted", async () => {
    const file = fakeGeoTiff();
    const layer = new COGLayer({
      id: "s3",
      geotiff: file as unknown as GeoTIFF,
      epsgResolver: async () => wgs84,
      pool,
      contour: { thresholds: [1], fill: "none" },
    });
    const ac = new AbortController();
    ac.abort();
    expect(await open(layer, ac.signal)).toBeNull();
  });
});
