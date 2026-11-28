/**
 * The instanced children of a city mesh: one `InstancedMesh` per instanced
 * template of its build (`CityMeshArrays.instanced`), shared by both mesh
 * classes so a tree draws the same from a file and from a stream.
 *
 * Each child draws with the root's city material and depth material, casts
 * and receives shadows, and carries the root's world matrix outright (Navara
 * never composes a child's matrix). Its vertices carry `citySlot` = the
 * surface's ordinal within the template, and two instanced attributes:
 * `cityInstanceSlot`, the entry's `slotBase` (styled per surface, the slot of
 * the instance's first surface; per instance, its one slot), and
 * `cityTemplateSlot`, the entry's `templateSlotBase` or `PER_SURFACE`. The
 * style patch reads them under `USE_INSTANCING` (`cityStyle.ts`), so colour,
 * highlight and hiding read the same slot tables as every other surface.
 * `cityTemplateSlot` is one value per entry, bound with a divisor of the
 * instance count, so it costs one element per entry. Entries that share
 * template arrays share their `BufferAttribute`s, so a template uploads once.
 *
 * Engine-free: `three` only.
 */
import {
  BufferAttribute,
  BufferGeometry,
  InstancedBufferAttribute,
  InstancedMesh,
  Sphere,
  type Intersection,
  type Material,
  type Mesh,
  type Object3D,
} from "three";
import type { InstancedTemplate } from "@cityjson/navara-core";
import type { InstancedEdgeSource } from "./themeStyle";
import { PER_SURFACE } from "./cityStyle";
import type { SurfaceRef } from "./pickTypes";

/** What a hit on an instance resolves to: the slot whose flags it draws
 *  with, and the object and its whole-list surface index. */
export interface InstanceHit extends SurfaceRef {
  readonly slot: number;
}

interface SharedTemplate {
  readonly position: BufferAttribute;
  readonly normal: BufferAttribute;
  readonly slot: BufferAttribute;
  readonly index: BufferAttribute;
  readonly sphere: Sphere;
}

export class InstancedTemplateChildren {
  private meshes: InstancedMesh[] = [];
  private entries: readonly InstancedTemplate[] = [];

  /**
   * @param root the mesh the children hang off and copy the world matrix of.
   * @param depthMaterial what the children draw into the shadow map.
   */
  constructor(
    private readonly root: Mesh,
    private readonly depthMaterial: Material,
  ) {}

  /** The children, in entry order: what a raycast tests. */
  get objects(): readonly InstancedMesh[] {
    return this.meshes;
  }

  /** The entries drawn, paired with {@link objects}. */
  get drawn(): readonly InstancedTemplate[] {
    return this.entries;
  }

  /** Replace the children with one per entry of a new build. */
  sync(
    entries: ReadonlyArray<InstancedTemplate> | null | undefined,
    material: Material,
  ): void {
    this.clear();
    this.entries = entries ?? [];
    const shared = new Map<Float32Array, SharedTemplate>();
    this.entries.forEach((entry, i) => {
      let template = shared.get(entry.positions);
      if (!template) {
        const position = new BufferAttribute(entry.positions, 3);
        const probe = new BufferGeometry();
        probe.setAttribute("position", position);
        probe.computeBoundingSphere();
        template = {
          position,
          normal: new BufferAttribute(entry.normals, 3),
          slot: new BufferAttribute(entry.vertexSurface, 1),
          index: new BufferAttribute(entry.indices, 1),
          sphere: probe.boundingSphere!,
        };
        shared.set(entry.positions, template);
      }
      const geometry = new BufferGeometry();
      geometry.setAttribute("position", template.position);
      geometry.setAttribute("normal", template.normal);
      geometry.setAttribute("citySlot", template.slot);
      geometry.setIndex(template.index);
      // A Uint32Array: three binds it with vertexAttribIPointer, as the
      // shader's `uint` input needs.
      geometry.setAttribute(
        "cityInstanceSlot",
        new InstancedBufferAttribute(entry.slotBase, 1),
      );
      // One value for every instance of the entry: its divisor is the
      // instance count, so instance `i` reads element `floor(i / count)`.
      geometry.setAttribute(
        "cityTemplateSlot",
        new InstancedBufferAttribute(
          Uint32Array.of(entry.templateSlotBase ?? PER_SURFACE),
          1,
          false,
          Math.max(1, entry.count),
        ),
      );
      geometry.boundingSphere = template.sphere.clone();
      const mesh = new InstancedMesh(geometry, material, entry.count);
      // The build's own matrices, aliased: a re-placement moves them in
      // place and flags the attribute.
      mesh.instanceMatrix = new InstancedBufferAttribute(entry.matrices, 16);
      mesh.computeBoundingSphere();
      mesh.name = `${this.root.name}:instances${i}`;
      mesh.userData = { ...this.root.userData };
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.customDepthMaterial = this.depthMaterial;
      mesh.matrixAutoUpdate = false;
      mesh.matrixWorld.copy(this.root.matrixWorld);
      mesh.matrixWorldNeedsUpdate = false;
      this.root.add(mesh);
      this.meshes.push(mesh);
    });
  }

  /** Every child draws with `material` (the root's, or under a texture
   *  theme the root's untextured group's). */
  setMaterial(material: Material): void {
    for (const mesh of this.meshes) mesh.material = material;
  }

  /** The root was re-placed: copy its world matrix again. */
  syncMatrixWorld(): void {
    for (const mesh of this.meshes) {
      mesh.matrixWorld.copy(this.root.matrixWorld);
    }
  }

  /** The entries' matrices were moved in place: upload and re-bound them. */
  matricesChanged(): void {
    for (const mesh of this.meshes) {
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
    }
  }

  /** Grow `sphere` (in the root's space) to hold every instance. */
  extendBounds(sphere: Sphere): void {
    for (const mesh of this.meshes) {
      if (mesh.boundingSphere) sphere.union(mesh.boundingSphere);
    }
  }

  /**
   * What a hit on one of the children names, or `null` for a hit on anything
   * else. Styled per surface, the hit surface's own slot and its entries in
   * the slot tables; per instance, the instance's slot, and the surface it
   * hit through `vertexSurface` and the instance's own surface count.
   */
  hitOf(
    hit: Intersection<Object3D>,
    tables: {
      readonly slotObjects: Uint32Array;
      readonly slotSurfaces: Uint32Array;
    },
  ): InstanceHit | null {
    const e = this.meshes.indexOf(hit.object as InstancedMesh);
    if (e < 0 || hit.instanceId === undefined || !hit.face) return null;
    const entry = this.entries[e]!;
    const i = hit.instanceId;
    const ordinal = entry.vertexSurface[hit.face.a]!;
    if (entry.surfaceOffset) {
      const slot = entry.slotBase[i]!;
      return {
        slot,
        objectIndex: tables.slotObjects[slot]!,
        surfaceIndex: entry.surfaceOffset[i]! + entry.surfaceIndices[ordinal]!,
      };
    }
    const slot = entry.slotBase[i]! + ordinal;
    return {
      slot,
      objectIndex: tables.slotObjects[slot]!,
      surfaceIndex: tables.slotSurfaces[slot]!,
    };
  }

  /** The slots template vertex `v` of instance `i` of child `e` reads: its
   *  own, and styled per instance the template surface's. */
  slotsOfVertex(
    e: number,
    i: number,
    v: number,
  ): { readonly slot: number; readonly templateSlot?: number } {
    const entry = this.entries[e]!;
    const ordinal = entry.vertexSurface[v]!;
    if (entry.templateSlotBase === undefined) {
      return { slot: entry.slotBase[i]! + ordinal };
    }
    return {
      slot: entry.slotBase[i]!,
      templateSlot: entry.templateSlotBase + ordinal,
    };
  }

  /** Triangles of the instances whose object `hidden` does not mark. */
  drawnTriangles(slotObjects: Uint32Array, hidden: Uint8Array): number {
    let drawn = 0;
    for (const entry of this.entries) {
      for (let i = 0; i < entry.count; i++) {
        if (hidden[slotObjects[entry.slotBase[i]!]!] !== 1) {
          drawn += entry.triangleCount;
        }
      }
    }
    return drawn;
  }

  /** Per child, its template and the matrices of the instances whose first
   *  slot `isSlotHidden` does not mark: what the theme outlines. */
  edgeSources(isSlotHidden: (slot: number) => boolean): InstancedEdgeSource[] {
    return this.entries.map((entry, e) => {
      const matrices = new Float32Array(entry.count * 16);
      let count = 0;
      for (let i = 0; i < entry.count; i++) {
        if (isSlotHidden(entry.slotBase[i]!)) continue;
        matrices.set(entry.matrices.subarray(i * 16, i * 16 + 16), count * 16);
        count++;
      }
      return {
        positions: entry.positions,
        indices: entry.indices,
        matrices: matrices.subarray(0, count * 16),
        count,
        bounds: this.meshes[e]!.boundingSphere,
      };
    });
  }

  private clear(): void {
    for (const mesh of this.meshes) {
      this.root.remove(mesh);
      mesh.geometry.dispose();
      mesh.dispose();
    }
    this.meshes = [];
    this.entries = [];
  }

  dispose(): void {
    this.clear();
  }
}
