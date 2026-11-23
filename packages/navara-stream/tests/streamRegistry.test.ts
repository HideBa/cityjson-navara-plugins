/**
 * Task C11: the FlatCityBuf plugin's behaviour — the camera-driven commit
 * loop, `suppressSettle`, and `openStream`'s admission / CRS / vertical-datum
 * orchestration.
 *
 * These drive `StreamLayerRegistry`, not `CityStreamPlugin`: the plugin class
 * imports `@navaramap/three`, which crashes at module scope under Node (Task
 * B1's `NODE_IMPORT_SAFE = false` — reconfirmed for this task), so it is the
 * three-line binding and this is everything it forwards to. Every engine seam
 * is injected: the worker client, the mesh factory, the pick-ray source and
 * the geoid sampler.
 *
 * The fakes are local rather than imported from `navara-cityjson/tests`
 * (Task B2's carry-forward: those are not importable across packages), and
 * deliberately minimal — the event sources here are the structural `on`/`off`
 * pair `attachSettleController` binds to.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";
import proj4 from "proj4";
import {
  ensureProjDef,
  makeEnuFrame,
  enuToEcef,
  localMetricFrameFromDescriptor,
  type LocalMetricFrameDescriptor,
} from "@cityjson/navara-core";
import { StreamLayerRegistry } from "../src/streamRegistry";
import type { StreamLayerLike } from "../src/streamRegistry";
import type { CellMeshFactory } from "../src/cellMeshes";
import type { PickRaySource } from "../src/navaraRays";
import type { WorkerClient } from "../src/workerClient";
import type { WorkerResponse } from "../src/workerProtocol";
import { FLYTO_QUIET_MS, GEOID_TIMEOUT_MS, SETTLE_MS } from "../src/constants";

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

/** The structural `on`/`off` event source `attachSettleController` binds to. */
class FakeEmitter {
  readonly handlers = new Map<string, Set<() => void>>();
  on(k: string, f: () => void): void {
    (this.handlers.get(k) ?? this.handlers.set(k, new Set()).get(k)!).add(f);
  }
  off(k: string, f: () => void): void {
    this.handlers.get(k)?.delete(f);
  }
  emit(k: string): void {
    for (const f of [...(this.handlers.get(k) ?? [])]) f();
  }
  count(k: string): number {
    return this.handlers.get(k)?.size ?? 0;
  }
}

/**
 * Stand-in for `ThreeView`: camera events on `view.camera`, `idle` on the view
 * itself (Task B1 finding 6). NOTE: no `canvas` property — `ThreeView`
 * documents `canvas` as a constructor OPTION, so the viewport measurement
 * arrives through the injected `getViewportSize` instead (Task C4).
 */
class FakeView extends FakeEmitter {
  readonly camera = new FakeEmitter();
  readonly registeredMeshes = new Map<string, unknown>();
  registerMesh(name: string, desc: unknown): void {
    this.registeredMeshes.set(name, desc);
  }
  /** One user gesture: movestart, N moves, moveend. */
  gesture(moves = 1): void {
    this.camera.emit("movestart");
    for (let i = 0; i < moves; i++) this.camera.emit("move");
    this.camera.emit("moveend");
  }
}

/** A layer stub: the three members the driver touches.
 *
 *  Each mock names its signature: vitest 4's bare `vi.fn()` infers
 *  `Mock<Procedure | Constructable>`, which is not callable as `() => void`
 *  and so does not satisfy the `StreamLayerLike & {...}` intersection. */
function fakeLayer(): StreamLayerLike & {
  commit: Mock<StreamLayerLike["commit"]>;
  abortInFlight: Mock<() => void>;
  delete: Mock<() => void>;
} {
  return {
    commit: vi.fn<StreamLayerLike["commit"]>(async () => {}),
    abortInFlight: vi.fn<() => void>(),
    delete: vi.fn<() => void>(),
  };
}

/** Four identical straight-down rays — enough for the driver tests, which
 *  only care about how OFTEN `commit` is called. */
const flatRays: PickRaySource = {
  width: 800,
  height: 600,
  getPickRay: () => ({ origin: [0, 0, 0], direction: [0, 0, -1] }),
};

const noMeshes: CellMeshFactory = {
  create: () => {
    throw new Error("no mesh factory in this test");
  },
};

function makeRegistry(
  over: Partial<ConstructorParameters<typeof StreamLayerRegistry>[0]> = {},
) {
  return new StreamLayerRegistry({
    createClient: (_format) => {
      throw new Error("no worker client in this test");
    },
    createMeshFactory: () => noMeshes,
    getPickRays: () => flatRays,
    ...over,
  });
}

// ---------------------------------------------------------------------------
// The camera-driven driver
// ---------------------------------------------------------------------------

describe("StreamLayerRegistry — camera driver", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("subscribes to movestart/move/moveend on the camera and idle on the view, and unsubscribes on dispose", () => {
    const view = new FakeView();
    const r = makeRegistry();
    r.attach(view);

    for (const e of ["movestart", "move", "moveend"]) {
      expect(view.camera.count(e)).toBe(1);
    }
    expect(view.count("idle")).toBe(1);

    r.dispose();
    for (const e of ["movestart", "move", "moveend"]) {
      expect(view.camera.count(e)).toBe(0);
    }
    expect(view.count("idle")).toBe(0);
  });

  it("registers its descriptors on attach", () => {
    const view = new FakeView();
    class Desc {}
    makeRegistry({ descriptors: [["cityMeshArrays", Desc]] }).attach(view);
    expect(view.registeredMeshes.get("cityMeshArrays")).toBe(Desc);
  });

  it("commits every registered layer once per settle, and none while no layer is open", () => {
    const view = new FakeView();
    const r = makeRegistry();
    r.attach(view);

    // No layers registered: nothing to do, and nothing throws.
    view.gesture();
    vi.advanceTimersByTime(SETTLE_MS + 50);

    const a = fakeLayer();
    const b = fakeLayer();
    r.register("a", a);
    r.register("b", b);

    view.camera.emit("movestart");
    expect(a.abortInFlight).toHaveBeenCalledTimes(1);
    expect(b.abortInFlight).toHaveBeenCalledTimes(1);
    expect(a.commit).not.toHaveBeenCalled();

    view.camera.emit("moveend");
    vi.advanceTimersByTime(SETTLE_MS + 50);
    expect(a.commit).toHaveBeenCalledTimes(1);
    expect(b.commit).toHaveBeenCalledTimes(1);
    // Every layer commits against ONE ray set.
    expect(a.commit.mock.calls[0]![0]).toEqual(b.commit.mock.calls[0]![0]);
    // No cast: `commit`'s mock is typed from StreamLayerLike, so this is
    // already the `readonly [Ray, Ray, Ray, Ray]` tuple.
    expect(a.commit.mock.calls[0]![0]).toHaveLength(4);
  });

  it("does not commit while there is no view to take rays from", () => {
    const view = new FakeView();
    const r = makeRegistry({ getPickRays: () => null });
    r.attach(view);
    const layer = fakeLayer();
    r.register("a", layer);

    view.gesture();
    vi.advanceTimersByTime(SETTLE_MS + 50);
    expect(layer.commit).not.toHaveBeenCalled();
  });

  it("does not commit for a camera move wrapped in suppressSettle", async () => {
    const view = new FakeView();
    const r = makeRegistry();
    r.attach(view);
    const layer = fakeLayer();
    r.register("l1", layer);

    await r.suppressSettle(() => {
      // Stand-in for view.flyTo(...), which emits a full camera burst.
      view.gesture(1);
    });
    vi.advanceTimersByTime(5000);

    expect(layer.commit).not.toHaveBeenCalled();
    expect(layer.abortInFlight).not.toHaveBeenCalled();
  });

  it("still commits for a real user gesture after the suppressed move", async () => {
    const view = new FakeView();
    const r = makeRegistry();
    r.attach(view);
    const layer = fakeLayer();
    r.register("l1", layer);

    await r.suppressSettle(() => view.gesture());
    vi.advanceTimersByTime(5000);

    view.gesture();
    vi.advanceTimersByTime(SETTLE_MS + 50);
    expect(layer.commit).toHaveBeenCalledTimes(1);
  });

  it("holds the gate for the whole of an awaited (animated) move, not just the call", async () => {
    vi.useRealTimers();
    const view = new FakeView();
    const r = makeRegistry({ settleMs: 10 });
    r.attach(view);
    const layer = fakeLayer();
    r.register("l1", layer);

    // A `flyTo` that resolves later, emitting its burst in the meantime — the
    // shape `suppress(fn)` alone cannot cover, because its quiet window would
    // start when the call returned.
    await r.suppressSettle(
      () =>
        new Promise<void>((resolve) => {
          setTimeout(() => {
            view.gesture(2);
            resolve();
          }, 30);
        }),
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(layer.commit).not.toHaveBeenCalled();
  });

  it("suppressSettle before attach just runs the function", async () => {
    await expect(makeRegistry().suppressSettle(() => 42)).resolves.toBe(42);
  });

  it("suppressSettleThenCommit commits ONCE at the destination, with no camera gesture at all", async () => {
    // The M7.5 smoke's report: an auto-fit onto a city fetched nothing,
    // because suppression swallows the flight's own camera burst and no other
    // event was ever going to arrive. A commit is owed.
    const view = new FakeView();
    const r = makeRegistry();
    r.attach(view);
    const layer = fakeLayer();
    r.register("l1", layer);

    await r.suppressSettleThenCommit(() => view.gesture(2));
    // Not while the suppression window is still open: `flyTo` returns before
    // its animation has run, so committing now would fetch the viewport the
    // camera is LEAVING.
    expect(layer.commit).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(FLYTO_QUIET_MS + 50);
    expect(layer.commit).toHaveBeenCalledTimes(1);
    // And the flight itself still never looked like a gesture.
    expect(layer.abortInFlight).not.toHaveBeenCalled();
  });

  it("a second programmatic move supersedes the first's pending destination commit", async () => {
    const view = new FakeView();
    const r = makeRegistry();
    r.attach(view);
    const layer = fakeLayer();
    r.register("l1", layer);

    await r.suppressSettleThenCommit(() => view.gesture(1));
    await vi.advanceTimersByTimeAsync(FLYTO_QUIET_MS / 2);
    await r.suppressSettleThenCommit(() => view.gesture(1));
    await vi.advanceTimersByTimeAsync(FLYTO_QUIET_MS + 50);

    // One commit, for the LAST destination — not one per move.
    expect(layer.commit).toHaveBeenCalledTimes(1);
  });

  it("a move that throws commits nothing — there is no destination", async () => {
    const view = new FakeView();
    const r = makeRegistry();
    r.attach(view);
    const layer = fakeLayer();
    r.register("l1", layer);

    await expect(
      r.suppressSettleThenCommit(() => {
        throw new Error("camera is not ready");
      }),
    ).rejects.toThrow("camera is not ready");
    await vi.advanceTimersByTimeAsync(FLYTO_QUIET_MS + 50);
    expect(layer.commit).not.toHaveBeenCalled();
  });

  it("dispose() cancels a pending destination commit", async () => {
    const view = new FakeView();
    const r = makeRegistry();
    r.attach(view);
    const layer = fakeLayer();
    r.register("l1", layer);

    await r.suppressSettleThenCommit(() => view.gesture(1));
    r.dispose();
    await vi.advanceTimersByTimeAsync(FLYTO_QUIET_MS + 50);
    expect(layer.commit).not.toHaveBeenCalled();
  });

  it("remove() deletes one layer and drops it from the loop; dispose() deletes the rest", () => {
    const view = new FakeView();
    const r = makeRegistry();
    r.attach(view);
    const a = fakeLayer();
    const b = fakeLayer();
    r.register("a", a);
    r.register("b", b);

    r.remove("a");
    expect(a.delete).toHaveBeenCalledTimes(1);
    expect(r.getHandle("a")).toBeUndefined();
    expect(r.handles()).toEqual([b]);
    r.remove("nope"); // unknown id is ignored

    view.gesture();
    vi.advanceTimersByTime(SETTLE_MS + 50);
    expect(a.commit).not.toHaveBeenCalled();
    expect(b.commit).toHaveBeenCalledTimes(1);

    r.dispose();
    expect(b.delete).toHaveBeenCalledTimes(1);
    expect(r.handles()).toEqual([]);
    r.dispose(); // idempotent
    expect(b.delete).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// openStream
// ---------------------------------------------------------------------------

/** Delft, in RD New (EPSG:28992) — a real metre-based CRS proj4 only knows
 *  after `ensureProjDef`, which is exactly what the CRS gate calls. */
const EXTENT = [84000, 446000, 0, 86000, 448000, 30] as const;
const EPSG = 28992;

/**
 * Yokohama, as a GEOGRAPHIC source (EPSG:6697) indexes since task 2: no metric
 * EPSG at all, and a bucket frame descriptor in its place. The extent, the tile
 * grid and every record bbox are BUCKET METRES about this origin.
 */
const BUCKET_FRAME = {
  kind: "local-metric",
  lngDeg: 139.6,
  latDeg: 35.46,
} as const;
/** A 2 km square in bucket metres — the same size as {@link EXTENT}'s. */
const BUCKET_EXTENT = [-1000, -1000, 0, 1000, 1000, 30] as const;

function centreLngLat(): readonly [number, number] {
  ensureProjDef(EPSG);
  const converter = proj4(`EPSG:${EPSG}`, "WGS84") as {
    forward(c: [number, number]): [number, number];
  };
  return converter.forward([
    (EXTENT[0] + EXTENT[3]) / 2,
    (EXTENT[1] + EXTENT[4]) / 2,
  ]);
}

const GEOID_M = 43;

/** Four downward rays spanning +-`half` metres around the layer frame's
 *  origin, so a commit produces a real footprint and reaches `fetch`. */
function topDownRays(): PickRaySource {
  const [lng, lat] = centreLngLat();
  return topDownRaysAt(lng, lat);
}

/** {@link topDownRays}, aimed at an arbitrary origin — the bucket-frame layer's
 *  centre is not Delft's. */
function topDownRaysAt(lng: number, lat: number): PickRaySource {
  const frame = makeEnuFrame(lng, lat, GEOID_M);
  const corners: Array<[number, number]> = [
    [-400, -400],
    [400, -400],
    [400, 400],
    [-400, 400],
  ];
  const rays = corners.map((c) => {
    const o = enuToEcef(frame, [0, 0, 500]);
    const t = enuToEcef(frame, [c[0], c[1], 0]);
    const d = [t[0] - o[0], t[1] - o[1], t[2] - o[2]] as const;
    const len = Math.hypot(d[0], d[1], d[2]);
    return { origin: o, direction: [d[0] / len, d[1] / len, d[2] / len] };
  });
  return {
    width: 800,
    height: 600,
    getPickRay: (x, y) => rays[x === 0 ? (y === 0 ? 0 : 3) : y === 0 ? 1 : 2]!,
  };
}

interface FakeClientOpts {
  readonly epsg?: number | null;
  /** A bucket frame descriptor on the header, as a geographic source carries
   *  instead of a metric EPSG. Absent (not null) is a FlatCityBuf header. */
  readonly frame?: LocalMetricFrameDescriptor;
  readonly extent?: readonly number[] | undefined;
  readonly admission?: { code: string; message: string } | null;
  /** Every request/side effect, in order — the timeline the geoid ordering
   *  assertion reads. */
  readonly trace: string[];
  /** Every `probe`/`fetch` bbox, in order — what `toSourceXY` produced from the
   *  camera rays, in the layer's INDEX space. */
  readonly boxes?: Array<readonly number[]>;
}

function makeFakeClient(opts: FakeClientOpts) {
  let epoch = 0;
  const terminate = vi.fn(() => opts.trace.push("terminate"));
  const client = {
    newEpoch: vi.fn(() => ++epoch),
    isCurrent: vi.fn((e: number) => e === epoch),
    send: vi.fn(
      async (msg: Record<string, unknown>): Promise<WorkerResponse> => {
        if (msg.type === "open") {
          opts.trace.push(`open:${String(msg.heightOffset)}`);
          return {
            type: "opened",
            id: 0,
            header: {
              version: "2.0",
              featuresCount: 100,
              extent: opts.extent === undefined ? EXTENT : opts.extent,
              referenceSystem: `https://www.opengis.net/def/crs/EPSG/0/${opts.epsg ?? EPSG}`,
              epsg: opts.epsg === undefined ? EPSG : opts.epsg,
              ...(opts.frame ? { frame: opts.frame } : {}),
            },
            admission: opts.admission ?? null,
          };
        }
        opts.trace.push(String(msg.type));
        if (Array.isArray(msg.bbox)) opts.boxes?.push(msg.bbox as number[]);
        if (msg.type === "probe") return { type: "probed", id: 0, count: 5 };
        return { type: "done", id: 0 };
      },
    ),
    sendStreaming: vi.fn(
      (
        msg: Record<string, unknown>,
        onMessage: (r: WorkerResponse) => void,
      ): Promise<void> => {
        opts.trace.push(String(msg.type));
        if (Array.isArray(msg.bbox)) opts.boxes?.push(msg.bbox as number[]);
        onMessage({ type: "done", id: 0 });
        return Promise.resolve();
      },
    ),
    notify: vi.fn((msg: Record<string, unknown>) =>
      opts.trace.push(`notify:${String(msg.type)}`),
    ),
    terminate,
  };
  return { client: client as unknown as WorkerClient, terminate };
}

/** Lets every pending microtask (and the commit's awaited worker round trips)
 *  run. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("StreamLayerRegistry.openStream", () => {
  const openOpts = {
    id: "L1",
    format: "flatcitybuf",
    source: { url: "https://example/x.fcb" },
  };

  it("resolves the geoid BEFORE the open that establishes the worker's placement, and sends it there", async () => {
    const trace: string[] = [];
    const { client } = makeFakeClient({ trace });
    const r = makeRegistry({
      createClient: (_format) => client,
      getPickRays: () => topDownRays(),
      sampleGeoidHeight: async () => {
        trace.push("geoid");
        return GEOID_M;
      },
    });

    const handle = await r.openStream(openOpts);
    await flush();

    // The MUST from Task C5: no cell can be requested until the offset the
    // worker bakes with is known, because re-placing a streaming layer would
    // mean re-decoding every resident cell.
    expect(trace.slice(0, 4)).toEqual([
      "open:undefined",
      "geoid",
      `open:${GEOID_M}`,
      "probe",
    ]);
    expect(trace).toContain("fetch");
    expect(trace.indexOf("fetch")).toBeGreaterThan(
      trace.indexOf(`open:${GEOID_M}`),
    );
    // ...and the same offset reaches the handle, which rebuilds each cell's
    // ENU frame with it (a disagreement floats or sinks every cell).
    // The bounds are available before any cell is resident (Task C14) and
    // carry the sampled offset in their heights — the sharpest place to see
    // that the offset the worker was opened with is the one the handle uses.
    const bounds = handle.getBoundsGeodetic()!;
    expect(bounds.minHeight).toBe(EXTENT[2] + GEOID_M);
    expect(bounds.maxHeight).toBe(EXTENT[5] + GEOID_M);
    expect(handle.frame.matrix).toEqual(
      makeEnuFrame(...centreLngLat(), GEOID_M).matrix,
    );
  });

  it("a caller-supplied heightOffset wins outright and costs a single open", async () => {
    const trace: string[] = [];
    const { client } = makeFakeClient({ trace });
    const sample = vi.fn(async () => 999);
    const r = makeRegistry({
      createClient: (_format) => client,
      getPickRays: () => null,
      sampleGeoidHeight: sample,
    });

    const handle = await r.openStream({ ...openOpts, heightOffset: 12 });
    expect(sample).not.toHaveBeenCalled();
    expect(trace.filter((t) => t.startsWith("open:"))).toEqual(["open:12"]);
    expect(handle.frame.matrix).toEqual(
      makeEnuFrame(...centreLngLat(), 12).matrix,
    );
  });

  it("bounds the geoid await: a stalled sampler opens the layer at 0 with one warning", async () => {
    vi.useFakeTimers();
    try {
      const trace: string[] = [];
      const { client } = makeFakeClient({ trace });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const r = makeRegistry({
        createClient: (_format) => client,
        getPickRays: () => null,
        // The failure this guards: core's sampler issues a bare `fetch` with
        // no AbortSignal, and browser fetch has no default timeout — an
        // unanswered terrain response would leave the layer pending forever
        // (no worker placement, no cells, no error).
        sampleGeoidHeight: () => new Promise<number>(() => {}),
      });

      const opening = r.openStream(openOpts);
      let settled = false;
      void opening.then(() => {
        settled = true;
      });

      await vi.advanceTimersByTimeAsync(GEOID_TIMEOUT_MS - 1000);
      expect(settled).toBe(false); // still waiting, as it should be
      await vi.advanceTimersByTimeAsync(1001);

      const handle = await opening;
      expect(handle.frame.matrix).toEqual(
        makeEnuFrame(...centreLngLat(), 0).matrix,
      );
      // The placement open still happens — at the fallback offset, so the
      // worker and the main thread agree on the (wrong-by-the-undulation)
      // frame rather than disagreeing.
      expect(trace.filter((t) => t.startsWith("open:"))).toEqual([
        "open:undefined",
        "open:0",
      ]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]![0]).toContain("did not resolve within");
      warn.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a rejecting geoid sampler falls back to 0 instead of failing the open", async () => {
    const trace: string[] = [];
    const { client } = makeFakeClient({ trace });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const r = makeRegistry({
      createClient: (_format) => client,
      getPickRays: () => null,
      sampleGeoidHeight: async () => {
        throw new Error("terrain service down");
      },
    });

    // The vertical datum is documented as best effort with a 0 fallback, so a
    // sampler that throws must not be able to fail a layer open.
    const handle = await r.openStream(openOpts);
    expect(handle.frame.matrix).toEqual(
      makeEnuFrame(...centreLngLat(), 0).matrix,
    );
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain("failed");
    warn.mockRestore();
  });

  it("commits a layer opened BEFORE the plugin had a view, as soon as attach() runs", async () => {
    const trace: string[] = [];
    const { client } = makeFakeClient({ trace });
    let rays: PickRaySource | null = null;
    const r = makeRegistry({
      createClient: (_format) => client,
      getPickRays: () => rays,
      sampleGeoidHeight: async () => GEOID_M,
    });

    await r.openStream(openOpts);
    await flush();
    // No view yet: there are no corner rays to commit against.
    expect(trace).not.toContain("probe");

    rays = topDownRays();
    r.attach(new FakeView());
    await flush();
    // ...and no camera gesture was needed. Without this the layer would sit
    // empty until the user happened to move.
    expect(trace).toContain("probe");
    expect(trace).toContain("fetch");
  });

  it("admits a header with no EPSG that carries a bucket frame, and georeferences it through that frame", async () => {
    // Task 4: `epsg: null` WITH a frame descriptor is the positive contract
    // for a geographic source. Before this, the CRS gate refused it outright
    // and a PLATEAU stream could not be opened at all.
    const trace: string[] = [];
    const boxes: Array<readonly number[]> = [];
    const { client } = makeFakeClient({
      trace,
      boxes,
      epsg: null,
      frame: BUCKET_FRAME,
      extent: BUCKET_EXTENT,
    });
    const r = makeRegistry({
      createClient: (_format) => client,
      getPickRays: () =>
        topDownRaysAt(BUCKET_FRAME.lngDeg, BUCKET_FRAME.latDeg),
      sampleGeoidHeight: async () => GEOID_M,
    });

    const handle = await r.openStream(openOpts);
    await flush();

    const frame = localMetricFrameFromDescriptor(BUCKET_FRAME);
    // `toLngLat`: the header's bucket-metre extent read back as degrees.
    const bounds = handle.getBoundsGeodetic();
    const [west, south] = frame.toLngLat(BUCKET_EXTENT[0], BUCKET_EXTENT[1]);
    const [east, north] = frame.toLngLat(BUCKET_EXTENT[3], BUCKET_EXTENT[4]);
    expect(bounds?.west).toBeCloseTo(west, 12);
    expect(bounds?.south).toBeCloseTo(south, 12);
    expect(bounds?.east).toBeCloseTo(east, 12);
    expect(bounds?.north).toBeCloseTo(north, 12);
    // ONE TRANSFORM. `toSourceXY` put the camera footprint into the same
    // bucket space the index and the cell grid live in, so a camera centred on
    // the frame origin asks for a box centred on (0, 0) — and `toLngLat` of
    // that centre lands back on the camera. If the footprint and the index
    // disagreed, every commit would fetch the wrong cells.
    expect(boxes.length).toBeGreaterThan(0);
    const [minX, minY, maxX, maxY] = boxes[0]!;
    const cx = (minX! + maxX!) / 2;
    const cy = (minY! + maxY!) / 2;
    // Within a centimetre of the frame origin. Not exact, and not meant to be:
    // the residual is the four rays' intersection with the layer's ENU ground
    // plane, not the transform.
    expect(Math.hypot(cx, cy)).toBeLessThan(0.01);
    // And the transform itself round-trips to the last bit, so the footprint,
    // the cell centres and the index cannot drift apart.
    const [lng, lat] = frame.toLngLat(cx, cy);
    const [rx, ry] = frame.toMetric(lng, lat);
    expect(rx).toBeCloseTo(cx, 9);
    expect(ry).toBeCloseTo(cy, 9);
    // The rays span +-400 m, so the box is ~800 m on a side in BUCKET metres —
    // metres, not degrees, which is what makes the readout's units honest.
    expect(maxX! - minX!).toBeCloseTo(800, 0);
    expect(maxY! - minY!).toBeCloseTo(800, 0);
  });

  // `epsg: null` with NO frame is no contract at all — neither a metric CRS
  // nor a local frame names where the extent is — and 424242 is a code proj4
  // has no definition for. Both are still refused after task 4.
  it("refuses an unsupported CRS and terminates the worker", async () => {
    for (const epsg of [null, 424242]) {
      const trace: string[] = [];
      const { client, terminate } = makeFakeClient({ trace, epsg });
      const r = makeRegistry({
        createClient: (_format) => client,
        getPickRays: () => null,
      });
      await expect(r.openStream(openOpts)).rejects.toThrow(
        `Cannot georeference "L1": unsupported CRS (EPSG:${epsg ?? "unknown"})`,
      );
      expect(terminate).toHaveBeenCalledTimes(1);
      expect(r.handles()).toEqual([]);
      // Nothing was fetched, and the placement open never happened.
      expect(trace.filter((t) => t.startsWith("open:"))).toEqual([
        "open:undefined",
      ]);
    }
  });

  it("refuses a frame descriptor that is not a bucket frame", async () => {
    // The wire carries two differently tagged frames (`header.frame` is the
    // bucket index, `surfaceData.frame` is a cell's ENU origin) and both are
    // `{ lngDeg, latDeg, ... }`, so a descriptor of the wrong kind would be
    // read as bucket metres and place the whole layer by the wrong scale.
    // `kind` exists to be checked; this is where it is checked.
    const trace: string[] = [];
    const { client, terminate } = makeFakeClient({
      trace,
      epsg: null,
      frame: {
        kind: "enu",
        lngDeg: 139.6,
        latDeg: 35.46,
        heightM: 37,
      } as unknown as LocalMetricFrameDescriptor,
    });
    const r = makeRegistry({
      createClient: (_format) => client,
      getPickRays: () => null,
    });
    await expect(r.openStream(openOpts)).rejects.toThrow(
      `Cannot georeference "L1": frame descriptor of kind "enu", expected "local-metric"`,
    );
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(r.handles()).toEqual([]);
  });

  it("still refuses a foot-based CRS, frame descriptor or not", async () => {
    // EPSG:2263 (NY Long Island, US survey feet) HAS a proj4 definition, so
    // the code gate alone would admit it; the adapter's admission is what
    // refuses a non-metric CRS, and a frame on the header must not smuggle one
    // past it. A geographic source is admitted on its FRAME, never on a CRS
    // whose units are not metres.
    const trace: string[] = [];
    const { client, terminate } = makeFakeClient({
      trace,
      epsg: 2263,
      frame: BUCKET_FRAME,
      admission: {
        code: "non-metric-crs",
        message:
          "EPSG:2263 is not a metre-based CRS, so it cannot be streamed.",
      },
    });
    const r = makeRegistry({
      createClient: (_format) => client,
      getPickRays: () => null,
    });
    await expect(r.openStream(openOpts)).rejects.toThrow(
      "not a metre-based CRS",
    );
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(r.handles()).toEqual([]);
  });

  it("refuses an admission failure with the worker's own message, and terminates", async () => {
    const trace: string[] = [];
    const { client, terminate } = makeFakeClient({
      trace,
      admission: {
        code: "no-index",
        message: "This file has no spatial index, so it cannot be streamed.",
      },
    });
    const r = makeRegistry({
      createClient: (_format) => client,
      getPickRays: () => null,
    });
    await expect(r.openStream(openOpts)).rejects.toThrow(
      "This file has no spatial index",
    );
    expect(terminate).toHaveBeenCalledTimes(1);
  });

  it("refuses a header with no extent, and terminates", async () => {
    const trace: string[] = [];
    const { client, terminate } = makeFakeClient({ trace, extent: undefined });
    // `extent: undefined` in the fake means "use EXTENT", so nudge it to a
    // genuinely absent one.
    (client.send as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      async () => ({
        type: "opened",
        id: 0,
        header: { version: "2.0", epsg: EPSG },
        admission: null,
      }),
    );
    const r = makeRegistry({
      createClient: (_format) => client,
      getPickRays: () => null,
    });
    await expect(r.openStream(openOpts)).rejects.toThrow(
      "no usable geographical extent",
    );
    expect(terminate).toHaveBeenCalledTimes(1);
  });

  it("refuses a duplicate layer id without opening a worker", async () => {
    const trace: string[] = [];
    const { client } = makeFakeClient({ trace });
    const createClient = vi.fn((_format: string) => client);
    const r = makeRegistry({
      createClient,
      getPickRays: () => null,
      sampleGeoidHeight: async () => GEOID_M,
    });
    await r.openStream(openOpts);
    await expect(r.openStream(openOpts)).rejects.toThrow(
      'a layer with id "L1" is already registered',
    );
    expect(createClient).toHaveBeenCalledTimes(1);
  });

  it("seeds visibility and rules before the first commit", async () => {
    const trace: string[] = [];
    const { client } = makeFakeClient({ trace });
    const r = makeRegistry({
      createClient: (_format) => client,
      getPickRays: () => topDownRays(),
      sampleGeoidHeight: async () => GEOID_M,
    });

    const handle = await r.openStream({
      ...openOpts,
      rules: [
        {
          id: "r1",
          name: "roofs",
          color: "#ff0000",
          logic: "AND",
          conditions: [],
          enabled: true,
        },
      ],
      rulesEnabled: true,
      visible: false,
    });
    await flush();

    expect(handle.visible).toBe(false);
    // The fetch the initial commit dispatched carries the seeded rules — an
    // unseeded handle defaults to rulesEnabled:false and would bake no rule
    // colours into the very first cells (C10a/C10b ledger).
    const fetches = (
      client.sendStreaming as unknown as ReturnType<typeof vi.fn>
    ).mock.calls.map((c) => c[0] as Record<string, unknown>);
    expect(fetches.at(-1)).toMatchObject({ type: "fetch", rulesEnabled: true });
    expect((fetches.at(-1)!.rules as unknown[]).length).toBe(1);
  });

  it("seeds a colour expression before the first commit too", async () => {
    const trace: string[] = [];
    const { client } = makeFakeClient({ trace });
    const r = makeRegistry({
      createClient: (_format) => client,
      getPickRays: () => topDownRays(),
      sampleGeoidHeight: async () => GEOID_M,
    });

    await r.openStream({
      ...openOpts,
      rules: [
        {
          id: "r1",
          name: "roofs",
          color: "#ff0000",
          logic: "AND",
          conditions: [],
          enabled: true,
        },
      ],
      rulesEnabled: false,
      expression: ["get", "$base"],
    });
    await flush();

    const fetches = (
      client.sendStreaming as unknown as ReturnType<typeof vi.fn>
    ).mock.calls.map((c) => c[0] as Record<string, unknown>);
    expect(fetches.at(-1)).toMatchObject({
      type: "fetch",
      expression: ["get", "$base"],
    });
  });

  it("seeds hiddenTypes before the first commit, so the first cells arrive hidden", async () => {
    const trace: string[] = [];
    const { client } = makeFakeClient({ trace });
    const r = makeRegistry({
      createClient: (_format) => client,
      getPickRays: () => topDownRays(),
      sampleGeoidHeight: async () => GEOID_M,
    });

    const handle = await r.openStream({
      ...openOpts,
      hiddenTypes: ["Building"],
    });
    await flush();

    // Seeded on the handle, which pushes it to every cell it installs:
    // unseeded, the first cells would show what the user had hidden until
    // the next toggle.
    expect(handle.hiddenTypes).toEqual(["Building"]);
  });

  it("creates a CityParquet client for format 'cityparquet'", async () => {
    const trace: string[] = [];
    const { client } = makeFakeClient({ trace });
    const createClient = vi.fn((_format: string) => client);
    const r = makeRegistry({
      createClient,
      getPickRays: () => null,
      sampleGeoidHeight: async () => GEOID_M,
    });
    await r.openStream({ ...openOpts, format: "cityparquet" });
    expect(createClient).toHaveBeenCalledTimes(1);
    expect(createClient).toHaveBeenCalledWith("cityparquet");
  });

  it("creates a FlatCityBuf client when no format is given", async () => {
    const trace: string[] = [];
    const { client } = makeFakeClient({ trace });
    const createClient = vi.fn((_format: string) => client);
    const r = makeRegistry({
      createClient,
      getPickRays: () => null,
      sampleGeoidHeight: async () => GEOID_M,
    });
    await r.openStream(openOpts);
    expect(createClient).toHaveBeenCalledWith("flatcitybuf");
  });

  it("sends the source as one 'source' field on every open", async () => {
    const trace: string[] = [];
    const { client } = makeFakeClient({ trace });
    const r = makeRegistry({
      createClient: (_format) => client,
      getPickRays: () => null,
      sampleGeoidHeight: async () => GEOID_M,
    });
    const urls = ["https://example/a.parquet", "https://example/b.parquet"];
    await r.openStream({ id: "L2", format: "flatcitybuf", source: { urls } });
    const send = client.send as unknown as ReturnType<typeof vi.fn>;
    const opens = send.mock.calls
      .map((c) => c[0] as Record<string, unknown>)
      .filter((m) => m.type === "open");
    expect(opens).toHaveLength(2);
    for (const open of opens) {
      expect(open.source).toEqual({ urls });
      // One key for both opens, so the worker knows the second is the same
      // source even when the source is a (re-cloned) Blob.
      expect(open.sourceKey).toBe("L2");
      expect(open).not.toHaveProperty("url");
      expect(open).not.toHaveProperty("blob");
    }
  });

  it("sends the implicit-geometry sidecar's location on every open", async () => {
    const { client } = makeFakeClient({ trace: [] });
    const r = makeRegistry({
      createClient: (_format) => client,
      getPickRays: () => null,
      sampleGeoidHeight: async () => GEOID_M,
    });
    const implicitGeometries = {
      url: "https://example/implicit_geometries.parquet",
    };
    await r.openStream({
      id: "L3",
      format: "cityparquet",
      source: { url: "https://example/vegetation.parquet" },
      implicitGeometries,
    });
    const send = client.send as unknown as ReturnType<typeof vi.fn>;
    const opens = send.mock.calls
      .map((c) => c[0] as Record<string, unknown>)
      .filter((m) => m.type === "open");
    expect(opens.length).toBeGreaterThan(0);
    for (const open of opens) {
      expect(open.implicitGeometries).toEqual(implicitGeometries);
    }
  });

  it("registers the layer under the settle loop, and a LoD change forces a commit", async () => {
    const trace: string[] = [];
    const view = new FakeView();
    const { client } = makeFakeClient({ trace });
    const r = makeRegistry({
      createClient: (_format) => client,
      getPickRays: () => topDownRays(),
      sampleGeoidHeight: async () => GEOID_M,
    });
    r.attach(view);

    const handle = await r.openStream(openOpts);
    await flush();
    expect(r.getHandle("L1")).toBe(handle);

    const probesAfterOpen = trace.filter((t) => t === "probe").length;
    // No camera movement at all — hysteresis would skip this, so without the
    // forced commit the old LoD would stay resident indefinitely (B1).
    handle.setLod("manual", "2.2");
    await flush();
    expect(trace.filter((t) => t === "probe").length).toBe(probesAfterOpen + 1);

    // And it is under the settle loop: a user gesture commits it too.
    view.gesture();
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS + 50));
    expect(trace.filter((t) => t === "probe").length).toBe(probesAfterOpen + 2);

    r.remove("L1");
    expect(trace).toContain("terminate");
  });
});
