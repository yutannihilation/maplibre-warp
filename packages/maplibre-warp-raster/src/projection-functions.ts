/**
 * proj4 converters between a source CRS and the two CRSes the layer needs,
 * plus metres per CRS unit for level-of-detail selection.
 */

import type { ProjectionDefinition } from "@developmentseed/proj";
import { makeClampedForwardTo3857, metersPerUnit } from "@developmentseed/proj";
import proj4 from "proj4";
import type { Point, ProjectionFunction } from "./tileset/types.js";

/** What a tileset descriptor needs from the source CRS. */
export interface ProjectionFunctions {
  projectTo4326: ProjectionFunction;
  projectFrom4326: ProjectionFunction;
  /** Pole-safe: clamped rather than `NaN` where Mercator is undefined. */
  projectTo3857: ProjectionFunction;
  projectFrom3857: ProjectionFunction;
  /** Metres per CRS unit (1 for metric CRSes, ≈111 km for degrees). */
  mpu: number;
}

/**
 * Build the converters for a resolved projection. Throws when the
 * definition has no `units`, since metres per unit cannot be computed then.
 */
export function projectionFunctions(
  projection: ProjectionDefinition,
): ProjectionFunctions {
  // proj4's TypeScript definitions don't cover wkt-parser output, which it
  // accepts at runtime.
  // @ts-expect-error - incomplete proj4 typings
  const converter4326 = proj4(projection, "EPSG:4326");
  const projectTo4326 = (x: number, y: number) =>
    converter4326.forward<Point>([x, y], false);
  const projectFrom4326 = (x: number, y: number) =>
    converter4326.inverse<Point>([x, y], false);

  // @ts-expect-error - incomplete proj4 typings
  const converter3857 = proj4(projection, "EPSG:3857");
  const rawProjectTo3857 = (x: number, y: number) =>
    converter3857.forward<Point>([x, y], false);
  const projectFrom3857 = (x: number, y: number) =>
    converter3857.inverse<Point>([x, y], false);

  const units = projection.units;
  if (!units) {
    throw new Error(
      "Source projection is missing a 'units' property, so metres per unit cannot be computed",
    );
  }
  const mpu = metersPerUnit(units as Parameters<typeof metersPerUnit>[0], {
    semiMajorAxis: projection.datum?.a ?? projection.a,
  });

  return {
    projectTo4326,
    projectFrom4326,
    // Every consumer (traversal, mesh) gets the pole-safe version: proj4
    // returns NaN at the poles, where Mercator is undefined.
    projectTo3857: makeClampedForwardTo3857(rawProjectTo3857, projectTo4326),
    projectFrom3857,
    mpu,
  };
}
