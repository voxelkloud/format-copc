// The COPC temporal index: an optional EVLR, `copc_temporal`/1000, that says
// which GPS times each octree node spans.
//
// Not part of COPC 1.0 — it is the 360-geo extension, version 1, paged layout:
// https://github.com/360-geo/copc/blob/master/copc-temporal/docs/temporal-index-spec.md
// A file carrying it is plain COPC to anything that does not look for it.
//
// What it buys a viewer is pruning BEFORE decompression. A survey merged from
// several passes over the same ground holds every pass in every node; showing
// one of them without the index means fetching and decoding all of them. With
// it, a node whose times miss the window is never fetched, and a subtree whose
// times miss it is never even expanded.
//
// Two traps in the spec document: its header TABLE puts `root_page_size` at 20
// right after a u64 at 16 — the C struct beside it is the truth (24, and
// `reserved` at 28) and it is what the reference reader does. And a node's
// samples are only its min and max if its points are sorted by time, which is
// a promise the WRITER makes; nothing here can check it without decoding.

import { VoxelkloudError } from "@voxelkloud/core";
import type { PointCloudTransport } from "@voxelkloud/core";
import { fetchRange } from "./range.js";

export const TEMPORAL_USER_ID = "copc_temporal";
export const TEMPORAL_RECORD_ID = 1000;
const TEMPORAL_VERSION = 1;
const TEMPORAL_HEADER_SIZE = 32;
const EVLR_HEADER_SIZE = 60;
const NODE_FIXED = 20;
const POINTER_SIZE = 48;

/** Where the temporal EVLR's payload sits in the file. */
export interface CopcTemporalLocation {
  /** Absolute offset of the payload, past the 60-byte EVLR header. */
  readonly offset: number;
  readonly byteSize: number;
}

/** A closed GPS-time interval, in the file's own time units. */
export type TimeWindow = readonly [number, number];

/** The whole index, loaded. */
export interface CopcTemporalIndex {
  readonly stride: number;
  /** `"level-x-y-z"` → the node's sampled times, non-decreasing. */
  readonly nodes: ReadonlyMap<string, Float64Array>;
  /**
   * `"level-x-y-z"` → `[min, max]` over the node AND everything below it.
   * Has an entry for every ancestor of an indexed node too, so a node with no
   * points of its own still answers for its subtree.
   */
  readonly subtrees: ReadonlyMap<string, TimeWindow>;
  /** Over the whole cloud. */
  readonly range: TimeWindow;
}

export const nodeKey = (level: number, x: number, y: number, z: number): string =>
  `${level}-${x}-${y}-${z}`;

export const overlaps = (r: TimeWindow, w: TimeWindow): boolean =>
  r[1] >= w[0] && r[0] <= w[1];

/**
 * Find the temporal EVLR by walking the EVLR directory from its start.
 *
 * One 60-byte read per record ahead of it. A COPC written here has the
 * hierarchy first and this second, so it is two reads; a file with a single
 * EVLR — every COPC without the index — costs none, because the count alone
 * says there is nothing to find.
 */
export async function locateTemporalIndex(
  transport: PointCloudTransport,
  url: string,
  evlrOffset: number,
  evlrCount: number,
  signal?: AbortSignal,
): Promise<CopcTemporalLocation | undefined> {
  if (evlrCount < 2 || !(evlrOffset > 0)) return undefined;
  let at = evlrOffset;
  for (let i = 0; i < evlrCount; i++) {
    const head = await fetchRange(transport, url, at, EVLR_HEADER_SIZE, signal);
    const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
    const userId = new TextDecoder()
      .decode(head.subarray(2, 18))
      .replace(/\0.*$/s, "");
    const recordId = view.getUint16(18, true);
    const length = Number(view.getBigUint64(20, true));
    if (userId === TEMPORAL_USER_ID && recordId === TEMPORAL_RECORD_ID) {
      return { offset: at + EVLR_HEADER_SIZE, byteSize: length };
    }
    at += EVLR_HEADER_SIZE + length;
  }
  return undefined;
}

/**
 * Load the whole index in ONE read.
 *
 * The spec pages the index so a reader can fetch only the pages a query needs,
 * and requires every page to lie inside the payload so that a reader can also
 * do this instead. A viewer applying one window to the whole cloud needs every
 * page anyway, and the whole payload is a few hundred bytes per node — 200 KB
 * for a 20M-point cloud — so one request beats a page walk of dozens.
 */
export async function loadTemporalIndex(
  transport: PointCloudTransport,
  url: string,
  location: CopcTemporalLocation,
  signal?: AbortSignal,
): Promise<CopcTemporalIndex> {
  const bytes = await fetchRange(transport, url, location.offset, location.byteSize, signal);
  return parseTemporalIndex(bytes, location.offset, url);
}

/** Parse a whole temporal payload. `base` is its absolute offset in the file. */
export function parseTemporalIndex(
  bytes: Uint8Array,
  base: number,
  url = "",
): CopcTemporalIndex {
  const bad = (why: string): VoxelkloudError =>
    new VoxelkloudError("invalid-metadata", `${url}: COPC temporal index ${why}.`, { url });
  if (bytes.byteLength < TEMPORAL_HEADER_SIZE) throw bad("is shorter than its header");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint32(0, true);
  if (version !== TEMPORAL_VERSION) {
    throw new VoxelkloudError(
      "unsupported-format",
      `${url}: COPC temporal index version ${version}; only ${TEMPORAL_VERSION} is understood.`,
      { url },
    );
  }
  const stride = view.getUint32(4, true);
  const rootOffset = Number(view.getBigUint64(16, true));
  const rootSize = view.getUint32(24, true);

  const nodes = new Map<string, Float64Array>();
  const pages: [number, number][] = [[rootOffset, rootSize]];
  const seen = new Set<number>();
  while (pages.length > 0) {
    const [offset, size] = pages.pop()!;
    const start = offset - base;
    if (start < TEMPORAL_HEADER_SIZE || start + size > bytes.byteLength) {
      throw bad(`names a page at ${offset} (${size} bytes) outside its own payload`);
    }
    // A page cycle is a malformed file, and without this it is a hang.
    if (seen.has(start)) throw bad(`reaches the page at ${offset} twice`);
    seen.add(start);
    let p = start;
    const end = start + size;
    while (p < end) {
      if (p + NODE_FIXED > end) throw bad(`has an entry running past its page at ${offset}`);
      const key = nodeKey(
        view.getInt32(p, true),
        view.getInt32(p + 4, true),
        view.getInt32(p + 8, true),
        view.getInt32(p + 12, true),
      );
      const count = view.getUint32(p + 16, true);
      if (count === 0) {
        if (p + POINTER_SIZE > end) throw bad(`has a page pointer running past its page`);
        pages.push([Number(view.getBigUint64(p + 20, true)), view.getUint32(p + 28, true)]);
        p += POINTER_SIZE;
      } else {
        const next = p + NODE_FIXED + count * 8;
        if (next > end) throw bad(`has node ${key} running past its page`);
        const samples = new Float64Array(count);
        for (let i = 0; i < count; i++) samples[i] = view.getFloat64(p + NODE_FIXED + i * 8, true);
        nodes.set(key, samples);
        p = next;
      }
    }
  }

  // Subtree ranges, from every node up through its ancestors. Computed rather
  // than read from the page pointers because a pointer only exists where a
  // page was cut, and pruning wants the answer at every node.
  const subtrees = new Map<string, [number, number]>();
  let lo = Infinity;
  let hi = -Infinity;
  for (const [key, samples] of nodes) {
    const min = samples[0]!;
    const max = samples[samples.length - 1]!;
    if (min < lo) lo = min;
    if (max > hi) hi = max;
    let [level, x, y, z] = key.split("-").map(Number) as [number, number, number, number];
    for (;;) {
      const k = nodeKey(level, x, y, z);
      const r = subtrees.get(k);
      if (r === undefined) subtrees.set(k, [min, max]);
      else {
        if (min < r[0]) r[0] = min;
        if (max > r[1]) r[1] = max;
      }
      if (level === 0) break;
      level--;
      x >>= 1;
      y >>= 1;
      z >>= 1;
    }
  }
  return { stride, nodes, subtrees, range: [lo, hi] };
}

/** One contiguous stretch of capture, as the index sees it. */
export interface TemporalPass {
  readonly start: number;
  readonly end: number;
  /** Indexed samples inside it — proportional to points, at the index's stride. */
  readonly samples: number;
}

/**
 * Split the cloud's time into passes: stretches with no gap longer than
 * `gapSeconds` between consecutive samples.
 *
 * Works from the samples, so a gap shorter than the time between two samples
 * of one node can hide inside a node; across the whole cloud the samples are
 * dense enough that a real pause — a turn at the end of a flight line, a drive
 * back to the start — shows. 60 s separated the nine flight lines of the
 * Arizona 3DEP tile this was built against, which run 18-29 s each.
 */
export function temporalPasses(index: CopcTemporalIndex, gapSeconds = 60): TemporalPass[] {
  let total = 0;
  for (const s of index.nodes.values()) total += s.length;
  const all = new Float64Array(total);
  let i = 0;
  for (const s of index.nodes.values()) {
    all.set(s, i);
    i += s.length;
  }
  all.sort();
  const out: TemporalPass[] = [];
  if (all.length === 0) return out;
  let start = 0;
  for (let k = 1; k <= all.length; k++) {
    if (k === all.length || all[k]! - all[k - 1]! > gapSeconds) {
      out.push({ start: all[start]!, end: all[k - 1]!, samples: k - start });
      start = k;
    }
  }
  return out;
}

export { filterRecordsByTime } from "./time-filter.js";
