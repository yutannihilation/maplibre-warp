/**
 * Infer a render pipeline from a GeoTIFF's tags.
 *
 * Decision logic ported from @developmentseed/deck.gl-raster (MIT, Development
 * Seed): `packages/deck.gl-geotiff/src/geotiff/render-pipeline.ts`. The
 * differences: textures are raw WebGL2 objects rather than luma.gl `Texture`s;
 * every band of a tile is uploaded as one layer of a `TEXTURE_2D_ARRAY`, so
 * which bands are drawn is a uniform (`bands`, or the contour `band`) that
 * can change without reloading; and any sample type in the texture table is
 * accepted, read with an exactly typed sampler.
 */

import type {
  DecoderPool,
  GeoTIFF,
  Overview,
  RasterTypedArray,
  Tile,
} from "@developmentseed/geotiff";
import type {
  ColorConversion,
  ContourRenderOptions,
  GLTextureFormat,
  ImageryRenderOptions,
  RasterModuleInstance,
  RenderPipeline,
  ResolvedContourOptions,
  ResolvedImagery,
  SampleLayout,
  Stitchable,
} from "@yutannihilation/maplibre-warp-raster";
import {
  createColormapTexture,
  createTexture2D,
  createTextureArray,
  denormOf,
  HALO,
  inferTextureFormat,
  neighbourCoordinates,
  neighbourIndex,
  resolveContourOptions,
  resolveImageryOptions,
  sampleTypeMax,
  stitchHalo,
  toGlView,
} from "@yutannihilation/maplibre-warp-raster";
import type {
  BandColorImage,
  ContourLineProps,
  IsobandProps,
  LinearRescaleProps,
  ValueGradientProps,
} from "@yutannihilation/maplibre-warp-raster/gpu-modules";
import {
  BandTexture,
  BlackIsZero,
  CieLabToRGB,
  ClearColor,
  CMYKToRGB,
  Colormap,
  ContourLine,
  Isoband,
  LinearRescale,
  MaskTexture,
  ValueGradient,
  ValueTexture,
  WhiteIsZero,
} from "@yutannihilation/maplibre-warp-raster/gpu-modules";
import { bandPlanes } from "./geotiff-utils.js";
import { layoutFromTags } from "./tiff-layout.js";
import { DecodedTileCache } from "./tile-cache.js";

/** GPU textures for a single decoded tile. */
export interface GeoTiffTileTextures {
  /** Content width in texels, excluding any halo. */
  width: number;
  /** Content height in texels, excluding any halo. */
  height: number;
  /**
   * Texels of neighbour data padding `texture` on every side, so it is
   * `(width + 2·halo) × (height + 2·halo)`. `mask`, when present, is never
   * padded.
   */
  halo: number;
  /** A `TEXTURE_2D_ARRAY`, one single-channel layer per band of the file. */
  texture: WebGLTexture;
  mask?: WebGLTexture;
  /** GPU bytes held by these textures. */
  byteLength: number;
}

/**
 * One tile's decoded pixels, ready for upload. The CPU-side half of a tile:
 * produced between frames by {@link GeoTiffRenderer.loadTilePixels}, turned
 * into {@link GeoTiffTileTextures} inside MapLibre's GL bracket by
 * {@link GeoTiffRenderer.uploadTileTextures}.
 */
export interface GeoTiffTilePixels {
  /** One `(width + 2·halo) × (height + 2·halo)` plane per band. */
  planes: RasterTypedArray[];
  /** Content size in texels, excluding the halo. */
  width: number;
  height: number;
  halo: number;
  /** Content-sized validity mask, if the image has one. */
  mask: Uint8Array | null;
}

/**
 * How a GeoTIFF's tiles become GPU textures and a module chain.
 *
 * GL is touched only by `prepare`, `uploadTileTextures`, `destroyTileTextures`
 * and `destroy`. The first two must run inside MapLibre's custom-layer bracket
 * (`prerender`/`render`): they set pixel-store state and leave textures bound,
 * and rely on MapLibre's `setDirty()` afterwards. See "GL state" on
 * `RasterCustomLayer`.
 */
export interface GeoTiffRenderer {
  /**
   * Fetch and decode one tile. Asynchronous and GL-free, so it may finish
   * between frames.
   */
  loadTilePixels(
    image: GeoTIFF | Overview,
    options: {
      x: number;
      y: number;
      signal: AbortSignal;
      pool?: DecoderPool;
    },
  ): Promise<GeoTiffTilePixels>;
  /** Upload decoded pixels. Bracket-only. */
  uploadTileTextures(
    gl: WebGL2RenderingContext,
    pixels: GeoTiffTilePixels,
  ): GeoTiffTileTextures;
  /**
   * The module chain for one tile. Needs the layer-wide textures
   * {@link prepare} creates, and throws if it has not run yet.
   */
  buildPipeline(textures: GeoTiffTileTextures): RenderPipeline;
  destroyTileTextures(
    gl: WebGL2RenderingContext,
    textures: GeoTiffTileTextures,
  ): void;
  /**
   * Create or replace the layer-wide GPU resources — a palette's colormap,
   * a contour fill's colour lookup — and apply any change recorded by
   * {@link updateContour}. Cheap when nothing is pending. Bracket-only; run
   * it before {@link uploadTileTextures} and {@link buildPipeline} each
   * frame.
   *
   * Throws if a texture cannot be created. The attempted work is consumed
   * either way, so a failure surfaces once instead of on every frame: a
   * failed re-style keeps the previous style, and a failed first `prepare`
   * leaves {@link buildPipeline} throwing until a later
   * {@link updateContour} is applied successfully.
   */
  prepare(gl: WebGL2RenderingContext): void;
  /** Release layer-wide resources such as the colormap texture. */
  destroy(gl: WebGL2RenderingContext): void;
  /**
   * Re-style contours for every tile already built: any change, including
   * the `band` to read, the fill mode or lines on and off. Takes options
   * already run through {@link resolveContourOptions} so the caller
   * validates exactly once.
   *
   * GL-free: it records the change, which the next {@link prepare} applies.
   * Until then tiles keep their current, consistent style. The imagery
   * renderer refuses it with a `RangeError`: its tiles are not contours.
   */
  updateContour(contour: ResolvedContourOptions): void;
  /**
   * Re-compose imagery in place, for every tile already built: another band
   * selection, another stretch, or both. Validates against the file's tags
   * and throws a `RangeError` before touching any tile. GL-free, and takes
   * effect on the next frame. The contour renderer refuses it with a
   * `RangeError`: its tiles are not imagery.
   */
  updateImagery(imagery: ImageryRenderOptions): void;
}

export interface InferRenderPipelineOptions extends ImageryRenderOptions {
  /** Render as contours instead of imagery; `bands`/`rescale` are ignored. */
  contour?: ContourRenderOptions;
  /**
   * The primary IFD's `ExtraSamples` tag (see `readExtraSamples`), which
   * decides whether a fourth band is alpha. Absent or `null` means the tag
   * is absent.
   */
  extraSamples?: readonly number[] | null;
}

export function inferRenderPipeline(
  geotiff: GeoTIFF,
  gl: WebGL2RenderingContext,
  options: InferRenderPipelineOptions = {},
): GeoTiffRenderer {
  const layout = layoutFromTags(geotiff, options.extraSamples ?? null);
  if (options.contour) {
    return createContourRenderer(layout, gl, options.contour);
  }
  return createImageryRenderer(layout, gl, options);
}

/**
 * The texture format every band is uploaded in — single channel, since each
 * band is its own layer of the tile's texture array — and the unit
 * conversions that follow from it. A normalised texture samples as [0, 1];
 * every other format returns raw texel values. `denorm` takes a sampled
 * value back to raw units, `nodataSampled` is the sentinel in sampled units,
 * and `alphaMax` is what a sampled alpha band is divided by to reach [0, 1].
 */
function bandSampling(
  layout: SampleLayout,
  gl: WebGL2RenderingContext,
): {
  format: GLTextureFormat;
  denorm: number;
  nodataSampled: number | null;
  alphaMax: number;
} {
  const { bits, kind, nodata } = layout;
  const format = inferTextureFormat(gl, 1, bits, kind);
  const denorm = denormOf(layout);
  return {
    format,
    denorm,
    nodataSampled: nodata === null ? null : nodata / denorm,
    alphaMax: sampleTypeMax(bits, kind) / denorm,
  };
}

/** The mask module for a tile that has a mask texture, else nothing. */
function maskModule(
  gl: WebGL2RenderingContext,
  textures: GeoTiffTileTextures,
): RasterModuleInstance[] {
  return textures.mask
    ? [
        {
          module: MaskTexture,
          props: { mask: { texture: textures.mask, target: gl.TEXTURE_2D } },
        },
      ]
    : [];
}

/**
 * The pipelines a renderer has handed out and not yet destroyed, by their
 * tile's textures, so a re-style can rebuild the module chain of tiles
 * already built. Each rebuild is in place, since the array is the one the
 * tile's payload holds; the program cache compiles any new chain on demand.
 */
interface LivePipelines {
  buildPipeline: GeoTiffRenderer["buildPipeline"];
  destroyTileTextures: GeoTiffRenderer["destroyTileTextures"];
  /** Rebuild every live pipeline from the current style. */
  rebuild(): void;
  /** Forget every pipeline, for the renderer's `destroy`. */
  clear(): void;
}

function livePipelines(
  modulesFor: (textures: GeoTiffTileTextures) => RenderPipeline,
): LivePipelines {
  const live = new Map<GeoTiffTileTextures, RenderPipeline>();
  return {
    buildPipeline: (textures) => {
      const pipeline = modulesFor(textures);
      live.set(textures, pipeline);
      return pipeline;
    },
    destroyTileTextures: (gl, textures) => {
      live.delete(textures);
      gl.deleteTexture(textures.texture);
      if (textures.mask) {
        gl.deleteTexture(textures.mask);
      }
    },
    rebuild: () => {
      for (const [textures, pipeline] of live) {
        pipeline.splice(0, pipeline.length, ...modulesFor(textures));
      }
    },
    clear: () => live.clear(),
  };
}

/** Imagery renderer: `BandTexture` seed → mask → stretch → colour. */
function createImageryRenderer(
  layout: SampleLayout,
  gl: WebGL2RenderingContext,
  options: InferRenderPipelineOptions,
): GeoTiffRenderer {
  const {
    format: textureFormat,
    nodataSampled,
    alphaMax,
  } = bandSampling(layout, gl);
  const seed = BandTexture[textureFormat.sampler];

  // Palette indices cannot be interpolated — a value halfway between two
  // classes is a third, unrelated class. The layout parsed the colormap
  // while the source opened; the texture itself waits for `prepare`, inside
  // MapLibre's GL bracket, which consumes this.
  const isPalette = layout.colormap !== null;
  let colormap: ImageData | undefined = layout.colormap ?? undefined;
  let colormapTexture: WebGLTexture | undefined;

  const resolve = (imagery: ImageryRenderOptions): ResolvedImagery =>
    resolveImageryOptions(imagery, layout);

  /**
   * The colour module, built per tile rather than held in the style: the
   * palette's needs the colormap texture, which only exists once `prepare`
   * has run.
   */
  const colorModule = (color: ColorConversion): RasterModuleInstance | null => {
    switch (color) {
      case "rgb":
        return null;
      case "gray":
        return { module: BlackIsZero };
      case "gray-inverted":
        return { module: WhiteIsZero };
      case "cmyk":
        return { module: CMYKToRGB };
      case "cielab":
        return { module: CieLabToRGB };
      case "palette":
        if (!colormapTexture) {
          throw new Error(
            "buildPipeline needs the colormap texture: call prepare(gl) first",
          );
        }
        return {
          module: Colormap,
          props: {
            colormap: { texture: colormapTexture, target: gl.TEXTURE_2D_ARRAY },
          },
        };
      default:
        throw new RangeError(
          `unknown colour conversion ${JSON.stringify(color satisfies never)}`,
        );
    }
  };

  /**
   * What the seed and the modules after the mask read. One instance is shared
   * by reference with every tile's pipeline, so `getUniforms` reads
   * precomputed objects and a re-style is a rebuild of this one object.
   */
  interface ImageryStyle {
    channelMap: Int32Array;
    rescale: { module: typeof LinearRescale; props: LinearRescaleProps } | null;
    color: ColorConversion;
  }

  const createStyle = (resolved: ResolvedImagery): ImageryStyle => ({
    channelMap: resolved.channelMap,
    rescale: resolved.rescale
      ? { module: LinearRescale, props: resolved.rescale }
      : null,
    color: resolved.color,
  });

  let style = createStyle(resolve(options));

  const modulesFor = (textures: GeoTiffTileTextures): RenderPipeline => {
    const color = colorModule(style.color);
    return [
      {
        module: seed,
        props: {
          texture: { texture: textures.texture, target: gl.TEXTURE_2D_ARRAY },
          channelMap: style.channelMap,
          nodata: nodataSampled,
          alphaMax,
          nearest: isPalette,
          size: new Float32Array([textures.width, textures.height]),
          halo: textures.halo,
        },
      },
      ...maskModule(gl, textures),
      ...(style.rescale ? [style.rescale] : []),
      ...(color ? [color] : []),
    ];
  };

  const pipelines = livePipelines(modulesFor);

  return {
    // No halo: see `fetchTilePixels`.
    loadTilePixels: (image, loadOptions) =>
      fetchTilePixels(image, loadOptions, undefined),
    uploadTileTextures: (glContext, pixels) =>
      uploadTileTextures(glContext, pixels, textureFormat),
    buildPipeline: pipelines.buildPipeline,
    destroyTileTextures: pipelines.destroyTileTextures,
    prepare: (glContext) => {
      if (!colormap) {
        return;
      }
      // Consumed before the attempt, so a failure is not retried per frame.
      const image = colormap;
      colormap = undefined;
      colormapTexture = createColormapTexture(glContext, image);
    },
    destroy: (glContext) => {
      pipelines.clear();
      if (colormapTexture) {
        glContext.deleteTexture(colormapTexture);
        colormapTexture = undefined;
      }
    },
    updateContour: () => {
      throw new RangeError(
        "updateContour needs the contour renderer; this one draws imagery",
      );
    },
    updateImagery: (imagery) => {
      // Resolves (and so validates) before anything is touched.
      const next = createStyle(resolve(imagery));
      // A slider drives this at input rate. When the module chain keeps its
      // shape, the tiles' shared arrays are updated in place and nothing is
      // rebuilt: the next frame reads the new values.
      const sameShape =
        (style.rescale === null) === (next.rescale === null) &&
        style.color === next.color;
      if (sameShape) {
        style.channelMap.set(next.channelMap);
        if (style.rescale && next.rescale) {
          style.rescale.props.min.set(next.rescale.props.min);
          style.rescale.props.max.set(next.rescale.props.max);
        }
        return;
      }
      style = next;
      pipelines.rebuild();
    },
  };
}

/** A decoded tile as band planes. */
interface PlanarTile {
  width: number;
  height: number;
  planes: RasterTypedArray[];
  mask: Uint8Array | null;
}

/**
 * The tile as band planes. A pixel-interleaved tile is converted in place,
 * the first time it is seen: the halo cache hands the same `Tile` object to
 * every load it serves as a neighbour, so this de-interleaves it once, and
 * dropping the interleaved copy keeps the cache's byte budget honest.
 */
function planarTile(tile: Tile): PlanarTile {
  const { array } = tile;
  const { width, height, mask } = array;
  if (array.layout === "band-separate") {
    return { width, height, planes: bandPlanes(array), mask };
  }
  const planes = bandPlanes(array);
  const { count, transform, crs, nodata } = array;
  tile.array = {
    layout: "band-separate",
    width,
    height,
    count,
    mask,
    transform,
    crs,
    nodata,
    bands: planes,
  };
  return { width, height, planes, mask };
}

/** One band of a planar tile, in the shape the halo stitcher reads. */
function plane(tile: PlanarTile, band: number): Stitchable {
  const { width, height, mask } = tile;
  return { width, height, data: tile.planes[band]!, mask };
}

/**
 * Fetch one tile's decoded pixels as band planes.
 *
 * With `haloCache`, the tile's in-image neighbours are fetched through the
 * cache too and their edge texels are stitched around each plane (see
 * `halo.ts`). A neighbour that fails to load (sparse, corrupt, or a
 * transient error) is left out of the halo, which clamps that seam the way
 * a tile on the image edge is clamped; only the tile's own failure fails the
 * load. Contours need this: without it every isoline breaks into a step at
 * a seam.
 *
 * Without it, only the tile itself is fetched and the outer half texel
 * clamps to the tile's own edge, as hardware filtering with `CLAMP_TO_EDGE`
 * would. Imagery takes this path: the clamp is hard to see in a picture,
 * and a halo would cost up to eight neighbour fetches and decodes per tile.
 */
async function fetchTilePixels(
  image: GeoTIFF | Overview,
  options: Parameters<GeoTiffRenderer["loadTilePixels"]>[1],
  haloCache: DecodedTileCache | undefined,
): Promise<GeoTiffTilePixels> {
  if (!haloCache) {
    const tile = await image.fetchTile(options.x, options.y, {
      boundless: false,
      pool: options.pool,
      signal: options.signal,
    });
    const { planes, width, height, mask } = planarTile(tile);
    return { planes, width, height, halo: 0, mask };
  }
  const { x: tilesAcross, y: tilesDown } = image.tileCount;
  const neighbours = neighbourCoordinates(
    options.x,
    options.y,
    tilesAcross,
    tilesDown,
  );
  const [own, ...others] = await haloCache.getTiles(
    image,
    [[options.x, options.y], ...neighbours.map((n) => [n.x, n.y] as const)],
    { pool: options.pool, signal: options.signal },
  );
  if (own!.status === "rejected") {
    throw own!.reason;
  }
  const centre = planarTile(own!.value);
  const grid: Array<PlanarTile | undefined> = [];
  neighbours.forEach((neighbour, i) => {
    const result = others[i]!;
    if (result.status === "fulfilled") {
      grid[neighbourIndex(neighbour.offset)] = planarTile(result.value);
    }
  });
  const planes = centre.planes.map((_, band) =>
    stitchHalo(
      plane(centre, band),
      grid.map((n) => n && plane(n, band)),
    ),
  );
  const { width, height, mask } = centre;
  return { planes, width, height, halo: HALO, mask };
}

/**
 * The upload half, shared by every renderer; only the texture format
 * differs. The band planes become a texture array, plus the validity mask.
 * Bracket-only, like everything in `texture.ts`.
 */
function uploadTileTextures(
  gl: WebGL2RenderingContext,
  pixels: GeoTiffTilePixels,
  textureFormat: GLTextureFormat,
): GeoTiffTileTextures {
  const { planes, width, height, halo, mask } = pixels;
  const paddedWidth = width + 2 * halo;
  const paddedHeight = height + 2 * halo;

  const texture = createTextureArray(gl, {
    width: paddedWidth,
    height: paddedHeight,
    planes: planes.map(toGlView),
    format: textureFormat,
  });
  let byteLength =
    paddedWidth * paddedHeight * planes.length * textureFormat.bytesPerPixel;

  let maskTexture: WebGLTexture | undefined;
  if (mask !== null) {
    maskTexture = createTexture2D(gl, {
      width,
      height,
      data: mask,
      format: inferTextureFormat(gl, 1, 8, "unorm"),
      // Nearest, so a mask edge never interpolates into a half-transparent
      // fringe.
      linear: false,
    });
    byteLength += width * height;
  }

  return { texture, mask: maskTexture, width, height, halo, byteLength };
}

/**
 * Contour renderer: `ValueTexture` seed → `Isoband`, `ValueGradient` or
 * `ClearColor` → `ContourLine`, over any sample format the texture table
 * knows.
 */
function createContourRenderer(
  layout: SampleLayout,
  gl: WebGL2RenderingContext,
  contour: ContourRenderOptions,
): GeoTiffRenderer {
  // Everything a tile's props need is resolved once here: `buildPipeline`
  // runs per tile and `getUniforms` per tile per frame, so no colour parsing
  // or array allocation may live there.
  const resolved = resolveContourOptions(contour, layout.bandCount);

  const {
    format: textureFormat,
    denorm,
    nodataSampled,
  } = bandSampling(layout, gl);
  const seed = ValueTexture[textureFormat.sampler];

  const colorTexture = (
    glContext: WebGL2RenderingContext,
    image: BandColorImage,
    linear: boolean,
  ): WebGLTexture =>
    createTexture2D(glContext, {
      width: image.width,
      height: image.height,
      data: image.data,
      format: inferTextureFormat(glContext, 4, 8, "unorm"),
      linear,
    });

  /**
   * The band to read and the modules after the seed and mask, with their
   * props. One instance is shared by reference with every tile's pipeline,
   * so `getUniforms` reads precomputed objects and a re-style is a rebuild
   * of this one object.
   */
  interface ContourStyle {
    band: number;
    /** `value = raw · scale + offset`, with GDAL scale/offset for the band. */
    scale: number;
    offset: number;
    fill:
      | { module: typeof Isoband; props: IsobandProps }
      | { module: typeof ValueGradient; props: ValueGradientProps }
      | { module: typeof ClearColor; props?: undefined };
    lines?: ContourLineProps;
  }

  const createStyle = (
    glContext: WebGL2RenderingContext,
    options: ResolvedContourOptions,
  ): ContourStyle => {
    // The declared mode is the one discriminant; the images are its
    // payload and `resolveContourOptions` guarantees each is present for
    // its own mode.
    let fill: ContourStyle["fill"];
    switch (options.fill) {
      case "bands":
        fill = {
          module: Isoband,
          props: {
            thresholds: options.thresholds,
            includeLower: options.includeLower,
            includeUpper: options.includeUpper,
            // One texel per band: NEAREST, so a band never bleeds into the next.
            colors: {
              texture: colorTexture(glContext, options.bandImage!, false),
              target: glContext.TEXTURE_2D,
            },
          },
        };
        break;
      case "gradient":
        fill = {
          module: ValueGradient,
          props: {
            min: options.gradient!.min,
            max: options.gradient!.max,
            includeLower: options.includeLower,
            includeUpper: options.includeUpper,
            // A ramp: LINEAR, so the shader interpolates between samples.
            colors: {
              texture: colorTexture(glContext, options.gradient!.image, true),
              target: glContext.TEXTURE_2D,
            },
          },
        };
        break;
      case "none":
        fill = { module: ClearColor };
        break;
      default:
        throw new RangeError(
          `unknown contour fill ${JSON.stringify(options.fill satisfies never)}`,
        );
    }
    return {
      band: options.band,
      scale: denorm * (layout.scales[options.band] ?? 1),
      offset: layout.offsets[options.band] ?? 0,
      fill,
      lines: options.lines
        ? { thresholds: options.thresholds, ...options.lines }
        : undefined,
    };
  };

  const destroyStyle = (
    glContext: WebGL2RenderingContext,
    style: ContourStyle,
  ): void => {
    if (style.fill.props) {
      glContext.deleteTexture(style.fill.props.colors.texture);
    }
  };

  /**
   * The current style — `undefined` until the first `prepare` has created its
   * textures — and the configuration the next `prepare` applies, initially
   * the one the renderer was created with.
   */
  let style: ContourStyle | undefined;
  let pending: ResolvedContourOptions | null = resolved;

  const modulesFor = (textures: GeoTiffTileTextures): RenderPipeline => {
    if (!style) {
      throw new Error(
        "buildPipeline needs the contour colour textures: call prepare(gl) first",
      );
    }
    return [
      {
        module: seed,
        props: {
          texture: { texture: textures.texture, target: gl.TEXTURE_2D_ARRAY },
          band: style.band,
          nodata: nodataSampled,
          scale: style.scale,
          offset: style.offset,
          size: new Float32Array([textures.width, textures.height]),
          halo: textures.halo,
        },
      },
      ...maskModule(gl, textures),
      style.fill,
      ...(style.lines ? [{ module: ContourLine, props: style.lines }] : []),
    ];
  };

  const pipelines = livePipelines(modulesFor);
  // Contours interpolate `value` manually, so each tile carries a halo of
  // neighbour texels: without it the outer half texel clamps to the tile's
  // own edge and every isoline breaks into a step at the seam.
  const haloCache = new DecodedTileCache();

  return {
    loadTilePixels: (image, options) =>
      fetchTilePixels(image, options, haloCache),
    uploadTileTextures: (glContext, pixels) =>
      uploadTileTextures(glContext, pixels, textureFormat),
    buildPipeline: pipelines.buildPipeline,
    destroyTileTextures: pipelines.destroyTileTextures,
    prepare: (glContext) => {
      if (!pending) {
        return;
      }
      // Consumed before the attempt, so a failure is reported once rather
      // than rethrown on every frame.
      const next = pending;
      pending = null;
      // Create the new textures before deleting the old: if that fails the
      // tiles keep a live texture and consistent (old) props.
      const nextStyle = createStyle(glContext, next);
      if (style) {
        destroyStyle(glContext, style);
      }
      style = nextStyle;
      pipelines.rebuild();
    },
    destroy: (glContext) => {
      haloCache.clear();
      pipelines.clear();
      if (style) {
        destroyStyle(glContext, style);
        style = undefined;
      }
    },
    updateContour: (next) => {
      pending = next;
    },
    updateImagery: () => {
      throw new RangeError(
        "updateImagery needs the imagery renderer; this one draws contours",
      );
    },
  };
}
