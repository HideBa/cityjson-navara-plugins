/**
 * Footprint area from an object's GroundSurface rings.
 *
 * Lives in core (not next to `computeTotalRoofArea`/`computeVolume`, which
 * stay in the app's `domain/geometry/derived.ts`) because
 * `@cityjson/navara-flatcitybuf`'s `objectRecords.ts` needs it inside the FCB
 * worker, where the app is not importable.
 */
import { objectSurfaces } from "../citymodel/implicitSurfaces";
import type { CityObject, ImplicitTemplate } from "../citymodel/types";
import { computeArea } from "./metrics";

/**
 * Compute the footprint area from GroundSurface rings, the object's own and
 * its placed template's (`templates`, the model's).
 * Returns null if no GroundSurface exists.
 */
export function computeFootprintArea(
  obj: CityObject,
  templates?: ReadonlyMap<number, ImplicitTemplate>,
): number | null {
  const groundSurfaces = objectSurfaces(obj, templates).filter(
    (s) => s.type === "GroundSurface",
  );
  if (groundSurfaces.length === 0) return null;
  return groundSurfaces.reduce(
    (sum, s) => sum + computeArea(s.rings[0] ?? []),
    0,
  );
}
