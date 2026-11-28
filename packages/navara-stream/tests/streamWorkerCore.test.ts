/**
 * The format-agnostic stream worker core, driven through a FAKE source
 * adapter: no FlatCityBuf reader, no module mocks, no `self` global. The core
 * owns the cell cache, bucketing, baking and the fetch/recolor/surfaces/evict
 * protocol; the adapter only opens, counts and decodes.
 *
 * `postMessage` is backed by `structuredClone(msg, {transfer})`, so the
 * transferred buffers really detach, exactly as in the browser.
 */
import { describe, it, expect } from "vitest";
import {
  dequantizeAll,
  parseCityObject,
  type BBox3,
  type CityJSONObject,
  type CityModel,
  type CityObject,
  type ImplicitTemplate,
  type Rule,
} from "@cityjson/navara-core";
import {
  errorOf,
  fetchConformance,
  harness,
  ofType,
} from "./support/workerHarness";
import { makeGrid, unionOfCellBounds } from "../src/tileGrid";
import type {
  AdmissionError,
  OpenedSource,
  OpenRequest,
  StreamSourceAdapter,
} from "../src/streamSourceAdapter";
import {
  assertCellGeometry,
  type WorkerRequest,
  type WorkerResponse,
} from "../src/workerProtocol";

/** 1000 m square in RD New: rootCell 1600, so level 2 cells are 400 m. */
const EXTENT: BBox3 = [0, 0, 0, 1000, 1000, 30];

/** One feature = one Building with a single 10 m roof quad centred at
 *  (cx, cy), decoded through core's real parser so it triangulates. */
function feature(id: string, cx: number, cy: number): CityModel {
  const vertices: [number, number, number][] = [
    [cx - 5, cy - 5, 0],
    [cx + 5, cy - 5, 0],
    [cx + 5, cy + 5, 10],
    [cx - 5, cy + 5, 10],
  ];
  const raw = {
    type: "Building",
    geometry: [
      {
        type: "MultiSurface",
        lod: "2",
        boundaries: [[[0, 1, 2, 3]]],
        semantics: { surfaces: [{ type: "RoofSurface" }], values: [0] },
      },
    ],
  } as unknown as CityJSONObject;
  const real = dequantizeAll(vertices, {
    scale: [1, 1, 1],
    translate: [0, 0, 0],
  });
  const obj: CityObject = parseCityObject(id, raw, real);
  return {
    sourceEncoding: "flatcitybuf",
    metadata: {},
    bbox: obj.bbox,
    objects: { [id]: obj },
    vertexCount: vertices.length,
  };
}

/** A Building with a LoD 1 block and a LoD 2 roof, both at (cx, cy). */
function twoLodFeature(id: string, cx: number, cy: number): CityModel {
  const vertices: [number, number, number][] = [
    [cx - 5, cy - 5, 0],
    [cx + 5, cy - 5, 0],
    [cx + 5, cy + 5, 10],
    [cx - 5, cy + 5, 10],
  ];
  const geometry = (lod: string, type: string) => ({
    type: "MultiSurface",
    lod,
    boundaries: [[[0, 1, 2, 3]]],
    semantics: { surfaces: [{ type }], values: [0] },
  });
  const raw = {
    type: "Building",
    attributes: { height: 10 },
    geometry: [geometry("1", "WallSurface"), geometry("2", "RoofSurface")],
  } as unknown as CityJSONObject;
  const real = dequantizeAll(vertices, {
    scale: [1, 1, 1],
    translate: [0, 0, 0],
  });
  const obj: CityObject = parseCityObject(id, raw, real);
  return {
    sourceEncoding: "cityparquet",
    metadata: {},
    bbox: obj.bbox,
    objects: { [id]: obj },
    vertexCount: vertices.length,
  };
}

/** `f` as a reader that skips geometry above `lod` returns it. */
function atOrBelow(f: CityModel, lod: string | null): CityModel {
  if (lod === null) return f;
  const objects: Record<string, CityObject> = {};
  for (const [id, obj] of Object.entries(f.objects)) {
    const surfaces = obj!.surfaces.filter(
      (s) => s.lod === null || Number(s.lod) <= Number(lod),
    );
    // The object's LoD is the highest it still carries, as the reader's.
    const lods = surfaces.flatMap((s) => (s.lod === null ? [] : [s.lod]));
    objects[id] = {
      ...obj!,
      surfaces,
      lod: lods.sort((a, b) => Number(b) - Number(a))[0] ?? null,
    };
  }
  return { ...f, objects };
}

type Box = readonly [number, number, number, number];

function intersects(b: BBox3 | null, q: Box): boolean {
  if (!b) return false;
  return b[0] <= q[2] && b[3] >= q[0] && b[1] <= q[3] && b[4] >= q[1];
}

interface FakeAdapter extends StreamSourceAdapter {
  readonly selectBBoxes: Box[];
  /** The `lod` of every `select`, in order. */
  readonly selectLods: (string | null)[];
  /** When set, `select` returns only surfaces at or below the requested
   *  LoD, as CityParquet's reader does. */
  filterLods: boolean;
  /** When set, `select` awaits this before yielding each feature — lets a
   *  test land a second request mid-traversal. */
  gate: Promise<void> | null;
  closed: number;
  /** Every request that reached `open`. */
  readonly opens: OpenRequest[];
  /** What the next `open` answers. */
  admission: AdmissionError | null;
  /** Per-url extents; a url not listed opens with EXTENT. */
  extents: Record<string, BBox3>;
  /** Per-url gates: an `open` of a listed url awaits its gate first. */
  openGates: Record<string, Promise<void>>;
  /** When set, the next `open` rejects with it. */
  openError: Error | null;
  /** When set, the header's up-front LoDs. */
  lods: string[] | undefined;
  /** When set, `select` throws (rather than returning) once its signal is
   *  aborted — as a real range reader does. */
  throwWhenAborted: boolean;
  /** When set, `select` stops yielding, without an error, once its signal is
   *  aborted — which the adapter contract also allows. */
  returnWhenAborted: boolean;
}

function fakeAdapter(features: CityModel[]): FakeAdapter {
  const adapter: FakeAdapter = {
    selectBBoxes: [],
    selectLods: [],
    filterLods: false,
    gate: null,
    closed: 0,
    opens: [],
    admission: null,
    openError: null,
    extents: {},
    openGates: {},
    lods: undefined,
    throwWhenAborted: false,
    returnWhenAborted: false,
    async open(req): Promise<OpenedSource> {
      adapter.opens.push(req);
      const url = "url" in req.source ? req.source.url : "";
      const gate = adapter.openGates[url];
      if (gate) await gate;
      if (adapter.openError) throw adapter.openError;
      return {
        header: {
          version: "fake",
          featuresCount: features.length,
          extent: adapter.extents[url] ?? EXTENT,
          referenceSystem: "EPSG:28992",
          epsg: 28992,
          ...(adapter.lods ? { lods: adapter.lods } : {}),
        },
        admission: adapter.admission,
      };
    },
    probe(bbox): Promise<number> {
      return Promise.resolve(
        features.filter((f) => intersects(f.bbox, bbox)).length + 100,
      );
    },
    async *select(bbox, { lod, signal }) {
      adapter.selectBBoxes.push(bbox);
      adapter.selectLods.push(lod);
      // Honours the bbox, like a real spatial index: only intersecting
      // features come back.
      for (const f of features) {
        if (adapter.gate) await adapter.gate;
        if (adapter.throwWhenAborted && signal.aborted) {
          throw new Error("read aborted");
        }
        if (adapter.returnWhenAborted && signal.aborted) return;
        if (intersects(f.bbox, bbox)) {
          yield adapter.filterLods ? atOrBelow(f, lod) : f;
        }
      }
    },
    appearance: () => undefined,
    bakeLod: (lod) => lod,
    close() {
      adapter.closed++;
    },
  };
  return adapter;
}

const MATCH_ALL: Rule = {
  id: "r1",
  name: "roof",
  color: "#ff0000",
  conditions: [],
  logic: "AND",
  enabled: true,
};

function fetchMsg(
  id: number,
  cells: string[],
  bbox: [number, number, number, number] = [0, 0, 1000, 1000],
): WorkerRequest {
  return {
    type: "fetch",
    id,
    bbox,
    level: 2,
    cells,
    lod: null,
    rules: [],
    rulesEnabled: false,
  };
}

describe("streamWorkerCore", () => {
  it("open posts 'opened' with the adapter's header and admission", async () => {
    const { posted, send } = harness(fakeAdapter([]));
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    const opened = posted.find(ofType("opened"));
    expect(opened).toMatchObject({
      id: 0,
      header: { version: "fake", epsg: 28992, extent: EXTENT },
      admission: null,
    });
  });

  it("probe posts 'probed' with the adapter's count", async () => {
    const { posted, send } = harness(
      fakeAdapter([feature("a", 100, 100), feature("b", 500, 100)]),
    );
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    await send({ type: "probe", id: 1, bbox: [0, 0, 1000, 1000] });
    expect(posted.find(ofType("probed"))).toEqual({
      type: "probed",
      id: 1,
      count: 102,
    });
  });

  it("fetch posts one 'cell' per requested non-empty cell, then 'done'", async () => {
    const { posted, send } = harness(
      fakeAdapter([
        feature("a", 100, 100), // 2/0/0
        feature("b", 500, 100), // 2/1/0
      ]),
    );
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    await send(fetchMsg(1, ["2/0/0", "2/1/0", "2/2/0"]));

    const cells = posted.filter(ofType("cell"));
    expect(cells.map((c) => c.key).sort()).toEqual(["2/0/0", "2/1/0"]);
    for (const c of cells) {
      assertCellGeometry(c.geometry);
      expect(c.geometry.triangleCount).toBe(2);
      expect(c.lodsSeen).toEqual(["2"]);
    }
    const byKey = new Map(cells.map((c) => [c.key, c]));
    expect(byKey.get("2/0/0")!.objects.map((o) => o.id)).toEqual(["a"]);
    expect(byKey.get("2/1/0")!.objects.map((o) => o.id)).toEqual(["b"]);
    expect(posted.at(-1)).toEqual({ type: "done", id: 1 });
  });

  it("a fetch superseded by a second fetch posts an aborted error and leaves nothing cached", async () => {
    const adapter = fakeAdapter([
      feature("a", 100, 100), // 2/0/0
      feature("b", 500, 100), // 2/1/0
    ]);
    const { posted, send } = harness(adapter);
    await send({ type: "open", id: 0, source: { url: "fake://x" } });

    let release!: () => void;
    adapter.gate = new Promise((r) => (release = r));
    const first = send(fetchMsg(1, ["2/0/0"]));
    // The first fetch is parked inside the traversal; a second one (for a
    // cell that does NOT hold 'a') supersedes it.
    adapter.gate = null;
    const second = send(fetchMsg(2, ["2/1/0"]));
    release();
    await Promise.all([first, second]);

    const err = posted.find(
      (m): m is Extract<WorkerResponse, { type: "error" }> =>
        m.type === "error" && m.id === 1,
    );
    expect(err).toMatchObject({ aborted: true });
    expect(
      posted.filter(ofType("cell")).filter((c) => c.id === 1),
    ).toHaveLength(0);

    await send({ type: "surfaces", id: 3, objectId: "a" });
    const notFound = posted.find(
      (m): m is Extract<WorkerResponse, { type: "error" }> =>
        m.type === "error" && m.id === 3,
    );
    expect(notFound?.code).toBe("not-found");
  });

  it("a superseded fetch whose read throws on its aborted signal reports aborted", async () => {
    const adapter = fakeAdapter([feature("a", 100, 100)]);
    adapter.throwWhenAborted = true;
    const { posted, send } = harness(adapter);
    await send({ type: "open", id: 0, source: { url: "fake://x" } });

    let release!: () => void;
    adapter.gate = new Promise((r) => (release = r));
    const first = send(fetchMsg(1, ["2/0/0"]));
    adapter.gate = null;
    const second = send(fetchMsg(2, ["2/0/0"]));
    await second; // the newer request finishes; its controller is not aborted
    release();
    await first;

    const err = posted.find(
      (m): m is Extract<WorkerResponse, { type: "error" }> =>
        m.type === "error" && m.id === 1,
    );
    // Judged by fetch 1's OWN signal, not by whichever request is current.
    expect(err).toMatchObject({ message: "read aborted", aborted: true });
  });

  it("surfaces answers from the cache, and 'not-found' once the cell is evicted", async () => {
    const { posted, send } = harness(fakeAdapter([feature("a", 100, 100)]));
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    await send(fetchMsg(1, ["2/0/0"]));

    await send({ type: "surfaces", id: 2, objectId: "a" });
    const data = posted.find(ofType("surfaceData"));
    expect(data?.objectId).toBe("a");
    expect(data?.surfaces.length).toBeGreaterThan(0);
    // A PROJECTED source's cached rings are still in its source CRS, so there
    // is no local frame to name. `null` says exactly that.
    expect(data?.frame).toBeNull();

    await send({ type: "evict", id: 3, cells: ["2/0/0"] });
    await send({ type: "surfaces", id: 4, objectId: "a" });
    const err = posted.find(
      (m): m is Extract<WorkerResponse, { type: "error" }> =>
        m.type === "error" && m.id === 4,
    );
    expect(err?.code).toBe("not-found");
  });

  it("recolor posts 'recolored' for cached cells only", async () => {
    const { posted, send } = harness(fakeAdapter([feature("a", 100, 100)]));
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    await send(fetchMsg(1, ["2/0/0"]));
    const cell = posted.find(ofType("cell"))!;

    await send({
      type: "recolor",
      id: 2,
      cells: ["2/0/0", "2/3/3"],
      rules: [MATCH_ALL],
      rulesEnabled: true,
    });
    const recolored = posted.filter(ofType("recolored"));
    expect(recolored.map((r) => r.key)).toEqual(["2/0/0"]);
    expect(recolored[0]!.ruleColors.length).toBe(
      cell.geometry.slotObjects.length * 3,
    );
    expect(posted.at(-1)).toEqual({ type: "done", id: 2 });
  });

  it("bakes a colour expression, over the rules, on fetch and on recolor", async () => {
    const { posted, send } = harness(fakeAdapter([feature("a", 100, 100)]));
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    // Every surface pure red, whatever its type: the rules (off) are ignored.
    await send({
      ...(fetchMsg(1, ["2/0/0"]) as Extract<WorkerRequest, { type: "fetch" }>),
      expression: "#ff0000",
    });
    const cell = posted.find(ofType("cell"))!;
    expect([...cell.geometry.ruleColors!.slice(0, 3)]).toEqual([1, 0, 0]);

    await send({
      type: "recolor",
      id: 2,
      cells: ["2/0/0"],
      rules: [],
      rulesEnabled: false,
      expression: ["to-color", ["get", "$base"]],
    });
    const recolored = posted.find(ofType("recolored"))!;
    expect([...recolored.ruleColors]).toEqual([...cell.geometry.baseColors]);

    // An expression that does not compile keeps the base colours.
    await send({
      type: "recolor",
      id: 3,
      cells: ["2/0/0"],
      rules: [MATCH_ALL],
      rulesEnabled: true,
      expression: ["frobnicate"],
    });
    const last = posted.filter(ofType("recolored")).at(-1)!;
    expect([...last.ruleColors]).toEqual([...cell.geometry.baseColors]);
  });

  it("folds the header's up-front LoDs into every cell's lodsSeen", async () => {
    const adapter = fakeAdapter([feature("a", 100, 100)]);
    adapter.lods = ["1.2", "2"];
    const bakeLods: (readonly string[])[] = [];
    const base = adapter.bakeLod;
    adapter.bakeLod = (lod, seen) => {
      bakeLods.push(seen);
      return base(lod, seen);
    };
    const { posted, send } = harness(adapter);
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    await send(fetchMsg(1, ["2/0/0"]));

    const cell = posted.find(ofType("cell"))!;
    expect([...cell.lodsSeen].sort()).toEqual(["1.2", "2"]);
    // Baking still reads the cell's OWN LoDs.
    expect(bakeLods).toEqual([["2"]]);
  });

  it("a fetch bakes every requested cell complete, not only its part inside the view", async () => {
    // Cell 2/1/0 spans x 400..800; the view reaches only x 600, so 'e'
    // (centred at x 700, owned by 2/1/0) lies outside it.
    const adapter = fakeAdapter([
      feature("a", 100, 100),
      feature("e", 700, 100),
    ]);
    const { posted, send } = harness(adapter);
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    await send(fetchMsg(1, ["2/0/0", "2/1/0"], [0, 0, 600, 400]));

    // The query is the union of the requested cells, not the view.
    expect(adapter.selectBBoxes).toEqual([
      unionOfCellBounds(makeGrid(EXTENT), ["2/0/0", "2/1/0"]),
    ]);
    expect(adapter.selectBBoxes[0]).toEqual([0, 0, 800, 400]);
    const k = posted.filter(ofType("cell")).find((c) => c.key === "2/1/0");
    expect(k?.objects.map((o) => o.id)).toEqual(["e"]);
  });

  it("a fetch for no cells answers 'done' without a traversal", async () => {
    const adapter = fakeAdapter([feature("a", 100, 100)]);
    const { posted, send } = harness(adapter);
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    await send(fetchMsg(1, []));
    expect(adapter.selectBBoxes).toEqual([]);
    expect(posted.at(-1)).toEqual({ type: "done", id: 1 });
  });

  it("buckets by the adapter's ownership: 'feature' keeps a family in one cell", async () => {
    // One model, two objects: 'p' centred in 2/0/0 and 'q' centred in 2/1/0;
    // the model's bbox (x 95..485) is centred in 2/0/0.
    const p = feature("p", 100, 100);
    const q = feature("q", 480, 100);
    const fam: CityModel = {
      ...p,
      bbox: [95, 95, 0, 485, 105, 10],
      objects: { ...p.objects, ...q.objects },
    };
    const adapter = Object.assign(fakeAdapter([fam]), {
      ownership: "feature" as const,
    });
    const { posted, send } = harness(adapter);
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    await send(fetchMsg(1, ["2/0/0", "2/1/0"]));

    const cells = posted.filter(ofType("cell"));
    expect(cells.map((c) => c.key)).toEqual(["2/0/0"]);
    expect(cells[0]!.objects.map((o) => o.id).sort()).toEqual(["p", "q"]);
  });

  it("bakes a PROJECTED source to pinned ENU positions and normals", async () => {
    // A baseline PIN: a projected source — RD New here, and every
    // FlatCityBuf source — goes through proj4 vertex by vertex into the
    // cell's ENU frame. Positions to the centimetre, normals to 1e-4 in each
    // component.
    const { posted, send } = harness(fakeAdapter([feature("a", 100, 100)]));
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    await send(fetchMsg(1, ["2/0/0"]));
    const cell = posted.filter(ofType("cell"))[0]!;
    expect(cell.geometry.triangleCount).toBe(2);
    // `+ 0` normalises -0, which `toFixed` keeps and `toEqual` distinguishes.
    // Compared as the triangle soup the indices expand to: the pin was taken
    // before the geometry was indexed, and the corners are the same.
    const soup = (a: Float32Array) =>
      [...cell.geometry.indices].flatMap((v) => [
        ...a.subarray(v * 3, v * 3 + 3),
      ]);
    const round = (a: Float32Array, dp: number) =>
      soup(a).map((v) => Number(v.toFixed(dp)) + 0);
    // EPSG:28992 -> WGS84 -> ENU about the 2/0/0 cell centre (200, 200): the
    // 10 m roof quad sits ~97 m west and ~102 m south of it, and the ring is
    // wound so its normal points up-and-north.
    expect(round(cell.geometry.positions, 2)).toEqual([
      -92.2, -97.46, 10, -102.18, -97.74, 10, -101.91, -107.72, 0, -101.91,
      -107.72, 0, -91.93, -107.45, 0, -92.2, -97.46, 10,
    ]);
    // The normal is taken from the placed ENU corners, so it carries the grid
    // convergence at the roof (about 1.6 degrees this far west of RD's
    // central meridian). The cross product of the corners above gives
    // (0.0198, -0.7074, 0.7065) to their 2-decimal rounding.
    expect(round(cell.geometry.normals, 4)).toEqual([
      0.0196, -0.7073, 0.7066, 0.0196, -0.7073, 0.7066, 0.0196, -0.7073, 0.7066,
      0.0196, -0.7073, 0.7066, 0.0196, -0.7073, 0.7066, 0.0196, -0.7073, 0.7066,
    ]);
  });

  it("carries a cell's implicit geometry as instances, each shared buffer transferred once", async () => {
    // Two trees on one template in one cell: one entry, two instances, and the
    // template arrays it shares appear once in the transfer list (a repeated
    // buffer would make `structuredClone` throw).
    const v = (x: number, y: number, z: number): [number, number, number] => [
      x,
      y,
      z,
    ];
    const template: ImplicitTemplate = {
      id: 0,
      name: null,
      lod: "2",
      surfaces: [
        {
          type: "RoofSurface",
          rings: [[v(-1, -1, 6), v(1, -1, 6), v(1, 1, 6), v(-1, 1, 6)]],
          attributes: {},
          lod: "2",
        },
      ],
    };
    const tree = (id: string, x: number): CityObject => ({
      id,
      objectType: "SolitaryVegetationObject",
      attributes: {},
      surfaces: [],
      bbox: [x - 1, 99, 0, x + 1, 101, 6],
      children: [],
      parents: [],
      lod: "2",
      implicitGeometry: {
        templateId: 0,
        referencePoint: v(x, 100, 0),
        transformationMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      },
    });
    const model: CityModel = {
      sourceEncoding: "flatcitybuf",
      metadata: {},
      bbox: [99, 99, 0, 121, 101, 6],
      objects: { t1: tree("t1", 100), t2: tree("t2", 120) },
      vertexCount: 0,
      implicitTemplates: new Map([[0, template]]),
    };
    const { posted, send } = harness(fakeAdapter([model]));
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    await send(fetchMsg(1, ["2/0/0"]));
    expect(posted.find(errorOf(1))).toBeUndefined();
    const cell = posted.filter(ofType("cell"))[0]!;
    assertCellGeometry(cell.geometry);
    const instanced = cell.geometry.instanced!;
    expect(instanced).toHaveLength(1);
    expect(instanced[0]!.count).toBe(2);
    expect(instanced[0]!.matrices).toHaveLength(32);
    expect(cell.geometry.triangleCount).toBe(4);
    expect(cell.geometry.indices).toHaveLength(0);
    expect(cell.objects.map((o) => o.id).sort()).toEqual(["t1", "t2"]);
  });

  it("bakes a cell styled per instance and colours each instance whole, on fetch and on recolor", async () => {
    const v = (x: number, y: number, z: number): [number, number, number] => [
      x,
      y,
      z,
    ];
    const face = (type: "RoofSurface" | "WallSurface", z: number) => ({
      type,
      rings: [[v(-1, -1, z), v(1, -1, z), v(1, 1, z + 1), v(-1, 1, z + 1)]],
      attributes: {},
      lod: "2",
    });
    const template: ImplicitTemplate = {
      id: 0,
      name: null,
      lod: "2",
      surfaces: [face("WallSurface", 0), face("RoofSurface", 6)],
    };
    const tree = (id: string, x: number): CityObject => ({
      id,
      objectType: "SolitaryVegetationObject",
      attributes: {},
      surfaces: [],
      bbox: [x - 1, 99, 0, x + 1, 101, 7],
      children: [],
      parents: [],
      lod: "2",
      implicitGeometry: {
        templateId: 0,
        referencePoint: v(x, 100, 0),
        transformationMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      },
    });
    const model: CityModel = {
      sourceEncoding: "flatcitybuf",
      metadata: {},
      bbox: [99, 99, 0, 121, 101, 7],
      objects: { t1: tree("t1", 100), t2: tree("t2", 120) },
      vertexCount: 0,
      implicitTemplates: new Map([[0, template]]),
    };
    const { posted, send } = harness(fakeAdapter([model]));
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    await send({
      ...fetchMsg(1, ["2/0/0"]),
      rules: [MATCH_ALL],
      rulesEnabled: true,
      templateStyle: "instance",
    } as WorkerRequest);
    expect(posted.find(errorOf(1))).toBeUndefined();
    const g = posted.filter(ofType("cell"))[0]!.geometry;
    assertCellGeometry(g);
    expect(g.templateStyle).toBe("instance");
    // The template's two surfaces once, then one slot per tree.
    expect(g.slotObjects).toHaveLength(4);
    const entry = g.instanced![0]!;
    expect(entry.templateSlotBase).toBe(0);
    const red = g.ruleColors!;
    for (const slot of entry.slotBase) {
      expect(red[slot * 3]).toBeCloseTo(1, 6);
      expect(red[slot * 3 + 1]).toBe(0);
    }
    // The roof rule never paints the template's own slots.
    expect([...red.subarray(0, 6)]).toEqual([...g.baseColors.subarray(0, 6)]);
    await send({
      type: "recolor",
      id: 2,
      cells: ["2/0/0"],
      rules: [],
      rulesEnabled: false,
    });
    const back = posted.filter(ofType("recolored")).at(-1)!.ruleColors;
    expect(Number.isNaN(back[entry.slotBase[0]! * 3]!)).toBe(true);
    await send({
      type: "recolor",
      id: 3,
      cells: ["2/0/0"],
      rules: [MATCH_ALL],
      rulesEnabled: true,
    });
    const again = posted.filter(ofType("recolored")).at(-1)!.ruleColors;
    expect(again[entry.slotBase[1]! * 3]).toBeCloseTo(1, 6);
  });

  it("close closes the adapter and clears the cache", async () => {
    const adapter = fakeAdapter([feature("a", 100, 100)]);
    const { posted, send } = harness(adapter);
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    await send(fetchMsg(1, ["2/0/0"]));
    await send({ type: "close", id: 2 });
    expect(adapter.closed).toBe(1);

    await send({ type: "open", id: 3, source: { url: "fake://x" } });
    // A closed source is opened afresh, even under the same url.
    expect(adapter.opens).toHaveLength(2);
    await send({ type: "surfaces", id: 4, objectId: "a" });
    const err = posted.find(
      (m): m is Extract<WorkerResponse, { type: "error" }> =>
        m.type === "error" && m.id === 4,
    );
    expect(err?.code).toBe("not-found");
  });
});

/** A cell message with order-free fields: per object, the multiset of its
 *  triangles (each vertex's position, normal and base colour), so cells
 *  whose objects came from reads in another order compare equal. */
function canonical(cells: Iterable<Extract<WorkerResponse, { type: "cell" }>>) {
  const out = new Map<string, unknown>();
  for (const c of cells) {
    const g = c.geometry;
    const tris = new Map<string, string[]>();
    for (let t = 0; t < g.triangleCount; t++) {
      const verts: string[] = [];
      let obj = "";
      for (let k = 0; k < 3; k++) {
        const v = g.indices[t * 3 + k]!;
        const slot = g.slots[v]!;
        obj = g.objectKeys[g.slotObjects[slot]!]!;
        verts.push(
          [
            ...g.positions.subarray(v * 3, v * 3 + 3),
            ...g.normals.subarray(v * 3, v * 3 + 3),
            ...g.baseColors.subarray(slot * 3, slot * 3 + 3),
          ].join(","),
        );
      }
      const list = tris.get(obj) ?? [];
      list.push(verts.sort().join("|"));
      tris.set(obj, list);
    }
    out.set(c.key, {
      objects: [...c.objects].sort((a, b) => a.id.localeCompare(b.id)),
      triangles: [...tris].map(([id, l]) => [id, l.sort()]).sort(),
      retainedBytes: c.retainedBytes,
      lodsSeen: [...c.lodsSeen].sort(),
      surfaceAttrKeys: [...c.surfaceAttrKeys].sort(),
      frame: c.frame,
      appearanceThemes: c.appearanceThemes,
      objectTypes: [...g.objectTypes].sort(),
    });
  }
  return out;
}

describe("streamWorkerCore feature store across levels", () => {
  // The grid over EXTENT has a 1600 m root: level 1 cells are 800 m, level
  // 2 cells 400 m, level 3 cells 200 m.
  const at = (
    id: number,
    level: number,
    cells: string[],
    lod: string | null = "2",
  ): WorkerRequest => ({
    type: "fetch",
    id,
    bbox: [0, 0, 1000, 1000],
    level,
    cells,
    lod,
    rules: [],
    rulesEnabled: false,
  });
  const cellsOf = (posted: WorkerResponse[], id: number) =>
    posted.filter(ofType("cell")).filter((c) => c.id === id);
  function parquetLike(features: CityModel[]): FakeAdapter {
    const adapter = fakeAdapter(features);
    adapter.filterLods = true;
    adapter.heldCeiling = (lod) => lod;
    return adapter;
  }

  /** A Building at (cx - 20, cy) with a part at (cx + 20, cy), as one
   *  feature: its bbox centre is (cx, cy). */
  function family(id: string, cx: number, cy: number): CityModel {
    const a = twoLodFeature(id, cx - 20, cy);
    const b = twoLodFeature(`${id}-part`, cx + 20, cy);
    const bbox: BBox3 = [
      Math.min(a.bbox![0], b.bbox![0]),
      Math.min(a.bbox![1], b.bbox![1]),
      Math.min(a.bbox![2], b.bbox![2]),
      Math.max(a.bbox![3], b.bbox![3]),
      Math.max(a.bbox![4], b.bbox![4]),
      Math.max(a.bbox![5], b.bbox![5]),
    ];
    return { ...a, bbox, objects: { ...a.objects, ...b.objects } };
  }

  const FEATURES = [
    twoLodFeature("a", 100, 100),
    twoLodFeature("b", 500, 100),
    twoLodFeature("c", 100, 500),
    twoLodFeature("d", 700, 700),
  ];
  const LEVEL_2 = ["2/0/0", "2/1/0", "2/0/1", "2/1/1"];

  async function fresh(features: CityModel[], msg: WorkerRequest) {
    const { posted, send } = harness(parquetLike(features));
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    await send(msg);
    return posted;
  }

  it("answers a finer level from the coarser cell it read, exactly as a fresh read", async () => {
    const adapter = parquetLike(FEATURES);
    const { posted, send } = harness(adapter);
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    await send(at(1, 1, ["1/0/0"]));
    await send(at(2, 2, LEVEL_2));
    expect(adapter.selectLods).toEqual(["2"]);
    const expected = cellsOf(await fresh(FEATURES, at(2, 2, LEVEL_2)), 2);
    expect(expected).toHaveLength(4);
    expect(cellsOf(posted, 2)).toEqual(expected);
  });

  it("answers from a cell read two levels up", async () => {
    const adapter = parquetLike(FEATURES);
    const { posted, send } = harness(adapter);
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    await send(at(1, 0, ["0/0/0"]));
    await send(at(2, 2, LEVEL_2));
    expect(adapter.selectLods).toEqual(["2"]);
    expect(cellsOf(posted, 2)).toEqual(
      cellsOf(await fresh(FEATURES, at(2, 2, LEVEL_2)), 2),
    );
  });

  it("answers a coarser cell from its four children", async () => {
    const adapter = parquetLike(FEATURES);
    const { posted, send } = harness(adapter);
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    await send(at(1, 2, LEVEL_2));
    await send(at(2, 1, ["1/0/0"]));
    expect(adapter.selectLods).toEqual(["2"]);
    const expected = cellsOf(await fresh(FEATURES, at(2, 1, ["1/0/0"])), 2);
    expect(expected).toHaveLength(1);
    expect(canonical(cellsOf(posted, 2))).toEqual(canonical(expected));
  });

  it("answers a coarser cell from children read two levels down", async () => {
    const adapter = parquetLike(FEATURES);
    const { posted, send } = harness(adapter);
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    const level3: string[] = [];
    for (let c = 0; c < 4; c++) {
      for (let r = 0; r < 4; r++) level3.push(`3/${c}/${r}`);
    }
    await send(at(1, 3, level3));
    await send(at(2, 1, ["1/0/0"]));
    expect(adapter.selectLods).toEqual(["2"]);
    expect(canonical(cellsOf(posted, 2))).toEqual(
      canonical(cellsOf(await fresh(FEATURES, at(2, 1, ["1/0/0"])), 2)),
    );
  });

  it("reads a coarser cell whole when one of its children is missing", async () => {
    const adapter = parquetLike(FEATURES);
    const { send } = harness(adapter);
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    await send(at(1, 2, ["2/0/0", "2/1/0", "2/0/1"]));
    await send(at(2, 1, ["1/0/0"]));
    expect(adapter.selectLods).toEqual(["2", "2"]);
    expect(adapter.selectBBoxes.at(-1)).toEqual(
      unionOfCellBounds(makeGrid(EXTENT), ["1/0/0"]),
    );
  });

  it("does not answer from a coarser cell read below the LoD", async () => {
    const adapter = parquetLike(FEATURES);
    const { send } = harness(adapter);
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    await send(at(1, 1, ["1/0/0"], "1"));
    await send(at(2, 2, ["2/0/0"], "2"));
    await send(at(3, 2, ["2/1/0"], "1"));
    expect(adapter.selectLods).toEqual(["1", "2"]);
  });

  it("re-owns a feature by its own bbox at the new level", async () => {
    // The family straddles x = 400: its building is in 2/0/0, its part in
    // 2/1/0, and the feature (bbox centre x = 400) belongs to 2/1/0.
    const features = [family("f", 400, 100), twoLodFeature("a", 100, 100)];
    for (const ownership of ["feature", "object"] as const) {
      const adapter = parquetLike(features);
      Object.assign(adapter, { ownership });
      const { posted, send } = harness(adapter);
      await send({ type: "open", id: 0, source: { url: "fake://x" } });
      await send(at(1, 1, ["1/0/0"]));
      await send(at(2, 2, ["2/0/0", "2/1/0"]));
      expect(adapter.selectLods).toEqual(["2"]);

      const reference = parquetLike(features);
      Object.assign(reference, { ownership });
      const direct = harness(reference);
      await direct.send({ type: "open", id: 0, source: { url: "fake://x" } });
      await direct.send(at(2, 2, ["2/0/0", "2/1/0"]));
      expect(cellsOf(posted, 2)).toEqual(cellsOf(direct.posted, 2));
    }
  });

  it("joins children read at different ceilings for a LoD they all cover", async () => {
    const adapter = parquetLike(FEATURES);
    const { posted, send } = harness(adapter);
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    await send(at(1, 2, ["2/0/0", "2/1/0"], "2"));
    await send(at(2, 2, ["2/0/1", "2/1/1"], "1"));
    await send(at(3, 1, ["1/0/0"], "1"));
    expect(adapter.selectLods).toEqual(["2", "1"]);
    expect(canonical(cellsOf(posted, 3))).toEqual(
      canonical(cellsOf(await fresh(FEATURES, at(3, 1, ["1/0/0"], "1")), 3)),
    );
    await send(at(4, 1, ["1/0/0"], "2"));
    expect(adapter.selectLods).toEqual(["2", "1", "2"]);
  });

  it("joins direct children with a child answered by its own children", async () => {
    const adapter = parquetLike(FEATURES);
    const { posted, send } = harness(adapter);
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    await send(at(1, 2, ["2/0/0", "2/1/0", "2/0/1"]));
    await send(at(2, 3, ["3/2/2", "3/3/2", "3/2/3", "3/3/3"]));
    await send(at(3, 1, ["1/0/0"]));
    expect(adapter.selectLods).toEqual(["2", "2"]);
    expect(canonical(cellsOf(posted, 3))).toEqual(
      canonical(cellsOf(await fresh(FEATURES, at(3, 1, ["1/0/0"])), 3)),
    );
  });

  it("answers across levels only the same LoD for a source that states no ceiling", async () => {
    const adapter = fakeAdapter(FEATURES);
    const { send } = harness(adapter);
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    await send(at(1, 1, ["1/0/0"], "2"));
    await send(at(2, 2, ["2/0/0"], "2"));
    await send(at(3, 2, ["2/1/0"], "1"));
    expect(adapter.selectLods).toEqual(["2", "1"]);
  });

  it("joins a feature cut across children back whole under object ownership", async () => {
    const features = [family("f", 400, 100), twoLodFeature("a", 100, 100)];
    const adapter = parquetLike(features);
    const { posted, send } = harness(adapter);
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    await send(at(1, 2, LEVEL_2));
    await send(at(2, 1, ["1/0/0"]));
    expect(adapter.selectLods).toEqual(["2"]);
    expect(canonical(cellsOf(posted, 2))).toEqual(
      canonical(cellsOf(await fresh(features, at(2, 1, ["1/0/0"])), 2)),
    );
  });

  it("drops empty held cells over its budget too", async () => {
    const adapter = parquetLike(FEATURES);
    const { send } = harness(adapter, { featureByteBudget: 100 });
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    await send(at(1, 3, ["3/7/7"]));
    await send(at(2, 3, ["3/7/6"]));
    await send(at(3, 3, ["3/6/7"]));
    await send(at(4, 3, ["3/7/7"]));
    expect(adapter.selectLods).toEqual(["2", "2", "2", "2"]);
  });

  it("keeps the cells it answered from, though over its budget", async () => {
    const adapter = parquetLike(FEATURES);
    const { send } = harness(adapter, { featureByteBudget: 1 });
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    await send(at(1, 1, ["1/0/0"]));
    await send(at(2, 2, ["2/0/0"]));
    await send(at(3, 2, ["2/1/0"]));
    expect(adapter.selectLods).toEqual(["2"]);
  });
});

describe("streamWorkerCore — reopening", () => {
  for (const failure of ["refused", "throws"] as const) {
    it(`an open of another source that ${failure} leaves nothing of the previous one`, async () => {
      const adapter = fakeAdapter([feature("a", 100, 100)]);
      const { posted, send } = harness(adapter);
      await send({ type: "open", id: 0, source: { url: "fake://x" } });
      await send(fetchMsg(1, ["2/0/0"]));
      expect(posted.filter(ofType("cell"))).toHaveLength(1);

      if (failure === "refused") {
        adapter.admission = { code: "no-index", message: "refused" };
      } else {
        adapter.openError = new Error("unreadable");
      }
      await send({ type: "open", id: 2, source: { url: "fake://y" } });

      await send({ type: "surfaces", id: 3, objectId: "a" });
      expect(posted.find(errorOf(3))?.code).toBe("not-found");
      await send(fetchMsg(4, ["2/0/0"]));
      expect(posted.find(errorOf(4))?.message).toBe("no file open");
      // The previous source's adapter state is closed too.
      expect(adapter.closed).toBe(1);
    });
  }

  it("a second open of the same url does not reopen the adapter", async () => {
    const adapter = fakeAdapter([]);
    const { posted, send } = harness(adapter);
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    await send({
      type: "open",
      id: 1,
      source: { url: "fake://x" },
      heightOffset: 40,
    });
    expect(adapter.opens).toHaveLength(1);
    const opened = posted.filter(ofType("opened"));
    expect(opened.map((o) => o.id)).toEqual([0, 1]);
    expect(opened[1]!.header).toEqual(opened[0]!.header);
    expect(opened[1]!.admission).toBeNull();
    expect(adapter.closed).toBe(0);
  });

  it("the same-source reopen re-establishes the placement with its own heightOffset", async () => {
    const reopened = harness(fakeAdapter([feature("a", 100, 100)]));
    await reopened.send({ type: "open", id: 0, source: { url: "fake://x" } });
    await reopened.send({
      type: "open",
      id: 1,
      source: { url: "fake://x" },
      heightOffset: 40,
    });
    await reopened.send(fetchMsg(2, ["2/0/0"]));

    const direct = harness(fakeAdapter([feature("a", 100, 100)]));
    await direct.send({
      type: "open",
      id: 0,
      source: { url: "fake://x" },
      heightOffset: 40,
    });
    await direct.send(fetchMsg(2, ["2/0/0"]));

    const unshifted = harness(fakeAdapter([feature("a", 100, 100)]));
    await unshifted.send({ type: "open", id: 0, source: { url: "fake://x" } });
    await unshifted.send(fetchMsg(2, ["2/0/0"]));

    const positions = (h: { posted: WorkerResponse[] }) => [
      ...h.posted.find(ofType("cell"))!.geometry.positions,
    ];
    expect(positions(reopened)).toEqual(positions(direct));
    expect(positions(reopened)).not.toEqual(positions(unshifted));
  });

  it("without a sourceKey, keys a url list by its urls, and never matches a Blob", async () => {
    const adapter = fakeAdapter([]);
    const { send } = harness(adapter);
    await send({ type: "open", id: 0, source: { urls: ["u1", "u2"] } });
    await send({ type: "open", id: 1, source: { urls: ["u1", "u2"] } });
    expect(adapter.opens).toHaveLength(1);
    // A url is not the same source as a url list whose urls join to it.
    await send({ type: "open", id: 2, source: { url: "u1\nu2" } });
    expect(adapter.opens).toHaveLength(2);

    // postMessage structured-clones every request, so two opens of one file
    // never deliver the same Blob object: with no key they are two sources.
    await send({ type: "open", id: 3, source: { blob: new Blob(["x"]) } });
    await send({ type: "open", id: 4, source: { blob: new Blob(["x"]) } });
    expect(adapter.opens).toHaveLength(4);
  });

  it("the same sourceKey is one source, even when each open delivers a new Blob", async () => {
    const adapter = fakeAdapter([]);
    const { send } = harness(adapter);
    // What structured cloning does to the registry's two opens: equal
    // bytes, distinct objects.
    await send({
      type: "open",
      id: 0,
      source: { blob: new Blob(["x"]) },
      sourceKey: "L1",
    });
    await send({
      type: "open",
      id: 1,
      source: { blob: new Blob(["x"]) },
      sourceKey: "L1",
      heightOffset: 40,
    });
    expect(adapter.opens).toHaveLength(1);
    await send({
      type: "open",
      id: 2,
      source: { blobs: [new Blob(["x"])] },
      sourceKey: "L1",
    });
    expect(adapter.opens).toHaveLength(1);
  });

  it("a different sourceKey is another source, even under the same url", async () => {
    const adapter = fakeAdapter([]);
    const { send } = harness(adapter);
    await send({
      type: "open",
      id: 0,
      source: { url: "fake://x" },
      sourceKey: "L1",
    });
    await send({
      type: "open",
      id: 1,
      source: { url: "fake://x" },
      sourceKey: "L2",
    });
    expect(adapter.opens).toHaveLength(2);
    expect(adapter.closed).toBe(1);
  });

  it("overlapping opens of different sources end on the LATER one, whichever resolves first", async () => {
    const OTHER: BBox3 = [10000, 10000, 0, 11000, 11000, 30];
    const adapter = fakeAdapter([]);
    adapter.extents["fake://y"] = OTHER;
    let releaseX!: () => void;
    adapter.openGates["fake://x"] = new Promise((r) => (releaseX = r));
    const { posted, send } = harness(adapter);

    // x is still being read when y is asked for; x resolves LAST.
    const x = send({ type: "open", id: 0, source: { url: "fake://x" } });
    const y = send({ type: "open", id: 1, source: { url: "fake://y" } });
    await new Promise((r) => setTimeout(r, 0));
    releaseX();
    await Promise.all([x, y]);
    expect(posted.filter(ofType("opened")).map((o) => o.id)).toEqual([0, 1]);

    // The grid is y's...
    await send(fetchMsg(2, ["2/0/0"]));
    expect(adapter.selectBBoxes).toEqual([
      unionOfCellBounds(makeGrid(OTHER), ["2/0/0"]),
    ]);
    // ...and so is the remembered source: reopening y reads nothing.
    const opensBefore = adapter.opens.length;
    await send({ type: "open", id: 3, source: { url: "fake://y" } });
    expect(adapter.opens).toHaveLength(opensBefore);
  });

  it("an open still reading when 'close' arrives installs nothing and posts nothing", async () => {
    // Codex milestone review (Minor): `close` aborted the in-flight REQUEST
    // controller, which a slow `open` never consults, so the open landed
    // afterwards — reinstalling grid, placement and the opened source of a
    // stream the main thread had already given up on, and posting an
    // `opened` for a layer that no longer exists.
    const adapter = fakeAdapter([feature("a", 100, 100)]);
    let releaseX!: () => void;
    adapter.openGates["fake://x"] = new Promise((r) => (releaseX = r));
    const { posted, send } = harness(adapter);

    const opening = send({ type: "open", id: 0, source: { url: "fake://x" } });
    await new Promise((r) => setTimeout(r, 0));
    await send({ type: "close", id: 1 });
    releaseX();
    await opening;

    expect(posted.filter(ofType("opened"))).toHaveLength(0);
    // The adapter it did open is closed, not left holding a source.
    expect(adapter.closed).toBeGreaterThanOrEqual(1);
    await send(fetchMsg(2, ["2/0/0"]));
    expect(posted.find(errorOf(2))?.message).toBe("no file open");
  });

  it("an open still QUEUED when 'close' arrives never reaches the adapter", async () => {
    const adapter = fakeAdapter([feature("a", 100, 100)]);
    let releaseX!: () => void;
    adapter.openGates["fake://x"] = new Promise((r) => (releaseX = r));
    const { posted, send } = harness(adapter);

    const first = send({ type: "open", id: 0, source: { url: "fake://x" } });
    const second = send({ type: "open", id: 1, source: { url: "fake://y" } });
    await new Promise((r) => setTimeout(r, 0));
    await send({ type: "close", id: 2 });
    releaseX();
    await Promise.all([first, second]);

    expect(posted.filter(ofType("opened"))).toHaveLength(0);
    // Only the first open ever ran; the queued one was dropped at the gate.
    expect(adapter.opens.map((o) => o.id)).toEqual([0]);
  });

  it("a refused open is not cached: reopening the same source asks the adapter again", async () => {
    const adapter = fakeAdapter([]);
    adapter.admission = { code: "no-index", message: "refused" };
    const { send } = harness(adapter);
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    await send({ type: "open", id: 1, source: { url: "fake://x" } });
    expect(adapter.opens).toHaveLength(2);
  });
});

describe("streamWorkerCore — adapter conformance", () => {
  it("the fake adapter", async () => {
    await fetchConformance(
      fakeAdapter([
        feature("a", 100, 100),
        feature("b", 500, 100),
        feature("c", 900, 900),
      ]),
      { type: "open", id: 0, source: { url: "fake://x" } },
      2,
      ["a", "b", "c"],
    );
  });
});

/**
 * Codex milestone review (Critical): the worker keeps a whole decoded
 * `CityModel` per resident cell — geometry, attributes, object records — and
 * must report it, not only the geometry it transfers away, or the main thread
 * meters a cell whose drawing is small at nearly nothing and never evicts it
 * while the worker holds the decoded rows for as long as the tab lives.
 */
describe("streamWorkerCore — retained memory", () => {
  it("reports the bytes it retains for a cell", async () => {
    const { posted, send } = harness(
      fakeAdapter([feature("a", 100, 100), feature("b", 500, 100)]),
    );
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    await send(fetchMsg(1, ["2/0/0", "2/1/0"], [0, 0, 1000, 1000]));

    const cells = posted.filter(ofType("cell"));
    expect(cells).toHaveLength(2);
    for (const cell of cells) expect(cell.retainedBytes).toBeGreaterThan(0);
  });

  it("charges a cell with more geometry more retained bytes", async () => {
    const small = harness(fakeAdapter([feature("a", 100, 100)]));
    await small.send({ type: "open", id: 0, source: { url: "fake://x" } });
    await small.send(fetchMsg(1, ["2/0/0"]));

    const many = harness(
      fakeAdapter([
        feature("a", 100, 100),
        feature("a2", 110, 110),
        feature("a3", 120, 120),
      ]),
    );
    await many.send({ type: "open", id: 0, source: { url: "fake://x" } });
    await many.send(fetchMsg(1, ["2/0/0"]));

    const bytesOf = (h: { posted: WorkerResponse[] }) =>
      h.posted.filter(ofType("cell"))[0]!.retainedBytes;
    expect(bytesOf(many)).toBeGreaterThan(bytesOf(small));
  });

  it("drops its least recently used cell once the retained estimate passes the cap", async () => {
    const adapter = fakeAdapter([
      feature("a", 100, 100), // 2/0/0
      feature("b", 500, 100), // 2/1/0
    ]);
    // One cell's worth of budget: the second fetch must push the first out.
    const probe = harness(adapter);
    await probe.send({ type: "open", id: 0, source: { url: "fake://x" } });
    await probe.send(fetchMsg(1, ["2/0/0"]));
    const oneCell = probe.posted.filter(ofType("cell"))[0]!.retainedBytes;

    const { posted, send } = harness(adapter, {
      retainedByteBudget: oneCell + 1,
    });
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    await send(fetchMsg(1, ["2/0/0"]));
    await send(fetchMsg(2, ["2/1/0"]));

    // The newest cell still answers...
    await send({ type: "surfaces", id: 3, objectId: "b" });
    expect(posted.find(ofType("surfaceData"))?.objectId).toBe("b");
    // ...and the oldest was dropped rather than retained forever.
    await send({ type: "surfaces", id: 4, objectId: "a" });
    expect(posted.find(errorOf(4))?.code).toBe("not-found");
    // A recolor of the dropped key is skipped, not an error.
    await send({
      type: "recolor",
      id: 5,
      cells: ["2/0/0", "2/1/0"],
      rules: [],
      rulesEnabled: false,
    });
    expect(posted.filter(ofType("recolored")).map((r) => r.key)).toEqual([
      "2/1/0",
    ]);
    expect(posted.find(errorOf(5))).toBeUndefined();
  });

  it("drops the LEAST recently used cell, and reading a cell keeps it alive", async () => {
    // Discriminating case for the LRU order itself: with three cells resident
    // and one to drop, the victim must be the one nobody has touched — not
    // simply the oldest by arrival. `surfaces` (and `recolor`) count as a
    // touch, or the cell the inspector is reading is the first to go.
    const adapter = fakeAdapter([
      feature("a", 100, 100), // 2/0/0
      feature("b", 500, 100), // 2/1/0
      feature("c", 900, 100), // 2/2/0
      feature("d", 100, 500), // 2/0/1
    ]);
    const probe = harness(adapter);
    await probe.send({ type: "open", id: 0, source: { url: "fake://x" } });
    await probe.send(fetchMsg(1, ["2/0/0"]));
    const oneCell = probe.posted.filter(ofType("cell"))[0]!.retainedBytes;

    const { posted, send } = harness(adapter, {
      retainedByteBudget: oneCell * 3,
    });
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    await send(fetchMsg(1, ["2/0/0"]));
    await send(fetchMsg(2, ["2/1/0"]));
    await send(fetchMsg(3, ["2/2/0"]));
    // Read the OLDEST cell: that makes it the most recently used.
    await send({ type: "surfaces", id: 4, objectId: "a" });
    expect(posted.find(ofType("surfaceData"))?.objectId).toBe("a");

    // A fourth cell pushes the cache over its cap by one.
    await send(fetchMsg(5, ["2/0/1"]));
    // The victim is the middle cell, not the one just read...
    await send({ type: "surfaces", id: 6, objectId: "b" });
    expect(posted.find(errorOf(6))?.code).toBe("not-found");
    // ...and "a" is still here because reading it counted as a touch.
    await send({ type: "surfaces", id: 7, objectId: "a" });
    expect(
      posted.filter(ofType("surfaceData")).filter((m) => m.id === 7),
    ).toHaveLength(1);
    await send({ type: "surfaces", id: 8, objectId: "d" });
    expect(
      posted.filter(ofType("surfaceData")).filter((m) => m.id === 8),
    ).toHaveLength(1);
  });

  it("never drops a cell the fetch in flight was asked for", async () => {
    const adapter = fakeAdapter([
      feature("a", 100, 100), // 2/0/0
      feature("b", 500, 100), // 2/1/0
    ]);
    // A budget below even one cell: the trim must still leave this commit's
    // own cells alone, or the main thread adopts cells the worker has
    // already forgotten.
    const { posted, send } = harness(adapter, { retainedByteBudget: 1 });
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    await send(fetchMsg(1, ["2/0/0", "2/1/0"]));
    expect(posted.filter(ofType("cell"))).toHaveLength(2);
    await send({ type: "surfaces", id: 2, objectId: "a" });
    expect(posted.find(ofType("surfaceData"))?.objectId).toBe("a");
  });
});

describe("streamWorkerCore feature store", () => {
  const atLod = (id: number, cells: string[], lod: string | null) => ({
    ...(fetchMsg(id, cells) as Extract<WorkerRequest, { type: "fetch" }>),
    lod,
  });
  const cellsOf = (posted: WorkerResponse[], id: number) =>
    posted.filter(ofType("cell")).filter((c) => c.id === id);

  /** A CityParquet-like source: a read at `lod` holds every LoD at or
   *  below it. */
  function parquetLike(features: CityModel[]): FakeAdapter {
    const adapter = fakeAdapter(features);
    adapter.filterLods = true;
    adapter.heldCeiling = (lod) => lod;
    adapter.bakeLod = (lod) => lod;
    return adapter;
  }

  it("bakes a LoD the cells were already read at without reading again", async () => {
    const adapter = parquetLike([
      twoLodFeature("a", 100, 100),
      twoLodFeature("b", 500, 100),
    ]);
    const { posted, send } = harness(adapter);
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    await send(atLod(1, ["2/0/0", "2/1/0"], "2"));
    await send(atLod(2, ["2/0/0", "2/1/0"], "1"));
    await send(atLod(3, ["2/0/0", "2/1/0"], "2"));
    expect(adapter.selectLods).toEqual(["2"]);
    expect(
      cellsOf(posted, 2)
        .map((c) => c.key)
        .sort(),
    ).toEqual(["2/0/0", "2/1/0"]);
    expect(posted.at(-1)).toEqual({ type: "done", id: 3 });
  });

  it("gives from held data exactly what a fresh read at that LoD gives", async () => {
    const features = [twoLodFeature("a", 100, 100)];
    const held = harness(parquetLike(features));
    await held.send({ type: "open", id: 0, source: { url: "fake://x" } });
    await held.send(atLod(1, ["2/0/0"], null));
    await held.send(atLod(2, ["2/0/0"], "1"));
    await held.send({ type: "surfaces", id: 3, objectId: "a" });

    const fresh = harness(parquetLike(features));
    await fresh.send({ type: "open", id: 0, source: { url: "fake://x" } });
    await fresh.send(atLod(2, ["2/0/0"], "1"));
    await fresh.send({ type: "surfaces", id: 3, objectId: "a" });

    const [h] = cellsOf(held.posted, 2);
    expect(h).toBeDefined();
    expect(h).toEqual(cellsOf(fresh.posted, 2)[0]);
    expect(held.posted.find(ofType("surfaceData"))).toEqual(
      fresh.posted.find(ofType("surfaceData")),
    );
  });

  it("reads again above the held ceiling, and only the cells not held", async () => {
    const adapter = parquetLike([
      twoLodFeature("a", 100, 100),
      twoLodFeature("b", 500, 100),
    ]);
    const { send } = harness(adapter);
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    await send(atLod(1, ["2/0/0"], "1"));
    await send(atLod(2, ["2/0/0", "2/1/0"], "1"));
    await send(atLod(3, ["2/0/0"], "2"));
    const grid = makeGrid(EXTENT);
    expect(adapter.selectLods).toEqual(["1", "1", "2"]);
    expect(adapter.selectBBoxes.slice(1)).toEqual([
      unionOfCellBounds(grid, ["2/1/0"]),
      unionOfCellBounds(grid, ["2/0/0"]),
    ]);
  });

  it("holds an empty cell as empty", async () => {
    const adapter = parquetLike([twoLodFeature("a", 100, 100)]);
    const { send } = harness(adapter);
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    await send(atLod(1, ["2/0/0", "2/2/2"], "2"));
    await send(atLod(2, ["2/2/2"], "2"));
    expect(adapter.selectLods).toEqual(["2"]);
  });

  it("does not hold a cell nobody asked for, though the read crossed it", async () => {
    // 'w' straddles x = 400 but is owned by 2/1/0, which is not requested.
    const adapter = parquetLike([twoLodFeature("w", 402, 100)]);
    const { send } = harness(adapter);
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    await send(atLod(1, ["2/0/0"], "2"));
    await send(atLod(2, ["2/1/0"], "2"));
    expect(adapter.selectLods).toEqual(["2", "2"]);
  });

  it("answers an evicted cell from what it read", async () => {
    const adapter = parquetLike([twoLodFeature("a", 100, 100)]);
    const { posted, send } = harness(adapter);
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    await send(atLod(1, ["2/0/0"], "2"));
    await send({ type: "evict", id: 2, cells: ["2/0/0"] });
    await send(atLod(3, ["2/0/0"], "2"));
    expect(adapter.selectLods).toEqual(["2"]);
    expect(cellsOf(posted, 3)).toHaveLength(1);
  });

  it("holds nothing from a read that was superseded", async () => {
    const adapter = parquetLike([twoLodFeature("a", 100, 100)]);
    const { send } = harness(adapter);
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    let release!: () => void;
    adapter.gate = new Promise((r) => (release = r));
    const first = send(atLod(1, ["2/0/0"], "2"));
    adapter.gate = null;
    const second = send(atLod(2, ["2/1/0"], "2"));
    release();
    await Promise.all([first, second]);
    await send(atLod(3, ["2/0/0"], "2"));
    expect(adapter.selectLods).toEqual(["2", "2", "2"]);
  });

  it("holds nothing from a superseded read that stopped without an error", async () => {
    const adapter = parquetLike([twoLodFeature("a", 100, 100)]);
    adapter.returnWhenAborted = true;
    const { posted, send } = harness(adapter);
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    let release!: () => void;
    adapter.gate = new Promise((r) => (release = r));
    const first = send(atLod(1, ["2/0/0"], "2"));
    adapter.gate = null;
    const second = send(atLod(2, ["2/1/0"], "2"));
    release();
    await Promise.all([first, second]);
    expect(posted.find(errorOf(1))?.aborted).toBe(true);
    await send(atLod(3, ["2/0/0"], "2"));
    expect(adapter.selectLods).toEqual(["2", "2", "2"]);
    expect(cellsOf(posted, 3)).toHaveLength(1);
  });

  it("holds nothing of the previous source when another opens during a read", async () => {
    const adapter = parquetLike([twoLodFeature("a", 100, 100)]);
    adapter.returnWhenAborted = true;
    const { posted, send } = harness(adapter);
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    let release!: () => void;
    adapter.gate = new Promise((r) => (release = r));
    let openRelease!: () => void;
    adapter.openGates["fake://y"] = new Promise((r) => (openRelease = r));
    const read = send(atLod(1, ["2/0/0"], "2"));
    adapter.gate = null;
    const reopen = send({ type: "open", id: 2, source: { url: "fake://y" } });
    release();
    await read;
    openRelease();
    await reopen;
    await send(atLod(3, ["2/0/0"], "2"));
    expect(adapter.selectLods).toEqual(["2", "2"]);
    expect(cellsOf(posted, 3)).toHaveLength(1);
  });

  it("drops the least recently used held cells over its budget, never the request's own", async () => {
    const adapter = parquetLike([
      twoLodFeature("a", 100, 100),
      twoLodFeature("b", 500, 100),
    ]);
    const { send } = harness(adapter, { featureByteBudget: 1 });
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    await send(atLod(1, ["2/0/0"], "2"));
    await send(atLod(2, ["2/0/0"], "2"));
    expect(adapter.selectLods).toEqual(["2"]);
    await send(atLod(3, ["2/1/0"], "2"));
    await send(atLod(4, ["2/0/0"], "2"));
    expect(adapter.selectLods).toEqual(["2", "2", "2"]);
  });

  it("forgets what it read on close", async () => {
    const adapter = parquetLike([twoLodFeature("a", 100, 100)]);
    const { send } = harness(adapter);
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    await send(atLod(1, ["2/0/0"], "2"));
    await send({ type: "close", id: 2 });
    await send({ type: "open", id: 3, source: { url: "fake://x" } });
    await send(atLod(4, ["2/0/0"], "2"));
    expect(adapter.selectLods).toEqual(["2", "2"]);
  });

  it("re-reads every fetch for a source that states no ceiling unless the LoD is the same", async () => {
    const adapter = fakeAdapter([feature("a", 100, 100)]);
    const { send } = harness(adapter);
    await send({ type: "open", id: 0, source: { url: "fake://x" } });
    await send(atLod(1, ["2/0/0"], "2"));
    await send(atLod(2, ["2/0/0"], "2"));
    await send(atLod(3, ["2/0/0"], "1"));
    expect(adapter.selectLods).toEqual(["2", "1"]);
  });
});
