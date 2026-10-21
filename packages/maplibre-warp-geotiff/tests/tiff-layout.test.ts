import { Photometric, SampleFormat } from "@cogeotiff/core";
import type { GeoTIFF } from "@developmentseed/geotiff";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { layoutFromTags, readExtraSamples } from "../src/tiff-layout.js";

// `parseColormap` builds an ImageData, which jsdom does not provide.
beforeEach(() => {
  vi.stubGlobal(
    "ImageData",
    class {
      constructor(
        readonly data: Uint8ClampedArray,
        readonly width: number,
        readonly height: number,
      ) {}
    },
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** A GeoTIFF stub with the tags `layoutFromTags` reads. */
function fakeGeoTiff(tags: {
  sampleFormat?: SampleFormat | SampleFormat[];
  bitsPerSample?: number | number[];
  samplesPerPixel?: number;
  photometric?: Photometric;
  colorMap?: Uint16Array | null;
  nodata?: number | null;
  scales?: number[];
  offsets?: number[];
}): GeoTIFF {
  const samplesPerPixel = tags.samplesPerPixel ?? 1;
  const sampleFormat = tags.sampleFormat ?? SampleFormat.Uint;
  const bitsPerSample = tags.bitsPerSample ?? 8;
  // A palette file always has a ColorMap; the one test of its absence
  // passes `colorMap: null` explicitly.
  const colorMap =
    tags.colorMap === undefined && tags.photometric === Photometric.Palette
      ? new Uint16Array(3 * 256)
      : (tags.colorMap ?? undefined);
  return {
    cachedTags: {
      sampleFormat: Array.isArray(sampleFormat)
        ? sampleFormat
        : Array(samplesPerPixel).fill(sampleFormat),
      bitsPerSample: Uint16Array.from(
        Array.isArray(bitsPerSample)
          ? bitsPerSample
          : Array(samplesPerPixel).fill(bitsPerSample),
      ),
      samplesPerPixel,
      photometric: tags.photometric ?? Photometric.MinIsBlack,
      colorMap,
      nodata: tags.nodata ?? null,
    },
    count: samplesPerPixel,
    scales: tags.scales ?? Array(samplesPerPixel).fill(1),
    offsets: tags.offsets ?? Array(samplesPerPixel).fill(0),
  } as unknown as GeoTIFF;
}

/** The default selection of a file with these tags. */
const bands = (
  samplesPerPixel: number,
  photometric = Photometric.MinIsBlack,
  extraSamples: number[] | null = null,
  selection?: number[],
) =>
  layoutFromTags(
    fakeGeoTiff({ samplesPerPixel, photometric }),
    extraSamples,
  ).resolveBands(selection);

describe("layoutFromTags sample type", () => {
  it("maps the sample format and bit width onto the layout", () => {
    expect(
      layoutFromTags(fakeGeoTiff({ sampleFormat: SampleFormat.Uint }), null),
    ).toMatchObject({ bandCount: 1, bits: 8, kind: "unorm", nodata: null });
    expect(
      layoutFromTags(
        fakeGeoTiff({
          sampleFormat: SampleFormat.Int,
          bitsPerSample: 16,
          nodata: -32768,
        }),
        null,
      ),
    ).toMatchObject({ bits: 16, kind: "sint", nodata: -32768 });
    expect(
      layoutFromTags(
        fakeGeoTiff({
          sampleFormat: SampleFormat.Float,
          bitsPerSample: 32,
          scales: [0.1],
          offsets: [-100],
        }),
        null,
      ),
    ).toMatchObject({
      bits: 32,
      kind: "float",
      scales: [0.1],
      offsets: [-100],
    });
  });

  it("parses the palette's ColorMap and has none otherwise", () => {
    const colorMap = new Uint16Array(3 * 256);
    colorMap[0] = 65535;
    const palette = layoutFromTags(
      fakeGeoTiff({ photometric: Photometric.Palette, colorMap }),
      null,
    );
    expect(palette.colormap).not.toBeNull();
    expect(palette.colormap!.width).toBe(256);
    expect(palette.colormap!.data[0]).toBe(255);
    expect(layoutFromTags(fakeGeoTiff({}), null).colormap).toBeNull();
  });

  it("rejects tags the texture table cannot represent", () => {
    expect(() =>
      layoutFromTags(
        fakeGeoTiff({
          samplesPerPixel: 2,
          sampleFormat: [SampleFormat.Uint, SampleFormat.Int],
        }),
        null,
      ),
    ).toThrow(/varying SampleFormat/);
    expect(() =>
      layoutFromTags(
        fakeGeoTiff({ samplesPerPixel: 2, bitsPerSample: [8, 16] }),
        null,
      ),
    ).toThrow(/varying BitsPerSample/);
    expect(() =>
      layoutFromTags(fakeGeoTiff({ bitsPerSample: 64 }), null),
    ).toThrow(/Unsupported BitsPerSample/);
    expect(() =>
      layoutFromTags(
        fakeGeoTiff({ sampleFormat: 4 as unknown as SampleFormat }),
        null,
      ),
    ).toThrow(/Unsupported SampleFormat/);
    expect(() =>
      layoutFromTags(
        { cachedTags: { sampleFormat: null } } as unknown as GeoTIFF,
        null,
      ),
    ).toThrow(/SampleFormat tag is required/);
    expect(() =>
      layoutFromTags(
        fakeGeoTiff({ photometric: Photometric.Palette, colorMap: null }),
        null,
      ),
    ).toThrow(/ColorMap tag is required/);
  });
});

describe("layoutFromTags default bands", () => {
  it("draws one band as grey and three as RGB", () => {
    expect(bands(1)).toEqual([0]);
    expect(bands(1, Photometric.Palette)).toEqual([0]);
    expect(bands(3, Photometric.Rgb)).toEqual([0, 1, 2]);
  });

  it("takes a fourth band as alpha only when ExtraSamples says so", () => {
    // NAIP: RGB + near-infrared, ExtraSamples = 0 (unspecified).
    expect(bands(4, Photometric.Rgb, [0])).toEqual([0, 1, 2]);
    expect(bands(4, Photometric.Rgb, null)).toEqual([0, 1, 2]);
    // RGBA with unassociated (2) or associated (1) alpha.
    expect(bands(4, Photometric.Rgb, [2])).toEqual([0, 1, 2, 3]);
    expect(bands(4, Photometric.Rgb, [1])).toEqual([0, 1, 2, 3]);
    // CMYK needs all four channels.
    expect(bands(4, Photometric.Separated)).toEqual([0, 1, 2, 3]);
  });

  it("has no default for grey + alpha or a five-plus band grey stack", () => {
    expect(() => bands(2)).toThrow(/pass `bands`/);
    expect(() => bands(2, Photometric.MinIsBlack, [2])).toThrow(/pass `bands`/);
    // Maxar WorldView-3: eight uint16 bands, MinIsBlack.
    expect(() =>
      bands(8, Photometric.MinIsBlack, [0, 0, 0, 0, 0, 0, 0]),
    ).toThrow(/8-band raster/);
  });

  it("counts ExtraSamples from the first band the photometric does not cover", () => {
    // Grey file with three extras: ExtraSamples[2] describes band 3.
    expect(bands(4, Photometric.MinIsBlack, [0, 0, 2])).toEqual([0, 1, 2, 3]);
    // Alpha on band 1 of a grey stack does not make band 3 alpha.
    expect(bands(4, Photometric.MinIsBlack, [2, 0, 0])).toEqual([0, 1, 2]);
    // RGB plus two extras: the colour bands are known, whatever the extras.
    expect(bands(5, Photometric.Rgb, [0, 0])).toEqual([0, 1, 2]);
    expect(bands(5, Photometric.Rgb, [2, 0])).toEqual([0, 1, 2, 3]);
    // CMYK with an extra band still draws its four channels.
    expect(bands(5, Photometric.Separated, [0])).toEqual([0, 1, 2, 3]);
    // Fewer bands than the interpretation needs is a malformed file.
    expect(() => bands(2, Photometric.Rgb)).toThrow(/needs 3 bands/);
  });
});

describe("layoutFromTags explicit bands", () => {
  it("accepts grey, RGB and RGBA selections within the file", () => {
    expect(bands(8, undefined, null, [4, 2, 1])).toEqual([4, 2, 1]);
    expect(bands(8, undefined, null, [6])).toEqual([6]);
    expect(bands(8, undefined, null, [6, 4, 2, 7])).toEqual([6, 4, 2, 7]);
    // Duplicates are fine: the same layer can feed several channels.
    expect(bands(8, undefined, null, [0, 0, 0])).toEqual([0, 0, 0]);
    // A copy, not the caller's array.
    const selection = [1, 2, 3];
    expect(bands(8, undefined, null, selection)).not.toBe(selection);
  });

  it("rejects bands outside the file or of the wrong count", () => {
    expect(() => bands(4, undefined, null, [4])).toThrow(/out of range/);
    expect(() => bands(4, undefined, null, [0, 1])).toThrow(RangeError);
    expect(() => bands(4, undefined, null, [])).toThrow(RangeError);
    expect(() => bands(4, undefined, null, [0, 1, 2, 3, 0])).toThrow(
      RangeError,
    );
    expect(() => bands(4, undefined, null, [-1, 0, 1])).toThrow(RangeError);
    expect(() => bands(4, undefined, null, [0.5])).toThrow(RangeError);
  });

  it("refuses to rearrange channels whose meaning is fixed", () => {
    expect(() => bands(4, Photometric.Separated, null, [0, 1, 2])).toThrow(
      /CMYK or CIELab/,
    );
    expect(() => bands(3, Photometric.Cielab, null, [2, 1, 0])).toThrow(
      /CMYK or CIELab/,
    );
    expect(() => bands(1, Photometric.Palette, null, [0, 0, 0])).toThrow(
      /palette/,
    );
  });
});

describe("layoutFromTags colour conversion", () => {
  const colour = (
    photometric: Photometric,
    selectedCount: number,
    samplesPerPixel = 4,
  ) =>
    layoutFromTags(
      fakeGeoTiff({ photometric, samplesPerPixel }),
      null,
    ).colorConversion(selectedCount);

  it("names the colour conversion from the photometric and the band count", () => {
    expect(colour(Photometric.MinIsBlack, 1, 8)).toBe("gray");
    expect(colour(Photometric.Rgb, 1)).toBe("gray");
    expect(colour(Photometric.MinIsWhite, 1)).toBe("gray-inverted");
    expect(colour(Photometric.MinIsWhite, 3)).toBe("rgb");
    expect(colour(Photometric.Palette, 1, 1)).toBe("palette");
    expect(colour(Photometric.Separated, 4)).toBe("cmyk");
    expect(colour(Photometric.Cielab, 3, 3)).toBe("cielab");
  });
});

describe("readExtraSamples", () => {
  const image = (raw: unknown) => ({ fetch: vi.fn(async () => raw) });

  it("normalises the tag to an array or null", async () => {
    expect(await readExtraSamples(image(null) as never)).toBeNull();
    expect(await readExtraSamples(image(undefined) as never)).toBeNull();
    expect(await readExtraSamples(image(0) as never)).toEqual([0]);
    expect(await readExtraSamples(image([2]) as never)).toEqual([2]);
    expect(
      await readExtraSamples(image(Uint16Array.from([0, 0, 0])) as never),
    ).toEqual([0, 0, 0]);
  });
});
