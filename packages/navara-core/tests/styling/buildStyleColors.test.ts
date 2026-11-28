import { describe, it, expect } from "vitest";
import {
  buildSlotStyleColors,
  type SurfaceStyleEvaluator,
} from "../../src/styling/buildStyleColors";
import type { CityModel, CityObject, Surface } from "../../src/citymodel/types";
import { buildCityMeshArrays } from "../../src/geometry/buildCityMeshArrays";
import { SURFACE_COLORS_LINEAR } from "../../src/styling/surfaceColors";

function makeSurface(type: Surface["type"]): Surface {
  return {
    type,
    rings: [
      [
        [0, 0, 0],
        [1, 0, 0],
        [0, 1, 0],
      ],
    ],
    attributes: {},
    lod: "2",
  };
}

function makeModel(surfaces: Surface[]): CityModel {
  const object: CityObject = {
    id: "b1",
    objectType: "Building",
    attributes: {},
    surfaces,
    bbox: null,
    children: [],
    parents: [],
    lod: "2",
  };
  return {
    sourceEncoding: "cityjson",
    metadata: {},
    bbox: null,
    objects: { b1: object },
    vertexCount: 0,
  };
}

// Two slots: surfaces 0 and 1 of object 0.
const slotObjects = new Uint32Array([0, 0]);
const slotSurfaces = new Uint32Array([0, 1]);
const baseColors = new Float32Array(6).fill(0.5);

describe("buildSlotStyleColors", () => {
  it("writes the evaluator's color on matching slots and keeps base elsewhere", () => {
    const model = makeModel([
      makeSurface("RoofSurface"),
      makeSurface("WallSurface"),
    ]);
    const evaluate: SurfaceStyleEvaluator = (surface) =>
      surface.surface.type === "RoofSurface" ? [0.25, 0.5, 0.75] : null;

    const result = buildSlotStyleColors(
      model,
      slotObjects,
      slotSurfaces,
      ["b1"],
      evaluate,
      baseColors,
    );

    expect(result).not.toBeNull();
    // 0.25/0.5/0.75 are exactly representable in Float32Array, so toEqual is
    // safe here — do not substitute values like 0.1 that round on storage.
    expect([...result!]).toEqual([0.25, 0.5, 0.75, 0.5, 0.5, 0.5]);
  });

  it("returns null when the evaluator never matches", () => {
    const model = makeModel([
      makeSurface("RoofSurface"),
      makeSurface("WallSurface"),
    ]);
    const result = buildSlotStyleColors(
      model,
      slotObjects,
      slotSurfaces,
      ["b1"],
      () => null,
      baseColors,
    );
    expect(result).toBeNull();
  });

  it("does not mutate the caller's baseColors", () => {
    const model = makeModel([
      makeSurface("RoofSurface"),
      makeSurface("WallSurface"),
    ]);
    buildSlotStyleColors(
      model,
      slotObjects,
      slotSurfaces,
      ["b1"],
      () => [1, 1, 1],
      baseColors,
    );
    expect([...baseColors]).toEqual(new Array(6).fill(0.5));
  });

  it("calls the evaluator once per slot", () => {
    const model = makeModel([
      makeSurface("RoofSurface"),
      makeSurface("RoofSurface"),
    ]);
    let calls = 0;
    buildSlotStyleColors(
      model,
      slotObjects,
      slotSurfaces,
      ["b1"],
      () => {
        calls++;
        return [0, 0, 0];
      },
      baseColors,
    );
    expect(calls).toBe(2);
  });

  it("passes the resolved object id and surface index to the evaluator", () => {
    const model = makeModel([makeSurface("RoofSurface")]);
    const seen: Array<{ objectId: string; surfaceIndex: number }> = [];
    buildSlotStyleColors(
      model,
      new Uint32Array([0]),
      new Uint32Array([0]),
      ["b1"],
      (surface, object) => {
        seen.push({
          objectId: object.objectId,
          surfaceIndex: surface.surfaceIndex,
        });
        return null;
      },
      new Float32Array(3),
    );
    expect(seen).toEqual([{ objectId: "b1", surfaceIndex: 0 }]);
  });

  it("skips slots whose object key or surface index is unknown", () => {
    const model = makeModel([makeSurface("RoofSurface")]);
    const result = buildSlotStyleColors(
      model,
      new Uint32Array([7]),
      new Uint32Array([0]),
      ["b1"],
      () => [1, 1, 1],
      new Float32Array(3),
    );
    expect(result).toBeNull();
  });

  it("hands the evaluator the attributes the object inherits from its parents", () => {
    // 3DBAG: the Building carries the attributes, its BuildingPart the roofs.
    const roof = makeSurface("RoofSurface");
    const building: CityObject = {
      id: "b",
      objectType: "Building",
      attributes: { b3_dak_type: "slanted", shared: "building" },
      surfaces: [],
      bbox: null,
      children: ["b-0"],
      parents: [],
      lod: "2",
    };
    const part: CityObject = {
      ...building,
      id: "b-0",
      objectType: "BuildingPart",
      attributes: { shared: "part" },
      surfaces: [roof],
      children: [],
      parents: ["b"],
    };
    const model: CityModel = {
      sourceEncoding: "cityjson",
      metadata: {},
      bbox: null,
      objects: { b: building, "b-0": part },
      vertexCount: 0,
    };
    const seen: unknown[] = [];
    buildSlotStyleColors(
      model,
      new Uint32Array([0]),
      new Uint32Array([0]),
      ["b-0"],
      (_surface, object) => {
        seen.push(object.attributes);
        return null;
      },
      new Float32Array(3),
    );
    expect(seen).toEqual([{ b3_dak_type: "slanted", shared: "part" }]);
  });
});

describe("buildSlotStyleColors styled per instance", () => {
  const p = (x: number, y: number, z: number): [number, number, number] => [
    x,
    y,
    z,
  ];
  const face = (type: Surface["type"], ring: [number, number, number][]) => ({
    type,
    rings: [ring],
    attributes: {},
    lod: "2",
  });
  const [a, b, c, d] = [p(-1, -1, 0), p(1, -1, 0), p(1, 1, 0), p(-1, 1, 0)];
  const [e, f, g, h] = [p(-1, -1, 6), p(1, -1, 6), p(1, 1, 6), p(-1, 1, 6)];
  const box = {
    id: 0,
    name: null,
    lod: "2",
    surfaces: [
      face("GroundSurface", [a, d, c, b]),
      face("WallSurface", [a, b, f, e]),
      face("WallSurface", [b, c, g, f]),
      face("WallSurface", [c, d, h, g]),
      face("WallSurface", [d, a, e, h]),
      face("RoofSurface", [e, f, g, h]),
    ],
  };
  const tree = (id: string, x: number, own: Surface[] = []): CityObject => ({
    id,
    objectType: "SolitaryVegetationObject",
    attributes: { height: x },
    surfaces: own,
    bbox: [x - 1, -1, 0, x + 1, 1, 6],
    children: [],
    parents: [],
    lod: "2",
    implicitGeometry: {
      templateId: 0,
      referencePoint: p(x, 0, 0),
      transformationMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    },
  });
  const own = face("WallSurface", [p(-9, 0, 0), p(-8, 0, 0), p(-8, 0, 3)]);
  const model: CityModel = {
    sourceEncoding: "cityjson",
    metadata: {},
    bbox: [-10, -1, 0, 30, 1, 6],
    objects: { t0: tree("t0", 0, [own]), t1: tree("t1", 20) },
    vertexCount: 0,
    implicitTemplates: new Map([[0, box]]),
  };
  const arrays = buildCityMeshArrays(
    model,
    "L",
    [0, 0, 0],
    null,
    null,
    null,
    SURFACE_COLORS_LINEAR,
    null,
    null,
    "instance",
  );
  const run = (evaluate: SurfaceStyleEvaluator) =>
    buildSlotStyleColors(
      model,
      arrays.slotObjects,
      arrays.slotSurfaces,
      arrays.objectKeys,
      evaluate,
      arrays.slotColors,
      arrays.instanced,
    );
  const entry = arrays.instanced![0]!;

  it("asks once per instance per semantic type, on its first surface of that type", () => {
    const calls: string[] = [];
    run((surface, object) => {
      calls.push(
        `${object.objectId} ${surface.surfaceIndex} ${surface.surface.type}`,
      );
      return null;
    });
    expect(calls).toEqual([
      // t0's own wall, per surface.
      "t0 0 WallSurface",
      // Each instance: ground, the first wall, the roof, by whole-list index.
      "t0 1 GroundSurface",
      "t0 2 WallSurface",
      "t0 6 RoofSurface",
      "t1 0 GroundSurface",
      "t1 1 WallSurface",
      "t1 5 RoofSurface",
    ]);
  });

  it("colours the whole instance with the first colour, and leaves the rest to the template", () => {
    const roof: [number, number, number] = [0.1, 0.2, 0.3];
    const colors = run((surface, object) =>
      surface.surface.type === "RoofSurface" && object.objectId === "t1"
        ? roof
        : null,
    )!;
    const [i0, i1] = entry.slotBase;
    expect([...colors.subarray(i1! * 3, i1! * 3 + 3)]).toEqual([
      ...Float32Array.from(roof),
    ]);
    expect(Number.isNaN(colors[i0! * 3]!)).toBe(true);
    // The template's own slots keep their base colours.
    const t = entry.templateSlotBase!;
    expect(colors.subarray(t * 3, (t + 6) * 3)).toEqual(
      arrays.slotColors.subarray(t * 3, (t + 6) * 3),
    );
    // Ground answers before roof: the first type in template order wins.
    const first = run((surface) =>
      surface.surface.type === "WallSurface"
        ? [1, 0, 0]
        : surface.surface.type === "GroundSurface"
          ? [0, 1, 0]
          : null,
    )!;
    expect([...first.subarray(i0! * 3, i0! * 3 + 3)]).toEqual([0, 1, 0]);
    // The template surface's base colour is what the evaluator is told.
    const bases: number[][] = [];
    run((surface, _o, base) => {
      if (surface.surface.type === "RoofSurface") bases.push([...base!]);
      return null;
    });
    const roofBase = SURFACE_COLORS_LINEAR.RoofSurface;
    expect(bases[0]).toEqual([
      ...Float32Array.of(roofBase.r, roofBase.g, roofBase.b),
    ]);
  });
});
