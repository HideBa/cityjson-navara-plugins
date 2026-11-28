/**
 * Per-surface recoloring driven by a host-supplied styling hook.
 *
 * The host (an app's rule engine, a thematic map, a legend) supplies a
 * `SurfaceStyleEvaluator`; this module walks the slot tables emitted by
 * `buildCityMeshArrays`, resolves each slot to its `CityObject` + `Surface`,
 * and writes the evaluator's Linear-sRGB color over a copy of the slots' base
 * colors. The evaluator is called once per slot, that is once per surface.
 *
 * Worker-safe: consumes plain typed arrays, no GPU/DOM types.
 *
 * Generalized from multiroof-viewer's `buildRuleColorsFromArrays`
 * (src/scene/applyRuleColors.ts), which hardcoded the rule engine; the
 * rule-specific parts (roof metrics, `matchRule`, RoofSurface gating) are
 * supplied by the caller through the evaluator — for static layers the app
 * compiles them (`compileRuleEvaluator`), for streaming layers the FCB
 * worker does.
 */

import { inheritedAttributes } from "../citymodel/inheritedAttributes";
import { objectSurfaces } from "../citymodel/implicitSurfaces";
import type { CityModel, CityObject, Surface } from "../citymodel/types";
import type { RGB } from "./srgb";
import {
  instanceSlotEntries,
  instanceStyleColor,
  type InstanceStyleEntry,
} from "./instanceStyle";
import { NO_OBJECT, WHOLE_OBJECT } from "../geometry/buildCityMeshArrays";

export interface SurfaceInfo {
  /** Index of the surface within the object's whole surface list
   *  (`objectSurfaces`: its own surfaces, then its placed template's). */
  readonly surfaceIndex: number;
  readonly surface: Surface;
}

export interface CityObjectInfo {
  /** ID of the city object the surface belongs to. */
  readonly objectId: string;
  readonly object: CityObject;
  /**
   * The object's attributes with its ancestors' underneath
   * (`inheritedAttributes`): what a rule reads, because a BuildingPart's
   * roofs need its Building's attributes.
   */
  readonly attributes: Readonly<Record<string, unknown>>;
}

/**
 * Returns the Linear-sRGB color for a surface, or null to leave the surface
 * at its base (semantic) color.
 *
 * Both arguments carry their own identity (`surfaceIndex`, `objectId`), so no
 * third context argument is needed — this is the shape every consumer in this
 * plan uses (plugin `computeStyleColors`, app `compileRuleEvaluator`).
 */
export type SurfaceStyleEvaluator = (
  surface: SurfaceInfo,
  object: CityObjectInfo,
  /** The slot's unstyled colour, Linear-sRGB, when the caller has one. */
  base?: RGB,
) => RGB | null;

/**
 * Per SLOT (`CityMeshArrays.slotObjects` / `slotSurfaces`), the evaluator's
 * colour over a copy of `slotColors`, 3 floats per slot. A slot is one drawn
 * surface, so the evaluator runs once per surface and the result is what a
 * style texture holds, never a per-vertex buffer.
 *
 * A build styled per instance (`instanced` entries with a
 * `templateSlotBase`) colours each instance slot by `instanceStyleColor`,
 * and leaves its template's slots at their base colours.
 *
 * Returns null when the evaluator matched nothing, so the caller keeps the
 * base colours without holding a second identical array.
 */
export function buildSlotStyleColors(
  model: CityModel,
  slotObjects: Uint32Array,
  slotSurfaces: Uint32Array,
  objectKeys: ReadonlyArray<string>,
  evaluate: SurfaceStyleEvaluator,
  slotColors: Float32Array,
  /** The build's instanced entries (`CityMeshArrays.instanced`). */
  instanced?: ReadonlyArray<InstanceStyleEntry> | null,
): Float32Array | null {
  const result = Float32Array.from(slotColors);
  let anyChange = false;
  const attributeCache = new Map<number, Readonly<Record<string, unknown>>>();
  const surfaces = surfaceListCache(model);
  const instances = instanceSlotEntries(instanced);

  for (let slot = 0; slot < slotObjects.length; slot++) {
    const objIdx = slotObjects[slot]!;
    if (objIdx === NO_OBJECT) continue;
    if (slotSurfaces[slot] === WHOLE_OBJECT) {
      const entry = instances.get(slot);
      const objectId = objectKeys[objIdx];
      const object =
        objectId === undefined ? undefined : model.objects[objectId];
      if (!entry || !object || objectId === undefined) continue;
      let attributes = attributeCache.get(objIdx);
      if (!attributes) {
        attributes = inheritedAttributes(object, (id) => model.objects[id]);
        attributeCache.set(objIdx, attributes);
      }
      const objectInfo = { objectId, object, attributes };
      const rgb = instanceStyleColor(
        surfaces(object),
        object.surfaces.length,
        entry,
        slotColors,
        (surfaceIndex, surface, base) =>
          evaluate({ surfaceIndex, surface }, objectInfo, base),
      );
      if (rgb) {
        result[slot * 3] = rgb[0];
        result[slot * 3 + 1] = rgb[1];
        result[slot * 3 + 2] = rgb[2];
        anyChange = true;
      }
      continue;
    }
    const styleColor = resolveStyleColor(
      slotObjects[slot]!,
      slotSurfaces[slot]!,
      model,
      objectKeys,
      evaluate,
      attributeCache,
      surfaces,
      [
        slotColors[slot * 3]!,
        slotColors[slot * 3 + 1]!,
        slotColors[slot * 3 + 2]!,
      ],
    );
    if (styleColor) {
      const base = slot * 3;
      result[base] = styleColor[0];
      result[base + 1] = styleColor[1];
      result[base + 2] = styleColor[2];
      anyChange = true;
    }
  }

  return anyChange ? result : null;
}

function resolveStyleColor(
  objIdx: number,
  surfIdx: number,
  model: CityModel,
  objectKeys: ReadonlyArray<string>,
  evaluate: SurfaceStyleEvaluator,
  attributeCache: Map<number, Readonly<Record<string, unknown>>>,
  surfaces: (object: CityObject) => ReadonlyArray<Surface>,
  base: RGB,
): RGB | null {
  const objectId = objectKeys[objIdx];
  if (!objectId) return null;

  const object = model.objects[objectId];
  if (!object) return null;

  const surface = surfaces(object)[surfIdx];
  if (!surface) return null;

  let attributes = attributeCache.get(objIdx);
  if (!attributes) {
    attributes = inheritedAttributes(object, (id) => model.objects[id]);
    attributeCache.set(objIdx, attributes);
  }
  return evaluate(
    { surfaceIndex: surfIdx, surface },
    { objectId, object, attributes },
    base,
  );
}

/**
 * An object's whole surface list (`objectSurfaces`), kept for the object last
 * asked about: an instance's slots are consecutive, so its template is placed
 * once per pass rather than once per slot.
 */
export function surfaceListCache(model: {
  readonly implicitTemplates?: CityModel["implicitTemplates"];
}): (object: CityObject) => ReadonlyArray<Surface> {
  let last: CityObject | null = null;
  let list: ReadonlyArray<Surface> = [];
  return (object) => {
    if (object !== last) {
      last = object;
      list = objectSurfaces(object, model.implicitTemplates);
    }
    return list;
  };
}
