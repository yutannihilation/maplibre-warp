import type { EpsgResolver, ProjectionDefinition } from "@developmentseed/proj";
import {
  epsgResolver as defaultEpsgResolver,
  parseWkt,
} from "@developmentseed/proj";
import type {
  GeographicBounds,
  PlanarRasterLayerProps,
  PlanarSource,
} from "@yutannihilation/maplibre-warp-raster";
import {
  PlanarRasterLayer,
  projectionFunctions,
  UnrecoverableSourceError,
} from "@yutannihilation/maplibre-warp-raster";
import type { Map as MapLibreMap } from "maplibre-gl";
import * as zarr from "zarrita";
import type { DimensionRoles } from "./dimensions.js";
import { resolveDimensions } from "./dimensions.js";
import type { GeoZarrCrs, GeoZarrMetadata } from "./geozarr.js";
import { parseGeoZarr } from "./geozarr.js";
import type { ZarrInput, ZarrNode } from "./open.js";
import { nodeName, openZarrNode } from "./open.js";
import { layoutFromArray } from "./zarr-layout.js";
import { createTileSource } from "./zarr-tiles.js";
import type { ZarrLevel } from "./zarr-tileset.js";
import { zarrToDescriptor } from "./zarr-tileset.js";

/** What {@link ZarrLayerProps.onZarrLoad} reports about one level. */
export interface ZarrLevelInfo {
  path: string;
  width: number;
  height: number;
  tileWidth: number;
  tileHeight: number;
}

export interface ZarrLayerProps extends PlanarRasterLayerProps {
  /**
   * The store: a URL (opened with zarrita's `FetchStore`, consolidated
   * metadata used when present), or a zarrita `Group` or `Array` the caller
   * opened — for authentication, a custom fetch, range coalescing or a
   * non-HTTP store.
   */
  zarr: ZarrInput;
  /** Path under `zarr` to the multiscale group or the array. */
  variable?: string;
  /**
   * Index to pin for each non-spatial dimension, by name. Every non-spatial
   * dimension but one must be pinned; the one left over is the band axis.
   * With none left over the raster has one band.
   */
  selection?: Readonly<Record<string, number>>;
  /**
   * The value that marks missing samples, in raw sample units, or `null`
   * for none. By default the array's CF `_FillValue` attribute, then
   * `missing_value`. The Zarr `fill_value` is not taken as nodata, since
   * every array has one and it is usually 0: pass it here if the store uses
   * it as a sentinel. NaN samples are always missing.
   */
  nodata?: number | null;
  /** Attributes to read the conventions from instead of the store's own. */
  metadata?: Readonly<Record<string, unknown>>;
  /** Resolves `proj:code` EPSG codes; the default queries epsg.io, cached. */
  epsgResolver?: EpsgResolver;
  /** Called once the store is open, its CRS resolved and its options checked. */
  onZarrLoad?(
    node: ZarrNode,
    info: {
      projection: ProjectionDefinition;
      geographicBounds: GeographicBounds;
      /** Finest first. */
      levels: readonly ZarrLevelInfo[];
      dimensionNames: readonly string[];
      bandCount: number;
    },
  ): void;
}

/**
 * Renders a GeoZarr store as a MapLibre custom layer, reprojecting from its
 * own CRS on the GPU.
 *
 * ```ts
 * map.addLayer(
 *   new ZarrLayer({ id: "dem", zarr: url, contour: { thresholds } }),
 *   "waterway-label",
 * );
 * ```
 *
 * The rendering, the live re-styling and the warp are
 * {@link PlanarRasterLayer}'s; this class opens the store and describes it:
 * the CRS and pyramid from the `spatial`, `proj` and `multiscales`
 * conventions, the samples from the array's dtype, and its chunks as tiles.
 * A problem with the store's metadata or the layer's options is reported
 * as an `UnrecoverableSourceError`; store and network failures are retried
 * by the base class.
 */
export class ZarrLayer extends PlanarRasterLayer {
  private readonly props: ZarrLayerProps;
  private node?: ZarrNode;
  /** What `onZarrLoad` reports about the store, kept until the base calls. */
  private storeInfo?: {
    levels: ZarrLevelInfo[];
    dimensionNames: string[];
    bandCount: number;
  };

  constructor(props: ZarrLayerProps) {
    super(props);
    const { nodata } = props;
    if (nodata !== undefined && nodata !== null && !Number.isFinite(nodata)) {
      throw new RangeError(
        `nodata must be a finite number or null, got ${nodata}`,
      );
    }
    this.props = props;
  }

  /** The opened node, once the store has been read. */
  get source(): ZarrNode | undefined {
    return this.node;
  }

  override onRemove(map: MapLibreMap, gl: WebGL2RenderingContext): void {
    super.onRemove(map, gl);
    this.node = undefined;
  }

  protected override onSourceOpened(info: {
    projection: ProjectionDefinition;
    geographicBounds: GeographicBounds;
  }): void {
    this.props.onZarrLoad?.(this.node!, {
      ...info,
      ...this.storeInfo!,
    });
  }

  protected async openSource({
    signal,
  }: {
    map: MapLibreMap;
    gl: WebGL2RenderingContext;
    signal: AbortSignal;
  }): Promise<PlanarSource | null> {
    this.node = undefined;
    try {
      return await this.describe(signal);
    } catch (error) {
      // The store's metadata or the options do not fit: no retry can help.
      throw error instanceof RangeError
        ? new UnrecoverableSourceError(error)
        : error;
    }
  }

  private async describe(signal: AbortSignal): Promise<PlanarSource | null> {
    const { variable, selection, metadata } = this.props;
    const { node, parent } = await openZarrNode(this.props.zarr, {
      variable,
      // `metadata` replaces the store's attributes, the parent's included.
      parent: metadata === undefined,
      signal,
    });
    // A node the caller opened comes back without a read in between, so the
    // layer may have been removed since `openZarrNode` checked.
    if (signal.aborted) {
      return null;
    }
    this.node = node;

    const meta = parseGeoZarr(metadata ?? conventionAttrs(node, parent));

    // Independent reads: the levels' metadata and an EPSG lookup.
    const [described, projection] = await Promise.all([
      openLevels(node, meta, signal).then((arrays) => {
        const result = describeLevels(arrays, meta, selection);
        // Known before the CRS lookup returns, so `setContour` checks its
        // band from here on.
        if (!signal.aborted) {
          this.announceBandCount(result.roles.bandCount);
        }
        return result;
      }),
      resolveCrs(meta.crs, this.props.epsgResolver ?? defaultEpsgResolver),
    ]);
    if (signal.aborted) {
      return null;
    }
    const { finest, dimensionNames, roles, levels } = described;

    const fns = projectionFunctions(projection);

    const layout = layoutFromArray({
      dtype: finest.dtype,
      attrs: finest.attrs,
      bandCount: roles.bandCount,
      nodata: this.props.nodata,
    });
    const descriptor = zarrToDescriptor(levels, fns);
    const tiles = createTileSource(levels, roles, finest.dtype);

    this.storeInfo = {
      levels: levels.map(({ path, width, height, tileWidth, tileHeight }) => ({
        path,
        width,
        height,
        tileWidth,
        tileHeight,
      })),
      dimensionNames,
      bandCount: roles.bandCount,
    };
    return { projection, descriptor, layout, tiles };
  }
}

type AnyArray = zarr.Array<zarr.DataType, zarr.Readable>;

const CRS_KEYS = ["proj:code", "proj:wkt2", "proj:projjson"];

/**
 * The attributes the conventions are read from: the node's own, over
 * defaults from the group that directly contains it. Only these are
 * inherited:
 *
 * - the group's `spatial:*` properties;
 * - for an array that is a level of the group's pyramid, the
 *   `spatial:transform` and `spatial:shape` of its own `multiscales.layout`
 *   item, which is where the convention puts a level's position;
 * - the group's `proj:*` properties, unless the node has any of its own:
 *   the three are one CRS definition and are replaced as a whole.
 *
 * `multiscales` itself describes the group and is never inherited. A
 * `null` of the node's own counts as absent and hides nothing.
 */
function conventionAttrs(
  node: ZarrNode,
  parent: zarr.Group<zarr.Readable> | undefined,
): Readonly<Record<string, unknown>> {
  if (!parent) {
    return node.attrs;
  }
  const own: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node.attrs)) {
    if (value !== null && value !== undefined) {
      own[key] = value;
    }
  }
  const ownsCrs = CRS_KEYS.some((key) => key in own);
  const inherited: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parent.attrs)) {
    if (key.startsWith("spatial:") || (key.startsWith("proj:") && !ownsCrs)) {
      inherited[key] = value;
    }
  }
  if (node.kind === "array") {
    const name = nodeName(node.path);
    const multiscales = parent.attrs.multiscales as
      | { layout?: unknown }
      | null
      | undefined;
    const layout = Array.isArray(multiscales?.layout) ? multiscales.layout : [];
    const item = layout.find(
      (entry): entry is Record<string, unknown> =>
        typeof entry === "object" &&
        entry !== null &&
        typeof entry.asset === "string" &&
        entry.asset.replace(/^(\.\/)+/, "").replace(/\/+$/, "") === name,
    );
    for (const key of ["spatial:transform", "spatial:shape"]) {
      if (item?.[key] !== undefined) {
        inherited[key] = item[key];
      }
    }
  }
  return { ...inherited, ...own };
}

/** What the level arrays say once they are checked against each other. */
interface DescribedLevels {
  finest: AnyArray;
  dimensionNames: string[];
  roles: DimensionRoles;
  /** Finest first. */
  levels: ZarrLevel[];
}

/**
 * Check the opened level arrays against the conventions and each other:
 * one dtype, one set of dimension names, the shapes `spatial:shape` gives,
 * one band count, and a `selection` inside the finest level.
 */
function describeLevels(
  arrays: readonly AnyArray[],
  meta: GeoZarrMetadata,
  selection: Readonly<Record<string, number>> | undefined,
): DescribedLevels {
  const finest = arrays[0]!;
  const { dtype } = finest;
  const dimensionNames = checkedDimensionNames(finest);
  arrays.forEach((array, i) => {
    const level = meta.levels[i]!;
    if (array.dtype !== dtype) {
      throw new RangeError(
        `level ${i} (${level.path}) has dtype ${array.dtype}, level 0 has ${dtype}; every level must share one`,
      );
    }
    const names = checkedDimensionNames(array);
    if (names.join("\0") !== dimensionNames.join("\0")) {
      throw new RangeError(
        `level ${i} (${level.path}) has dimensions ${JSON.stringify(names)}, level 0 has ${JSON.stringify(dimensionNames)}`,
      );
    }
  });

  const axes = resolveDimensions(dimensionNames, meta, selection);
  const shape = finest.shape;
  for (const [axis, index] of axes.pins) {
    if (index >= shape[axis]!) {
      throw new RangeError(
        `selection pins ${JSON.stringify(dimensionNames[axis])} to ${index}, outside its length ${shape[axis]}`,
      );
    }
  }
  const bandCount = axes.bandAxis === null ? 1 : shape[axes.bandAxis]!;
  const roles: DimensionRoles = { ...axes, bandCount };

  const levels: ZarrLevel[] = arrays.map((array, i) => {
    const level = meta.levels[i]!;
    const { yAxis, xAxis, bandAxis } = axes;
    if (
      array.shape[yAxis] !== level.height ||
      array.shape[xAxis] !== level.width
    ) {
      throw new RangeError(
        `level ${i} (${level.path}) is ${array.shape[xAxis]} × ${array.shape[yAxis]} but spatial:shape says ${level.width} × ${level.height}`,
      );
    }
    if (bandAxis !== null && array.shape[bandAxis] !== bandCount) {
      throw new RangeError(
        `level ${i} (${level.path}) has ${array.shape[bandAxis]} bands, level 0 has ${bandCount}`,
      );
    }
    return {
      path: level.path,
      array,
      affine: level.affine,
      width: level.width,
      height: level.height,
      tileWidth: array.chunks[xAxis]!,
      tileHeight: array.chunks[yAxis]!,
    };
  });
  return { finest, dimensionNames, roles, levels };
}

/** The level arrays, finest first, opened from `node` by the metadata's paths. */
async function openLevels(
  node: ZarrNode,
  meta: GeoZarrMetadata,
  signal: AbortSignal,
): Promise<AnyArray[]> {
  return Promise.all(
    meta.levels.map(async (level, i): Promise<AnyArray> => {
      if (level.path === ".") {
        if (node.kind !== "array") {
          throw new RangeError(
            "the conventions describe a single array, but the node is a group; pass `variable` naming the array",
          );
        }
        return node;
      }
      if (node.kind !== "group") {
        throw new RangeError(
          `level ${i} (${level.path}) needs a group to resolve from, but the node is an array`,
        );
      }
      const opened = await zarr.open(node.resolve(level.path), { signal });
      if (opened.kind !== "array") {
        throw new RangeError(
          `level ${i} (${level.path}) is a group; a pyramid whose levels are groups is not supported, every multiscales.layout asset must be an array`,
        );
      }
      return opened;
    }),
  );
}

/** `dimensionNames` of `array`, which must name every dimension. */
function checkedDimensionNames(array: AnyArray): string[] {
  const names = array.dimensionNames;
  if (!names || names.length !== array.shape.length || names.some((n) => !n)) {
    throw new RangeError(
      `array ${array.path} needs dimension_names (or _ARRAY_DIMENSIONS for Zarr v2) naming every dimension`,
    );
  }
  return [...names];
}

async function resolveCrs(
  crs: GeoZarrCrs,
  resolveEpsg: EpsgResolver,
): Promise<ProjectionDefinition> {
  if ("code" in crs) {
    const [authority, code] = crs.code.split(":");
    if (authority !== "EPSG") {
      throw new RangeError(
        `proj:code ${JSON.stringify(crs.code)}: only the EPSG authority is supported`,
      );
    }
    return resolveEpsg(Number.parseInt(code!, 10));
  }
  if ("wkt2" in crs) {
    return parseWkt(crs.wkt2);
  }
  return parseWkt(crs.projjson as unknown as Parameters<typeof parseWkt>[0]);
}
