/**
 * The layer half shared by every source that decodes to band planes: option
 * validation, the live re-styling methods, projection and bounds, the mesh
 * and the GPU upload. A source package implements {@link openSource}.
 */

import type { ProjectionDefinition } from "@developmentseed/proj";
import { transformBounds } from "@developmentseed/proj";
import type { CustomRenderMethodInput, Map as MapLibreMap } from "maplibre-gl";
import {
  epsg3857FromMercator,
  MAX_WEB_MERCATOR_LAT,
  mercatorFromEPSG3857,
} from "./mercator.js";
import type { TileMeshData } from "./mesh.js";
import { buildTileMesh, DEFAULT_MAX_ERROR, GpuMesh } from "./mesh.js";
import type {
  RasterCustomLayerProps,
  RasterSource,
  RasterTileData,
  RasterTilePayload,
} from "./raster-custom-layer.js";
import {
  RasterCustomLayer,
  UnrecoverableSourceError,
} from "./raster-custom-layer.js";
import type {
  ContourBandWithColor,
  ContourGradient,
  ContourRenderOptions,
  ResolvedContourOptions,
} from "./renderer/contour-options.js";
import { resolveContourOptions } from "./renderer/contour-options.js";
import type { ImageryRenderOptions, Rescale } from "./renderer/imagery.js";
import { validateImageryOptions } from "./renderer/imagery.js";
import type {
  TilePixels,
  TileRenderer,
  TileTextures,
} from "./renderer/renderer.js";
import { createRenderer } from "./renderer/renderer.js";
import type {
  PlanarTileSource,
  SampleLayout,
} from "./renderer/sample-layout.js";
import { abortError } from "./renderer/typed-array.js";
import type { RenderPipeline } from "./shader/module.js";
import type { RasterTilesetDescriptor } from "./tileset/tileset-interface.js";
import type { Bounds, Point, TileIndex } from "./tileset/types.js";
import { createInitialWebMercatorTriangulation } from "./tileset/web-mercator-clamp.js";

export interface PlanarRasterLayerProps
  extends RasterCustomLayerProps,
    ImageryRenderOptions {
  /**
   * Maximum reprojection error of the warp mesh, in source pixels. Lower
   * values give denser meshes.
   *
   * @default 0.125
   */
  maxError?: number;

  /**
   * Render the raster as contours — filled bands or a continuous gradient,
   * with or without lines — instead of as imagery. See
   * {@link ContourRenderOptions}; {@link PlanarRasterLayer.setContour}
   * switches between them live. `bands` and `rescale` are ignored with
   * `contour`.
   */
  contour?: ContourRenderOptions;
}

/** The dataset's extent in WGS 84 degrees. */
export interface GeographicBounds {
  west: number;
  south: number;
  east: number;
  north: number;
}

/** What {@link PlanarRasterLayer.openSource} resolves to. */
export interface PlanarSource {
  /** The resolved source CRS, for the subclass's load callback. */
  projection: ProjectionDefinition;
  /**
   * The tile pyramid, with its converters built from `projection` (see
   * `projectionFunctions`).
   */
  descriptor: RasterTilesetDescriptor;
  layout: SampleLayout;
  tiles: PlanarTileSource;
}

/**
 * A {@link RasterCustomLayer} whose tiles are band planes drawn by the
 * shared renderer: imagery (`bands`, `rescale`) or contours (`contour`).
 *
 * Subclasses implement {@link openSource}, which opens the file, resolves
 * its CRS and describes its pyramid, samples and tiles; everything after
 * that is common.
 */
export abstract class PlanarRasterLayer extends RasterCustomLayer {
  private readonly planarProps: PlanarRasterLayerProps;
  /** Current contour options; starts as `props.contour`, see {@link setContour}. */
  private contour?: ContourRenderOptions;
  /**
   * {@link contour} resolved: validated once, fed to the renderer, and what
   * {@link getBands} and {@link getGradient} read.
   */
  private resolvedContour?: ResolvedContourOptions;
  /** Current imagery options; start as the props', see {@link setBands}. */
  private imagery: ImageryRenderOptions;
  private renderer?: TileRenderer;
  /** The open source's sample layout, for option checks after opening. */
  private layout?: SampleLayout;
  /**
   * The band count a subclass reported while the source was still opening,
   * see {@link announceBandCount}. {@link layout} takes over once it is set.
   */
  private openingBandCount?: number;

  constructor(props: PlanarRasterLayerProps) {
    super(props);
    // Fail here rather than inside the retried source-open path; what
    // depends on the source is checked again when it is known.
    if (props.contour) {
      this.resolvedContour = resolveContourOptions(props.contour);
    }
    validateImageryOptions(props);
    this.planarProps = props;
    this.contour = props.contour;
    this.imagery = { bands: props.bands, rescale: props.rescale };
  }

  /**
   * Open the source: read its header, resolve its CRS, and describe its
   * pyramid, samples and tiles. Called from the base class's retried open
   * path; return `null` when `signal` aborts.
   */
  protected abstract openSource(context: {
    map: MapLibreMap;
    gl: WebGL2RenderingContext;
    signal: AbortSignal;
  }): Promise<PlanarSource | null>;

  /**
   * For {@link openSource} to call as soon as it knows how many bands the
   * source has, which is usually well before its CRS is resolved. From then
   * on {@link setContour} refuses a band the source lacks; before, such a
   * call is only caught when the renderer is built, and fails the open.
   */
  protected announceBandCount(bandCount: number): void {
    this.openingBandCount = bandCount;
  }

  /**
   * Called once the source has opened and its options have been checked
   * against it, with the dataset's true (unclamped) extent.
   */
  protected onSourceOpened?(info: {
    projection: ProjectionDefinition;
    geographicBounds: GeographicBounds;
  }): void;

  /**
   * The contour band model with colours, for legends. Available before the
   * source has opened, since it depends only on the options; empty unless
   * the fill is `"bands"`.
   */
  getBands(): ContourBandWithColor[] {
    return this.resolvedContour?.bands.slice() ?? [];
  }

  /**
   * The gradient fill's domain and colour stops, for legends. Available
   * before the source has opened; `null` unless the fill is `"gradient"`.
   */
  getGradient(): ContourGradient | null {
    const gradient = this.resolvedContour?.gradient;
    return gradient
      ? { min: gradient.min, max: gradient.max, stops: gradient.stops.slice() }
      : null;
  }

  /**
   * Re-style the contours without reloading anything: thresholds, colours,
   * the fill mode (`"bands"`, `"gradient"`, `"none"`), lines on or off and
   * their style. Tiles already on the GPU pick the change up on the next
   * frame, which this schedules; a new module chain is compiled on demand.
   * Applies at `onAdd` if the layer is not on a map yet.
   *
   * The new colour textures are created in that frame's `prerender`. If that
   * fails the error is logged and the previous style stays.
   *
   * `band` may change too: every band is on the GPU as a layer of the tile's
   * texture array.
   *
   * Refused with a `RangeError`: any option that fails the constructor's
   * validation, a `band` the source does not have, and a layer created
   * without `contour` (recreate the layer to switch imagery to contours).
   */
  setContour(contour: ContourRenderOptions): void {
    if (!this.contour) {
      throw new RangeError(
        "setContour needs a layer created with `contour`; imagery cannot be switched to contours in place",
      );
    }
    // Resolved exactly once: this validates, feeds the renderer, and is what
    // `getBands()` hands out afterwards.
    const resolved = resolveContourOptions(
      contour,
      this.layout?.bandCount ?? this.openingBandCount,
    );
    if (this.renderer) {
      // Recorded now, applied by `prepare` in the next frame's `prerender`,
      // inside MapLibre's GL-state bracket.
      this.renderer.updateContour(resolved);
      this.map?.triggerRepaint();
    }
    this.contour = contour;
    this.resolvedContour = resolved;
  }

  /**
   * Re-compose the imagery without reloading anything: another selection of
   * source bands (`[gray]`, `[r, g, b]` or `[r, g, b, a]`, 0-based) and,
   * optionally, another stretch; without `rescale` the current one is kept.
   * Every band is already on the GPU, so tiles pick the change up on the
   * next frame, which this schedules. Applies at `onAdd` if the layer is not
   * on a map yet.
   *
   * Refused with a `RangeError`, leaving the current options in place: a
   * layer created with `contour`, a band outside the source, a selection
   * the source forbids, or a stretch that does not fit it.
   */
  setBands(bands: readonly number[], rescale?: Rescale): void {
    this.setImagery({ bands, rescale: rescale ?? this.imagery.rescale });
  }

  /**
   * Re-stretch the imagery without reloading anything; `undefined` returns
   * to the default, which only 8-bit unsigned rasters have. Same rules and
   * timing as {@link setBands}.
   */
  setRescale(rescale: Rescale | undefined): void {
    this.setImagery({ ...this.imagery, rescale });
  }

  private setImagery(imagery: ImageryRenderOptions): void {
    if (this.contour) {
      throw new RangeError(
        "setBands/setRescale need a layer created without `contour`; its tiles are drawn as contours",
      );
    }
    validateImageryOptions(imagery);
    if (this.renderer) {
      // Validates against the source's layout before touching any tile.
      this.renderer.updateImagery(imagery);
      this.map?.triggerRepaint();
    }
    this.imagery = imagery;
  }

  /**
   * Before the tile uploads: create or replace the renderer's layer-wide
   * textures (a palette's colormap, the contour colours), so the tiles built
   * this frame can reference them.
   *
   * A failure is logged, not rethrown: out of `prerender` it would escape
   * MapLibre's render loop and take every layer's frame down with it.
   * `prepare` consumes the work it attempted, so this logs once per failed
   * change rather than once per frame. If the very first `prepare` failed,
   * tile uploads then fail through the scheduler's bounded retry path, since
   * `buildPipeline` has nothing to build from.
   */
  override prerender(
    gl: WebGL2RenderingContext,
    args: CustomRenderMethodInput,
  ): void {
    try {
      this.renderer?.prepare(gl);
    } catch (error) {
      console.error(
        `[${this.id}] failed to create the layer's textures`,
        error,
      );
    }
    super.prerender(gl, args);
  }

  override onRemove(map: MapLibreMap, gl: WebGL2RenderingContext): void {
    super.onRemove(map, gl);
    this.renderer?.destroy(gl);
    this.renderer = undefined;
    this.layout = undefined;
    this.openingBandCount = undefined;
  }

  protected async createSource(context: {
    map: MapLibreMap;
    gl: WebGL2RenderingContext;
    signal: AbortSignal;
  }): Promise<RasterSource | null> {
    const { gl, signal } = context;
    // A retry re-runs this method, so release anything a previous attempt
    // managed to allocate before it failed: a frame's `prerender` may have had
    // the renderer create its textures by then.
    this.renderer?.destroy(gl);
    this.renderer = undefined;
    this.layout = undefined;
    // `openingBandCount` stays: a retry opens the same source.

    const source = await this.openSource(context);
    if (source === null || signal.aborted) {
      return null;
    }
    const { projection, descriptor, layout, tiles } = source;

    // `transformBounds` densifies the edges, so a CRS whose boundary bows
    // outward in lng/lat is fully enclosed. Reprojecting only the four corners
    // would under-cover it.
    const rawBounds = transformBounds(
      descriptor.projectTo4326,
      ...descriptor.projectedBounds,
    );
    // Web Mercator cannot represent latitudes beyond ±85.051°, and tile
    // selection converts these bounds through `lngLat → common space`.
    const wgs84Bounds: Bounds = [
      rawBounds[0],
      Math.max(rawBounds[1], -MAX_WEB_MERCATOR_LAT),
      rawBounds[2],
      Math.min(rawBounds[3], MAX_WEB_MERCATOR_LAT),
    ];

    let renderer: TileRenderer;
    try {
      renderer = createRenderer(layout, gl, {
        contour: this.contour,
        ...this.imagery,
      });
    } catch (error) {
      // Every I/O is done by now: a RangeError here says the options do not
      // fit the source, which no retry can change.
      throw error instanceof RangeError
        ? new UnrecoverableSourceError(error)
        : error;
    }
    this.renderer = renderer;
    this.layout = layout;

    this.onSourceOpened?.({
      projection,
      // The unclamped extent: callers want the dataset's true footprint, while
      // `wgs84Bounds` above is clamped for tile selection.
      geographicBounds: {
        west: rawBounds[0],
        south: rawBounds[1],
        east: rawBounds[2],
        north: rawBounds[3],
      },
    });

    const maxError = this.planarProps.maxError ?? DEFAULT_MAX_ERROR;

    // Source CRS ↔ MapLibre mercator [0, 1]. Built once so the reprojector
    // sees stable closures.
    const forwardReproject = (x: number, y: number): Point =>
      mercatorFromEPSG3857(descriptor.projectTo3857(x, y));
    const inverseReproject = (mx: number, my: number): Point =>
      descriptor.projectFrom3857(...epsg3857FromMercator([mx, my]));

    // Everything up to the GPU upload: fetch, decode and mesh generation run
    // here, asynchronously; `upload` runs later, from `prerender`.
    const loadTile = async (
      index: TileIndex,
      { signal }: { signal: AbortSignal },
    ): Promise<RasterTileData> => {
      const pixels = await renderer.loadTilePixels(tiles, {
        z: index.z,
        x: index.x,
        y: index.y,
        signal,
      });

      if (signal.aborted) {
        throw abortError();
      }

      const level = descriptor.levels[index.z]!;
      const { forwardTransform, inverseTransform } = level.tileTransform(
        index.x,
        index.y,
      );

      // Corner latitudes of the *decoded* extent — edge tiles are clipped, so
      // the nominal tile corners would overstate it.
      const latAt = (px: number, py: number) =>
        descriptor.projectTo4326(...forwardTransform(px, py))[1];
      const initialTriangulation = createInitialWebMercatorTriangulation({
        topLeft: latAt(0, 0),
        topRight: latAt(pixels.width, 0),
        bottomLeft: latAt(0, pixels.height),
        bottomRight: latAt(pixels.width, pixels.height),
      });

      const meshData = buildTileMesh(
        pixels.width,
        pixels.height,
        {
          forwardTransform,
          inverseTransform,
          forwardReproject,
          inverseReproject,
        },
        { maxError, initialTriangulation },
      );

      return { upload: (gl) => uploadTile(gl, renderer, pixels, meshData) };
    };

    return { descriptor, wgs84Bounds, loadTile };
  }
}

/**
 * Upload one decoded tile: textures, mesh and module chain.
 *
 * A module-level function rather than a closure inside the loader, so that
 * the payload's `destroy` captures only the GPU handles. Nested in the
 * loader, it would share the loader's closure context and keep the tile's
 * decoded pixels and mesh arrays alive for as long as the tile stays cached.
 *
 * Anything created before a throw is released, so a failed upload leaks
 * nothing however often the scheduler retries it.
 */
function uploadTile(
  gl: WebGL2RenderingContext,
  renderer: TileRenderer,
  pixels: TilePixels,
  meshData: TileMeshData,
): RasterTilePayload {
  const textures: TileTextures = renderer.uploadTileTextures(gl, pixels);
  let mesh: GpuMesh | undefined;
  let pipeline: RenderPipeline;
  try {
    mesh = new GpuMesh(gl, meshData);
    pipeline = renderer.buildPipeline(textures);
  } catch (error) {
    mesh?.destroy(gl);
    renderer.destroyTileTextures(gl, textures);
    throw error;
  }
  const gpuMesh = mesh;
  return {
    mesh: gpuMesh,
    pipeline,
    byteLength: textures.byteLength + meshData.byteLength,
    destroy: (glContext) => {
      gpuMesh.destroy(glContext);
      renderer.destroyTileTextures(glContext, textures);
    },
  };
}
