import { describe, expect, it, vi } from "vitest";
import {
  resolveContourBands,
  resolveContourOptions,
} from "../src/renderer/contour-options.js";
import { validateBandList } from "../src/renderer/imagery.js";
import type { TileTextures } from "../src/renderer/renderer.js";
import { createRenderer } from "../src/renderer/renderer.js";
import type {
  PlanarTile,
  PlanarTileSource,
  SampleLayout,
} from "../src/renderer/sample-layout.js";

/** A texture upload seen by {@link stubGl}: a 2D image, or one array layer. */
interface Upload {
  width: number;
  height: number;
  /** Set for array layers (`texSubImage3D`). */
  layer?: number;
  data: unknown;
}

/**
 * A GL stub: constants read back as their names, calls are no-ops. Pass
 * `uploads` to record every texImage2D / texSubImage3D call.
 */
function stubGl(uploads?: Upload[]): WebGL2RenderingContext {
  return new Proxy(
    {},
    {
      get: (_target, name: string) => {
        if (name === "createTexture") {
          return () => ({ name: "texture" });
        }
        if (name === "getParameter") {
          return (pname: string) => {
            if (pname === "MAX_ARRAY_TEXTURE_LAYERS") {
              return 256;
            }
            throw new Error(
              "getParameter must not be called: GL state is never read back",
            );
          };
        }
        if (uploads && name === "texImage2D") {
          return (
            _t: unknown,
            _l: unknown,
            _if: unknown,
            width: number,
            height: number,
            _b: unknown,
            _f: unknown,
            _ty: unknown,
            data: unknown,
          ) => {
            uploads.push({ width, height, data });
          };
        }
        if (uploads && name === "texSubImage3D") {
          return (
            _t: unknown,
            _l: unknown,
            _x: unknown,
            _y: unknown,
            layer: number,
            width: number,
            height: number,
            _d: unknown,
            _f: unknown,
            _ty: unknown,
            data: unknown,
          ) => {
            uploads.push({ width, height, layer, data });
          };
        }
        if (/^[a-z]/.test(name)) {
          return () => {};
        }
        return name;
      },
    },
  ) as unknown as WebGL2RenderingContext;
}

/** A 256 × 1 RGBA8 colormap, as `parseColormap` would build. */
function fakeColormap(): ImageData {
  return {
    width: 256,
    height: 1,
    data: new Uint8ClampedArray(256 * 4),
  } as ImageData;
}

/**
 * A layout stub. Band defaults and the colour conversion are the source's
 * business (see `layoutFromTags` in the geotiff package), so the stub takes
 * them as data: `defaultBands` is what an unset `bands` resolves to (a
 * one-band layout defaults to `[0]`), `color` overrides the conversion
 * (otherwise RGB for three or more bands, palette with a colormap, grey).
 */
function fakeLayout(options: {
  kind: SampleLayout["kind"];
  bits: SampleLayout["bits"];
  bandCount?: number;
  nodata?: number | null;
  scales?: number[];
  offsets?: number[];
  colormap?: ImageData;
  defaultBands?: number[];
  color?: SampleLayout["colorConversion"] extends (n: number) => infer C
    ? C
    : never;
}): SampleLayout {
  const bandCount = options.bandCount ?? 1;
  const colormap = options.colormap ?? null;
  const defaultBands =
    options.defaultBands ?? (bandCount === 1 ? [0] : undefined);
  return {
    bandCount,
    bits: options.bits,
    kind: options.kind,
    nodata: options.nodata ?? null,
    scales: options.scales ?? Array(bandCount).fill(1),
    offsets: options.offsets ?? Array(bandCount).fill(0),
    colormap,
    resolveBands: (bands) => {
      if (bands !== undefined) {
        validateBandList(bands, bandCount);
        return [...bands];
      }
      if (!defaultBands) {
        throw new RangeError(
          `a ${bandCount}-band raster has no default composite; pass \`bands\``,
        );
      }
      return [...defaultBands];
    },
    colorConversion: (selectedCount) =>
      options.color ??
      (selectedCount >= 3 ? "rgb" : colormap ? "palette" : "gray"),
  };
}

const textures: TileTextures = {
  width: 256,
  height: 128,
  halo: 0,
  texture: {} as WebGLTexture,
  byteLength: 0,
};

const moduleNames = (
  pipeline: ReturnType<ReturnType<typeof createRenderer>["buildPipeline"]>,
) => pipeline.map((m) => m.module.name);

/**
 * A renderer with its layer-wide textures created, as `COGLayer.prerender`
 * does before any tile is built.
 */
function preparedRenderer(
  ...args: Parameters<typeof createRenderer>
): ReturnType<typeof createRenderer> {
  const renderer = createRenderer(...args);
  renderer.prepare(args[1]);
  return renderer;
}

describe("createRenderer for imagery", () => {
  // NAIP as `layoutFromTags` describes it: four 8-bit bands, ExtraSamples
  // = 0, so the default composite is the first three.
  const naip = fakeLayout({
    kind: "unorm",
    bits: 8,
    bandCount: 4,
    defaultBands: [0, 1, 2],
  });
  const maxar = fakeLayout({
    kind: "unorm",
    bits: 16,
    bandCount: 8,
    nodata: 0,
  });
  const seedProps = (renderer: ReturnType<typeof createRenderer>) =>
    renderer.buildPipeline(textures)[0]!.props as {
      channelMap: Int32Array;
      nodata: number | null;
      alphaMax: number;
      nearest: boolean;
    };

  it("draws the layout's default bands", () => {
    const renderer = preparedRenderer(naip, stubGl());
    expect(moduleNames(renderer.buildPipeline(textures))).toEqual([
      "band-texture-float",
    ]);
    expect(Array.from(seedProps(renderer).channelMap)).toEqual([0, 1, 2, -1]);
    // Normalised texture: alpha would already be in [0, 1].
    expect(seedProps(renderer)).toMatchObject({ alphaMax: 1, nearest: false });
  });

  it("composes a uint16 multispectral file with a stretch", () => {
    const renderer = preparedRenderer(maxar, stubGl(), {
      bands: [4, 2, 1],
      rescale: [0, 2000],
    });
    const pipeline = renderer.buildPipeline({
      ...textures,
      mask: {} as WebGLTexture,
    });
    expect(moduleNames(pipeline)).toEqual([
      "band-texture-uint",
      "mask-texture",
      "linear-rescale",
    ]);
    expect(Array.from(seedProps(renderer).channelMap)).toEqual([4, 2, 1, -1]);
    expect(seedProps(renderer)).toMatchObject({ nodata: 0, alphaMax: 65535 });
    expect(Array.from(pipeline[2]!.props.max)).toEqual([2000, 2000, 2000]);
  });

  it("broadcasts a single band to grey, whatever the file's photometric", () => {
    const renderer = preparedRenderer(maxar, stubGl(), {
      bands: [6],
      rescale: [1000, 3600],
    });
    expect(moduleNames(renderer.buildPipeline(textures))).toEqual([
      "band-texture-uint",
      "linear-rescale",
      "black-is-zero",
    ]);
    const green = preparedRenderer(naip, stubGl(), { bands: [1] });
    expect(moduleNames(green.buildPipeline(textures))).toEqual([
      "band-texture-float",
      "black-is-zero",
    ]);
  });

  it("samples palette rasters nearest and looks them up in the colormap", () => {
    const renderer = preparedRenderer(
      fakeLayout({
        kind: "unorm",
        bits: 8,
        colormap: fakeColormap(),
        nodata: 250,
      }),
      stubGl(),
    );
    const pipeline = renderer.buildPipeline(textures);
    expect(moduleNames(pipeline)).toEqual(["band-texture-float", "colormap"]);
    expect(seedProps(renderer)).toMatchObject({
      nearest: true,
      nodata: 250 / 255,
    });
  });

  it("rejects what the layout cannot support, before any tile is loaded", () => {
    // Eight bands and no selection.
    expect(() => createRenderer(maxar, stubGl())).toThrow(RangeError);
    // uint16 without a stretch.
    expect(() => createRenderer(maxar, stubGl(), { bands: [4, 2, 1] })).toThrow(
      /needs `rescale`/,
    );
    expect(() => createRenderer(naip, stubGl(), { bands: [0, 1, 4] })).toThrow(
      /out of range/,
    );
  });

  describe("updateImagery", () => {
    it("re-composes tiles that were built before the change", () => {
      const gl = stubGl();
      const renderer = preparedRenderer(maxar, gl, {
        bands: [4, 2, 1],
        rescale: [0, 2000],
      });
      const built = renderer.buildPipeline(textures);
      const other = renderer.buildPipeline({ ...textures, width: 64 });

      renderer.updateImagery({ bands: [6], rescale: [1000, 3600] });

      // Same arrays, re-filled: the payloads keep pointing at them.
      expect(moduleNames(built)).toEqual([
        "band-texture-uint",
        "linear-rescale",
        "black-is-zero",
      ]);
      expect(Array.from(built[0]!.props.channelMap)).toEqual([6, -1, -1, -1]);
      expect(Array.from(built[1]!.props.min)).toEqual([1000, 1000, 1000]);
      // Every tile shares the style objects, but keeps its own size.
      expect(other[0]!.props.channelMap).toBe(built[0]!.props.channelMap);
      expect(other[1]!.props).toBe(built[1]!.props);
      expect(other[0]!.props.size).toEqual(new Float32Array([64, 128]));
      // Tiles built afterwards share them too.
      expect(renderer.buildPipeline(textures)[1]!.props).toBe(built[1]!.props);
    });

    it("updates a same-shaped chain in place, without rebuilding", () => {
      const gl = stubGl();
      const renderer = preparedRenderer(maxar, gl, {
        bands: [4, 2, 1],
        rescale: [0, 2000],
      });
      const built = renderer.buildPipeline(textures);
      const seedProps = built[0]!.props;
      const rescaleProps = built[1]!.props;

      // A slider drives this at input rate: only the values move.
      renderer.updateImagery({ bands: [6, 4, 2], rescale: [0, 900] });
      expect(built[0]!.props).toBe(seedProps);
      expect(built[1]!.props).toBe(rescaleProps);
      expect(Array.from(seedProps.channelMap)).toEqual([6, 4, 2, -1]);
      expect(Array.from(rescaleProps.max)).toEqual([900, 900, 900]);
      // Tiles built later share the same arrays.
      const later = renderer.buildPipeline(textures);
      expect(later[0]!.props.channelMap).toBe(seedProps.channelMap);
      expect(later[1]!.props).toBe(rescaleProps);
    });

    it("validates against the layout and leaves tiles alone on failure", () => {
      const gl = stubGl();
      const renderer = preparedRenderer(maxar, gl, {
        bands: [4, 2, 1],
        rescale: [0, 2000],
      });
      const built = renderer.buildPipeline(textures);
      expect(() =>
        renderer.updateImagery({ bands: [8], rescale: [0, 1] }),
      ).toThrow(/out of range/);
      expect(() => renderer.updateImagery({ bands: [6] })).toThrow(
        /needs `rescale`/,
      );
      expect(Array.from(built[0]!.props.channelMap)).toEqual([4, 2, 1, -1]);
      expect(moduleNames(built)).toEqual([
        "band-texture-uint",
        "linear-rescale",
      ]);
    });

    it("is refused by the contour renderer", () => {
      const renderer = createRenderer(
        fakeLayout({ kind: "float", bits: 32 }),
        stubGl(),
        { contour: { thresholds: [1], fill: "none" } },
      );
      expect(() => renderer.updateImagery({ bands: [0] })).toThrow(RangeError);
    });
  });

  it("draws three 8-bit bands as RGB from the band array", () => {
    const rgb = preparedRenderer(
      fakeLayout({
        kind: "unorm",
        bits: 8,
        bandCount: 3,
        defaultBands: [0, 1, 2],
        nodata: 0,
      }),
      stubGl(),
    );
    expect(moduleNames(rgb.buildPipeline(textures))).toEqual([
      "band-texture-float",
    ]);
    expect(seedProps(rgb)).toMatchObject({
      texture: { target: "TEXTURE_2D_ARRAY" },
      nodata: 0,
      nearest: false,
    });
    expect(Array.from(seedProps(rgb).channelMap)).toEqual([0, 1, 2, -1]);
  });

  it("draws a four-band default as RGBA", () => {
    const rgba = preparedRenderer(
      fakeLayout({
        kind: "unorm",
        bits: 8,
        bandCount: 4,
        defaultBands: [0, 1, 2, 3],
      }),
      stubGl(),
    );
    expect(Array.from(seedProps(rgba).channelMap)).toEqual([0, 1, 2, 3]);
    // Normalised texture: alpha is already in [0, 1].
    expect(seedProps(rgba).alphaMax).toBe(1);
  });

  it("draws the requested bands, broadcasting a single one to grey", () => {
    const falseColour = preparedRenderer(naip, stubGl(), {
      bands: [3, 0, 1],
    });
    expect(moduleNames(falseColour.buildPipeline(textures))).toEqual([
      "band-texture-float",
    ]);
    expect(Array.from(seedProps(falseColour).channelMap)).toEqual([
      3, 0, 1, -1,
    ]);
    const nir = preparedRenderer(naip, stubGl(), { bands: [3] });
    expect(moduleNames(nir.buildPipeline(textures))).toEqual([
      "band-texture-float",
      "black-is-zero",
    ]);
    // A five-band file has no default, but an explicit selection draws.
    const five = preparedRenderer(
      fakeLayout({
        kind: "unorm",
        bits: 8,
        bandCount: 5,
      }),
      stubGl(),
      { bands: [4, 2, 1] },
    );
    expect(Array.from(seedProps(five).channelMap)).toEqual([4, 2, 1, -1]);
    expect(() => createRenderer(naip, stubGl(), { bands: [0, 1, 4] })).toThrow(
      /out of range/,
    );
  });

  it("converts CMYK as a whole", () => {
    const renderer = preparedRenderer(
      fakeLayout({
        kind: "unorm",
        bits: 8,
        bandCount: 4,
        defaultBands: [0, 1, 2, 3],
        color: "cmyk",
      }),
      stubGl(),
    );
    expect(moduleNames(renderer.buildPipeline(textures))).toEqual([
      "band-texture-float",
      "cmyk-to-rgb",
    ]);
    expect(Array.from(seedProps(renderer).channelMap)).toEqual([0, 1, 2, 3]);
  });

  it("converts a single band by the layout's colour conversion", () => {
    const grey = preparedRenderer(
      fakeLayout({
        kind: "unorm",
        bits: 8,
        nodata: 255,
      }),
      stubGl(),
    );
    const pipeline = grey.buildPipeline({
      ...textures,
      mask: {} as WebGLTexture,
    });
    expect(moduleNames(pipeline)).toEqual([
      "band-texture-float",
      "mask-texture",
      "black-is-zero",
    ]);
    expect(Array.from(seedProps(grey).channelMap)).toEqual([0, -1, -1, -1]);
    // The sentinel in sampled units: an 8-bit texture samples as [0, 1].
    expect(seedProps(grey).nodata).toBe(1);
    // The other conversions a layout can name.
    for (const [color, module] of [
      ["gray-inverted", "white-is-zero"],
      ["cielab", "cielab-to-rgb"],
    ] as const) {
      const renderer = preparedRenderer(
        fakeLayout({ kind: "unorm", bits: 8, bandCount: 3, color }),
        stubGl(),
        { bands: [0, 1, 2] },
      );
      expect(moduleNames(renderer.buildPipeline(textures))).toEqual([
        "band-texture-float",
        module,
      ]);
    }
  });

  it("refuses to build a palette pipeline before prepare has created the colormap", () => {
    const renderer = createRenderer(
      fakeLayout({ kind: "unorm", bits: 8, colormap: fakeColormap() }),
      stubGl(),
    );
    expect(() => renderer.buildPipeline(textures)).toThrow(/prepare\(gl\)/);
  });

  it("refuses layouts with no default composite unless bands are given", () => {
    expect(() =>
      preparedRenderer(
        fakeLayout({ kind: "unorm", bits: 8, bandCount: 5 }),
        stubGl(),
      ),
    ).toThrow(/5-band raster has no default/);
    expect(() =>
      preparedRenderer(
        fakeLayout({ kind: "unorm", bits: 8, bandCount: 2 }),
        stubGl(),
      ),
    ).toThrow(RangeError);
  });
});

describe("createRenderer with contour", () => {
  const contour = {
    thresholds: [100, 200, 300],
    bands: { colors: ["#000", "#888", "#fff"], includeLower: false },
    lines: { width: 1, color: "#333", majorEvery: 2 },
  };

  it("builds value → isoband → contour-line for a float32 DEM", () => {
    const renderer = preparedRenderer(
      fakeLayout({
        kind: "float",
        bits: 32,
        nodata: -9999,
      }),
      stubGl(),
      { contour },
    );
    const pipeline = renderer.buildPipeline(textures);
    expect(moduleNames(pipeline)).toEqual([
      "value-texture-float",
      "isoband",
      "contour-line",
    ]);
    expect(pipeline[0]!.props).toMatchObject({
      band: 0,
      nodata: -9999,
      scale: 1,
      offset: 0,
      size: new Float32Array([256, 128]),
    });
    expect(pipeline[1]!.props).toMatchObject({
      thresholds: { count: 3 },
      includeLower: false,
      includeUpper: true,
    });
    expect(pipeline[2]!.props).toMatchObject({ width: 1, majorEvery: 2 });
    const lineColor = (pipeline[2]!.props as { color: Float32Array }).color;
    expect(Array.from(lineColor)).toEqual(
      Array.from(Float32Array.from([0x33 / 255, 0x33 / 255, 0x33 / 255, 1])),
    );
  });

  it("builds every tile's props from the same precomputed objects", () => {
    const renderer = preparedRenderer(
      fakeLayout({ kind: "float", bits: 32 }),
      stubGl(),
      { contour },
    );
    const a = renderer.buildPipeline(textures);
    const b = renderer.buildPipeline({ ...textures, width: 64 });
    // No per-tile colour parsing or threshold packing on the render path.
    expect(a[1]!.props.thresholds).toBe(b[1]!.props.thresholds);
    expect(a[2]!.props.color).toBe(b[2]!.props.color);
  });

  it("picks the integer sampler variants for 16-bit data", () => {
    const uint = preparedRenderer(
      fakeLayout({ kind: "unorm", bits: 16 }),
      stubGl(),
      { contour },
    );
    expect(moduleNames(uint.buildPipeline(textures))[0]).toBe(
      "value-texture-uint",
    );
    const int = preparedRenderer(
      fakeLayout({ kind: "sint", bits: 16 }),
      stubGl(),
      { contour },
    );
    expect(moduleNames(int.buildPipeline(textures))[0]).toBe(
      "value-texture-int",
    );
  });

  it("applies GDAL scale/offset and denormalises 8-bit samples", () => {
    const renderer = preparedRenderer(
      fakeLayout({
        kind: "unorm",
        bits: 8,
        nodata: 255,
        scales: [0.5],
        offsets: [10],
      }),
      stubGl(),
      { contour },
    );
    const [seed] = renderer.buildPipeline(textures);
    // An 8-bit texture samples as [0, 1]; the seed must see raw units.
    expect(seed!.props).toMatchObject({
      scale: 255 * 0.5,
      offset: 10,
      nodata: 255 / 255,
    });
  });

  it("supports bands-only and lines-only chains", () => {
    const geotiff = fakeLayout({
      kind: "float",
      bits: 32,
    });
    const bandsOnly = preparedRenderer(geotiff, stubGl(), {
      contour: { ...contour, lines: false },
    });
    expect(moduleNames(bandsOnly.buildPipeline(textures))).toEqual([
      "value-texture-float",
      "isoband",
    ]);
    const linesOnly = preparedRenderer(geotiff, stubGl(), {
      contour: { ...contour, fill: "none" },
    });
    expect(moduleNames(linesOnly.buildPipeline(textures))).toEqual([
      "value-texture-float",
      "clear-color",
      "contour-line",
    ]);
  });

  it("builds value → value-gradient → contour-line for a gradient fill", () => {
    const renderer = preparedRenderer(
      fakeLayout({ kind: "float", bits: 32 }),
      stubGl(),
      {
        contour: {
          ...contour,
          fill: "gradient",
          bands: { colors: ["#000", "#fff"], includeLower: true },
        },
      },
    );
    const pipeline = renderer.buildPipeline(textures);
    expect(moduleNames(pipeline)).toEqual([
      "value-texture-float",
      "value-gradient",
      "contour-line",
    ]);
    // The ramp spans the first to the last threshold.
    expect(pipeline[1]!.props).toMatchObject({
      min: 100,
      max: 300,
      includeLower: true,
      includeUpper: true,
    });
  });

  it("requires colours for a fill and two thresholds for a gradient", () => {
    const geotiff = fakeLayout({
      kind: "float",
      bits: 32,
    });
    expect(() =>
      preparedRenderer(geotiff, stubGl(), {
        contour: { thresholds: [1, 2] },
      }),
    ).toThrow(/needs `bands`/);
    expect(() =>
      preparedRenderer(geotiff, stubGl(), {
        contour: { thresholds: [1], fill: "gradient", bands: contour.bands },
      }),
    ).toThrow(/at least two/);
    expect(() =>
      preparedRenderer(geotiff, stubGl(), {
        contour: {
          thresholds: [1, 2],
          fill: "gradient",
          bands: { colors: ["#000"] },
        },
      }),
    ).toThrow(/at least two colour stops/);
  });

  it("exposes the band model with colours through resolveContourBands", () => {
    expect(resolveContourBands(contour)).toEqual([
      { band: 0, min: 100, max: 200, color: "#000" },
      { band: 1, min: 200, max: 300, color: "#888" },
      { band: 2, min: 300, color: "#fff" },
    ]);
  });

  it("rejects a configuration that emits no band", () => {
    expect(() =>
      preparedRenderer(fakeLayout({ kind: "float", bits: 32 }), stubGl(), {
        contour: {
          thresholds: [500],
          bands: { colors: [], includeUpper: false },
        },
      }),
    ).toThrow(RangeError);
  });

  it("refuses to build a tile's pipeline before prepare has created the colour textures", () => {
    const renderer = createRenderer(
      fakeLayout({ kind: "float", bits: 32 }),
      stubGl(),
      { contour },
    );
    expect(() => renderer.buildPipeline(textures)).toThrow(/prepare\(gl\)/);
  });

  it("rejects a colour count that does not match the bands", () => {
    expect(() =>
      preparedRenderer(fakeLayout({ kind: "float", bits: 32 }), stubGl(), {
        contour: { ...contour, bands: { colors: ["#000"] } },
      }),
    ).toThrow(RangeError);
  });

  describe("updateContour", () => {
    const geotiff = fakeLayout({
      kind: "float",
      bits: 32,
    });

    it("re-styles tiles that were built before the change", () => {
      const gl = stubGl();
      const renderer = preparedRenderer(geotiff, gl, { contour });
      const built = renderer.buildPipeline(textures);
      const oldColors = (built[1]!.props as { colors: unknown }).colors;

      renderer.updateContour(
        resolveContourOptions({
          thresholds: [10, 20, 30, 40],
          bands: {
            colors: (t) => `rgb(${Math.round(t * 255)}, 0, 0)`,
            includeLower: true,
          },
          lines: { width: 3, color: "#fff" },
        }),
      );
      renderer.prepare(gl);

      // Same props objects, so the already-built pipeline sees the update…
      expect(built[1]!.props).toMatchObject({
        thresholds: { count: 4 },
        includeLower: true,
      });
      expect(Array.from(built[1]!.props.thresholds.values.slice(0, 4))).toEqual(
        [10, 20, 30, 40],
      );
      // …with a fresh lookup texture, since its width is the band count.
      expect(built[1]!.props.colors).not.toBe(oldColors);
      expect(built[2]!.props).toMatchObject({
        width: 3,
        majorEvery: undefined,
        thresholds: { count: 4 },
      });
      expect(Array.from(built[2]!.props.color)).toEqual([1, 1, 1, 1]);
      // Tiles built afterwards share the same objects still.
      const later = renderer.buildPipeline(textures);
      expect(later[1]!.props).toBe(built[1]!.props);
      expect(later[2]!.props).toBe(built[2]!.props);
    });

    it("switches the fill mode and lines on or off for built tiles", () => {
      const deleted: unknown[] = [];
      // `stubGl` answers every method itself, so intercept in front of it.
      const gl = new Proxy(stubGl(), {
        get: (target, name: string) =>
          name === "deleteTexture"
            ? (texture: unknown) => {
                deleted.push(texture);
              }
            : target[name as keyof WebGL2RenderingContext],
      });
      const renderer = preparedRenderer(geotiff, gl, { contour });
      const built = renderer.buildPipeline(textures);
      const other = renderer.buildPipeline({ ...textures, width: 64 });
      const bandTexture = built[1]!.props.colors.texture;
      const update = (
        options: Parameters<typeof resolveContourOptions>[0],
      ): void => {
        renderer.updateContour(resolveContourOptions(options));
        renderer.prepare(gl);
      };

      update({ ...contour, fill: "gradient", lines: false });
      // The same arrays, re-filled: the payloads keep pointing at them.
      expect(moduleNames(built)).toEqual([
        "value-texture-float",
        "value-gradient",
      ]);
      expect(moduleNames(other)).toEqual(moduleNames(built));
      expect(built[1]!.props).toMatchObject({ min: 100, max: 300 });
      expect(other[1]!.props).toBe(built[1]!.props);
      // The band lookup texture went with the bands.
      expect(deleted).toContain(bandTexture);
      // The seed still describes its own tile.
      expect(other[0]!.props.size).toEqual(new Float32Array([64, 128]));

      update({ ...contour, fill: "none" });
      expect(moduleNames(built)).toEqual([
        "value-texture-float",
        "clear-color",
        "contour-line",
      ]);

      update(contour);
      expect(moduleNames(built)).toEqual([
        "value-texture-float",
        "isoband",
        "contour-line",
      ]);
      // Tiles built afterwards share the current objects.
      expect(renderer.buildPipeline(textures)[1]!.props).toBe(built[1]!.props);
    });

    it("stops rebuilding a tile once its textures are destroyed", () => {
      const gl = stubGl();
      const renderer = preparedRenderer(geotiff, gl, { contour });
      const gone = { ...textures };
      const pipeline = renderer.buildPipeline(gone);
      renderer.destroyTileTextures(gl, gone);
      renderer.updateContour(
        resolveContourOptions({ ...contour, fill: "none" }),
      );
      renderer.prepare(gl);
      expect(moduleNames(pipeline)).toEqual([
        "value-texture-float",
        "isoband",
        "contour-line",
      ]);
    });

    it("changes the band, with that band's scale and offset", () => {
      const gl = stubGl();
      const multi = fakeLayout({
        kind: "float",
        bits: 32,
        bandCount: 8,
        scales: [1, 1, 1, 1, 1, 1, 0.01, 1],
        offsets: [0, 0, 0, 0, 0, 0, -5, 0],
      });
      const renderer = preparedRenderer(multi, gl, { contour });
      const built = renderer.buildPipeline(textures);
      renderer.updateContour(resolveContourOptions({ ...contour, band: 6 }, 8));
      renderer.prepare(gl);
      // Every band is a layer of the tile's texture array, so the seed just
      // reads another layer.
      expect(built[0]!.props).toMatchObject({
        band: 6,
        scale: 0.01,
        offset: -5,
      });
    });

    it("defers the change to prepare, so tiles keep a consistent style until then", () => {
      const gl = stubGl();
      const renderer = preparedRenderer(geotiff, gl, { contour });
      const built = renderer.buildPipeline(textures);
      renderer.updateContour(
        resolveContourOptions({ ...contour, fill: "none" }),
      );
      // Recorded, not applied: `setContour` may be called at any time, but
      // textures are only created inside MapLibre's GL bracket, in `prepare`.
      const before = ["value-texture-float", "isoband", "contour-line"];
      expect(moduleNames(built)).toEqual(before);
      // A tile built meanwhile gets the current style too, not the pending one.
      expect(moduleNames(renderer.buildPipeline({ ...textures }))).toEqual(
        before,
      );

      renderer.prepare(gl);
      expect(moduleNames(built)).toEqual([
        "value-texture-float",
        "clear-color",
        "contour-line",
      ]);
    });

    it("creates textures in prepare only when something is pending", () => {
      let created = 0;
      const gl = new Proxy(stubGl(), {
        get: (target, name: string) =>
          name === "createTexture"
            ? () => {
                created++;
                return { name: "texture" };
              }
            : target[name as keyof WebGL2RenderingContext],
      });
      const renderer = createRenderer(geotiff, gl, { contour });
      // Nothing at construction: it may run between frames.
      expect(created).toBe(0);
      renderer.prepare(gl);
      expect(created).toBe(1);
      renderer.prepare(gl);
      expect(created).toBe(1);
      renderer.updateContour(
        resolveContourOptions({ ...contour, lines: false }),
      );
      renderer.prepare(gl);
      expect(created).toBe(2);
    });

    /** A stub GL whose `createTexture` fails while `failing.on` is set. */
    function flakyGl() {
      const failing = { on: false };
      const gl = new Proxy(stubGl(), {
        get: (target, name: string) =>
          name === "createTexture"
            ? () => (failing.on ? null : { name: "texture" })
            : target[name as keyof WebGL2RenderingContext],
      });
      return { gl, failing };
    }

    it("reports a failed re-style once and keeps the previous style", () => {
      const { gl, failing } = flakyGl();
      const renderer = preparedRenderer(geotiff, gl, { contour });
      const built = renderer.buildPipeline(textures);
      const oldFill = built[1]!.props;

      renderer.updateContour(
        resolveContourOptions({ ...contour, lines: false }),
      );
      failing.on = true;
      expect(() => renderer.prepare(gl)).toThrow(/Failed to create/);
      // Consumed: the next frame's prepare does not throw again.
      expect(() => renderer.prepare(gl)).not.toThrow();
      expect(moduleNames(built)).toEqual([
        "value-texture-float",
        "isoband",
        "contour-line",
      ]);
      expect(built[1]!.props).toBe(oldFill);

      // A later change still applies once textures can be created again.
      failing.on = false;
      renderer.updateContour(
        resolveContourOptions({ ...contour, lines: false }),
      );
      renderer.prepare(gl);
      expect(moduleNames(built)).toEqual(["value-texture-float", "isoband"]);
    });

    it("reports a failed first prepare once and recovers on the next change", () => {
      const { gl, failing } = flakyGl();
      const renderer = createRenderer(geotiff, gl, { contour });
      failing.on = true;
      expect(() => renderer.prepare(gl)).toThrow(/Failed to create/);
      expect(() => renderer.prepare(gl)).not.toThrow();
      expect(() => renderer.buildPipeline(textures)).toThrow(/prepare\(gl\)/);

      failing.on = false;
      renderer.updateContour(resolveContourOptions(contour));
      renderer.prepare(gl);
      expect(moduleNames(renderer.buildPipeline(textures))[1]).toBe("isoband");
    });

    it("is refused by the imagery renderer", () => {
      const renderer = preparedRenderer(
        fakeLayout({ kind: "unorm", bits: 8 }),
        stubGl(),
      );
      expect(() =>
        renderer.updateContour(
          resolveContourOptions({ thresholds: [1], fill: "none" }),
        ),
      ).toThrow(RangeError);
    });
  });

  it("selects the requested band of a multi-band raster", () => {
    const renderer = preparedRenderer(
      fakeLayout({
        kind: "float",
        bits: 32,
        bandCount: 2,
        scales: [1, 2],
      }),
      stubGl(),
      { contour: { ...contour, band: 1 } },
    );
    expect(renderer.buildPipeline(textures)[0]!.props).toMatchObject({
      band: 1,
      scale: 2,
    });
  });
});

describe("contour tile loading", () => {
  const contour = {
    thresholds: [0.5],
    fill: "none" as const,
    lines: { color: "#000" },
  };

  /** A stub GL plus the uploads it records. */
  function recordingGl() {
    const uploads: Upload[] = [];
    return { gl: stubGl(uploads), uploads };
  }

  /** Decode, then upload — the two halves the loader and `prerender` run. */
  async function loadTile(
    renderer: ReturnType<typeof createRenderer>,
    gl: WebGL2RenderingContext,
    source: PlanarTileSource,
    x: number,
    y: number,
  ) {
    const pixels = await renderer.loadTilePixels(source, {
      z: 0,
      x,
      y,
      signal: new AbortController().signal,
    });
    return renderer.uploadTileTextures(gl, pixels);
  }

  /**
   * A 2 × 2-tile level of 2 × 2-pixel float tiles, each filled with 10·x + y.
   * Tiles listed in `failing` are missing, as a sparse COG's would be.
   */
  function fakeSource(withMask = false, failing: Array<[number, number]> = []) {
    const fails = (x: number, y: number) =>
      failing.some(([fx, fy]) => fx === x && fy === y);
    const tileAt = (x: number, y: number): PlanarTile => {
      if (fails(x, y)) {
        throw new Error(`Tile at (${x}, ${y}) not found`);
      }
      return {
        width: 2,
        height: 2,
        planes: [new Float32Array(4).fill(10 * x + y)],
        mask: withMask ? new Uint8Array([255, 255, 0, 255]) : null,
      };
    };
    const fetchTiles = vi.fn(
      async (_z: number, xy: ReadonlyArray<readonly [number, number]>) =>
        xy.map(([x, y]) => tileAt(x, y)),
    );
    const fetchTile = vi.fn(async (_z: number, x: number, y: number) =>
      tileAt(x, y),
    );
    const source: PlanarTileSource = {
      tileCount: () => ({ x: 2, y: 2 }),
      fetchTiles,
      fetchTile,
    };
    return { source, fetchTiles, fetchTile };
  }

  it("pads each tile with a halo stitched from its neighbours", async () => {
    const geotiff = fakeLayout({
      kind: "float",
      bits: 32,
    });
    const { gl, uploads } = recordingGl();
    const renderer = preparedRenderer(geotiff, gl, { contour });
    const { source, fetchTiles } = fakeSource();

    const tile = await loadTile(renderer, gl, source, 0, 0);

    // Content size is reported; the texture itself is padded.
    expect(tile).toMatchObject({ width: 2, height: 2, halo: 1 });
    expect(uploads).toHaveLength(1);
    expect(uploads[0]).toMatchObject({ width: 4, height: 4 });
    expect(tile.byteLength).toBe(4 * 4 * 4);
    // Top-left tile: only right (1,0), bottom (0,1) and diagonal (1,1) exist.
    expect(fetchTiles).toHaveBeenCalledTimes(1);
    expect(fetchTiles.mock.calls[0]![1]).toEqual([
      [0, 0],
      [1, 0],
      [0, 1],
      [1, 1],
    ]);
    // Row 1 of the padded texture: [clamp, 0, 0, right neighbour = 10].
    expect(Array.from(uploads[0]!.data as Float32Array)).toEqual([
      0, 0, 0, 10, 0, 0, 0, 10, 0, 0, 0, 10, 1, 1, 1, 11,
    ]);

    // The pipeline hands the halo to the seed.
    const seed = renderer.buildPipeline(tile)[0]!;
    expect(seed.props).toMatchObject({ halo: 1 });
    expect((seed.props as { size: Float32Array }).size).toEqual(
      new Float32Array([2, 2]),
    );
  });

  it("reuses cached neighbours for the next tile", async () => {
    const geotiff = fakeLayout({
      kind: "float",
      bits: 32,
    });
    const { gl } = recordingGl();
    const renderer = preparedRenderer(geotiff, gl, { contour });
    const { source, fetchTiles } = fakeSource();
    const signal = new AbortController().signal;
    await renderer.loadTilePixels(source, { z: 0, x: 0, y: 0, signal });
    await renderer.loadTilePixels(source, { z: 0, x: 1, y: 0, signal });
    // Every tile of the 2 × 2 level was already fetched for the first one.
    expect(fetchTiles).toHaveBeenCalledTimes(1);
  });

  it("serves a cached tile to every load it neighbours", async () => {
    const layout = fakeLayout({ kind: "unorm", bits: 16, bandCount: 2 });
    const { gl, uploads } = recordingGl();
    const renderer = preparedRenderer(layout, gl, {
      contour: { ...contour, band: 1 },
    });
    const fetchTiles = vi.fn(
      async (_z: number, xy: ReadonlyArray<readonly [number, number]>) =>
        xy.map(
          (): PlanarTile => ({
            width: 2,
            height: 2,
            planes: [new Uint16Array(4).fill(1), new Uint16Array(4).fill(2)],
            mask: null,
          }),
        ),
    );
    const source: PlanarTileSource = {
      tileCount: () => ({ x: 2, y: 1 }),
      fetchTile: vi.fn(),
      fetchTiles,
    };
    await loadTile(renderer, gl, source, 0, 0);
    await loadTile(renderer, gl, source, 1, 0);
    // Two tiles × two layers, each layer that band's plane.
    expect(uploads.map((u) => u.layer)).toEqual([0, 1, 0, 1]);
    expect(Array.from(uploads[1]!.data as Uint16Array)).toEqual(
      Array(16).fill(2),
    );
    // The same decoded tile served both loads: the second load's neighbour
    // came from the cache.
    expect(fetchTiles).toHaveBeenCalledTimes(1);
  });

  it("renders a tile whose neighbour is missing, clamping that seam", async () => {
    const geotiff = fakeLayout({
      kind: "float",
      bits: 32,
    });
    const { gl, uploads } = recordingGl();
    const renderer = preparedRenderer(geotiff, gl, { contour });
    const { source } = fakeSource(false, [[1, 0]]);
    const tile = await loadTile(renderer, gl, source, 0, 0);
    expect(tile).toMatchObject({ width: 2, height: 2, halo: 1 });
    // Right column clamps to the centre (0) where (1,0) would have been 10;
    // the bottom row still comes from (0,1) and the corner from (1,1).
    expect(Array.from(uploads[0]!.data as Float32Array)).toEqual([
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 11,
    ]);
  });

  it("fails the load only when the tile itself is missing", async () => {
    const geotiff = fakeLayout({
      kind: "float",
      bits: 32,
    });
    const { gl } = recordingGl();
    const renderer = preparedRenderer(geotiff, gl, { contour });
    const { source } = fakeSource(false, [[0, 0]]);
    await expect(
      renderer.loadTilePixels(source, {
        z: 0,
        x: 0,
        y: 0,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("Tile at (0, 0) not found");
  });

  it("uploads the mask at content size, unpadded", async () => {
    const geotiff = fakeLayout({
      kind: "float",
      bits: 32,
    });
    const { gl, uploads } = recordingGl();
    const renderer = preparedRenderer(geotiff, gl, { contour });
    const { source } = fakeSource(true);
    const tile = await loadTile(renderer, gl, source, 1, 1);
    expect(tile.mask).toBeDefined();
    expect(uploads.map((u) => [u.width, u.height])).toEqual([
      [4, 4],
      [2, 2],
    ]);
    expect(tile.byteLength).toBe(4 * 4 * 4 + 2 * 2);
  });

  it("uploads imagery as one layer per band, without a halo", async () => {
    const layout = fakeLayout({
      kind: "unorm",
      bits: 8,
      bandCount: 3,
      defaultBands: [0, 1, 2],
    });
    const { gl, uploads } = recordingGl();
    const renderer = preparedRenderer(layout, gl);
    const fetchTile = vi.fn(
      async (): Promise<PlanarTile> => ({
        width: 2,
        height: 2,
        planes: [
          new Uint8Array([1, 1, 1, 1]),
          new Uint8Array([2, 2, 2, 2]),
          new Uint8Array([3, 3, 3, 3]),
        ],
        mask: null,
      }),
    );
    const fetchTiles = vi.fn();
    const tile = await loadTile(
      renderer,
      gl,
      { tileCount: () => ({ x: 3, y: 3 }), fetchTile, fetchTiles },
      1,
      1,
    );
    // Only the tile itself: imagery never fetches its neighbours.
    expect(fetchTile).toHaveBeenCalledTimes(1);
    expect(fetchTile.mock.calls[0]!.slice(0, 3)).toEqual([0, 1, 1]);
    expect(fetchTiles).not.toHaveBeenCalled();
    expect(tile).toMatchObject({ width: 2, height: 2, halo: 0 });
    expect(uploads.map((u) => [u.layer, u.width, u.height])).toEqual([
      [0, 2, 2],
      [1, 2, 2],
      [2, 2, 2],
    ]);
    // Each layer is that band's plane.
    expect(Array.from(uploads[1]!.data as Uint8Array)).toEqual(
      Array(4).fill(2),
    );
    expect(tile.byteLength).toBe(2 * 2 * 3);
  });
});
