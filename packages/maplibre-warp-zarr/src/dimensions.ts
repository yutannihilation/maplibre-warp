/**
 * Which array axis plays which role: the two spatial axes, the pinned
 * non-spatial ones, and the one left over as the band axis. Pure.
 */

export interface DimensionAxes {
  yAxis: number;
  xAxis: number;
  /** Axis whose length is the band count, or `null` for one band. */
  bandAxis: number | null;
  /** Pinned index per non-spatial axis, by axis position. */
  pins: ReadonlyMap<number, number>;
}

/** {@link DimensionAxes} with the band count read from the shape. */
export interface DimensionRoles extends DimensionAxes {
  bandCount: number;
}

/**
 * Resolve the roles of an array's dimensions.
 *
 * `names` must be defined, distinct, and end with the Y and X names in that
 * order. Every key of `selection` must name a non-spatial dimension and pin
 * a non-negative integer; the range against the shape is the caller's
 * check. At most one non-spatial dimension may stay unpinned.
 */
export function resolveDimensions(
  names: readonly (string | null)[] | undefined,
  meta: { yName: string; xName: string },
  selection: Readonly<Record<string, number>> = {},
): DimensionAxes {
  if (!names || names.some((n) => typeof n !== "string")) {
    throw new RangeError(
      "the array needs dimension_names (or _ARRAY_DIMENSIONS for Zarr v2) naming every dimension",
    );
  }
  const dims = names as readonly string[];
  if (new Set(dims).size !== dims.length) {
    throw new RangeError(
      `duplicate dimension names in ${JSON.stringify(dims)}`,
    );
  }
  const { yName, xName } = meta;
  for (const name of [yName, xName]) {
    if (!dims.includes(name)) {
      throw new RangeError(
        `spatial dimension ${JSON.stringify(name)} is not among the array's dimensions ${JSON.stringify(dims)}`,
      );
    }
  }
  const n = dims.length;
  const yAxis = dims.indexOf(yName);
  const xAxis = dims.indexOf(xName);
  if (yAxis === n - 1 && xAxis === n - 2) {
    throw new RangeError(
      `the spatial dimensions are in [x, y] order; transposed arrays are not supported`,
    );
  }
  if (yAxis !== n - 2 || xAxis !== n - 1) {
    throw new RangeError(
      `the spatial dimensions must be the last two, as [${JSON.stringify(yName)}, ${JSON.stringify(xName)}], got ${JSON.stringify(dims)}`,
    );
  }

  const pins = new Map<number, number>();
  for (const [name, index] of Object.entries(selection)) {
    const axis = dims.indexOf(name);
    if (axis === -1) {
      throw new RangeError(
        `selection names unknown dimension ${JSON.stringify(name)}; the array's are ${JSON.stringify(dims)}`,
      );
    }
    if (axis === yAxis || axis === xAxis) {
      throw new RangeError(
        `selection must not pin the spatial dimension ${JSON.stringify(name)}`,
      );
    }
    if (!Number.isInteger(index) || index < 0) {
      throw new RangeError(
        `selection for ${JSON.stringify(name)} must be a non-negative integer, got ${index}`,
      );
    }
    pins.set(axis, index);
  }

  const unpinned: number[] = [];
  for (let axis = 0; axis < n - 2; axis++) {
    if (!pins.has(axis)) {
      unpinned.push(axis);
    }
  }
  if (unpinned.length > 1) {
    throw new RangeError(
      `every non-spatial dimension but one must be pinned in selection; unpinned: ${unpinned.map((a) => JSON.stringify(dims[a])).join(", ")}`,
    );
  }
  return { yAxis, xAxis, bandAxis: unpinned[0] ?? null, pins };
}
