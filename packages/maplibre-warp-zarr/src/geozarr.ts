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

const Y_LABELS = new Set(["y", "latitude", "lat"]);
const X_LABELS = new Set(["x", "longitude", "lon"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseDimensions(attrs: Attrs): { yName: string; xName: string } {
  const dims = attrs["spatial:dimensions"];
  if (!Array.isArray(dims) || !dims.every((d) => typeof d === "string")) {
    throw new RangeError("spatial:dimensions must be an array of strings");
  }
  const ys = dims.filter((d) => Y_LABELS.has(d.toLowerCase()));
  const xs = dims.filter((d) => X_LABELS.has(d.toLowerCase()));
  if (ys.length !== 1 || xs.length !== 1) {
    throw new RangeError(
      `spatial:dimensions must name exactly one Y axis (y, latitude, lat) and one X axis (x, longitude, lon), got ${JSON.stringify(dims)}`,
    );
  }
  return { yName: ys[0]!, xName: xs[0]! };
}

function parseCrs(attrs: Attrs): GeoZarrCrs {
  const present = ["proj:code", "proj:wkt2", "proj:projjson"].filter(
    (key) => attrs[key] !== undefined,
  );
  if (present.length !== 1) {
    throw new RangeError(
      `exactly one of proj:code, proj:wkt2 or proj:projjson is required, got ${present.length === 0 ? "none" : present.join(", ")}`,
    );
  }
  const code = attrs["proj:code"];
  if (code !== undefined) {
    if (typeof code !== "string" || !/^[A-Z]+:[0-9]+$/.test(code)) {
      throw new RangeError(
        `proj:code must look like "EPSG:4326", got ${JSON.stringify(code)}`,
      );
    }
    return { code };
  }
  const wkt2 = attrs["proj:wkt2"];
  if (wkt2 !== undefined) {
    if (typeof wkt2 !== "string" || wkt2.length === 0) {
      throw new RangeError("proj:wkt2 must be a non-empty string");
    }
    return { wkt2 };
  }
  const projjson = attrs["proj:projjson"];
  if (!isRecord(projjson)) {
    throw new RangeError("proj:projjson must be an object");
  }
  return { projjson };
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
  return layout.map((item, index): GeoZarrLevel => {
    if (!isRecord(item)) {
      throw new RangeError(
        `multiscales layout item ${index} must be an object`,
      );
    }
    const where = `of layout item ${index}`;
    const path = checkAsset(item.asset, index);
    // The top-level values describe the finest level, which comes first.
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
}

/**
 * Read the conventions out of a node's attributes.
 *
 * Levels are the `multiscales.layout` items in order, each with its own
 * `spatial:transform` and `spatial:shape`; the first item may take them
 * from the top level, which describes the finest level. Without
 * `multiscales` there is one level, the node itself.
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
