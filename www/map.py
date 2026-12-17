#!/usr/bin/env python3
"""Draws the landing page's map of Tunisia as dots: site/assets/tunisia.svg.

The outline is Natural Earth's 1:110m country (public domain), as johan/world.geo.json gives it. Each dot is a point of
a square grid that falls inside it, the longitudes narrowed by the cosine of the country's middle latitude so that the
map keeps its shape. A few dots are a shade darker, chosen by a fixed hash of their place, so that the map reads as a
texture and comes out the same at every run.

    python3 www/map.py      # writes www/site/assets/tunisia.svg
"""
import hashlib
import math
from pathlib import Path

OUTLINE = [
    (9.48214, 30.307556), (9.055603, 32.102692), (8.439103, 32.506285), (8.430473, 32.748337), (7.612642, 33.344115),
    (7.524482, 34.097376), (8.140981, 34.655146), (8.376368, 35.479876), (8.217824, 36.433177), (8.420964, 36.946427),
    (9.509994, 37.349994), (10.210002, 37.230002), (10.18065, 36.724038), (11.028867, 37.092103), (11.100026, 36.899996),
    (10.600005, 36.41), (10.593287, 35.947444), (10.939519, 35.698984), (10.807847, 34.833507), (10.149593, 34.330773),
    (10.339659, 33.785742), (10.856836, 33.76874), (11.108501, 33.293343), (11.488787, 33.136996), (11.432253, 32.368903),
    (10.94479, 32.081815), (10.636901, 31.761421), (9.950225, 31.37607), (10.056575, 30.961831), (9.970017, 30.539325),
]
STEP = 0.125  # degrees of latitude between two rows of dots
PIXELS_PER_DEGREE = 72
RADIUS = 2.3
LIGHT, DARK = "#c4d6f2", "#a2c1ed"  # the console's blue 200 and 300


def inside(lon: float, lat: float) -> bool:
    """Whether the point is inside the outline, by counting the edges a ray to its east crosses."""
    crossings = 0
    for (x1, y1), (x2, y2) in zip(OUTLINE, OUTLINE[1:] + OUTLINE[:1]):
        if (y1 > lat) != (y2 > lat) and lon < x1 + (lat - y1) * (x2 - x1) / (y2 - y1):
            crossings += 1
    return crossings % 2 == 1


def main() -> None:
    west, east = min(p[0] for p in OUTLINE), max(p[0] for p in OUTLINE)
    south, north = min(p[1] for p in OUTLINE), max(p[1] for p in OUTLINE)
    narrowing = math.cos(math.radians((south + north) / 2))
    lon_step = STEP / narrowing
    width = (east - west) * narrowing * PIXELS_PER_DEGREE + 2 * RADIUS
    height = (north - south) * PIXELS_PER_DEGREE + 2 * RADIUS
    dots = []
    row = 0
    lat = north
    while lat >= south:
        lon = west + (lon_step / 2 if row % 2 else 0)
        while lon <= east:
            if inside(lon, lat):
                x = (lon - west) * narrowing * PIXELS_PER_DEGREE + RADIUS
                y = (north - lat) * PIXELS_PER_DEGREE + RADIUS
                shade = DARK if hashlib.sha256(f"{lon:.3f},{lat:.3f}".encode()).digest()[0] < 56 else LIGHT
                dots.append((shade, f'<circle cx="{x:.1f}" cy="{y:.1f}" r="{RADIUS}"/>'))
            lon += lon_step
        lat -= STEP
        row += 1
    groups = "".join(
        f'<g fill="{shade}">' + "".join(dot for dot_shade, dot in dots if dot_shade == shade) + "</g>" for shade in (LIGHT, DARK)
    )
    svg = (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width:.0f} {height:.0f}" width="{width:.0f}" height="{height:.0f}">'
        + groups
        + "</svg>\n"
    )
    out = Path(__file__).resolve().parent / "site" / "assets" / "tunisia.svg"
    out.write_text(svg)
    print(f"{out}: {len(dots)} dots, {width:.0f}×{height:.0f}")


if __name__ == "__main__":
    main()
