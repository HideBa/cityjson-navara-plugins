/**
 * Implicit geometry drawn as instances: one `InstancedMesh` child per
 * instanced template, on the root's material and placement, picked through
 * its `instanceId` and hidden by the same style flags as any surface.
 */
import { describe, expect, it } from "vitest";
import { InstancedMesh, Matrix4, Vector3, type LineSegments } from "three";
import type {
  CityModel,
  CityObject,
  ImplicitTemplate,
  Surface,
  Vec3,
} from "@cityjson/navara-core";
import {
  raisePositionsInEnu,
  type SurfaceStyleEvaluator,
} from "@cityjson/navara-core";
import { CityModelMesh } from "../src/cityModelMesh";
import { DEFAULT_HIGHLIGHT_RGB } from "../src/surfaceColorLayers";

const p = (x: number, y: number, z: number): Vec3 => [x, y, z];
const face = (type: Surface["type"], ring: Vec3[]): Surface => ({
  type,
  rings: [ring],
  attributes: {},
  lod: "2",
});

/** A 2 m box, 6 m tall, standing on its origin. */
const box: ImplicitTemplate = (() => {
  const [a, b, c, d] = [p(-1, -1, 0), p(1, -1, 0), p(1, 1, 0), p(-1, 1, 0)];
  const [e, f, g, h] = [p(-1, -1, 6), p(1, -1, 6), p(1, 1, 6), p(-1, 1, 6)];
  return {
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
})();

function tree(id: string, x: number, type = "SolitaryVegetationObject") {
  return {
    id,
    objectType: type,
    attributes: {},
    surfaces: [],
    bbox: [x - 1, 446000 - 1, 0, x + 1, 446000 + 1, 6],
    children: [],
    parents: [],
    lod: "2",
    implicitGeometry: {
      templateId: 0,
      referencePoint: p(x, 446000, 0),
      transformationMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    },
  } satisfies CityObject;
}

const model: CityModel = {
  sourceEncoding: "cityjson",
  metadata: { referenceSystem: "https://www.opengis.net/def/crs/EPSG/0/7415" },
  bbox: [85000, 445999, 0, 85601, 446001, 6],
  objects: {
    T: tree("T", 85000),
    B: tree("B", 85600, "Bridge"),
  },
  vertexCount: 0,
  implicitTemplates: new Map([[0, box]]),
};

const opts = {
  id: "L1",
  model,
  crs: "https://www.opengis.net/def/crs/EPSG/0/7415",
  makePlacementMatrix: () => new Matrix4().makeTranslation(1, 2, 3),
};

function instancedChildren(m: CityModelMesh): InstancedMesh[] {
  return m.object3d.children.filter(
    (c): c is InstancedMesh => c instanceof InstancedMesh,
  );
}

/** Straight down onto the instance's own position. */
function downOnto(mesh: InstancedMesh, i = 0) {
  const at = new Vector3().setFromMatrixPosition(
    new Matrix4().fromArray(mesh.instanceMatrix.array, i * 16),
  );
  at.applyMatrix4(mesh.matrixWorld);
  return {
    origin: { x: at.x + 0.3, y: at.y + 0.2, z: at.z + 1000 },
    direction: { x: 0, y: 0, z: -1 },
  };
}

describe("CityModelMesh instanced templates", () => {
  it("draws each template as an InstancedMesh child on the root's material and placement", () => {
    const m = new CityModelMesh(opts);
    const root = m.object3d;
    const children = instancedChildren(m);
    // One per cell: the two trees are 600 m apart.
    expect(children).toHaveLength(2);
    for (const child of children) {
      expect(child.count).toBe(1);
      expect(child.material).toBe(root.material);
      expect(child.customDepthMaterial).toBe(root.customDepthMaterial);
      expect(child.castShadow).toBe(true);
      expect(child.receiveShadow).toBe(true);
      expect(child.matrixAutoUpdate).toBe(false);
      expect(child.matrixWorld.equals(root.matrixWorld)).toBe(true);
      expect(child.boundingSphere).not.toBeNull();
      expect(child.geometry.getAttribute("cityInstanceSlot")).toBeDefined();
    }
    // The two entries share the template's buffers.
    expect(children[0]!.geometry.getAttribute("position")).toBe(
      children[1]!.geometry.getAttribute("position"),
    );
    // The root has no own vertices, and is bounded by its instances.
    expect(root.geometry.getAttribute("position").count).toBe(0);
    expect(root.geometry.boundingSphere!.radius).toBeGreaterThan(290);
    expect(m.triangleCount()).toBe(24);
    m.dispose();
  });

  it("returns the instance's object and surface for a ray through it", () => {
    const m = new CityModelMesh(opts);
    const [first, second] = instancedChildren(m);
    // Straight down, the roof (template surface 5) is hit first.
    const hits = [first!, second!].map((c) =>
      m.resolveRaycastSelection(downOnto(c)),
    );
    expect(hits.map((h) => h?.objectId).sort()).toEqual(["B", "T"]);
    for (const hit of hits) expect(hit?.surfaceIndex).toBe(5);
    m.dispose();
  });

  it("skips a hidden instance and leaves its triangles out of the count", () => {
    const m = new CityModelMesh(opts);
    const bridge = instancedChildren(m).find(
      (c) => m.resolveRaycastSelection(downOnto(c))?.objectId === "B",
    )!;
    m.setHiddenTypes(["Bridge"]);
    expect(m.raycast(downOnto(bridge))).toBeNull();
    expect(m.triangleCount()).toBe(12);
    m.setVisibleObjectIds(new Set(["B"]));
    expect(m.triangleCount()).toBe(0);
    m.dispose();
  });

  it("outlines each visible instance under a theme with edges", () => {
    const m = new CityModelMesh(opts);
    m.setThemeStyle({ fill: "vertex", edges: { color: 0x000000 } });
    const edgeLines = () =>
      m.object3d.children.filter((c) =>
        c.name.endsWith(":instanceEdges"),
      ) as LineSegments[];
    const counts = () =>
      edgeLines().map(
        (l) =>
          (l.geometry as unknown as { instanceCount: number }).instanceCount,
      );
    expect(counts()).toEqual([1, 1]);
    for (const line of edgeLines()) {
      expect(line.geometry.getAttribute("position").count).toBeGreaterThan(0);
      expect(line.matrixWorld.equals(m.object3d.matrixWorld)).toBe(true);
    }
    m.setHiddenTypes(["Bridge"]);
    expect(counts()).toEqual([1]);
    m.dispose();
  });

  it("moves the instances with the vertical datum offset, as their vertices", () => {
    const m = new CityModelMesh(opts);
    const child = instancedChildren(m)[0]!;
    const t = child.instanceMatrix.array as Float32Array;
    const expected = raisePositionsInEnu(
      Float32Array.from(t.subarray(12, 15)),
      m.getPlacement().frame,
      43,
    );
    m.setHeightOffset(43);
    expect([...t.subarray(12, 15)]).toEqual([...expected]);
    expect(child.instanceMatrix.version).toBeGreaterThan(0);
    m.dispose();
  });
});

describe("CityModelMesh instanced templates styled per instance", () => {
  const roofs = (): SurfaceStyleEvaluator => (surface, object) =>
    surface.surface.type === "RoofSurface" && object.objectId === "T"
      ? [0, 0, 1]
      : null;

  /** What instance `i` of child `c` draws at template vertex `v`. */
  const drawnAt = (m: CityModelMesh, c: number, v: number) =>
    m.drawnInstanceColorAt(c, 0, v);
  /** A template vertex of each surface, by its ordinal. */
  const vertexOf = (m: CityModelMesh, ordinal: number): number => {
    const surfaces = instancedChildren(m)[0]!.geometry.getAttribute("citySlot")
      .array as Uint32Array;
    return surfaces.indexOf(ordinal);
  };

  it("styles per surface by default, and per instance when asked", () => {
    const surface = new CityModelMesh(opts);
    expect(surface.getTemplateStyle()).toBe("surface");
    const instance = new CityModelMesh({ ...opts, templateStyle: "instance" });
    expect(instance.getTemplateStyle()).toBe("instance");
    // Per instance: the box's six surfaces once, and one slot per tree.
    expect(instance.slotCount()).toBe(6 + 2);
    expect(surface.slotCount()).toBe(12);
    expect(instance.triangleCount()).toBe(surface.triangleCount());
    surface.dispose();
    instance.dispose();
  });

  it("colours the whole instance with its first coloured type", () => {
    const m = new CityModelMesh({ ...opts, templateStyle: "instance" });
    m.setStyle(roofs());
    const children = instancedChildren(m);
    const tree = children.findIndex(
      (c) => m.resolveRaycastSelection(downOnto(c))?.objectId === "T",
    );
    const wall = vertexOf(m, 1);
    expect(drawnAt(m, tree, wall)).toEqual([0, 0, 1]);
    expect(drawnAt(m, tree, vertexOf(m, 5))).toEqual([0, 0, 1]);
    // The bridge has no roof rule: it shows the template's own colours.
    const other = drawnAt(m, 1 - tree, wall);
    expect(other).not.toEqual([0, 0, 1]);
    m.setStyle(null);
    expect(drawnAt(m, tree, wall)).toEqual(other);
    m.dispose();
  });

  it("picks the exact surface and highlights the whole instance", () => {
    const m = new CityModelMesh({ ...opts, templateStyle: "instance" });
    const children = instancedChildren(m);
    const hit = m.resolveRaycastSelection(downOnto(children[0]!))!;
    expect(hit.surfaceIndex).toBe(5);
    m.setHighlight([hit]);
    const highlight = DEFAULT_HIGHLIGHT_RGB.highlight;
    expect(drawnAt(m, 0, vertexOf(m, 1))[0]).toBeCloseTo(highlight[0], 6);
    expect(drawnAt(m, 1, vertexOf(m, 1))[0]).not.toBeCloseTo(highlight[0], 6);
    m.setHiddenTypes(["Bridge"]);
    expect(m.triangleCount()).toBe(12);
    m.dispose();
  });

  it("rebuilds when the setting changes, keeping its style", () => {
    const m = new CityModelMesh(opts);
    m.setStyle(roofs());
    m.setTemplateStyle("instance");
    expect(m.slotCount()).toBe(8);
    const tree = instancedChildren(m).findIndex(
      (c) => m.resolveRaycastSelection(downOnto(c))?.objectId === "T",
    );
    expect(drawnAt(m, tree, vertexOf(m, 1))).toEqual([0, 0, 1]);
    m.setTemplateStyle("surface");
    expect(m.slotCount()).toBe(12);
    // Per surface, the rule colours the roof only.
    expect(drawnAt(m, tree, vertexOf(m, 1))).not.toEqual([0, 0, 1]);
    expect(drawnAt(m, tree, vertexOf(m, 5))).toEqual([0, 0, 1]);
    m.dispose();
  });
});
