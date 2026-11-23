/**
 * Compact per-object records the main thread needs after a worker fetch.
 *
 * Deliberately excludes ring geometry (`Surface.rings`) — the two
 * main-thread consumers that need rings (rooftop solar scoring, the
 * surfaces tab) act on exactly one selected object at a time, so rings are
 * fetched on demand via the worker's `surfaces` message instead of shipping
 * every object's full geometry on every `fetch`/`recolor`. See
 * `ResidentObjectRecord` in workerProtocol.ts.
 */
import {
  computeFootprintArea,
  computeRoofMetrics,
  objectSurfaces,
  type BBox3,
  type CityModel,
} from "@cityjson/navara-core";
import type { ResidentObjectRecord } from "./workerProtocol";

/**
 * `reportBBoxes`, when given, is the bbox to REPORT per object id, overriding
 * the one on the object itself. It exists because a cell of a geographic source
 * is baked in the CELL's own ENU frame — which is where its metrics must be
 * computed, level — while its record bboxes have to travel in BUCKET space, the
 * one frame the main thread can merge and fit them in across cells. The two
 * spaces cannot both live on `obj.bbox`, so the model carries the frame the
 * geometry is in and the caller passes the boxes it reports.
 *
 * It also decides what is skippable: an object with no bbox is skipped (a
 * `ResidentObjectRecord.bbox` is non-nullable and fabricating one would be
 * worse) — and for such a source the override is the only box in the right
 * SPACE, including for a geometryless family parent, whose record the inspector
 * and the hidden-type lookup need. What the ENU conversion leaves on such a
 * parent is a box in the CELL's frame; publishing that as an index coordinate is
 * the mistake this parameter exists to make impossible.
 *
 * When it is given, it is the ONLY source of a reported box: there is no
 * fall-back to `obj.bbox`, because an object the caller could not box is an
 * object whose own bbox is in the WRONG SPACE (the geometry's, not the
 * index's), and publishing that reads as a plausible coordinate hundreds of
 * metres from the object. Skipping loses a record; falling back loses the
 * space, silently. The caller's job is to leave no object unboxed.
 */
export function toObjectRecords(
  model: CityModel,
  reportBBoxes?: ReadonlyMap<string, BBox3>,
): {
  records: ResidentObjectRecord[];
  surfaceAttrKeys: string[];
} {
  const records: ResidentObjectRecord[] = [];
  const attrKeys = new Set<string>();

  for (const obj of Object.values(model.objects)) {
    // An object with no geometry gets `bbox: null` from parseCityObject, and
    // bucketFeatures already skips such objects when assigning cell
    // ownership (`if (!obj?.bbox) continue`) — so a real streamed CityModel
    // never contains one. Skip defensively rather than fabricate a bbox for
    // ResidentObjectRecord.bbox, which is non-nullable.
    const bbox = reportBBoxes ? reportBBoxes.get(obj.id) : obj.bbox;
    if (!bbox) continue;

    // Every surface of the object: its own, then its placed template's.
    const surfaces = objectSurfaces(obj, model.implicitTemplates);
    const roofMetrics = surfaces
      .filter((s) => s.type === "RoofSurface")
      .map((s) => ({ ...computeRoofMetrics(s), lod: s.lod }));

    // ONE pass over the surfaces for both the attribute keys the cell reports
    // and the LoD labels the contributor rule needs.
    const lods = new Set<string>();
    for (const surface of surfaces) {
      for (const key of Object.keys(surface.attributes)) attrKeys.add(key);
      if (surface.lod) lods.add(surface.lod);
    }

    const footprintAreaSqM =
      computeFootprintArea(obj, model.implicitTemplates) ?? 0;
    const measuredHeight = obj.attributes.measuredHeight;
    const volumeCuM =
      typeof measuredHeight === "number"
        ? footprintAreaSqM * measuredHeight
        : null;

    records.push({
      id: obj.id,
      objectType: obj.objectType,
      attributes: obj.attributes,
      bbox,
      lod: obj.lod,
      surfaceCount: surfaces.length,
      roofMetrics,
      geometryLods: [...lods],
      footprintAreaSqM,
      volumeCuM,
      parents: obj.parents,
      children: obj.children,
    });
  }

  return { records, surfaceAttrKeys: [...attrKeys].sort() };
}
