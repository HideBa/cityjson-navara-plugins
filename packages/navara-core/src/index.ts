/**
 * Public API of @cityjson/navara-core.
 *
 * Format-agnostic CityJSON domain code shared by every Navara CityJSON
 * plugin and by host applications: wire types, parsers, geometry building,
 * picking indices, and per-surface styling hooks. This package never imports
 * `@navaramap/*` — it is usable without the engine.
 */

/** Version of this package, asserted against package.json by tests/version.test.ts. */
export const NAVARA_CORE_VERSION = "0.0.0";

export type {
  Vec3,
  BBox3,
  UV,
  ColorRGB,
  BuildingSurfaceType,
  Surface,
  SurfaceTexture,
  CityMaterial,
  CityTexture,
  TextureWrapMode,
  CityAppearance,
  AppearanceTheme,
  CityObject,
  CityAddress,
  ImplicitGeometryRef,
  ImplicitTemplate,
  CityModelMetadata,
  CityModel,
} from "./citymodel/types";
export {
  TOPLEVEL_BY_SECOND_LEVEL,
  toplevelCityObjectType,
} from "./citymodel/toplevelType";
export type { CityModelEncoding } from "./citymodel/supportedEncodings";
export {
  CITYMODEL_ENCODING_PRIORITY,
  isSupportedCityModelEncoding,
  getPreferredCityModelEncoding,
} from "./citymodel/supportedEncodings";

export type {
  CityJSONRoot,
  CityJSONTransform,
  CityJSONVertex,
  CityJSONObjectType,
  CityJSONObject,
  CityJSONGeometryType,
  CityJSONGeometryBase,
  CityJSONSurfaceGeometry,
  CityJSONGeometryInstance,
  CityJSONGeometry,
  CityJSONSemanticSurfaceType,
  CityJSONSemanticSurface,
  CityJSONSemantics,
  CityJSONMetadata,
  CityJSONPointOfContact,
  CityJSONGeometryTemplates,
} from "./citymodel/cityjson/types";
export {
  IDENTITY_TRANSFORM,
  dequantizeAll,
  mergeBBox,
  parseCityObject,
  parseGeometryTemplates,
  mapMetadata,
} from "./citymodel/cityjson/parseHelpers";
export { parseCityJSON } from "./citymodel/cityjson/parseCityJSON";
export type {
  AppearanceUnit,
  MergedAppearance,
} from "./citymodel/mergeAppearance";
export { mergeModelAppearances } from "./citymodel/mergeAppearance";
export type {
  AppearanceContext,
  LocalAppearance,
  SurfacePath,
} from "./citymodel/cityjson/appearance";
export {
  AppearanceMerger,
  appearanceThemesEqual,
  EMPTY_APPEARANCE_CONTEXT,
  readLocalAppearance,
  resolveSurfaceMaterial,
  resolveSurfaceTexture,
} from "./citymodel/cityjson/appearance";

export type { CityJSONFeature } from "./citymodel/cityjsonseq/types";
export { parseCityJSONSeq } from "./citymodel/cityjsonseq/parseCityJSONSeq";

export {
  NonMetricCrsError,
  assertMetricCrs,
  ensureProjDef,
  ensureProjDefAsync,
  isMetricCrs,
  parseEpsgCode,
} from "./citymodel/crsProjDefs";

export type { EnuFrame } from "./geo/enuFrame";
export {
  ecefToEnu,
  ecefToGeodetic,
  enuToEcef,
  geodeticToEcef,
  makeEnuFrame,
  WGS84_A,
  WGS84_E2,
  WGS84_F,
} from "./geo/enuFrame";
export type {
  LocalMetricFrame,
  LocalMetricFrameDescriptor,
} from "./geo/localMetricFrame";
export {
  localMetricFrameFromDescriptor,
  makeLocalMetricFrame,
} from "./geo/localMetricFrame";
export type {
  SourceToEnuOptions,
  ProjectPositionsOptions,
} from "./geo/sourceToEnu";
export {
  sourceToEnuPoint,
  projectPositionsToEnu,
  geodeticToEnu,
  geodeticRingsToEnu,
} from "./geo/sourceToEnu";
export { raisePositionsInEnu } from "./geo/raiseEnu";
export type { ProjectedVertices, VertexPlacer } from "./geo/vertexPlacer";
export {
  createProjectedVertices,
  createVertexPlacer,
} from "./geo/vertexPlacer";
export type { RasterPixels, GeoidSampleDeps } from "./geo/geoidHeight";
export {
  GEOID_TILEJSON_URL,
  GEOID_ATTRIBUTION,
  geoidHeightAt,
  resetGeoidCacheForTest,
} from "./geo/geoidHeight";

export type { LinearRGB, SurfacePalette } from "./styling/surfaceColors";
export {
  SURFACE_COLOR_VALUES,
  SURFACE_COLOR_HEX,
  SURFACE_COLORS_LINEAR,
  resolveSurfaceColorHex,
  resolveSurfaceColorsLinear,
} from "./styling/surfaceColors";

export type {
  CityMeshArrays,
  InstancedTemplate,
  TemplateStyle,
  TextureGroup,
} from "./geometry/buildCityMeshArrays";
export {
  buildCityMeshArrays,
  computeOriginOffset,
  MAX_INSTANCED_EXTENT,
  NO_OBJECT,
  WHOLE_OBJECT,
} from "./geometry/buildCityMeshArrays";
export type { MeshCell, PartitionedArrays } from "./geometry/partitionCells";
export { partitionCells } from "./geometry/partitionCells";
export {
  higherLod,
  objectSurfaceAt,
  objectSurfaceCount,
  objectSurfaces,
  objectTemplate,
  objectWithSurfaces,
  placeImplicitSurface,
  placeImplicitSurfaces,
  placedBBox,
  placeVertex,
  withImplicitBounds,
  type ImplicitTemplates,
} from "./citymodel/implicitSurfaces";
export type { CompiledStyle, StyleExpression } from "./styling/layerStyle";
export {
  compileStyleExpression,
  rulesToStyleExpression,
} from "./styling/layerStyle";
export type { LodSelection } from "./geometry/lodSelection";
export { sameLodGeometry } from "./geometry/lodSelection";
export {
  buildCityEdgeSegments,
  DEFAULT_EDGE_ANGLE_DEG,
} from "./geometry/buildCityEdgeSegments";
export type { PickingIndex, PickResult } from "./picking/types";

export { inheritedAttributes } from "./citymodel/inheritedAttributes";
export type { RoofMetrics } from "./roofMetrics/types";
export {
  computeArea,
  computeAzimuth,
  computeElevation,
  computeInclination,
  computeRoofMetrics,
  computeSurfaceNormal,
  FLAT_INCLINATION_DEG,
  roofMetricsOf,
} from "./roofMetrics/metrics";
export { computeFootprintArea } from "./roofMetrics/footprint";
export type {
  Condition,
  ConditionOperator,
  LogicMode,
  Rule,
} from "./rules/types";
export { evaluateCondition, evaluateRule, matchRule } from "./rules/evaluate";

export type { RGB } from "./styling/srgb";
export { srgbHexToLinear, srgbToLinear } from "./styling/srgb";
export type {
  CityObjectInfo,
  SurfaceInfo,
  SurfaceStyleEvaluator,
} from "./styling/buildStyleColors";
export {
  buildSlotStyleColors,
  surfaceListCache,
} from "./styling/buildStyleColors";
export {
  instanceSlotEntries,
  instanceStyleColor,
  type InstanceStyleEntry,
} from "./styling/instanceStyle";
export {
  buildSlotRuleColors,
  compileRuleEvaluator,
} from "./styling/ruleColors";

export type {
  Validity,
  Utf8Column,
  Float64Column,
  BoolColumn,
  DictColumn,
  JsonColumn,
  AttrColumn,
} from "./columnar/columns";
export {
  buildAttrColumn,
  buildDictColumn,
  buildUtf8Column,
  columnValue,
  dictionaryValues,
  dictValue,
  isValid,
  utf8Value,
  utf8Values,
} from "./columnar/columns";
export type {
  FeatureTable,
  SurfaceGeometry,
  TextureThemeColumns,
  InstanceTable,
  CityBatch,
} from "./columnar/cityBatch";
export {
  GEOMETRY_TYPE_NAMES,
  batchTransferables,
  geometryTypeCode,
  geometryTypeOfCode,
  measureBatch,
  rowOf,
  surfaceFromBlock,
  surfaceRingsOf,
} from "./columnar/cityBatch";
export { cityBatchFromModel } from "./columnar/fromCityModel";
export type { BlockRoofMetrics } from "./columnar/styleColumns";
export {
  blockRoofMetrics,
  evaluateBlockRules,
  inheritedSourceRows,
  inheritedValue,
} from "./columnar/styleColumns";
