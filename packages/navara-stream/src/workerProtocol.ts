import type {
  AppearanceTheme,
  BBox3,
  CityTexture,
  InstancedTemplate,
  LocalMetricFrameDescriptor,
  RoofMetrics,
  Rule,
  SurfacePalette,
  TemplateStyle,
  TextureGroup,
} from "@cityjson/navara-core";
import type { CellKey } from "./tileGrid";

/** One image a cell's groups reference, by the LAYER-wide texture index the
 *  worker's appearance merger assigned (stable for the life of the open). */
export interface CellTexture {
  readonly index: number;
  readonly texture: CityTexture;
}

/**
 * A baked cell. Every drawn surface is a SLOT (`buildCityMeshArrays`): each
 * vertex names its slot, and colour, identity and image are per slot, so a
 * recolor ships four floats' worth per surface, never per vertex.
 */
export interface CellGeometry {
  readonly positions: Float32Array; // 3 per vertex
  readonly normals: Float32Array; // 3 per vertex
  /** 3 per triangle, into the vertices; indexed per surface. */
  readonly indices: Uint16Array | Uint32Array;
  readonly slots: Uint32Array; // 1 per vertex
  readonly slotObjects: Uint32Array; // 1 per slot
  readonly slotSurfaces: Uint32Array; // 1 per slot
  readonly slotTextures: Int32Array; // 1 per slot, -1 = no image
  readonly baseColors: Float32Array; // 3 per slot, linear
  /** 3 per slot, linear; `null` when no rule matched (or rules are off). */
  readonly ruleColors: Float32Array | null;
  readonly objectKeys: string[];
  /** Per object, its first-level type: what the main thread hides by flag. */
  readonly objectTypes: string[];
  /** Every triangle the cell draws: `indices`' own, plus each instanced
   *  entry's `triangleCount` per instance. */
  readonly triangleCount: number;
  /** The cell's implicit geometry drawn as instances (`buildCityMeshArrays`'s
   *  `instanced`): their slots follow the ordinary ones in the slot tables.
   *  Entries may share template arrays. `null`/absent when there is none. */
  readonly instanced?: ReadonlyArray<InstancedTemplate> | null;
  /** `"instance"` when the cell's instances were styled per instance
   *  (`buildCityMeshArrays`); absent for per surface. */
  readonly templateStyle?: TemplateStyle;
  /** Under a texture theme only: 2 per vertex, and one index range per
   *  image (`buildCityMeshArrays`); `null`/absent otherwise. */
  readonly uvs?: Float32Array | null;
  readonly textureGroups?: ReadonlyArray<TextureGroup> | null;
  /** The definitions behind `textureGroups`' indices. Absent/empty when
   *  untextured. */
  readonly textures?: ReadonlyArray<CellTexture>;
}

/**
 * A resident roof surface's metrics plus the LoD of the surface itself.
 *
 * `toObjectRecords` runs on the whole cell model, so an object with geometry at
 * several LoDs contributes roof surfaces at all of them;
 * `ResidentObjectRecord.lod` is the OBJECT's LoD and cannot tell them apart. A
 * widening of `RoofMetrics`, so every existing reader keeps working untouched.
 */
export interface ResidentRoofMetrics extends RoofMetrics {
  readonly lod: string | null;
}

/** A streaming layer's object payload. NOT a CityObject — CityObject.surfaces
 *  is non-optional, and rings are fetched on demand instead (see 'surfaces'). */
export interface ResidentObjectRecord {
  readonly id: string;
  readonly objectType: string;
  readonly attributes: Readonly<Record<string, unknown>>;
  /**
   * The object's box in the STREAM'S INDEX SPACE — the same space as
   * `StreamHeader.extent`, every `probe`/`fetch` bbox and the tile grid, so
   * the main thread can merge boxes across cells and fit a camera to them.
   *
   * Which space that is, is the HEADER's answer, not this record's: a
   * projected source indexes in its source CRS's metres, a geographic one in
   * the bucket metres of `StreamHeader.frame`. It is never the cell-ENU
   * metres the cell's GEOMETRY (and `surfaceData`) is in — those differ per
   * cell, and a box that changes meaning between two cells cannot be merged.
   * Read it through the header, never by assuming a CRS.
   */
  readonly bbox: BBox3;
  readonly lod: string | null;
  readonly surfaceCount: number;
  readonly roofMetrics: ReadonlyArray<ResidentRoofMetrics>;
  /**
   * Distinct non-null `Surface.lod` values over ALL of this object's surfaces,
   * whatever their semantic type, in the order first seen.
   *
   * The main thread's spec §7 contributor rule asks "does this feature's part
   * have GEOMETRY at the chosen LoD" — a wall-only part counts. `roofMetrics`
   * cannot answer that and `surfaceCount` has no LoD breakdown, so the answer
   * is carried explicitly. Short: a handful of labels per record.
   */
  readonly geometryLods: ReadonlyArray<string>;
  readonly footprintAreaSqM: number;
  readonly volumeCuM: number | null;
  readonly parents: ReadonlyArray<string>;
  readonly children: ReadonlyArray<string>;
}

/** Which worker a stream runs in: the id the host registered a worker factory
 *  under (`CityStreamPluginOptions.workers`). Each format package ships its
 *  own worker entry, all speaking this protocol; this package names none. */
export type WorkerFormat = string;

/**
 * What a stream reads from: one remote file, one local file, or a set of
 * either (a dataset split across files). Structured-cloneable, so it travels
 * to the worker as is. The FlatCityBuf worker admits exactly one source.
 */
export type StreamSource =
  | { readonly url: string }
  | { readonly blob: Blob }
  | { readonly urls: ReadonlyArray<string> }
  | { readonly blobs: ReadonlyArray<Blob> };

/**
 * Metres added to every vertex's geodetic height, and to each cell's ENU frame
 * origin: the geoid undulation at the layer (CityJSON z is orthometric, the
 * ENU frame sits on the WGS84 ellipsoid — see Global Constraints -> Vertical
 * datum). The PLUGIN resolves it (`geoidHeightAt`, or the caller's explicit
 * override) before sending `open`, so the worker can bake every cell in the
 * right frame from the very first fetch and never has to perform a network
 * request of its own. Omitted means 0, i.e. "treat z as ellipsoidal".
 */
interface OpenExtras {
  readonly heightOffset?: number;
  /** The host's surface palette overrides (CSS hex, structured-cloneable),
   *  baked into every cell's base colours. Omitted means core's defaults. */
  readonly surfaceColors?: SurfacePalette;
  /** Names the source across opens (the registry sends the layer id). Two
   *  opens that both carry one are the same source exactly when the keys are
   *  equal — the only way to recognise a Blob again, since postMessage
   *  structured-clones it into a new object on every request. Without a key
   *  the worker compares the sources themselves. */
  readonly sourceKey?: string;
  /** Where the source's implicit-geometry templates are, for a format that
   *  keeps them beside its object tables (a CityParquet package's
   *  `implicit_geometries.parquet`). Read once per open. */
  readonly implicitGeometries?:
    | { readonly url: string }
    | { readonly blob: Blob };
}

export type WorkerRequest =
  | ({ type: "open"; id: number; source: StreamSource } & OpenExtras)
  | { type: "probe"; id: number; bbox: [number, number, number, number] }
  | {
      type: "fetch";
      id: number;
      bbox: [number, number, number, number];
      level: number;
      cells: CellKey[];
      lod: string | null;
      rules: ReadonlyArray<Rule>;
      rulesEnabled: boolean;
      /** A style-spec colour expression (`compileStyleExpression`); when
       *  present it colours the cell instead of the rules. */
      expression?: unknown;
      /** Which appearance theme to bake (texture: UVs + groups; material:
       *  diffuse base colours); `null`/omitted for the plain colours. */
      appearance?: AppearanceTheme | null;
      /** How to style instanced templates (`TemplateStyle`); per surface
       *  when omitted. */
      templateStyle?: TemplateStyle;
    }
  | {
      type: "recolor";
      id: number;
      cells: CellKey[];
      rules: ReadonlyArray<Rule>;
      rulesEnabled: boolean;
      /** As on `fetch`. */
      expression?: unknown;
    }
  | { type: "surfaces"; id: number; objectId: string }
  | { type: "evict"; id: number; cells: CellKey[] }
  | { type: "cancel"; id: number }
  | { type: "close"; id: number };

/**
 * A cell's own ENU frame, as plain `structuredClone`-able data: the origin
 * `makeEnuFrame` was called with.
 *
 * What it is FOR: a GEOGRAPHIC source is baked in front of the projection
 * (Task 3), so the rings the worker caches for a cell — and therefore the ones
 * `surfaces` answers with — are that CELL's local ENU metres, not the source
 * lon/lat/h and not a dataset-wide space. Which cell an object landed in is the
 * worker's business, so the main thread cannot recover the origin; without it,
 * the rings are metres measured from somewhere unnamed. Frame-independent
 * scalars (area, slope, azimuth) need no origin at all and are in fact BETTER
 * measured here than in a projected CRS — no scale factor, no convergence —
 * but a consumer that wants a POSITION has to be told where zero is.
 *
 * `null` in its place means "the layer's source CRS", which is what a
 * projected source's cached rings have always been in.
 *
 * NOT the same thing as the OTHER `frame` on this protocol. Two tagged
 * descriptors travel here and both read `{ lngDeg, latDeg, … }`:
 *
 *  - `kind: "local-metric"` ({@link LocalMetricFrameDescriptor}, on the header
 *    and on every `cell`) — the dataset's ONE bucket index: record bboxes and
 *    query boxes, never geometry.
 *  - `kind: "enu"` (this one, on `surfaceData`) — ONE CELL's render frame:
 *    geometry, never an index.
 *
 * Reading one as the other places a layer by the wrong scale, so `kind` is
 * checked where a descriptor is consumed (`streamRegistry.georeference`).
 */
export interface CellEnuFrameDescriptor {
  readonly kind: "enu";
  readonly lngDeg: number;
  readonly latDeg: number;
  /** The frame origin's ellipsoidal height: the layer's geoid offset, the same
   *  value the cell's vertices were raised by. */
  readonly heightM: number;
}

export type WorkerResponse =
  | { type: "opened"; id: number; header: unknown; admission: unknown }
  | { type: "probed"; id: number; count: number }
  | {
      type: "cell";
      id: number;
      key: CellKey;
      geometry: CellGeometry;
      objects: ResidentObjectRecord[];
      surfaceAttrKeys: string[];
      lodsSeen: string[];
      /** The BUCKET frame this cell's record bboxes are in, and the frame the
       *  main thread rebuilds the cell's own ENU placement from (cell centre
       *  -> lng/lat -> `makeEnuFrame`). `null` for a source whose index is a
       *  metric CRS, where the layer's EPSG answers both. It duplicates the
       *  header's descriptor deliberately: a cell is adopted on its own, and a
       *  placement looked up elsewhere is a placement that can disagree. */
      frame?: LocalMetricFrameDescriptor | null;
      /** Every appearance theme the worker has seen so far across the open
       *  file — learned like the LoD ladder, offered to the user as it grows. */
      appearanceThemes?: AppearanceTheme[];
      /** What the WORKER retains for this cell (its decoded `CityModel` plus
       *  the arrays it copied), estimated structurally — never what the
       *  transferred geometry costs, which with every type hidden is zero
       *  while the worker still holds the rows. The main thread adds it to
       *  the geometry bytes it meters, so residency is bounded by what is
       *  really held on both sides (Codex milestone review, Critical). */
      retainedBytes: number;
    }
  | {
      type: "recolored";
      id: number;
      key: CellKey;
      /** 3 per slot, linear: the rules' colours, or the base ones when
       *  nothing matched. */
      ruleColors: Float32Array;
    }
  | {
      type: "surfaceData";
      id: number;
      objectId: string;
      surfaces: unknown[];
      /** The frame {@link surfaces}' ring coordinates are in, or `null` for the
       *  layer's source CRS. See {@link CellEnuFrameDescriptor}. */
      frame: CellEnuFrameDescriptor | null;
    }
  | { type: "done"; id: number }
  | {
      type: "error";
      id: number;
      message: string;
      code?: string;
      aborted: boolean;
    };

/**
 * A zero-triangle `CellGeometry`. Used by `useTileStreaming.ts` to mark a
 * requested cell that the worker's `fetch` genuinely queried and found
 * nothing in (as opposed to one that was never requested at all) — the
 * worker only ever emits a `'cell'` message for a POPULATED bucket
 * (`fcb.worker.ts`'s `fetch` handler), so a sparse cell's absence from the
 * response stream is otherwise indistinguishable from "not yet fetched,"
 * which is exactly what let a sparse viewport bypass hysteresis forever
 * (B5 in the 2026-07-28 final review). Trivially satisfies
 * `assertCellGeometry`'s invariants (every length is 0).
 */
export function emptyCellGeometry(): CellGeometry {
  return {
    positions: new Float32Array(0),
    normals: new Float32Array(0),
    indices: new Uint16Array(0),
    slots: new Uint32Array(0),
    slotObjects: new Uint32Array(0),
    slotSurfaces: new Uint32Array(0),
    slotTextures: new Int32Array(0),
    baseColors: new Float32Array(0),
    ruleColors: null,
    objectKeys: [],
    objectTypes: [],
    triangleCount: 0,
    instanced: null,
    uvs: null,
    textureGroups: null,
    textures: [],
  };
}

/** Throws if a received cell violates the length invariants. */
export function assertCellGeometry(g: CellGeometry): void {
  const check = (name: string, len: number, want: number) => {
    if (len !== want) {
      throw new Error(`cell geometry ${name}: expected ${want}, got ${len}`);
    }
  };
  let instancedTriangles = 0;
  for (const entry of g.instanced ?? []) {
    instancedTriangles += entry.triangleCount * entry.count;
  }
  check(
    "indices",
    g.indices.length,
    (g.triangleCount - instancedTriangles) * 3,
  );
  if (g.positions.length % 3 !== 0) {
    throw new Error(
      `cell geometry positions: ${g.positions.length} floats is not whole vertices`,
    );
  }
  const v = g.positions.length / 3;
  for (let i = 0; i < g.indices.length; i++) {
    if (g.indices[i]! >= v) {
      throw new Error(
        `cell geometry positions: index ${g.indices[i]} past the last of ${v} vertices`,
      );
    }
  }
  check("normals", g.normals.length, v * 3);
  check("slots", g.slots.length, v);
  const slotCount = g.slotObjects.length;
  check("slotSurfaces", g.slotSurfaces.length, slotCount);
  check("slotTextures", g.slotTextures.length, slotCount);
  check("baseColors", g.baseColors.length, slotCount * 3);
  check("objectTypes", g.objectTypes.length, g.objectKeys.length);
  if (g.ruleColors !== null) {
    check("ruleColors", g.ruleColors.length, slotCount * 3);
  }
  for (let i = 0; i < v; i++) {
    if (g.slots[i]! >= slotCount) {
      throw new Error(
        `cell geometry slots: vertex ${i} names slot ${g.slots[i]}, but there are ${slotCount}`,
      );
    }
  }
  for (const entry of g.instanced ?? []) assertInstanced(entry, slotCount);
  if (g.uvs) check("uvs", g.uvs.length, v * 2);
  if (g.textureGroups) {
    let covered = 0;
    for (const group of g.textureGroups) {
      if (group.start !== covered) {
        throw new Error(
          `cell geometry textureGroups: group starts at ${group.start}, expected ${covered}`,
        );
      }
      covered += group.count;
    }
    check("textureGroups coverage", covered, g.indices.length);
  }
}

/** Throws if an instanced entry violates its length invariants, or names a
 *  slot past the cell's `slotCount`. */
function assertInstanced(e: InstancedTemplate, slotCount: number): void {
  const fail = (what: string) => {
    throw new Error(
      `cell geometry instanced template ${e.templateId}: ${what}`,
    );
  };
  const v = e.positions.length / 3;
  if (e.positions.length % 3 !== 0) fail("positions are not whole vertices");
  if (e.normals.length !== v * 3) fail("normals do not match the vertices");
  if (e.vertexSurface.length !== v)
    fail("vertexSurface does not match the vertices");
  if (e.indices.length !== e.triangleCount * 3)
    fail("indices do not match triangleCount");
  for (let i = 0; i < e.indices.length; i++) {
    if (e.indices[i]! >= v) fail(`index ${e.indices[i]} past the last vertex`);
  }
  if (e.matrices.length !== e.count * 16) fail("matrices do not match count");
  if (e.slotBase.length !== e.count) fail("slotBase does not match count");
  let surfaces = 0;
  for (let i = 0; i < v; i++) {
    surfaces = Math.max(surfaces, e.vertexSurface[i]! + 1);
  }
  if (surfaces > e.surfaceIndices.length) {
    fail("vertexSurface names a surface past surfaceIndices");
  }
  if (e.templateSlotBase !== undefined) {
    // Per instance: the template's slots once, and one slot per instance.
    if (e.templateSlotBase + surfaces > slotCount) {
      fail(`the template's slots run past the last of ${slotCount}`);
    }
    if (e.surfaceOffset?.length !== e.count) {
      fail("surfaceOffset does not match count");
    }
    for (let i = 0; i < e.count; i++) {
      if (e.slotBase[i]! >= slotCount) {
        fail(`instance ${i} names a slot past the last of ${slotCount}`);
      }
    }
    return;
  }
  for (let i = 0; i < e.count; i++) {
    if (e.slotBase[i]! + surfaces > slotCount) {
      fail(`instance ${i} names slots past the last of ${slotCount}`);
    }
  }
}

/**
 * Every buffer a cell message carries, each ONCE, for `postMessage`'s
 * transfer list: instanced entries share template arrays, and a buffer listed
 * twice makes the transfer throw.
 */
export function cellTransferList(
  g: CellGeometry,
  extra: ReadonlyArray<ArrayBufferView | null | undefined> = [],
): ArrayBuffer[] {
  const out = new Set<ArrayBuffer>();
  const add = (a: ArrayBufferView | null | undefined) => {
    if (a) out.add(a.buffer as ArrayBuffer);
  };
  add(g.positions);
  add(g.normals);
  add(g.indices);
  add(g.slots);
  add(g.slotObjects);
  add(g.slotSurfaces);
  add(g.slotTextures);
  add(g.baseColors);
  add(g.ruleColors);
  add(g.uvs);
  for (const e of g.instanced ?? []) {
    add(e.positions);
    add(e.normals);
    add(e.indices);
    add(e.vertexSurface);
    add(e.surfaceIndices);
    add(e.matrices);
    add(e.slotBase);
    add(e.surfaceOffset);
  }
  for (const a of extra) add(a);
  return [...out];
}
