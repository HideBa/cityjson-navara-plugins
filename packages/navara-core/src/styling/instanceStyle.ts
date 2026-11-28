/**
 * The colour rule of an instance styled per instance (`TemplateStyle`
 * `"instance"`): the style evaluator runs once per distinct semantic type of
 * the instance's drawn template surfaces, on the first surface of that type
 * in template order, and the first colour it returns colours the whole
 * instance. Shared by core's `buildSlotStyleColors` (the worker) and the
 * plugin's `computeStyleColors` (a static layer), so both colour alike.
 *
 * Worker-safe: plain typed arrays.
 */
import type { Surface } from "../citymodel/types";
import type { RGB } from "./srgb";

/** What styling an instance needs of its entry; `InstancedTemplate`
 *  satisfies it. */
export interface InstanceStyleEntry {
  readonly count: number;
  /** Per instance, its slot. */
  readonly slotBase: Uint32Array;
  /** Per drawn surface ordinal, the template's surface index. */
  readonly surfaceIndices: Uint32Array;
  /** The slot of the template's first drawn surface; absent for an entry
   *  styled per surface, which has no instance slots. */
  readonly templateSlotBase?: number;
}

/** Per instance slot, its entry: empty for a build styled per surface. */
export function instanceSlotEntries(
  entries: ReadonlyArray<InstanceStyleEntry> | null | undefined,
): Map<number, InstanceStyleEntry> {
  const bySlot = new Map<number, InstanceStyleEntry>();
  for (const entry of entries ?? []) {
    if (entry.templateSlotBase === undefined) continue;
    for (let i = 0; i < entry.count; i++) bySlot.set(entry.slotBase[i]!, entry);
  }
  return bySlot;
}

/**
 * The colour of one instance, or `null` when the evaluator returns none for
 * any of its types (the instance then shows its template's base colours).
 *
 * @param surfaces the object's whole surface list (`objectSurfaces`).
 * @param ownCount the object's own surface count: template surface `k` is
 *   `surfaces[ownCount + k]`.
 * @param evaluate called with the surface's whole-list index, the surface
 *   and the template surface's base colour.
 */
export function instanceStyleColor(
  surfaces: ReadonlyArray<Surface>,
  ownCount: number,
  entry: InstanceStyleEntry,
  slotColors: Float32Array,
  evaluate: (surfaceIndex: number, surface: Surface, base: RGB) => RGB | null,
): RGB | null {
  const templateSlotBase = entry.templateSlotBase ?? 0;
  const seen = new Set<string>();
  for (let k = 0; k < entry.surfaceIndices.length; k++) {
    const index = ownCount + entry.surfaceIndices[k]!;
    const surface = surfaces[index];
    if (!surface || seen.has(surface.type)) continue;
    seen.add(surface.type);
    const at = (templateSlotBase + k) * 3;
    const rgb = evaluate(index, surface, [
      slotColors[at]!,
      slotColors[at + 1]!,
      slotColors[at + 2]!,
    ]);
    if (rgb) return rgb;
  }
  return null;
}
