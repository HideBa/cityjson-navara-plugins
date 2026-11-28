/**
 * The format-agnostic half of a streaming worker: owns the tile grid and a
 * per-cell cache. One traversal per commit: the source adapter's `select()`
 * over the requested region, then bucket locally by bbox centre, and bake
 * each cell's vertices into its own exact local-ENU frame before they are
 * transferred to the main thread.
 *
 * Every import resolves inside this package or in `@cityjson/navara-core`:
 * a worker entry point cannot reach into the host application, and Vite
 * inlines this module's whole graph into one worker chunk (Task C4b).
 */
import proj4 from "proj4";
import {
  buildCityMeshArrays,
  buildSlotRuleColors,
  buildSlotStyleColors,
  compileStyleExpression,
  type Rule,
  type SurfaceStyleEvaluator,
  ensureProjDef,
  geodeticRingsToEnu,
  localMetricFrameFromDescriptor,
  makeEnuFrame,
  createVertexPlacer,
  objectSurfaces,
  objectTemplate,
  type AppearanceTheme,
  resolveSurfaceColorsLinear,
  SURFACE_COLORS_LINEAR,
  type BBox3,
  type InstanceStyleEntry,
  type CityAppearance,
  type CityModel,
  type CityObject,
  type LocalMetricFrameDescriptor,
} from "@cityjson/navara-core";
import { bucketFeatures, ownedModels } from "./bucketFeatures";
import {
  WORKER_FEATURE_BYTE_BUDGET,
  WORKER_RETAINED_BYTE_BUDGET,
} from "./constants";
import { FeatureStore, answerCell, lodView, modelBytes } from "./featureStore";
import { toObjectRecords } from "./objectRecords";
import type {
  OpenedSource,
  OpenRequest,
  StreamSourceAdapter,
} from "./streamSourceAdapter";
import {
  makeGrid,
  cellCentre,
  unionOfCellBounds,
  type CellKey,
  type Grid,
} from "./tileGrid";
import {
  cellTransferList,
  type CellEnuFrameDescriptor,
  type CellGeometry,
  type CellTexture,
  type StreamSource,
  type WorkerRequest,
  type WorkerResponse,
} from "./workerProtocol";

/**
 * A resident cell as retained by the worker, independent of what has already
 * been transferred to the main thread. `postMessage` DETACHES every
 * transferred `ArrayBuffer` — so once a cell's positions/normals/colors/
 * indices are handed off in `fetch`, the worker no longer owns those
 * specific typed arrays. `recolor` and `surfaces` need to keep working on
 * that cell afterwards (without re-running select()+decode), so the worker
 * keeps its own copies: the full parsed `CityModel` (never transferred — it
 * holds no ArrayBuffers of its own) plus copies of the slot tables and base
 * colours that were about to be transferred away.
 */
interface CachedCell {
  readonly model: CityModel;
  readonly slotObjects: Uint32Array;
  readonly slotSurfaces: Uint32Array;
  readonly objectKeys: string[];
  /** Copy of the cell's base (non-rule) slot colours, so `recolor` can fall
   *  back to them when `buildSlotRuleColors` returns null (no rule matched)
   *  without needing to re-triangulate the cell to get them. */
  readonly colors: Float32Array;
  /** Copies of what styling per instance reads of the cell's instanced
   *  entries (their slots and template surfaces); empty when the cell was
   *  styled per surface, whose instances need nothing beyond the tables. */
  readonly instances: ReadonlyArray<InstanceStyleEntry>;
  /** What this entry costs the worker, by {@link estimateRetainedBytes}. */
  readonly retainedBytes: number;
}

/** The last expression compiled, by its JSON: a layer's style changes far
 *  less often than its cells are baked. `null` evaluator: it does not
 *  compile, and the cell keeps its base colours (the app shows the errors). */
let compiledExpression: {
  key: string;
  evaluator: SurfaceStyleEvaluator | null;
} | null = null;

function expressionEvaluator(
  expression: unknown,
): SurfaceStyleEvaluator | null {
  const key = JSON.stringify(expression);
  if (compiledExpression?.key !== key) {
    const compiled = compileStyleExpression(expression);
    compiledExpression = {
      key,
      evaluator: compiled.ok ? compiled.evaluator : null,
    };
  }
  return compiledExpression.evaluator;
}

/** Per slot, the style's colours over `slotColors`: the expression when the
 *  request carries one, else the rules when they are on; `null` when
 *  nothing changes a colour. */
function styleColors(
  msg: {
    readonly rules: ReadonlyArray<Rule>;
    readonly rulesEnabled: boolean;
    readonly expression?: unknown;
  },
  model: CityModel,
  slotObjects: Uint32Array,
  slotSurfaces: Uint32Array,
  objectKeys: ReadonlyArray<string>,
  slotColors: Float32Array,
  instanced: ReadonlyArray<InstanceStyleEntry> | null,
): Float32Array | null {
  if (msg.expression !== undefined && msg.expression !== null) {
    const evaluate = expressionEvaluator(msg.expression);
    return evaluate
      ? buildSlotStyleColors(
          model,
          slotObjects,
          slotSurfaces,
          objectKeys,
          evaluate,
          slotColors,
          instanced,
        )
      : null;
  }
  return msg.rulesEnabled
    ? buildSlotRuleColors(
        model,
        slotObjects,
        slotSurfaces,
        objectKeys,
        msg.rules,
        slotColors,
        instanced,
      )
    : null;
}

/** What `styleColors` reads of a build's entries, copied so it outlives the
 *  transfer that detaches the entries' own arrays. Only entries styled per
 *  instance carry anything it reads. */
function instanceStyleCopies(
  instanced: ReadonlyArray<InstanceStyleEntry> | null | undefined,
): InstanceStyleEntry[] {
  const out: InstanceStyleEntry[] = [];
  for (const e of instanced ?? []) {
    if (e.templateSlotBase === undefined) continue;
    out.push({
      count: e.count,
      slotBase: e.slotBase.slice(),
      surfaceIndices: e.surfaceIndices.slice(),
      templateSlotBase: e.templateSlotBase,
    });
  }
  return out;
}

/**
 * What the worker retains for one cell, estimated from its STRUCTURE — the
 * typed arrays it copied, plus a per-object / per-surface / per-ring /
 * per-vertex charge for the decoded `CityModel` it holds by reference.
 *
 * It exists because `CellGeometry`'s transferred arrays are not the cost: the
 * worker keeps a whole decoded model per resident cell, and with every object
 * type hidden a cell bakes NO geometry at all — zero triangles, zero
 * transferred bytes — while still retaining every decoded row behind it. The
 * main thread's byte budget metered only what came over the wire, so such
 * cells were never evicted and the worker grew without bound (Codex milestone
 * review, Critical).
 *
 * Accuracy: an order-of-magnitude figure, deliberately cheap (one pass over
 * rings, never over vertices). It does NOT count attribute VALUES, so a
 * source with long text attributes costs more than this says; V8's real
 * per-object overhead varies with shape, so a source of tiny objects costs
 * less. Treat it as ±50 % — enough to keep a pan bounded, not a heap figure.
 */
function estimateRetainedBytes(
  model: CityModel,
  slotObjects: Uint32Array,
  slotSurfaces: Uint32Array,
  colors: Float32Array,
  objectKeys: ReadonlyArray<string>,
  instances: ReadonlyArray<InstanceStyleEntry>,
): number {
  let keyBytes = 0;
  for (const key of objectKeys) keyBytes += key.length * 2 + 24;
  let instanceBytes = 0;
  for (const e of instances) {
    instanceBytes += e.slotBase.byteLength + e.surfaceIndices.byteLength;
  }
  return (
    slotObjects.byteLength +
    slotSurfaces.byteLength +
    colors.byteLength +
    instanceBytes +
    keyBytes +
    modelBytes([model])
  );
}

/**
 * Everything needed to bake a cell's vertices into exact local-ENU metres,
 * captured once per `open`. Two kinds, because a source's coordinates arrive in
 * one of two spaces (`docs/plans/2026-09-23-geographic-to-enu.md`):
 *
 * - `"projected"` — the original. `buildCityMeshArrays` emits source-CRS deltas
 *   from the cell centre unless it is handed a placer, and the renderer treats a
 *   cell's vertices as ENU metres, which for a projected CRS is wrong by the
 *   point scale factor and the grid convergence angle and ignores the vertical
 *   datum entirely. The correction is per-vertex, so it belongs off the main
 *   thread: right here, through a `createVertexPlacer` per bake, which projects
 *   each distinct vertex once (`CityModelMesh` does the same for static
 *   layers). EVERY FlatCityBuf source and every projected
 *   CityParquet one takes this path, unchanged.
 * - `"bucket"` — a GEOGRAPHIC source (EPSG:6697). Its rings are already
 *   geodetic, so they are converted into the cell's ENU frame by arithmetic
 *   BEFORE triangulation (`geodeticRingsToEnu`), and no projection runs at all.
 *   Its INDEX — the extent, the tile grid, cell ownership and the bboxes it
 *   reports — is bucket metres about the dataset centre, which is what
 *   `toLngLat` inverts here.
 *
 * Both carry `toLngLat`, because both build a cell's frame from its centre, and
 * both carry the same `heightOffset`.
 */
type CellPlacement = {
  /** Metres added to every vertex's geodetic height AND to the frame origin —
   *  the geoid undulation, resolved by the plugin BEFORE `open` (see the
   *  `open` handler). */
  readonly heightOffset: number;
  /** Index space -> WGS84, built once: proj4's three-argument call re-parses
   *  both CRS definitions on every invocation. */
  toLngLat(coords: [number, number]): [number, number];
} & (
  | { readonly kind: "projected"; readonly epsg: number }
  | {
      readonly kind: "bucket";
      readonly frame: LocalMetricFrameDescriptor;
      /** WGS84 -> index space, the forward of `toLngLat`: what boxes an
       *  object whose file bbox was null, from its own geographic rings. */
      toMetric(lng: number, lat: number): [number, number];
    }
);

/**
 * A cell's own ENU origin as plain data — the SAME cell centre, the SAME
 * `toLngLat` and the SAME height offset the bake builds `makeEnuFrame` from, so
 * a consumer that rebuilds the frame from this puts a ring back exactly where
 * the mesh drew it. Extracted rather than recomputed at the call site for that
 * reason: two spellings of this arithmetic is one too many.
 */
function cellEnuDescriptor(
  theGrid: Grid,
  key: CellKey,
  place: CellPlacement,
): CellEnuFrameDescriptor {
  const origin = cellCentre(theGrid, key, 0);
  const [lngDeg, latDeg] = place.toLngLat([origin[0], origin[1]]);
  return { kind: "enu", lngDeg, latDeg, heightM: place.heightOffset };
}

/**
 * Each object's bbox as it arrived, before the ENU conversion re-boxed it: the
 * boxes a cell REPORTS (`toObjectRecords`), in the index space the main thread
 * merges and fits them in.
 *
 * An object whose FILE bbox is null gets one derived from its own rings, which
 * are still lon/lat/h at this point, through the same bucket transform the
 * index used. That is not defensive: with `ownership: "feature"` a whole
 * family rides into the bake on the family's box, so a CityParquet child row
 * with no bbox of its own arrives here carrying geometry and nothing else.
 * Leaving it out of this map would hand `toObjectRecords` the object's own
 * bbox — by then the CELL's ENU metres, published as if they were bucket
 * coordinates, which frames the camera hundreds of metres away.
 */
function bucketBBoxesOf(
  model: CityModel,
  toMetric: (lng: number, lat: number) => [number, number],
): Map<string, BBox3> {
  const out = new Map<string, BBox3>();
  for (const object of Object.values(model.objects)) {
    if (!object) continue;
    if (object.bbox) {
      out.set(object.id, object.bbox);
      continue;
    }
    const derived = bucketBoxOfRings(object, toMetric);
    if (derived) out.set(object.id, derived);
  }
  return out;
}

/** The bucket-space box of an object's still-geographic rings, or null when it
 *  has no ring to box. Heights pass through as they are, exactly as the index's
 *  own boxes carry the file's z. */
function bucketBoxOfRings(
  object: CityObject,
  toMetric: (lng: number, lat: number) => [number, number],
): BBox3 | null {
  let box: BBox3 | null = null;
  for (const surface of object.surfaces) {
    for (const ring of surface.rings) {
      for (const [lng, lat, z] of ring) {
        const [x, y] = toMetric(lng, lat);
        box = box
          ? [
              Math.min(box[0], x),
              Math.min(box[1], y),
              Math.min(box[2], z),
              Math.max(box[3], x),
              Math.max(box[4], y),
              Math.max(box[5], z),
            ]
          : [x, y, z, x, y, z];
      }
    }
  }
  return box;
}

/**
 * Each object's FILE ROW box as geodetic lon/lat/h — the reference
 * `buildCityMeshArrays` orients an exterior ring against, for the objects the
 * source gave a box at all.
 *
 * It must be the FILE's box and not the box of the rings that arrived: a
 * CityParquet read filters geometry columns by LoD (`lodAllowed`) while the
 * `bbox` columns always state the whole object, so at LoD 0 the model holds a
 * footprint whose own box is a near-plane. A box drawn tight around two
 * footprint polygons a few centimetres apart in height sits BETWEEN them and
 * inverts the upper one's normal (the fix round's N1). The file's box is the
 * whole building, so every footprint polygon reads as below its centre.
 *
 * `object.bbox` here is BUCKET metres horizontally and raw file z vertically —
 * `familyModels` runs `toBucketBBox` over every non-null row box — so the two
 * horizontal corners go back through `toLngLat`, the index's own inverse, and z
 * passes through as the rings' z does. Two corners, not four: the bucket
 * transform is linear in lon/lat, and the tiny over-bound an axis-aligned
 * round trip could leave is nothing to a centre reference.
 */
function geodeticExtentsOf(
  model: CityModel,
  toLngLat: (coords: [number, number]) => [number, number],
): Map<string, BBox3> {
  const out = new Map<string, BBox3>();
  for (const object of Object.values(model.objects)) {
    if (!object?.bbox) continue;
    const box = object.bbox;
    const [minLng, minLat] = toLngLat([box[0], box[1]]);
    const [maxLng, maxLat] = toLngLat([box[3], box[4]]);
    out.set(object.id, [minLng, minLat, box[2], maxLng, maxLat, box[5]]);
  }
  return out;
}

/**
 * A copy of `model` whose rings (and object bboxes) are local ENU metres in
 * `frame`, leaving the caller's geographic model untouched — the cell cache
 * keeps the ENU one, because `recolor` must see exactly the object and surface
 * ordering that built the arrays.
 *
 * `fileExtents` seeds each object's new box with its full file extent; see
 * `geodeticExtentsOf` for why the rings alone will not do.
 */
function toCellEnu(
  model: CityModel,
  frame: ReturnType<typeof makeEnuFrame>,
  heightOffset: number,
  fileExtents: ReadonlyMap<string, BBox3>,
): CityModel {
  const objects: Record<string, CityObject> = { ...model.objects };
  geodeticRingsToEnu(objects, frame, heightOffset, fileExtents);
  return { ...model, objects };
}

/** The slice of a worker's global scope the core talks through. */
export interface StreamWorkerContext {
  postMessage(m: WorkerResponse, t?: Transferable[]): void;
  onmessage: ((ev: MessageEvent<WorkerRequest>) => void) | null;
}

/** The themes seen so far, texture themes first, for the learned list. */
function appearanceThemesSeen(
  built: CityAppearance | undefined,
): AppearanceTheme[] {
  if (!built) return [];
  return [
    ...built.textureThemes.map(
      (name): AppearanceTheme => ({ kind: "texture", name }),
    ),
    ...built.materialThemes.map(
      (name): AppearanceTheme => ({ kind: "material", name }),
    ),
  ];
}

/** The definitions behind a cell's texture groups, by layer-wide index. */
function cellTextures(
  groups: ReadonlyArray<{ textureIndex: number }> | null | undefined,
  built: CityAppearance | undefined,
): CellTexture[] {
  if (!groups || !built) return [];
  const out: CellTexture[] = [];
  for (const group of groups) {
    const texture = built.textures[group.textureIndex];
    if (group.textureIndex >= 0 && texture) {
      out.push({ index: group.textureIndex, texture });
    }
  }
  return out;
}

/** Distinct, non-null `Surface.lod` labels present in `model` — computed
 *  from the pre-triangulation `CityModel`, NOT from `buildCityMeshArrays`'s
 *  output, whose surfaces have already been filtered down to one requested
 *  `msg.lod` (or all, if `null`) and so can never reveal a label this cell
 *  ALSO has but the current commit didn't ask for. Mirrors
 *  `layerStore.ts`'s `computeAvailableLods`, but that function additionally
 *  sorts descending for a UI dropdown — order doesn't matter here, since
 *  `useTileStreaming.ts` only ever feeds this into `buildLadder`, which does
 *  its own dedup+sort. */
function distinctLods(model: CityModel): string[] {
  const set = new Set<string>();
  for (const obj of Object.values(model.objects)) {
    if (!obj) continue;
    for (const surface of obj.surfaces) {
      if (surface.lod) set.add(surface.lod);
    }
    // A placed template's LoD is one of the object's.
    for (const surface of objectTemplate(obj, model.implicitTemplates)
      ?.surfaces ?? []) {
      if (surface.lod) set.add(surface.lod);
    }
  }
  return [...set];
}

/** Whether two opens name the same source. Both keyed: by key. Otherwise the
 *  sources themselves: urls by value (a list element by element, in order),
 *  Blobs by identity — which a structured-cloned request never repeats, so an
 *  unkeyed Blob is always a new source. */
function sameOpen(
  a: { source: StreamSource; sourceKey?: string },
  b: { source: StreamSource; sourceKey?: string },
): boolean {
  if (a.sourceKey !== undefined && b.sourceKey !== undefined) {
    return a.sourceKey === b.sourceKey;
  }
  return sameSource(a.source, b.source);
}

function sameSource(a: StreamSource, b: StreamSource): boolean {
  if ("url" in a) return "url" in b && a.url === b.url;
  if ("blob" in a) return "blob" in b && a.blob === b.blob;
  const listA: ReadonlyArray<unknown> = "urls" in a ? a.urls : a.blobs;
  const listB: ReadonlyArray<unknown> | null =
    "urls" in a ? ("urls" in b ? b.urls : null) : "blobs" in b ? b.blobs : null;
  return (
    listB !== null &&
    listA.length === listB.length &&
    listA.every((item, i) => item === listB[i])
  );
}

/** A cell's own LoDs plus the source's up-front ones, each label once. */
function unionLods(
  own: string[],
  known: ReadonlyArray<string> | undefined,
): string[] {
  if (!known || known.length === 0) return own;
  return [...new Set([...own, ...known])];
}

/**
 * Installs the streaming worker protocol on `ctx`, reading features through
 * `adapter`. All state lives in this call's closure: one install is one
 * worker.
 */
export interface StreamWorkerOptions {
  /** Overrides {@link WORKER_RETAINED_BYTE_BUDGET} (tests). */
  readonly retainedByteBudget?: number;
  /** The feature store's budget; defaults to `WORKER_FEATURE_BYTE_BUDGET`. */
  readonly featureByteBudget?: number;
}

export function installStreamWorker(
  ctx: StreamWorkerContext,
  adapter: StreamSourceAdapter,
  options: StreamWorkerOptions = {},
): void {
  const retainedByteBudget =
    options.retainedByteBudget ?? WORKER_RETAINED_BYTE_BUDGET;
  /** Set together with `placement` — both exist exactly when a source is open
   *  and admitted (see the `open` handler). */
  let grid: Grid | undefined;
  let placement: CellPlacement | undefined;
  /** The host's surface palette, resolved once from `open` — every cell built
   *  after that bakes it. Defaults to core's palette. */
  let surfaceColors = SURFACE_COLORS_LINEAR;
  let controller: AbortController | null = null;
  /** The admitted source and what its `open` answered, kept so a second
   *  `open` of the SAME source (the registry opens twice: once to learn the
   *  extent, once with the resolved geoid offset) re-establishes placement
   *  and palette without re-reading the source. Unset after a refused or
   *  failed open, so a retry asks the adapter again. */
  let opened:
    | { source: StreamSource; sourceKey?: string; result: OpenedSource }
    | undefined;
  /** Opens run one at a time, in arrival order: an open still reading its
   *  source when the next arrives would otherwise land its result (and the
   *  adapter's state) over the newer one. */
  let openQueue: Promise<void> = Promise.resolve();
  /** Bumped by every `close`. An open captures it on arrival and re-checks it
   *  at both of its suspension points, so a `close` that lands while an open
   *  is queued or still reading its source invalidates it: the late open
   *  installs no grid, no placement and no `opened` source, and posts no
   *  `opened` response for a layer the main thread has already dropped.
   *  `controller` cannot do this job — it is the PROBE/FETCH controller, and
   *  an adapter's `open` never sees it (Codex milestone review, Minor). */
  let closeGeneration = 0;
  /** Whether the adapter holds state from an `open` not yet closed. */
  let adapterOpen = false;
  /** The worker's own cell cache. Counts against the same memory budget as
   *  the main thread's cache; the main thread's `evict` message is what
   *  releases entries here (see the `evict`/`close` handlers below). Without
   *  it, this map would grow without bound as the viewport pans. */
  const cells = new Map<CellKey, CachedCell>();
  /** The decoded features of the cells read so far, by requested cell, so a
   *  later request at a LoD they cover re-bakes rather than reads
   *  (`featureStore.ts`). Cleared with the cell cache. */
  const store = new FeatureStore(
    options.featureByteBudget ?? WORKER_FEATURE_BYTE_BUDGET,
  );
  /** Running sum of `cells`' `retainedBytes`, kept by the helpers below —
   *  every mutation of `cells` goes through one of them, or the total (and
   *  therefore the cap) silently drifts. Map insertion order is the LRU
   *  order: `cacheSet` and `cacheTouch` re-insert, so the oldest entry is
   *  always first. */
  let retainedBytes = 0;

  function cacheSet(key: CellKey, cell: CachedCell): void {
    const previous = cells.get(key);
    if (previous) retainedBytes -= previous.retainedBytes;
    cells.delete(key);
    cells.set(key, cell);
    retainedBytes += cell.retainedBytes;
  }

  function cacheDelete(key: CellKey): void {
    const previous = cells.get(key);
    if (!previous) return;
    retainedBytes -= previous.retainedBytes;
    cells.delete(key);
  }

  function cacheClear(): void {
    cells.clear();
    retainedBytes = 0;
    store.clear();
  }

  /** Moves `key` to the most-recently-used end. */
  function cacheTouch(key: CellKey): void {
    const cell = cells.get(key);
    if (!cell) return;
    cells.delete(key);
    cells.set(key, cell);
  }

  /** Drops least-recently-used entries until the worker is back inside its
   *  own cap, never touching a key of the commit in flight (`keep`) — those
   *  are about to be posted, and the main thread would then hold cells this
   *  side had already forgotten. */
  function cacheTrim(keep: ReadonlySet<CellKey>): void {
    if (retainedBytes <= retainedByteBudget) return;
    for (const key of [...cells.keys()]) {
      if (retainedBytes <= retainedByteBudget) return;
      if (keep.has(key)) continue;
      cacheDelete(key);
    }
  }

  function post(msg: WorkerResponse, transfer: Transferable[] = []): void {
    ctx.postMessage(msg, transfer);
  }

  /** One `open`, run through `openQueue` so opens never overlap. `generation`
   *  is `closeGeneration` as this request ARRIVED: a `close` since then makes
   *  the whole open a no-op. */
  async function handleOpen(
    msg: OpenRequest,
    generation: number,
  ): Promise<void> {
    if (generation !== closeGeneration) return; // closed while queued
    let result: OpenedSource;
    const same = opened !== undefined && sameOpen(opened, msg);
    if (opened && same) {
      // Invariant: the registry never fetches between its two opens, so the
      // cell cache is empty here and keeping it (and the grid) is safe.
      result = opened.result;
    } else {
      // Another source: drop everything of the previous one FIRST, so an
      // open that is refused or throws can never leave a stale grid serving
      // fetches, or stale cells answering `surfaces`.
      controller?.abort();
      grid = undefined;
      placement = undefined;
      cacheClear();
      opened = undefined;
      if (adapterOpen) {
        adapterOpen = false;
        adapter.close();
      }
      adapterOpen = true;
      result = await adapter.open(msg);
      if (generation !== closeGeneration) {
        // Closed while this open was reading. Whatever the adapter installed
        // for it must go with it, or the next open sees a source nobody
        // asked for.
        adapterOpen = false;
        adapter.close();
        return;
      }
    }
    if (generation !== closeGeneration) return;
    const { header, admission } = result;
    // An admitted source guarantees an index space: a metric EPSG, or — for a
    // geographic one — a bucket frame descriptor. `epsg: null` WITH a frame is
    // the positive contract for the second kind; `epsg: null` with no frame is
    // no contract at all and is not placed.
    if (!admission && header.extent && (header.epsg !== null || header.frame)) {
      opened = {
        source: msg.source,
        ...(msg.sourceKey !== undefined ? { sourceKey: msg.sourceKey } : {}),
        result,
      };
      // A new source always gets its own grid; the same source keeps its.
      grid = same && grid ? grid : makeGrid(header.extent);
      // The plugin resolved the geoid undulation (or the caller's override)
      // BEFORE sending `open`, precisely so the worker can bake every cell
      // in the right frame from the first fetch — the worker never samples
      // it itself and never needs network access. See Global Constraints
      // -> Vertical datum.
      const heightOffset = msg.heightOffset ?? 0;
      if (header.epsg !== null) {
        const epsg = header.epsg;
        // Registers RD New and friends; built-in codes are a no-op. Without it
        // proj4 cannot construct the converter below at all.
        ensureProjDef(epsg);
        const converter = proj4(`EPSG:${epsg}`, "WGS84") as {
          forward(coords: [number, number]): [number, number];
        };
        placement = {
          kind: "projected",
          epsg,
          heightOffset,
          toLngLat: (coords) => converter.forward(coords),
        };
      } else {
        // Arithmetic, and the SAME arithmetic every other user of this frame
        // performs — the family index, the tile grid, the camera footprint and
        // the main thread's own `cellFrame`.
        const bucket = localMetricFrameFromDescriptor(header.frame!);
        placement = {
          kind: "bucket",
          frame: header.frame!,
          heightOffset,
          toLngLat: ([x, y]) => bucket.toLngLat(x, y),
          toMetric: (lng, lat) => bucket.toMetric(lng, lat),
        };
      }
    }
    surfaceColors = resolveSurfaceColorsLinear(msg.surfaceColors);
    post({ type: "opened", id: msg.id, header, admission });
  }

  ctx.onmessage = async (ev: MessageEvent<WorkerRequest>) => {
    const msg = ev.data;
    /** THIS request's controller (probe/fetch only). The outer catch judges
     *  `aborted` by it: `controller` may already belong to a newer request,
     *  whose signal says nothing about why this one failed. */
    let own: AbortController | null = null;
    try {
      if (msg.type === "open") {
        const generation = closeGeneration;
        const run = openQueue.then(() => handleOpen(msg, generation));
        openQueue = run.catch(() => undefined);
        await run;
        return;
      }

      if (msg.type === "probe") {
        controller?.abort();
        own = new AbortController();
        controller = own;
        const count = await adapter.probe(msg.bbox, own.signal);
        post({ type: "probed", id: msg.id, count });
        return;
      }

      if (msg.type === "fetch") {
        if (!grid || !placement) throw new Error("no file open");
        const theGrid = grid;
        const place = placement;
        const knownLods = opened?.result.header.lods;
        controller?.abort();
        const my = new AbortController();
        own = my;
        controller = my;

        // Every key this call touches in the worker's OWN cache, paired with
        // whatever was cached at that key BEFORE this call touched it (or
        // `undefined` for a genuinely new key) — so it can be rolled back if
        // the request doesn't finish cleanly (aborted mid-loop, or an
        // exception partway through). Without this, a cell already
        // `cells.set()`'d and posted before the failure stays cached in the
        // worker forever — the main thread never adopts it (a failed/aborted
        // fetch never reaches `commitNormal`/`commitSwap`), so it can never
        // be reached by a main-thread `evict` either (B3, 2026-07-28 final
        // review).
        //
        // Recording the PRIOR value (not just the key) matters when this call
        // is a same-key REFETCH of a cell that was already resident from an
        // earlier, successfully-adopted fetch: a plain `cells.delete(key)`
        // rollback would destroy that still-good prior value along with the
        // failed attempt, leaving the worker's cache diverged from what the
        // main thread still believes is resident (a second, later regression
        // on top of the original B3 fix, 2026-07-28 final review).
        const touchedKeys: {
          key: CellKey;
          previous: CachedCell | undefined;
        }[] = [];
        const rollbackTouchedKeys = (): void => {
          for (const { key, previous } of touchedKeys) {
            if (previous) cacheSet(key, previous);
            else cacheDelete(key);
          }
        };

        if (msg.cells.length === 0) {
          post({ type: "done", id: msg.id }); // nothing requested
          return;
        }
        // What a read at `msg.lod` holds, and whether that is all a held
        // read can answer (`StreamSourceAdapter.heldCeiling`).
        const exact = adapter.heldCeiling === undefined;
        const ceiling = adapter.heldCeiling
          ? adapter.heldCeiling(msg.lod)
          : msg.lod;
        const ownership = adapter.ownership ?? "object";
        // Cells the store answers — from their own reads, a coarser cell's
        // or their children's — are baked from what was read before; only
        // the others are read.
        const held = new Map<CellKey, readonly CityModel[]>();
        const used = new Set<CellKey>();
        const splits = new Map<CellKey, Map<CellKey, CityModel[]>>();
        for (const key of msg.cells) {
          const models = answerCell(
            store,
            theGrid,
            key,
            msg.lod,
            ownership,
            used,
            splits,
          );
          if (models) held.set(key, models);
        }
        const toRead = msg.cells.filter((key) => !held.has(key));
        // Query the cells to read WHOLE, not the view: a cell's objects
        // are owned by bbox centre, so a view that reaches only part of a
        // boundary cell would otherwise bake that cell with the objects in
        // its other part missing — and the cell, once resident, is never
        // refetched to fill them in. `msg.bbox` stays a diagnostic.
        const queryBBox = unionOfCellBounds(theGrid, toRead);

        try {
          // Decode in chunks, yielding so a superseded fetch can be
          // cancelled.
          const models: CityModel[] = [];
          let sinceYield = 0;
          const read = queryBBox
            ? adapter.select(queryBBox, { lod: msg.lod, signal: my.signal })
            : [];
          for await (const model of read) {
            if (my.signal.aborted) {
              post({
                type: "error",
                id: msg.id,
                message: "aborted",
                aborted: true,
              });
              return;
            }
            models.push(model);
            if (++sinceYield >= 64) {
              sinceYield = 0;
              await new Promise((r) => setTimeout(r, 0));
            }
          }

          // A read may also stop early, without an error, once its signal
          // is aborted — and an `open` of another source aborts it — so
          // nothing it returned is filed as all the cells hold.
          if (my.signal.aborted) {
            post({
              type: "error",
              id: msg.id,
              message: "aborted",
              aborted: true,
            });
            return;
          }
          const resident = new Set(msg.cells);
          const owned = ownedModels(models, theGrid, msg.level, ownership);
          // File the read, complete, under the cells it was made for — and
          // only those: a feature owned by a cell nobody asked for came back
          // because it crosses the query, which is not all that cell owns.
          // An empty cell is held as empty.
          for (const key of toRead) {
            const cellModels = owned.get(key) ?? [];
            store.set(key, cellModels, ceiling, exact);
            held.set(key, cellModels);
          }
          // Never drop what this request is baked from.
          store.trim(new Set([...resident, ...used]));
          // Built once per fetch, AFTER the traversal so this fetch's own
          // features are in it: the tables a material theme reads its diffuse
          // colours from, and the theme list the main thread learns from.
          const builtAppearance = adapter.appearance();
          const appearanceThemes = appearanceThemesSeen(builtAppearance);
          for (const key of msg.cells) {
            // Everything `key` owns, merged into the one model a read of it
            // would have bucketed.
            const heldModel = bucketFeatures(
              held.get(key) ?? [],
              theGrid,
              msg.level,
              new Set(),
              ownership,
            ).get(key);
            if (!heldModel) continue;
            // The cell as a read at THIS request's LoD would have returned
            // it: everything below — records, LoD list, retained bytes, the
            // cached model a `surfaces` reply reads — sees this view.
            const cellModelBare = exact
              ? heldModel
              : lodView(heldModel, ceiling);
            if (my.signal.aborted) {
              // A newer fetch/probe/cancel superseded this one mid-loop: any
              // cells already touched THIS call are for an incomplete result
              // the main thread will never commit, so they must not linger
              // here either. Also posts a terminal response — this loop used
              // to `return` silently on abort, which left the `sendStreaming`
              // call awaiting THIS request's id pending forever on the main
              // thread (workerClient.ts's `streaming` map never got a 'done'
              // or 'error' to resolve on).
              rollbackTouchedKeys();
              post({
                type: "error",
                id: msg.id,
                message: "aborted",
                aborted: true,
              });
              return;
            }
            const bareModel: CityModel = builtAppearance
              ? { ...cellModelBare, appearance: builtAppearance }
              : cellModelBare;
            const cellLods = distinctLods(bareModel);
            const origin = cellCentre(theGrid, key, 0);
            // The cell's own ENU frame: its centre's geodetic position, raised
            // by the vertical datum offset. Built the same way on both sides —
            // same function, same arguments as `cellMeshes.cellFrame()` on the
            // main thread (Task C8) — so cell placement and cell vertices
            // cannot disagree.
            const [cellLng, cellLat] = place.toLngLat([origin[0], origin[1]]);
            const frame = makeEnuFrame(cellLng, cellLat, place.heightOffset);
            // A GEOGRAPHIC source is placed BEFORE triangulation: its rings are
            // already geodetic, so `lon/lat/h -> ECEF -> this frame` is
            // arithmetic, and doing it first means normals and edge creases are
            // computed where they are drawn. The boxes the cell REPORTS are
            // kept aside first: they travel in bucket space, the one frame the
            // main thread can merge and fit across cells, while the geometry
            // (and the metrics computed from it) belong in the cell's frame.
            const reportBBoxes =
              place.kind === "bucket"
                ? bucketBBoxesOf(bareModel, place.toMetric)
                : undefined;
            const cellModel =
              place.kind === "bucket"
                ? toCellEnu(
                    bareModel,
                    frame,
                    place.heightOffset,
                    // The winding reference, taken BEFORE the conversion for the
                    // same reason the reported boxes are: it is the file's own
                    // row extent, which the rings that survived the LoD filter
                    // no longer describe.
                    geodeticExtentsOf(bareModel, place.toLngLat),
                  )
                : bareModel;
            const a = buildCityMeshArrays(
              cellModel,
              key,
              // Already ENU metres about the frame origin for a bucket source,
              // so there is nothing to subtract; source-CRS deltas from the
              // cell centre otherwise.
              place.kind === "bucket" ? [0, 0, 0] : origin,
              adapter.bakeLod(msg.lod, cellLods),
              // Every object: the main thread hides types by flag.
              null,
              msg.appearance ?? null,
              surfaceColors,
              null,
              // A projected source is placed vertex by vertex in the cell's
              // OWN frame: source-CRS deltas are off by the projection's scale
              // factor and grid convergence, which is metres and a fraction of
              // a degree of bearing at cell scale. One placer per bake: the
              // decoded vertices are new objects on every fetch.
              place.kind === "projected"
                ? createVertexPlacer({
                    epsg: place.epsg,
                    frame,
                    heightOffset: place.heightOffset,
                  })
                : null,
              msg.templateStyle ?? "surface",
            );
            const ruleColors = styleColors(
              msg,
              cellModel,
              a.slotObjects,
              a.slotSurfaces,
              a.objectKeys,
              a.slotColors,
              a.instanced ?? null,
            );
            // Build the payload explicitly. Do NOT spread `a`: CityMeshArrays
            // has `slotColors`, CellGeometry has `baseColors`, and a spread
            // would emit both.
            const geometry: CellGeometry = {
              positions: a.positions,
              normals: a.normals,
              indices: a.indices,
              slots: a.slots,
              slotObjects: a.slotObjects,
              slotSurfaces: a.slotSurfaces,
              slotTextures: a.slotTextures,
              baseColors: a.slotColors,
              ruleColors,
              objectKeys: a.objectKeys,
              objectTypes: a.objectTypes,
              triangleCount: a.triangleCount,
              instanced: a.instanced ?? null,
              ...(a.templateStyle ? { templateStyle: a.templateStyle } : {}),
              uvs: a.uvs ?? null,
              textureGroups: a.textureGroups ?? null,
              textures: cellTextures(a.textureGroups, builtAppearance),
            };
            const { records, surfaceAttrKeys } = toObjectRecords(
              cellModel,
              reportBBoxes,
            );

            // Record this cell in the worker cache BEFORE transferring: the
            // arrays below are detached the instant `post()`'s postMessage
            // call returns, so `.slice()` copies must be taken first.
            // `cellModel` itself is never transferred (it holds no
            // ArrayBuffers), so it can be cached by reference. Capture
            // whatever was at this key BEFORE overwriting it — a same-key
            // refetch of an already-resident cell must roll back to THIS, not
            // to nothing, if the call fails later.
            const previous = cells.get(key);
            const slotObjects = a.slotObjects.slice();
            const slotSurfaces = a.slotSurfaces.slice();
            const colors = a.slotColors.slice();
            const instances = instanceStyleCopies(a.instanced);
            const retained = estimateRetainedBytes(
              cellModel,
              slotObjects,
              slotSurfaces,
              colors,
              a.objectKeys,
              instances,
            );
            cacheSet(key, {
              model: cellModel,
              slotObjects,
              slotSurfaces,
              objectKeys: a.objectKeys,
              colors,
              instances,
              retainedBytes: retained,
            });
            touchedKeys.push({ key, previous });
            // Backstop only, and never at the expense of THIS commit: the
            // main thread's evict is what normally frees entries here.
            cacheTrim(resident);

            post(
              {
                type: "cell",
                id: msg.id,
                key,
                geometry,
                objects: records,
                surfaceAttrKeys,
                // Every distinct LoD label observed in this cell's RAW model,
                // independent of `msg.lod`'s filter — what
                // `useTileStreaming.ts` folds into the layer's auto-LoD
                // ladder (`levelPolicy.ts`'s `buildLadder`). Previously
                // always `[]`, which left the ladder permanently empty and
                // auto mode permanently selecting "all LoDs" (B1, 2026-07-28
                // final review).
                // ...plus the source's up-front LoDs, when its format knows
                // them, so the ladder is complete before every cell is seen.
                lodsSeen: unionLods(cellLods, knownLods),
                // What the record bboxes are in, and what the main thread
                // rebuilds this cell's ENU placement from.
                frame: place.kind === "bucket" ? place.frame : null,
                appearanceThemes,
                // What this cell costs the WORKER, which is not what its
                // transferred arrays cost: the main thread adds it to the
                // geometry bytes it meters, so a cell that bakes nothing
                // still consumes residency budget.
                retainedBytes: retained,
              },
              cellTransferList(geometry),
            );
          }
          post({ type: "done", id: msg.id });
        } catch (e) {
          rollbackTouchedKeys();
          throw e; // the outer catch below posts the 'error' response.
        }
        return;
      }

      if (msg.type === "recolor") {
        for (const key of msg.cells) {
          const cached = cells.get(key);
          // A recolor request can race a viewport move (or this worker's own
          // retained-byte trim): the main thread may ask to recolor a key
          // this worker no longer holds. Skip rather than error.
          if (!cached) continue;
          cacheTouch(key);
          // buildSlotRuleColors returns null when no rule matched
          // anything (or rulesEnabled is false); ruleColors on the wire is
          // non-nullable, so fall back to a fresh copy of the cached base
          // colors — same "ruleColors ?? baseColors" convention the
          // non-streaming path uses (see highlightMesh.ts). Always a *copy*:
          // transferring the cache's own buffer would detach it out from
          // under this cache entry.
          const ruleColors =
            styleColors(
              msg,
              cached.model,
              cached.slotObjects,
              cached.slotSurfaces,
              cached.objectKeys,
              cached.colors,
              cached.instances,
            ) ?? cached.colors.slice();
          post({ type: "recolored", id: msg.id, key, ruleColors }, [
            ruleColors.buffer,
          ]);
        }
        post({ type: "done", id: msg.id });
        return;
      }

      if (msg.type === "surfaces") {
        for (const [key, cached] of cells) {
          const obj = cached.model.objects[msg.objectId];
          if (obj) {
            // `cacheTouch` re-inserts (delete + set) DURING this iteration,
            // which is only safe because the loop returns immediately below.
            cacheTouch(key);
            post({
              type: "surfaceData",
              id: msg.id,
              objectId: msg.objectId,
              // Every surface, the placed template's after the object's own.
              surfaces: objectSurfaces(
                obj,
                cached.model.implicitTemplates,
              ) as unknown[],
              // WHICH SPACE those rings are in. A bucket-placed cell was baked
              // in its own ENU frame before triangulation, so its cached rings
              // are local metres; say where zero is, rebuilt exactly as the
              // bake did. A projected cell's rings are still source-CRS.
              frame:
                grid && placement?.kind === "bucket"
                  ? cellEnuDescriptor(grid, key, placement)
                  : null,
            });
            return;
          }
        }
        post({
          type: "error",
          id: msg.id,
          message: `object not resident in any cached cell: ${msg.objectId}`,
          code: "not-found",
          aborted: false,
        });
        return;
      }

      if (msg.type === "evict") {
        for (const key of msg.cells) cacheDelete(key);
        return;
      }

      if (msg.type === "cancel") {
        controller?.abort();
        return;
      }
      if (msg.type === "close") {
        controller?.abort();
        closeGeneration++;
        adapterOpen = false;
        opened = undefined;
        adapter.close();
        grid = undefined;
        placement = undefined;
        cacheClear();
        return;
      }
    } catch (e) {
      // An adapter's machine-readable refusal (CityParquet's read budget:
      // `code: "budget"`) reaches the main thread with the message.
      const tagged: unknown =
        e instanceof Error ? (e as Error & { code?: unknown }).code : undefined;
      const code = typeof tagged === "string" ? tagged : undefined;
      post({
        type: "error",
        id: msg.id,
        message: e instanceof Error ? e.message : String(e),
        ...(code !== undefined ? { code } : {}),
        aborted: own?.signal.aborted ?? false,
      });
    }
  };
}
