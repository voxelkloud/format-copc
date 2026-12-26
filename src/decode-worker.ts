// A COPC node's payload, decoded off the main thread.
//
// The laszip decode is a synchronous wasm call at roughly 0.5 million points a
// second on point formats 6/7/8, so a 100k node is ~190 ms. Filling a 3M point
// budget cost about six seconds of blocked main thread before this existed. The
// pool that feeds it, and why it looks the way it does, is in
// `@voxelkloud/format-las`.

/// <reference lib="webworker" />

import { serveLasDecode } from "@voxelkloud/format-las";
import { LazChunkDecoder, initLazCodec } from "@voxelkloud/wasm-codecs";
import { filterRecordsByTime } from "./time-filter.js";
import type { TimeFilter } from "./time-filter.js";

export interface CopcDecodeSetup {
  /** Payload of the `laszip encoded` VLR — the whole file's, not a node's. */
  readonly laszipRecord: Uint8Array;
}

export interface CopcDecodeJob {
  /** Field mask; see `lazSelectionForAttributes`. */
  readonly selection: number;
  /** Drop the records outside a GPS-time window before decoding them. */
  readonly timeFilter: TimeFilter | undefined;
}

serveLasDecode<CopcDecodeSetup, CopcDecodeJob>(async ({ laszipRecord }) => {
  await initLazCodec();
  const decoder = new LazChunkDecoder(laszipRecord);
  return (chunk, node, { selection, timeFilter }, plan) => {
    const records = decoder.decodeSelective(chunk, node.numPoints, selection);
    if (timeFilter === undefined) return { records };
    const { gpsAt, window } = timeFilter;
    return {
      records,
      numPoints: filterRecordsByTime(records, node.numPoints, plan.stride, gpsAt, window),
    };
  };
});
