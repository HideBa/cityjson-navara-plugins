/**
 * Format-agnostic domain types for city models.
 *
 * These represent the normalized data that downstream modules
 * (scene rendering, analytics, persistence) consume.
 * Parsers for CityJSON / CityJSONSeq / FlatCityBuf all produce these types.
 */

import type { CityJSONGeometryType } from "./cityjson/types";
import type { CityModelEncoding } from "./supportedEncodings";

// ---------------------------------------------------------------------------
// Coordinates
// ---------------------------------------------------------------------------

/** A 3D point in real-world coordinates (already dequantized). */
export type Vec3 = readonly [number, number, number];

/** Axis-aligned bounding box: [minX, minY, minZ, maxX, maxY, maxZ]. */
export type BBox3 = readonly [number, number, number, number, number, number];

/** A texture coordinate. Origin bottom-left, as three.js expects (`flipY`). */
export type UV = readonly [number, number];

// ---------------------------------------------------------------------------
// Appearance (CityJSON §appearance — materials and textures)
// ---------------------------------------------------------------------------

/** An RGB triple in 0..1 sRGB, as written in the file. */
export type ColorRGB = readonly [number, number, number];

/** A CityJSON Material Object. Only `name` is mandatory in the spec. */
export interface CityMaterial {
  readonly name: string;
  readonly diffuseColor?: ColorRGB;
  readonly emissiveColor?: ColorRGB;
  readonly specularColor?: ColorRGB;
  readonly ambientIntensity?: number;
  readonly shininess?: number;
  /** 1 is fully transparent (the spec's convention, not alpha). */
  readonly transparency?: number;
  readonly isSmooth?: boolean;
}

export type TextureWrapMode = "none" | "wrap" | "mirror" | "clamp" | "border";

/** A CityJSON Texture Object. `image` is kept verbatim: relative paths are
 *  resolved against the DATASET's URL by whoever loads the image. */
export interface CityTexture {
  readonly image: string;
  readonly type: "PNG" | "JPG";
  readonly wrapMode?: TextureWrapMode;
  readonly textureType?: "unknown" | "specific" | "typical";
  readonly borderColor?: readonly [number, number, number, number];
}

/**
 * The model-wide appearance tables. A CityJSONSeq/FlatCityBuf feature carries
 * its own local tables; parsers merge them (deduplicated) into these and
 * rewrite every surface's indices, so a `Surface` always indexes here.
 */
export interface CityAppearance {
  readonly materials: ReadonlyArray<CityMaterial>;
  readonly textures: ReadonlyArray<CityTexture>;
  /** Theme names some surface actually references, sorted. */
  readonly textureThemes: ReadonlyArray<string>;
  readonly materialThemes: ReadonlyArray<string>;
  readonly defaultTextureTheme: string | null;
  readonly defaultMaterialTheme: string | null;
}

/** A surface's texture in one theme: which image, and one UV per ring vertex. */
export interface SurfaceTexture {
  /** Index into `CityAppearance.textures`. */
  readonly textureIndex: number;
  /** `uvs[i][k]` pairs with `Surface.rings[i][k]` — same lengths, same order. */
  readonly uvs: ReadonlyArray<ReadonlyArray<UV>>;
}

/** What the user asked to draw: one theme of one kind, or nothing. */
export interface AppearanceTheme {
  readonly kind: "texture" | "material";
  readonly name: string;
}

// ---------------------------------------------------------------------------
// Surfaces
// ---------------------------------------------------------------------------

/** Semantic type of a surface on a building. */
export type BuildingSurfaceType =
  | "RoofSurface"
  | "WallSurface"
  | "GroundSurface"
  | "ClosureSurface"
  | "OuterCeilingSurface"
  | "OuterFloorSurface"
  | "Window"
  | "Door"
  | "unknown";

/**
 * A single semantic surface extracted from a city object's geometry.
 * Contains the polygon vertices (real-world coordinates) and metadata.
 */
export interface Surface {
  /** The semantic type of this surface. */
  readonly type: BuildingSurfaceType;
  /** Polygon rings: first ring is exterior, rest are interior (holes). */
  readonly rings: ReadonlyArray<ReadonlyArray<Vec3>>;
  /** Extra semantic attributes (e.g. slope, solar-potential). */
  readonly attributes: Readonly<Record<string, unknown>>;
  /** LoD of the source geometry that produced this surface (e.g. "2", "2.2"). */
  readonly lod: string | null;
  /**
   * The CityJSON geometry TYPE this surface was extracted from — "Solid",
   * "MultiSurface", "CompositeSolid" and so on.
   *
   * Semantically distinct from `type`, which is the surface's own role
   * (RoofSurface, WallSurface): a RoofSurface can come from a MultiSurface at
   * LoD 0 and from a Solid at LoD 2.2, and only this field can tell them
   * apart. It is what lets the processing toolbox answer "does this building
   * have a SOLID at LoD 2.2?" from the in-memory model, with no geometry
   * measured and no source re-read (spec §6).
   *
   * OPTIONAL AND NULLABLE, and the two mean the same thing to every reader:
   * "no geometry-type information here". `null` is written by a producer that
   * genuinely has none (CityParquet's flat face list); absent is a `Surface`
   * literal built by hand. Neither is a solid.
   */
  readonly geometryType?: CityJSONGeometryType | null;
  /** Theme name -> index into `CityAppearance.materials`. Absent: no material. */
  readonly material?: Readonly<Record<string, number>>;
  /** Theme name -> texture and UVs. Absent: untextured in every theme. */
  readonly texture?: Readonly<Record<string, SurfaceTexture>>;
}

// ---------------------------------------------------------------------------
// City objects (normalized)
// ---------------------------------------------------------------------------

/**
 * One address of a city object, under CityJSON's member names (the names of
 * the CityJSON specification's worked example, plus `postBox`,
 * `administrativeArea` and `freeText`). A member the source left empty is
 * absent.
 */
export interface CityAddress {
  readonly thoroughfareName?: string;
  readonly thoroughfareNumber?: string;
  readonly postBox?: string;
  readonly postcode?: string;
  readonly locality?: string;
  readonly administrativeArea?: string;
  readonly country?: string;
  readonly freeText?: string;
  /** The address's geolocation points, in the same coordinates as the
   *  object's rings. Absent when the address has no location. */
  readonly location?: ReadonlyArray<Vec3>;
}

/**
 * An object's implicit geometry: a shared relative geometry (an
 * {@link ImplicitTemplate}, by id) placed at the object. Each template vertex
 * `v` sits at `M · (v, 1) + (p, 0)`, where `M` is {@link transformationMatrix}
 * and `p` is {@link referencePoint}.
 */
export interface ImplicitGeometryRef {
  /** The id of the template, a key of {@link CityModel.implicitTemplates}. */
  readonly templateId: number;
  /** Where the template is placed, in the same coordinates as the object's
   *  rings. */
  readonly referencePoint: Vec3;
  /** A row-major 4×4 affine matrix, always 16 values with a last row of
   *  `0, 0, 0, 1`; the identity when the source gave none. */
  readonly transformationMatrix: ReadonlyArray<number>;
}

/** A relative geometry that implicit geometries place, in its own local
 *  coordinates. */
export interface ImplicitTemplate {
  readonly id: number;
  /** The template's name in the source document, when it had one. */
  readonly name: string | null;
  /** The template's surfaces, in local coordinates (not placed). */
  readonly surfaces: ReadonlyArray<Surface>;
  /** The template's LoD, or null when it carries no geometry. */
  readonly lod: string | null;
}

/** A normalized city object — one entry per feature in the model. */
export interface CityObject {
  /** Unique ID within the model. */
  readonly id: string;
  /** CityJSON/CityGML type string (e.g. "Building", "LandUse"). */
  readonly objectType: string;
  /** Key-value attributes from the source data. */
  readonly attributes: Readonly<Record<string, unknown>>;
  /** The object's OWN surfaces, with semantic labels and real-world
   *  coordinates. Its implicit geometry's template is not among them; see
   *  {@link implicitGeometry}. */
  readonly surfaces: ReadonlyArray<Surface>;
  /** Axis-aligned bounding box of this object, or null if no geometry. */
  readonly bbox: BBox3 | null;
  /** IDs of child objects. */
  readonly children: ReadonlyArray<string>;
  /** IDs of parent objects. */
  readonly parents: ReadonlyArray<string>;
  /** One role per entry of {@link children}, positionally aligned, `null` for
   *  a child with no role. Absent when the source names no roles. */
  readonly childrenRoles?: ReadonlyArray<string | null>;
  /** The object's addresses. Absent when the source carries none. */
  readonly address?: ReadonlyArray<CityAddress>;
  /** The object's (first) implicit geometry. Absent when it has none. Its
   *  template is NOT part of {@link surfaces}: a reader that means every
   *  surface of the object asks `objectSurfaces` (`implicitSurfaces.ts`),
   *  which lists the own surfaces first and the placed template after them.
   *  {@link bbox} and {@link lod} already include the placed template. */
  readonly implicitGeometry?: ImplicitGeometryRef;
  /** Level of detail string from the source geometry (e.g. "2", "2.2"). */
  readonly lod: string | null;
}

// ---------------------------------------------------------------------------
// City model (top-level container)
// ---------------------------------------------------------------------------

export interface CityModelMetadata {
  readonly title?: string;
  readonly identifier?: string;
  readonly referenceDate?: string;
  /** CRS as an OGC URI, e.g. "https://www.opengis.net/def/crs/EPSG/0/7415". */
  readonly referenceSystem?: string;
}

/** The complete, normalized city model ready for rendering and analysis. */
export interface CityModel {
  /** Which encoding was used to produce this model. */
  readonly sourceEncoding: CityModelEncoding;
  /** Top-level metadata (CRS, title, etc.). */
  readonly metadata: CityModelMetadata;
  /** Axis-aligned bounding box of the entire model. */
  readonly bbox: BBox3 | null;
  /** All city objects keyed by their ID. */
  readonly objects: Readonly<Record<string, CityObject>>;
  /** Total vertex count before normalization (for diagnostics). */
  readonly vertexCount: number;
  /** Materials and textures, when the source carries any. */
  readonly appearance?: CityAppearance;
  /** The relative geometries {@link CityObject.implicitGeometry} refers to,
   *  by id. Absent when the source carries none. */
  readonly implicitTemplates?: ReadonlyMap<number, ImplicitTemplate>;
}
