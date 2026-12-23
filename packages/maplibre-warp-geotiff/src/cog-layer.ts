import type {
  ConcurrencyLimiter,
  DecoderPool,
  GeoTIFF,
} from "@developmentseed/geotiff";
import {
  defaultDecoderPool,
  PerOriginSemaphore,
} from "@developmentseed/geotiff";
import type { EpsgResolver, ProjectionDefinition } from "@developmentseed/proj";
import {
  epsgResolver as defaultEpsgResolver,
  parseWkt,
} from "@developmentseed/proj";
import type {
  GeographicBounds,
  PlanarRasterLayerProps,
  PlanarSource,
  PlanarTileSource,
} from "@yutannihilation/maplibre-warp-raster";
import {
  PlanarRasterLayer,
  projectionFunctions,
} from "@yutannihilation/maplibre-warp-raster";
import type { Map as MapLibreMap } from "maplibre-gl";
import { geoTiffToDescriptor, imageForLevel } from "./geotiff-tileset.js";
import { fetchGeoTIFF, planarTile } from "./geotiff-utils.js";
import { layoutFromTags, readExtraSamples } from "./tiff-layout.js";

/**
 * Default per-origin request cap. Six matches the browser's HTTP/1.1
 * per-origin connection limit; raise it for HTTP/2 or HTTP/3 sources.
 */
const DEFAULT_CONCURRENCY_LIMITER = new PerOriginSemaphore({ maxRequests: 6 });

export interface COGLayerProps extends PlanarRasterLayerProps {
  /**
   * The Cloud-Optimized GeoTIFF: a URL, an `ArrayBuffer` holding the whole
   * file, or an already-opened {@link GeoTIFF}.
   */
  geotiff: GeoTIFF | string | URL | ArrayBuffer;

  /**
   * Resolves numeric EPSG codes found in the GeoTIFF to projection
   * definitions. The default queries epsg.io and caches results.
   */
  epsgResolver?: EpsgResolver;

  /** Worker pool for decoding tiles. Defaults to a shared pool. */
  pool?: DecoderPool;

  /**
   * Caps concurrent HTTP requests. Pass `null` to disable. Ignored when
   * `geotiff` is an already-opened {@link GeoTIFF} — wire the limiter through
   * `GeoTIFF.fromUrl` instead.
   */
  concurrencyLimiter?: ConcurrencyLimiter | null;

  /** Called once the GeoTIFF header has been read and its CRS resolved. */
  onGeoTIFFLoad?(
    geotiff: GeoTIFF,
    info: {
      projection: ProjectionDefinition;
      geographicBounds: GeographicBounds;
    },
  ): void;
}

/**
 * Renders a COG as a MapLibre custom layer, reprojecting from the file's own
 * CRS on the GPU.
 *
 * ```ts
 * map.addLayer(
 *   new COGLayer({ id: "cog", geotiff: url }),
 *   "waterway-label", // draw under MapLibre's labels
 * );
 * ```
 *
 * The rendering, the live re-styling (`setContour`, `setBands`,
 * `setRescale`) and the warp are {@link PlanarRasterLayer}'s; this class
 * opens the file and describes it: its CRS, its overview pyramid, its
 * sample layout from the TIFF tags, and its tiles as band planes.
 */
export class COGLayer extends PlanarRasterLayer {
  private readonly props: COGLayerProps;
  private geotiff?: GeoTIFF;

  constructor(props: COGLayerProps) {
    super(props);
    this.props = props;
  }

  /** The opened GeoTIFF, once the header has been read. */
  get source(): GeoTIFF | undefined {
    return this.geotiff;
  }

  override onRemove(map: MapLibreMap, gl: WebGL2RenderingContext): void {
    super.onRemove(map, gl);
    this.geotiff = undefined;
  }

  protected override onSourceOpened(info: {
    projection: ProjectionDefinition;
    geographicBounds: GeographicBounds;
  }): void {
    this.props.onGeoTIFFLoad?.(this.geotiff!, info);
  }

  protected async openSource({
    signal,
  }: {
    map: MapLibreMap;
    gl: WebGL2RenderingContext;
    signal: AbortSignal;
  }): Promise<PlanarSource | null> {
    this.geotiff = undefined;

    const geotiff = await fetchGeoTIFF(this.props.geotiff, {
      concurrencyLimiter:
        this.props.concurrencyLimiter === undefined
          ? DEFAULT_CONCURRENCY_LIMITER
          : this.props.concurrencyLimiter,
      signal,
    });
    if (signal.aborted) {
      return null;
    }
    this.geotiff = geotiff;
    // The header is enough to check a contour band; the CRS lookup below can
    // take much longer.
    this.announceBandCount(geotiff.cachedTags.samplesPerPixel);

    const crs = geotiff.crs;
    const resolveEpsg = this.props.epsgResolver ?? defaultEpsgResolver;
    // Two independent reads — an EPSG lookup and a tag the library does not
    // prefetch, which decides whether a fourth band is alpha or data — so
    // they overlap. Contours read one band and never need the tag.
    const [projection, extraSamples] = await Promise.all([
      typeof crs === "number" ? resolveEpsg(crs) : parseWkt(crs),
      this.props.contour ? null : readExtraSamples(geotiff.image),
    ]);
    if (signal.aborted) {
      return null;
    }

    const fns = projectionFunctions(projection);
    const descriptor = geoTiffToDescriptor(geotiff, fns);
    // Throws for tags the renderer cannot draw; the base class reports a
    // RangeError from the options as unrecoverable.
    const layout = layoutFromTags(geotiff, extraSamples);

    const pool = this.props.pool ?? defaultDecoderPool();
    // The file's tiles as the renderer reads them: decoded in the worker
    // pool, clipped at the image edge, one plane per band. Batched fetches
    // let the library coalesce byte ranges for a contour tile's neighbours.
    const tiles: PlanarTileSource = {
      tileCount: (z) => imageForLevel(geotiff, z).tileCount,
      fetchTile: async (z, x, y, { signal }) =>
        planarTile(
          await imageForLevel(geotiff, z).fetchTile(x, y, {
            boundless: false,
            pool,
            signal,
          }),
        ),
      fetchTiles: async (z, xy, { signal }) =>
        (
          await imageForLevel(geotiff, z).fetchTiles(
            xy.map(([x, y]): [number, number] => [x, y]),
            { boundless: false, pool, signal },
          )
        ).map(planarTile),
    };

    return { projection, descriptor, layout, tiles };
  }
}
