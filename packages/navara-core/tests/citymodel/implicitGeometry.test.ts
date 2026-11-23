/**
 * Implicit geometry: a `GeometryInstance` places a shared template at an
 * object. The object keeps the reference only; `objectSurfaces` places the
 * template on demand, after the object's own surfaces, so drawing, picking,
 * styling and statistics read them like any other.
 */
import { describe, expect, it } from "vitest";
import { parseCityJSON } from "../../src/citymodel/cityjson/parseCityJSON";
import { parseCityJSONSeq } from "../../src/citymodel/cityjsonseq/parseCityJSONSeq";
import {
  objectSurfaceAt,
  objectSurfaceCount,
  objectSurfaces,
  objectWithSurfaces,
  placeImplicitSurfaces,
  placedBBox,
  withImplicitBounds,
} from "../../src/citymodel/implicitSurfaces";
import { buildCityMeshArrays } from "../../src/geometry/buildCityMeshArrays";
import { sameLodGeometry } from "../../src/geometry/lodSelection";
import type { CityJSONRoot } from "../../src/citymodel/cityjson/types";
import type {
  CityModel,
  ImplicitTemplate,
  Surface,
  Vec3,
} from "../../src/citymodel/types";

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const DOUBLE = [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1];

const templates = {
  templates: [
    {
      type: "MultiSurface",
      lod: "1",
      boundaries: [[[0, 1, 2, 3]], [[4, 5, 6, 7]]],
      material: { "": { values: [0, 0] } },
    },
    { type: "MultiSurface", lod: "2.1", boundaries: [[[0, 1, 2, 3]]] },
  ],
  "vertices-templates": [
    [-1, -1, 0],
    [1, -1, 0],
    [1, 1, 0],
    [-1, 1, 0],
    [-1, -1, 4],
    [1, -1, 4],
    [1, 1, 4],
    [-1, 1, 4],
  ],
};

/** `fixtures/geometry-templates.city.json` of the app, inlined. */
const doc = {
  type: "CityJSON",
  version: "2.0",
  transform: { scale: [0.001, 0.001, 0.001], translate: [0, 0, 0] },
  metadata: {
    referenceSystem: "https://www.opengis.net/def/crs/EPSG/0/7415",
  },
  CityObjects: {
    "tree-1": {
      type: "SolitaryVegetationObject",
      attributes: { species: "Quercus" },
      geometry: [
        {
          type: "GeometryInstance",
          template: 0,
          boundaries: [0],
          transformationMatrix: IDENTITY,
        },
      ],
    },
    "tree-2": {
      type: "SolitaryVegetationObject",
      attributes: { species: "Tilia" },
      geometry: [
        {
          type: "GeometryInstance",
          template: 1,
          boundaries: [1],
          transformationMatrix: DOUBLE,
        },
      ],
    },
  },
  vertices: [
    [1000, 2000, 0],
    [5000, 6000, 0],
  ],
  appearance: {
    materials: [{ name: "bark", diffuseColor: [0.4, 0.25, 0.1] }],
  },
  "geometry-templates": templates,
} as unknown as CityJSONRoot;

const square = (x: number, y: number, z: number, h: number) => [
  [x - h, y - h, z],
  [x + h, y - h, z],
  [x + h, y + h, z],
  [x - h, y + h, z],
];

function rings(surfaces: ReadonlyArray<Surface>) {
  return surfaces.map((s) => s.rings.map((r) => r.map((v) => [...v])));
}

function expectTrees(model: CityModel) {
  const tree1 = model.objects["tree-1"]!;
  const tree2 = model.objects["tree-2"]!;
  const templates = model.implicitTemplates;
  // The template is not copied into the object.
  expect(tree1.surfaces).toEqual([]);
  expect(tree2.surfaces).toEqual([]);
  const surfaces1 = objectSurfaces(tree1, templates);
  const surfaces2 = objectSurfaces(tree2, templates);
  // Template vertices are real coordinates, never put through `transform`;
  // the reference point is a vertex of the document, and is.
  expect(rings(surfaces1)).toEqual([
    [square(1, 2, 0, 1)],
    [square(1, 2, 4, 1)],
  ]);
  expect(rings(surfaces2)).toEqual([[square(5, 6, 0, 2)]]);
  expect(surfaces1.map((s) => s.lod)).toEqual(["1", "1"]);
  expect(surfaces2[0]!.lod).toBe("2.1");
  // The same list by index, one surface placed at a time.
  expect(objectSurfaceCount(tree1, templates)).toBe(2);
  expect(rings([objectSurfaceAt(tree1, templates, 1)!])).toEqual(
    rings([surfaces1[1]!]),
  );
  expect(objectSurfaceAt(tree1, templates, 2)).toBeUndefined();
  expect(tree1.lod).toBe("1");
  expect(tree2.lod).toBe("2.1");
  expect(tree1.bbox).toEqual([0, 1, 0, 2, 3, 4]);
  expect(model.bbox).toEqual([0, 1, 0, 7, 8, 4]);
  // The template's appearance travels with each placement.
  expect(surfaces1[0]!.material).toEqual({ "": 0 });
  expect(tree1.implicitGeometry).toEqual({
    templateId: 0,
    referencePoint: [1, 2, 0],
    transformationMatrix: IDENTITY,
  });
  expect(tree2.implicitGeometry?.transformationMatrix).toEqual(DOUBLE);
  expect([...(model.implicitTemplates?.keys() ?? [])]).toEqual([0, 1]);
  // Templates themselves stay in local coordinates.
  expect(rings(model.implicitTemplates!.get(1)!.surfaces)).toEqual([
    [square(0, 0, 0, 1)],
  ]);
}

describe("implicit geometry", () => {
  it("places a CityJSON document's templates at every instance", () => {
    expectTrees(parseCityJSON(doc));
  });

  it("places a CityJSONSeq header's templates in every feature", () => {
    const { CityObjects, vertices, ...header } = doc as unknown as Record<
      string,
      unknown
    >;
    const objects = CityObjects as Record<string, unknown>;
    const lines = [
      JSON.stringify({ ...header, CityObjects: {}, vertices: [] }),
      // One feature per tree, each with its own vertex list.
      JSON.stringify({
        type: "CityJSONFeature",
        id: "tree-1",
        CityObjects: { "tree-1": objects["tree-1"] },
        vertices: [(vertices as number[][])[0]],
      }),
      JSON.stringify({
        type: "CityJSONFeature",
        id: "tree-2",
        CityObjects: {
          "tree-2": {
            ...(objects["tree-2"] as object),
            geometry: [
              {
                type: "GeometryInstance",
                template: 1,
                boundaries: [0],
                transformationMatrix: DOUBLE,
              },
            ],
          },
        },
        vertices: [(vertices as number[][])[1]],
      }),
    ];
    expectTrees(parseCityJSONSeq(lines.join("\n")));
  });

  it("lists an object's own surfaces before its template's", () => {
    const parsed = parseCityJSON(doc);
    const tree = parsed.objects["tree-1"]!;
    const own: Surface = {
      type: "GroundSurface",
      rings: [square(9, 9, 0, 1) as unknown as Vec3[]],
      attributes: {},
      lod: "1",
    };
    const withOwn = { ...tree, surfaces: [own] };
    const all = objectSurfaces(withOwn, parsed.implicitTemplates);
    expect(all).toHaveLength(3);
    expect(all[0]).toBe(own);
    expect(objectSurfaceAt(withOwn, parsed.implicitTemplates, 0)).toBe(own);
    expect(rings([objectSurfaceAt(withOwn, parsed.implicitTemplates, 2)!]))
      .toEqual([[square(1, 2, 4, 1)]]);
    // A one-object view lists them all and names no template any more.
    const view = objectWithSurfaces(withOwn, parsed.implicitTemplates);
    expect(view.surfaces).toEqual(all);
    expect(view.implicitGeometry).toBeUndefined();
    expect(objectWithSurfaces(view, parsed.implicitTemplates)).toBe(view);
    // Without its template the object is its own surfaces.
    expect(objectSurfaces(withOwn, undefined)).toEqual([own]);
    expect(objectSurfaceCount(withOwn, undefined)).toBe(1);
  });

  it("keeps an object's first instance as its reference and places the rest", () => {
    const tree = (
      doc.CityObjects as unknown as Record<string, { geometry: unknown[] }>
    )["tree-1"]!;
    const twice = {
      ...doc,
      CityObjects: {
        "tree-1": {
          ...tree,
          geometry: [
            ...tree.geometry,
            {
              type: "GeometryInstance",
              template: 1,
              boundaries: [1],
              transformationMatrix: IDENTITY,
            },
          ],
        },
      },
    } as unknown as CityJSONRoot;
    const model = parseCityJSON(twice);
    const obj = model.objects["tree-1"]!;
    expect(obj.implicitGeometry?.templateId).toBe(0);
    // The second instance has no reference of its own, so it is placed into
    // the object's own surfaces, which come first.
    expect(rings(obj.surfaces)).toEqual([[square(5, 6, 0, 1)]]);
    expect(rings(objectSurfaces(obj, model.implicitTemplates))).toEqual([
      [square(5, 6, 0, 1)],
      [square(1, 2, 0, 1)],
      [square(1, 2, 4, 1)],
    ]);
    expect(obj.lod).toBe("2.1");
    expect(obj.bbox).toEqual([0, 1, 0, 6, 7, 4]);
  });

  it("boxes a placed template without placing its surfaces", () => {
    const parsed = parseCityJSON(doc);
    const tree2 = parsed.objects["tree-2"]!;
    expect(
      placedBBox(
        parsed.implicitTemplates!.get(1)!,
        tree2.implicitGeometry!,
      ),
    ).toEqual([3, 4, 0, 7, 8, 0]);
  });

  it("selects a LoD by the template's LoD", () => {
    const model = parseCityJSON(doc);
    // tree-1's template is LoD 1, tree-2's LoD 2.1; neither has own surfaces.
    expect(buildCityMeshArrays(model, "L", [0, 0, 0], "1").triangleCount).toBe(
      4,
    );
    expect(
      buildCityMeshArrays(model, "L", [0, 0, 0], ["2.1"]).triangleCount,
    ).toBe(2);
    expect(sameLodGeometry(model, ["1"], ["2.1"])).toBe(false);
    expect(sameLodGeometry(model, ["1", "3"], ["1"])).toBe(true);
  });

  it("draws the placed surfaces", () => {
    const arrays = buildCityMeshArrays(parseCityJSON(doc), "L");
    expect(arrays.triangleCount).toBe(6);
  });

  it("places a template by its matrix, then its reference point", () => {
    const template: ImplicitTemplate = {
      id: 3,
      name: null,
      lod: "2",
      surfaces: [
        {
          type: "WallSurface",
          rings: [
            [
              [1, 0, 0],
              [0, 1, 0],
              [0, 0, 1],
            ],
          ],
          attributes: { a: 1 },
          lod: "2",
        },
      ],
    };
    // A quarter turn about z, with its own translation (0, 0, 10).
    const turn = [0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1, 10, 0, 0, 0, 1];
    const [placed] = placeImplicitSurfaces(template, {
      templateId: 3,
      referencePoint: [100, 200, 0],
      transformationMatrix: turn,
    });
    expect(rings([placed!])).toEqual([
      [
        [
          [100, 201, 10],
          [99, 200, 10],
          [100, 200, 11],
        ],
      ],
    ]);
    expect(placed!.type).toBe("WallSurface");
    expect(placed!.attributes).toEqual({ a: 1 });
  });

  it("bounds a model that carries its templates apart", () => {
    const parsed = parseCityJSON(doc);
    // A CityParquet-shaped model: references and templates, no placed faces.
    const bare: CityModel = {
      ...parsed,
      bbox: null,
      objects: Object.fromEntries(
        Object.entries(parsed.objects).map(([id, o]) => [
          id,
          { ...o, surfaces: [], bbox: null, lod: null },
        ]),
      ),
    };
    expectTrees(withImplicitBounds(bare));
  });
});
