/**
 * The CityParquet source behind the stream worker core: opens a package's
 * object tables through range buffers (HTTP ranges or local Blobs), answers
 * probes from the family index without reading, and reads whole families by
 * row range for a fetch.
 *
 * Worker memory: the adapter holds the opened stream — its family index and
 * per-table row-group layout — and, during a fetch, only the batch being
 * decoded. Resident cell models belong to the core's cell cache and leave it
 * on `evict`.
 *
 * Engine-free: no `@navaramap/*` imports.
 */
import {
  asyncBufferFromBlob,
  asyncBufferFromHttp,
  RangeNotSupportedError,
  type RangeBuffer,
} from "./rangeSource";
import {
  AdmissionRefusedError,
  openCityParquetStream,
  type CityParquetStream,
  type ReadBatch,
} from "./streamReader";
import {
  localMetricFrameFromDescriptor,
  higherLod,
  mergeBBox,
  withImplicitBounds,
  type BBox3,
  type CityModel,
  type CityObject,
  type ImplicitTemplates,
  type LocalMetricFrame,
} from "@cityjson/navara-core";
import { decodeImplicitTemplates } from "./decodeTable";
import { readImplicitGeometriesTable } from "./tableReader";
import type {
  AdmissionError,
  OpenedSource,
  OpenRequest,
  StreamHeader,
  StreamSource,
  StreamSourceAdapter,
} from "@cityjson/navara-stream/worker";

/** A fetch whose query box would read more rows than this (hits plus merge
 *  gaps, `FamilyIndex.readCost`) is refused before anything is read. A fetch
 *  queries the union of its requested cells, which is larger than the
 *  footprint the planner probed, so the planner's own gate does not bound
 *  it. */
export const MAX_FETCH_READ_ROWS = 60_000;

/** A fetch whose planned PHYSICAL read exceeds this is refused before
 *  anything is read. The row gate above does not bound bytes: hyparquet reads
 *  a column chunk WHOLE unless that chunk carries an offset index, so a table
 *  written without a page index (or with one enormous row group) can serve
 *  hundreds of megabytes to a fetch of a handful of families. The plan comes
 *  from the footer alone — `CityParquetStream.estimateReadBytes`, an estimate
 *  rather than a ceiling, and a tight one exactly where it matters: an
 *  unindexed chunk is charged whole. Over an INDEXED read it runs low (5.2x on
 *  Yokohama's 1 km viewport), so this is effectively a ~500 MB bound there —
 *  which the row gates already cover. See `estimateReadBytes`'s own note
 *  (Codex milestone review, Critical). */
export const MAX_FETCH_READ_BYTES = 96 * 1024 * 1024;

export interface CityParquetSourceAdapterOptions {
  /** Overrides {@link MAX_FETCH_READ_ROWS} (tests). */
  readonly maxFetchReadRows?: number;
  /** Overrides {@link MAX_FETCH_READ_BYTES} (tests). */
  readonly maxFetchReadBytes?: number;
}

type Box2 = readonly [number, number, number, number];

const EMPTY_HEADER: StreamHeader = {
  version: "",
  featuresCount: undefined,
  extent: undefined,
  referenceSystem: undefined,
  epsg: null,
};

/** One range buffer per file of the source, in order. */
async function buffersOf(source: StreamSource): Promise<RangeBuffer[]> {
  if ("url" in source) return [await asyncBufferFromHttp(source.url)];
  if ("blob" in source) return [asyncBufferFromBlob(source.blob)];
  if ("urls" in source) {
    const out: RangeBuffer[] = [];
    for (const url of source.urls) out.push(await asyncBufferFromHttp(url));
    return out;
  }
  return source.blobs.map((blob) => asyncBufferFromBlob(blob));
}

/** The templates of an `implicit_geometries.parquet` sidecar, read whole. */
async function readTemplates(
  where: NonNullable<OpenRequest["implicitGeometries"]>,
  signal: AbortSignal,
): Promise<ImplicitTemplates> {
  const bytes =
    "blob" in where
      ? await where.blob.arrayBuffer()
      : await (async () => {
          const response = await fetch(where.url, { signal });
          if (!response.ok) {
            throw new Error(
              `The package's implicit_geometries.parquet could not be read (HTTP ${String(response.status)}).`,
            );
          }
          return response.arrayBuffer();
        })();
  return decodeImplicitTemplates(
    await readImplicitGeometriesTable(new Uint8Array(bytes)),
  );
}

/** Why an open failure is a refusal of the source, or `null` to rethrow. */
function admissionOf(error: unknown): AdmissionError | null {
  if (error instanceof RangeNotSupportedError) {
    return { code: "no-range", message: error.message };
  }
  if (error instanceof AdmissionRefusedError) {
    return { code: error.code, message: error.message };
  }
  return null;
}

function intersects2D(b: BBox3, q: Box2): boolean {
  return b[0] <= q[2] && b[3] >= q[0] && b[1] <= q[3] && b[4] >= q[1];
}

function countRingVertices(objects: ReadonlyArray<CityObject>): number {
  let total = 0;
  for (const object of objects) {
    for (const surface of object.surfaces) {
      for (const ring of surface.rings) total += ring.length;
    }
  }
  return total;
}

/**
 * A geographic bbox in bucket metres: all four horizontal corners, re-boxed.
 * (The bucket transform is linear in lon/lat, so two corners would do — four
 * costs nothing and keeps this identical to `projectBBox`'s contract, which a
 * non-linear target really does need.)
 */
function toBucketBBox(bbox: BBox3, frame: LocalMetricFrame): BBox3 {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const lng of [bbox[0], bbox[3]]) {
    for (const lat of [bbox[1], bbox[4]]) {
      const [x, y] = frame.toMetric(lng, lat);
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }
  return [minX, minY, bbox[2], maxX, maxY, bbox[5]];
}

/**
 * A batch as one `CityModel` per family (`StreamRow.featureId`), keeping
 * only the families whose union bbox intersects `bbox`: a batch also holds
 * the rows of its merge gaps, which no viewport asked for. A family with no
 * object bbox cannot be placed and is dropped. `referenceSystem` (the
 * stream header's) is carried as each model's metadata.
 *
 * `frame`, for a GEOGRAPHIC source, is the stream's bucket frame: every bbox —
 * each object's and the family union — is converted into it, because the query
 * `bbox`, the tile grid and cell ownership are all bucket metres, and the
 * records the worker posts report their bboxes there too (so the main thread
 * can merge and fit them across cells). RINGS are deliberately left in
 * lon/lat/h: the worker converts a cell's rings into that CELL's own ENU frame,
 * and a vertex put through a dataset-wide frame first would be placed twice.
 *
 * `templates`, the package's implicit-geometry templates, ride on every model,
 * and each object that names one has its LoD, and for a projected source its
 * bbox, grown by the placed template (`withImplicitBounds`) before the family
 * is placed. A geographic source's bbox stays the row's own: its template is
 * metres about a lon/lat point, which a lon/lat box cannot add.
 */
export function familyModels(
  batch: ReadBatch,
  bbox: Box2,
  referenceSystem?: string,
  frame?: LocalMetricFrame,
  templates?: ImplicitTemplates,
): CityModel[] {
  const families = new Map<string, CityObject[]>();
  const objectsOf = !templates
    ? batch.objects
    : frame
      ? withTemplateLods(batch.objects, templates)
      : withImplicitBounds({
          sourceEncoding: "cityparquet",
          metadata: {},
          bbox: null,
          objects: batch.objects,
          vertexCount: 0,
          implicitTemplates: templates,
        }).objects;
  for (const [id, object] of Object.entries(objectsOf)) {
    const root = batch.rows.get(id)?.featureId ?? id;
    let members = families.get(root);
    if (!members) {
      members = [];
      families.set(root, members);
    }
    members.push(
      frame && object.bbox
        ? { ...object, bbox: toBucketBBox(object.bbox, frame) }
        : object,
    );
  }
  const out: CityModel[] = [];
  for (const members of families.values()) {
    let union: BBox3 | null = null;
    for (const object of members) union = mergeBBox(union, object.bbox);
    if (!union || !intersects2D(union, bbox)) continue;
    const objects: Record<string, CityObject> = {};
    for (const object of members) objects[object.id] = object;
    out.push({
      sourceEncoding: "cityparquet",
      metadata: referenceSystem === undefined ? {} : { referenceSystem },
      bbox: union,
      objects,
      vertexCount: countRingVertices(members),
      ...(templates ? { implicitTemplates: templates } : {}),
    });
  }
  return out;
}

/** `objects` with each templated object's LoD raised to its template's. */
function withTemplateLods(
  objects: Readonly<Record<string, CityObject>>,
  templates: ImplicitTemplates,
): Record<string, CityObject> {
  const out: Record<string, CityObject> = {};
  for (const [id, object] of Object.entries(objects)) {
    const template = object.implicitGeometry
      ? templates.get(object.implicitGeometry.templateId)
      : undefined;
    out[id] = template
      ? { ...object, lod: higherLod(object.lod, template.lod) }
      : object;
  }
  return out;
}

/**
 * What a CityParquet fetch bakes for the requested rung: every known LoD at
 * or below it, highest first, so `buildCityMeshArrays` draws each object at
 * its own highest available one. Never the whole-selection `null`, which
 * would draw EVERY LoD of every object at once. Every CityParquet geometry
 * column carries an LoD, so the list never needs the builder's unlabelled
 * rung.
 */
export function bakeLodSelection(
  lod: string | null,
  lodsSeen: ReadonlyArray<string>,
  headerLods: ReadonlyArray<string>,
): readonly string[] {
  const known = [...new Set([...headerLods, ...lodsSeen])];
  return known
    .filter((l) => lod === null || Number(l) <= Number(lod))
    .sort((a, b) => Number(b) - Number(a));
}

/** An Error the worker core posts with its `code`. */
function budgetError(cost: number, limit: number): Error {
  return Object.assign(
    new Error(
      `This view would read ${String(cost)} rows of the CityParquet source, over the per-fetch limit of ${String(limit)}; zoom in to load it.`,
    ),
    { code: "budget" },
  );
}

const mb = (bytes: number): string =>
  `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

/** The same refusal, measured in bytes rather than rows. */
function byteBudgetError(cost: number, limit: number): Error {
  return Object.assign(
    new Error(
      `This view would read about ${mb(cost)} of the CityParquet source, over the per-fetch limit of ${mb(limit)}; zoom in to load it.`,
    ),
    { code: "budget" },
  );
}

export function createCityParquetSourceAdapter(
  options: CityParquetSourceAdapterOptions = {},
): StreamSourceAdapter {
  const maxFetchReadRows = options.maxFetchReadRows ?? MAX_FETCH_READ_ROWS;
  const maxFetchReadBytes = options.maxFetchReadBytes ?? MAX_FETCH_READ_BYTES;
  let stream: CityParquetStream | undefined;
  let buffers: RangeBuffer[] = [];
  /** The opened stream's bucket frame, rebuilt once from its descriptor;
   *  `undefined` for a projected source, which indexes in its own CRS. */
  let bucketFrame: LocalMetricFrame | undefined;
  /** The package's implicit-geometry templates, read once per open. */
  let templates: ImplicitTemplates | undefined;
  /** Cancels the open in flight; `close` aborts it. */
  let openController: AbortController | undefined;

  const openStream = (): CityParquetStream => {
    if (!stream) throw new Error("no file open");
    return stream;
  };

  return {
    ownership: "feature",

    async open(req: OpenRequest): Promise<OpenedSource> {
      openController?.abort();
      const controller = new AbortController();
      openController = controller;
      stream = undefined;
      buffers = [];
      bucketFrame = undefined;
      templates = undefined;
      let opened: CityParquetStream;
      let opening: RangeBuffer[];
      let reading: ImplicitTemplates | undefined;
      try {
        opening = await buffersOf(req.source);
        controller.signal.throwIfAborted();
        for (const buffer of opening) buffer.setSignal(controller.signal);
        // No `lngLatCentre`: the stream's metric CRS follows its own extent.
        opened = await openCityParquetStream(opening);
        reading = req.implicitGeometries
          ? await readTemplates(req.implicitGeometries, controller.signal)
          : undefined;
      } catch (error) {
        const admission = admissionOf(error);
        if (!admission || controller.signal.aborted) throw error;
        return { header: EMPTY_HEADER, admission };
      }
      // Closed (or superseded) while reading: install nothing.
      controller.signal.throwIfAborted();
      stream = opened;
      buffers = opening;
      templates = reading;
      bucketFrame = opened.header.frame
        ? localMetricFrameFromDescriptor(opened.header.frame)
        : undefined;
      return {
        // A PROJECTION of the stream's own header, not a copy field by field:
        // every field the reader adds (`tables`, and whatever comes next)
        // reaches the app by itself. Rebuilding it here silently dropped
        // `invalidBBoxRows` once already (Codex milestone review), and the
        // header crosses a `postMessage`, where a dropped field is invisible.
        header: {
          ...opened.header,
          // The one field the two headers disagree on: FlatCityBuf's
          // `featuresCount`, kept populated for its readers.
          featuresCount: opened.header.objectsCount,
        },
        admission: null,
      };
    },

    // Synchronous over the index: no reads, so nothing to cancel.
    probe: (bbox) => {
      try {
        return Promise.resolve(openStream().index.readCost(bbox));
      } catch (error) {
        return Promise.reject(error as Error);
      }
    },

    async *select(bbox, { lod, signal }): AsyncIterable<CityModel> {
      const s = openStream();
      const cost = s.index.readCost(bbox);
      if (cost > maxFetchReadRows) throw budgetError(cost, maxFetchReadRows);
      const ranges = s.index.query(bbox);
      if (ranges.length === 0) return;
      // Rows are not bytes: a chunk without an offset index is read whole.
      const bytes = s.estimateReadBytes(ranges, lod);
      if (bytes > maxFetchReadBytes) {
        throw byteBudgetError(bytes, maxFetchReadBytes);
      }
      for (const buffer of buffers) buffer.setSignal(signal);
      for await (const batch of s.readRows(ranges, lod, signal)) {
        yield* familyModels(
          batch,
          bbox,
          s.header.referenceSystem,
          bucketFrame,
          templates,
        );
      }
    },

    appearance: () => undefined,

    bakeLod: (lod, lodsSeen) =>
      bakeLodSelection(lod, lodsSeen, stream?.header.lods ?? []),

    // A read at `lod` decodes every geometry column at or below it.
    heldCeiling: (lod) => lod,

    close(): void {
      openController?.abort();
      openController = undefined;
      stream = undefined;
      buffers = [];
      bucketFrame = undefined;
      templates = undefined;
    },
  };
}
