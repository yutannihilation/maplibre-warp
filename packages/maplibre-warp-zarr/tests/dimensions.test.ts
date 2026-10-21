import { describe, expect, it } from "vitest";
import { resolveDimensions } from "../src/dimensions.js";

const meta = { yName: "y", xName: "x" };

describe("resolveDimensions", () => {
  it("finds the spatial axes of a plain 2-D array", () => {
    expect(resolveDimensions(["y", "x"], meta)).toEqual({
      yAxis: 0,
      xAxis: 1,
      bandAxis: null,
      pins: new Map(),
    });
  });

  it("takes the one unpinned non-spatial axis as the band axis", () => {
    expect(resolveDimensions(["band", "y", "x"], meta)).toEqual({
      yAxis: 1,
      xAxis: 2,
      bandAxis: 0,
      pins: new Map(),
    });
    expect(
      resolveDimensions(["time", "band", "y", "x"], meta, { time: 3 }),
    ).toEqual({
      yAxis: 2,
      xAxis: 3,
      bandAxis: 1,
      pins: new Map([[0, 3]]),
    });
    // The band axis may sit before a pinned one.
    expect(
      resolveDimensions(["band", "time", "y", "x"], meta, { time: 0 }),
    ).toEqual({
      yAxis: 2,
      xAxis: 3,
      bandAxis: 0,
      pins: new Map([[1, 0]]),
    });
  });

  it("has no band axis when every non-spatial axis is pinned", () => {
    expect(resolveDimensions(["time", "y", "x"], meta, { time: 2 })).toEqual({
      yAxis: 1,
      xAxis: 2,
      bandAxis: null,
      pins: new Map([[0, 2]]),
    });
  });

  it("requires named, distinct dimensions", () => {
    expect(() => resolveDimensions(undefined, meta)).toThrow(/dimension_names/);
    expect(() =>
      resolveDimensions(["y", null] as unknown as string[], meta),
    ).toThrow(/dimension_names/);
    expect(() => resolveDimensions(["y", "y", "x"], meta)).toThrow(/duplicate/);
  });

  it("requires the spatial axes last, in [y, x] order", () => {
    expect(() => resolveDimensions(["y", "x", "band"], meta)).toThrow(
      /last two/,
    );
    expect(() => resolveDimensions(["x", "y"], meta)).toThrow(/transpose/i);
    expect(() => resolveDimensions(["band", "x"], meta)).toThrow(/"y"/);
    expect(() => resolveDimensions(["y", "lon"], meta)).toThrow(/"x"/);
  });

  it("checks the selection's keys and values", () => {
    expect(() => resolveDimensions(["time", "y", "x"], meta, { y: 0 })).toThrow(
      /spatial/,
    );
    expect(() =>
      resolveDimensions(["time", "y", "x"], meta, { step: 0 }),
    ).toThrow(/unknown dimension "step"/);
    expect(() =>
      resolveDimensions(["time", "y", "x"], meta, { time: -1 }),
    ).toThrow(/non-negative integer/);
    expect(() =>
      resolveDimensions(["time", "y", "x"], meta, { time: 1.5 }),
    ).toThrow(/non-negative integer/);
  });

  it("refuses two unpinned non-spatial axes", () => {
    expect(() => resolveDimensions(["time", "band", "y", "x"], meta)).toThrow(
      /"time", "band"/,
    );
    expect(() => resolveDimensions(["time", "band", "y", "x"], meta)).toThrow(
      RangeError,
    );
  });
});
