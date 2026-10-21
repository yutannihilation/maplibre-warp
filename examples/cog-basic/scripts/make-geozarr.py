# /// script
# requires-python = ">=3.11"
# dependencies = ["rasterio>=1.4", "zarr>=3.0", "numpy"]
# ///
"""Write examples/cog-basic/public/dem.zarr: a three-level GeoZarr pyramid
cut from the USGS 3DEP 1″ COG the example already contours.

Run from the repository root:  uv run examples/cog-basic/scripts/make-geozarr.py
"""

from pathlib import Path

import numpy as np
import rasterio
import zarr
from rasterio.enums import Resampling
from rasterio.windows import Window
from zarr.codecs import ZstdCodec

SRC = "https://prd-tnm.s3.amazonaws.com/StagedProducts/Elevation/1/TIFF/current/n47w122/USGS_1_n47w122.tif"
OUT = Path(__file__).resolve().parents[1] / "public" / "dem.zarr"
SIZE = 1024
LEVELS = 3
CHUNK = 256

CONVENTIONS = [
    {
        "uuid": "689b58e2-cf7b-45e0-9fff-9cfc0883d6b4",
        "name": "spatial",
        "description": "Spatial coordinate information",
        "schema_url": "https://raw.githubusercontent.com/zarr-conventions/spatial/refs/tags/v0.1/schema.json",
        "spec_url": "https://github.com/zarr-conventions/spatial/blob/v0.1/README.md",
    },
    {
        "uuid": "f17cb550-5864-4468-aeb7-f3180cfb622f",
        "name": "proj",
        "description": "Coordinate reference system information",
        "schema_url": "https://raw.githubusercontent.com/zarr-conventions/geo-proj/refs/tags/v1/schema.json",
        "spec_url": "https://github.com/zarr-conventions/geo-proj/blob/v1/README.md",
    },
    {
        "uuid": "d35379db-88df-4056-af3a-620245f8e347",
        "name": "multiscales",
        "description": "Multiscale pyramid structure",
        "schema_url": "https://raw.githubusercontent.com/zarr-conventions/multiscales/refs/tags/v0.1/schema.json",
        "spec_url": "https://github.com/zarr-conventions/multiscales/blob/v0.1/README.md",
    },
]


def main() -> None:
    with rasterio.open(SRC) as src:
        # A window centred on Mount Rainier (-121.76, 46.85).
        col0 = int(round((-121.76 - src.transform.c) / src.transform.a)) - SIZE // 2
        row0 = int(round((46.85 - src.transform.f) / src.transform.e)) - SIZE // 2
        window = Window(col0, row0, SIZE, SIZE)
        base_transform = src.window_transform(window)
        nodata = src.nodata
        levels = []
        for i in range(LEVELS):
            n = SIZE >> i
            data = src.read(
                1, window=window, out_shape=(n, n), resampling=Resampling.average
            ).astype("float32")
            scale = SIZE / n
            t = base_transform
            levels.append(
                (
                    data,
                    [t.a * scale, t.b, t.c, t.d, t.e * scale, t.f],
                )
            )
        code = src.crs.to_epsg()
    if code is None:
        raise SystemExit("source CRS has no EPSG code")

    group = zarr.open_group(OUT, mode="w", zarr_format=3)
    layout = []
    for i, (data, transform) in enumerate(levels):
        arr = group.create_array(
            name=str(i),
            shape=data.shape,
            chunks=(CHUNK, CHUNK),
            dtype="float32",
            fill_value=float(nodata) if nodata is not None else np.nan,
            dimension_names=("y", "x"),
            compressors=ZstdCodec(level=3),
        )
        arr[:] = data
        item = {
            "asset": str(i),
            "spatial:transform": transform,
            "spatial:shape": list(data.shape),
        }
        if i > 0:
            item["derived_from"] = "0"
            item["transform"] = {"scale": [2.0**i, 2.0**i], "translation": [0.0, 0.0]}
        layout.append(item)

    t = levels[0][1]
    h, w = levels[0][0].shape
    group.attrs.update(
        {
            "zarr_conventions": CONVENTIONS,
            "proj:code": f"EPSG:{code}",
            "spatial:dimensions": ["y", "x"],
            "spatial:transform": t,
            "spatial:shape": [h, w],
            "spatial:bbox": [t[2], t[5] + t[4] * h, t[2] + t[0] * w, t[5]],
            "spatial:registration": "pixel",
            "multiscales": {"layout": layout, "resampling_method": "average"},
        }
    )
    total = sum(p.stat().st_size for p in OUT.rglob("*") if p.is_file())
    print(f"wrote {OUT} ({total / 1e6:.1f} MB), nodata={nodata}, EPSG:{code}")


if __name__ == "__main__":
    main()
