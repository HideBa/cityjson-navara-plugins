/**
 * Converts normalized CityModel surfaces into plain typed arrays.
 *
 * Triangulates polygon surfaces and computes one normal per surface. Every drawn
 * surface is a SLOT: each vertex names its slot, and per slot the arrays say
 * which object and surface it is, its base colour and its image. Colour,
 * highlight and picking all go through the slot, so restyling never touches
 * a vertex. Contains no GPU/DOM types, so it runs unchanged on the
 * main thread and inside a Web Worker; renderers wrap the arrays in their own
 * buffer objects. Triangulation itself is `triangulate.ts`.
 */

import { triangulateSurface, type SurfaceTriangulation } from "./triangulate";
import type {
  AppearanceTheme,
  BBox3,
  CityModel,
  ImplicitGeometryRef,
  ImplicitTemplate,
  Surface,
  Vec3,
} from "../citymodel/types";
import { toplevelCityObjectType } from "../citymodel/toplevelType";
import {
  allowedLodSet,
  selectedObjectLod,
  type LodSelection,
} from "./lodSelection";
import {
  objectTemplate,
  placeImplicitSurface,
} from "../citymodel/implicitSurfaces";
import { srgbToLinear } from "../styling/srgb";
import {
  SURFACE_COLORS_LINEAR,
  type LinearRGB,
} from "../styling/surfaceColors";
import type { BuildingSurfaceType } from "../citymodel/types";
import type { VertexPlacer } from "../geo/vertexPlacer";

/**
 * A contiguous INDEX range of the arrays drawn with one texture image
 * (`textureIndex` into `CityModel.appearance.textures`), or with none
 * (`textureIndex === -1`). Ranges tile the whole array in order; a renderer
 * turns each into a `BufferGeometry` group with its own material.
 */
export interface TextureGroup {
  readonly start: number;
  readonly count: number;
  readonly textureIndex: number;
}

/**
 * The most vertices a build indexes with 16 bits. WebGL 2 always treats the
 * largest index of the type (65,535 for 16 bits) as a primitive restart, so
 * the last usable index is 65,534.
 */
export const MAX_UINT16_VERTICES = 65_535;

/**
 * One template drawn once per placement (an `InstancedMesh` in a renderer).
 * Its vertices are not in the build's own vertex arrays and carry no
 * per-vertex slot there: a vertex of instance `i` belongs to slot
 * `slotBase[i] + vertexSurface[v]`.
 */
export interface InstancedTemplate {
  readonly templateId: number;
  /** The template, triangulated once, relative to its bbox centre, in the
   *  template's own axes and metres. Shared by reference between the entries
   *  of one build that draw the same template. */
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly indices: Uint16Array | Uint32Array;
  /** Per vertex, its drawn surface's ordinal within the template. */
  readonly vertexSurface: Uint32Array;
  /** Per drawn surface ordinal, the template's surface index. */
  readonly surfaceIndices: Uint32Array;
  readonly triangleCount: number;
  /** Instances of this entry. */
  readonly count: number;
  /** 16 per instance, column-major: centred template vertex to the build's
   *  frame (local ENU metres with a placer, source deltas without). */
  readonly matrices: Float32Array;
  /** Per surface: per instance, the slot of its first drawn surface; the
   *  slot of a vertex is `slotBase[i] + vertexSurface[v]`. Per instance:
   *  per instance, its one slot. */
  readonly slotBase: Uint32Array;
  /** Per instance only: the slot of the template's first drawn surface,
   *  shared by every instance of the entry; a vertex's template slot is
   *  `templateSlotBase + vertexSurface[v]`. */
  readonly templateSlotBase?: number;
  /** Per instance only: per instance, its object's own surface count, so a
   *  vertex's index in the object's whole surface list is
   *  `surfaceOffset[i] + surfaceIndices[vertexSurface[v]]`. */
  readonly surfaceOffset?: Uint32Array;
}

/**
 * How an instanced template is styled. `"surface"`: every drawn surface of
 * every instance is a slot of its own. `"instance"`: each drawn surface of a
 * template is one slot shared by its instances (its base colour), and each
 * instance is one slot (its flags and, when a style colours it, its colour),
 * so a style colours a placed object as a whole. Baked placements and own
 * surfaces are styled per surface either way.
 */
export type TemplateStyle = "surface" | "instance";

/** `slotObjects` of a slot that belongs to no object: a template surface
 *  shared by the instances of a build styled per instance. */
export const NO_OBJECT = 0xffffffff;
/** `slotSurfaces` of a slot that stands for its whole object: an instance of
 *  a build styled per instance. */
export const WHOLE_OBJECT = 0xffffffff;

/** A placed template wider than this, in metres along any axis, is baked:
 *  a matrix linearised at the template's centre is exact only nearby. */
export const MAX_INSTANCED_EXTENT = 1000;

export interface CityMeshArrays {
  /** Per vertex, 3 each. Indexed per surface: a vertex belongs to one slot. */
  readonly positions: Float32Array;
  /** Per vertex, 3 each: its surface's normal. */
  readonly normals: Float32Array;
  /** Three per triangle, into the vertex arrays. 16-bit while the vertices
   *  fit ({@link MAX_UINT16_VERTICES}), 32-bit otherwise. */
  readonly indices: Uint16Array | Uint32Array;
  readonly objectKeys: string[];
  /** Per object, paired with `objectKeys`, its FIRST-LEVEL type
   *  (`toplevelCityObjectType`): what a renderer hides by flag, so hiding
   *  "Building" hides its BuildingParts too. */
  readonly objectTypes: string[];
  readonly triangleCount: number;
  /** Per-vertex texture coordinates (2 per vertex). Only under a texture
   *  theme; `null`/absent otherwise. Untextured vertices carry (0, 0). */
  readonly uvs?: Float32Array | null;
  /** Vertex ranges per texture, untextured first. Only under a texture
   *  theme; `null`/absent otherwise. */
  readonly textureGroups?: ReadonlyArray<TextureGroup> | null;
  /** Per vertex, its SLOT: the drawn surface it belongs to, numbered in
   *  write order. A vertex never belongs to two slots. Covers the build's
   *  own vertices only; an instance's slots are named by
   *  {@link InstancedTemplate.slotBase}. */
  readonly slots: Uint32Array;
  /** Per slot, its object index (into `objectKeys`). The ordinary slots come
   *  first, then the instances' slots: per surface, one per drawn template
   *  surface per instance; per instance, per entry the template's drawn
   *  surfaces ({@link NO_OBJECT}) followed by one per instance. */
  readonly slotObjects: Uint32Array;
  /** Per slot, its surface index within the object's whole surface list
   *  (`objectSurfaces`: own surfaces, then the template's). Per instance, a
   *  template surface's slot holds its index in the template and an
   *  instance's slot holds {@link WHOLE_OBJECT}. */
  readonly slotSurfaces: Uint32Array;
  /** Per slot, the image it is drawn with, or -1 (untextured, or no texture
   *  theme). */
  readonly slotTextures: Int32Array;
  /** Per slot, its base colour (semantic or material), linear rgb, 3 per
   *  slot — what a style texture starts from. An instance's slot (per
   *  instance) holds NaN: it shows its template's colours until a style
   *  colours it. */
  readonly slotColors: Float32Array;
  /** The templates drawn once per placement, or `null`/absent when there are
   *  none. `triangleCount` includes their instances' triangles. */
  readonly instanced?: ReadonlyArray<InstancedTemplate> | null;
  /** `"instance"` when the build styled its instances per instance; absent
   *  for per surface. */
  readonly templateStyle?: TemplateStyle;
}

/** One drawable surface, resolved in pass 1 and written in pass 2. */
interface PendingSurface {
  readonly objectIdx: number;
  readonly surfaceIdx: number;
  readonly surface: Surface;
  readonly triangulation: SurfaceTriangulation;
  readonly textureIndex: number;
  readonly color: {
    readonly r: number;
    readonly g: number;
    readonly b: number;
  };
}

/**
 * Convert normalized CityModel surfaces into plain typed arrays: positions,
 * per-surface normals, indices and the slot tables.
 *
 * Uses a two-pass approach for large-model performance:
 * Pass 1: count total triangles to pre-allocate typed arrays.
 * Pass 2: write directly into typed arrays (no intermediate number[]).
 *
 * The geometry is indexed per surface: a surface's vertices are written once
 * and its triangles index them, and no vertex is shared between surfaces, so
 * a vertex's slot is exact and every vertex of a surface carries the
 * surface's normal.
 *
 * Contains no Three.js DOM/GPU types (no BufferGeometry/BufferAttribute),
 * so it can run inside a Web Worker.
 *
 * `_layerId` is accepted (and underscore-prefixed) purely to keep the call
 * signature symmetric with the renderer wrappers, which pair `objectKeys`
 * with the layer ID to form a `PickingIndex`; the array builder itself has
 * no use for it.
 *
 * `hiddenTypes` holds FIRST-LEVEL group names (`toplevelCityObjectType`), so
 * hiding "Building" hides its BuildingParts too. A hidden object contributes
 * no triangles but still takes its `objectKeys` slot and its object index —
 * object indices must be identical to an unfiltered build, or every consumer
 * that maps an index back through `objectKeys` (`computeStyleColors`,
 * `paintSlotFlags`, `resolveVertexIndices`) shifts by the number of hidden
 * objects before it.
 *
 * `appearance` selects one of the model's appearance themes:
 *  - a MATERIAL theme replaces the semantic colour of every surface that has
 *    a material in that theme with the material's diffuse colour (sRGB →
 *    linear); nothing else changes, so rule colours still override exactly
 *    as they do over semantic colours;
 *  - a TEXTURE theme writes surfaces SORTED by texture index (untextured
 *    first, file order within a bucket) so each image is one contiguous
 *    index range (`textureGroups`), and emits per-vertex `uvs`. Colours stay
 *    semantic: a renderer draws a slot white only once its image
 *    (`slotTextures`) has loaded, so a missing image degrades to the plain
 *    look. A texture theme
 *    that covers no visible surface emits neither (`uvs`/`textureGroups`
 *    null), so a model without images costs nothing extra.
 * With no theme (the default) `uvs`/`textureGroups` are null and the
 * vertex order is the file's.
 *
 * `visibleObjectIds` is the ATTRIBUTE filter's geometry side: only the named
 * objects contribute triangles, `null` means no filter, and an EMPTY set means
 * nothing matched and nothing is drawn. Like `hiddenTypes`, a filtered object
 * still takes its `objectKeys` slot and its object index — object indices must
 * be identical to an unfiltered build, or every consumer that maps an index
 * back through `objectKeys` shifts by the number of filtered objects before it.
 *
 * `place`, when given, writes each vertex's final position (local ENU metres,
 * `vertexPlacer.ts`) and `originOffset` is not used: the positions come out
 * placed, and the normals are taken where they are drawn. Without it the
 * positions are source-CRS deltas from `originOffset`.
 */
export function buildCityMeshArrays(
  model: CityModel,
  _layerId: string,
  originOffset: Vec3 = [0, 0, 0],
  selectedLod: LodSelection = null,
  hiddenTypes: ReadonlySet<string> | null = null,
  appearance: AppearanceTheme | null = null,
  /** Vertex colour per semantic surface type. Defaults to core's palette; a
   *  host passes `resolveSurfaceColorsLinear(itsPalette)` to bake its own. */
  surfaceColors: Record<BuildingSurfaceType, LinearRGB> = SURFACE_COLORS_LINEAR,
  visibleObjectIds: ReadonlySet<string> | null = null,
  place: VertexPlacer | null = null,
  templateStyle: TemplateStyle = "surface",
): CityMeshArrays {
  const objectKeys: string[] = [];
  const objectTypes: string[] = [];
  const textureTheme = appearance?.kind === "texture" ? appearance.name : null;
  const materialTheme =
    appearance?.kind === "material" ? appearance.name : null;
  const materials = model.appearance?.materials;

  // One representation per object, never overlapping LoDs; a string is the
  // one-element selection (`lodSelection.ts`). `null` draws every surface.
  const allowedLods = selectedLod === null ? null : allowedLodSet(selectedLod);

  // Pass 1: triangulate, resolve colour/texture, build the object key list.
  let totalTriangles = 0;
  let totalVertices = 0;
  const pending: PendingSurface[] = [];
  let objectIdx = 0;

  const colorOf = (surface: Surface): PendingSurface["color"] => {
    let color: PendingSurface["color"] = surfaceColors[surface.type];
    if (materialTheme !== null) {
      const materialIdx = surface.material?.[materialTheme];
      const diffuse =
        materialIdx === undefined
          ? undefined
          : materials?.[materialIdx]?.diffuseColor;
      if (diffuse) {
        const [r, g, b] = srgbToLinear(diffuse);
        color = { r, g, b };
      }
    }
    return color;
  };

  /** One surface drawn as the build's own triangles. */
  const addSurface = (
    objectIdx: number,
    surfaceIdx: number,
    surface: Surface,
    bbox: BBox3 | null,
  ): void => {
    const surfaceTexture =
      textureTheme !== null ? surface.texture?.[textureTheme] : undefined;
    const triangulation = triangulateSurface(
      surface.rings,
      bbox,
      surfaceTexture?.uvs ?? null,
    );
    if (!triangulation) return;
    // Textured only when the UVs made it through triangulation intact.
    const textureIndex =
      surfaceTexture && triangulation.uvs ? surfaceTexture.textureIndex : -1;
    pending.push({
      objectIdx,
      surfaceIdx,
      surface,
      triangulation,
      textureIndex,
      color: colorOf(surface),
    });
    totalTriangles += triangulation.triangles.length;
    totalVertices += triangulation.vertices.length;
  };

  /** A template placed and written as own surfaces, transiently. */
  const bakeTemplate = (
    objectIdx: number,
    ownCount: number,
    template: ImplicitTemplate,
    ref: ImplicitGeometryRef,
    lodKey: string | null | undefined,
    bbox: BBox3 | null,
  ): void => {
    template.surfaces.forEach((surface, k) => {
      if (lodKey !== undefined && surface.lod !== lodKey) return;
      addSurface(
        objectIdx,
        ownCount + k,
        placeImplicitSurface(surface, ref),
        bbox,
      );
    });
  };

  // One triangulation per template and LoD rung, shared by its instances.
  const preparedTemplates = new Map<string, PreparedTemplate | "bake" | null>();
  const prepareTemplate = (
    template: ImplicitTemplate,
    lodKey: string | null | undefined,
  ): PreparedTemplate | "bake" | null => {
    const key = `${template.id} ${lodKey === undefined ? "*" : String(lodKey)}`;
    let prepared = preparedTemplates.get(key);
    if (prepared === undefined) {
      prepared = triangulateTemplate(template, lodKey, textureTheme, colorOf);
      preparedTemplates.set(key, prepared);
    }
    return prepared;
  };
  const candidates: {
    readonly prepared: PreparedTemplate;
    readonly objectIdx: number;
    readonly ownCount: number;
    readonly matrix: Float64Array;
    readonly bake: () => void;
  }[] = [];
  for (const [id, obj] of Object.entries(model.objects)) {
    if (!obj) continue;
    // Pushed BEFORE the hidden check: the key list is never filtered, and a
    // hidden object still consumes its index — see `hiddenTypes` above.
    objectKeys.push(id);
    objectTypes.push(toplevelCityObjectType(obj.objectType));
    const thisObjectIdx = objectIdx++;
    if (isHidden(obj.objectType, hiddenTypes)) continue;
    // An ATTRIBUTE filter, ANDed with the type filter above: an object draws
    // only if its type is not hidden AND (no id filter is set OR it is named).
    // `null` and an EMPTY set are deliberately different — null is "no
    // filter", an empty set is "nothing matched", and a filter that matched
    // nothing must show nothing rather than everything.
    //
    // A RAW id test, with no ancestor walk — unlike `isHidden`, which folds an
    // object up to its first-level type. The CALLER owns feature expansion
    // (the app's feature-scoped SQL already expands a match to the whole
    // feature, parts included), so walking parents here would double-expand,
    // once per object, inside the hot pass-1 loop.
    if (visibleObjectIds !== null && !visibleObjectIds.has(id)) continue;
    // `undefined` is "this selection draws nothing of this object"; `null` is
    // a real answer — the object's UNLABELLED surfaces won, because the
    // selection names the unlabelled rung and no labelled surface of this
    // object is in it (`lodSelection.ts`).
    const objectLod = allowedLods
      ? selectedObjectLod(obj, model.implicitTemplates, allowedLods)
      : undefined;
    if (allowedLods && objectLod === undefined) continue;
    for (let surfaceIdx = 0; surfaceIdx < obj.surfaces.length; surfaceIdx++) {
      const surface = obj.surfaces[surfaceIdx]!;
      if (allowedLods && surface.lod !== objectLod) continue;
      addSurface(thisObjectIdx, surfaceIdx, surface, obj.bbox);
    }
    // The implicit geometry, after the own surfaces in the index space: one
    // instance of a template triangulated once, or baked like an own surface
    // where an instance cannot draw it the same.
    const template = objectTemplate(obj, model.implicitTemplates);
    if (!template) continue;
    const ref = obj.implicitGeometry!;
    const lodKey = allowedLods ? objectLod : undefined;
    const prepared = prepareTemplate(template, lodKey);
    if (prepared === null) continue;
    const matrix =
      prepared === "bake"
        ? null
        : instanceMatrix(prepared, ref, originOffset, place);
    if (prepared !== "bake" && matrix !== null) {
      candidates.push({
        prepared,
        objectIdx: thisObjectIdx,
        ownCount: obj.surfaces.length,
        matrix,
        bake: () =>
          bakeTemplate(
            thisObjectIdx,
            obj.surfaces.length,
            template,
            ref,
            lodKey,
            obj.bbox,
          ),
      });
      continue;
    }
    bakeTemplate(
      thisObjectIdx,
      obj.surfaces.length,
      template,
      ref,
      lodKey,
      obj.bbox,
    );
  }

  // A texture theme draws its untextured surfaces with one group's material,
  // and an instance borrows it. When no drawn surface is untextured there is
  // no such material, so the instances are baked into an untextured group of
  // their own.
  if (
    candidates.length > 0 &&
    textureTheme !== null &&
    pending.some((p) => p.textureIndex >= 0) &&
    !pending.some((p) => p.textureIndex < 0)
  ) {
    for (const candidate of candidates) candidate.bake();
    candidates.length = 0;
  }

  // Under a texture theme, one contiguous range per image. A stable sort
  // keeps file order inside each bucket; the slot tables carry identity, so
  // the write order is free to change.
  if (textureTheme !== null) {
    pending.sort((a, b) => a.textureIndex - b.textureIndex);
  }

  // Indexed per surface: a surface's ring vertices are written once and its
  // triangles index them, so a vertex never belongs to two slots.
  const vertexCount = totalVertices;
  // A texture theme no drawn surface uses is the plain build.
  const anyTextured =
    textureTheme !== null && pending.some((p) => p.textureIndex >= 0);

  // Pre-allocate typed arrays (avoids dynamic array growth and copy)
  const posArray = new Float32Array(vertexCount * 3);
  const normalArray = new Float32Array(vertexCount * 3);
  const uvArray = anyTextured ? new Float32Array(vertexCount * 2) : null;
  const indices =
    vertexCount <= MAX_UINT16_VERTICES
      ? new Uint16Array(totalTriangles * 3)
      : new Uint32Array(totalTriangles * 3);
  const textureGroups: TextureGroup[] | null = anyTextured ? [] : null;
  const slotCount = pending.length;
  const perInstance = templateStyle === "instance";
  let instanceSlots = 0;
  if (perInstance) {
    const templates = new Set<PreparedTemplate>();
    for (const c of candidates) templates.add(c.prepared);
    instanceSlots = candidates.length;
    for (const t of templates) instanceSlots += t.surfaceIndices.length;
  } else {
    for (const c of candidates) {
      instanceSlots += c.prepared.surfaceIndices.length;
    }
  }
  const allSlots = slotCount + instanceSlots;
  const slots = new Uint32Array(vertexCount);
  const slotObjects = new Uint32Array(allSlots);
  const slotSurfaces = new Uint32Array(allSlots);
  const slotTextures = new Int32Array(allSlots);
  const slotColors = new Float32Array(allSlots * 3);

  // Pass 2: write directly into typed arrays
  let vertexWrite = 0;
  let indexWrite = 0;
  for (let slot = 0; slot < slotCount; slot++) {
    const entry = pending[slot]!;
    const { objectIdx, surfaceIdx, triangulation, color, textureIndex } = entry;
    const { vertices, triangles } = triangulation;
    slotObjects[slot] = objectIdx;
    slotSurfaces[slot] = surfaceIdx;
    slotTextures[slot] = textureIndex;
    slotColors[slot * 3] = color.r;
    slotColors[slot * 3 + 1] = color.g;
    slotColors[slot * 3 + 2] = color.b;
    const first = vertexWrite;
    slots.fill(slot, first, first + vertices.length);

    if (textureGroups) {
      const last = textureGroups[textureGroups.length - 1];
      if (last && last.textureIndex === textureIndex) {
        textureGroups[textureGroups.length - 1] = {
          ...last,
          count: last.count + triangles.length * 3,
        };
      } else {
        textureGroups.push({
          start: indexWrite,
          count: triangles.length * 3,
          textureIndex,
        });
      }
    }

    for (let i = 0; i < vertices.length; i++) {
      const v = vertices[i]!;
      const base = (first + i) * 3;
      if (place) {
        place.place(v, posArray, base);
      } else {
        posArray[base] = v[0] - originOffset[0];
        posArray[base + 1] = v[1] - originOffset[1];
        posArray[base + 2] = v[2] - originOffset[2];
      }
      if (uvArray && triangulation.uvs) {
        const uv = triangulation.uvs[i]!;
        uvArray[(first + i) * 2] = uv[0];
        uvArray[(first + i) * 2 + 1] = uv[1];
      }
    }

    // One normal per surface: the sum of its triangles' cross products,
    // normalised. For a planar surface that is every triangle's own face
    // normal; a bent one gets the area-weighted mean. The crosses are taken
    // from the values just written to `posArray` (already rounded to
    // Float32), NOT from the double-precision vertices: a triangle whose
    // Float32 corners collapse onto one value has zero area on the GPU, and a
    // surface made only of such triangles gets the zero normal, as three's
    // `computeVertexNormals` would give it.
    let nx = 0;
    let ny = 0;
    let nz = 0;
    for (const triangle of triangles) {
      const a = (first + triangle[0]) * 3;
      const b = (first + triangle[1]) * 3;
      const c = (first + triangle[2]) * 3;
      indices[indexWrite++] = first + triangle[0];
      indices[indexWrite++] = first + triangle[1];
      indices[indexWrite++] = first + triangle[2];
      const cbx = posArray[c]! - posArray[b]!;
      const cby = posArray[c + 1]! - posArray[b + 1]!;
      const cbz = posArray[c + 2]! - posArray[b + 2]!;
      const abx = posArray[a]! - posArray[b]!;
      const aby = posArray[a + 1]! - posArray[b + 1]!;
      const abz = posArray[a + 2]! - posArray[b + 2]!;
      nx += cby * abz - cbz * aby;
      ny += cbz * abx - cbx * abz;
      nz += cbx * aby - cby * abx;
    }
    const length = Math.hypot(nx, ny, nz);
    if (length > 0) {
      nx /= length;
      ny /= length;
      nz /= length;
    }
    for (let i = 0; i < vertices.length; i++) {
      const base = (first + i) * 3;
      normalArray[base] = nx;
      normalArray[base + 1] = ny;
      normalArray[base + 2] = nz;
    }
    vertexWrite += vertices.length;
  }

  // The instances' slots, after the ordinary ones.
  const instanced = writeInstances(
    candidates,
    slotCount,
    slotObjects,
    slotSurfaces,
    slotTextures,
    slotColors,
    perInstance,
  );
  for (const entry of instanced ?? []) {
    totalTriangles += entry.triangleCount * entry.count;
  }

  return {
    positions: posArray,
    normals: normalArray,
    indices,
    objectKeys,
    objectTypes,
    triangleCount: totalTriangles,
    uvs: uvArray,
    textureGroups,
    slots,
    slotObjects,
    slotSurfaces,
    slotTextures,
    slotColors,
    instanced,
    ...(perInstance ? { templateStyle } : {}),
  };
}

function isHidden(
  objectType: string,
  hiddenTypes: ReadonlySet<string> | null,
): boolean {
  return (
    hiddenTypes !== null && hiddenTypes.has(toplevelCityObjectType(objectType))
  );
}

/**
 * Compute a good origin offset from a CityModel's bounding box.
 * Uses the center of the bbox to minimize coordinate magnitudes.
 */
export function computeOriginOffset(model: CityModel): Vec3 {
  if (!model.bbox) return [0, 0, 0];
  return [
    (model.bbox[0] + model.bbox[3]) / 2,
    (model.bbox[1] + model.bbox[4]) / 2,
    (model.bbox[2] + model.bbox[5]) / 2,
  ];
}

/** A template triangulated once, centred, with its drawn surfaces' colours. */
interface PreparedTemplate {
  readonly templateId: number;
  readonly centre: Vec3;
  /** Its extent along each local axis, in its own units. */
  readonly size: Vec3;
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly indices: Uint16Array | Uint32Array;
  readonly vertexSurface: Uint32Array;
  readonly surfaceIndices: Uint32Array;
  readonly triangleCount: number;
  /** Per drawn surface ordinal, its base colour, linear rgb. */
  readonly colors: Float32Array;
}

/** The box of every vertex of a template, in its own coordinates. */
function templateBBox(template: ImplicitTemplate): BBox3 | null {
  let b: number[] | null = null;
  for (const surface of template.surfaces) {
    for (const ring of surface.rings) {
      for (const v of ring) {
        if (!b) b = [v[0], v[1], v[2], v[0], v[1], v[2]];
        for (let k = 0; k < 3; k++) {
          if (v[k]! < b[k]!) b[k] = v[k]!;
          if (v[k]! > b[k + 3]!) b[k + 3] = v[k]!;
        }
      }
    }
  }
  return b as BBox3 | null;
}

/**
 * `template`'s surfaces in the LoD rung `lodKey` (`undefined`: all of them),
 * triangulated in its own coordinates and oriented against its own box.
 * `"bake"` when the texture theme textures one of them (an instance draws no
 * image); `null` when none is drawable, so the object draws nothing of it.
 */
function triangulateTemplate(
  template: ImplicitTemplate,
  lodKey: string | null | undefined,
  textureTheme: string | null,
  colorOf: (surface: Surface) => { r: number; g: number; b: number },
): PreparedTemplate | "bake" | null {
  const bbox = templateBBox(template);
  if (!bbox) return null;
  const selected = template.surfaces
    .map((surface, index) => ({ surface, index }))
    .filter(({ surface }) => lodKey === undefined || surface.lod === lodKey);
  if (
    textureTheme !== null &&
    selected.some(({ surface }) => surface.texture?.[textureTheme])
  ) {
    return "bake";
  }
  const drawn: { index: number; t: SurfaceTriangulation; surface: Surface }[] =
    [];
  let vertexCount = 0;
  let triangleCount = 0;
  for (const { surface, index } of selected) {
    const t = triangulateSurface(surface.rings, bbox, null);
    if (!t) continue;
    drawn.push({ index, t, surface });
    vertexCount += t.vertices.length;
    triangleCount += t.triangles.length;
  }
  if (drawn.length === 0) return null;
  const centre: Vec3 = [
    (bbox[0] + bbox[3]) / 2,
    (bbox[1] + bbox[4]) / 2,
    (bbox[2] + bbox[5]) / 2,
  ];
  const positions = new Float32Array(vertexCount * 3);
  const normals = new Float32Array(vertexCount * 3);
  const indices =
    vertexCount <= MAX_UINT16_VERTICES
      ? new Uint16Array(triangleCount * 3)
      : new Uint32Array(triangleCount * 3);
  const vertexSurface = new Uint32Array(vertexCount);
  const surfaceIndices = new Uint32Array(drawn.length);
  const colors = new Float32Array(drawn.length * 3);
  let vertexAt = 0;
  let indexAt = 0;
  drawn.forEach(({ index, t, surface }, ordinal) => {
    surfaceIndices[ordinal] = index;
    const color = colorOf(surface);
    colors[ordinal * 3] = color.r;
    colors[ordinal * 3 + 1] = color.g;
    colors[ordinal * 3 + 2] = color.b;
    const first = vertexAt;
    vertexSurface.fill(ordinal, first, first + t.vertices.length);
    t.vertices.forEach((v, i) => {
      const at = (first + i) * 3;
      positions[at] = v[0] - centre[0];
      positions[at + 1] = v[1] - centre[1];
      positions[at + 2] = v[2] - centre[2];
    });
    for (const triangle of t.triangles) {
      indices[indexAt++] = first + triangle[0];
      indices[indexAt++] = first + triangle[1];
      indices[indexAt++] = first + triangle[2];
    }
    writeSurfaceNormal(
      positions,
      normals,
      indices,
      indexAt - t.triangles.length * 3,
      indexAt,
      first,
      t.vertices.length,
    );
    vertexAt += t.vertices.length;
  });
  return {
    templateId: template.id,
    centre,
    size: [bbox[3] - bbox[0], bbox[4] - bbox[1], bbox[5] - bbox[2]],
    positions,
    normals,
    indices,
    vertexSurface,
    surfaceIndices,
    triangleCount,
    colors,
  };
}

/** One normal for the surface whose triangles are `indices[from, to)` and
 *  whose vertices are `[first, first + count)`: the sum of the triangles'
 *  cross products over the Float32 positions, normalised. */
function writeSurfaceNormal(
  positions: Float32Array,
  normals: Float32Array,
  indices: Uint16Array | Uint32Array,
  from: number,
  to: number,
  first: number,
  count: number,
): void {
  let nx = 0;
  let ny = 0;
  let nz = 0;
  for (let i = from; i < to; i += 3) {
    const a = indices[i]! * 3;
    const b = indices[i + 1]! * 3;
    const c = indices[i + 2]! * 3;
    const cbx = positions[c]! - positions[b]!;
    const cby = positions[c + 1]! - positions[b + 1]!;
    const cbz = positions[c + 2]! - positions[b + 2]!;
    const abx = positions[a]! - positions[b]!;
    const aby = positions[a + 1]! - positions[b + 1]!;
    const abz = positions[a + 2]! - positions[b + 2]!;
    nx += cby * abz - cbz * aby;
    ny += cbz * abx - cbx * abz;
    nz += cbx * aby - cby * abx;
  }
  const length = Math.hypot(nx, ny, nz);
  if (length > 0) {
    nx /= length;
    ny /= length;
    nz /= length;
  }
  for (let i = 0; i < count; i++) {
    const at = (first + i) * 3;
    normals[at] = nx;
    normals[at + 1] = ny;
    normals[at + 2] = nz;
  }
}

/** `det` of the 3×3 whose columns are `m[0..2]`, `m[4..6]`, `m[8..10]`. */
function columnDet(m: Float64Array): number {
  return (
    m[0]! * (m[5]! * m[10]! - m[9]! * m[6]!) -
    m[4]! * (m[1]! * m[10]! - m[9]! * m[2]!) +
    m[8]! * (m[1]! * m[6]! - m[5]! * m[2]!)
  );
}

/**
 * The column-major matrix that takes a centred template vertex to the
 * build's frame, or `null` when the placement must be baked: a matrix that
 * is not finite, mirrors or collapses (determinant not positive), or a
 * placed extent above {@link MAX_INSTANCED_EXTENT}.
 *
 * With a placer `E` the placement `T` is linearised at the template's centre
 * `c`: column `k` is `E(T(c + e_k)) - E(T(c))` and the translation is
 * `E(T(c))`, each computed in double precision. Without one `T` is affine
 * and the matrix is exact.
 */
function instanceMatrix(
  prepared: PreparedTemplate,
  ref: ImplicitGeometryRef,
  originOffset: Vec3,
  place: VertexPlacer | null,
): Float64Array | null {
  const m = ref.transformationMatrix;
  const p = ref.referencePoint;
  for (let k = 0; k < 16; k++) if (!Number.isFinite(m[k])) return null;
  if (!p.every(Number.isFinite)) return null;
  for (let i = 0; i < 3; i++) {
    let extent = 0;
    for (let j = 0; j < 3; j++) {
      extent += Math.abs(m[i * 4 + j]!) * prepared.size[j]!;
    }
    if (extent > MAX_INSTANCED_EXTENT) return null;
  }
  const c = prepared.centre;
  const T = (x: number, y: number, z: number): Vec3 => [
    m[0]! * x + m[1]! * y + m[2]! * z + m[3]! + p[0],
    m[4]! * x + m[5]! * y + m[6]! * z + m[7]! + p[1],
    m[8]! * x + m[9]! * y + m[10]! * z + m[11]! + p[2],
  ];
  const out = new Float64Array(16);
  out[15] = 1;
  if (place) {
    const at = new Float64Array(3);
    const step = new Float64Array(3);
    place.place(T(c[0], c[1], c[2]), at, 0);
    for (let k = 0; k < 3; k++) {
      place.place(
        T(
          c[0] + (k === 0 ? 1 : 0),
          c[1] + (k === 1 ? 1 : 0),
          c[2] + (k === 2 ? 1 : 0),
        ),
        step,
        0,
      );
      out[k * 4] = step[0]! - at[0]!;
      out[k * 4 + 1] = step[1]! - at[1]!;
      out[k * 4 + 2] = step[2]! - at[2]!;
    }
    out[12] = at[0]!;
    out[13] = at[1]!;
    out[14] = at[2]!;
  } else {
    for (let k = 0; k < 3; k++) {
      out[k * 4] = m[k]!;
      out[k * 4 + 1] = m[4 + k]!;
      out[k * 4 + 2] = m[8 + k]!;
    }
    const t = T(c[0], c[1], c[2]);
    out[12] = t[0] - originOffset[0];
    out[13] = t[1] - originOffset[1];
    out[14] = t[2] - originOffset[2];
  }
  if (!out.every(Number.isFinite) || !(columnDet(out) > 0)) return null;
  return out;
}

/**
 * Groups the instances by prepared template into entries and writes their
 * slots from `firstSlot` on, entry by entry. Per surface: instance by
 * instance, one per drawn template surface. Per instance (`perInstance`):
 * the template's drawn surfaces once, then one per instance.
 */
function writeInstances(
  candidates: ReadonlyArray<{
    readonly prepared: PreparedTemplate;
    readonly objectIdx: number;
    readonly ownCount: number;
    readonly matrix: Float64Array;
  }>,
  firstSlot: number,
  slotObjects: Uint32Array,
  slotSurfaces: Uint32Array,
  slotTextures: Int32Array,
  slotColors: Float32Array,
  perInstance: boolean,
): InstancedTemplate[] | null {
  if (candidates.length === 0) return null;
  const groups = new Map<PreparedTemplate, number[]>();
  candidates.forEach((c, i) => {
    let list = groups.get(c.prepared);
    if (!list) groups.set(c.prepared, (list = []));
    list.push(i);
  });
  const entries: InstancedTemplate[] = [];
  let slot = firstSlot;
  for (const [prepared, members] of groups) {
    const drawn = prepared.surfaceIndices.length;
    const matrices = new Float32Array(members.length * 16);
    const slotBase = new Uint32Array(members.length);
    if (perInstance) {
      const templateSlotBase = slot;
      for (let k = 0; k < drawn; k++, slot++) {
        slotObjects[slot] = NO_OBJECT;
        slotSurfaces[slot] = prepared.surfaceIndices[k]!;
        slotTextures[slot] = -1;
        slotColors[slot * 3] = prepared.colors[k * 3]!;
        slotColors[slot * 3 + 1] = prepared.colors[k * 3 + 1]!;
        slotColors[slot * 3 + 2] = prepared.colors[k * 3 + 2]!;
      }
      const surfaceOffset = new Uint32Array(members.length);
      members.forEach((candidate, i) => {
        const c = candidates[candidate]!;
        matrices.set(c.matrix, i * 16);
        slotBase[i] = slot;
        surfaceOffset[i] = c.ownCount;
        slotObjects[slot] = c.objectIdx;
        slotSurfaces[slot] = WHOLE_OBJECT;
        slotTextures[slot] = -1;
        slotColors.fill(NaN, slot * 3, slot * 3 + 3);
        slot++;
      });
      entries.push({
        templateId: prepared.templateId,
        positions: prepared.positions,
        normals: prepared.normals,
        indices: prepared.indices,
        vertexSurface: prepared.vertexSurface,
        surfaceIndices: prepared.surfaceIndices,
        triangleCount: prepared.triangleCount,
        count: members.length,
        matrices,
        slotBase,
        templateSlotBase,
        surfaceOffset,
      });
      continue;
    }
    members.forEach((candidate, i) => {
      const c = candidates[candidate]!;
      matrices.set(c.matrix, i * 16);
      slotBase[i] = slot;
      const own = c.ownCount;
      for (let k = 0; k < drawn; k++, slot++) {
        slotObjects[slot] = c.objectIdx;
        slotSurfaces[slot] = own + prepared.surfaceIndices[k]!;
        slotTextures[slot] = -1;
        slotColors[slot * 3] = prepared.colors[k * 3]!;
        slotColors[slot * 3 + 1] = prepared.colors[k * 3 + 1]!;
        slotColors[slot * 3 + 2] = prepared.colors[k * 3 + 2]!;
      }
    });
    entries.push({
      templateId: prepared.templateId,
      positions: prepared.positions,
      normals: prepared.normals,
      indices: prepared.indices,
      vertexSurface: prepared.vertexSurface,
      surfaceIndices: prepared.surfaceIndices,
      triangleCount: prepared.triangleCount,
      count: members.length,
      matrices,
      slotBase,
    });
  }
  return entries;
}
