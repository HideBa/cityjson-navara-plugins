/**
 * `cityMesh.ts` is the engine-free half of the streaming mesh path (Tasks
 * C8/C10a build one of these per resident cell), so this suite imports it
 * directly and never touches `@navaramap/*`.
 */
import { describe, expect, it, vi } from "vitest";
import {
  DoubleSide,
  InstancedBufferAttribute,
  InstancedMesh,
  LineBasicMaterial,
  LineSegments,
  Matrix4,
  MeshLambertMaterial,
  Vector3,
  type BufferGeometry,
  type MeshBasicMaterial,
} from "three";
import {
  makeEnuFrame,
  NO_OBJECT,
  WHOLE_OBJECT,
  type CityMeshArrays,
} from "@cityjson/navara-core";
import {
  addCityMeshArrays,
  CityMeshArraysMesh,
  type AddCityMeshArraysOptions,
} from "../src/cityMesh";
import { DEFAULT_THEME_STYLE } from "../src/themeStyle";
import { CITY_MESH_ARRAYS_KEY } from "../src/cityModelRegistry";
import { FakeThreeView } from "./fakeView";
import {
  SLOT_HIDDEN,
  SLOT_HOVERED,
  SLOT_OVERRIDE,
  SLOT_SELECTED,
} from "../src/slotFlags";
import {
  CityStyleDepthMaterial,
  type CityStyleMaterial,
} from "../src/cityStyle";

/** One triangle in ENU metres, flat, facing +Z (up). */
function arrays(): CityMeshArrays {
  return {
    positions: Float32Array.from([0, 0, 0, 10, 0, 0, 10, 10, 0]),
    normals: Float32Array.from([0, 0, 1, 0, 0, 1, 0, 0, 1]),
    indices: Uint16Array.from([0, 1, 2]),
    objectKeys: ["B1"],
    objectTypes: ["Building"],
    triangleCount: 1,
    slots: Uint32Array.from([0, 0, 0]),
    slotObjects: Uint32Array.from([0]),
    slotSurfaces: Uint32Array.from([2]),
    slotTextures: Int32Array.from([-1]),
    slotColors: new Float32Array(3).fill(0.25),
  };
}

const frame = makeEnuFrame(4.3571, 52.0116, 0);

function opts(
  extra: Partial<AddCityMeshArraysOptions> = {},
): AddCityMeshArraysOptions {
  return { id: "cell:1/0/0", arrays: arrays(), frame, ...extra };
}

/** A downward ECEF ray through the triangle, 100 m above it. */
function ecefRayOntoCell() {
  const m = new Matrix4().fromArray(frame.matrix);
  const origin = new Vector3(5, 3, 100).applyMatrix4(m);
  const direction = new Vector3(0, 0, -1).transformDirection(m);
  return { origin, direction };
}

/** A fake view with the cell descriptor registered and wired to the real mesh. */
async function viewWithCellDescriptor(): Promise<FakeThreeView> {
  const view = new FakeThreeView();
  await view.init();
  view.registerMesh(CITY_MESH_ARRAYS_KEY, class FakeCityMeshArraysDesc {});
  view.descriptorFactory = (_descName, config) => ({
    cityMesh: new CityMeshArraysMesh(
      (config as Record<string, AddCityMeshArraysOptions>)[
        CITY_MESH_ARRAYS_KEY
      ]!,
    ),
  });
  return view;
}

describe("CityMeshArraysMesh", () => {
  it("places the mesh by its ENU frame and disables auto matrix update", () => {
    const mesh = new CityMeshArraysMesh(opts());
    expect(mesh.object3d.matrixAutoUpdate).toBe(false);
    expect(Array.from(mesh.object3d.matrix.elements)).toEqual(
      Array.from(new Matrix4().fromArray(frame.matrix).elements),
    );
    expect(mesh.matrixWorld.elements[12]).toBe(frame.originEcef[0]);
    expect(mesh.triangleCount()).toBe(1);
    mesh.dispose();
  });

  // Real CityJSON carries inconsistent face winding, and this app's own
  // `orientExteriorRing` heuristic (flip a face whose normal points at the
  // object's bbox centre) actively MIS-orients concave geometry — an L-shaped
  // building's inner walls legitimately face their own centroid. Measured on
  // the Delft sample at a fixed camera, front-face culling removed ~1.1% of
  // the viewport in building pixels that double-sided rendering shows.
  it("renders double-sided, so a mis-wound face is not culled away", () => {
    const mesh = new CityMeshArraysMesh(opts());
    expect((mesh.object3d.material as { side: number }).side).toBe(DoubleSide);
  });

  it("asks for a frame after every change the engine cannot see", () => {
    const requestRender = vi.fn();
    const mesh = new CityMeshArraysMesh(opts({ requestRender }));
    requestRender.mockClear();
    mesh.setColors(new Float32Array(3).fill(0.5));
    expect(requestRender).toHaveBeenCalledTimes(1);
    mesh.setVisible(false);
    expect(requestRender).toHaveBeenCalledTimes(2);
    mesh.setVisible(false);
    expect(requestRender).toHaveBeenCalledTimes(2);
    mesh.setThemeStyle({ fill: "tint", tintRGB: [0.5, 0.5, 0.5], edges: null });
    expect(requestRender).toHaveBeenCalledTimes(3);
    mesh.setHighlight([], null);
    expect(requestRender).toHaveBeenCalledTimes(4);
    mesh.dispose();
  });

  it("starts from the base colours and setColors rewrites the texel, sRGB-encoded", () => {
    const mesh = new CityMeshArraysMesh(opts());
    // Linear 0.25 is sRGB 137.
    expect(mesh.styleTexel(0).slice(0, 3)).toEqual([137, 137, 137]);
    mesh.setColors(Float32Array.from([1, 0, 0.5]));
    expect(mesh.styleTexel(0).slice(0, 3)).toEqual([255, 0, 188]);
    mesh.dispose();
  });

  it("setHighlight flags the selected surface and leaves its colour alone", () => {
    const mesh = new CityMeshArraysMesh(opts());
    const surface = {
      kind: "surface" as const,
      layerId: "L",
      objectId: "B1",
      surfaceIndex: 2,
    };
    mesh.setHighlight([surface], null);
    expect(mesh.styleTexel(0)).toEqual([137, 137, 137, SLOT_SELECTED]);
    mesh.setHighlight([], surface);
    expect(mesh.styleTexel(0)[3]).toBe(SLOT_HOVERED);
    // A recolor keeps the hover.
    mesh.setColors(new Float32Array(3).fill(0.5));
    expect(mesh.styleTexel(0)[3]).toBe(SLOT_HOVERED);
    mesh.dispose();
  });

  it("resolveRaycast returns the hit surface plus its ray distance", () => {
    const mesh = new CityMeshArraysMesh(opts());
    const hit = mesh.resolveRaycast(ecefRayOntoCell());
    expect(hit).toEqual({
      objectIndex: 0,
      surfaceIndex: 2,
      distance: expect.any(Number),
    });
    expect(hit!.distance).toBeCloseTo(100, 2);
    mesh.dispose();
  });

  it("resolveRaycast returns null for a hidden mesh and for a miss", () => {
    const mesh = new CityMeshArraysMesh(opts());
    mesh.setVisible(false);
    expect(mesh.resolveRaycast(ecefRayOntoCell())).toBeNull();
    mesh.setVisible(true);
    expect(
      mesh.resolveRaycast({
        origin: { x: 0, y: 0, z: 0 },
        direction: { x: 0, y: 0, z: 1 },
      }),
    ).toBeNull();
    mesh.dispose();
  });

  it("hides a first-level type by flag: not drawn, not counted, not picked", () => {
    const requestRender = vi.fn();
    const mesh = new CityMeshArraysMesh(opts({ requestRender }));
    requestRender.mockClear();
    mesh.setHiddenTypes(["Building"]);
    expect(mesh.styleTexel(0)[3]).toBe(SLOT_HIDDEN);
    expect(mesh.triangleCount()).toBe(0);
    expect(mesh.resolveRaycast(ecefRayOntoCell())).toBeNull();
    expect(requestRender).toHaveBeenCalledTimes(1);
    mesh.setHiddenTypes(["Building"]);
    expect(requestRender).toHaveBeenCalledTimes(1);
    mesh.setHiddenTypes([]);
    expect(mesh.triangleCount()).toBe(1);
    expect(mesh.resolveRaycast(ecefRayOntoCell())).not.toBeNull();
    mesh.dispose();
  });

  it("starts hidden from the option", () => {
    const mesh = new CityMeshArraysMesh(opts({ hiddenTypes: ["Building"] }));
    expect(mesh.triangleCount()).toBe(0);
    mesh.dispose();
  });

  it("batchIdMap is empty under own-raycast and one entry per triangle otherwise", () => {
    const own = new CityMeshArraysMesh(opts());
    expect(own.batchIdMap()).toEqual([]);
    own.dispose();

    const wrapper = new CityMeshArraysMesh(
      opts({ pickStrategy: "pickable-wrapper" }),
    );
    expect(wrapper.batchIdMap()).toEqual([{ objectIndex: 0, surfaceIndex: 2 }]);
    wrapper.dispose();
  });
});

describe("addCityMeshArrays", () => {
  it("returns a handle over the descriptor instance", async () => {
    const view = await viewWithCellDescriptor();
    const handle = addCityMeshArrays(view, opts());

    expect(handle.ref).toBe(view.handles[0]!.ref);
    expect(handle.triangleCount()).toBe(1);
    handle.setColors(new Float32Array(3).fill(0.5));
    handle.setVisible(false);
    expect(view.handles[0]!.visible).toBe(false);
    expect(handle.resolveRaycast(ecefRayOntoCell())).toBeNull(); // hidden
    handle.setVisible(true);
    expect(handle.resolveRaycast(ecefRayOntoCell())).toMatchObject({
      objectIndex: 0,
      surfaceIndex: 2,
    });
    handle.delete();
    expect(view.handles[0]!.deleted).toBe(true);
  });

  it("nests its options under the cell descriptor key", async () => {
    const view = await viewWithCellDescriptor();
    addCityMeshArrays(view, opts({ layerId: "L1", cellKey: "1/0/0" }));

    const config = view.addedConfigs[0]!;
    expect(Object.keys(config)).toContain(CITY_MESH_ARRAYS_KEY);
    expect(config[CITY_MESH_ARRAYS_KEY]).toMatchObject({
      id: "cell:1/0/0",
      layerId: "L1",
      cellKey: "1/0/0",
    });
  });

  it("publishes setThemeStyle, so a themed layer reaches its streamed cells", async () => {
    const view = await viewWithCellDescriptor();
    const handle = addCityMeshArrays(view, opts());
    handle.setThemeStyle({ fill: "vertex", edges: { color: 0x1a1a1a } });
    const mesh = (view.handles[0]!.ref as { cityMesh: CityMeshArraysMesh })
      .cityMesh;
    expect(mesh.object3d.children).toHaveLength(1);
  });
});

/**
 * Scene themes. The behaviour lives in `themeStyle.ts` and is shared with
 * `CityModelMesh`, so it is asserted once, here, on the simpler class; the
 * model-backed suite covers only what a geometry rebuild can break.
 */
describe("CityMeshArraysMesh.setThemeStyle", () => {
  const edgeChild = (m: CityMeshArraysMesh) =>
    m.object3d.children[0] as LineSegments<BufferGeometry, LineBasicMaterial>;

  it("tints UNCLAMPED, because material.color is a raw linear multiplier", () => {
    const m = new CityMeshArraysMesh(opts());
    m.setThemeStyle({ fill: "tint", tintRGB: [0.4, 2.2, 2.6], edges: null });
    const color = (m.object3d.material as MeshBasicMaterial).color;
    expect(color.r).toBeCloseTo(0.4, 5);
    // > 1 is the whole point: `setHex`/`set` would sRGB-convert and clamp this
    // to 1, and the cyber neon tint would stop being HDR.
    expect(color.g).toBeCloseTo(2.2, 5);
    expect(color.b).toBeCloseTo(2.6, 5);
    m.dispose();
  });

  it("restores a white multiplier when the fill goes back to vertex colours", () => {
    const m = new CityMeshArraysMesh(opts());
    m.setThemeStyle({ fill: "tint", tintRGB: [0.02, 0.02, 0.03], edges: null });
    m.setThemeStyle(DEFAULT_THEME_STYLE);
    const color = (m.object3d.material as MeshBasicMaterial).color;
    expect([color.r, color.g, color.b]).toEqual([1, 1, 1]);
    m.dispose();
  });

  it("adds the structural edges as a child of the mesh itself", () => {
    const m = new CityMeshArraysMesh(opts());
    m.setThemeStyle({ fill: "vertex", edges: { color: 0x1a1a1a } });

    const line = edgeChild(m);
    expect(line).toBeInstanceOf(LineSegments);
    // One triangle: three boundary edges, two endpoints each.
    expect(line.geometry.getAttribute("position").count).toBe(6);
    // A child, so it inherits the cell's ENU->ECEF placement rather than
    // needing a second copy of it.
    expect(line.parent).toBe(m.object3d);
    expect(line.matrixWorld.elements).toEqual(m.object3d.matrixWorld.elements);
    m.dispose();
  });

  it("gives the edge lines a finite unit normal, because they ride into the MRT scene", () => {
    // The parent mesh draws in the engine's G-buffer scene, and its child
    // goes with it. The line material compiles from three's `basic` shader,
    // which the engine patches to ALWAYS compute and write the normal; an
    // absent attribute reads as (0,0,0), normalises to NaN, and one NaN texel
    // poisons the shared normal buffer for every effect that reads it.
    const m = new CityMeshArraysMesh(opts());
    m.setThemeStyle({ fill: "vertex", edges: { color: 0x1a1a1a } });
    const normal = edgeChild(m).geometry.getAttribute("normal");
    expect(normal).toBeDefined();
    expect(normal.count).toBe(6);
    for (let i = 0; i < normal.count; i++) {
      const [x, y, z] = [normal.getX(i), normal.getY(i), normal.getZ(i)];
      expect(Number.isFinite(x + y + z)).toBe(true);
      expect(Math.hypot(x, y, z)).toBeCloseTo(1, 6);
    }
    m.dispose();
  });

  it("reads a plain edge colour as sRGB and an hdr triple as linear", () => {
    const m = new CityMeshArraysMesh(opts());
    m.setThemeStyle({ fill: "vertex", edges: { color: 0x1a1a1a } });
    // 0x1a is 0.102 in sRGB, ~0.0103 once converted to the working space.
    expect(edgeChild(m).material.color.r).toBeCloseTo(0.0103, 4);

    m.setThemeStyle({
      fill: "vertex",
      edges: { color: 0x00ffff, hdr: [0.4, 2.2, 2.6] },
    });
    // Same child, recoloured — and the hdr triple wins, unconverted.
    expect(m.object3d.children).toHaveLength(1);
    expect(edgeChild(m).material.color.g).toBeCloseTo(2.2, 5);
    m.dispose();
  });

  it("removes AND disposes the edge child when the theme drops edges", () => {
    const m = new CityMeshArraysMesh(opts());
    m.setThemeStyle({ fill: "vertex", edges: { color: 0x1a1a1a } });
    const line = edgeChild(m);
    const geometry = vi.spyOn(line.geometry, "dispose");
    const material = vi.spyOn(line.material, "dispose");

    m.setThemeStyle(DEFAULT_THEME_STYLE);
    expect(m.object3d.children).toHaveLength(0);
    expect(geometry).toHaveBeenCalled();
    expect(material).toHaveBeenCalled();
    m.dispose();
  });

  it("is a no-op for an equal style, so a re-push does not rebuild the edges", () => {
    const m = new CityMeshArraysMesh(opts());
    m.setThemeStyle({ fill: "vertex", edges: { color: 0x1a1a1a } });
    const before = edgeChild(m).geometry;
    // A structurally equal style from a fresh policy object: the app re-pushes
    // layer state on every sync, and rebuilding the edge geometry each time
    // would re-extract every edge of every layer per sync.
    m.setThemeStyle({ fill: "vertex", edges: { color: 0x1a1a1a } });
    expect(edgeChild(m).geometry).toBe(before);
    m.dispose();
  });

  it("disposes a live edge child with the mesh", () => {
    const m = new CityMeshArraysMesh(opts());
    m.setThemeStyle({ fill: "vertex", edges: { color: 0x1a1a1a } });
    const line = edgeChild(m);
    const geometry = vi.spyOn(line.geometry, "dispose");
    const material = vi.spyOn(line.material, "dispose");
    m.dispose();
    expect(geometry).toHaveBeenCalled();
    expect(material).toHaveBeenCalled();
  });
});

/** The streaming twin of `CityModelMesh lighting`: both classes must agree. */
describe("CityMeshArraysMesh lighting", () => {
  it("draws with a lit Lambert material", () => {
    const m = new CityMeshArraysMesh(opts());
    expect(m.object3d.material).toBeInstanceOf(MeshLambertMaterial);
    m.dispose();
  });

  it("registers its material with the shadow hooks and unregisters it on dispose", () => {
    const hooks = { register: vi.fn(), unregister: vi.fn() };
    const m = new CityMeshArraysMesh(opts({ shadowMaterials: hooks }));
    const material = m.object3d.material;
    expect(hooks.register).toHaveBeenCalledTimes(1);
    expect(hooks.register).toHaveBeenCalledWith(material);
    m.dispose();
    expect(hooks.unregister).toHaveBeenCalledTimes(1);
    expect(hooks.unregister).toHaveBeenCalledWith(material);
  });

  it("casts its shadow through a depth material reading its own style texture", () => {
    const m = new CityMeshArraysMesh(opts());
    const depth = m.object3d.customDepthMaterial as CityStyleDepthMaterial;
    // A plain depth material: the lit one samples the shadow maps it would be
    // drawing into, which WebGL refuses as a feedback loop.
    expect(depth).toBeInstanceOf(CityStyleDepthMaterial);
    expect(depth.styleUniforms).toBe(
      (m.object3d.material as CityStyleMaterial).styleUniforms,
    );
    const dispose = vi.spyOn(depth, "dispose");
    m.dispose();
    expect(dispose).toHaveBeenCalled();
  });
});

describe("CityMeshArraysMesh instanced templates", () => {
  /** The cell's triangle, plus a 2 m square template instanced at (50, 0)
   *  and (80, 0), each its object's surface 1 (after one own surface). */
  function withInstances(): CityMeshArrays {
    const base = arrays();
    return {
      ...base,
      objectKeys: ["B1", "T1", "T2"],
      objectTypes: ["Building", "SolitaryVegetationObject", "Bridge"],
      triangleCount: 1 + 2 * 2,
      slotObjects: Uint32Array.from([0, 1, 2]),
      slotSurfaces: Uint32Array.from([2, 1, 1]),
      slotTextures: Int32Array.from([-1, -1, -1]),
      slotColors: new Float32Array(9).fill(0.25),
      instanced: [
        {
          templateId: 0,
          positions: Float32Array.from([
            -1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0,
          ]),
          normals: Float32Array.from([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]),
          indices: Uint16Array.from([0, 1, 2, 0, 2, 3]),
          vertexSurface: new Uint32Array(4),
          surfaceIndices: Uint32Array.from([0]),
          triangleCount: 2,
          count: 2,
          matrices: Float32Array.from([
            ...new Matrix4().makeTranslation(50, 0, 0).elements,
            ...new Matrix4().makeTranslation(80, 0, 0).elements,
          ]),
          slotBase: Uint32Array.from([1, 2]),
        },
      ],
    };
  }

  function rayOnto(x: number) {
    const m = new Matrix4().fromArray(frame.matrix);
    return {
      origin: new Vector3(x + 0.2, 0.3, 100).applyMatrix4(m),
      direction: new Vector3(0, 0, -1).transformDirection(m),
    };
  }

  it("draws, picks and hides an instance through its slot", () => {
    const mesh = new CityMeshArraysMesh(opts({ arrays: withInstances() }));
    expect(mesh.triangleCount()).toBe(5);
    expect(mesh.resolveRaycast(rayOnto(50))).toMatchObject({
      objectIndex: 1,
      surfaceIndex: 1,
    });
    expect(mesh.resolveRaycast(rayOnto(80))).toMatchObject({ objectIndex: 2 });
    mesh.setHiddenTypes(["Bridge"]);
    expect(mesh.resolveRaycast(rayOnto(80))).toBeNull();
    expect(mesh.triangleCount()).toBe(3);
    expect(mesh.styleTexel(2)[3] & SLOT_HIDDEN).toBe(SLOT_HIDDEN);
    // The root is bounded by its instances too: Navara culls on it.
    expect(
      mesh.object3d.geometry.boundingSphere!.containsPoint(
        new Vector3(80, 0, 0),
      ),
    ).toBe(true);
    mesh.dispose();
    expect(mesh.object3d.children).toHaveLength(0);
  });

  /** The same cell styled per instance: the template's one surface is slot
   *  1, the two instances slots 2 and 3. */
  function perInstance(): CityMeshArrays {
    const base = withInstances();
    const entry = base.instanced![0]!;
    return {
      ...base,
      slotObjects: Uint32Array.from([0, NO_OBJECT, 1, 2]),
      slotSurfaces: Uint32Array.from([2, 0, WHOLE_OBJECT, WHOLE_OBJECT]),
      slotTextures: Int32Array.from([-1, -1, -1, -1]),
      slotColors: Float32Array.from([
        0.25,
        0.25,
        0.25,
        0.5,
        0.5,
        0.5,
        NaN,
        NaN,
        NaN,
        NaN,
        NaN,
        NaN,
      ]),
      templateStyle: "instance",
      instanced: [
        {
          ...entry,
          slotBase: Uint32Array.from([2, 3]),
          templateSlotBase: 1,
          surfaceOffset: Uint32Array.from([1, 1]),
        },
      ],
    };
  }

  it("styled per instance, picks the exact surface and hides by the instance", () => {
    const mesh = new CityMeshArraysMesh(opts({ arrays: perInstance() }));
    expect(mesh.resolveRaycast(rayOnto(50))).toMatchObject({
      objectIndex: 1,
      surfaceIndex: 1,
    });
    mesh.setHiddenTypes(["Bridge"]);
    expect(mesh.resolveRaycast(rayOnto(80))).toBeNull();
    expect(mesh.triangleCount()).toBe(3);
    expect(mesh.styleTexel(3)[3] & SLOT_HIDDEN).toBe(SLOT_HIDDEN);
    expect(mesh.styleTexel(1)[3] & SLOT_HIDDEN).toBe(0);
    const child = mesh.object3d.children.find(
      (c): c is InstancedMesh => c instanceof InstancedMesh,
    )!;
    const templateSlot = child.geometry.getAttribute(
      "cityTemplateSlot",
    ) as InstancedBufferAttribute;
    expect([...(templateSlot.array as Uint32Array)]).toEqual([1]);
    expect(templateSlot.meshPerAttribute).toBe(2);
    // A worker colour for one instance overrides its template's.
    mesh.setColors([0.25, 0.25, 0.25, 0.5, 0.5, 0.5, 1, 0, 0, NaN, NaN, NaN]);
    expect(mesh.styleTexel(2)[3] & SLOT_OVERRIDE).toBe(SLOT_OVERRIDE);
    expect(mesh.styleTexel(3)[3] & SLOT_OVERRIDE).toBe(0);
    mesh.dispose();
  });
});
