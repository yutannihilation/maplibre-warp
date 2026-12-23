/**
 * The GeoZarr conventions a node is read with: `spatial` (axes, affine,
 * shape), `proj` (CRS) and `multiscales` (the level pyramid). Pure: a plain
 * attributes object comes in, a {@link GeoZarrMetadata} goes out, and every
 * problem is a `RangeError` naming the attribute.
 *
 * Specs: https://github.com/zarr-conventions/spatial,
 * https://github.com/zarr-conventions/multiscales (both v0.1) and the
 * geo-proj convention.
 */

/** A six-element affine in rasterio order: `x = a·col + b·row + c`. */
export type Affine6 = readonly [
  a: number,
  b: number,
  c: number,
  d: number,
  e: number,
  f: number,
];

export interface GeoZarrLevel {
  /** Relative path to the level's array; `"."` for the node itself. */
  path: string;
  affine: Affine6;
  width: number;
  height: number;
}

export type GeoZarrCrs =
  | { code: string }
  | { wkt2: string }
  | { projjson: Record<string, unknown> };

/** What the conventions say about a node. Levels finest first. */
export interface GeoZarrMetadata {
  levels: readonly GeoZarrLevel[];
  crs: GeoZarrCrs;
  /** Name of the Y dimension, from `spatial:dimensions`. */
  yName: string;
  /** Name of the X dimension, from `spatial:dimensions`. */
  xName: string;
}

type Attrs = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * `spatial:dimensions` is ordered by role, not recognised by name: the
 * first entry is the Y dimension and the second the X dimension, whatever
 * they are called.
 */
function parseDimensions(attrs: Attrs): { yName: string; xName: string } {
  const dims = attrs["spatial:dimensions"];
  if (
    !Array.isArray(dims) ||
    dims.length !== 2 ||
    !dims.every((d) => typeof d === "string" && d.length > 0) ||
    dims[0] === dims[1]
  ) {
    throw new RangeError(
      `spatial:dimensions must be two distinct dimension names, [Y, X], got ${JSON.stringify(dims)}`,
    );
  }
  return { yName: dims[0], xName: dims[1] };
}

/**
 * The three `proj:*` properties are one CRS in different forms, and a store
 * may carry more than one. WKT2 is read first, since the convention gives
 * it precedence when they disagree and it needs no lookup; then PROJJSON,
 * then the code. `null` counts as absent.
 */
function parseCrs(attrs: Attrs): GeoZarrCrs {
  const given = (key: string): unknown => attrs[key] ?? undefined;
  const wkt2 = given("proj:wkt2");
  const projjson = given("proj:projjson");
  const code = given("proj:code");
  // Every form the store gives is checked, whichever one is then read.
  if (wkt2 !== undefined && (typeof wkt2 !== "string" || wkt2.length === 0)) {
    throw new RangeError("proj:wkt2 must be a non-empty string");
  }
  if (projjson !== undefined && !isRecord(projjson)) {
    throw new RangeError("proj:projjson must be an object");
  }
  if (
    code !== undefined &&
    (typeof code !== "string" || !/^[A-Z]+:[0-9]+$/.test(code))
  ) {
    throw new RangeError(
      `proj:code must look like "EPSG:4326", got ${JSON.stringify(code)}`,
    );
  }
  if (wkt2 !== undefined) {
    return { wkt2 };
  }
  if (projjson !== undefined) {
    return { projjson };
  }
  if (code !== undefined) {
    return { code };
  }
  throw new RangeError(
    "one of proj:code, proj:wkt2 or proj:projjson is required, got none",
  );
}

/** `spatial:transform` of `attrs`, or `undefined` when absent. */
function parseTransform(attrs: Attrs, where: string): Affine6 | undefined {
  const raw = attrs["spatial:transform"];
  if (raw === undefined) {
    return undefined;
  }
  if (
    !Array.isArray(raw) ||
    raw.length !== 6 ||
    !raw.every((v) => typeof v === "number" && Number.isFinite(v))
  ) {
    throw new RangeError(
      `spatial:transform ${where} must be six finite numbers [a, b, c, d, e, f], got ${JSON.stringify(raw)}`,
    );
  }
  return [raw[0], raw[1], raw[2], raw[3], raw[4], raw[5]];
}

/** `spatial:shape` of `attrs` as `{ width, height }`, or `undefined`. */
function parseShape(
  attrs: Attrs,
  where: string,
): { width: number; height: number } | undefined {
  const raw = attrs["spatial:shape"];
  if (raw === undefined) {
    return undefined;
  }
  if (
    !Array.isArray(raw) ||
    raw.length !== 2 ||
    !raw.every((v) => Number.isInteger(v) && v > 0)
  ) {
    throw new RangeError(
      `spatial:shape ${where} must be two positive integers [height, width], got ${JSON.stringify(raw)}`,
    );
  }
  return { height: raw[0], width: raw[1] };
}

function checkAsset(asset: unknown, index: number): string {
  if (typeof asset !== "string" || asset.length === 0) {
    throw new RangeError(
      `multiscales layout item ${index} needs a non-empty asset path`,
    );
  }
  if (asset.startsWith("/") || asset.split("/").includes("..")) {
    throw new RangeError(
      `multiscales layout item ${index} asset must be a relative path inside the group, got ${JSON.stringify(asset)}`,
    );
  }
  return asset;
}

/** The area one pixel covers, in squared CRS units. */
function pixelArea(t: Affine6): number {
  return Math.abs(t[0] * t[4] - t[1] * t[3]);
}

function parseLevels(attrs: Attrs): GeoZarrLevel[] {
  const topTransform = parseTransform(attrs, "");
  const topShape = parseShape(attrs, "");
  const multiscales = attrs.multiscales;
  if (multiscales === undefined) {
    if (!topTransform) {
      throw new RangeError("spatial:transform is required without multiscales");
    }
    if (!topShape) {
      throw new RangeError("spatial:shape is required without multiscales");
    }
    return [{ path: ".", affine: topTransform, ...topShape }];
  }
  if (!isRecord(multiscales)) {
    throw new RangeError("multiscales must be an object");
  }
  const layout = multiscales.layout;
  if (!Array.isArray(layout) || layout.length === 0) {
    throw new RangeError("multiscales.layout must be a non-empty array");
  }
  const levels = layout.map((item, index): GeoZarrLevel => {
    if (!isRecord(item)) {
      throw new RangeError(
        `multiscales layout item ${index} must be an object`,
      );
    }
    const where = `of layout item ${index}`;
    const path = checkAsset(item.asset, index);
    // The first item listed may leave its values to the top level.
    const affine =
      parseTransform(item, where) ?? (index === 0 ? topTransform : undefined);
    if (!affine) {
      throw new RangeError(
        `multiscales layout item ${index} (${path}) needs its own spatial:transform`,
      );
    }
    const shape =
      parseShape(item, where) ?? (index === 0 ? topShape : undefined);
    if (!shape) {
      throw new RangeError(
        `multiscales layout item ${index} (${path}) needs its own spatial:shape`,
      );
    }
    return { path, affine, ...shape };
  });
  // The convention fixes no order for the layout, and the rest of the layer
  // counts on finest first: sort by the area of one pixel. The sort is
  // stable, so a store that is already in order keeps it.
  return levels
    .map((level) => ({ level, area: pixelArea(level.affine) }))
    .sort((p, q) => p.area - q.area)
    .map(({ level }) => level);
}

/**
 * Read the conventions out of a node's attributes.
 *
 * Levels are the `multiscales.layout` items, each with its own
 * `spatial:transform` and `spatial:shape`, sorted finest first; the first
 * item listed may take them from the top level. Without `multiscales`
 * there is one level, the node itself.
 */
export function parseGeoZarr(attrs: Attrs): GeoZarrMetadata {
  const transformType = attrs["spatial:transform_type"];
  if (transformType !== undefined && transformType !== "affine") {
    throw new RangeError(
      `spatial:transform_type ${JSON.stringify(transformType)} is not supported; only "affine" is`,
    );
  }
  const registration = attrs["spatial:registration"];
  if (registration !== undefined && registration !== "pixel") {
    throw new RangeError(
      `spatial:registration ${JSON.stringify(registration)} is not supported; only "pixel" is`,
    );
  }
  const { yName, xName } = parseDimensions(attrs);
  const crs = parseCrs(attrs);
  const levels = parseLevels(attrs);
  return { levels, crs, yName, xName };
}
