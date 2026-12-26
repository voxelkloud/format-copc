// One COPC node: a ranged GET, a laszip chunk, a decoded node.
//
// The whole reason B1 came first. A COPC node IS a bare laszip chunk sitting at
// an offset in the file — no chunk table in front of it, no header — and the
// point count comes from the hierarchy entry rather than from the bytes. That
// is exactly the shape `LazChunkDecoder` takes, so this file is a fetch, a
// decode and a record walk with nothing in between.

import { VoxelkloudError } from "@voxelkloud/core";
import type {
  DecodedPointData,
  OpenPointsOptions,
  PointCloudNode,
  PointNodeRef,
  PointReader,
  ReadPointsOptions,
} from "@voxelkloud/core";
import {
  LasDecodePool,
  createLasDecodePlan,
  decodeLasRecords,
} from "@voxelkloud/format-las";
import type { LasDecodePlan } from "@voxelkloud/format-las";
import { LazChunkDecoder, lazSelectionForAttributes } from "@voxelkloud/wasm-codecs";
import type { CopcDecodeJob, CopcDecodeSetup } from "./decode-worker.js";
import { fetchRange } from "./range.js";
import { filterRecordsByTime } from "./time-filter.js";
import type { TimeFilter } from "./time-filter.js";
import type { CopcNodePayload, CopcSource } from "./types.js";

/** A COPC tree node, once the driver has put its payload on it. */
type CopcNode = PointCloudNode & {
  readonly payload?: CopcNodePayload | undefined;
  readonly name?: string;
};

export interface CopcPointReader extends PointReader {
  /** The decode plan, resolved once for this cloud. */
  readonly plan: LasDecodePlan;
  /**
   * The laszip field mask this reader decodes with.
   *
   * Diagnostics, and the one number that says whether the selective path is
   * doing anything: it is the difference between spending time on the four
   * dimensions a viewer binds and on the eighteen a modern survey record
   * carries.
   */
  readonly lazSelection: number;
  /**
   * Workers decoding for this reader right now. `0` means every node is
   * decoded on the calling thread — either because the caller asked for that,
   * or because no worker could be started here.
   */
  readonly decodeWorkers: number;
}

/**
 * Open a reader over one COPC cloud.
 *
 * Builds ONE {@link LazChunkDecoder} for the whole file. Parsing the laszip VLR
 * is the expensive part of a chunk decode and it does not change between nodes,
 * so a decoder per node would pay it thousands of times.
 */
export function openCopcPoints(
  source: CopcSource,
  options: OpenPointsOptions = {},
): CopcPointReader {
  const plan = createLasDecodePlan(source.layout, {
    ...options,
    scale: [source.scale[0], source.scale[1], source.scale[2]],
    offset: [source.offset[0], source.offset[1], source.offset[2]],
    cloudOrigin: [
      source.bounds.min[0],
      source.bounds.min[1],
      source.bounds.min[2],
    ],
  });

  let decoder: LazChunkDecoder | undefined = new LazChunkDecoder(
    source.laszipRecord,
  );
  if (decoder.pointSize !== source.pointSize) {
    const declared = decoder.pointSize;
    decoder.free();
    decoder = undefined;
    throw new VoxelkloudError(
      "invalid-metadata",
      `${source.url}: the laszip VLR describes a ${declared}-byte record but ` +
        `the LAS header declares ${source.pointSize}. Every node would decode ` +
        `misaligned.`,
      { url: source.url },
    );
  }

  // THE FIELD MASK, resolved once from the plan the caller just got.
  //
  // The plan already says which dimensions will be read back, so the mask is a
  // restatement of it rather than a second decision that could drift out of
  // step with the first. A viewer asks for position and colour, sometimes
  // classification; the record carries eighteen dimensions. Measured over
  // `demo/data` on point format 6/7/8 records: 1.9 us/point for everything
  // against 0.93 for position plus colour.
  //
  // A GPS-time window adds GPS time to the mask whatever the view asked for:
  // the filter reads it off the raw record, and a field laszip skipped is not
  // zero but garbage.
  const timeFilter = timeFilterFor(source);
  const lazSelection = lazSelectionForAttributes([
    ...plan.fields.map((f) => f.attribute.name),
    ...(timeFilter !== undefined ? ["gps-time"] : []),
  ]);

  // Started HERE rather than on the first read, so the boot overlaps the first
  // node's fetch instead of queueing behind it. Nothing awaits it: until a
  // worker answers `ready` the pool reports size 0 and nodes decode inline, so
  // the node that turns the canvas from black to drawn never waits for a
  // worker that is still instantiating its wasm.
  const pool =
    options.decodeWorkers === false
      ? undefined
      : new LasDecodePool<CopcDecodeSetup, CopcDecodeJob>({
          // Spelled out here and not in the pool: a bundler only emits a worker
          // whose URL it can see. Vite's DEV server pre-bundles dependencies
          // without rewriting it, so there this finds no worker and nodes
          // decode inline, unless this package and `@voxelkloud/wasm-codecs`
          // are in `optimizeDeps.exclude`.
          spawn: () =>
            new Worker(new URL("./decode-worker.js", import.meta.url), {
              type: "module",
            }),
          plan,
          setup: { laszipRecord: source.laszipRecord },
          ...(typeof options.decodeWorkers === "number"
            ? { workers: options.decodeWorkers }
            : {}),
        });

  return {
    plan,
    lazSelection,

    get decodeWorkers(): number {
      return pool?.size ?? 0;
    },

    hasPayload(node: PointCloudNode) {
      const payload = (node as CopcNode).payload;
      // A placeholder for a hierarchy page not yet fetched has no payload, and
      // a COPC node may legitimately have a point count with a zero-byte chunk.
      return payload !== undefined && payload.byteSize > 0 && node.numPoints > 0;
    },

    packingFor(name) {
      return plan.fields.find((f) => f.attribute.name === name)?.pack;
    },

    async read(
      node: PointNodeRef,
      read: ReadPointsOptions = {},
    ): Promise<DecodedPointData> {
      if (decoder === undefined) {
        throw new VoxelkloudError(
          "unsupported-point-data",
          `This COPC reader has been disposed.`,
          { url: source.url },
        );
      }
      const payload = (node as unknown as CopcNode).payload;
      if (payload === undefined || payload.byteSize === 0) {
        throw new VoxelkloudError(
          "unsupported-point-data",
          `Node ${node.name} has no laszip chunk of its own. Ask ` +
            `\`hasPayload\` before reading — a placeholder for an unfetched ` +
            `hierarchy page looks exactly like this.`,
          { url: source.url, path: node.name },
        );
      }

      const chunk = await fetchRange(
        source.transport,
        source.url,
        payload.offset,
        payload.byteSize,
        read.signal,
      );
      const computeBounds = read.computeBounds ?? plan.computeBounds;

      // OFF-THREAD WHEN THERE IS A THREAD, inline otherwise — and the fallback
      // is a normal outcome rather than an error path. A pool that never
      // started reports size 0 for the life of the reader, so this branch
      // settles once and costs a property read afterwards.
      if (pool !== undefined && pool.size > 0) {
        return pool.decode({
          payload: chunk,
          node,
          computeBounds,
          job: { selection: lazSelection, timeFilter },
          signal: read.signal,
        });
      }
      // Nothing checked the signal between the fetch and here, and disposal
      // frees the decoder.
      read.signal?.throwIfAborted();
      if (decoder === undefined) {
        throw new DOMException("This COPC reader has been disposed.", "AbortError");
      }

      // The point count comes from the hierarchy, never from the bytes: a
      // laszip chunk does not carry one for the sequential formats, and
      // trusting a length division would silently truncate.
      const records = decoder.decodeSelective(
        chunk,
        node.numPoints,
        lazSelection,
      );
      if (timeFilter === undefined) {
        return decodeLasRecords(plan, node, records, { computeBounds });
      }
      const kept = filterRecordsByTime(
        records,
        node.numPoints,
        plan.stride,
        timeFilter.gpsAt,
        timeFilter.window,
      );
      // Named field by field: a tree node is not a plain object, and a spread
      // would keep only its own enumerable properties.
      const filtered: PointNodeRef = {
        index: node.index,
        name: node.name,
        numPoints: kept,
        minX: node.minX,
        minY: node.minY,
        minZ: node.minZ,
        maxX: node.maxX,
        maxY: node.maxY,
        maxZ: node.maxZ,
      };
      return decodeLasRecords(plan, filtered, records, { computeBounds });
    },

    dispose() {
      pool?.dispose();
      decoder?.free();
      decoder = undefined;
    },
  };
}

/** The window this source was loaded with, and where GPS time sits in a record. */
function timeFilterFor(source: CopcSource): TimeFilter | undefined {
  const window = source.timeWindow;
  if (window === undefined) return undefined;
  const access = source.layout.attributesByName.get("gps-time")?.access;
  if (access?.kind !== "scalar") {
    throw new VoxelkloudError(
      "unsupported-point-data",
      `${source.url} was loaded with a GPS-time window but its records carry ` +
        `no GPS time to filter by.`,
      { url: source.url },
    );
  }
  return { gpsAt: access.at, window };
}
