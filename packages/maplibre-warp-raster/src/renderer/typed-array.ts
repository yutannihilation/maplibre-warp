/**
 * Typed-array helpers shared by the decode and upload paths.
 */

/** The element types a decoded band plane can have. */
export type RasterTypedArray =
  | Int8Array
  | Uint8Array
  | Uint8ClampedArray
  | Int16Array
  | Uint16Array
  | Int32Array
  | Uint32Array
  | Float32Array
  | Float64Array;

/** A zero-filled typed array of `length` with the same element type as `source`. */
export function allocateLike(
  source: RasterTypedArray,
  length: number,
): RasterTypedArray {
  return new (source.constructor as new (n: number) => RasterTypedArray)(
    length,
  );
}

/** Convert a typed array to a plain `ArrayBufferView` WebGL will accept. */
export function toGlView(data: ArrayBufferView): ArrayBufferView {
  // WebGL rejects `Uint8ClampedArray` in some implementations; view the same
  // bytes as a `Uint8Array` instead.
  if (data instanceof Uint8ClampedArray) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return data;
}

/** The rejection every aborted tile load carries. */
export function abortError(): DOMException {
  return new DOMException("Tile load aborted", "AbortError");
}
