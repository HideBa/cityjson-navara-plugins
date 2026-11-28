import { describe, expect, it } from "vitest";
import {
  NO_OBJECT,
  WHOLE_OBJECT,
  type CityObject,
  type ImplicitTemplate,
} from "@cityjson/navara-core";
import {
  computeStyleColors,
  paintSlotFlags,
  type SlotFlagWriter,
} from "../src/surfaceColorLayers";
import { SLOT_HOVERED, SLOT_SELECTED, SLOT_TEXTURED } from "../src/slotFlags";

/** Two slots: object 0 surface 0, object 1 surface 1. */
const slotObjects = new Uint32Array([0, 1]);
const slotSurfaces = new Uint32Array([0, 1]);
const objectKeys = ["B1", "B2"];
// 0.25 / 0.5 are exactly representable in a Float32Array, so the toEqual
// assertions below are safe (0.1 and 0.2 are not — they round on storage).
const base = new Float32Array([0.25, 0.25, 0.25, 0.5, 0.5, 0.5]);

function obj(id: string, type: "RoofSurface" | "WallSurface"): CityObject {
  return {
    id,
    objectType: "Building",
    attributes: {},
    surfaces: [
      { type, rings: [], attributes: {}, lod: "2" },
      { type, rings: [], attributes: {}, lod: "2" },
    ],
    bbox: null,
    children: [],
    parents: [],
    lod: "2",
  };
}

const lookup = (id: string) =>
  id === "B1" ? obj("B1", "RoofSurface") : obj("B2", "WallSurface");

describe("computeStyleColors", () => {
  it("writes the evaluator color only where it returns non-null", () => {
    const out = computeStyleColors(
      // The evaluator returns a linear-sRGB triple (see Shared Interface
      // Contract) — the buffer takes it verbatim, with no hex round trip.
      (surface) =>
        surface.surface.type === "RoofSurface" ? [1, 0, 0.5] : null,
      slotObjects,
      slotSurfaces,
      objectKeys,
      lookup,
      base,
    );
    expect(out).not.toBeNull();
    expect(Array.from(out!)).toEqual([1, 0, 0.5, 0.5, 0.5, 0.5]);
  });

  it("returns null when the evaluator never matches", () => {
    const out = computeStyleColors(
      () => null,
      slotObjects,
      slotSurfaces,
      objectKeys,
      lookup,
      base,
    );
    expect(out).toBeNull();
  });

  it("calls the evaluator once per slot", () => {
    const seen: string[] = [];
    computeStyleColors(
      (surface, object) => {
        seen.push(`${object.objectId}:${surface.surfaceIndex}`);
        return [1, 1, 1];
      },
      slotObjects,
      slotSurfaces,
      objectKeys,
      lookup,
      base,
    );
    expect(seen).toEqual(["B1:0", "B2:1"]);
  });

  it("hands the evaluator the attributes the object inherits from its parents", () => {
    const building: CityObject = {
      ...obj("B", "RoofSurface"),
      attributes: { b3_dak_type: "slanted" },
    };
    const part: CityObject = { ...obj("B-0", "RoofSurface"), parents: ["B"] };
    const seen: unknown[] = [];
    computeStyleColors(
      (_surface, object) => {
        seen.push(object.attributes);
        return null;
      },
      new Uint32Array([0]),
      new Uint32Array([0]),
      ["B-0"],
      (id) => (id === "B" ? building : id === "B-0" ? part : undefined),
      new Float32Array(3),
    );
    expect(seen).toEqual([{ b3_dak_type: "slanted" }]);
  });
});

/** A flag store over `n` slots, starting from `initial`. */
function flags(n: number, initial = 0): SlotFlagWriter & { all: number[] } {
  const all = new Array<number>(n).fill(initial);
  return {
    all,
    flags: (slot) => all[slot]!,
    setFlags: (slot, f) => {
      all[slot] = f;
    },
  };
}

describe("paintSlotFlags", () => {
  it("flags the selected object and the hovered one", () => {
    const t = flags(2);
    paintSlotFlags(
      t,
      slotObjects,
      slotSurfaces,
      objectKeys,
      [{ kind: "object", layerId: "L", objectId: "B1" }],
      { kind: "object", layerId: "L", objectId: "B2" },
    );
    expect(t.all).toEqual([SLOT_SELECTED, SLOT_HOVERED]);
  });

  it("sets both bits where selection and hover meet; the shader draws selection", () => {
    const t = flags(2);
    paintSlotFlags(
      t,
      slotObjects,
      slotSurfaces,
      objectKeys,
      [{ kind: "object", layerId: "L", objectId: "B1" }],
      { kind: "object", layerId: "L", objectId: "B1" },
    );
    expect(t.all).toEqual([SLOT_SELECTED | SLOT_HOVERED, 0]);
  });

  it("clears the previous highlight and keeps every other flag", () => {
    const t = flags(2, SLOT_TEXTURED | SLOT_SELECTED | SLOT_HOVERED);
    paintSlotFlags(t, slotObjects, slotSurfaces, objectKeys, [], null);
    expect(t.all).toEqual([SLOT_TEXTURED, SLOT_TEXTURED]);
  });

  it("honours surface-level selection granularity", () => {
    const t = flags(2);
    paintSlotFlags(
      t,
      slotObjects,
      slotSurfaces,
      objectKeys,
      [{ kind: "surface", layerId: "L", objectId: "B2", surfaceIndex: 9 }],
      null,
    );
    expect(t.all).toEqual([0, 0]);
  });

  // One object ("B1"), two surfaces, one slot each.
  const oneObject = new Uint32Array([0, 0]);
  const twoSurfaces = new Uint32Array([0, 1]);

  it("flags every selected surface of the SAME object, not just the last", () => {
    // Regression for the B16 smoke finding: keying the resolved selections
    // by object index alone made the second surface selection evict the
    // first, so only the last-painted face highlighted.
    const t = flags(2);
    paintSlotFlags(
      t,
      oneObject,
      twoSurfaces,
      ["B1"],
      [
        { kind: "surface", layerId: "L", objectId: "B1", surfaceIndex: 0 },
        { kind: "surface", layerId: "L", objectId: "B1", surfaceIndex: 1 },
      ],
      null,
    );
    expect(t.all).toEqual([SLOT_SELECTED, SLOT_SELECTED]);
  });

  it("keeps an object-kind selection covering all surfaces of the object", () => {
    const t = flags(2);
    paintSlotFlags(
      t,
      oneObject,
      twoSurfaces,
      ["B1"],
      [{ kind: "object", layerId: "L", objectId: "B1" }],
      null,
    );
    expect(t.all).toEqual([SLOT_SELECTED, SLOT_SELECTED]);
  });

  it("leaves an unselected surface of a partially selected object unflagged", () => {
    const t = flags(2);
    paintSlotFlags(
      t,
      oneObject,
      twoSurfaces,
      ["B1"],
      [{ kind: "surface", layerId: "L", objectId: "B1", surfaceIndex: 1 }],
      null,
    );
    expect(t.all).toEqual([0, SLOT_SELECTED]);
  });

  it("flags a hovered surface when nothing is selected", () => {
    const t = flags(2);
    paintSlotFlags(t, slotObjects, slotSurfaces, objectKeys, [], {
      kind: "surface",
      layerId: "L",
      objectId: "B2",
      surfaceIndex: 1,
    });
    expect(t.all).toEqual([0, SLOT_HOVERED]);
  });
});

describe("styled per instance", () => {
  // Slot 0: object 0's own surface 0. Slots 1-3: the template's surfaces
  // (ground, wall, roof). Slots 4-5: the instances of objects 0 and 1.
  const slotObjects = Uint32Array.from([
    0,
    NO_OBJECT,
    NO_OBJECT,
    NO_OBJECT,
    0,
    1,
  ]);
  const slotSurfaces = Uint32Array.from([
    0,
    0,
    1,
    2,
    WHOLE_OBJECT,
    WHOLE_OBJECT,
  ]);
  const keys = ["T0", "T1"];
  const template: ImplicitTemplate = {
    id: 0,
    name: null,
    lod: "2",
    surfaces: (["GroundSurface", "WallSurface", "RoofSurface"] as const).map(
      (type) => ({ type, rings: [], attributes: {}, lod: "2" }),
    ),
  };
  const objects: Record<string, CityObject> = Object.fromEntries(
    keys.map((id, i) => [
      id,
      {
        id,
        objectType: "SolitaryVegetationObject",
        attributes: {},
        surfaces:
          i === 0
            ? [{ type: "WallSurface", rings: [], attributes: {}, lod: "2" }]
            : [],
        bbox: null,
        children: [],
        parents: [],
        lod: "2",
        implicitGeometry: {
          templateId: 0,
          referencePoint: [0, 0, 0],
          transformationMatrix: [
            1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
          ],
        },
      },
    ]),
  );
  const entry = {
    count: 2,
    slotBase: Uint32Array.from([4, 5]),
    surfaceIndices: Uint32Array.from([0, 1, 2]),
    templateSlotBase: 1,
  };

  it("colours each instance once, from its first coloured type", () => {
    const calls: string[] = [];
    const colors = computeStyleColors(
      (surface, object) => {
        calls.push(`${object.objectId} ${surface.surfaceIndex}`);
        return surface.surface.type === "RoofSurface" ? [0.5, 0.5, 0.5] : null;
      },
      slotObjects,
      slotSurfaces,
      keys,
      (id) => objects[id],
      new Float32Array(18).fill(0.25).fill(NaN, 12),
      new Map([[0, template]]),
      [entry],
    )!;
    expect(calls).toEqual([
      "T0 0",
      "T0 1",
      "T0 2",
      "T0 3",
      "T1 0",
      "T1 1",
      "T1 2",
    ]);
    expect([...colors.subarray(12)]).toEqual([0.5, 0.5, 0.5, 0.5, 0.5, 0.5]);
    expect([...colors.subarray(3, 12)]).toEqual(Array(9).fill(0.25));
  });

  it("highlights a whole instance for its object or any surface of it", () => {
    const t = flags(6);
    paintSlotFlags(
      t,
      slotObjects,
      slotSurfaces,
      keys,
      [{ kind: "surface", layerId: "L", objectId: "T1", surfaceIndex: 2 }],
      { kind: "surface", layerId: "L", objectId: "T0", surfaceIndex: 0 },
    );
    expect(t.all).toEqual([SLOT_HOVERED, 0, 0, 0, SLOT_HOVERED, SLOT_SELECTED]);
  });
});
