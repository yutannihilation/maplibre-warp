import { describe, expect, it } from "vitest";
import { parseGeoZarr } from "../src/geozarr.js";

/** The AlphaEarth mosaic's root group attributes, as served. */
const aef = {
  "proj:code": "EPSG:4326",
  "spatial:dimensions": ["y", "x"],
  "spatial:transform": [
    0.00008983111749910169, 0.0, -180.0, 0.0, -0.00008983111749910169,
    83.68570533713473,
  ],
  "spatial:transform_type": "affine",
  "spatial:bbox": [
    -180.0, -83.36280346631479, 180.2213438735178, 83.68570533713473,
  ],
  "spatial:shape": [1859584, 4009984],
  "spatial:registration": "pixel",
  "geoemb:type": "pixel",
  zarr_conventions: [{ uuid: "f17cb550-5864-4468-aeb7-f3180cfb622f" }],
};

const multiscale = {
  "proj:code": "EPSG:32633",
  "spatial:dimensions": ["Y", "X"],
  multiscales: {
    layout: [
      {
        asset: "0",
        "spatial:transform": [10, 0, 500000, 0, -10, 5000000],
        "spatial:shape": [10000, 10000],
      },
      {
        asset: "1",
        derived_from: "0",
        transform: { scale: [2, 2], translation: [0, 0] },
        "spatial:transform": [20, 0, 500000, 0, -20, 5000000],
        "spatial:shape": [5000, 5000],
      },
    ],
  },
};

describe("parseGeoZarr single resolution", () => {
  it("reads the AlphaEarth root group", () => {
    const meta = parseGeoZarr(aef);
    expect(meta).toEqual({
      levels: [
        {
          path: ".",
          affine: aef["spatial:transform"],
          width: 4009984,
          height: 1859584,
        },
      ],
      crs: { code: "EPSG:4326" },
      yName: "y",
      xName: "x",
    });
  });

  it("matches axis labels case-insensitively, including lat/lon names", () => {
    expect(
      parseGeoZarr({ ...aef, "spatial:dimensions": ["Y", "X"] }),
    ).toMatchObject({
      yName: "Y",
      xName: "X",
    });
    expect(
      parseGeoZarr({
        ...aef,
        "spatial:dimensions": ["time", "latitude", "longitude"],
      }),
    ).toMatchObject({ yName: "latitude", xName: "longitude" });
    expect(
      parseGeoZarr({ ...aef, "spatial:dimensions": ["lat", "lon"] }),
    ).toMatchObject({
      yName: "lat",
      xName: "lon",
    });
  });

  it("accepts WKT2 and PROJJSON CRSes", () => {
    const { "proj:code": _, ...rest } = aef;
    expect(
      parseGeoZarr({ ...rest, "proj:wkt2": 'GEOGCRS["WGS 84"]' }).crs,
    ).toEqual({
      wkt2: 'GEOGCRS["WGS 84"]',
    });
    expect(
      parseGeoZarr({ ...rest, "proj:projjson": { type: "GeographicCRS" } }).crs,
    ).toEqual({
      projjson: { type: "GeographicCRS" },
    });
  });

  it("does not mutate its input", () => {
    const copy = JSON.parse(JSON.stringify(aef));
    parseGeoZarr(copy);
    expect(copy).toEqual(aef);
  });
});

describe("parseGeoZarr multiscales", () => {
  it("reads one level per layout item, in order", () => {
    const meta = parseGeoZarr(multiscale);
    expect(meta.levels).toEqual([
      {
        path: "0",
        affine: [10, 0, 500000, 0, -10, 5000000],
        width: 10000,
        height: 10000,
      },
      {
        path: "1",
        affine: [20, 0, 500000, 0, -20, 5000000],
        width: 5000,
        height: 5000,
      },
    ]);
    expect(meta.crs).toEqual({ code: "EPSG:32633" });
  });

  it("lets the first item fall back to the top-level transform and shape", () => {
    const attrs = {
      ...multiscale,
      "spatial:transform": [10, 0, 500000, 0, -10, 5000000],
      "spatial:shape": [10000, 10000],
      multiscales: {
        layout: [{ asset: "0" }, multiscale.multiscales.layout[1]],
      },
    };
    expect(parseGeoZarr(attrs).levels[0]).toEqual({
      path: "0",
      affine: [10, 0, 500000, 0, -10, 5000000],
      width: 10000,
      height: 10000,
    });
  });

  it("requires every later item to carry its own transform and shape", () => {
    const withoutShape = {
      ...multiscale,
      multiscales: {
        layout: [
          multiscale.multiscales.layout[0],
          { asset: "1", "spatial:transform": [20, 0, 500000, 0, -20, 5000000] },
        ],
      },
    };
    expect(() => parseGeoZarr(withoutShape)).toThrow(
      /layout item 1 .*spatial:shape/,
    );
    const withoutTransform = {
      ...multiscale,
      "spatial:transform": [10, 0, 500000, 0, -10, 5000000],
      multiscales: {
        layout: [
          multiscale.multiscales.layout[0],
          { asset: "1", "spatial:shape": [5000, 5000] },
        ],
      },
    };
    expect(() => parseGeoZarr(withoutTransform)).toThrow(
      /layout item 1 .*spatial:transform/,
    );
  });

  it("rejects asset paths that leave the group", () => {
    const bad = (asset: string) => ({
      ...multiscale,
      multiscales: { layout: [{ ...multiscale.multiscales.layout[0], asset }] },
    });
    expect(() => parseGeoZarr(bad("/0"))).toThrow(/asset/);
    expect(() => parseGeoZarr(bad("../0"))).toThrow(/asset/);
    expect(() => parseGeoZarr(bad("a/../0"))).toThrow(/asset/);
    expect(() => parseGeoZarr(bad(""))).toThrow(/asset/);
    expect(() => parseGeoZarr(bad("0/data")).levels[0]!.path).not.toThrow();
  });

  it("rejects an empty layout", () => {
    expect(() =>
      parseGeoZarr({ ...multiscale, multiscales: { layout: [] } }),
    ).toThrow(/layout/);
  });
});

describe("parseGeoZarr validation", () => {
  it("rejects every malformed attribute with a RangeError naming it", () => {
    const { "spatial:dimensions": _d, ...noDims } = aef;
    expect(() => parseGeoZarr(noDims)).toThrow(/spatial:dimensions/);
    expect(() =>
      parseGeoZarr({ ...aef, "spatial:dimensions": ["y", "z"] }),
    ).toThrow(/spatial:dimensions/);
    expect(() =>
      parseGeoZarr({ ...aef, "spatial:dimensions": ["y", "x", "Y"] }),
    ).toThrow(/spatial:dimensions/);
    const { "proj:code": _c, ...noCrs } = aef;
    expect(() => parseGeoZarr(noCrs)).toThrow(/proj:/);
    expect(() => parseGeoZarr({ ...aef, "proj:wkt2": "GEOGCRS[]" })).toThrow(
      /proj:/,
    );
    expect(() => parseGeoZarr({ ...aef, "proj:code": "4326" })).toThrow(
      /proj:code/,
    );
    expect(() => parseGeoZarr({ ...aef, "proj:code": "epsg:4326" })).toThrow(
      /proj:code/,
    );
    expect(() =>
      parseGeoZarr({ ...aef, "spatial:transform": [1, 0, 0, 0, -1] }),
    ).toThrow(/spatial:transform/);
    expect(() =>
      parseGeoZarr({
        ...aef,
        "spatial:transform": [1, 0, 0, 0, Number.NaN, 0],
      }),
    ).toThrow(/spatial:transform/);
    expect(() => parseGeoZarr({ ...aef, "spatial:shape": [10.5, 10] })).toThrow(
      /spatial:shape/,
    );
    expect(() => parseGeoZarr({ ...aef, "spatial:shape": [0, 10] })).toThrow(
      /spatial:shape/,
    );
    const { "spatial:shape": _s, ...noShape } = aef;
    expect(() => parseGeoZarr(noShape)).toThrow(/spatial:shape/);
    const { "spatial:transform": _t, ...noTransform } = aef;
    expect(() => parseGeoZarr(noTransform)).toThrow(/spatial:transform/);
    expect(() =>
      parseGeoZarr({ ...aef, "spatial:transform_type": "gcp" }),
    ).toThrow(/spatial:transform_type/);
    expect(() =>
      parseGeoZarr({ ...aef, "spatial:registration": "node" }),
    ).toThrow(/spatial:registration/);
    for (const attrs of [noDims, noCrs]) {
      expect(() => parseGeoZarr(attrs)).toThrow(RangeError);
    }
  });
});
