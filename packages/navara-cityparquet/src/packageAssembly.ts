/**
 * A CityParquet *package* — a STAC Item manifest plus one or more object
 * tables — as a single normalised `CityModel`.
 *
 * This is the last layer of the read path: `tableReader` turns bytes into rows,
 * `decodeTable` turns rows into `CityObject`s, and this module decides which
 * files of a package are object tables at all, then merges their objects into
 * the one model the viewer draws.
 *
 * Manifest semantics mirror `cityparquet-rs/crates/cityparquet/src/stac/`
 * (`properties.rs::classify_assets` / `table_names_from_manifest_bytes`,
 * `assets.rs`'s role and media-type constants), with two deliberate
 * differences, both in the permissive direction because this is a reader of
 * third-party packages rather than the writer's own round-trip:
 *
 * - **A duplicate href is deduped, not rejected.** The reference writer itself
 *   lists the same table twice (once under the conventional `data` asset key
 *   and once under its own file name), and the Rust classifier only escapes
 *   that because the `data` copy carries no `cityparquet-objects` role. A
 *   package that tagged both would be fatal there; here it loads, and
 *   {@link assembleCityParquetModel}'s first-wins merge means a table read
 *   twice cannot double-count an object either.
 * - **A package with no roles at all still opens.** The Rust reader requires
 *   the `cityparquet-objects` role; a foreign writer that emitted plain STAC
 *   `data` assets would be unreadable. When NO asset carries the role, the
 *   parquet assets minus the three known sidecar file names are used instead.
 *
 * Engine-free: no `@navaramap/*` imports.
 */

import type { BBox3, CityModel, CityObject, Vec3 } from "@cityjson/navara-core";
import { mergeBBox, withImplicitBounds } from "@cityjson/navara-core";
import { CityParquetError } from "./footer";
import { decodeImplicitTemplates, decodeTableObjects } from "./decodeTable";
import {
  readCityParquetTable,
  readImplicitGeometriesTable,
} from "./tableReader";
import {
  buildPackageAppearance,
  readPackageAppearance,
  type CityParquetSidecars,
} from "./sidecars";

/** STAC asset role identifying an object table (spec §5). */
const ROLE_OBJECT_TABLE = "cityparquet-objects";
/** STAC asset role identifying a materials/textures/templates sidecar (§11–12). */
const ROLE_SIDECAR = "cityparquet-sidecar";
/** IANA media type for Parquet. */
const PARQUET_MEDIA_TYPE = "application/vnd.apache.parquet";

/**
 * The sidecar file names of the format, for the role-less fallback only.
 *
 * A package that tags its assets says which files are sidecars and this set is
 * never consulted; it exists because a writer that emitted bare `data` assets
 * leaves the file name as the only signal, and reading `materials.parquet` as
 * an object table would fail on its very different schema. Names, not paths —
 * matched against an href's last segment.
 */
export const CITYPARQUET_SIDECAR_NAMES: ReadonlySet<string> = new Set([
  "materials.parquet",
  "textures.parquet",
  "implicit_geometries.parquet",
]);

/**
 * Asset keys that name an asset's ROLE rather than the family it holds, so the
 * file name is the better label.
 *
 * Observed, not invented: the reference writer keys every table by its own file
 * name AND lists the first one again under `data` (the STAC convention for "the
 * data of this Item"), which is what every fixture and the published PLATEAU
 * packages look like. Matched case-insensitively.
 */
const GENERIC_ASSET_KEYS: ReadonlySet<string> = new Set([
  "data",
  "objects",
  ROLE_OBJECT_TABLE,
]);

/** One object table of a package, as a family the app can name and offer. */
export interface CityParquetFamily {
  /**
   * The family's name for labels and for the Building default: the asset key
   * when the manifest gave the table one of its own, else the href's base name
   * — in both cases without the `.parquet` extension, so the reference writer's
   * `"building.parquet"` key and a bare `building.parquet` file read the same.
   *
   * NOT an identity (ruling R-A′): two tables of one package can produce the
   * same key (`east/building.parquet`, `west/building.parquet`), and the
   * {@link href} is what tells them apart.
   */
  key: string;
  /** The table's href, exactly as in {@link CityParquetManifest.objectTables}. */
  href: string;
  /** The table's declared byte size, or `null` when the manifest gave none. */
  size: number | null;
}

/** What a package's manifest declares. */
export interface CityParquetManifest {
  /**
   * Object-table hrefs in manifest order, with any leading `"./"` stripped.
   *
   * They are whatever the manifest wrote, so a caller resolves them against
   * the manifest's own URL (`new URL(href, manifestUrl)`) — which handles a
   * relative name and an absolute one identically.
   */
  objectTables: string[];
  /** The sidecars the manifest declares (hrefs, like `objectTables`), by
   *  kind — absent when not shipped. */
  sidecars: CityParquetSidecarHrefs;
  /**
   * Each object table's declared byte size (STAC `file:size`), keyed by its
   * href as in {@link objectTables}. Only finite, non-negative numbers are
   * kept; a table whose size is missing or unusable has no entry. Any asset
   * naming the href may carry it — writers list one file under two keys.
   */
  sizes: Readonly<Record<string, number>>;
  /**
   * One family per object table, in the order of {@link objectTables} and
   * pairing one-to-one with it. What a streamed layer offers the user: its
   * geometry is opened per family, and every family has its own table.
   */
  families: ReadonlyArray<CityParquetFamily>;
}

/** The kinds of sidecar a package can ship, as {@link CityParquetSidecars}
 *  names them. */
export type CityParquetSidecarKind =
  | "textures"
  | "materials"
  | "implicitGeometries";

/** A package's sidecar hrefs, by kind. */
export type CityParquetSidecarHrefs = {
  [K in CityParquetSidecarKind]?: string;
};

/** Which sidecar a file name denotes, by its base name. */
export function sidecarKindOf(href: string): CityParquetSidecarKind | null {
  const name = baseName(href);
  if (name === "textures.parquet") return "textures";
  if (name === "materials.parquet") return "materials";
  if (name === "implicit_geometries.parquet") return "implicitGeometries";
  return null;
}

/** One already-fetched file of a package. */
export interface CityParquetPackageFile {
  /** The table's name, for error messages — normally its manifest href. */
  name: string;
  bytes: Uint8Array;
}

type JsonObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A map with NO prototype, for keys that come out of a third-party file.
 *
 * The merged object map is keyed by ids a stranger wrote, so it gets the same
 * treatment `decodeTable` gives its per-table maps: on a plain `{}`,
 * `map["__proto__"] = obj` invokes the inherited setter instead of storing the
 * object, and `"toString" in map` is true of an empty map. Every consumer of
 * `CityModel.objects` in core and in the host app reads it with
 * `Object.keys`/`Object.values`/`Object.entries` or a bare index (audited
 * 2026-08-08: `buildCityMeshArrays`, `buildStyleColors`, the layer store, the
 * stats/table/inspector panels) — none calls `objects.hasOwnProperty(...)`,
 * which is the one pattern a null-prototype map would break.
 */
function bareMap<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

function hasOwn(target: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}

// ---------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------

/** An asset's href with any leading `./` segments removed. */
function normalizeHref(href: string): string {
  return href.replace(/^(?:\.\/)+/, "");
}

/** The last path segment of an href, for the sidecar-name test. */
function baseName(href: string): string {
  const segments = href.split("/");
  return segments[segments.length - 1] ?? href;
}

/** A file or asset name without its `.parquet` extension (never empty). */
function withoutParquet(name: string): string {
  const stripped = name.replace(/\.parquet$/i, "");
  return stripped === "" ? name : stripped;
}

/**
 * The family key an asset KEY yields, or `null` when the key names the asset's
 * role instead of its content and the file name should decide.
 */
function familyKeyOfAsset(key: string): string | null {
  if (key === "" || GENERIC_ASSET_KEYS.has(key.toLowerCase())) return null;
  return withoutParquet(key);
}

interface ManifestAsset {
  /** The key this asset was listed under in `assets`. */
  key: string;
  href: string;
  mediaType: string | null;
  roles: ReadonlyArray<string>;
  /** `file:size` when it is a finite, non-negative number. */
  size: number | null;
}

/**
 * The assets of a STAC Item, narrowed to the three fields this reader uses.
 *
 * An entry without a usable `href` is dropped rather than rejected: a manifest
 * can legitimately carry assets this reader knows nothing about, and the
 * "no object tables" error at the end is the honest report of a manifest that
 * turned out to declare none.
 */
function readAssets(metadataJson: unknown): ManifestAsset[] {
  if (!isPlainObject(metadataJson) || metadataJson.type !== "Feature") {
    throw new CityParquetError(
      "This CityParquet package's metadata.json is not a STAC Item, so its object tables could not be found.",
    );
  }
  const raw = metadataJson.assets;
  if (raw !== undefined && !isPlainObject(raw)) {
    throw new CityParquetError(
      "This CityParquet package's metadata.json is not a STAC Item: its 'assets' member is not an object.",
    );
  }
  const assets: ManifestAsset[] = [];
  // Entries, not values: the KEY is a family's best name (see
  // {@link CityParquetFamily.key}).
  for (const [key, value] of Object.entries(raw ?? {})) {
    if (!isPlainObject(value)) continue;
    const href = value.href;
    if (typeof href !== "string" || href === "") continue;
    const roles = Array.isArray(value.roles)
      ? value.roles.filter((r: unknown): r is string => typeof r === "string")
      : [];
    const size = value["file:size"];
    assets.push({
      key,
      href: normalizeHref(href),
      mediaType: typeof value.type === "string" ? value.type : null,
      roles,
      size:
        typeof size === "number" && Number.isFinite(size) && size >= 0
          ? size
          : null,
    });
  }
  return assets;
}

/**
 * The object tables a package's `metadata.json` declares, in manifest order.
 *
 * Assets tagged `cityparquet-objects` win outright; only when NO asset carries
 * that role does the media-type fallback run, so a tagged package can never
 * pick up an untagged parquet file it deliberately left out.
 *
 * Throws a `CityParquetError` if the document is not a STAC Item, or declares
 * no object table.
 */
export function parseCityParquetManifest(
  metadataJson: unknown,
): CityParquetManifest {
  const assets = readAssets(metadataJson);

  const tagged = assets.filter((a) => a.roles.includes(ROLE_OBJECT_TABLE));
  const candidates =
    tagged.length > 0
      ? tagged
      : assets.filter(
          (a) =>
            !a.roles.includes(ROLE_SIDECAR) &&
            !CITYPARQUET_SIDECAR_NAMES.has(baseName(a.href)) &&
            (a.mediaType === PARQUET_MEDIA_TYPE || a.href.endsWith(".parquet")),
        );

  const objectTables: string[] = [];
  const seen = new Set<string>();
  /** Per href, the first descriptive asset key that named it. */
  const assetKeys = new Map<string, string>();
  for (const asset of candidates) {
    if (!seen.has(asset.href)) {
      seen.add(asset.href);
      objectTables.push(asset.href);
    }
    // A table a writer listed twice is one family, named by whichever of its
    // keys says something: `data` loses to `building.parquet`.
    const key = familyKeyOfAsset(asset.key);
    if (key !== null && !assetKeys.has(asset.href)) {
      assetKeys.set(asset.href, key);
    }
  }

  if (objectTables.length === 0) {
    throw new CityParquetError(
      "This CityParquet package declares no object tables, so there is nothing to load.",
    );
  }
  const sidecars: CityParquetSidecarHrefs = {};
  for (const asset of assets) {
    const kind = sidecarKindOf(asset.href);
    if (kind === null) continue;
    if (
      asset.roles.includes(ROLE_SIDECAR) ||
      !asset.roles.includes(ROLE_OBJECT_TABLE)
    ) {
      sidecars[kind] ??= asset.href;
    }
  }
  // Keyed by hrefs a stranger wrote, so prototype-free like the object map.
  const sizes = bareMap<number>();
  for (const asset of assets) {
    if (asset.size === null || !seen.has(asset.href)) continue;
    if (!hasOwn(sizes, asset.href)) sizes[asset.href] = asset.size;
  }
  // One family per table, in manifest order. Two tables whose keys collide stay
  // two families (ruling R-A′): the href is the identity, the key is a label.
  const families: CityParquetFamily[] = objectTables.map((href) => ({
    key: assetKeys.get(href) ?? withoutParquet(baseName(href)),
    href,
    size: hasOwn(sizes, href) ? sizes[href]! : null,
  }));
  return { objectTables, sidecars, sizes, families };
}

// ---------------------------------------------------------------------------
// Assembly
// ---------------------------------------------------------------------------

/** One decoded table, kept with its file name for error messages. */
interface DecodedTable {
  name: string;
  epsg: number | null;
  objects: Record<string, CityObject>;
}

/**
 * The CRS every table of a package must agree on.
 *
 * A package is one model in one frame: the app projects its vertices through a
 * single proj4 definition, so a table with a different (or unresolvable) EPSG
 * cannot be drawn alongside the others and is refused by name rather than
 * silently misplaced by hundreds of metres.
 */
function consensusEpsg(tables: ReadonlyArray<DecodedTable>): number {
  const missing = tables.filter((t) => t.epsg === null);
  if (missing.length > 0) {
    const names = missing.map((t) => `'${t.name}'`).join(", ");
    throw new CityParquetError(
      `This CityParquet package cannot be georeferenced: ${names} has no EPSG-resolvable CRS.`,
    );
  }
  const first = tables[0];
  if (first === undefined || first.epsg === null) {
    throw new CityParquetError(
      "This CityParquet package has no object tables, so there is nothing to load.",
    );
  }
  const disagreeing = tables.filter((t) => t.epsg !== first.epsg);
  if (disagreeing.length > 0) {
    const others = disagreeing
      .map((t) => `'${t.name}' (EPSG:${String(t.epsg)})`)
      .join(", ");
    throw new CityParquetError(
      `This CityParquet package's tables declare different coordinate reference systems: '${first.name}' is EPSG:${String(first.epsg)} but ${others}. Every table of a package must share one CRS.`,
    );
  }
  return first.epsg;
}

/** The min/max of an object's ring vertices, for a row that stored no bbox. */
function bboxOfSurfaces(object: CityObject): BBox3 | null {
  let box: [number, number, number, number, number, number] | null = null;
  for (const surface of object.surfaces) {
    for (const ring of surface.rings) {
      for (const v of ring) {
        box = extend(box, v);
      }
    }
  }
  return box;
}

function extend(
  box: [number, number, number, number, number, number] | null,
  v: Vec3,
): [number, number, number, number, number, number] {
  if (box === null) return [v[0], v[1], v[2], v[0], v[1], v[2]];
  if (v[0] < box[0]) box[0] = v[0];
  if (v[1] < box[1]) box[1] = v[1];
  if (v[2] < box[2]) box[2] = v[2];
  if (v[0] > box[3]) box[3] = v[0];
  if (v[1] > box[4]) box[4] = v[1];
  if (v[2] > box[5]) box[5] = v[2];
  return box;
}

/** Ring vertices in an object, the unit `CityModel.vertexCount` counts here. */
function countRingVertices(object: CityObject): number {
  let total = 0;
  for (const surface of object.surfaces) {
    for (const ring of surface.rings) total += ring.length;
  }
  return total;
}

/**
 * Every object table of a package as one `CityModel`.
 *
 * Tables are read one at a time rather than with `Promise.all`: the decode is
 * CPU-bound, so concurrency buys nothing on the one thread that would run it,
 * while holding every table's rows at once would multiply peak memory on the
 * large packages this format exists for. It also keeps the first error a
 * caller sees the first error in manifest order.
 *
 * The merge is FIRST-WINS on a duplicate id, with a single summary warning: an
 * id is unique per table by construction, so a cross-table duplicate means two
 * modules describe the same object, and taking the first keeps the result
 * stable in manifest order. `CityModel.objects` is a null-prototype map for the
 * same reason `decodeTable`'s is — see {@link bareMap}.
 *
 * `vertexCount` is the total number of RING vertices. CityJSON reports the
 * length of its shared vertex table, which CityParquet has no equivalent of
 * (every WKB face carries its own coordinates), so the same city reports a
 * larger number here than it does as CityJSON. The field is documented as
 * diagnostic ("total vertex count before normalization") and nothing computes
 * on it, so counting what the format actually stores beats reporting 0.
 */
export interface AssembleOptions {
  /** The package's sidecars, when the loader found any. */
  readonly sidecars?: CityParquetSidecars;
}

export async function assembleCityParquetModel(
  files: ReadonlyArray<CityParquetPackageFile>,
  options: AssembleOptions = {},
): Promise<CityModel> {
  if (files.length === 0) {
    throw new CityParquetError(
      "This CityParquet package has no object tables, so there is nothing to load.",
    );
  }

  // Sidecar ids are package-global, so ONE appearance context serves every
  // table; the first table's footer supplies the default themes.
  const first = await readCityParquetTable(files[0]!.bytes);
  const appearance = await readPackageAppearance(
    options.sidecars,
    first.footer.appearanceDefaults,
  );

  const tables: DecodedTable[] = [];
  for (const [i, file] of files.entries()) {
    const table = i === 0 ? first : await readCityParquetTable(file.bytes);
    tables.push({
      name: file.name,
      epsg: table.footer.epsg,
      objects: decodeTableObjects(table, appearance),
    });
  }

  const epsg = consensusEpsg(tables);

  const objects = bareMap<CityObject>();
  let duplicates = 0;
  for (const table of tables) {
    for (const [id, object] of Object.entries(table.objects)) {
      if (hasOwn(objects, id)) {
        duplicates += 1;
        continue;
      }
      objects[id] = object;
    }
  }
  if (duplicates > 0) {
    console.warn(
      `CityParquet: ${duplicates} object id(s) appear in more than one table of this package; the first table's version was kept.`,
    );
  }

  let bbox: BBox3 | null = null;
  let vertexCount = 0;
  for (const object of Object.values(objects)) {
    bbox = mergeBBox(bbox, object.bbox ?? bboxOfSurfaces(object));
    vertexCount += countRingVertices(object);
  }

  // Templates are decoded after the object tables so their appearance lands
  // in the same context; their local coordinates are never projected.
  const implicitTemplates = options.sidecars?.implicitGeometries
    ? decodeImplicitTemplates(
        await readImplicitGeometriesTable(options.sidecars.implicitGeometries),
        appearance,
      )
    : undefined;

  const builtAppearance = buildPackageAppearance(appearance);
  // Each instance's placed template grows its object's bbox and LoD; the
  // template itself is not copied (`objectSurfaces` places it on demand).
  return withImplicitBounds({
    sourceEncoding: "cityparquet",
    metadata: {
      referenceSystem: `https://www.opengis.net/def/crs/EPSG/0/${String(epsg)}`,
    },
    bbox,
    objects,
    vertexCount,
    ...(builtAppearance ? { appearance: builtAppearance } : {}),
    ...(implicitTemplates ? { implicitTemplates } : {}),
  });
}
