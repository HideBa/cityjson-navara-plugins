/**
 * One streaming layer: the resident-cell payload, and the handle that owns it.
 *
 * `StreamLayerHandle` is the pre-migration driver
 * (`src/features/streaming/useTileStreaming.ts`'s `commitStreamingLayer`) with
 * every store lookup replaced by its own state. What used to be
 * `useStreamStore` writes — status, ladder, version — are events, so a UI can
 * subscribe without a commit ever touching a global store.
 *
 * Engine-free by construction (Task B1's `NODE_IMPORT_SAFE = false` verdict):
 * the mesh factory is INJECTED (`meshFactory`), so this module never imports
 * `addCityMeshArrays` and therefore never reaches `@navaramap/*`. Task C11's
 * plugin supplies the real factory, built on `entryToArrays`.
 */
import {
  toplevelCityObjectType,
  type AppearanceTheme,
  type TemplateStyle,
  type BBox3,
  type EnuFrame,
  type PickingIndex,
  type Rule,
  type Surface,
} from "@cityjson/navara-core";
// `@cityjson/navara-cityjson`'s barrel is engine-free and Node-importable (its
// own doc comment; the `@navaramap/*` modules live behind the separate
// `/plugin` entry point), so this does not break the engine-binding rule.
import { DEFAULT_THEME_STYLE } from "@cityjson/navara-cityjson";
import type {
  EcefRay,
  GeodeticBounds,
  PickedFeatureLike,
  RaycastHit,
  ScreenPoint,
  Selection,
  ThemeStyle,
} from "@cityjson/navara-cityjson";
import {
  emptyCellGeometry,
  type CellGeometry,
  type CellEnuFrameDescriptor,
  type ResidentObjectRecord,
} from "./workerProtocol";
import type { WorkerResponse } from "./workerProtocol";
import type { WorkerClient } from "./workerClient";
import type { CellCache } from "./cellCache";
import type { CellKey, Grid } from "./tileGrid";
import type { StreamHeader } from "./streamSourceAdapter";
import type { CommitView } from "./throttleGates";
import { toRay, type PickRaySource } from "./navaraRays";
import {
  viewportFootprint,
  type Footprint,
  type Ray,
} from "./viewportFootprint";
import { queryRegionFrom, type QueryRegion } from "./queryRegion";
import { createResidentModelMemo, type ResidentModel } from "./residentModel";
import { buildLadder, type LodSelection } from "./levelPolicy";
import { COMMIT_FETCH_TIMEOUT_MS } from "./constants";
import {
  appearanceEquals,
  cellStatsFromGeometry,
  commitNormal,
  commitSwap,
  hiddenTypesEqual,
  ladderEquals,
  lodToWireLabel,
  planCommit,
  type FetchedCell,
} from "./commitPlanner";
import type { LayerTextures } from "./layerTextures";
import {
  syncCellMeshes,
  type CellMesh,
  type CellMeshFactory,
} from "./cellMeshes";

/**
 * What the main-thread cache holds per resident cell. Mirrors the worker's
 * `'cell'` response payload (see workerProtocol.ts) minus the envelope
 * fields (`type`/`id`/`key` — `key` is the cache's own map key, not part of
 * the value). This is what the scene layer builds `CellSceneState`
 * (mesh/pickingIndex/baseColors/ruleColors) from, and what the inspector/
 * table read object attributes from without re-fetching.
 */
export interface CellEntry {
  readonly geometry: CellGeometry;
  readonly objects: ReadonlyArray<ResidentObjectRecord>;
  readonly surfaceAttrKeys: ReadonlyArray<string>;
  readonly lodsSeen: ReadonlyArray<string>;
  /** The layer's `rulesEnabled`/`rules` at the moment THIS cell's fetch was
   *  dispatched (`commitStreamingLayer`) — exactly what `geometry.ruleColors`
   *  was computed from. A fetch can still be in flight when the user edits a
   *  rule; if it lands afterwards, the layer's CURRENT rules (by the time the
   *  scene installs this entry) may already differ from these. Comparing the
   *  two is how the scene's cell sync detects a newly-installed cell carrying
   *  stale colors and asks for an immediate recolor — otherwise nothing would
   *  ever revisit it: the "rules changed" effect only recolors cells that were
   *  ALREADY resident at the moment it ran, and a cell arriving later never
   *  triggers it again on its own (B2, 2026-07-28 final review). */
  readonly builtWithRulesEnabled: boolean;
  readonly builtWithRules: ReadonlyArray<Rule>;
  /** The colour expression of the same moment, `null` for none. */
  readonly builtWithExpression: unknown;
}

export function emptyCellEntry(
  rulesEnabled: boolean,
  rules: ReadonlyArray<Rule>,
  expression: unknown = null,
): CellEntry {
  return {
    geometry: emptyCellGeometry(),
    objects: [],
    surfaceAttrKeys: [],
    lodsSeen: [],
    builtWithRulesEnabled: rulesEnabled,
    builtWithRules: rules,
    builtWithExpression: expression,
  };
}

// ---------------------------------------------------------------------
// The layer handle.
// ---------------------------------------------------------------------

export type StreamStatus =
  | "idle"
  | "probing"
  | "fetching"
  | "too-far"
  | "error";

/**
 * One object's rings, and the space they are measured in — the result of
 * {@link StreamLayerHandle.fetchSurfaces}.
 *
 * The space is a property of the CELL, not of the layer, which is why it
 * travels with the geometry: a geographic source's rings are the owning cell's
 * ENU metres (`frame` names that origin), a projected source's are still its
 * source CRS (`frame` is `null`). See `CellEnuFrameDescriptor`.
 */
export interface ObjectSurfaces {
  readonly surfaces: ReadonlyArray<Surface>;
  readonly frame: CellEnuFrameDescriptor | null;
}

/** The too-far message for a fetch the worker refused with `code: "budget"`
 *  (the objects in view exceed what one read may pull at once). */
export const READ_BUDGET_TOO_FAR_MESSAGE =
  "Zoom in — too many objects in view to load at once";

/** Every subscribe method returns its own unsubscribe. */
export interface StreamLayerEvents {
  onStatus(
    cb: (status: StreamStatus, message: string | null) => void,
  ): () => void;
  onCommit(cb: (version: number) => void): () => void;
  onLadder(cb: (ladder: ReadonlyArray<string>) => void): () => void;
  /**
   * Fires with the first-level object types this layer has ever streamed,
   * sorted, whenever that set GROWS. The mirror of {@link onLadder}, and for
   * the same reason: a streaming layer's vocabulary is discovered cell by
   * cell, so a UI offering per-type toggles has nothing to list at open time
   * and would otherwise never learn.
   */
  onTypes(cb: (types: ReadonlyArray<string>) => void): () => void;
  /** The appearance themes seen so far, learned cell by cell like the LoD
   *  ladder — texture themes first, then material themes. */
  onAppearanceThemes(
    cb: (themes: ReadonlyArray<AppearanceTheme>) => void,
  ): () => void;
  /** Fires once, the first time a cell arrives carrying instanced templates:
   *  from then on the layer's template style changes how it draws. */
  onInstancedTemplates(cb: () => void): () => void;
  /**
   * Fires with the region a commit is about to FETCH, and with `null` when the
   * layer is deleted. Returns its own unsubscribe.
   *
   * Separate from {@link onCommit}, deliberately, even though a diagnostic
   * overlay could almost be driven off that one. `onCommit` fires only when
   * the resident set actually CHANGED (`fetched.size > 0 || evicted.length >
   * 0`), so a settle whose cover was already resident — every small camera
   * nudge inside one cell — issues a real query and emits no commit; an
   * overlay keyed off `onCommit` would sit on the previous viewport's box and
   * look broken. This event fires once per dispatched fetch, which is exactly
   * what "the area the last query asked for" means.
   */
  onQueryRegion(cb: (region: QueryRegion | null) => void): () => void;
}

export interface StreamLayerHandleOptions {
  readonly id: string;
  readonly client: WorkerClient;
  readonly grid: Grid;
  readonly header: StreamHeader;
  readonly cache: CellCache<CellEntry>;
  /** The layer's own ENU frame. Its z = 0 plane is the footprint's ground
   *  plane, and it is the anchor `fitLayer` flies to. */
  readonly frame: EnuFrame;
  /** Geodetic -> source CRS. `null` for an unprojectable point, which
   *  `viewportFootprint` turns into "no usable footprint". */
  readonly toSourceXY: (
    lng: number,
    lat: number,
  ) => readonly [number, number] | null;
  readonly toLngLat: (x: number, y: number) => readonly [number, number];
  /** Vertical-datum offset already applied by the worker (Task C5 Step 4b).
   *  Each cell's ENU frame must be rebuilt with the same value or every cell
   *  floats/sinks by it. */
  readonly heightOffsetM: number;
  /** Injected: builds one mesh per resident cell. Keeps this module free of
   *  @navaramap/* — Task C11's plugin supplies the real implementation. */
  readonly meshFactory: CellMeshFactory;
  /** The layer's image cache + definitions (`layerTextures.ts`). The handle
   *  fills the definitions from cell messages, repaints cells as images land,
   *  and disposes the cache on delete. The mesh factory shares the cache. */
  readonly textures?: LayerTextures;
  /** Injected: screen point -> ECEF ray, for `resolvePick` (Tasks C4/C10b). */
  readonly pickRays: PickRaySource | null;
  /**
   * "A commit is owed, and no camera event is going to arrive." Supplied by
   * the driver (Task C13) because this handle deliberately does not own the
   * camera, so it cannot fetch its own rays.
   *
   * Two callers, both of them state changes the camera knows nothing about:
   *
   * - {@link StreamLayerHandle.setLod}, because a LoD change must refetch
   *   even for a viewport that has not moved — hysteresis would otherwise skip
   *   the commit and leave the old LoD resident indefinitely (B1);
   * - {@link StreamLayerHandle.setCameraSync} when sync is switched back
   *   ON, because the layer ignored every settle while it was off and is
   *   therefore resident on some older viewport (and possibly some older LoD).
   */
  readonly onCommitNeeded?: () => void;
}

type Listener<T extends unknown[]> = (...args: T) => void;

/** Notifies a snapshot of the set, so a handler that unsubscribes (or
 *  subscribes) while being called cannot corrupt the iteration. */
function emit<T extends unknown[]>(
  listeners: ReadonlySet<Listener<T>>,
  ...args: T
): void {
  for (const cb of [...listeners]) cb(...args);
}

function subscribe<T extends unknown[]>(
  listeners: Set<Listener<T>>,
  cb: Listener<T>,
): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

/**
 * One camera-driven streamed layer.
 *
 * `commit(rays)` is the whole pipeline: footprint -> probe -> level/LoD ->
 * fetch -> cache commit -> mesh sync. It is driven by `settleController`
 * (Task C7) on `moveend`, never per frame; `abortInFlight()` is what that
 * controller calls on the first event of a gesture.
 *
 * Everything else is the parity surface:
 * `setRules`/`setLod` drive what the next commit fetches and how it is
 * coloured, `setHiddenTypes`/`setVisible` what the resident cells show, and
 * `setHighlight`/`resolvePick`/`getBoundsGeodetic`/`triangleCount` make the
 * layer a full participant in the app's picking, highlighting, fit and
 * triangle readout — the four members `InteractionHandle` (Task C13) shares
 * with a static `CityModelHandle`. Only STYLING differs between the two:
 * rules are baked in the worker here, never evaluated on the main thread
 * (shared contract -> Streaming styling).
 */
export class StreamLayerHandle implements StreamLayerEvents {
  readonly id: string;
  readonly grid: Grid;
  readonly header: StreamHeader;
  readonly frame: EnuFrame;

  private readonly options: StreamLayerHandleOptions;
  private readonly cache: CellCache<CellEntry>;
  /** Mesh mirror of `cache`, keyed identically. Owned here (not by
   *  `syncCellMeshes`, which mutates it in place) so it survives commits. */
  private readonly cells = new Map<CellKey, CellMesh>();

  private _level: number | null = null;
  private _ladder: ReadonlyArray<string> = [];
  /** Every first-level type ever observed in a committed cell, sorted — see
   *  {@link StreamLayerEvents.onTypes}. Monotonic: an evicted cell does not
   *  take its types out of the list a UI is offering toggles for. */
  private _typesSeen: ReadonlyArray<string> = [];
  private _version = 0;
  private _status: StreamStatus = "idle";
  private _message: string | null = null;
  private _lastCommit: CommitView | null = null;
  /** The region the last DISPATCHED fetch asked for — see
   *  {@link StreamLayerEvents.onQueryRegion}. */
  private _lastQueryRegion: QueryRegion | null = null;
  /** "The LoD the currently resident cells were fetched under" — the driver's
   *  own bookkeeping for `planCommit`'s `lodChanged`, not published state. */
  private _lastLod: LodSelection | null = null;
  /** "The hidden-type list the currently resident cells were fetched under" —
   *  the same bookkeeping `_lastLod` is, and read by `planCommit` for the same
   *  reason: a change invalidates cells that are still resident under their
   *  old keys. */
  /** The theme the resident cells were baked under; `undefined` until the
   *  first commit lands (`null` is a real value — see `PlanCommitInput`). */
  private _lastAppearance: AppearanceTheme | null | undefined = undefined;
  private _appearance: AppearanceTheme | null = null;
  private _appearanceThemes: ReadonlyArray<AppearanceTheme> = [];
  /** How the resident cells styled their instances; `undefined` until the
   *  first commit lands. */
  private _lastTemplateStyle: TemplateStyle | undefined = undefined;
  private _templateStyle: TemplateStyle = "surface";
  /** Whether any cell has arrived with instanced templates. */
  private _instancedTemplates = false;
  private readonly unsubscribeTextures: (() => void) | null;

  private _visible = true;
  /** Whether this layer follows the camera at all — see
   *  {@link StreamLayerHandle.setCameraSync}. */
  private _cameraSync = true;
  private _rules: ReadonlyArray<Rule> = [];
  private _rulesEnabled = false;
  /** A colour expression that replaces the rules; `null` for none. */
  private _expression: unknown = null;
  private _lodMode: "auto" | "manual" = "auto";
  private _selectedLod: string | null = null;
  /** Sorted and deduped by {@link StreamLayerHandle.setHiddenTypes}. */
  private _hiddenTypes: ReadonlyArray<string> = [];
  /** Held for the same reason the highlight is: cells arrive asynchronously,
   *  so a cell that lands under an active theme has to be able to find out
   *  what it should look like. */
  private _themeStyle: ThemeStyle = DEFAULT_THEME_STYLE;

  /** Highlight state, held rather than fire-and-forget: cells arrive
   *  asynchronously, so a cell that lands while an object is selected has to
   *  be able to look up what to paint. Already filtered to this layer. */
  private _selections: ReadonlyArray<Selection> = [];
  private _hovered: Selection | null = null;

  /** Set by {@link delete}. Every await in `commit` re-checks it, so a fetch
   *  that resolves after the layer was removed can never admit cells into a
   *  cache nobody owns, build meshes into a view it was detached from, or
   *  report an error for a layer that no longer exists (the old driver's
   *  `if (!latest) return` / catch guard, useTileStreaming.ts). */
  private _deleted = false;
  /** One console warning per layer, however many unresolvable engine picks
   *  arrive (see {@link warnUnresolvablePick}). */
  private warnedUnresolvablePick = false;

  private readonly residentModel = createResidentModelMemo();

  private readonly statusListeners = new Set<
    Listener<[StreamStatus, string | null]>
  >();
  private readonly commitListeners = new Set<Listener<[number]>>();
  private readonly ladderListeners = new Set<
    Listener<[ReadonlyArray<string>]>
  >();
  private readonly typesListeners = new Set<
    Listener<[ReadonlyArray<string>]>
  >();
  private readonly appearanceListeners = new Set<
    Listener<[ReadonlyArray<AppearanceTheme>]>
  >();
  private readonly queryRegionListeners = new Set<
    Listener<[QueryRegion | null]>
  >();
  private readonly instancedListeners = new Set<Listener<[]>>();

  constructor(options: StreamLayerHandleOptions) {
    this.options = options;
    this.id = options.id;
    this.grid = options.grid;
    this.header = options.header;
    this.frame = options.frame;
    this.cache = options.cache;
    this.unsubscribeTextures =
      options.textures?.cache.subscribe((index) =>
        this.textureChanged(index),
      ) ?? null;
  }

  /** An image landed (or failed): every resident cell drawing it swaps its
   *  map and flags exactly the faces that now show an image. */
  private textureChanged(textureIndex: number): void {
    if (this._deleted) return;
    for (const cell of this.cells.values()) {
      const uses = (cell.sourceEntry.geometry.textures ?? []).some(
        (t) => t.index === textureIndex,
      );
      if (!uses) continue;
      cell.handle.textureChanged(textureIndex);
    }
  }

  get level(): number | null {
    return this._level;
  }
  get ladder(): ReadonlyArray<string> {
    return this._ladder;
  }
  /** Published as state as well as an event, exactly like `ladder`: a type
   *  toggle list mounted after some cells landed must render what has already
   *  been discovered rather than wait for the next commit. */
  get typesSeen(): ReadonlyArray<string> {
    return this._typesSeen;
  }
  get version(): number {
    return this._version;
  }
  /** Last emitted status. Published as state as well as an event so a UI that
   *  mounts after a commit renders the current one instead of a stale "idle". */
  get status(): StreamStatus {
    return this._status;
  }
  get message(): string | null {
    return this._message;
  }

  /**
   * The region the last dispatched fetch queried, or `null` before the first
   * one (and after {@link delete}).
   *
   * Published as STATE as well as an event for the same reason `status` is: a
   * diagnostic overlay switched on mid-session must render the current region
   * immediately rather than stay blank until the user happens to pan.
   */
  lastQueryRegion(): QueryRegion | null {
    return this._lastQueryRegion;
  }

  onStatus(
    cb: (status: StreamStatus, message: string | null) => void,
  ): () => void {
    return subscribe(this.statusListeners, cb);
  }
  onCommit(cb: (version: number) => void): () => void {
    return subscribe(this.commitListeners, cb);
  }
  onLadder(cb: (ladder: ReadonlyArray<string>) => void): () => void {
    return subscribe(this.ladderListeners, cb);
  }
  onTypes(cb: (types: ReadonlyArray<string>) => void): () => void {
    return subscribe(this.typesListeners, cb);
  }
  onAppearanceThemes(
    cb: (themes: ReadonlyArray<AppearanceTheme>) => void,
  ): () => void {
    return subscribe(this.appearanceListeners, cb);
  }
  get appearanceThemes(): ReadonlyArray<AppearanceTheme> {
    return this._appearanceThemes;
  }
  onInstancedTemplates(cb: () => void): () => void {
    return subscribe(this.instancedListeners, cb);
  }
  /** Whether any cell has arrived with instanced templates. */
  get hasInstancedTemplates(): boolean {
    return this._instancedTemplates;
  }
  onQueryRegion(cb: (region: QueryRegion | null) => void): () => void {
    return subscribe(this.queryRegionListeners, cb);
  }

  /**
   * Abandon whatever this layer has in flight: bump the epoch so an
   * already-dispatched response can never be adopted, and tell the worker to
   * stop its range reads. Called by `settleController`'s `onFirstChange` at
   * the START of a gesture — the point of it is that the user is now looking
   * somewhere else, so finishing the old fetch is wasted work.
   *
   * `notify` is genuinely fire-and-forget (`workerClient.ts`): it registers no
   * pending entry, so there is nothing here for a `terminate()`-triggered
   * rejection to leak, and no `catch` is needed.
   *
   * A camera-desynced layer ignores this exactly as it ignores {@link commit}
   * — see {@link setCameraSync} for why "deaf in both directions" is the only
   * coherent reading of "stop following the camera".
   */
  abortInFlight(): void {
    if (!this._cameraSync) return;
    this.options.client.newEpoch();
    this.options.client.notify({ type: "cancel" });
  }

  /**
   * Runs the full footprint -> probe -> level -> fetch/evict/sync pipeline for
   * one settled commit.
   *
   * Bumps its own epoch at the start (in addition to the one `abortInFlight`
   * already bumped when the interaction began). The double bump is deliberate:
   * nothing captures `abortInFlight`'s epoch value, so re-bumping here is the
   * only way this call gets a value that is current as THIS commit starts, and
   * bumping twice is harmless — `isCurrent` only ever compares against "the
   * latest bump", it never counts them.
   *
   * Never rejects. Everything below awaits the `WorkerClient` at least once,
   * and `terminate()` REJECTS every promise it still has in flight rather than
   * leaving it hanging — a real race if the user pans right as a layer is
   * removed. Caught here so that race surfaces as an error status rather than
   * an unhandled rejection.
   */
  async commit(rays: readonly [Ray, Ray, Ray, Ray]): Promise<void> {
    if (this._deleted) return;
    // The single gate for camera-desynced layers: every commit path — a
    // settle, the destination commit of a suppressed programmatic move, the
    // registry's trailing `commitAll()` on attach, a forced one from
    // `onCommitNeeded` — arrives here, so gating it once covers all of them
    // and none can leak a fetch past a layer the user froze. Deliberately
    // BEFORE `newEpoch()`: bumping the epoch would discard a response the
    // freeze decided to let land (see {@link setCameraSync}).
    if (!this._cameraSync) return;
    const client = this.options.client;
    const epoch = client.newEpoch();

    try {
      const footprint = viewportFootprint({
        cornerRays: rays,
        frame: this.frame,
        toSourceXY: this.options.toSourceXY,
      });

      let probeCount: number | null = null;
      if (footprint !== null) {
        this.emitStatus("probing", null);
        const probeResp = await client.send({
          type: "probe",
          bbox: footprint.bbox,
        });
        if (this.isStale(epoch)) return;
        if (probeResp.type !== "probed") {
          this.emitStatus(
            "error",
            probeResp.type === "error"
              ? probeResp.message
              : `unexpected probe response: ${probeResp.type}`,
          );
          return;
        }
        probeCount = probeResp.count;
      }

      // Read once, and used by BOTH the plan (which decides whether this is a
      // swap) and the fetch below, so the two can never disagree about what
      // theme this commit's cells were baked under.
      const appearanceTheme = this._appearance;
      const templateStyle = this._templateStyle;

      const plan = planCommit({
        footprint,
        probeCount,
        grid: this.grid,
        cache: this.cache,
        prevLevel: this._level,
        prevCommit: this._lastCommit,
        prevLod: this._lastLod,
        prevAppearance: this._lastAppearance,
        ladder: this._ladder,
        lodMode: this._lodMode,
        selectedLod: this._selectedLod,
        appearance: appearanceTheme,
        prevTemplateStyle: this._lastTemplateStyle,
        templateStyle,
      });

      if (plan.kind === "too-far") {
        this.emitStatus("too-far", `Zoom in (${plan.reason})`);
        return;
      }
      if (plan.kind === "skip") {
        this.emitStatus("idle", null);
        return;
      }
      // Unreachable: plan.kind is "commit" only when footprint is non-null.
      if (footprint === null) return;

      // Publish the region this commit is about to query, at the ONE point it
      // is decided and from the footprint the `fetch` below actually carries —
      // never a parallel recomputation, which would be free to drift from the
      // region really asked for (that is the whole value of the diagnostic).
      // Before the dispatch rather than after the response, so the overlay
      // shows what is being fetched while it is being fetched.
      this.publishQueryRegion(footprint);

      this.emitStatus("fetching", null);
      const fetched = new Map<CellKey, FetchedCell>();
      /**
       * Tell the worker to drop the cells THIS commit received but never
       * adopted.
       *
       * The worker bakes and posts a commit's cells before it can process a
       * `cancel` — the traversal runs to completion first — so a pan
       * mid-fetch, a refused fetch or a thrown error all leave cells cached
       * there that the main thread then walks away from. Nothing else can
       * ever reach them: the main thread's `evict` only names keys its own
       * cache holds, and this commit put none there (B3's original fix
       * covered only the liveness timeout; Codex milestone review,
       * Important).
       *
       * Only keys the cache does NOT hold: a same-cover refetch (a
       * hidden-type or appearance change) receives keys that an EARLIER
       * commit already made resident, and evicting those would blank cells
       * still on screen and drop the worker's copy of models the main thread
       * still believes it can recolor.
       */
      const evictAbandoned = (): void => {
        if (this._deleted || fetched.size === 0) return;
        const orphans = [...fetched.keys()].filter(
          (key) => !this.cache.has(key),
        );
        if (orphans.length > 0) {
          client.notify({ type: "evict", cells: orphans });
        }
      };
      let fetchError: string | null = null;
      // The worker's machine-readable refusal code, when it gave one. A
      // `"budget"` refusal (CityParquet's read budget) is not a failure of
      // the source: the view simply holds more than one read may pull, so it
      // is reported like the probe's own too-far below.
      let fetchErrorCode: string | undefined;
      // Snapshot of what THIS fetch asks the worker to bake into
      // `geometry.ruleColors`. Read once, so every cell of this commit is
      // stamped identically even if the user edits a rule mid-flight (see
      // `CellEntry`'s doc comment, B2).
      const rules = this._rules;
      const rulesEnabled = this._rulesEnabled;
      const expression = this._expression;

      const fetchPromise = client
        .sendStreaming(
          {
            type: "fetch",
            bbox: footprint.bbox,
            level: plan.level,
            cells: [...plan.toFetch],
            lod: lodToWireLabel(plan.lod),
            rules,
            rulesEnabled,
            ...(expression === null ? {} : { expression }),
            appearance: appearanceTheme,
            templateStyle,
          },
          (msg: WorkerResponse) => {
            if (msg.type === "cell") {
              this.learnAppearance(msg.geometry, msg.appearanceThemes ?? []);
              this.learnInstanced(msg.geometry);
              fetched.set(msg.key, {
                entry: {
                  geometry: msg.geometry,
                  objects: msg.objects,
                  surfaceAttrKeys: msg.surfaceAttrKeys,
                  lodsSeen: msg.lodsSeen,
                  builtWithRulesEnabled: rulesEnabled,
                  builtWithRules: rules,
                  builtWithExpression: expression,
                },
                stats: cellStatsFromGeometry(msg.geometry, msg.retainedBytes),
              });
            } else if (msg.type === "error") {
              fetchError = msg.message;
              fetchErrorCode = msg.code;
            }
          },
        )
        .then(() => "done" as const);

      // NO PERFORMANCE DEADLINE ON THE FETCH — only the liveness bound below.
      //
      // There used to be a performance one: a swap raced against
      // `LEVEL_SWAP_TIMEOUT_MS` (1500 ms), whose failure mode was "cancel the
      // fetch, evict whatever arrived, keep the previous level, report an
      // error". On any host where a full-cover swap took longer than 1.5 s
      // that produced the 2026-08-05 bug report *"FlatCityBuf doesn't load
      // when I move the camera; only when I switch LoD it loads once"* — and
      // once triggered it was permanent, because:
      //
      //  1. A layer's SECOND commit is ALWAYS a swap. The first one runs with
      //     an empty ladder, so `resolveLod` yields `{kind:"all"}` and that is
      //     what gets recorded as `_lastLod`; the ladder is only LEARNED from
      //     the `lodsSeen` of the cells that commit returns. From then on
      //     `resolveLod` yields an exact label, `lodChanged` is true, and
      //     `planCommit` calls it a swap (measured in the browser:
      //     `lod {kind:"exact","1.2"} vs prevLod {kind:"all"}`, ladder
      //     `0|1.2|1.3|2.2`).
      //  2. A full-cover swap fetch need not be a 1.5 s operation. The
      //     measured one was 16 cells / 1077 features of `fixtures/delft.fcb`,
      //     which overran the deadline on the (GPU-less) host it was traced
      //     on.
      //  3. The timeout path returned BEFORE `_lastLod` / `_level` /
      //     `_lastCommit` were updated, so the very next settle recomputed the
      //     identical plan — which was just as slow, and timed out again.
      //     Once the deadline was overrun even once, every camera-driven
      //     commit from then on died on it. Only `onLodChanged` — which
      //     switches to a manual exact LoD and therefore to a cheaper fetch
      //     that can beat the deadline — broke the loop, which is exactly the
      //     "only when I switch LoD" half of the report.
      //
      // Waiting costs nothing that deadline saved: the old level stays on
      // screen for the whole fetch either way (`commitSwap` runs only after it
      // resolves), so "kept the previous level" was visually identical to
      // simply waiting — it just also refused to ever arrive. And cancelling
      // work the user has moved on from is already covered by the mechanism
      // built for it: `abortInFlight()` fires on the first camera event of the
      // next gesture and bumps the epoch, so such a fetch is both cancelled at
      // the worker and unadoptable here (`isStale`).
      //
      // What IS bounded is liveness. A range read that never answers would
      // otherwise leave this promise pending until the layer is deleted, with
      // the status stuck on "fetching" and no error anywhere.
      // `COMMIT_FETCH_TIMEOUT_MS` is deliberately ~3x the slowest healthy
      // commit ever measured, so expiry means a stuck transport rather than
      // large work — see the constant's own note.
      let livenessTimer: ReturnType<typeof setTimeout> | null = null;
      const outcome = await Promise.race([
        fetchPromise,
        new Promise<"timeout">((resolve) => {
          livenessTimer = setTimeout(
            () => resolve("timeout"),
            COMMIT_FETCH_TIMEOUT_MS,
          );
        }),
      ]);
      // The fetch usually wins; clearing keeps the loser's timer from holding
      // the event loop (and a test process) open until it fires.
      if (livenessTimer !== null) clearTimeout(livenessTimer);

      if (this.isStale(epoch)) {
        evictAbandoned();
        return;
      }

      if (outcome === "timeout") {
        client.notify({ type: "cancel" });
        // Whatever DID arrive is abandoned by this commit, so the worker
        // must not keep it either (B3).
        evictAbandoned();
        this.emitStatus(
          "error",
          `Stopped waiting for the streaming fetch after ${Math.round(
            COMMIT_FETCH_TIMEOUT_MS / 1000,
          )} s; the source did not respond. It will be retried on the next camera settle.`,
        );
        // NOTHING is recorded, and that is what makes the retry FRESH rather
        // than a repeat of the livelock above: `_lastLod`, `_level`,
        // `_lastCommit` and the cache are all untouched, so the next
        // `planCommit` sees the same holes (or the same pending swap) it saw
        // before and returns a full `commit` plan again — `shouldRefetch`
        // cannot skip it, because `hasHoles` or `isSwap` is still true. The
        // difference from `LEVEL_SWAP_TIMEOUT_MS` is not the bookkeeping, it
        // is what expiry MEANS: there, healthy work was being cancelled for
        // being slow, so re-running it was doomed by construction; here the
        // transport is stuck, and re-running it is the only thing that can
        // ever succeed.
        return;
      }
      if (fetchError !== null) {
        evictAbandoned();
        if (fetchErrorCode === "budget") {
          this.emitStatus("too-far", READ_BUDGET_TOO_FAR_MESSAGE);
        } else {
          this.emitStatus("error", fetchError);
        }
        return;
      }

      // Every key this commit asked for that did NOT come back as a 'cell'
      // message was genuinely queried and found empty — the worker only emits
      // 'cell' for a POPULATED bucket (fcb.worker.ts). Backfilling a
      // zero-triangle entry is what makes it count as RESIDENT from now on;
      // without it, an empty cell is indistinguishable from "never fetched",
      // so `planCommit`'s `missing` filter treats it as a hole forever —
      // bypassing hysteresis and re-running full selection/decode on every
      // settle for any viewport with even one sparse cell (B5).
      for (const key of plan.toFetch) {
        if (!fetched.has(key)) {
          fetched.set(key, {
            entry: emptyCellEntry(rulesEnabled, rules, expression),
            stats: { triangles: 0, bytes: 0 },
          });
        }
      }

      // Fold this commit's observed LoD labels into the persisted ladder
      // (B1). A UNION with the existing ladder (not a replacement) makes it a
      // monotonically growing record of every label ever seen for this layer,
      // never shrinking as cells are evicted.
      const observedLods: string[] = [];
      // Discovery of the type vocabulary rides the same fold, and is
      // monotonic for the same reason the ladder is. Read from the UNFILTERED
      // `objects` records (the worker never filters those), so a type stays
      // listed — and therefore re-showable — while it is hidden.
      const observedTypes: string[] = [];
      for (const { entry } of fetched.values()) {
        observedLods.push(...entry.lodsSeen);
        for (const o of entry.objects) {
          observedTypes.push(toplevelCityObjectType(o.objectType));
        }
      }
      if (observedLods.length > 0) {
        const newLadder = buildLadder([...this._ladder, ...observedLods]);
        if (!ladderEquals(newLadder, this._ladder)) {
          this._ladder = newLadder;
          emit(this.ladderListeners, newLadder);
        }
      }
      if (observedTypes.length > 0) {
        const newTypes = [
          ...new Set([...this._typesSeen, ...observedTypes]),
        ].sort();
        if (!hiddenTypesEqual(newTypes, this._typesSeen)) {
          this._typesSeen = newTypes;
          emit(this.typesListeners, newTypes);
        }
      }

      const evicted = plan.isSwap
        ? commitSwap(this.cache, plan.desired, fetched)
        : commitNormal(this.cache, plan.desired, fetched);

      if (evicted.length > 0) {
        client.notify({ type: "evict", cells: evicted });
      }

      this._lastLod = plan.lod;
      this._lastAppearance = appearanceTheme;
      this._lastTemplateStyle = templateStyle;
      this._level = plan.level;
      this._lastCommit = plan.commitView;
      this.emitStatus("idle", null);
      if (fetched.size > 0 || evicted.length > 0) {
        this._version++;
        this.syncMeshes();
        emit(this.commitListeners, this._version);
      }
    } catch (err) {
      // A layer removed mid-commit is the expected source of this rejection
      // (`delete()` -> `terminate()` rejects everything in flight); there is
      // nobody left to show an error to, and emitting one would resurrect a
      // status for a layer that no longer exists.
      if (this._deleted) return;
      this.emitStatus(
        "error",
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  /**
   * Record and announce the region this commit is fetching.
   *
   * A footprint that cannot be projected back to lng/lat leaves the PREVIOUS
   * region standing rather than clearing it: the fetch itself is going ahead
   * regardless (the index-space bbox — source-CRS metres, or bucket metres for
   * a geographic source — is all the worker needs), so blanking the overlay
   * would report "nothing is being queried" about a live query. The
   * only thing lost is that the outline is one commit stale, which is strictly
   * better than wrong.
   */
  private publishQueryRegion(footprint: Footprint): void {
    const region = queryRegionFrom({
      layerId: this.id,
      footprint,
      epsg: this.header.epsg,
      frame: this.header.frame ?? null,
      heightM: this.options.heightOffsetM,
      toLngLat: this.options.toLngLat,
    });
    if (region === null) return;
    this._lastQueryRegion = region;
    emit(this.queryRegionListeners, region);
  }

  /** "This commit's result must be thrown away": a newer commit (or an
   *  `abortInFlight`) bumped the epoch, or the layer was deleted while this
   *  one was awaiting the worker. */
  private isStale(epoch: number): boolean {
    return this._deleted || !this.options.client.isCurrent(epoch);
  }

  /**
   * Mirror the cache into engine meshes: build one per newly resident cell,
   * drop the handle of every cell the cache no longer holds, and rebuild a
   * cell whose ENTRY changed under an unchanged key (B1).
   *
   * `syncCellMeshes` returns the keys it (re)built whose baked colours no
   * longer match the current rules — a fetch that was in flight when the user
   * edited a rule and landed carrying the OLD ones. Nothing else revisits
   * those: the "rules changed" path only recolors cells that were ALREADY
   * resident when it ran (B2).
   */
  private syncMeshes(): void {
    const stale = syncCellMeshes({
      cache: this.cache,
      cells: this.cells,
      grid: this.grid,
      toLngLat: this.options.toLngLat,
      factory: this.options.meshFactory,
      visible: this._visible,
      rules: this._rules,
      rulesEnabled: this._rulesEnabled,
      expression: this._expression,
      heightOffsetM: this.options.heightOffsetM,
      layerId: this.id,
      themeStyle: this._themeStyle,
      hiddenTypes: this._hiddenTypes,
    });
    if (stale.length > 0) void this.recolorCells(stale);
    // Only when something is actually highlighted. With no selection every
    // cell `syncCellMeshes` just built already carries exactly what
    // `paintCell` would write, so this would be a full colour copy per
    // resident cell on every settle for no visible change. The CLEAR path
    // (`setHighlight([])`) calls `applyHighlight` unconditionally, so a
    // cleared selection still repaints.
    if (this._selections.length > 0 || this._hovered) this.applyHighlight();
  }

  /**
   * Rebake rule colours in the worker and install them on the resident cells.
   *
   * This is `recolorStreamingCells` (`src/scene/CitySceneR3F.tsx:1539-1611`)
   * moved into the class, with the store lookups replaced by `this` and the
   * bare `current.ruleColors = msg.ruleColors` field write replaced by a real
   * repaint of the cell (see {@link paintCell}) — nothing downstream re-reads
   * `ruleColors` on our behalf any more.
   *
   * `onlyKeys`, when given, restricts the request to those cells instead of
   * every resident one: the B2 hand-off from {@link syncMeshes}, which flags
   * exactly the cells that landed carrying colours baked from rules the user
   * has since edited. Requesting every cell there would re-bake the (already
   * correct) rest on every single settle.
   *
   * Never rejects: a layer removed mid-request terminates its `WorkerClient`,
   * which rejects everything in flight, and there is then nothing left to
   * recolor.
   */
  private async recolorCells(onlyKeys?: ReadonlyArray<CellKey>): Promise<void> {
    if (this._deleted) return;
    if (onlyKeys && onlyKeys.length === 0) return;

    // Snapshot the CellMesh OBJECTS this request is for, not just their keys.
    // A level/LoD swap can replace the cell at the SAME key with differently
    // sized geometry — driven purely by camera movement, entirely independent
    // of this round trip — while the request is in flight. Applying a response
    // computed for the OLD geometry to the NEW cell would misapply colours at
    // best and, since `setColors` writes into a fixed-length live attribute,
    // silently truncate or throw at worst. Object identity is what lets the
    // response handler tell "still the cell I asked about" from "rebuilt since"
    // — the same technique `syncCellMeshes` uses via `CellMesh.sourceEntry`.
    const targets = new Map<CellKey, CellMesh>();
    for (const key of onlyKeys ?? this.cells.keys()) {
      const cell = this.cells.get(key);
      if (cell) targets.set(key, cell);
    }
    if (targets.size === 0) return;

    // Read once, so every cell of this request is baked from the same rules
    // even if the user edits another one mid-flight (the same snapshot
    // discipline `commit` applies to a fetch).
    const rules = this._rules;
    const rulesEnabled = this._rulesEnabled;
    const expression = this._expression;

    try {
      await this.options.client.sendStreaming(
        {
          type: "recolor",
          cells: [...targets.keys()],
          rules,
          rulesEnabled,
          ...(expression === null ? {} : { expression }),
        },
        (msg: WorkerResponse) => {
          if (msg.type !== "recolored") return;
          const target = targets.get(msg.key);
          const current = this.cells.get(msg.key);
          // `current` missing: evicted since the snapshot (the same race
          // fcb.worker.ts's own recolor handler skips rather than errors on).
          // `current !== target`: rebuilt under the same key by a swap. Either
          // way this response is for geometry that no longer exists.
          if (!target || current !== target) return;
          current.ruleColors = msg.ruleColors;
          // The highlight and the image mask are flags beside the colour,
          // so they survive this write untouched.
          current.handle.setColors(msg.ruleColors);
        },
      );
    } catch {
      // Layer removed / worker terminated mid-request.
    }
  }

  // ---------------------------------------------------------------------
  // State setters (Task C10b).
  // ---------------------------------------------------------------------

  /**
   * The streaming counterpart to a static layer's `setStyle`: rules travel to
   * the worker as data and are baked there, so a streaming layer never sees a
   * `SurfaceStyleEvaluator` (shared contract -> Streaming styling).
   *
   * A no-op set is dropped rather than sent — the app re-pushes layer state on
   * every sync, and each round trip re-bakes every resident cell.
   *
   * `expression`, a style-spec colour expression, colours the cells instead
   * of the rules when given (`compileStyleExpression`).
   */
  setRules(
    rules: ReadonlyArray<Rule>,
    enabled: boolean,
    expression: unknown = null,
  ): void {
    if (
      this._rulesEnabled === enabled &&
      JSON.stringify(this._rules) === JSON.stringify(rules) &&
      JSON.stringify(this._expression) === JSON.stringify(expression)
    ) {
      return;
    }
    this._rules = rules;
    this._rulesEnabled = enabled;
    this._expression = expression;
    void this.recolorCells();
  }

  /**
   * Which LoD the next fetch asks for. Forces a commit through
   * `onCommitNeeded`: `planCommit` treats a LoD change as a swap, but only ever
   * runs when the driver commits, and a LoD change alone does not move the
   * camera — without the hook, an unmoved viewport would keep the old LoD
   * resident until the user happened to pan (B1).
   *
   * That forced commit is itself gated by {@link setCameraSync}, so a frozen
   * layer RECORDS the new LoD and applies it on resume rather than fetching
   * behind the user's back — "no further features are fetched" wins over "a
   * LoD change refetches", because the freeze is the more recent instruction.
   */
  setLod(mode: "auto" | "manual", lod: string | null): void {
    if (this._lodMode === mode && this._selectedLod === lod) return;
    this._lodMode = mode;
    this._selectedLod = lod;
    this.options.onCommitNeeded?.();
  }

  /**
   * Which first-level object types are hidden (hiding "Building" hides its
   * BuildingParts too).
   *
   * On the {@link setVisible} template: every cell carries all of its
   * objects, and hiding is a flag in each cell's style texture, so a toggle
   * is fanned out to the resident cells and remembered for the ones
   * `syncCellMeshes` installs later. No fetch, no commit.
   *
   * Normalised (sorted, deduped) so a re-ordered list from the app is not
   * mistaken for a change and does not rewrite every cell.
   */
  setHiddenTypes(types: ReadonlyArray<string>): void {
    const next = [...new Set(types)].sort();
    if (hiddenTypesEqual(next, this._hiddenTypes)) return;
    this._hiddenTypes = next;
    for (const cell of this.cells.values()) cell.handle.setHiddenTypes(next);
  }

  /**
   * Draw another appearance theme (or none). Like a LoD change, a forced
   * commit: the worker bakes the theme into each cell (texture-sorted
   * vertex order, UVs, material base colours), so every resident cell is
   * refetched — `planCommit` treats it as a swap.
   */
  setAppearance(theme: AppearanceTheme | null): void {
    if (appearanceEquals(theme, this._appearance)) return;
    this._appearance = theme;
    this.options.onCommitNeeded?.();
  }

  get appearance(): AppearanceTheme | null {
    return this._appearance;
  }

  /**
   * Style instanced templates per surface or per instance. Like an
   * appearance change, a forced commit: the worker bakes the slot layout, so
   * every resident cell is refetched — `planCommit` treats it as a swap.
   */
  setTemplateStyle(style: TemplateStyle): void {
    if (style === this._templateStyle) return;
    this._templateStyle = style;
    this.options.onCommitNeeded?.();
  }

  get templateStyle(): TemplateStyle {
    return this._templateStyle;
  }

  get hiddenTypes(): ReadonlyArray<string> {
    return this._hiddenTypes;
  }

  /**
   * Whether this layer follows the camera. `true` (the default) is the
   * behaviour every layer has always had: the driver's settle loop commits it
   * on `moveend`. `false` freezes the resident set exactly as it is — no
   * probe, no fetch, no eviction — until sync is switched back on.
   *
   * IN-FLIGHT WORK IS DELIBERATELY LET LAND, not aborted. `abortInFlight()`
   * exists and would have been one line here, but the fetch that is in the air
   * when the user freezes the layer is the fetch for the viewport they were
   * looking at when they decided to freeze it: its range reads are already
   * paid for and its cells are already being decoded. Dropping it would leave
   * the resident set with a hole exactly where the user was looking, and —
   * because no further commit will run while sync is off — nothing would ever
   * fill that hole. Aborting saves the tail of at most one fetch and costs a
   * visibly incomplete freeze, so the cheaper mistake is to let it land.
   * (Turning sync off during a gesture cannot fetch anything new either way:
   * the settle debounce fires into the gate above and returns immediately.)
   *
   * Switching sync back ON owes a commit for the same reason a LoD change
   * does — the layer is resident on whatever viewport it was frozen at — so it
   * goes through the same `onCommitNeeded` hook.
   */
  setCameraSync(enabled: boolean): void {
    if (this._cameraSync === enabled) return;
    this._cameraSync = enabled;
    if (enabled) this.options.onCommitNeeded?.();
  }

  get cameraSync(): boolean {
    return this._cameraSync;
  }

  get lodMode(): "auto" | "manual" {
    return this._lodMode;
  }
  get selectedLod(): string | null {
    return this._selectedLod;
  }
  get visible(): boolean {
    return this._visible;
  }

  /** Fans out to every resident cell AND is remembered, because
   *  `syncCellMeshes` applies it to each cell it builds later — a layer hidden
   *  mid-pan must not have its next cells arrive visible. */
  setVisible(v: boolean): void {
    this._visible = v;
    for (const cell of this.cells.values()) cell.handle.setVisible(v);
  }

  /**
   * Scene theme, on the {@link setVisible} template rather than the
   * {@link setRules} one: it is PRESENTATION, applied to the meshes on the
   * main thread, so it needs no worker round trip and no refetch — the edge
   * lines are extracted from the arrays each cell already holds.
   *
   * Remembered as well as fanned out, so a cell installed by a later commit
   * comes up themed (`syncCellMeshes`) instead of photoreal until the user
   * happens to switch theme again. Each mesh drops a style equal to the one it
   * already carries, so a re-push costs a comparison per cell.
   */
  setThemeStyle(style: ThemeStyle): void {
    this._themeStyle = style;
    for (const cell of this.cells.values()) cell.handle.setThemeStyle(style);
  }

  get themeStyle(): ThemeStyle {
    return this._themeStyle;
  }

  /**
   * Full ring geometry for one object, on demand.
   *
   * `ResidentObjectRecord` deliberately excludes `Surface.rings`
   * (workerProtocol.ts), so a consumer that needs them fetches them for the
   * one selected object rather than every cell shipping every ring. Rejects
   * (rather than resolving empty) when the object is not resident in any
   * cached cell, so the caller can tell "no rings" from "wrong object".
   *
   * It has NO production consumer yet — `useResidentSurfaces` is the app's
   * wrapper and nothing renders it, and the processing toolbox's streaming
   * branch reads `ResidentObjectRecord.roofMetrics` instead. Kept, and kept
   * correct, for the first one; do not infer a caller from this comment.
   *
   * The result carries the SPACE its rings are in, because that is not a
   * property of the layer: a geographic source is baked per cell, so its rings
   * are the owning cell's ENU metres and `frame` names that origin, while a
   * projected source's are still its source CRS and `frame` is `null`. A
   * consumer measuring area, slope or azimuth can ignore it (those are
   * frame-independent); one placing a ring cannot.
   */
  async fetchSurfaces(objectId: string): Promise<ObjectSurfaces> {
    if (this._deleted) {
      throw new Error(
        `StreamLayerHandle("${this.id}"): fetchSurfaces after delete()`,
      );
    }
    const r = await this.options.client.send({ type: "surfaces", objectId });
    if (r.type === "surfaceData") {
      // The wire type is `unknown[]` because postMessage carries no static
      // type; fcb.worker.ts builds it from `obj.surfaces`, so this cast
      // documents that contract rather than asserting something unverified.
      return { surfaces: r.surfaces as Surface[], frame: r.frame };
    }
    throw new Error(
      r.type === "error"
        ? r.message
        : `unexpected worker response for 'surfaces': ${r.type}`,
    );
  }

  /** The resident cells merged into one flat model, memoised on `version`
   *  (Task C9) so repeated reads at the same commit are a comparison, not a
   *  rebuild. */
  getResidentModel(): ResidentModel {
    return this.residentModel(this.cache, this._version);
  }

  /**
   * Tear the layer down: stop the worker, drop every mesh.
   *
   * `terminate()` REJECTS every promise still awaiting a response instead of
   * leaving it hanging, so a `commit` racing this removal gets a real
   * rejection — caught there, and silenced by the `_deleted` flag this sets,
   * which every post-await guard in `commit` re-checks so a fetch that
   * resolves after this point can never admit cells or build meshes.
   * Idempotent.
   */
  delete(): void {
    if (this._deleted) return;
    this._deleted = true;
    // Best effort: `terminate()` on the next line usually kills the thread
    // before it processes this. It costs one postMessage and it is the only
    // thing that releases the reader cleanly if the worker does get to it.
    this.options.client.notify({ type: "close" });
    this.options.client.terminate();
    for (const cell of this.cells.values()) cell.handle.delete();
    this.cells.clear();
    this.unsubscribeTextures?.();
    this.options.textures?.cache.dispose();
    // The query region outlived nothing: its whole meaning is "this layer is
    // fetching here", and the layer is gone. Announced rather than merely
    // dropped, so a subscriber that draws it takes the outline out of the
    // scene without having to watch the layer store as well.
    this._lastQueryRegion = null;
    emit(this.queryRegionListeners, null);
  }

  // ---------------------------------------------------------------------
  // Interaction parity (Task C10b). A streaming layer is a full participant
  // in picking, highlighting, fit and the triangle readout; only STYLING
  // differs from a static layer (shared contract -> Streaming styling).
  // ---------------------------------------------------------------------

  /** Sum over resident cells. `syncLayers` never puts a streaming layer in the
   *  app's `live` map, so this is the ONLY source of a streaming layer's
   *  triangle count — Task B10's `totalTriangles` reads it through the
   *  `InteractionHandle` registry (Task C13). */
  triangleCount(): number {
    let total = 0;
    for (const cell of this.cells.values())
      total += cell.handle.triangleCount();
    return total;
  }

  /**
   * Metres of geoid undulation baked into this layer's placement.
   *
   * Every cell's ENU frame is built with it (`heightOffsetM`, Task C5), so the
   * cursor readout has to subtract it again to report the z the source file
   * actually contains: `orthometric = ellipsoidal - heightOffset` (Global
   * Constraints -> Vertical datum). Without it the status bar reads ~43 m high
   * over a NAP model — the exact error the offset exists to remove, in the
   * other direction.
   */
  heightOffset(): number {
    return this.options.heightOffsetM;
  }

  /**
   * Any box of this layer's INDEX SPACE, as geodetic bounds — the one place
   * that knows what a streamed bbox means.
   *
   * A layer's index space is a metric EPSG for a projected source and bucket
   * metres about the header's frame for a geographic one, and the resident
   * records' bboxes are in it too. A caller that reprojected a record bbox
   * through the layer's `referenceSystem` instead would be right for the first
   * kind and wrong for the second (EPSG:6697 is degrees; the bbox is metres),
   * so zoom-to-selection asks HERE rather than guessing from a CRS string.
   *
   * The vertical offset is applied, exactly as {@link getBoundsGeodetic} does:
   * these bounds are where the geometry is DRAWN, not what the file said.
   * Null for a deleted layer.
   */
  geodeticBoundsOf(bbox: BBox3): GeodeticBounds | null {
    if (this._deleted) return null;
    const [minX, minY, minZ, maxX, maxY, maxZ] = bbox;
    const corners: Array<readonly [number, number]> = [
      [minX, minY],
      [maxX, minY],
      [maxX, maxY],
      [minX, maxY],
    ];
    let west = Infinity;
    let south = Infinity;
    let east = -Infinity;
    let north = -Infinity;
    // All four corners, not just two: a projected CRS' graticule is not
    // axis-aligned in lng/lat, so the extreme lng can sit on either of two
    // corners depending on which side of the central meridian the file is.
    for (const [x, y] of corners) {
      const [lng, lat] = this.options.toLngLat(x, y);
      west = Math.min(west, lng);
      east = Math.max(east, lng);
      south = Math.min(south, lat);
      north = Math.max(north, lat);
    }
    return {
      west,
      south,
      east,
      north,
      minHeight: minZ + this.options.heightOffsetM,
      maxHeight: maxZ + this.options.heightOffsetM,
    };
  }

  /**
   * The layer's geodetic extent, from the stream header's index-space extent.
   *
   * Available from the moment the layer is open — NOT gated on the first
   * commit. That gate used to exist ("don't frame a layer that has not proven
   * it has data") and it deadlocked the only workspace that needs it: cells
   * become resident only when the camera is already close enough for the cover
   * to fit the budget, so in an FCB-only workspace "Fit all" was a no-op and
   * the data was unreachable — the browser smoke in Task C14 could not get to
   * Delft at all. The header extent is known and trustworthy at open time (a
   * file without one never passes admission), so reporting it is what makes
   * "fly to this layer" the way IN rather than a reward for already being
   * there.
   *
   * Null only for a DELETED layer (its meshes are gone and it must drop out of
   * any fit union) or a header with no extent at all — the latter is defence,
   * not a supported path.
   *
   * The whole header extent, not the resident cells' union: the resident set
   * is a function of where the camera happens to be, so framing it would make
   * `fitLayer` a no-op that re-frames what you are already looking at.
   */
  getBoundsGeodetic(): GeodeticBounds | null {
    const extent = this.header.extent;
    if (!extent) return null;
    return this.geodeticBoundsOf(extent);
  }

  /**
   * Pick across resident cells.
   *
   * Mirrors `CityModelRegistry.resolvePick` (Task B7): a picked feature that
   * already carries our indices resolves directly; a screen point is raycast
   * against every resident cell and the NEAREST hit wins. The ray comes from
   * the INJECTED `pickRays` source (Task C4), never from `@navaramap/*`.
   */
  resolvePick(pick: ScreenPoint | PickedFeatureLike): Selection | null {
    if (!isScreenPoint(pick)) {
      const props = pick.properties;
      // A feature routed here that says it belongs elsewhere is not ours to
      // answer for (Task B15 routes by `layerId`; this is the backstop). The
      // id can ride on either the envelope or the properties bag, so both are
      // checked — an ABSENT id is not a mismatch, since the spike measured the
      // engine reporting `layerId: undefined` / `properties: null`.
      const claimed = pick.layerId ?? props?.layerId;
      if (typeof claimed === "string" && claimed !== this.id) return null;
      // There is deliberately NO `batchId` branch, exactly as on the static
      // path (`CityModelRegistry.resolvePick`, Task B7): the spike measured
      // `PickableMeshWrapper` allocating ONE uniform batch id for the whole
      // mesh (both triangles of the probe returned 4666372, with
      // `properties: null`), so a batch id is not a triangle index and
      // `batchIdMap()[batchId]` could only ever be a coincidence. A caller
      // that already knows the indices — a replayed pick, a test, a future
      // engine that reports them — is answered from `properties`.
      const objectIndex = props?.objectIndex;
      const surfaceIndex = props?.surfaceIndex;
      if (typeof objectIndex !== "number" || typeof surfaceIndex !== "number") {
        // The engine-pick signature: no indices to resolve with, and under
        // `pickable-wrapper` there never will be any.
        this.warnUnresolvablePick();
        return null;
      }
      const cellKey = props?.cellKey;
      const cell =
        typeof cellKey === "string" ? this.cells.get(cellKey) : undefined;
      // Not a warning: a replayed pick naming a cell that has since been
      // evicted (or never was resident here) is an ordinary race, not a
      // limitation of the pick path.
      if (!cell) return null;
      return this.selectionFor(cell, objectIndex, surfaceIndex);
    }

    const raw = this.options.pickRays?.getPickRay(pick.x, pick.y);
    if (raw === null || raw === undefined) return null;
    const ray = toRay(raw);
    const nearest = this.nearestCellHit({
      origin: { x: ray.origin[0], y: ray.origin[1], z: ray.origin[2] },
      direction: {
        x: ray.direction[0],
        y: ray.direction[1],
        z: ray.direction[2],
      },
    });
    if (!nearest) return null;
    return this.selectionFor(
      nearest.cell,
      nearest.hit.objectIndex,
      nearest.hit.surfaceIndex,
    );
  }

  /**
   * The raw form of {@link resolvePick}: distance included, so the APP's
   * cross-layer router can compare this layer's nearest hit against every other
   * layer's instead of taking whichever answers first
   * (`resolveNearestHit`, Task B15 — the fourth `InteractionHandle` member, and
   * the one the app actually calls on every mousemove).
   *
   * The hit carries its `cellKey`, which is what makes the round trip work: the
   * router hands the winning hit back through `resolvePick`, and an
   * `objectIndex` is meaningful only inside the cell it was measured in. A
   * static `CityModelHandle` needs no such field because it owns one mesh.
   */
  resolveRaycast(ray: EcefRay): RaycastHit | null {
    const nearest = this.nearestCellHit(ray);
    return nearest === null ? null : { ...nearest.hit, cellKey: nearest.key };
  }

  /**
   * NEAREST wins, not first. Resident cells overlap in screen space whenever
   * the ladder mixes levels or a tall building straddles a cell boundary, and
   * Map iteration order is insertion order — i.e. whichever cell happened to
   * commit first, which has nothing to do with what the user clicked. So every
   * candidate is raycast and the smallest distance taken.
   */
  private nearestCellHit(
    ray: EcefRay,
  ): { key: CellKey; cell: CellMesh; hit: RaycastHit } | null {
    let best: RaycastHit | null = null;
    let bestCell: CellMesh | null = null;
    let bestKey: CellKey | null = null;
    for (const [key, cell] of this.cells) {
      const hit = cell.handle.resolveRaycast(ray);
      if (!hit) continue;
      if (best === null || hit.distance < best.distance) {
        best = hit;
        bestCell = cell;
        bestKey = key;
      }
    }
    if (best === null || bestCell === null || bestKey === null) return null;
    return { key: bestKey, cell: bestCell, hit: best };
  }

  /**
   * Warn once that an engine pick event cannot be resolved to a surface.
   *
   * The streaming twin of `CityModelRegistry.warnUnresolvablePick` (Task B7),
   * and reachable for the same reason: under
   * `pickStrategy: "pickable-wrapper"` the engine's `PickedFeature` comes back
   * with `properties: null`, so it names neither the surface nor the resident
   * cell, and its `batchId` is per MESH rather than per triangle. The shipped
   * default is `"own-raycast"`, whose picks arrive as a `ScreenPoint` and
   * never reach here. Once per layer, because a pick event fires on every
   * click.
   */
  private warnUnresolvablePick(): void {
    if (this.warnedUnresolvablePick) return;
    this.warnedUnresolvablePick = true;
    console.warn(
      `[navara-stream] layer "${this.id}": an engine pick event carried no surface indices, so it cannot be resolved — PickableMeshWrapper allocates one uniform batch id per mesh, not per triangle. Use the "own-raycast" strategy (the default) and route picks as screen points.`,
    );
  }

  /** Always a `SurfaceSelection`, exactly like the static path; the app
   *  narrows it to an object selection per `PickMode` (Task B12). */
  private selectionFor(
    cell: CellMesh,
    objectIndex: number,
    surfaceIndex: number,
  ): Selection | null {
    const objectId = cell.pickingIndex.objectKeys[objectIndex];
    if (objectId === undefined) return null;
    return { kind: "surface", layerId: this.id, objectId, surfaceIndex };
  }

  /**
   * Highlight over resident cells.
   *
   * Held as state, not fire-and-forget, because cells arrive asynchronously:
   * `syncMeshes` re-applies it after every commit so a cell that lands while
   * an object is selected renders highlighted immediately rather than on the
   * next user interaction.
   */
  setHighlight(sel: readonly Selection[], hovered?: Selection): void {
    const selections = sel.filter((s) => s.layerId === this.id);
    const hover = hovered?.layerId === this.id ? hovered : null;
    // Only the cells holding an object that gains or loses a highlight are
    // repainted: hover arrives at pointer rate, and each paint uploads the
    // cell's style texture.
    const touched = new Set<string>();
    const before = highlightKeys(this._selections, this._hovered);
    const after = highlightKeys(selections, hover);
    for (const [key, objectId] of before) {
      if (!after.has(key)) touched.add(objectId);
    }
    for (const [key, objectId] of after) {
      if (!before.has(key)) touched.add(objectId);
    }
    this._selections = selections;
    this._hovered = hover;
    if (touched.size === 0) return;
    for (const cell of this.cells.values()) {
      if (cellHoldsAny(cell, touched)) this.paintCell(cell);
    }
  }

  private applyHighlight(): void {
    for (const cell of this.cells.values()) this.paintCell(cell);
  }

  /** Report, once, that the layer has instanced templates. */
  private learnInstanced(geometry: Pick<CellGeometry, "instanced">): void {
    if (this._instancedTemplates || !geometry.instanced?.length) return;
    this._instancedTemplates = true;
    emit(this.instancedListeners);
  }

  /** Definitions and the learned theme list, from one cell message. Kept
   *  even for a stale (superseded) fetch: the tables are layer-wide facts. */
  private learnAppearance(
    geometry: Pick<CellGeometry, "textures">,
    themes: ReadonlyArray<AppearanceTheme>,
  ): void {
    const definitions = this.options.textures?.definitions;
    if (definitions) {
      for (const t of geometry.textures ?? []) {
        definitions.set(t.index, t.texture);
      }
    }
    if (
      themes.length !== this._appearanceThemes.length ||
      themes.some((t, i) => !appearanceEquals(t, this._appearanceThemes[i]))
    ) {
      this._appearanceThemes = themes.map((t) => ({ ...t }));
      emit(this.appearanceListeners, this._appearanceThemes);
    }
  }

  /** One cell's highlight flags: selection and hover, this layer's only.
   *  The colours they draw in are the cell material's uniforms, set from the
   *  layer's `colors` when the mesh factory builds it. */
  private paintCell(cell: CellMesh): void {
    cell.handle.setHighlight(this._selections, this._hovered);
  }

  private emitStatus(status: StreamStatus, message: string | null): void {
    this._status = status;
    this._message = message;
    emit(this.statusListeners, status, message);
  }

  // --- test seams -----------------------------------------------------
  // Residency and the mesh mirror have no public reader (the resident MODEL
  // is the supported view of the former); these let the commit-loop
  // regressions assert on them without reaching into privates.

  /** @internal */
  cacheKeysForTest(): CellKey[] {
    return this.cache.keys();
  }
  /** @internal */
  cacheEntryForTest(key: CellKey): CellEntry | undefined {
    return this.cache.get(key);
  }
  /** @internal */
  cellsForTest(): ReadonlyMap<CellKey, CellMesh> {
    return this.cells;
  }
}

/** A `ScreenPoint` and a `PickedFeatureLike` are told apart structurally, the
 *  same way `CityModelRegistry` does it, so a pick resolves identically on the
 *  static and streaming paths. */
function isScreenPoint(
  pick: ScreenPoint | PickedFeatureLike,
): pick is ScreenPoint {
  return (
    typeof (pick as ScreenPoint).x === "number" &&
    typeof (pick as ScreenPoint).y === "number"
  );
}

/**
 * Every highlight as a key that changes whenever the paint changes: the role
 * (hover or selection), the object and, for a surface selection, the surface.
 */
function highlightKeys(
  selections: ReadonlyArray<Selection>,
  hovered: Selection | null,
): Map<string, string> {
  const keys = new Map<string, string>();
  const add = (role: string, s: Selection) =>
    keys.set(
      `${role}\u0000${s.objectId}\u0000${s.kind === "surface" ? s.surfaceIndex : ""}`,
      s.objectId,
    );
  for (const s of selections) add("selected", s);
  if (hovered) add("hovered", hovered);
  return keys;
}

const cellObjectSets = new WeakMap<PickingIndex, ReadonlySet<string>>();

function cellHoldsAny(cell: CellMesh, objectIds: ReadonlySet<string>): boolean {
  let held = cellObjectSets.get(cell.pickingIndex);
  if (!held) {
    held = new Set(cell.pickingIndex.objectKeys);
    cellObjectSets.set(cell.pickingIndex, held);
  }
  for (const id of objectIds) if (held.has(id)) return true;
  return false;
}
