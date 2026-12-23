import type { ProjectionDefinition } from "@developmentseed/proj";
import { UnrecoverableSourceError } from "@yutannihilation/maplibre-warp-raster";
import { describe, expect, it, vi } from "vitest";
import * as zarr from "zarrita";
import type { ZarrLayerProps } from "../src/zarr-layer.js";
import { ZarrLayer } from "../src/zarr-layer.js";
import {
  createArray,
  createGroup,
  pyramidArrays,
  pyramidAttrs,
} from "./helpers.js";

const wgs84: ProjectionDefinition = {
  title: "WGS 84",
  projName: "longlat",
  ellps: "WGS84",
  datumCode: "WGS84",
  units: "degree",
  a: 6378137,
} as ProjectionDefinition;

/** A GL stub: constants read back as their names, calls are no-ops. */
function stubGl(): WebGL2RenderingContext {
  return new Proxy(
    {},
    {
      get: (_target, name) => {
        if (typeof name !== "string") {
          return undefined;
        }
        if (name === "createTexture") {
          return () => ({ name: "texture" });
        }
        return /^[a-z]/.test(name) ? () => {} : name;
      },
    },
  ) as unknown as WebGL2RenderingContext;
}

type Opened = NonNullable<Awaited<ReturnType<ZarrLayer["openSource"]>>>;

/** Run the protected hooks of a layer. */
function hooks(layer: ZarrLayer) {
  const l = layer as unknown as {
    openSource(ctx: object): Promise<Opened | null>;
    createSource(ctx: object): Promise<unknown>;
    onSourceOpened(info: object): void;
  };
  const ctx = (signal = new AbortController().signal) => ({
    gl: stubGl(),
    map: {},
    signal,
  });
  return {
    open: (signal?: AbortSignal) => l.openSource(ctx(signal)),
    create: (signal?: AbortSignal) => l.createSource(ctx(signal)),
    opened: (info: object) => l.onSourceOpened(info),
  };
}

const epsgResolver = vi.fn(async (code: number) => {
  if (code !== 4326) {
    throw new Error(`no definition for ${code}`);
  }
  return wgs84;
});

async function pyramid(attrs = pyramidAttrs()) {
  return createGroup(attrs, pyramidArrays());
}

const layer = (props: Partial<ZarrLayerProps> & Pick<ZarrLayerProps, "zarr">) =>
  new ZarrLayer({ id: "z", epsgResolver, rescale: [0, 30000], ...props });

describe("ZarrLayer.openSource", () => {
  it("describes a multiscale group: CRS, levels, layout and tiles", async () => {
    const { group } = await pyramid();
    const z = layer({ zarr: group, bands: [0, 1, 2] });
    const source = (await hooks(z).open())!;
    expect(epsgResolver).toHaveBeenCalledWith(4326);
    expect(source.projection).toBe(wgs84);
    // Coarsest first: level 1 (90 × 180) then level 0 (180 × 360).
    expect(source.descriptor.levels).toHaveLength(2);
    expect(source.descriptor.levels[0]).toMatchObject({
      tileWidth: 64,
      tileHeight: 64,
      matrixWidth: 3,
      matrixHeight: 2,
    });
    expect(source.descriptor.levels[1]).toMatchObject({
      matrixWidth: 6,
      matrixHeight: 3,
    });
    expect(source.descriptor.projectedBounds).toEqual([-180, -90, 180, 90]);
    expect(source.layout).toMatchObject({
      bandCount: 3,
      kind: "unorm",
      bits: 16,
      nodata: null,
    });
    expect(source.layout.resolveBands()).toEqual([0, 1, 2]);
    expect(source.tiles.tileCount(0)).toEqual({ x: 3, y: 2 });
    const tile = await source.tiles.fetchTile(0, 2, 1, {
      signal: new AbortController().signal,
    });
    // The coarse level's last chunk column holds 180 − 128 = 52 pixels.
    expect(tile).toMatchObject({ width: 52, height: 26 });
    // Coarse value at (band 2, row 64, col 128) = fill(2, 128, 256).
    expect(tile.planes[2]![0]).toBe(2 * 10000 + 128 * 100 + 256);
    expect(z.source).toBe(group);
  });

  it("opens a single-resolution array passed directly", async () => {
    const { store } = await createGroup({}, []);
    const arr = await createArray(zarr.root(store), {
      path: "dem",
      shape: [180, 360],
      chunkShape: [90, 90],
      dtype: "float32",
      dimensionNames: ["y", "x"],
      attributes: {
        "proj:code": "EPSG:4326",
        "spatial:dimensions": ["y", "x"],
        "spatial:transform": [1, 0, -180, 0, -1, 90],
        "spatial:shape": [180, 360],
        _FillValue: -9999,
      },
      fillValue: -9999,
      fill: (r, c) => r + c,
    });
    const z = layer({
      zarr: arr,
      contour: { thresholds: [100], fill: "none" },
    });
    const source = (await hooks(z).open())!;
    expect(source.descriptor.levels).toHaveLength(1);
    expect(source.layout).toMatchObject({
      bandCount: 1,
      kind: "float",
      nodata: -9999,
    });
    expect(source.tiles.tileCount(0)).toEqual({ x: 4, y: 2 });
  });

  it("merges the parent group's attributes when `variable` names an array", async () => {
    const { group } = await createGroup(
      {
        "proj:code": "EPSG:4326",
        "spatial:dimensions": ["y", "x"],
        "spatial:transform": [1, 0, -180, 0, -1, 90],
        "spatial:shape": [180, 360],
      },
      [
        {
          path: "embeddings",
          shape: [2, 4, 180, 360],
          chunkShape: [1, 4, 64, 64],
          dtype: "int8",
          dimensionNames: ["time", "band", "y", "x"],
          attributes: { scale_factor: 0.5 },
          fill: (t, b) => t * 10 + b,
        },
      ],
    );
    const z = layer({
      zarr: group,
      variable: "embeddings",
      selection: { time: 1 },
      bands: [3, 2, 1],
      rescale: [-127, 127],
    });
    const source = (await hooks(z).open())!;
    expect(source.layout).toMatchObject({
      bandCount: 4,
      kind: "sint",
      bits: 8,
    });
    expect(source.layout.scales).toEqual([0.5, 0.5, 0.5, 0.5]);
    const tile = await source.tiles.fetchTile(0, 0, 0, {
      signal: new AbortController().signal,
    });
    expect(tile.planes).toHaveLength(4);
    expect(tile.planes[3]![0]).toBe(13);
    expect(z.source!.kind).toBe("array");
  });

  it("reads the conventions from `metadata` instead of the store", async () => {
    const { group } = await createGroup(
      { note: "no conventions here" },
      pyramidArrays(),
    );
    const z = layer({
      zarr: group,
      metadata: pyramidAttrs(),
      bands: [0, 1, 2],
    });
    const source = (await hooks(z).open())!;
    expect(source.descriptor.levels).toHaveLength(2);
  });

  it("accepts WKT2 and PROJJSON through parseWkt", async () => {
    const attrs = {
      ...pyramidAttrs(),
      "proj:code": undefined,
      "proj:wkt2":
        'GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433],AUTHORITY["EPSG","4326"]]',
    };
    const { group } = await pyramid(attrs);
    const source = (await hooks(
      layer({ zarr: group, bands: [0, 1, 2] }),
    ).open())!;
    expect(source.projection.units).toMatch(/degree/);
    expect(source.descriptor.levels).toHaveLength(2);
  });

  it("returns null once the signal has aborted", async () => {
    const { group } = await pyramid();
    const ac = new AbortController();
    ac.abort();
    await expect(
      hooks(layer({ zarr: group })).open(ac.signal),
    ).rejects.toMatchObject({
      name: "AbortError",
    });
  });

  it("reports the open store through onZarrLoad", async () => {
    const { group } = await pyramid();
    const onZarrLoad = vi.fn();
    const z = layer({ zarr: group, bands: [0, 1, 2], onZarrLoad });
    const h = hooks(z);
    await h.open();
    const info = {
      projection: wgs84,
      geographicBounds: { west: -180, south: -90, east: 180, north: 90 },
    };
    h.opened(info);
    expect(onZarrLoad).toHaveBeenCalledWith(group, {
      ...info,
      levels: [
        { path: "0", width: 360, height: 180, tileWidth: 64, tileHeight: 64 },
        { path: "1", width: 180, height: 90, tileWidth: 64, tileHeight: 64 },
      ],
      dimensionNames: ["band", "y", "x"],
      bandCount: 3,
    });
  });

  it("goes through the base class with bounds and a working loader", async () => {
    const { group } = await pyramid();
    const z = layer({ zarr: group, bands: [0, 1, 2] });
    const source = (await hooks(z).create()) as {
      wgs84Bounds: number[];
      loadTile(index: object, o: object): Promise<{ upload: unknown }>;
    };
    expect(source.wgs84Bounds[0]).toBeCloseTo(-180, 6);
    expect(source.wgs84Bounds[3]).toBeCloseTo(85.0511, 3);
    const data = await source.loadTile(
      { z: 0, x: 0, y: 0 },
      { signal: new AbortController().signal },
    );
    expect(typeof data.upload).toBe("function");
  });
});

describe("ZarrLayer.openSource refusals", () => {
  const unrecoverable = async (z: ZarrLayer, pattern: RegExp) => {
    const error = await hooks(z)
      .open()
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(error).toBeInstanceOf(UnrecoverableSourceError);
    expect((error as Error).message).toMatch(pattern);
  };

  it("missing conventions", async () => {
    const { group } = await createGroup({}, pyramidArrays());
    await unrecoverable(layer({ zarr: group }), /spatial:dimensions/);
  });

  it("a level whose array disagrees with spatial:shape", async () => {
    const attrs = pyramidAttrs();
    (attrs.multiscales as { layout: Array<Record<string, unknown>> })
      .layout[1]!["spatial:shape"] = [90, 181];
    const { group } = await pyramid(attrs);
    await unrecoverable(
      layer({ zarr: group, bands: [0, 1, 2] }),
      /level 1 .*181/,
    );
  });

  it("levels of different dtypes", async () => {
    const arrays = pyramidArrays();
    arrays[1]!.dtype = "float32";
    const { group } = await createGroup(pyramidAttrs(), arrays);
    await unrecoverable(layer({ zarr: group, bands: [0, 1, 2] }), /dtype/);
  });

  it("an unpinned extra dimension and a pin outside the shape", async () => {
    const arrays = pyramidArrays().map((a) => ({
      ...a,
      shape: [2, ...a.shape],
      chunkShape: [1, ...a.chunkShape],
      dimensionNames: ["time", ...a.dimensionNames!],
      fill: undefined,
    }));
    const { group } = await createGroup(pyramidAttrs(), arrays);
    await unrecoverable(layer({ zarr: group, bands: [0, 1, 2] }), /unpinned/);
    await unrecoverable(
      layer({ zarr: group, bands: [0, 1, 2], selection: { time: 2 } }),
      /time.*2.*outside/,
    );
  });

  it("a dtype no texture can hold", async () => {
    const arrays = pyramidArrays().map((a) => ({
      ...a,
      dtype: "int64" as never,
      fill: undefined,
    }));
    const { group } = await createGroup(pyramidAttrs(), arrays);
    await unrecoverable(layer({ zarr: group, bands: [0, 1, 2] }), /int64/);
  });

  it("a non-EPSG code", async () => {
    const { group } = await pyramid({
      ...pyramidAttrs(),
      "proj:code": "ESRI:102003",
    });
    await unrecoverable(layer({ zarr: group, bands: [0, 1, 2] }), /ESRI/);
  });

  it("`variable` on a store that opened as an array", async () => {
    const { store } = await createGroup({}, []);
    const arr = await createArray(zarr.root(store), {
      path: "a",
      shape: [2, 2],
      chunkShape: [2, 2],
    });
    await unrecoverable(layer({ zarr: arr, variable: "x" }), /variable/);
  });

  it("options the layout refuses, from the base class", async () => {
    const { group } = await pyramid();
    await expect(
      hooks(layer({ zarr: group, bands: [0, 1, 7] })).create(),
    ).rejects.toBeInstanceOf(UnrecoverableSourceError);
  });

  it("leaves store errors to the retry path", async () => {
    const { group } = await pyramid();
    const broken = new Proxy(group, {
      get: (target, name) =>
        name === "resolve"
          ? () => {
              throw new Error("network down");
            }
          : Reflect.get(target, name),
    });
    const error = await hooks(layer({ zarr: broken, bands: [0, 1, 2] }))
      .open()
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(UnrecoverableSourceError);
  });
});
