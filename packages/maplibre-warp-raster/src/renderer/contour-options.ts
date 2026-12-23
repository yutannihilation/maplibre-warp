/**
 * Contour options: validation and resolution into the values the contour
 * modules take. Pure and GL-free; the colour textures are created later,
 * inside MapLibre's GL bracket.
 */

import type {
  BandColorImage,
  BandColors,
  ContourBand,
  ContourLineProps,
  PackedThresholds,
} from "../gpu-modules/index.js";
import {
  bandColorImage,
  bandsFromThresholds,
  colorToVec4,
  gradientColorImage,
  packThresholds,
  resolveBandColors,
  resolveGradientStops,
} from "../gpu-modules/index.js";
import { validateBandIndex } from "./imagery.js";

/**
 * Colour configuration for the fill of {@link ContourRenderOptions}, shared
 * by the `"bands"` and `"gradient"` fills.
 */
export interface ContourBandOptions {
  /**
   * For `"bands"`: one CSS colour per emitted band, or an interpolator over
   * `[0, 1]` called once per band. For `"gradient"`: the ramp's stops, at
   * least two, evenly spaced, or an interpolator sampled along the ramp.
   */
  colors: BandColors;
  /**
   * Emit the band below the first threshold; for a gradient, paint values
   * below the first threshold with the first colour instead of leaving them
   * transparent. @default false
   */
  includeLower?: boolean;
  /**
   * Emit the band above the last threshold; for a gradient, paint values at
   * or above the last threshold with the last colour. @default true
   */
  includeUpper?: boolean;
}

/** How the area between contour lines is painted. */
export type ContourFill = "bands" | "gradient" | "none";

/** Line configuration for {@link ContourRenderOptions}. */
export interface ContourLineOptions {
  /** CSS pixels, like MapLibre's `line-width`. @default 1 */
  width?: number;
  /** Hex or `rgb()`/`rgba()`. @default "#333333" */
  color?: string;
  /** Every k-th threshold (by index) is drawn as a major line. */
  majorEvery?: number;
  /** @default 2 × width */
  majorWidth?: number;
  /** @default color */
  majorColor?: string;
}

/**
 * Render the raster as contours in the fragment shader instead of as imagery.
 *
 * Lifts the 8-bit restriction: any sample format in the texture table works,
 * because the value is read with an exact-typed sampler and interpolated in
 * the shader. Output is raster — no labels, no picking.
 */
export interface ContourRenderOptions {
  /** Strictly increasing levels in the raster's units (after GDAL scale/offset). */
  thresholds: readonly number[];
  /** Band to contour. @default 0 */
  band?: number;
  /**
   * How the area between lines is painted. `"bands"` classifies the value
   * against the thresholds and fills each band with one colour. `"gradient"`
   * is the raw-raster rendering: `bands.colors` runs continuously from the
   * first threshold to the last, ignoring the thresholds in between, which
   * therefore needs at least two thresholds. `"none"` leaves a transparent
   * base for lines only. Turning off both the fill and the lines is a
   * configuration error.
   * @default "bands"
   */
  fill?: ContourFill;
  /** Fill colours; required unless `fill` is `"none"`. */
  bands?: ContourBandOptions;
  /**
   * Contour lines, on by default; pass `false` for the fill only.
   * @default { width: 1 }
   */
  lines?: ContourLineOptions | false;
}

/** A band of the contour model together with its colour. */
export interface ContourBandWithColor extends ContourBand {
  color: string;
}

/** The band model with colours, or `[]` unless the fill is `"bands"`. */
export function resolveContourBands(
  contour: ContourRenderOptions,
): ContourBandWithColor[] {
  if ((contour.fill ?? "bands") !== "bands" || !contour.bands) {
    return [];
  }
  const model = bandsFromThresholds(contour.thresholds, contour.bands);
  const colors = resolveBandColors(contour.bands.colors, model.length);
  return model.map((band, k) => ({ ...band, color: colors[k]! }));
}

/** The `"gradient"` fill's domain and colour stops, for legends. */
export interface ContourGradient {
  /** The first threshold. */
  min: number;
  /** The last threshold. */
  max: number;
  /** CSS colours, evenly spaced from `min` to `max`. */
  stops: string[];
}

/** Everything derived from {@link ContourRenderOptions} that needs no GL. */
export interface ResolvedContourOptions {
  band: number;
  fill: ContourFill;
  thresholds: PackedThresholds;
  /** With colours; `[]` unless the fill is `"bands"`. */
  bands: ContourBandWithColor[];
  /** Colour lookup row, `null` unless the fill is `"bands"`. */
  bandImage: BandColorImage | null;
  /** Domain, stops and ramp image, `null` unless the fill is `"gradient"`. */
  gradient: (ContourGradient & { image: BandColorImage }) | null;
  includeLower: boolean;
  includeUpper: boolean;
  /** Line props minus nothing GL-specific; `null` when lines are off. */
  lines: Omit<ContourLineProps, "thresholds"> | null;
}

const DEFAULT_LINE_COLOR = "#333333";
const FILLS: readonly ContourFill[] = ["bands", "gradient", "none"];

/**
 * Resolve and validate a contour configuration in one pass: thresholds are
 * packed, colours parsed and the band model built exactly once, and every
 * configuration error surfaces here as a `RangeError`.
 *
 * @param bandCount  When known (once the source has reported it), the band
 *                   index is checked against it too.
 */
export function resolveContourOptions(
  contour: ContourRenderOptions,
  bandCount?: number,
): ResolvedContourOptions {
  const thresholds = packThresholds(contour.thresholds);
  const band = contour.band ?? 0;
  validateBandIndex(band, bandCount);
  const fill = contour.fill ?? "bands";
  if (!FILLS.includes(fill)) {
    throw new RangeError(
      `fill must be one of ${FILLS.map((f) => `"${f}"`).join(", ")}, got ${JSON.stringify(fill)}`,
    );
  }
  if (fill !== "none" && !contour.bands) {
    throw new RangeError(
      `fill "${fill}" needs \`bands\` with colours; use fill: "none" for lines only`,
    );
  }
  if (fill === "none" && contour.lines === false) {
    throw new RangeError("contour needs a fill, lines or both");
  }

  const bands = resolveContourBands(contour);
  let bandImage: BandColorImage | null = null;
  if (fill === "bands") {
    if (bands.length === 0) {
      throw new RangeError(
        "the thresholds and includeLower/includeUpper settings emit no band",
      );
    }
    // Parses every colour, so an unparsable one fails here.
    bandImage = bandColorImage(bands.map((b) => b.color));
  }

  let gradient: ResolvedContourOptions["gradient"] = null;
  if (fill === "gradient") {
    if (contour.thresholds.length < 2) {
      throw new RangeError(
        "a gradient fill runs from the first threshold to the last, so it needs at least two",
      );
    }
    const stops = resolveGradientStops(contour.bands!.colors);
    gradient = {
      min: contour.thresholds[0]!,
      max: contour.thresholds[contour.thresholds.length - 1]!,
      stops,
      // Parses every stop, so an unparsable one fails here.
      image: gradientColorImage(stops),
    };
  }

  let lines: ResolvedContourOptions["lines"] = null;
  if (contour.lines !== false) {
    const options = contour.lines ?? {};
    const width = options.width ?? 1;
    const majorWidth = options.majorWidth ?? 2 * width;
    for (const [name, w] of [
      ["width", width],
      ["majorWidth", majorWidth],
    ] as const) {
      if (!(Number.isFinite(w) && w >= 0)) {
        throw new RangeError(`lines.${name} must be a non-negative number`);
      }
    }
    const color = options.color ?? DEFAULT_LINE_COLOR;
    lines = {
      width,
      color: colorToVec4(color),
      majorEvery: options.majorEvery,
      majorWidth,
      majorColor: colorToVec4(options.majorColor ?? color),
    };
  }

  return {
    band,
    fill,
    thresholds,
    bands,
    bandImage,
    gradient,
    includeLower: contour.bands?.includeLower ?? false,
    includeUpper: contour.bands?.includeUpper ?? true,
    lines,
  };
}
