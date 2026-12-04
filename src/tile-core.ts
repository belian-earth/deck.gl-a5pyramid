// Reading and packing tiles, in a worker (or under Node in tests): no DOM,
// no deck.gl. Ported from a5view's tileCore (lazy-renderer.js) for shards of
// a set: a shard's footer arrives as bytes fetched once by the main thread,
// and its tiles are decoded from the byte ranges the main thread fetched
// for them (`pieces`; the index reply lists each tile's ranges), or, called
// directly, read with range requests from the shard's URL.

import { parquetMetadata, parquetRead, type Compressors, type FileMetaData } from "hyparquet";
import { cellToBoundary } from "a5-js";
import { readColumnIndex, readOffsetIndex } from "hyparquet/src/indexes.js";
import { readColumn } from "hyparquet/src/column.js";
import { getTreePath } from "hyparquet/src/schema.js";
import { DEFAULT_PARSERS } from "hyparquet/src/convert.js";
import { parquetSchema, type ColumnMetaData } from "hyparquet";
import { chunkRange, listColumn, readFixedList, type ListColumn } from "./fixed-list.js";
import { boxesMeet, type Box } from "./format.js";
import { markRows, rangesMeet, ringBox, ringRanges, type Ring } from "./region.js";

/** A tile ready for deck.gl: binary polygon attributes plus what hover needs. */
export interface PackedTile {
  n: number;
  lod: number;
  cells: BigUint64Array;
  ncell: Uint32Array;
  /** One per scalar value column, the stored codes. */
  values: Int8Array[];
  /** The vector column (an embedding), `dim` codes a cell, row by row; null without one. */
  vector: Int8Array | null;
  dim: number;
  /**
   * Every code of the tile laid out as an RGBA8 texture for the GPU colouring
   * (codesLayout): `codesRows` rows of `codesWidth` texels, each cell's codes
   * in `texels` consecutive texels of one row, `perRow` cells a row. The
   * vector, when its width is a multiple of 4, is a view of these bytes.
   */
  codes: Uint8Array;
  codesWidth: number;
  codesRows: number;
  texels: number;
  perRow: number;
  /** Vertex start of each cell, n + 1 entries. */
  starts: Uint32Array;
  /** lon, lat per vertex (open rings). */
  positions: Float64Array;
  /** Fan triangles over each ring, absolute vertex indices; null to let deck triangulate. */
  indices: Uint32Array | null;
  /** Bytes the tile holds in memory, colours included; deck.gl's tile cache reads it. */
  byteLength: number;
  /** Bytes fetched to read the tile, and timings (ms): reading (fetch and
   * hyparquet's columns), decoding the vector and filling the codes, and
   * packing the boundaries. A piece that shared its row group's read
   * carries none of the read. */
  fetched: number;
  readMs: number;
  decodeMs: number;
  packMs: number;
  /** The tile's sums for a PCA of its decoded values (when asked for). */
  stats: TileStats | null;
  statsMs: number;
  /** Rows read and dropped as outside the source's region (0 without one). */
  dropped: number;
}

/**
 * What a PCA of the values needs from a tile, summed so tiles combine by
 * adding: the total weight, the weighted sum of each column and the
 * weighted sum of each product of two columns (upper triangle, row by row).
 * Values are decoded (AEF codes to embedding values) and weighted by ncell,
 * so a coarse cell stands for its leaves.
 */
export interface TileStats {
  d: number;
  w: number;
  sum: Float64Array;
  cross: Float64Array;
}

/** AEF codes as the embedding values they stand for: sign(x) * (x / 127.5)^2. */
export const AEF_DECODE = (() => {
  const t = new Float64Array(256);
  for (let c = -128; c < 128; c++) {
    const x = c / 127.5;
    t[c + 128] = Math.sign(c) * x * x;
  }
  return t;
})();

/** Rows a tile's PCA sums are taken from at most: an even sample of a larger
 * tile, scaled to its whole weight, keeps the cost per tile near fixed. 1,024
 * of a 16,384-row tile: a view still samples 15 to 90 k cells for 64
 * dimensions, and the sums cost a quarter of 4,096's (measured 2026-11-12:
 * 0.9 to 0.2 s of worker time over an eight-view tour). */
export const STATS_ROWS = 1024;
/** The tile size STATS_ROWS is set for: a larger tile or row group samples
 * no more sparsely than one of these. */
export const STATS_TILE = 16384;

/** A tile's PCA sums over its vector column, or over its scalar columns.
 * Rows are sampled every `every` rows (default: STATS_ROWS of the tile). */
export function tileStats(t: { values: Int8Array[]; vector: Int8Array | null; dim: number; ncell: Uint32Array; n: number }, every?: number): TileStats {
  const { values, vector, ncell, n } = t;
  const d = vector ? t.dim : values.length;
  const sum = new Float64Array(d);
  const cross = new Float64Array((d * (d + 1)) / 2);
  const x = new Float64Array(d);
  const step = Math.max(1, every ?? Math.ceil(Math.min(n, STATS_TILE) / STATS_ROWS));
  let wAll = 0;
  for (let i = 0; i < n; i++) wAll += ncell[i];
  let wSample = 0;
  for (let i = 0; i < n; i += step) {
    const w = ncell[i];
    wSample += w;
    if (vector) for (let k = 0; k < d; k++) x[k] = AEF_DECODE[vector[i * d + k] + 128];
    else for (let k = 0; k < d; k++) x[k] = AEF_DECODE[values[k][i] + 128];
    let at = 0;
    for (let j = 0; j < d; j++) {
      const wx = w * x[j];
      sum[j] += wx;
      for (let k = j; k < d; k++) cross[at++] += wx * x[k];
    }
  }
  const scale = wSample > 0 ? wAll / wSample : 0;
  for (let j = 0; j < d; j++) sum[j] *= scale;
  for (let j = 0; j < cross.length; j++) cross[j] *= scale;
  return { d, w: wAll, sum, cross };
}

/** Texels a row of a codes texture at most (WebGL 2 guarantees 2048). */
export const CODES_WIDTH = 2048;
/** Codes a cell the GPU colouring reads at most: 16 RGBA texels. */
export const MAX_INPUTS = 64;

/** Where a tile of `n` cells with `d` codes each puts them in its texture. */
export function codesLayout(n: number, d: number) {
  const texels = Math.max(1, Math.ceil(Math.min(d, MAX_INPUTS) / 4));
  const perRow = Math.floor(CODES_WIDTH / texels);
  return { texels, perRow, width: perRow * texels, rows: Math.max(1, Math.ceil(n / perRow)) };
}

/** Cells at this LOD or coarser are triangulated by deck (earcut): their
 * segmented edges need not be convex in lon/lat. Finer ones get fans. */
export const FAN_MIN_LOD = 9;

interface Shard {
  metadata: FileMetaData;
  rowStarts: number[];
  /** Where each tile is (a5pyramid FORMAT.md, "Tiles"). */
  tiles: TileLoc[];
  /** The footer as fetched (the file's last bytes from `footerStart`): in a
   * set it holds the page index too. */
  footer: ArrayBuffer;
  footerStart: number;
  file: RemoteFile;
  /** Each vector column's list layout, null for a fixed binary one. */
  lists: Map<string, ListColumn | null>;
  /** Whether the shard has an ncell column (leaves of store v4 do not). */
  hasNcell?: boolean;
  /** The schema tree, for decoding pages apart from parquetRead. */
  tree?: ReturnType<typeof parquetSchema>;
  /** The file's a5pyramid index (tile boxes and levels), when it has one. */
  index: { tile_bbox: number[]; levels: { lod: number; tiles: [number, number] }[] } | null;
  /** Each tile's least and greatest cell id from the footer's statistics,
   * null where they are not there; worked out once. */
  cellRange?: ([bigint, bigint] | null)[];
}

/** Decompressors beyond hyparquet's own (snappy): store schema v4 files are
 * zstd. A worker that reads them sets these before its first tile. */
let compressors: Compressors | undefined;
export function setCompressors(c: Compressors | undefined): void {
  compressors = c;
}

/** A file as the readers slice it. */
interface FileLike {
  byteLength: number;
  slice(start: number, end?: number): Promise<ArrayBuffer>;
}

/** A shard file read by HTTP range requests. */
class RemoteFile implements FileLike {
  constructor(readonly url: string, readonly byteLength: number, readonly credentials?: RequestCredentials) {}
  async slice(start: number, end?: number): Promise<ArrayBuffer> {
    const last = (end ?? this.byteLength) - 1;
    const res = await fetch(this.url, { headers: { Range: `bytes=${start}-${last}` }, credentials: this.credentials });
    if (res.status !== 206 && res.status !== 200) throw new Error(`${this.url}: HTTP ${res.status}`);
    const buf = await res.arrayBuffer();
    // a server that ignores Range sends the whole file
    return res.status === 200 && buf.byteLength === this.byteLength ? buf.slice(start, last + 1) : buf;
  }
}

/** Bytes `[lo, hi)` of a shard's file, fetched on the main thread. */
export interface Piece {
  lo: number;
  hi: number;
  buf: ArrayBuffer;
}

/** A file served from pieces fetched ahead: a slice outside them is an error. */
function piecesFile(url: string, byteLength: number, pieces: Piece[]): FileLike {
  return {
    byteLength,
    slice: async (start, end) => {
      const e = end ?? byteLength;
      for (const p of pieces) if (p.lo <= start && e <= p.hi) return p.buf.slice(start - p.lo, e - p.lo);
      throw new Error(`${url}: bytes ${start}-${e} were not fetched for the tile`);
    },
  };
}

const shards = new Map<string, Shard>();

/**
 * Where a tile is: its row group, its first row there and its rows. In a row
 * group of several tiles (format version 4) the tile is data page `page` of
 * every column chunk.
 */
export interface TileLoc {
  rowGroup: number;
  page: number;
  start: number;
  rows: number;
  /** Whether its row group holds other tiles too (read by its pages). */
  shared: boolean;
}

/** The tiles of a file whose row groups hold `rows` rows: one a row group,
 * or with `row_group_size` in the index ceil(rows / tile_size) of them. */
export function locateTiles(rows: number[], index: { tile_size: number; row_group_size?: number } | null): TileLoc[] {
  const out: TileLoc[] = [];
  rows.forEach((n, g) => {
    const k = index?.row_group_size ? Math.ceil(n / index.tile_size) : 1;
    const step = k === 1 ? n : index!.tile_size;
    for (let p = 0; p < k; p++) out.push({ rowGroup: g, page: p, start: p * step, rows: Math.min(step, n - p * step), shared: k > 1 });
  });
  return out;
}

/** Parse a shard's footer (its last `footer_bytes` bytes) and keep it; `credentials` for its own range reads. */
export function openShard(url: string, byteLength: number, footer: ArrayBuffer, credentials?: RequestCredentials): FileMetaData {
  const known = shards.get(url);
  if (known) return known.metadata;
  const metadata = parquetMetadata(footer);
  const rowStarts = [0];
  for (const rg of metadata.row_groups) rowStarts.push(rowStarts[rowStarts.length - 1] + Number(rg.num_rows));
  let index = null;
  try {
    index = JSON.parse(keyValues(metadata).a5pyramid ?? "null");
  } catch {
    // not an a5pyramid file: its row groups are its tiles
  }
  const tiles = locateTiles(metadata.row_groups.map((rg) => Number(rg.num_rows)), index);
  shards.set(url, {
    metadata, rowStarts, tiles, footer, footerStart: byteLength - footer.byteLength,
    file: new RemoteFile(url, byteLength, credentials), lists: new Map(),
    index: index && Array.isArray(index.tile_bbox) && Array.isArray(index.levels) ? index : null,
  });
  return metadata;
}

// ---- the region ---------------------------------------------------------

/** A region as a worker holds it: its rings, their boxes, and each ring's
 * covering of each level as id ranges, built when first wanted. */
interface RegionState {
  rings: Ring[];
  boxes: Box[];
  ranges: Map<string, BigUint64Array>;
  /** Coverings the main thread has been given (or gave): not sent again. */
  reported: Set<string>;
}
/** Regions by id (a key of their rings, the same across sources and workers): sent once to each worker. */
const regions = new Map<number, RegionState>();

export function setRegion(id: number, rings: Ring[]): void {
  if (regions.has(id)) return;
  regions.set(id, { rings, boxes: rings.map(ringBox), ranges: new Map(), reported: new Set() });
}

/** A covering of one level by one ring, as workers and the main thread pass it. */
export interface Covering {
  region: number;
  /** `<lod>|<ring>` */
  key: string;
  ranges: BigUint64Array;
}

/** Coverings computed here and not yet reported to the main thread (copies, to transfer). */
function freshCoverings(): Covering[] {
  const out: Covering[] = [];
  for (const [region, r] of regions) {
    for (const [key, ranges] of r.ranges) {
      if (r.reported.has(key)) continue;
      r.reported.add(key);
      out.push({ region, key, ranges: ranges.slice() });
    }
  }
  return out;
}

/** Coverings another worker computed, from the main thread. */
function takeCoverings(list: Covering[]): void {
  for (const c of list) {
    const r = regions.get(c.region);
    if (!r) continue;
    if (!r.ranges.has(c.key)) r.ranges.set(c.key, c.ranges);
    r.reported.add(c.key);
  }
}

/** Ring `i`'s covering of `lod` as id ranges. */
function rangesAt(r: RegionState, i: number, lod: number): BigUint64Array {
  const key = `${lod}|${i}`;
  let out = r.ranges.get(key);
  if (!out) r.ranges.set(key, (out = ringRanges(r.rings[i], lod)));
  return out;
}

function tileBoxOf(s: Shard, tile: number): Box | null {
  const b = s.index?.tile_bbox;
  return b && b.length >= 4 * (tile + 1) ? [b[4 * tile], b[4 * tile + 1], b[4 * tile + 2], b[4 * tile + 3]] : null;
}

function tileLod(s: Shard, tile: number): number | null {
  const l = s.index?.levels.find((v) => tile >= v.tiles[0] && tile < v.tiles[1]);
  return l ? l.lod : null;
}

/** The rings whose boxes meet the tile's box (every ring without a box). */
function ringsAt(r: RegionState, box: Box | null): number[] {
  const out: number[] = [];
  for (let i = 0; i < r.rings.length; i++) if (!box || boxesMeet(r.boxes[i], box)) out.push(i);
  return out;
}

const asU64 = (v: unknown): bigint | null => (typeof v === "bigint" ? BigInt.asUintN(64, v) : typeof v === "number" && Number.isSafeInteger(v) ? BigInt(v) : null);

/** Each tile's least and greatest cell id from the footer as fetched: the
 * cell column's statistics where a tile is its row group, its column index
 * (each page's bounds) where a tile is a page; null where neither is there. */
function cellRanges(s: Shard): ([bigint, bigint] | null)[] {
  if (s.cellRange) return s.cellRange;
  const schema = s.metadata.schema.find((e) => e.name === "cell");
  const pageBounds = new Map<number, { min: unknown[]; max: unknown[] } | null>();
  const bounds = (g: number) => {
    if (!pageBounds.has(g)) {
      let out: { min: unknown[]; max: unknown[] } | null = null;
      const c = s.metadata.row_groups[g].columns.find((x) => x.meta_data?.path_in_schema[0] === "cell");
      const at = c?.column_index_offset != null ? Number(c.column_index_offset) - s.footerStart : -1;
      if (c && schema && at >= 0 && at + Number(c.column_index_length) <= s.footer.byteLength) {
        try {
          const ci = readColumnIndex({ view: new DataView(s.footer, at, Number(c.column_index_length)), offset: 0 }, schema);
          out = { min: ci.min_values, max: ci.max_values };
        } catch {
          out = null;
        }
      }
      pageBounds.set(g, out);
    }
    return pageBounds.get(g)!;
  };
  s.cellRange = s.tiles.map((t) => {
    let lo: bigint | null = null, hi: bigint | null = null;
    if (t.shared) {
      const b = bounds(t.rowGroup);
      if (b) (lo = asU64(b.min[t.page])), (hi = asU64(b.max[t.page]));
    } else {
      const st = s.metadata.row_groups[t.rowGroup].columns.find((x) => x.meta_data?.path_in_schema[0] === "cell")?.meta_data?.statistics;
      if (st) (lo = asU64(st.min_value)), (hi = asU64(st.max_value));
    }
    return lo != null && hi != null && lo <= hi ? [lo, hi] : null;
  });
  return s.cellRange;
}

/**
 * Whether tile `tile` of `s` can hold a cell of the region: its box meets a
 * ring's box, and where the footer gives its cell bounds, they meet one of
 * those rings' coverings of its level.
 */
function tileMeetsRegion(s: Shard, tile: number, r: RegionState): boolean {
  const rings = ringsAt(r, tileBoxOf(s, tile));
  if (!rings.length) return false;
  const lod = tileLod(s, tile);
  const b = cellRanges(s)[tile];
  if (lod == null || !b) return true;
  return rings.some((i) => rangesMeet(rangesAt(r, i, lod), b[0], b[1]));
}

/** Rows of a tile at `lod` with the cells outside the region dropped. */
function inRegion(rows: Rows, s: Shard, tile: number, lod: number, r: RegionState | undefined): { rows: Rows; dropped: number } {
  if (!r || !rows.n) return { rows, dropped: 0 };
  const keep = new Uint8Array(rows.n);
  for (const i of ringsAt(r, tileBoxOf(s, tile))) markRows(rows.cells, rangesAt(r, i, lod), keep);
  let n = 0;
  for (let i = 0; i < rows.n; i++) n += keep[i];
  if (n === rows.n) return { rows, dropped: 0 };
  const dim = rows.vector ? rows.vector.length / rows.n : 0;
  const cells = new BigUint64Array(n);
  const ncell = new Uint32Array(n);
  const values = rows.values.map(() => new Int8Array(n));
  const vector = rows.vector ? new Int8Array(n * dim) : null;
  for (let i = 0, j = 0; i < rows.n; i++) {
    if (!keep[i]) continue;
    cells[j] = rows.cells[i];
    ncell[j] = rows.ncell[i];
    for (let k = 0; k < values.length; k++) values[k][j] = rows.values[k][i];
    if (vector) vector.set(rows.vector!.subarray(i * dim, (i + 1) * dim), j * dim);
    j++;
  }
  return { rows: { ...rows, n, cells, ncell, values, vector }, dropped: rows.n - n };
}

export function hasShard(url: string): boolean {
  return shards.has(url);
}

/** The key-value metadata of a parsed footer. */
export function keyValues(metadata: FileMetaData): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of metadata.key_value_metadata ?? []) out[e.key] = e.value ?? "";
  return out;
}

/**
 * How a tile is read (the viewer's optimisations of 2026-11-12, measured one
 * by one). A tile that is its row group is read whole; one of several in its
 * row group (format version 4) is read by its data pages.
 */
export interface ReadOptions {
  /** A row group read whole: its columns in one range request, not one a column chunk
   * (default true: 57% fewer requests over a tour, no more bytes to speak
   * of, since a tile's chunks lie together). */
  singleRange?: boolean;
  /** PCA sums from every `statsEvery`-th row (default: STATS_ROWS a tile). */
  statsEvery?: number;
}

/** A row group's rows, decoded. */
interface Rows {
  n: number;
  cells: BigUint64Array;
  ncell: Uint32Array;
  values: Int8Array[];
  vector: Int8Array | null;
  fetched: number;
  readMs: number;
  decodeMs: number;
}

/** A file as hyparquet reads it, counting the bytes sliced. */
function counted(file: FileLike, count: (n: number) => void): FileLike {
  return {
    byteLength: file.byteLength,
    slice: async (start: number, end?: number) => {
      const buf = await file.slice(start, end);
      count(buf.byteLength);
      return buf;
    },
  };
}

/** The column chunks a tile reads: cell, ncell where there is one, the scalar columns and the vector. */
function wantedColumns(s: Shard, columns: string[], vector: { name: string; dim: number } | null): string[] {
  if (s.hasNcell === undefined) s.hasNcell = s.metadata.schema.some((e) => e.name === "ncell");
  return ["cell", ...(s.hasNcell ? ["ncell"] : []), ...columns, ...(vector ? [vector.name] : [])];
}

/** The one range holding every wanted column chunk of a row group. */
function groupRange(s: Shard, group: number, wanted: Set<string>): [number, number] {
  let lo = Infinity, hi = 0;
  for (const c of s.metadata.row_groups[group].columns) {
    const m = c.meta_data!;
    if (!wanted.has(m.path_in_schema[0])) continue;
    const [a, b] = chunkRange(m);
    lo = Math.min(lo, a);
    hi = Math.max(hi, b);
  }
  return [lo, hi];
}

/**
 * The byte ranges reading tile `tile` takes, for the main thread to fetch:
 * a tile that is its row group, one range over its wanted column chunks; a
 * tile that is a page of each column, the page of each wanted column and
 * the column's dictionary page where it has one (before its first page). A
 * row group whose page index is not in the footer costs its whole chunks.
 */
export function tileRanges(s: Shard, tile: number, columns: string[], vector: { name: string; dim: number } | null): [number, number][] {
  const loc = s.tiles[tile];
  const wanted = new Set(wantedColumns(s, columns, vector));
  if (!loc.shared) return [groupRange(s, loc.rowGroup, wanted)];
  const idx = pageIndexOf(s, loc.rowGroup, [...wanted]);
  if (!idx) return [groupRange(s, loc.rowGroup, wanted)];
  const out: [number, number][] = [];
  for (const c of idx.values()) {
    const start = chunkRange(c.meta)[0];
    if (c.pages.length && start < c.pages[0].offset) out.push([start, c.pages[0].offset]);
    const p = c.pages[loc.page];
    if (p) out.push([p.offset, p.offset + p.size]);
  }
  return out;
}

/** The list layout of the vector column of `s`, or null for fixed binary. */
function vectorList(s: Shard, vector: { name: string; dim: number } | null): ListColumn | null {
  if (!vector) return null;
  if (!s.lists.has(vector.name)) s.lists.set(vector.name, listColumn(s.metadata, vector.name));
  return s.lists.get(vector.name) ?? null;
}

/** Decode rows of the flat columns from hyparquet's chunks. */
function flatRows(n: number, chunks: Map<string, ArrayLike<unknown>[]>, columns: string[], hasNcell: boolean) {
  const cells = new BigUint64Array(n);
  copyInto(cells, chunks.get("cell") ?? [], (v) => (typeof v === "bigint" ? BigInt.asUintN(64, v) : BigInt(v as number)));
  const ncell = new Uint32Array(n);
  if (hasNcell) copyInto(ncell, chunks.get("ncell") ?? [], (v) => Number(v));
  else ncell.fill(1);
  const values = columns.map((name) => {
    const out = new Int8Array(n);
    copyInto(out, chunks.get(name) ?? [], (v) => (v == null ? 0 : Number(v)));
    return out;
  });
  return { cells, ncell, values };
}

/** Read a whole row group: every requested column, decoded (`tile` is the
 * row group's index). */
async function readRows(s: Shard, tile: number, columns: string[], vector: { name: string; dim: number } | null, opts: ReadOptions,
  source: FileLike = s.file): Promise<Rows> {
  const t0 = performance.now();
  let fetched = 0;
  const list = vectorList(s, vector);
  const rg = s.metadata.row_groups[tile];
  const wanted = new Set(wantedColumns(s, columns, vector));
  const n = s.rowStarts[tile + 1] - s.rowStarts[tile];
  // one range for every wanted column chunk of the group (their chunks lie
  // together), served to hyparquet and the list reader from memory
  let file = counted(source, (b) => (fetched += b));
  if (opts.singleRange ?? true) {
    const [lo, hi] = groupRange(s, tile, wanted);
    const buf = await source.slice(lo, hi);
    fetched += buf.byteLength;
    file = { byteLength: source.byteLength, slice: async (a: number, b?: number) => buf.slice(a - lo, (b ?? source.byteLength) - lo) };
  }
  const listMeta = list ? rg.columns[list.index].meta_data! : null;
  const chunks = new Map<string, ArrayLike<unknown>[]>();
  const [, listBytes] = await Promise.all([
    parquetRead({
      file, metadata: s.metadata, compressors,
      rowStart: s.rowStarts[tile], rowEnd: s.rowStarts[tile + 1],
      columns: [...wanted].filter((c) => !(list && c === vector!.name)),
      onChunk: (c) => {
        const part = chunks.get(c.columnName) ?? [];
        part.push(c.columnData as ArrayLike<unknown>);
        chunks.set(c.columnName, part);
      },
    }),
    listMeta ? file.slice(...chunkRange(listMeta)) : Promise.resolve(null),
  ]);
  const t1 = performance.now();
  const { cells, ncell, values } = flatRows(n, chunks, columns, !!s.hasNcell);
  let vec: Int8Array | null = null;
  if (vector) {
    vec = new Int8Array(n * vector.dim);
    if (list && listMeta && listBytes) readFixedList(new Uint8Array(listBytes), listMeta, list, vector.dim, vec, compressors);
    else {
      let i = 0;
      for (const part of chunks.get(vector.name) ?? []) {
        for (let j = 0; j < part.length && i < n; j++, i++) {
          const row = part[j] as Uint8Array;
          vec.set(new Int8Array(row.buffer, row.byteOffset, vector.dim), i * vector.dim);
        }
      }
      if (i !== n) throw new Error(`vector column has ${i} rows for ${n}`);
    }
  }
  return { n, cells, ncell, values, vector: vec, fetched, readMs: t1 - t0, decodeMs: performance.now() - t1 };
}

/** A row group's page locations (the offset index) for the columns its
 * tiles read, kept per row group. */
type PageIndex = Map<string, { meta: ColumnMetaData; pages: { offset: number; size: number; first: number }[] }>;
const pageIndexes = new Map<string, PageIndex>();

/** The offset indexes of `names` in row group `group`, parsed from `buf`
 * (the bytes from `lo`), one entry a column. */
function parsePageIndex(cols: FileMetaData["row_groups"][number]["columns"], buf: ArrayBuffer, lo: number): PageIndex {
  const out: PageIndex = new Map();
  for (const c of cols) {
    const meta = c.meta_data!;
    const at = Number(c.offset_index_offset) - lo;
    const pages = readOffsetIndex({ view: new DataView(buf, at, Number(c.offset_index_length)), offset: 0 }).page_locations.map((l) => ({
      offset: Number(l.offset), size: l.compressed_page_size, first: Number(l.first_row_index),
    }));
    out.set(meta.path_in_schema[0], { meta, pages });
  }
  return out;
}

function indexCols(s: Shard, group: number, names: string[]) {
  const cols = s.metadata.row_groups[group].columns.filter((c) => names.includes(c.meta_data!.path_in_schema[0]));
  if (cols.some((c) => c.offset_index_offset == null)) throw new Error(`row group ${group} holds several tiles but has no page index`);
  const lo = Math.min(...cols.map((c) => Number(c.offset_index_offset)));
  const hi = Math.max(...cols.map((c) => Number(c.offset_index_offset) + Number(c.offset_index_length)));
  return { cols, lo, hi };
}

/** The page index of `names` in row group `group` from the footer as
 * fetched, where it holds it (as a set's does); null where it does not. */
function pageIndexOf(s: Shard, group: number, names: string[]): PageIndex | null {
  const key = `${s.file.url}#${group}`;
  const hit = pageIndexes.get(key);
  if (hit) return hit;
  const { cols, lo, hi } = indexCols(s, group, names);
  if (lo < s.footerStart) return null;
  const out = parsePageIndex(cols, s.footer.slice(lo - s.footerStart, hi - s.footerStart), lo);
  if (pageIndexes.size > 4096) pageIndexes.clear();
  pageIndexes.set(key, out);
  return out;
}

/** The page index of `names` in row group `group`: from the footer, else
 * one request (the offset indexes lie together before the footer). */
async function pagesOf(s: Shard, group: number, names: string[], file: FileLike): Promise<{ cols: PageIndex; fetched: number }> {
  const known = pageIndexOf(s, group, names);
  if (known) return { cols: known, fetched: 0 };
  const { cols, lo, hi } = indexCols(s, group, names);
  const buf = await file.slice(lo, hi);
  const out = parsePageIndex(cols, buf, lo);
  pageIndexes.set(`${s.file.url}#${group}`, out);
  return { cols: out, fetched: buf.byteLength };
}

/** Read tiles of one row group, each one data page of every column chunk:
 * for each column, one slice for each run of consecutive pages the tiles
 * want (the row group's page index kept once a worker), with the column's
 * dictionary page where it has one; flat columns decoded by hyparquet, the
 * list vector by the flat list reader. The bytes are counted against the
 * first tile. */
async function readTilePages(s: Shard, url: string, locs: TileLoc[], columns: string[],
  vector: { name: string; dim: number } | null, file: FileLike = s.file): Promise<Rows[]> {
  const t0 = performance.now();
  const list = vectorList(s, vector);
  if (s.hasNcell === undefined) s.hasNcell = s.metadata.schema.some((e) => e.name === "ncell");
  s.tree ??= parquetSchema(s.metadata);
  const group = locs[0].rowGroup;
  if (locs.some((l) => l.rowGroup !== group)) throw new Error("tiles of several row groups in one read");
  const groupRows = s.rowStarts[group + 1] - s.rowStarts[group];
  const flat = ["cell", ...(s.hasNcell ? ["ncell"] : []), ...columns, ...(vector && !list ? [vector.name] : [])];
  const names = [...flat, ...(list ? [vector!.name] : [])];
  const tp = await pagesOf(s, group, names, file);
  let fetched = tp.fetched;
  const pages = [...new Set(locs.map((l) => l.page))].sort((a, b) => a - b);
  // each column's pages, a slice a run of consecutive pages (which lie
  // together in the chunk), all columns at once
  const bytes = new Map<string, Map<number, Uint8Array>>();
  await Promise.all(names.map(async (name) => {
    const c = tp.cols.get(name);
    if (!c) throw new Error(`no column ${name}`);
    for (const l of locs) {
      const k = l.page;
      if (c.pages[k]?.first !== l.start) throw new Error(`page ${k} of ${name} in row group ${group} does not start at row ${l.start}: its pages are not the tiles`);
      const end = k + 1 < c.pages.length ? c.pages[k + 1].first : groupRows;
      if (end - l.start !== l.rows) throw new Error(`page ${k} of ${name} in row group ${group} holds ${end - l.start} rows, its tile ${l.rows}`);
    }
    const start = chunkRange(c.meta)[0];
    let dict = new Uint8Array(0);
    if (c.pages.length && start < c.pages[0].offset) {
      dict = new Uint8Array(await file.slice(start, c.pages[0].offset));
      fetched += dict.byteLength;
    }
    const out = new Map<number, Uint8Array>();
    for (let a = 0; a < pages.length; ) {
      let b = a;
      while (b + 1 < pages.length && pages[b + 1] === pages[b] + 1) b++;
      const lo = c.pages[pages[a]].offset, hi = c.pages[pages[b]].offset + c.pages[pages[b]].size;
      const buf = await file.slice(lo, hi);
      fetched += buf.byteLength;
      for (let k = a; k <= b; k++) {
        const p = c.pages[pages[k]];
        const both = new Uint8Array(dict.length + p.size);
        both.set(dict);
        both.set(new Uint8Array(buf, p.offset - lo, p.size), dict.length);
        out.set(pages[k], both);
      }
      a = b + 1;
    }
    bytes.set(name, out);
  }));
  const t1 = performance.now();
  const rows = locs.map((loc, at): Rows => {
    const d0 = performance.now();
    const n = loc.rows;
    const chunks = new Map<string, ArrayLike<unknown>[]>();
    for (const name of flat) {
      const c = tp.cols.get(name)!;
      const b = bytes.get(name)!.get(loc.page)!;
      const schemaPath = getTreePath(s.tree!, c.meta.path_in_schema);
      const decoder = {
        pathInSchema: c.meta.path_in_schema, element: schemaPath[schemaPath.length - 1].element, schemaPath,
        type: c.meta.type, codec: c.meta.codec, compressors, parsers: DEFAULT_PARSERS, utf8: true,
      };
      const { data } = readColumn({ view: new DataView(b.buffer, b.byteOffset, b.byteLength), offset: 0 },
        { groupStart: 0, groupRows: n, selectStart: 0, selectEnd: n }, decoder as any);
      chunks.set(name, data as ArrayLike<unknown>[]);
    }
    const { cells, ncell, values } = flatRows(n, chunks, columns, !!s.hasNcell);
    let vec: Int8Array | null = null;
    if (vector) {
      vec = new Int8Array(n * vector.dim);
      if (list) {
        const c = tp.cols.get(vector.name)!;
        readFixedList(bytes.get(vector.name)!.get(loc.page)!, { ...c.meta, num_values: BigInt(n * vector.dim) }, list, vector.dim, vec, compressors);
      } else {
        let i = 0;
        for (const part of chunks.get(vector.name) ?? []) {
          for (let j = 0; j < part.length && i < n; j++, i++) {
            const row = part[j] as Uint8Array;
            vec.set(new Int8Array(row.buffer, row.byteOffset, vector.dim), i * vector.dim);
          }
        }
      }
    }
    return {
      n, cells, ncell, values, vector: vec,
      fetched: at === 0 ? fetched : 0, readMs: at === 0 ? t1 - t0 : 0, decodeMs: performance.now() - d0,
    };
  });
  return rows;
}

/** Pack rows [a, b) of decoded rows into a tile. */
function packRows(r: Rows, a: number, b: number, lod: number, dimOrNull: number | null, withStats: boolean, statsEvery: number | undefined,
  timing: { fetched: number; readMs: number; decodeMs: number }, dropped = 0): PackedTile {
  const n = b - a;
  const cells = r.cells.slice(a, b);
  const ncell = r.ncell.slice(a, b);
  const values = r.values.map((v) => v.slice(a, b));
  const dim = dimOrNull ?? 0;
  const layout = codesLayout(n, dimOrNull != null ? dim : values.length);
  const codes = new Uint8Array(layout.rows * layout.width * 4);
  const at = (i: number) => (Math.floor(i / layout.perRow) * layout.width + (i % layout.perRow) * layout.texels) * 4;
  let vec: Int8Array | null = null;
  const t2 = performance.now();
  if (dimOrNull != null && r.vector) {
    const direct = dim % 4 === 0 && dim <= MAX_INPUTS;
    vec = direct ? new Int8Array(codes.buffer, 0, n * dim) : new Int8Array(n * dim);
    vec.set(r.vector.subarray(a * dim, b * dim));
    if (!direct) {
      const m = Math.min(dim, MAX_INPUTS);
      for (let c = 0; c < n; c++) for (let k = 0; k < m; k++) codes[at(c) + k] = vec[c * dim + k] & 255;
    }
  } else {
    const m = Math.min(values.length, MAX_INPUTS);
    for (let c = 0; c < n; c++) {
      const o = at(c);
      for (let k = 0; k < m; k++) codes[o + k] = values[k][c] & 255;
    }
  }
  const t3 = performance.now();
  const stats = withStats ? tileStats({ values, vector: vec, dim, ncell, n }, statsEvery) : null;
  const statsMs = performance.now() - t3;
  const packed = pack(cells, lod);
  const byteLength =
    cells.byteLength + ncell.byteLength + values.reduce((x, v) => x + v.byteLength, 0) + codes.byteLength +
    (vec && vec.buffer !== codes.buffer ? vec.byteLength : 0) +
    packed.starts.byteLength + packed.positions.byteLength + (packed.indices?.byteLength ?? 0);
  return {
    n, lod, cells, ncell, values, vector: vec, dim, codes,
    codesWidth: layout.width, codesRows: layout.rows, texels: layout.texels, perRow: layout.perRow,
    ...packed, byteLength,
    fetched: timing.fetched, readMs: timing.readMs, decodeMs: timing.decodeMs + (t3 - t2),
    packMs: performance.now() - t3 - statsMs, stats, statsMs, dropped,
  };
}

/** Read tile `tile` of an open shard (its row group, or its pages of a row
 * group of several tiles) and pack it. */
export async function readTile(
  url: string, tile: number, lod: number, columns: string[], withStats = false, vector: { name: string; dim: number } | null = null,
  opts: ReadOptions = {}, region?: number, pieces?: Piece[],
): Promise<PackedTile> {
  const s = shards.get(url);
  if (!s) throw new Error(`shard not open: ${url}`);
  const loc = s.tiles[tile];
  if (!loc) throw new Error(`${url} has no tile ${tile}`);
  const dim = vector ? vector.dim : null;
  const file = pieces ? piecesFile(url, s.file.byteLength, pieces) : s.file;
  const r = loc.shared ? (await readTilePages(s, url, [loc], columns, vector, file))[0] : await readRows(s, loc.rowGroup, columns, vector, opts, file);
  const t = performance.now();
  const kept = inRegion(r, s, tile, lod, region != null ? regions.get(region) : undefined);
  const timing = { ...r, decodeMs: r.decodeMs + performance.now() - t };
  return packRows(kept.rows, 0, kept.rows.n, lod, dim, withStats, opts.statsEvery, timing, kept.dropped);
}

/** Read several tiles of one row group of an open shard together (one
 * request a column for each run of their pages) and pack them, in order. */
export async function readTiles(
  url: string, tiles: number[], lod: number, columns: string[], withStats = false, vector: { name: string; dim: number } | null = null,
  opts: ReadOptions = {}, region?: number, pieces?: Piece[],
): Promise<PackedTile[]> {
  const s = shards.get(url);
  if (!s) throw new Error(`shard not open: ${url}`);
  const locs = tiles.map((t) => {
    const loc = s.tiles[t];
    if (!loc) throw new Error(`${url} has no tile ${t}`);
    return loc;
  });
  if (!locs.every((l) => l.shared && l.rowGroup === locs[0].rowGroup)) {
    return Promise.all(tiles.map((t) => readTile(url, t, lod, columns, withStats, vector, opts, region, pieces)));
  }
  const dim = vector ? vector.dim : null;
  const file = pieces ? piecesFile(url, s.file.byteLength, pieces) : s.file;
  const rows = await readTilePages(s, url, locs, columns, vector, file);
  const reg = region != null ? regions.get(region) : undefined;
  return rows.map((r, k) => {
    const t = performance.now();
    const kept = inRegion(r, s, tiles[k], lod, reg);
    const timing = { ...r, decodeMs: r.decodeMs + performance.now() - t };
    return packRows(kept.rows, 0, kept.rows.n, lod, dim, withStats, opts.statsEvery, timing, kept.dropped);
  });
}

function copyInto<T>(out: { [i: number]: T; length: number }, parts: ArrayLike<unknown>[], conv: (v: unknown) => T) {
  let k = 0;
  for (const p of parts) for (let i = 0; i < p.length && k < out.length; i++) out[k++] = conv(p[i]);
  if (k !== out.length) throw new Error(`column has ${k} values for ${out.length} rows`);
}

/** Boundaries (a5-js, its default edge segments, open rings) and fans. */
export function pack(cells: BigUint64Array, lod: number) {
  const n = cells.length;
  const rings = new Array<[number, number][]>(n);
  let nv = 0;
  for (let i = 0; i < n; i++) {
    const r = cellToBoundary(cells[i], { closedRing: false }) as [number, number][];
    rings[i] = r;
    nv += r.length;
  }
  const starts = new Uint32Array(n + 1);
  const positions = new Float64Array(nv * 2);
  const fan = lod >= FAN_MIN_LOD;
  const indices = fan ? new Uint32Array(3 * (nv - 2 * n)) : null;
  let v = 0;
  let k = 0;
  for (let i = 0; i < n; i++) {
    starts[i] = v;
    const r = rings[i];
    for (let j = 0; j < r.length; j++) {
      positions[2 * (v + j)] = r[j][0];
      positions[2 * (v + j) + 1] = r[j][1];
    }
    if (indices) {
      for (let j = 1; j + 1 < r.length; j++) {
        indices[k++] = v;
        indices[k++] = v + j;
        indices[k++] = v + j + 1;
      }
    }
    v += r.length;
  }
  starts[n] = v;
  return { starts, positions, indices };
}

/** The transferable buffers of a packed tile. */
export function transferables(t: PackedTile): ArrayBuffer[] {
  const out = [t.cells.buffer, t.ncell.buffer, t.starts.buffer, t.positions.buffer, t.codes.buffer, ...t.values.map((v) => v.buffer)];
  // (a buffer listed twice fails the transfer)
  if (t.vector && t.vector.buffer !== t.codes.buffer) out.push(t.vector.buffer);
  if (t.indices) out.push(t.indices.buffer);
  if (t.stats) out.push(t.stats.sum.buffer, t.stats.cross.buffer);
  return out as ArrayBuffer[];
}

/** A message to a decode worker. */
export type WorkerRequest = (
  | {
      id: number; type: "index"; url: string; bytes: number; footer: ArrayBuffer;
      /** fetch's credentials mode for the worker's own reads of the file. */
      credentials?: RequestCredentials;
      /** What tiles will read, so the index lists each tile's byte ranges. */
      columns?: string[]; vector?: { name: string; dim: number } | null;
    }
  /** Compute the region's coverings of `lods` (while footers are in flight), for every worker. */
  | { id: number; type: "cover"; lods: number[] }
  | {
      id: number; type: "decode"; url: string; bytes: number; footer?: ArrayBuffer; tile: number; lod: number;
      credentials?: RequestCredentials;
      columns: string[]; stats?: boolean; vector?: { name: string; dim: number } | null; read?: ReadOptions;
      /** Several tiles of one row group, read together: one request a
       * column for their pages. The reply has `tiles` in this order. */
      tiles?: number[];
      /** The file's bytes the tiles need, fetched on the main thread (the
       * ranges the index listed, or wider); without them the worker fetches. */
      pieces?: Piece[];
    }
) & {
  /** The source's region, by id: tiles are read for it (an index marks the
   * tiles that cannot meet it; a tile drops its rows outside it). */
  region?: number;
  /** The region's rings, sent with a worker's first request naming it. */
  regionRings?: Ring[];
  /** Coverings other workers computed, which this one lacks. */
  regionCoverings?: Covering[];
};

/** Each tile's byte ranges, flat: pairs `ranges[2k], ranges[2k + 1]` for
 * `k` in `[starts[tile], starts[tile + 1])`. */
export function flatRanges(perTile: [number, number][][]): { ranges: Float64Array; starts: Uint32Array } {
  const starts = new Uint32Array(perTile.length + 1);
  let n = 0;
  perTile.forEach((r, i) => ((starts[i] = n), (n += r.length)));
  starts[perTile.length] = n;
  const ranges = new Float64Array(2 * n);
  let k = 0;
  for (const r of perTile) for (const [lo, hi] of r) ((ranges[k++] = lo), (ranges[k++] = hi));
  return { ranges, starts };
}

/**
 * What a worker does with a message: open a shard (its index, and each
 * tile's row group, rows and compressed bytes, for the view budget) or read
 * a tile. The reply echoes the id, with a result or an error.
 */
export async function handleRequest(m: WorkerRequest): Promise<{ reply: Record<string, unknown>; transfer: ArrayBuffer[] }> {
  try {
    if (m.region != null && m.regionRings) setRegion(m.region, m.regionRings);
    if (m.regionCoverings) takeCoverings(m.regionCoverings);
    const region = m.region != null ? regions.get(m.region) : undefined;
    if (m.region != null && !region) throw new Error(`region ${m.region} was never sent`);
    // coverings computed here go back with the reply, for the other workers
    const withCoverings = (reply: Record<string, unknown>, transfer: ArrayBuffer[]) => {
      const coverings = freshCoverings();
      if (coverings.length) {
        reply.coverings = coverings;
        transfer.push(...coverings.map((c) => c.ranges.buffer as ArrayBuffer));
      }
      return { reply, transfer };
    };
    if (m.type === "cover") {
      const t0 = performance.now();
      if (region) for (const lod of m.lods) for (let i = 0; i < region.rings.length; i++) rangesAt(region, i, lod);
      return withCoverings({ id: m.id, ms: performance.now() - t0 }, []);
    }
    if (m.type === "index") {
      const t0 = performance.now();
      const md = openShard(m.url, m.bytes, m.footer, m.credentials);
      const s = shards.get(m.url)!;
      const tiles = s.tiles;
      const groupBytes = md.row_groups.map((rg) => rg.columns.reduce((a, c) => a + Number(c.meta_data?.total_compressed_size ?? 0), 0));
      const tileRows = tiles.map((t) => t.rows);
      // a tile of a shared row group: its share of the group's bytes
      const tileBytes = tiles.map((t) => groupBytes[t.rowGroup] * (t.shared ? t.rows / Number(md.row_groups[t.rowGroup].num_rows) : 1));
      const tileGroup = tiles.map((t) => (t.shared ? t.rowGroup : -1));
      // with a region: which tiles can hold one of its cells
      const tileMeets = region ? Uint8Array.from(tiles, (_, i) => (tileMeetsRegion(s, i, region) ? 1 : 0)) : null;
      // what the main thread fetches for each tile
      const { ranges, starts } = flatRanges(tiles.map((_, i) => tileRanges(s, i, m.columns ?? [], m.vector ?? null)));
      return withCoverings(
        { id: m.id, kv: keyValues(md), rowGroups: md.row_groups.length, tileRows, tileBytes, tileGroup, tileMeets, ranges, starts, ms: performance.now() - t0 },
        [...(tileMeets ? [tileMeets.buffer as ArrayBuffer] : []), ranges.buffer as ArrayBuffer, starts.buffer as ArrayBuffer],
      );
    }
    if (!hasShard(m.url)) {
      if (!m.footer) throw new Error(`no footer for ${m.url}`);
      openShard(m.url, m.bytes, m.footer, m.credentials);
    }
    if (m.tiles && m.tiles.length > 1) {
      const tiles = await readTiles(m.url, m.tiles, m.lod, m.columns, m.stats ?? false, m.vector ?? null, m.read ?? {}, m.region, m.pieces);
      return withCoverings({ id: m.id, tiles }, tiles.flatMap(transferables));
    }
    const tile = await readTile(m.url, m.tile, m.lod, m.columns, m.stats ?? false, m.vector ?? null, m.read ?? {}, m.region, m.pieces);
    return withCoverings({ id: m.id, tile }, transferables(tile));
  } catch (e) {
    return { reply: { id: m.id, error: String((e as Error)?.message ?? e) }, transfer: [] };
  }
}
