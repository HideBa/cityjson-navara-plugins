/**
 * The cell message's transfer list: every buffer once, the instanced
 * entries' shared template arrays included.
 */
import { describe, expect, it } from "vitest";
import type { InstancedTemplate } from "@cityjson/navara-core";
import {
  assertCellGeometry,
  cellTransferList,
  emptyCellGeometry,
  type CellGeometry,
} from "../src/workerProtocol";

function entry(
  shared: Pick<
    InstancedTemplate,
    "positions" | "normals" | "indices" | "vertexSurface" | "surfaceIndices"
  >,
  slot: number,
): InstancedTemplate {
  return {
    templateId: 0,
    ...shared,
    triangleCount: 1,
    count: 1,
    matrices: new Float32Array(16),
    slotBase: Uint32Array.of(slot),
  };
}

describe("cellTransferList", () => {
  it("lists a template array two entries share once, and the transfer succeeds", () => {
    const shared = {
      positions: new Float32Array(9),
      normals: new Float32Array(9),
      indices: Uint32Array.of(0, 1, 2),
      vertexSurface: new Uint32Array(3),
      surfaceIndices: new Uint32Array(1),
    };
    const g: CellGeometry = {
      ...emptyCellGeometry(),
      slotObjects: new Uint32Array(2),
      slotSurfaces: new Uint32Array(2),
      slotTextures: new Int32Array(2),
      baseColors: new Float32Array(6),
      triangleCount: 2,
      instanced: [entry(shared, 0), entry(shared, 1)],
    };
    assertCellGeometry(g);
    const list = cellTransferList(g);
    expect(new Set(list).size).toBe(list.length);
    expect(list).toContain(shared.positions.buffer);
    const moved = structuredClone(g, { transfer: list });
    expect(moved.instanced![0]!.positions).toHaveLength(9);
    expect(shared.positions.byteLength).toBe(0);
  });

  it("rejects an instance whose slots run past the slot tables", () => {
    const g: CellGeometry = {
      ...emptyCellGeometry(),
      triangleCount: 1,
      instanced: [
        entry(
          {
            positions: new Float32Array(9),
            normals: new Float32Array(9),
            indices: Uint32Array.of(0, 1, 2),
            vertexSurface: new Uint32Array(3),
            surfaceIndices: new Uint32Array(1),
          },
          0,
        ),
      ],
    };
    expect(() => assertCellGeometry(g)).toThrow(/past the last of 0/);
  });

  it("accepts an entry styled per instance and transfers its own counts", () => {
    const shared = {
      positions: new Float32Array(9),
      normals: new Float32Array(9),
      indices: Uint32Array.of(0, 1, 2),
      vertexSurface: Uint32Array.of(0, 0, 1),
      surfaceIndices: Uint32Array.of(0, 1),
    };
    // Slots 0-1: the template's two surfaces; slot 2: the one instance.
    const g: CellGeometry = {
      ...emptyCellGeometry(),
      slotObjects: new Uint32Array(3),
      slotSurfaces: new Uint32Array(3),
      slotTextures: new Int32Array(3),
      baseColors: new Float32Array(9),
      triangleCount: 1,
      templateStyle: "instance",
      instanced: [
        {
          ...entry(shared, 2),
          templateSlotBase: 0,
          surfaceOffset: Uint32Array.of(0),
        },
      ],
    };
    assertCellGeometry(g);
    expect(cellTransferList(g)).toContain(
      g.instanced![0]!.surfaceOffset!.buffer,
    );
    expect(() =>
      assertCellGeometry({
        ...g,
        instanced: [{ ...g.instanced![0]!, templateSlotBase: 2 }],
      }),
    ).toThrow(/template/);
  });
});
