/**
 * Implicit geometry, placed on demand. An object that instances a template
 * keeps only the reference (`CityObject.implicitGeometry`); its `surfaces`
 * are its own. This module is the one place that places a template:
 *
 * - {@link objectSurfaces}: the object's whole surface list, its own surfaces
 *   followed by the placed template's, for a reader of one object (the
 *   inspector, metrics, statistics);
 * - {@link objectSurfaceCount} and {@link objectSurfaceAt}: the same list by
 *   index, placing one surface;
 * - {@link placedBBox}: the box of a placed template, placing no surface.
 *
 * The index space is always own surfaces first, then the template's, so a
 * stored surface selection names the same surface whoever reads it. The mesh
 * build draws a template once per placement (`buildCityMeshArrays`'s
 * `instanced`) and never asks for the placed copies.
 */
import type {
  BBox3,
  CityModel,
  CityObject,
  ImplicitGeometryRef,
  ImplicitTemplate,
  Surface,
  Vec3,
} from "./types";

/** The templates a model's objects reference, by id. */
export type ImplicitTemplates = ReadonlyMap<number, ImplicitTemplate>;

/** `M · (v, 1) + (p, 0)` for row-major `M`. */
export function placeVertex(
  v: Vec3,
  m: ReadonlyArray<number>,
  p: Vec3,
): Vec3 {
  return [
    m[0]! * v[0] + m[1]! * v[1] + m[2]! * v[2] + m[3]! + p[0],
    m[4]! * v[0] + m[5]! * v[1] + m[6]! * v[2] + m[7]! + p[1],
    m[8]! * v[0] + m[9]! * v[1] + m[10]! * v[2] + m[11]! + p[2],
  ];
}

/** One template surface at `ref`: rings placed, everything else as the
 *  template has it (type, attributes, LoD, appearance, UVs). */
export function placeImplicitSurface(
  surface: Surface,
  ref: ImplicitGeometryRef,
): Surface {
  const m = ref.transformationMatrix;
  const p = ref.referencePoint;
  return {
    ...surface,
    rings: surface.rings.map((ring) => ring.map((v) => placeVertex(v, m, p))),
  };
}

/** The template's surfaces at `ref`. */
export function placeImplicitSurfaces(
  template: ImplicitTemplate,
  ref: ImplicitGeometryRef,
): Surface[] {
  return template.surfaces.map((surface) => placeImplicitSurface(surface, ref));
}

/** The template `object` instances, or `undefined` when it has none or the
 *  template is missing (an object then reads as its own surfaces only). */
export function objectTemplate(
  object: CityObject,
  templates: ImplicitTemplates | undefined,
): ImplicitTemplate | undefined {
  const ref = object.implicitGeometry;
  return ref ? templates?.get(ref.templateId) : undefined;
}

/**
 * Every surface of `object`: its own, then its template's placed at its
 * reference. Returns `object.surfaces` itself when there is no template, so
 * an ordinary object costs nothing; otherwise allocates the placed copies.
 */
export function objectSurfaces(
  object: CityObject,
  templates: ImplicitTemplates | undefined,
): ReadonlyArray<Surface> {
  const template = objectTemplate(object, templates);
  if (!template || template.surfaces.length === 0) return object.surfaces;
  return [
    ...object.surfaces,
    ...placeImplicitSurfaces(template, object.implicitGeometry!),
  ];
}

/**
 * `object` as a self-contained view whose `surfaces` are
 * {@link objectSurfaces} and which references no template, for a reader of
 * one object that hands it on (the inspector's subject). Returns `object`
 * itself when there is no template.
 */
export function objectWithSurfaces(
  object: CityObject,
  templates: ImplicitTemplates | undefined,
): CityObject {
  if (!objectTemplate(object, templates)) return object;
  const { implicitGeometry: _ref, ...rest } = object;
  return { ...rest, surfaces: objectSurfaces(object, templates) };
}

/** How many surfaces {@link objectSurfaces} lists, placing none. */
export function objectSurfaceCount(
  object: CityObject,
  templates: ImplicitTemplates | undefined,
): number {
  return (
    object.surfaces.length +
    (objectTemplate(object, templates)?.surfaces.length ?? 0)
  );
}

/** Surface `index` of {@link objectSurfaces}, placing at most that one;
 *  `undefined` past the end. */
export function objectSurfaceAt(
  object: CityObject,
  templates: ImplicitTemplates | undefined,
  index: number,
): Surface | undefined {
  const own = object.surfaces.length;
  if (index < own) return object.surfaces[index];
  const template = objectTemplate(object, templates);
  const surface = template?.surfaces[index - own];
  return surface
    ? placeImplicitSurface(surface, object.implicitGeometry!)
    : undefined;
}

/** The box of `template` placed at `ref`, or null when it has no vertex. */
export function placedBBox(
  template: ImplicitTemplate,
  ref: ImplicitGeometryRef,
): BBox3 | null {
  const m = ref.transformationMatrix;
  const p = ref.referencePoint;
  let b: number[] | null = null;
  for (const surface of template.surfaces) {
    for (const ring of surface.rings) {
      for (const v of ring) {
        const x = m[0]! * v[0] + m[1]! * v[1] + m[2]! * v[2] + m[3]! + p[0];
        const y = m[4]! * v[0] + m[5]! * v[1] + m[6]! * v[2] + m[7]! + p[1];
        const z = m[8]! * v[0] + m[9]! * v[1] + m[10]! * v[2] + m[11]! + p[2];
        if (!b) {
          b = [x, y, z, x, y, z];
          continue;
        }
        if (x < b[0]!) b[0] = x;
        if (y < b[1]!) b[1] = y;
        if (z < b[2]!) b[2] = z;
        if (x > b[3]!) b[3] = x;
        if (y > b[4]!) b[4] = y;
        if (z > b[5]!) b[5] = z;
      }
    }
  }
  return b as BBox3 | null;
}

/** The highest of two LoD labels, by number, as `parseCityObject` ranks them. */
export function higherLod(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return parseFloat(b) > parseFloat(a) ? b : a;
}

/** The union of two boxes, either of which may be null. */
function unionBBox(a: BBox3 | null, b: BBox3 | null): BBox3 | null {
  if (!a) return b;
  if (!b) return a;
  return [
    Math.min(a[0], b[0]),
    Math.min(a[1], b[1]),
    Math.min(a[2], b[2]),
    Math.max(a[3], b[3]),
    Math.max(a[4], b[4]),
    Math.max(a[5], b[5]),
  ];
}

/**
 * A model whose objects reference templates (`implicitGeometry`, as a
 * CityParquet package stores them), with each object's bbox and LoD, and the
 * model's bbox, grown to include its placed template. Nothing is copied: the
 * surfaces stay the objects' own. An object whose template is missing is left
 * as it is.
 */
export function withImplicitBounds(model: CityModel): CityModel {
  const templates = model.implicitTemplates;
  if (!templates || templates.size === 0) return model;
  let bbox = model.bbox;
  let changed = false;
  const objects: Record<string, CityObject> = Object.create(null) as Record<
    string,
    CityObject
  >;
  for (const [id, object] of Object.entries(model.objects)) {
    const ref = object.implicitGeometry;
    const template = ref ? templates.get(ref.templateId) : undefined;
    if (!ref || !template) {
      objects[id] = object;
      continue;
    }
    const objectBBox = unionBBox(object.bbox, placedBBox(template, ref));
    objects[id] = {
      ...object,
      bbox: objectBBox,
      lod: higherLod(object.lod, template.lod),
    };
    bbox = unionBBox(bbox, objectBBox);
    changed = true;
  }
  return changed ? { ...model, objects, bbox } : model;
}
