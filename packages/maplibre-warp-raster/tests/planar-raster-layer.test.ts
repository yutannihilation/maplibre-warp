import type { ProjectionDefinition } from "@developmentseed/proj";
import { describe, expect, it, vi } from "vitest";
import type {
  PlanarRasterLayerProps,
  PlanarSource,
} from "../src/planar-raster-layer.js";
import { PlanarRasterLayer } from "../src/planar-raster-layer.js";
import { projectionFunctions } from "../src/projection-functions.js";
import { UnrecoverableSourceError } from "../src/raster-custom-layer.js";
import { validateBandList } from "../src/renderer/imagery.js";
import type {
  PlanarTile,
  PlanarTileSource,
  SampleLayout,
} from "../src/renderer/sample-layout.js";
import { AffineTileset } from "../src/tileset/affine-tileset.js";
import { AffineTilesetLevel } from "../src/tileset/affine-tileset-level.js";

/** A GL stub: constants read back as their names, calls are no-ops. */
function stubGl(): WebGL2RenderingContext {
  return new Proxy(
    {},
    {
      get: (_target, name: string) => {
        if (name === "createTexture") {
          return () => ({ name: "texture" });
        }
        if (/^[a-z]/.test(name)) {
          return () => {};
        }
        return name;
      },
    },
  ) as unknown as WebGL2RenderingContext;
}

const wgs84: ProjectionDefinition = {
  title: "WGS 84",
  projName: "longlat",
  ellps: "WGS84",
  datumCode: "WGS84",
  units: "degree",
  a: 6378137,
} as ProjectionDefinition;

/** An 8-bit unsigned layout: imagery needs no stretch, contours work too. */
function layout(bandCount = 1): SampleLayout {
  return {
    bandCount,
    bits: 8,
    kind: "unorm",
    nodata: null,
    scales: [],
    offsets: [],
    colormap: null,
    resolveBands: (bands) => {
      if (bands === undefined) {
        if (bandCount === 1) {
          return [0];
        }
        throw new RangeError(`a ${bandCount}-band raster has no default`);
      }
      validateBandList(bands, bandCount);
      return [...bands];
    },
    colorConversion: (n) => (n >= 3 ? "rgb" : "gray"),
  };
}

/** A whole-world level in WGS 84: 360 × 180 pixels of one degree. */
function worldSource(overrides: Partial<PlanarSource> = {}): PlanarSource & {
  fetchTile: ReturnType<typeof vi.fn>;
} {
  const fns = projectionFunctions(wgs84);
  const descriptor = new AffineTileset({
    levels: [
      new AffineTilesetLevel({
        affine: [1, 0, -180, 0, -1, 90],
        arrayWidth: 360,
        arrayHeight: 180,
        tileWidth: 90,
        tileHeight: 90,
        mpu: fns.mpu,
      }),
    ],
    ...fns,
  });
  const fetchTile = vi.fn(
    async (): Promise<PlanarTile> => ({
      width: 90,
      height: 90,
      planes: [new Uint8Array(90 * 90)],
      mask: null,
    }),
  );
  const tiles: PlanarTileSource = {
    tileCount: () => ({ x: 4, y: 2 }),
    fetchTile,
  };
  return {
    projection: wgs84,
    descriptor,
    layout: layout(),
    tiles,
    ...overrides,
    fetchTile,
  };
}

/** A layer over a canned source, exposing the protected hooks. */
class StubLayer extends PlanarRasterLayer {
  opened: unknown[] = [];
  constructor(
    props: PlanarRasterLayerProps,
    private readonly source: PlanarSource | null = null,
  ) {
    super(props);
  }
  protected async openSource(): Promise<PlanarSource | null> {
    return this.source;
  }
  protected override onSourceOpened(info: unknown): void {
    this.opened.push(info);
  }
  open(gl = stubGl(), signal = new AbortController().signal) {
    return this.createSource({ gl, signal, map: {} as never });
  }
}

describe("PlanarRasterLayer prerender", () => {
  it("is a no-op before the source has opened", () => {
    const layer = new StubLayer({ id: "p" });
    const gl = {} as WebGL2RenderingContext;
    const args = {} as Parameters<StubLayer["prerender"]>[1];
    expect(() => layer.prerender(gl, args)).not.toThrow();
  });

  it("creates the layer-wide textures before uploading tiles", () => {
    // Tiles built in this frame reference the colormap and contour colours,
    // so `prepare` must run first: the other way round, every palette or
    // contour tile would fail with "call prepare(gl) first".
    const calls: string[] = [];
    const layer = new StubLayer({ id: "o" });
    // Both are private and only exist once the source has opened.
    Object.assign(layer as object, {
      renderer: { prepare: () => calls.push("prepare") },
      scheduler: { uploadPending: () => calls.push("upload") },
    });
    const gl = {} as WebGL2RenderingContext;
    layer.prerender(gl, {} as Parameters<StubLayer["prerender"]>[1]);
    expect(calls).toEqual(["prepare", "upload"]);
  });

  it("logs a failed prepare instead of throwing out of MapLibre's render loop", () => {
    const error = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    try {
      const layer = new StubLayer({ id: "q" });
      const prepare = vi.fn(() => {
        throw new Error("Failed to create WebGL texture");
      });
      (layer as unknown as { renderer: { prepare: () => void } }).renderer = {
        prepare,
      };
      const gl = {} as WebGL2RenderingContext;
      const args = {} as Parameters<StubLayer["prerender"]>[1];
      expect(() => layer.prerender(gl, args)).not.toThrow();
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(error).toHaveBeenCalledTimes(1);
      expect(String(error.mock.calls[0]?.[0])).toContain("[q]");
    } finally {
      error.mockRestore();
    }
  });
});

describe("PlanarRasterLayer contour configuration", () => {
  it("fails fast in the constructor on any contour configuration error", () => {
    expect(
      () =>
        new StubLayer({
          id: "a",
          contour: { thresholds: [1, 2], bands: { colors: ["red", "#fff"] } },
        }),
    ).toThrow(RangeError);
    expect(
      () =>
        new StubLayer({
          id: "b",
          contour: { thresholds: [1], fill: "none", lines: false },
        }),
    ).toThrow(RangeError);
    expect(
      () =>
        new StubLayer({
          id: "c",
          contour: { thresholds: Array.from({ length: 65 }, (_, i) => i) },
        }),
    ).toThrow(RangeError);
  });

  it("exposes the band model with colours before the source is opened", () => {
    const layer = new StubLayer({
      id: "d",
      contour: {
        thresholds: [100, 200],
        bands: { colors: ["#000"], includeUpper: false },
      },
    });
    expect(layer.getBands()).toEqual([
      { band: 0, min: 100, max: 200, color: "#000" },
    ]);
    expect(new StubLayer({ id: "e" }).getBands()).toEqual([]);
  });

  it("exposes the gradient model instead when the fill is a gradient", () => {
    const layer = new StubLayer({
      id: "d2",
      contour: {
        thresholds: [100, 150, 200],
        fill: "gradient",
        bands: { colors: ["#000", "#fff"] },
      },
    });
    expect(layer.getBands()).toEqual([]);
    expect(layer.getGradient()).toEqual({
      min: 100,
      max: 200,
      stops: ["#000", "#fff"],
    });
    // A copy: mutating it does not reach the layer.
    layer.getGradient()!.stops.push("#f00");
    expect(layer.getGradient()!.stops).toHaveLength(2);
    expect(new StubLayer({ id: "e2" }).getGradient()).toBeNull();
  });

  describe("setContour", () => {
    const initial = {
      thresholds: [100, 200],
      bands: { colors: ["#000", "#fff"] },
    };

    it("replaces the options before the layer is added", () => {
      const layer = new StubLayer({ id: "f", contour: initial });
      layer.setContour({
        thresholds: [1, 2, 3],
        bands: { colors: (t) => `rgb(${Math.round(t * 255)}, 0, 0)` },
      });
      expect(layer.getBands().map((b) => b.color)).toEqual([
        "rgb(0, 0, 0)",
        "rgb(128, 0, 0)",
        "rgb(255, 0, 0)",
      ]);
    });

    it("switches the fill mode before the layer is added", () => {
      const layer = new StubLayer({ id: "f2", contour: initial });
      layer.setContour({ ...initial, fill: "gradient" });
      expect(layer.getBands()).toEqual([]);
      expect(layer.getGradient()).toEqual({
        min: 100,
        max: 200,
        stops: ["#000", "#fff"],
      });
      layer.setContour({ thresholds: [100], fill: "none" });
      expect(layer.getBands()).toEqual([]);
      expect(layer.getGradient()).toBeNull();
    });

    it("validates the new options and keeps the old ones on failure", () => {
      const layer = new StubLayer({ id: "g", contour: initial });
      expect(() =>
        layer.setContour({ thresholds: [2, 1], bands: initial.bands }),
      ).toThrow(RangeError);
      expect(layer.getBands()).toHaveLength(2);
    });

    it("refuses on a layer created without contour", () => {
      const layer = new StubLayer({ id: "h" });
      expect(() => layer.setContour(initial)).toThrow(RangeError);
      expect(layer.getBands()).toEqual([]);
    });

    it("checks the band against the open source and forwards to the renderer", async () => {
      const layer = new StubLayer(
        { id: "h2", contour: initial },
        worldSource({ layout: layout(2) }),
      );
      await layer.open();
      const renderer = (
        layer as unknown as { renderer: { updateContour: unknown } }
      ).renderer;
      const updateContour = vi.fn();
      renderer.updateContour = updateContour;
      expect(() => layer.setContour({ ...initial, band: 2 })).toThrow(
        /out of range/,
      );
      layer.setContour({ ...initial, band: 1 });
      expect(updateContour).toHaveBeenCalledTimes(1);
      expect(updateContour.mock.calls[0]![0]).toMatchObject({ band: 1 });
    });
  });
});

describe("PlanarRasterLayer imagery configuration", () => {
  it("fails fast in the constructor on a malformed selection or stretch", () => {
    expect(() => new StubLayer({ id: "i1", bands: [0, 1] })).toThrow(
      RangeError,
    );
    expect(() => new StubLayer({ id: "i2", bands: [-1] })).toThrow(RangeError);
    expect(() => new StubLayer({ id: "i3", rescale: [2000, 0] })).toThrow(
      RangeError,
    );
    expect(
      () =>
        new StubLayer({
          id: "i4",
          bands: [4, 2, 1],
          rescale: [
            [0, 1],
            [0, 1],
          ],
        }),
    ).toThrow(RangeError);
  });

  it("accepts what only the source can check, deferring the rest", () => {
    // Band 12 may or may not exist: that is checked when the source opens.
    expect(
      () => new StubLayer({ id: "i5", bands: [12], rescale: [0, 1] }),
    ).not.toThrow();
  });

  it("setBands and setRescale validate before the layer is added", () => {
    const layer = new StubLayer({ id: "i6", bands: [4, 2, 1] });
    expect(() => layer.setBands([6, 4, 2], [0, 3000])).not.toThrow();
    expect(() => layer.setBands([0, 1])).toThrow(RangeError);
    expect(() => layer.setRescale([1, 0])).toThrow(RangeError);
    // Three pairs no longer fit once a single band is selected.
    layer.setRescale([
      [0, 1],
      [0, 1],
      [0, 1],
    ]);
    expect(() => layer.setBands([6])).toThrow(/1 colour channel/);
    expect(() => layer.setRescale(undefined)).not.toThrow();
  });

  it("refuses on a layer created with contour", () => {
    const layer = new StubLayer({
      id: "i7",
      contour: { thresholds: [1], fill: "none" },
    });
    expect(() => layer.setBands([0])).toThrow(RangeError);
    expect(() => layer.setRescale([0, 1])).toThrow(RangeError);
  });

  it("validates against the open source and forwards to the renderer", async () => {
    const layer = new StubLayer(
      { id: "i8", bands: [0], rescale: [0, 1] },
      worldSource({ layout: layout(2) }),
    );
    await layer.open();
    const renderer = (
      layer as unknown as { renderer: { updateImagery: unknown } }
    ).renderer;
    const updateImagery = vi.fn();
    renderer.updateImagery = updateImagery;
    layer.setBands([1]);
    expect(updateImagery).toHaveBeenCalledWith({ bands: [1], rescale: [0, 1] });
  });
});

describe("PlanarRasterLayer createSource", () => {
  it("returns null when the subclass opens nothing", async () => {
    const layer = new StubLayer({ id: "n" }, null);
    expect(await layer.open()).toBeNull();
    expect(layer.opened).toEqual([]);
  });

  it("returns null when the open was aborted meanwhile", async () => {
    const layer = new StubLayer({ id: "n2" }, worldSource());
    const ac = new AbortController();
    ac.abort();
    expect(await layer.open(stubGl(), ac.signal)).toBeNull();
    expect(layer.opened).toEqual([]);
  });

  it("builds the source with bounds clamped for Web Mercator, reporting the true extent", async () => {
    const source = worldSource();
    const layer = new StubLayer({ id: "s" }, source);
    const result = (await layer.open())!;
    expect(result.descriptor).toBe(source.descriptor);
    const [west, south, east, north] = result.wgs84Bounds;
    expect(west).toBeCloseTo(-180, 6);
    expect(east).toBeCloseTo(180, 6);
    expect(south).toBeCloseTo(-85.0511, 3);
    expect(north).toBeCloseTo(85.0511, 3);
    expect(layer.opened).toHaveLength(1);
    expect(layer.opened[0]).toMatchObject({
      projection: wgs84,
      geographicBounds: { west: -180, south: -90, east: 180, north: 90 },
    });
  });

  it("loads a tile through the renderer and the subclass's tile source", async () => {
    const source = worldSource();
    const layer = new StubLayer({ id: "t" }, source);
    const result = (await layer.open())!;
    const signal = new AbortController().signal;
    const data = await result.loadTile({ x: 1, y: 0, z: 0 }, { signal });
    expect(typeof data.upload).toBe("function");
    expect(source.fetchTile).toHaveBeenCalledTimes(1);
    expect(source.fetchTile.mock.calls[0]!.slice(0, 3)).toEqual([0, 1, 0]);
  });

  it("rejects options the source cannot satisfy without a retry", async () => {
    // Two bands and no default composite: a RangeError from the renderer.
    const layer = new StubLayer(
      { id: "u" },
      worldSource({ layout: layout(2) }),
    );
    await expect(layer.open()).rejects.toBeInstanceOf(UnrecoverableSourceError);
    expect(layer.opened).toEqual([]);
    // A band outside the source, likewise.
    const outside = new StubLayer(
      { id: "u2", bands: [5], rescale: [0, 1] },
      worldSource(),
    );
    await expect(outside.open()).rejects.toThrow(/out of range/);
  });

  it("releases the previous renderer when the source is opened again", async () => {
    const layer = new StubLayer({ id: "v" }, worldSource());
    const gl = stubGl();
    await layer.open(gl);
    const destroy = vi.fn();
    (layer as unknown as { renderer: { destroy: unknown } }).renderer.destroy =
      destroy;
    await layer.open(gl);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(destroy.mock.calls[0]![0]).toBe(gl);
  });
});
