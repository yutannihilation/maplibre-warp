/**
 * What the renderer needs to know about a source, and how it gets tiles.
 *
 * A format package (GeoTIFF, Zarr) builds a {@link SampleLayout} from its own
 * metadata and a {@link PlanarTileSource} from its own reader; the renderer
 * never sees the format.
 */

import type { RasterTypedArray } from "./typed-array.js";

/** Scalar kind of a sample; the texture table's key values. */
export type ScalarKind = "unorm" | "sint" | "float";

/** Bit widths the texture table knows. */
export type BitWidth = 8 | 16 | 32;

/**
 * How the composed channels become a colour: three or four selected bands
 * are RGB(A) as they stand; one band is grey, inverted grey or a colormap
 * lookup; CMYK and CIELab always draw their default selection, so their
 * conversions apply as a whole.
 */
export type ColorConversion =
  | "rgb"
  | "gray"
  | "gray-inverted"
  | "palette"
  | "cmyk"
  | "cielab";

/** What the renderer needs to know about a source's samples. */
export interface SampleLayout {
  bandCount: number;
  bits: BitWidth;
  kind: ScalarKind;
  /** Nodata in raw sample units, or `null`. */
  nodata: number | null;
  /**
   * Per-band `value = raw · scale + offset` for contours; a missing entry
   * means 1 (scale) or 0 (offset).
   */
  scales: readonly number[];
  offsets: readonly number[];
  /**
   * Palette lookup. Its presence makes the imagery path `"palette"` and
   * samples the band nearest, since indices cannot be interpolated.
   */
  colormap: ImageData | null;
  /**
   * The bands to draw, as 0-based indices, given the caller's `bands` or
   * `undefined` for the source's default. Throws a `RangeError` when the
   * selection is invalid for the source or there is no default.
   */
  resolveBands(bands?: readonly number[]): number[];
  /** Colour conversion for a selection of this many bands. */
  colorConversion(selectedCount: number): ColorConversion;
}

/**
 * What a sampled value is multiplied by to reach raw units: `2^bits − 1`
 * for a normalised texture (8-bit unsigned), else 1.
 */
export function denormOf(layout: Pick<SampleLayout, "bits" | "kind">): number {
  return layout.kind === "unorm" && layout.bits === 8 ? 255 : 1;
}

/** One decoded tile as band planes. */
export interface PlanarTile {
  width: number;
  height: number;
  /** One `width × height` plane per band of the source. */
  planes: RasterTypedArray[];
  /** Content-sized validity mask, or `null`. */
  mask: Uint8Array | null;
}

/** Where tiles come from; the renderer never fetches on its own. */
export interface PlanarTileSource {
  /** Tiles across and down at level `z`. */
  tileCount(z: number): { x: number; y: number };
  /** Fetch and decode one tile, clipped at the array edge. */
  fetchTile(
    z: number,
    x: number,
    y: number,
    options: { signal: AbortSignal },
  ): Promise<PlanarTile>;
  /**
   * Optional batched fetch, so a source can coalesce byte ranges. All or
   * nothing: when it rejects, the caller falls back to `fetchTile` per tile.
   */
  fetchTiles?(
    z: number,
    xy: ReadonlyArray<readonly [number, number]>,
    options: { signal: AbortSignal },
  ): Promise<PlanarTile[]>;
}
