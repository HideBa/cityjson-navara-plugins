/**
 * Implicit geometry drawn as instances: `buildCityMeshArrays` triangulates a
 * template once and emits one matrix per placement. The baked build (the
 * same objects with their templates copied into their own surfaces) is the
 * oracle for where every vertex lands and which object and surface it names.
 */
import { describe, expect, it } from "vitest";
import proj4 from "proj4";
import {
  buildCityMeshArrays,
  type CityMeshArrays,
  type InstancedTemplate,
} from "../../src/geometry/buildCityMeshArrays";
import { partitionCells } from "../../src/geometry/partitionCells";
import type { LodSelection } from "../../src/geometry/lodSelection";
import {
  NO_OBJECT,
  WHOLE_OBJECT,
  type TemplateStyle,
} from "../../src/geometry/buildCityMeshArrays";
import { objectWithSurfaces } from "../../src/citymodel/implicitSurfaces";
import { SURFACE_COLORS_LINEAR } from "../../src/styling/surfaceColors";
import { createVertexPlacer } from "../../src/geo/vertexPlacer";
import { makeEnuFrame } from "../../src/geo/enuFrame";
import { ensureProjDef } from "../../src/citymodel/crsProjDefs";
import type {
  CityModel,
  CityObject,
  ImplicitTemplate,
  Surface,
  Vec3,
} from "../../src/citymodel/types";

const surface = (
  type: Surface["type"],
  ring: Vec3[],
  extra: Partial<Surface> = {},
): Surface => ({ type, rings: [ring], attributes: {}, lod: "2", ...extra });

/** A 2 m box on the ground, 6 m tall: a ground, four walls, a roof. */
function boxTemplate(
  id: number,
  extra: Partial<Surface> = {},
): ImplicitTemplate {
  const p = (x: number, y: number, z: number): Vec3 => [x, y, z];
  const [a, b, c, d] = [p(-1, -1, 0), p(1, -1, 0), p(1, 1, 0), p(-1, 1, 0)];
  const [e, f, g, h] = [p(-1, -1, 6), p(1, -1, 6), p(1, 1, 6), p(-1, 1, 6)];
  return {
    id,
    name: null,
    lod: "2",
    surfaces: [
      surface("GroundSurface", [a, d, c, b], extra),
      surface("WallSurface", [a, b, f, e], extra),
      surface("WallSurface", [b, c, g, f], extra),
      surface("WallSurface", [c, d, h, g], extra),
      surface("WallSurface", [d, a, e, h], extra),
      surface("RoofSurface", [e, f, g, h], extra),
    ],
  };
}

const turnAndScale = (angle: number, s: number): number[] => {
  const cos = Math.cos(angle) * s;
  const sin = Math.sin(angle) * s;
  return [cos, -sin, 0, 0, sin, cos, 0, 0, 0, 0, s, 0.5, 0, 0, 0, 1];
};

function tree(
  id: string,
  at: Vec3,
  matrix: number[] = turnAndScale(0, 1),
  templateId = 0,
  own: Surface[] = [],
  objectType = "SolitaryVegetationObject",
): CityObject {
  return {
    id,
    objectType,
    attributes: {},
    surfaces: own,
    bbox: [at[0] - 20, at[1] - 20, at[2], at[0] + 20, at[1] + 20, at[2] + 20],
    children: [],
    parents: [],
    lod: "2",
    implicitGeometry: {
      templateId,
      referencePoint: at,
      transformationMatrix: matrix,
    },
  };
}

function forest(
  objects: CityObject[],
  templates: ImplicitTemplate[] = [boxTemplate(0)],
  extra: Partial<CityModel> = {},
): CityModel {
  return {
    sourceEncoding: "cityjson",
    metadata: {},
    bbox: [155000, 463000, 0, 156000, 464000, 30],
    objects: Object.fromEntries(objects.map((o) => [o.id, o])),
    vertexCount: 0,
    implicitTemplates: new Map(templates.map((t) => [t.id, t])),
    ...extra,
  };
}

/** The model with every template copied into its objects: the oracle. */
function baked(model: CityModel): CityModel {
  const objects = Object.fromEntries(
    Object.entries(model.objects).map(([id, o]) => [
      id,
      objectWithSurfaces(o, model.implicitTemplates),
    ]),
  );
  const { implicitTemplates: _t, ...rest } = model;
  return { ...rest, objects };
}

/** Per (object index, surface index), the sorted vertex positions drawn. */
function verticesBySurface(arrays: CityMeshArrays): Map<string, number[][]> {
  const out = new Map<string, number[][]>();
  const add = (slot: number, v: number[]) => {
    const key = `${arrays.slotObjects[slot]} ${arrays.slotSurfaces[slot]}`;
    let list = out.get(key);
    if (!list) out.set(key, (list = []));
    list.push(v);
  };
  for (let v = 0; v < arrays.slots.length; v++) {
    add(arrays.slots[v]!, [...arrays.positions.subarray(v * 3, v * 3 + 3)]);
  }
  for (const entry of arrays.instanced ?? []) {
    for (let i = 0; i < entry.count; i++) {
      const m = entry.matrices.subarray(i * 16, i * 16 + 16);
      for (let v = 0; v < entry.vertexSurface.length; v++) {
        const [x, y, z] = entry.positions.subarray(v * 3, v * 3 + 3);
        add(entry.slotBase[i]! + entry.vertexSurface[v]!, [
          m[0]! * x! + m[4]! * y! + m[8]! * z! + m[12]!,
          m[1]! * x! + m[5]! * y! + m[9]! * z! + m[13]!,
          m[2]! * x! + m[6]! * y! + m[10]! * z! + m[14]!,
        ]);
      }
    }
  }
  for (const list of out.values()) {
    list.sort((a, b) => a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!);
  }
  return out;
}

function expectSamePlaces(
  instanced: CityMeshArrays,
  oracle: CityMeshArrays,
  tolerance: number,
): void {
  const got = verticesBySurface(instanced);
  const want = verticesBySurface(oracle);
  expect([...got.keys()].sort()).toEqual([...want.keys()].sort());
  let worst = 0;
  for (const [key, list] of want) {
    const other = got.get(key)!;
    expect(other.length, key).toBe(list.length);
    list.forEach((v, i) => {
      for (let k = 0; k < 3; k++) {
        worst = Math.max(worst, Math.abs(v[k]! - other[i]![k]!));
      }
    });
  }
  expect(worst).toBeLessThan(tolerance);
}

const instancedCount = (arrays: CityMeshArrays): number =>
  (arrays.instanced ?? []).reduce((n, e) => n + e.count, 0);

describe("instanced templates", () => {
  const trees = [
    tree("t0", [155100, 463100, 0], turnAndScale(0.3, 1.5)),
    tree("t1", [155400, 463700, 2], turnAndScale(2.1, 0.8)),
    tree("t2", [155900, 463900, 1], turnAndScale(-1, 3)),
  ];

  it("draws each template once, with one matrix per placement", () => {
    const model = forest(trees);
    const arrays = buildCityMeshArrays(model, "L", [155500, 463500, 0]);
    expect(arrays.positions.length).toBe(0);
    expect(arrays.instanced).toHaveLength(1);
    const entry = arrays.instanced![0]!;
    expect(entry.count).toBe(3);
    expect(entry.triangleCount).toBe(12);
    expect(arrays.triangleCount).toBe(36);
    // Six drawn surfaces per instance, each its own slot.
    expect(arrays.slotObjects.length).toBe(18);
  });

  it("places every vertex where the baked build does, without a placer", () => {
    const model = forest(trees);
    const origin: Vec3 = [155500, 463500, 0];
    expectSamePlaces(
      buildCityMeshArrays(model, "L", origin),
      buildCityMeshArrays(baked(model), "L", origin),
      1e-3,
    );
  });

  it("places every vertex within a millimetre of the baked build, with a placer", () => {
    ensureProjDef(7415);
    const [lng, lat] = proj4("EPSG:7415", "WGS84", [155500, 463500]) as [
      number,
      number,
    ];
    const frame = makeEnuFrame(lng, lat, 43);
    const placer = () =>
      createVertexPlacer({ epsg: 7415, frame, heightOffset: 43 });
    // A template 100 m wide (and 60 m tall), far from the frame's origin.
    const turn = turnAndScale(0.7, 50);
    turn[10] = 10;
    const wide = forest(
      [tree("big", [155950, 463950, 0], turn)],
      [boxTemplate(0)],
    );
    const build = (m: CityModel) =>
      buildCityMeshArrays(
        m,
        "L",
        [0, 0, 0],
        null,
        null,
        null,
        SURFACE_COLORS_LINEAR,
        null,
        placer(),
      );
    expectSamePlaces(build(forest(trees)), build(baked(forest(trees))), 1e-3);
    expectSamePlaces(build(wide), build(baked(wide)), 1e-3);
  });

  it("names the object and the surface's index in its whole list", () => {
    const own = surface("GroundSurface", [
      [155090, 463090, 0],
      [155095, 463090, 0],
      [155095, 463095, 0],
    ]);
    const model = forest([
      tree("t0", [155100, 463100, 0], undefined, 0, [own]),
    ]);
    const arrays = buildCityMeshArrays(model, "L", [155000, 463000, 0]);
    const entry = arrays.instanced![0]!;
    const slot = entry.slotBase[0]!;
    // The own surface is slot 0, surface 0; the template follows it.
    expect(arrays.slotSurfaces[0]).toBe(0);
    expect([...arrays.slotSurfaces.subarray(slot, slot + 6)]).toEqual([
      1, 2, 3, 4, 5, 6,
    ]);
    expect([...arrays.slotObjects.subarray(slot, slot + 6)]).toEqual([
      0, 0, 0, 0, 0, 0,
    ]);
    expect([...entry.surfaceIndices]).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it("leaves out hidden, filtered and LoD-excluded instances", () => {
    const model = forest([
      ...trees,
      tree("b", [155200, 463200, 0], undefined, 0, [], "Building"),
    ]);
    const origin: Vec3 = [155500, 463500, 0];
    expect(
      instancedCount(
        buildCityMeshArrays(model, "L", origin, null, new Set(["Building"])),
      ),
    ).toBe(3);
    expect(
      instancedCount(
        buildCityMeshArrays(
          model,
          "L",
          origin,
          null,
          null,
          null,
          SURFACE_COLORS_LINEAR,
          new Set(["t1"]),
        ),
      ),
    ).toBe(1);
    expect(buildCityMeshArrays(model, "L", origin, "1").instanced).toBeNull();
    expect(instancedCount(buildCityMeshArrays(model, "L", origin, ["2"]))).toBe(
      4,
    );
  });

  it("bakes a mirrored placement and a textured template", () => {
    const mirror = [-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const mirrored = forest([tree("m", [155100, 463100, 0], mirror)]);
    const m = buildCityMeshArrays(mirrored, "L", [155000, 463000, 0]);
    expect(m.instanced).toBeNull();
    expect(m.triangleCount).toBe(12);
    expect(m.slotSurfaces.length).toBe(6);

    const uvs = [
      [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
      ],
    ] as const;
    const textured = forest(
      [tree("t", [155100, 463100, 0])],
      [boxTemplate(0, { texture: { bark: { textureIndex: 0, uvs } } })],
      {
        appearance: {
          materials: [],
          textures: [{ image: "bark.png", type: "PNG" }],
          textureThemes: ["bark"],
          materialThemes: [],
          defaultTextureTheme: "bark",
          defaultMaterialTheme: null,
        },
      },
    );
    const theme = { kind: "texture", name: "bark" } as const;
    const t = buildCityMeshArrays(
      textured,
      "L",
      [155000, 463000, 0],
      null,
      null,
      theme,
    );
    expect(t.instanced).toBeNull();
    expect(t.slotTextures[0]).toBe(0);
    // Without the texture theme the same template is instanced.
    expect(
      buildCityMeshArrays(textured, "L", [155000, 463000, 0]).instanced,
    ).toHaveLength(1);
  });

  it("splits instances by cell, sharing the template's arrays", () => {
    const model = forest(trees);
    const arrays = buildCityMeshArrays(model, "L", [155500, 463500, 0]);
    const { arrays: cut } = partitionCells(arrays, 250);
    const entries = cut.instanced as InstancedTemplate[];
    expect(entries).toHaveLength(3);
    expect(entries.map((e) => e.count)).toEqual([1, 1, 1]);
    for (const entry of entries) {
      expect(entry.positions).toBe(arrays.instanced![0]!.positions);
    }
    // Identity does not move.
    expect(cut.slotObjects).toBe(arrays.slotObjects);
    expectSamePlaces(cut, arrays, 1e-6);
  });
});

/** FNV-1a over every array and field a build emits, in a fixed order: two
 *  builds with one digest are the same bytes. */
function digest(arrays: CityMeshArrays): string {
  let h = 0x811c9dc5;
  const bytes = (view: ArrayBufferView) => {
    const b = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    for (let i = 0; i < b.length; i++) h = Math.imul(h ^ b[i]!, 0x01000193);
  };
  const text = (value: unknown) =>
    bytes(new TextEncoder().encode(JSON.stringify(value)));
  const { instanced, ...rest } = arrays;
  for (const key of Object.keys(rest).sort()) {
    const value = (rest as Record<string, unknown>)[key];
    text(key);
    if (ArrayBuffer.isView(value)) bytes(value);
    else text(value ?? null);
  }
  for (const entry of instanced ?? []) {
    for (const key of Object.keys(entry).sort()) {
      const value = (entry as unknown as Record<string, unknown>)[key];
      text(key);
      if (ArrayBuffer.isView(value)) bytes(value);
      else text(value);
    }
  }
  return (h >>> 0).toString(16);
}

describe("instanced templates styled per surface (the default)", () => {
  const own = surface("WallSurface", [
    [155090, 463090, 0],
    [155095, 463090, 0],
    [155095, 463095, 3],
  ]);
  const mirror = [-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const model = forest(
    [
      tree("t0", [155100, 463100, 0], turnAndScale(0.3, 1.5), 0, [own]),
      tree("t1", [155400, 463700, 2], turnAndScale(2.1, 0.8)),
      tree("t2", [155900, 463900, 1], turnAndScale(-1, 3), 1),
      tree("m", [155300, 463300, 0], mirror),
      tree("t3", [155950, 463100, 0], turnAndScale(1, 1), 1),
    ],
    [boxTemplate(0), boxTemplate(1, { lod: "1" })],
  );

  it("builds what it always has", () => {
    ensureProjDef(7415);
    const [lng, lat] = proj4("EPSG:7415", "WGS84", [155500, 463500]) as [
      number,
      number,
    ];
    const frame = makeEnuFrame(lng, lat, 43);
    const origin: Vec3 = [155500, 463500, 0];
    const plain = buildCityMeshArrays(model, "L", origin);
    const placed = buildCityMeshArrays(
      model,
      "L",
      [0, 0, 0],
      null,
      null,
      null,
      SURFACE_COLORS_LINEAR,
      null,
      createVertexPlacer({ epsg: 7415, frame, heightOffset: 43 }),
    );
    // Both templates instanced, the mirrored placement baked.
    expect(plain.instanced).toHaveLength(2);
    expect(plain.slots.length).toBeGreaterThan(3);
    expect({
      plain: digest(plain),
      lod: digest(buildCityMeshArrays(model, "L", origin, ["2"])),
      placed: digest(placed),
      cells: digest(partitionCells(placed, 250).arrays),
    }).toEqual({
      plain: "4b0c5ad1",
      lod: "d2b4a2f4",
      placed: "233fdac6",
      cells: "6b3ad4d",
    });
    const surfaceMode = (lod: LodSelection) =>
      buildCityMeshArrays(
        model,
        "L",
        origin,
        lod,
        null,
        null,
        SURFACE_COLORS_LINEAR,
        null,
        null,
        "surface",
      );
    expect(digest(surfaceMode(null))).toBe(digest(plain));
    expect(digest(surfaceMode(["2"]))).toBe(
      digest(buildCityMeshArrays(model, "L", origin, ["2"])),
    );
  });
});

describe("instanced templates styled per instance", () => {
  const own = surface("WallSurface", [
    [155090, 463090, 0],
    [155095, 463090, 0],
    [155095, 463095, 3],
  ]);
  const model = forest([
    tree("t0", [155100, 463100, 0], turnAndScale(0.3, 1.5), 0, [own]),
    tree("t1", [155400, 463700, 2], turnAndScale(2.1, 0.8)),
    tree("t2", [155900, 463900, 1], turnAndScale(-1, 3)),
  ]);
  const origin: Vec3 = [155500, 463500, 0];
  const build = (m: CityModel, style: TemplateStyle) =>
    buildCityMeshArrays(
      m,
      "L",
      origin,
      null,
      null,
      null,
      SURFACE_COLORS_LINEAR,
      null,
      null,
      style,
    );

  it("gives each template surface one slot and each placement one slot", () => {
    const arrays = build(model, "instance");
    expect(arrays.templateStyle).toBe("instance");
    const entry = arrays.instanced![0]!;
    // The own wall, then the box's six surfaces once, then three trees.
    expect(arrays.slotObjects.length).toBe(1 + 6 + 3);
    expect(arrays.slotObjects[0]).toBe(0);
    expect(arrays.slotSurfaces[0]).toBe(0);
    const t = entry.templateSlotBase!;
    expect(t).toBe(1);
    expect([...arrays.slotObjects.subarray(t, t + 6)]).toEqual(
      Array(6).fill(NO_OBJECT),
    );
    // A template surface's colour is its base colour.
    const ground = SURFACE_COLORS_LINEAR.GroundSurface;
    expect(arrays.slotColors.subarray(t * 3, t * 3 + 3)).toEqual(
      Float32Array.of(ground.r, ground.g, ground.b),
    );
    expect([...entry.slotBase]).toEqual([7, 8, 9]);
    expect([...arrays.slotObjects.subarray(7)]).toEqual([0, 1, 2]);
    expect([...arrays.slotSurfaces.subarray(7)]).toEqual(
      Array(3).fill(WHOLE_OBJECT),
    );
    // An instance has no colour of its own until a style gives it one.
    expect(Number.isNaN(arrays.slotColors[7 * 3]!)).toBe(true);
    // The own count, so a hit still names the object's whole-list index.
    expect([...entry.surfaceOffset!]).toEqual([1, 0, 0]);
    expect(arrays.triangleCount).toBe(build(model, "surface").triangleCount);
  });

  it("draws the same geometry as per surface", () => {
    const a = build(model, "instance");
    const b = build(model, "surface");
    expect(a.positions).toEqual(b.positions);
    expect(a.slots).toEqual(b.slots);
    expect(a.instanced![0]!.matrices).toEqual(b.instanced![0]!.matrices);
    expect(a.instanced![0]!.positions).toEqual(b.instanced![0]!.positions);
    expect(b.templateStyle).toBeUndefined();
    expect(b.instanced![0]!.templateSlotBase).toBeUndefined();
  });

  it("styles a baked placement per surface", () => {
    const mirror = [-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const arrays = build(
      forest([tree("m", [155100, 463100, 0], mirror)]),
      "instance",
    );
    expect(arrays.instanced).toBeNull();
    expect([...arrays.slotSurfaces]).toEqual([0, 1, 2, 3, 4, 5]);
    expect([...arrays.slotObjects]).toEqual([0, 0, 0, 0, 0, 0]);
  });

  it("keeps the template's slots and the own counts when split by cell", () => {
    const arrays = build(model, "instance");
    const { arrays: cut } = partitionCells(arrays, 250);
    const entries = cut.instanced!;
    expect(entries).toHaveLength(3);
    for (const entry of entries) expect(entry.templateSlotBase).toBe(1);
    const byBase = new Map(
      entries.map((e) => [e.slotBase[0]!, e.surfaceOffset![0]!]),
    );
    expect(byBase).toEqual(
      new Map([
        [7, 1],
        [8, 0],
        [9, 0],
      ]),
    );
    expect(cut.templateStyle).toBe("instance");
  });
});
