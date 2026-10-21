/**
 * Sample layout → WebGL2 texture format, and texture upload.
 *
 * The format table is ported from @developmentseed/deck.gl-raster's
 * `deck.gl-geotiff/src/geotiff/texture.ts` (MIT, Development Seed), translated
 * from luma.gl `TextureFormat` strings to the raw WebGL2 triple
 * `(internalFormat, format, type)` plus the sampler kind the fragment shader
 * needs.
 */

import type { ValueSamplerKind } from "../gpu-modules/texture-sampling.js";
import type { BitWidth, ScalarKind } from "./sample-layout.js";

/**
 * How a shader must declare the sampler for a given format: the seeds'
 * `ValueSamplerKind`, so a format indexes `BandTexture`/`ValueTexture` directly.
 */
export type SamplerKind = ValueSamplerKind;

export interface GLTextureFormat {
  /** e.g. `gl.RGBA8` */
  internalFormat: GLenum;
  /** e.g. `gl.RGBA` */
  format: GLenum;
  /** e.g. `gl.UNSIGNED_BYTE` */
  type: GLenum;
  /** `sampler2D`, `usampler2D` or `isampler2D`. */
  sampler: SamplerKind;
  /** Whether `LINEAR` filtering is allowed without an extension. */
  filterable: boolean;
  /**
   * Whether sampling yields values normalised to `[0, 1]` (the `*8` unorm
   * formats) rather than raw texel values.
   */
  normalized: boolean;
  bytesPerPixel: number;
}

/** One channel for every band layer; four for the RGBA colour lookups. */
export type ChannelCount = 1 | 4;
type FormatKey = `${ChannelCount}:${ScalarKind}:${BitWidth}`;

type FormatTable = Partial<Record<FormatKey, GLTextureFormat>>;

/**
 * Build the format table.
 *
 * A function rather than a constant because the enum values come off the live
 * `WebGL2RenderingContext`.
 */
function buildFormatTable(gl: WebGL2RenderingContext): FormatTable {
  const f = (
    internalFormat: GLenum,
    format: GLenum,
    type: GLenum,
    sampler: SamplerKind,
    filterable: boolean,
    bytesPerPixel: number,
    normalized = false,
  ): GLTextureFormat => ({
    internalFormat,
    format,
    type,
    sampler,
    filterable,
    normalized,
    bytesPerPixel,
  });

  return {
    // 8-bit unsigned, normalised to [0, 1].
    "1:unorm:8": f(gl.R8, gl.RED, gl.UNSIGNED_BYTE, "float", true, 1, true),
    // The contour colour lookups.
    "4:unorm:8": f(gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, "float", true, 4, true),

    // 16-bit unsigned. WebGL2 has no core normalised 16-bit format (that is
    // EXT_texture_norm16), so this is an integer texture and needs a
    // `usampler2D` plus an explicit divide by the type's maximum.
    "1:unorm:16": f(
      gl.R16UI,
      gl.RED_INTEGER,
      gl.UNSIGNED_SHORT,
      "uint",
      false,
      2,
    ),
    // 32-bit unsigned: `float(texelFetch(...))` is exact to 2^24.
    "1:unorm:32": f(
      gl.R32UI,
      gl.RED_INTEGER,
      gl.UNSIGNED_INT,
      "uint",
      false,
      4,
    ),

    // Signed integer.
    "1:sint:8": f(gl.R8I, gl.RED_INTEGER, gl.BYTE, "int", false, 1),
    "1:sint:16": f(gl.R16I, gl.RED_INTEGER, gl.SHORT, "int", false, 2),
    "1:sint:32": f(gl.R32I, gl.RED_INTEGER, gl.INT, "int", false, 4),

    // Float. Sampling is core WebGL2; LINEAR filtering needs
    // OES_texture_float_linear, so `filterable` is reported false here and the
    // caller falls back to NEAREST unless it has checked for the extension.
    "1:float:32": f(gl.R32F, gl.RED, gl.FLOAT, "float", false, 4),
  };
}

/** The table per context: the enum values never change, the lookup is per tile. */
const FORMAT_TABLES = new WeakMap<WebGL2RenderingContext, FormatTable>();

function formatTable(gl: WebGL2RenderingContext): FormatTable {
  let table = FORMAT_TABLES.get(gl);
  if (!table) {
    table = buildFormatTable(gl);
    FORMAT_TABLES.set(gl, table);
  }
  return table;
}

/**
 * Resolve the WebGL2 texture format for a sample layout: one channel for a
 * band layer of any sample type the table knows, or four 8-bit unsigned
 * channels for an RGBA lookup.
 */
export function inferTextureFormat(
  gl: WebGL2RenderingContext,
  channels: ChannelCount,
  bits: BitWidth,
  kind: ScalarKind,
): GLTextureFormat {
  if (channels !== 1 && channels !== 4) {
    throw new Error(
      `Unsupported channel count ${channels}. Only 1 or 4 are supported.`,
    );
  }
  if (bits !== 8 && bits !== 16 && bits !== 32) {
    throw new Error(
      `Unsupported bit width ${bits}. Only 8, 16 or 32 are supported.`,
    );
  }
  const key: FormatKey = `${channels}:${kind}:${bits}`;
  const entry = formatTable(gl)[key];
  if (!entry) {
    throw new Error(
      `Unsupported texture format for ${channels} channel(s) of ${bits}-bit ${kind} samples`,
    );
  }
  return entry;
}

export interface CreateTextureOptions {
  width: number;
  height: number;
  data: ArrayBufferView;
  format: GLTextureFormat;
  /** Use LINEAR filtering. Silently downgraded when the format forbids it. */
  linear: boolean;
}

/**
 * Configure pixel storage for a raster upload: tightly packed rows, no row
 * flip, no alpha premultiplication. Raster samples are data, not display-ready
 * colour, and must reach the texture byte-for-byte.
 *
 * These are global GL state, and MapLibre caches its own view of them on its
 * `Context`. The upload functions in this module therefore run only inside
 * MapLibre's custom-layer bracket — `prerender` or `render` — after which
 * `context.setDirty()` has MapLibre re-set them before its own next upload.
 * Nothing is read back or restored here; a `gl.getParameter` round trip
 * stalls the pipeline. See "GL state" on `RasterCustomLayer`.
 */
function setPixelStoreForRasterUpload(gl: WebGL2RenderingContext): void {
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
}

/**
 * Create a texture and run `upload` with it bound to `target` on the current
 * unit and the pixel store set for raw data. Bracket-only, and leaves the
 * texture bound; see {@link setPixelStoreForRasterUpload}.
 */
function withTextureUpload(
  gl: WebGL2RenderingContext,
  target: GLenum,
  upload: () => void,
): WebGLTexture {
  const texture = gl.createTexture();
  if (!texture) {
    throw new Error("Failed to create WebGL texture");
  }
  setPixelStoreForRasterUpload(gl);
  gl.bindTexture(target, texture);
  upload();
  return texture;
}

/** Filtering and clamping for a texture bound to `target`. */
function setSamplerParameters(
  gl: WebGL2RenderingContext,
  target: GLenum,
  filter: GLenum,
): void {
  gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, filter);
  gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, filter);
  gl.texParameteri(target, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(target, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  if (target === gl.TEXTURE_2D_ARRAY) {
    gl.texParameteri(target, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
  }
}

/**
 * Upload a 2D texture. Bracket-only, like {@link withTextureUpload}.
 */
export function createTexture2D(
  gl: WebGL2RenderingContext,
  options: CreateTextureOptions,
): WebGLTexture {
  const { width, height, data, format, linear } = options;
  return withTextureUpload(gl, gl.TEXTURE_2D, () => {
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      format.internalFormat,
      width,
      height,
      0,
      format.format,
      format.type,
      data,
    );
    const filter = linear && format.filterable ? gl.LINEAR : gl.NEAREST;
    setSamplerParameters(gl, gl.TEXTURE_2D, filter);
  });
}

export interface CreateTextureArrayOptions {
  width: number;
  height: number;
  /** One `width × height` single-channel plane per layer, in layer order. */
  planes: readonly ArrayBufferView[];
  /** A single-channel format: every plane is one band. */
  format: GLTextureFormat;
}

/** Per-context `MAX_ARRAY_TEXTURE_LAYERS`: a constant, and `getParameter` stalls. */
const MAX_ARRAY_TEXTURE_LAYERS = new WeakMap<WebGL2RenderingContext, number>();

function maxArrayTextureLayers(gl: WebGL2RenderingContext): number {
  let max = MAX_ARRAY_TEXTURE_LAYERS.get(gl);
  if (max === undefined) {
    max = gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS) as number;
    MAX_ARRAY_TEXTURE_LAYERS.set(gl, max);
  }
  return max;
}

/**
 * Upload a band stack as a `TEXTURE_2D_ARRAY`: one single-channel layer per
 * plane, so the shader picks bands by layer index and a change of composite
 * touches no texture. Always NEAREST, since the seeds interpolate with
 * `texelFetch` themselves. Bracket-only, like {@link withTextureUpload}.
 */
export function createTextureArray(
  gl: WebGL2RenderingContext,
  options: CreateTextureArrayOptions,
): WebGLTexture {
  const { width, height, planes, format } = options;
  const maxLayers = maxArrayTextureLayers(gl);
  if (planes.length === 0) {
    throw new RangeError("a texture array needs at least one plane");
  }
  if (planes.length > maxLayers) {
    throw new Error(
      `${planes.length} bands exceed MAX_ARRAY_TEXTURE_LAYERS (${maxLayers})`,
    );
  }
  return withTextureUpload(gl, gl.TEXTURE_2D_ARRAY, () => {
    gl.texStorage3D(
      gl.TEXTURE_2D_ARRAY,
      1,
      format.internalFormat,
      width,
      height,
      planes.length,
    );
    planes.forEach((plane, layer) => {
      gl.texSubImage3D(
        gl.TEXTURE_2D_ARRAY,
        0,
        0,
        0,
        layer,
        width,
        height,
        1,
        format.format,
        format.type,
        plane,
      );
    });
    setSamplerParameters(gl, gl.TEXTURE_2D_ARRAY, gl.NEAREST);
  });
}

/**
 * Upload a colormap sprite as a single-layer `TEXTURE_2D_ARRAY`. Bracket-only,
 * like {@link withTextureUpload}.
 *
 * An array texture (rather than a plain 2D one) so that multiple colormaps can
 * be packed into one texture later and selected by layer index — the shape the
 * {@link Colormap} module already expects.
 */
export function createColormapTexture(
  gl: WebGL2RenderingContext,
  image: ImageData,
): WebGLTexture {
  return withTextureUpload(gl, gl.TEXTURE_2D_ARRAY, () => {
    gl.texImage3D(
      gl.TEXTURE_2D_ARRAY,
      0,
      gl.RGBA8,
      image.width,
      image.height,
      1,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      new Uint8Array(
        image.data.buffer,
        image.data.byteOffset,
        image.data.byteLength,
      ),
    );
    setSamplerParameters(gl, gl.TEXTURE_2D_ARRAY, gl.NEAREST);
  });
}
