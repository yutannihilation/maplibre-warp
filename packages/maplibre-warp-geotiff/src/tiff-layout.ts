/**
 * TIFF tags → {@link SampleLayout}: the sample type, the default band
 * composite by photometric interpretation and `ExtraSamples`, the colour
 * conversion, and the palette. Pure: the tags come in, a layout goes out.
 */

import type { TiffImage } from "@cogeotiff/core";
import { Photometric, SampleFormat, TiffTag } from "@cogeotiff/core";
import type { GeoTIFF } from "@developmentseed/geotiff";
import { parseColormap } from "@developmentseed/geotiff";
import type {
  BitWidth,
  ColorConversion,
  SampleLayout,
  ScalarKind,
} from "@yutannihilation/maplibre-warp-raster";
import { validateBandList } from "@yutannihilation/maplibre-warp-raster";

/** TIFF `ExtraSamples` values that mark a band as alpha. */
const ALPHA_EXTRA_SAMPLES: readonly number[] = [
  1, // associated (premultiplied) alpha
  2, // unassociated alpha
];

/**
 * The `ExtraSamples` tag of an IFD as an array, or `null` when absent. The
 * installed geotiff library does not prefetch it, and cogeotiff hands it
 * back as a bare number when there is one extra sample.
 */
export async function readExtraSamples(
  image: Pick<TiffImage, "fetch">,
): Promise<number[] | null> {
  const raw = (await image.fetch(TiffTag.ExtraSamples)) as
    | number
    | ArrayLike<number>
    | null
    | undefined;
  if (raw === null || raw === undefined) {
    return null;
  }
  return typeof raw === "number" ? [raw] : Array.from(raw);
}

export interface BandSelectionTags {
  samplesPerPixel: number;
  photometric: Photometric;
  /** The `ExtraSamples` tag, one entry per band beyond the photometric ones. */
  extraSamples: readonly number[] | null;
}

/**
 * How many leading bands the photometric interpretation itself describes;
 * `ExtraSamples` has one entry for each band after them.
 */
function photometricBandCount(photometric: Photometric): number {
  switch (photometric) {
    case Photometric.Rgb:
    case Photometric.Ycbcr:
    case Photometric.Cielab:
      return 3;
    case Photometric.Separated:
      return 4;
    default:
      return 1;
  }
}

/** The first band `ExtraSamples` declares alpha, or `-1` when there is none. */
function alphaBand(tags: BandSelectionTags): number {
  const index =
    tags.extraSamples?.findIndex((v) => ALPHA_EXTRA_SAMPLES.includes(v)) ?? -1;
  return index < 0 ? -1 : photometricBandCount(tags.photometric) + index;
}

/**
 * The bands to draw, as 0-based file indices.
 *
 * With `bands` given, it is validated against the file. Without it, the
 * default follows the tags: a palette draws its index band; CMYK its four
 * channels; an RGB-like interpretation its three colour bands, plus the
 * fourth when `ExtraSamples` declares that band alpha; grey files with one
 * band draw grey, with three or four bands they draw as RGB(A) by the same
 * alpha rule — NAIP's fourth band is near-infrared, not alpha. Anything else
 * (grey + alpha, a five-band grey stack) has no default: the caller must say
 * which bands it wants.
 */
export function resolveBandSelection(
  tags: BandSelectionTags,
  bands?: readonly number[],
): number[] {
  const { samplesPerPixel, photometric } = tags;
  if (bands !== undefined) {
    validateBandList(bands, samplesPerPixel);
    if (
      photometric === Photometric.Separated ||
      photometric === Photometric.Cielab
    ) {
      throw new RangeError(
        "bands cannot be chosen for CMYK or CIELab rasters; their channels have fixed meaning",
      );
    }
    if (photometric === Photometric.Palette && bands.length !== 1) {
      throw new RangeError("a palette raster draws exactly one band");
    }
    return [...bands];
  }
  const base = photometricBandCount(photometric);
  if (samplesPerPixel < base) {
    throw new RangeError(
      `PhotometricInterpretation ${photometric} needs ${base} bands, the file has ${samplesPerPixel}`,
    );
  }
  if (photometric === Photometric.Palette) {
    return [0];
  }
  if (photometric === Photometric.Separated) {
    return [0, 1, 2, 3];
  }
  const rgba = (): number[] =>
    alphaBand(tags) === 3 ? [0, 1, 2, 3] : [0, 1, 2];
  if (base === 3) {
    return rgba();
  }
  switch (samplesPerPixel) {
    case 1:
      return [0];
    case 3:
    case 4:
      return rgba();
    default:
      throw new RangeError(
        `a ${samplesPerPixel}-band raster has no default composite; pass \`bands\``,
      );
  }
}

/**
 * How the composed channels become a colour: three or four selected bands
 * are RGB(A) as they stand; one band is grey, inverted grey or a colormap
 * lookup by the photometric interpretation; CMYK and CIELab always draw
 * their default selection, so their conversions apply as a whole.
 */
export function colorConversion(
  photometric: Photometric,
  selectedCount: number,
): ColorConversion {
  switch (photometric) {
    case Photometric.Separated:
      return "cmyk";
    case Photometric.Cielab:
      return "cielab";
    default:
      break;
  }
  if (selectedCount >= 3) {
    return "rgb";
  }
  switch (photometric) {
    case Photometric.MinIsWhite:
      return "gray-inverted";
    case Photometric.Palette:
      return "palette";
    default:
      // MinIsBlack, or a single band picked out of an RGB / YCbCr /
      // multispectral file: broadcast it to grey.
      return "gray";
  }
}

/** Map a TIFF `SampleFormat` to a scalar kind. */
function inferScalarKind(sampleFormat: SampleFormat[]): ScalarKind {
  const first = sampleFormat[0]!;
  for (let i = 1; i < sampleFormat.length; i++) {
    if (sampleFormat[i] !== first) {
      throw new Error(
        `Unsupported varying SampleFormat ${sampleFormat}. All samples must have the same format.`,
      );
    }
  }
  switch (first) {
    case SampleFormat.Uint:
      return "unorm";
    case SampleFormat.Int:
      return "sint";
    case SampleFormat.Float:
      return "float";
    default:
      throw new Error(`Unsupported SampleFormat ${sampleFormat}`);
  }
}

function verifyBitWidth(bitsPerSample: ArrayLike<number>): BitWidth {
  const first = bitsPerSample[0]!;
  for (let i = 1; i < bitsPerSample.length; i++) {
    if (bitsPerSample[i] !== first) {
      throw new Error(
        `Unsupported varying BitsPerSample ${Array.from(bitsPerSample)}. All samples must have the same bit width.`,
      );
    }
  }
  if (first !== 8 && first !== 16 && first !== 32) {
    throw new Error(
      `Unsupported BitsPerSample ${first}. Only 8, 16 or 32 are supported.`,
    );
  }
  return first;
}

/**
 * The {@link SampleLayout} of a GeoTIFF, from its tags: `SampleFormat`,
 * `BitsPerSample`, `SamplesPerPixel`, `PhotometricInterpretation`,
 * `ColorMap`, nodata and GDAL scale/offset, plus the primary IFD's
 * `ExtraSamples` (see {@link readExtraSamples}), which decides whether a
 * fourth band is alpha.
 *
 * Throws for tags the texture table cannot represent, so a file the layer
 * cannot draw fails while the source opens; a palette's `ColorMap` is
 * parsed here for the same reason.
 */
export function layoutFromTags(
  geotiff: GeoTIFF,
  extraSamples: readonly number[] | null,
): SampleLayout {
  const { sampleFormat } = geotiff.cachedTags;
  if (sampleFormat === null) {
    throw new Error("SampleFormat tag is required to infer a render pipeline");
  }
  const { bitsPerSample, colorMap, photometric, samplesPerPixel, nodata } =
    geotiff.cachedTags;
  const kind = inferScalarKind(sampleFormat);
  const bits = verifyBitWidth(bitsPerSample);
  let colormap: ImageData | null = null;
  if (photometric === Photometric.Palette) {
    if (!colorMap) {
      throw new Error(
        "ColorMap tag is required for PhotometricInterpretation Palette",
      );
    }
    colormap = parseColormap(colorMap);
  }
  const tags: BandSelectionTags = {
    samplesPerPixel,
    photometric,
    extraSamples,
  };
  return {
    bandCount: samplesPerPixel,
    bits,
    kind,
    nodata,
    scales: geotiff.scales,
    offsets: geotiff.offsets,
    colormap,
    resolveBands: (bands) => resolveBandSelection(tags, bands),
    colorConversion: (selectedCount) =>
      colorConversion(photometric, selectedCount),
  };
}
