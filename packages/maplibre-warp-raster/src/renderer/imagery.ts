/**
 * Which bands of a multi-band raster make up the picture, and how they are
 * stretched. Pure: the layout comes in, uniform-ready values go out.
 */

import type {
  BitWidth,
  ColorConversion,
  SampleLayout,
  ScalarKind,
} from "./sample-layout.js";
import { denormOf } from "./sample-layout.js";

export type { ColorConversion } from "./sample-layout.js";

/** `[min, max]` in raw sample units, mapped onto `[0, 1]`. */
export type RescalePair = readonly [min: number, max: number];

/**
 * One pair for every colour channel, or one pair per colour channel
 * (`min(bands, 3)` pairs, in `bands` order).
 */
export type Rescale = RescalePair | ReadonlyArray<RescalePair>;

/** How imagery is composed from a raster's bands. */
export interface ImageryRenderOptions {
  /**
   * 0-based file bands to draw: `[gray]`, `[r, g, b]` or `[r, g, b, a]`.
   * Defaults from the source, see {@link SampleLayout.resolveBands}.
   */
  bands?: readonly number[];
  /**
   * Linear stretch of the colour channels. Required for anything but 8-bit
   * unsigned samples, which default to their full range. The alpha band is
   * never rescaled: it is divided by the sample type's maximum.
   */
  rescale?: Rescale;
}

/**
 * Check one 0-based band index: a non-negative integer and, when the
 * source's band count is known, inside it. Shared by the imagery and contour
 * options.
 */
export function validateBandIndex(band: number, bandCount?: number): void {
  if (!Number.isInteger(band) || band < 0) {
    throw new RangeError(`band must be a non-negative integer, got ${band}`);
  }
  if (bandCount !== undefined && band >= bandCount) {
    throw new RangeError(
      `band ${band} is out of range for a ${bandCount}-band raster`,
    );
  }
}

/** Selected band counts a composite can have. */
const SELECTION_LENGTHS: readonly number[] = [1, 3, 4];

/**
 * Check a band list: one, three or four non-negative integers, inside the
 * source when its band count is known.
 */
export function validateBandList(
  bands: readonly number[],
  bandCount?: number,
): void {
  if (!SELECTION_LENGTHS.includes(bands.length)) {
    throw new RangeError(
      `bands must list 1 (grey), 3 (RGB) or 4 (RGBA) bands, got ${bands.length}`,
    );
  }
  for (const band of bands) {
    validateBandIndex(band, bandCount);
  }
}

/**
 * Layer index per output channel `[r, g, b, a]` for the shader, `-1` where
 * the selection has no band: `[k]` → `[k, -1, -1, -1]`,
 * `[r, g, b]` → `[r, g, b, -1]`. Takes a selection from
 * {@link SampleLayout.resolveBands}, so its shape is not checked again.
 */
export function channelMap(selection: readonly number[]): Int32Array {
  const map = new Int32Array([-1, -1, -1, -1]);
  selection.forEach((band, i) => {
    map[i] = band;
  });
  return map;
}

/** Per-channel stretch, ready for `LinearRescale`. */
export interface ResolvedRescale {
  min: Float32Array;
  max: Float32Array;
}

/** Normalise a {@link Rescale} to a list of pairs, validating each. */
export function validateRescale(rescale: Rescale): RescalePair[] {
  const pairs: RescalePair[] =
    typeof rescale[0] === "number"
      ? [rescale as RescalePair]
      : [...(rescale as ReadonlyArray<RescalePair>)];
  if (pairs.length !== 1 && pairs.length !== 3) {
    throw new RangeError(
      `rescale needs one [min, max] pair or one per colour channel (3), got ${pairs.length}`,
    );
  }
  for (const pair of pairs) {
    if (
      pair.length !== 2 ||
      !Number.isFinite(pair[0]) ||
      !Number.isFinite(pair[1])
    ) {
      throw new RangeError(
        `rescale pairs must be two finite numbers, got ${JSON.stringify(pair)}`,
      );
    }
    if (pair[1] <= pair[0]) {
      throw new RangeError(
        `rescale max must exceed min, got [${pair[0]}, ${pair[1]}]`,
      );
    }
  }
  return pairs;
}

/** A per-channel stretch must have one pair per colour channel of the selection. */
function checkRescaleFits(pairs: RescalePair[], selectedCount: number): void {
  const colourChannels = Math.min(selectedCount, 3);
  if (pairs.length !== 1 && pairs.length !== colourChannels) {
    throw new RangeError(
      `${pairs.length} rescale pairs given for ${colourChannels} colour channel(s)`,
    );
  }
}

/** The sample type, and how its texture samples relate to raw units. */
export interface SampleTags {
  bits: BitWidth;
  kind: ScalarKind;
  /**
   * What a sampled value is multiplied by to reach raw units: `2^bits − 1`
   * for a normalised texture, else 1. The stretch is expressed in sampled
   * units, so it is divided by this.
   */
  denorm: number;
}

export interface RescaleTags extends SampleTags {
  /** Bands in the selection, so a per-channel rescale can be checked. */
  selectedCount: number;
}

/**
 * The stretch for `LinearRescale`, or `null` for none.
 *
 * Without `rescale`, 8-bit unsigned samples keep their full range and need
 * no module; every other type has no sensible default, so it is an error
 * rather than a guess.
 */
export function resolveRescale(
  rescale: Rescale | undefined,
  tags: RescaleTags,
): ResolvedRescale | null {
  const { selectedCount, bits, kind, denorm } = tags;
  if (rescale === undefined) {
    if (kind === "unorm" && bits === 8) {
      return null;
    }
    throw new RangeError(
      `${bits}-bit ${kind} imagery needs \`rescale\` ([min, max] in sample units)`,
    );
  }
  const pairs = validateRescale(rescale);
  checkRescaleFits(pairs, selectedCount);
  const min = new Float32Array(3);
  const max = new Float32Array(3);
  for (let c = 0; c < 3; c++) {
    // One pair for every channel, or (checked above) exactly one per channel.
    const pair = pairs.length === 1 ? pairs[0]! : pairs[c]!;
    min[c] = pair[0] / denorm;
    max[c] = pair[1] / denorm;
  }
  return { min, max };
}

/**
 * Check imagery options as far as they can be without the file: the band
 * list's shape, the stretch's shape, and that the two fit each other when
 * both are given. Range against the file is checked by
 * {@link resolveImageryOptions}.
 */
export function validateImageryOptions(options: ImageryRenderOptions): void {
  const { bands, rescale } = options;
  if (bands !== undefined) {
    validateBandList(bands);
  }
  if (rescale !== undefined) {
    const pairs = validateRescale(rescale);
    if (bands !== undefined) {
      checkRescaleFits(pairs, bands.length);
    }
  }
}

/** The largest value a sample type holds: what an alpha band is divided by. */
export function sampleTypeMax(bits: number, kind: ScalarKind): number {
  switch (kind) {
    case "unorm":
      return 2 ** bits - 1;
    case "sint":
      return 2 ** (bits - 1) - 1;
    case "float":
      return 1;
    default:
      throw new RangeError(
        `unknown scalar kind ${JSON.stringify(kind satisfies never)}`,
      );
  }
}

/** Everything the imagery seed and its follow-up modules need from the options. */
export interface ResolvedImagery {
  channelMap: Int32Array;
  rescale: ResolvedRescale | null;
  color: ColorConversion;
}

/** Resolve and validate the imagery options in one pass against a layout. */
export function resolveImageryOptions(
  options: ImageryRenderOptions,
  layout: SampleLayout,
): ResolvedImagery {
  const selection = layout.resolveBands(options.bands);
  return {
    channelMap: channelMap(selection),
    rescale: resolveRescale(options.rescale, {
      bits: layout.bits,
      kind: layout.kind,
      denorm: denormOf(layout),
      selectedCount: selection.length,
    }),
    color: layout.colorConversion(selection.length),
  };
}
