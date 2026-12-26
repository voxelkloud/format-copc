// The temporal index, twice over.
//
// Against hand-built bytes for the parts that are arithmetic — the paged
// layout, subtree ranges, pruning, the record filter — and against a file
// written by the REFERENCE converter (360-geo's `copc_converter
// --temporal-index`) for the claim that matters: that this reader agrees with
// someone else's writer. That file is gitignored; build it with
// `demo/data/fetch-temporal.sh`. Those tests skip when it is absent.

import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { FetchLike, PagedOctreeNode } from "@voxelkloud/core";
import { openCopcTree, pruneHierarchyPage } from "./hierarchy.js";
import { loadCopcSource } from "./load.js";
import { openCopcPoints } from "./points-reader.js";
import {
  filterRecordsByTime,
  loadTemporalIndex,
  parseTemporalIndex,
  temporalPasses,
} from "./temporal.js";
import type { CopcNodePayload } from "./types.js";

// --- hand-built ---------------------------------------------------------------

type Entry =
  | { key: [number, number, number, number]; samples: number[] }
  | { key: [number, number, number, number]; page: number; min: number; max: number };

/** A payload: header, then pages in the order given. `page` indexes them. */
function payload(base: number, pages: Entry[][], stride = 1000): Uint8Array {
  const sizes = pages.map((p) =>
    p.reduce((n, e) => n + ("samples" in e ? 20 + e.samples.length * 8 : 48), 0),
  );
  const offsets: number[] = [];
  let at = base + 32;
  for (const s of sizes) {
    offsets.push(at);
    at += s;
  }
  const out = new Uint8Array(at - base);
  const v = new DataView(out.buffer);
  v.setUint32(0, 1, true);
  v.setUint32(4, stride, true);
  v.setUint32(8, pages.flat().filter((e) => "samples" in e).length, true);
  v.setUint32(12, pages.length, true);
  v.setBigUint64(16, BigInt(offsets[0]!), true);
  v.setUint32(24, sizes[0]!, true);
  let p = 32;
  for (const page of pages) {
    for (const e of page) {
      e.key.forEach((k, i) => v.setInt32(p + i * 4, k, true));
      if ("samples" in e) {
        v.setUint32(p + 16, e.samples.length, true);
        e.samples.forEach((t, i) => v.setFloat64(p + 20 + i * 8, t, true));
        p += 20 + e.samples.length * 8;
      } else {
        v.setUint32(p + 16, 0, true);
        v.setBigUint64(p + 20, BigInt(offsets[e.page]!), true);
        v.setUint32(p + 28, sizes[e.page]!, true);
        v.setFloat64(p + 32, e.min, true);
        v.setFloat64(p + 40, e.max, true);
        p += 48;
      }
    }
  }
  return out;
}

// Root holds every pass; the west child only pass one (100-110); the east child
// is a page of its own and holds pass two (500-510) with a grandchild.
const BASE = 10_000;
const BYTES = payload(BASE, [
  [
    { key: [0, 0, 0, 0], samples: [100, 300, 510] },
    { key: [1, 0, 0, 0], samples: [100, 110] },
    { key: [1, 1, 0, 0], page: 1, min: 500, max: 510 },
  ],
  [
    { key: [1, 1, 0, 0], samples: [500, 505] },
    { key: [2, 2, 0, 0], samples: [506, 510] },
  ],
]);

describe("parseTemporalIndex", () => {
  const index = parseTemporalIndex(BYTES, BASE);

  it("follows page pointers into every page", () => {
    expect([...index.nodes.keys()].sort()).toEqual(
      ["0-0-0-0", "1-0-0-0", "1-1-0-0", "2-2-0-0"].sort(),
    );
    expect(index.stride).toBe(1000);
    expect(index.range).toEqual([100, 510]);
  });

  it("folds each node's range into all of its ancestors", () => {
    expect(index.subtrees.get("1-1-0-0")).toEqual([500, 510]);
    expect(index.subtrees.get("1-0-0-0")).toEqual([100, 110]);
    expect(index.subtrees.get("0-0-0-0")).toEqual([100, 510]);
  });

  it("refuses a version it does not know", () => {
    const bad = BYTES.slice();
    new DataView(bad.buffer).setUint32(0, 2, true);
    expect(() => parseTemporalIndex(bad, BASE)).toThrow(/version 2/);
  });

  it("refuses a page outside its own payload", () => {
    expect(() => parseTemporalIndex(BYTES.subarray(0, BYTES.length - 8), BASE)).toThrow(
      /outside its own payload/,
    );
  });

  it("splits time into passes at the gaps", () => {
    expect(temporalPasses(index, 60).map((p) => [p.start, p.end])).toEqual([
      [100, 110],
      [300, 300],
      [500, 510],
    ]);
  });
});

describe("pruneHierarchyPage", () => {
  const index = parseTemporalIndex(BYTES, BASE);
  const node = (level: number, x: number) => ({
    level,
    x,
    y: 0,
    z: 0,
    pointCount: 50,
    payload: { offset: 1, byteSize: 10 },
  });
  const page = {
    nodes: [node(0, 0), node(1, 0), node(2, 2)],
    links: [{ level: 1, x: 1, y: 0, z: 0, ref: { offset: 9, byteSize: 32 } }],
  };

  it("drops whole subtrees outside the window, links included", () => {
    const cut = pruneHierarchyPage(page, index, [100, 110]);
    expect(cut.nodes.map((n) => `${n.level}-${n.x}`)).toEqual(["0-0", "1-0"]);
    expect(cut.links).toEqual([]);
  });

  it("empties a node whose own points miss but whose subtree does not", () => {
    // The root's samples are 100..510 so it overlaps; 1-0 does not, and is gone.
    const cut = pruneHierarchyPage(page, index, [505, 507]);
    expect(cut.nodes.map((n) => `${n.level}-${n.x}:${n.pointCount}`)).toEqual([
      "0-0:50",
      "2-2:50",
    ]);
    expect(cut.links).toHaveLength(1);
  });

  it("keeps the root, empty, when nothing at all is in the window", () => {
    const cut = pruneHierarchyPage(page, index, [0, 1]);
    expect(cut.nodes).toEqual([{ ...node(0, 0), pointCount: 0, payload: { offset: 0, byteSize: 0 } }]);
  });
});

describe("filterRecordsByTime", () => {
  it("keeps the records in the window, in order, at the front", () => {
    const stride = 12;
    const times = [5, 1, 7, 3, 9];
    const records = new Uint8Array(stride * times.length);
    const v = new DataView(records.buffer);
    times.forEach((t, i) => {
      v.setUint32(i * stride, i, true);
      v.setFloat64(i * stride + 4, t, true);
    });
    const kept = filterRecordsByTime(records, times.length, stride, 4, [3, 7]);
    expect(kept).toBe(3);
    expect([0, 1, 2].map((i) => v.getUint32(i * stride, true))).toEqual([0, 2, 3]);
  });
});

// --- against the reference writer --------------------------------------------

const PATH = fileURLToPath(
  new URL("../../../demo/data/temporal/az3dep-360geo.copc.laz", import.meta.url),
);
const HAS_FILE = existsSync(PATH);
const URL_UNDER_TEST = "https://example.test/az3dep-360geo.copc.laz";

function serve(path: string): FetchLike {
  const bytes = new Uint8Array(readFileSync(path));
  return async (_input, init) => {
    const range = new Headers(init?.headers).get("Range");
    const m = range === null ? null : /^bytes=(\d+)-(\d+)$/.exec(range);
    if (m === null) return new Response(bytes, { status: 200 });
    const from = Number(m[1]);
    const to = Math.min(Number(m[2]), bytes.byteLength - 1);
    return new Response(bytes.subarray(from, to + 1), {
      status: 206,
      headers: { "content-range": `bytes ${from}-${to}/${bytes.byteLength}` },
    });
  };
}

describe.skipIf(!HAS_FILE)("a temporal COPC from the reference converter", () => {
  const fetch = HAS_FILE ? serve(PATH) : (undefined as unknown as FetchLike);

  it("is found, and indexes every node the hierarchy has", async () => {
    const source = await loadCopcSource(URL_UNDER_TEST, { fetch });
    expect(source.temporal).toBeDefined();
    const index = await loadTemporalIndex(source.transport, source.url, source.temporal!);
    // Counted off the file, not written down here: how many nodes a tile gets
    // depends on the converter's version.
    const tree = await openCopcTree(source);
    await tree.expandAll();
    let populated = 0;
    for (let i = 0; i < tree.nodeCount; i++) if (tree.node(i)!.numPoints > 0) populated++;
    tree.dispose();
    expect(populated).toBeGreaterThan(100);
    expect(index.nodes.size).toBe(populated);
    expect(index.range[0]).toBeCloseTo(source.copc.gpsTimeRange[0], 3);
    expect(index.range[1]).toBeCloseTo(source.copc.gpsTimeRange[1], 3);
    // Nine flight lines over the tile.
    expect(temporalPasses(index)).toHaveLength(9);
  });

  it("prunes the tree to a window and decodes only points inside it", async () => {
    const full = await loadCopcSource(URL_UNDER_TEST, { fetch });
    const index = await loadTemporalIndex(full.transport, full.url, full.temporal!);
    const pass = temporalPasses(index).at(-1)!;
    const window = [pass.start, pass.end] as const;

    const source = await loadCopcSource(URL_UNDER_TEST, { fetch, timeWindow: window });
    const tree = await openCopcTree(source);
    await tree.expandAll();
    const all = await openCopcTree(full);
    await all.expandAll();

    const withPoints = (t: typeof tree) => {
      const out: PagedOctreeNode<CopcNodePayload>[] = [];
      const walk = (n: PagedOctreeNode<CopcNodePayload>) => {
        if (n.numPoints > 0) out.push(n);
        for (const c of n.children) if (c !== undefined) walk(c as PagedOctreeNode<CopcNodePayload>);
      };
      walk(t.root as PagedOctreeNode<CopcNodePayload>);
      return out;
    };
    const kept = withPoints(tree);
    const total = withPoints(all).length;
    // The last pass is the shortest: most of the tree never gets fetched.
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length).toBeLessThan(total / 4);

    const reader = openCopcPoints(source, {
      decodeWorkers: false,
      attributes: ["position", "gps-time"],
      lanes: {},
    });
    const plain = openCopcPoints(full, { decodeWorkers: false, attributes: ["position", "gps-time"] });
    let inWindow = 0;
    for (const node of kept.slice(0, 20)) {
      const data = await reader.read(node);
      const times = data.attributesByName.get("gps-time")!.array as Float64Array;
      for (let i = 0; i < data.numPoints; i++) {
        expect(times[i]!).toBeGreaterThanOrEqual(window[0]);
        expect(times[i]!).toBeLessThanOrEqual(window[1]);
      }
      // Exactly the points an unfiltered read finds in the window — none lost.
      const raw = await plain.read(node);
      const rawTimes = raw.attributesByName.get("gps-time")!.array as Float64Array;
      let expected = 0;
      for (let i = 0; i < raw.numPoints; i++) {
        if (rawTimes[i]! >= window[0] && rawTimes[i]! <= window[1]) expected++;
      }
      expect(data.numPoints).toBe(expected);
      inWindow += data.numPoints;
    }
    expect(inWindow).toBeGreaterThan(0);
    reader.dispose();
    plain.dispose();
    tree.dispose();
    all.dispose();
  }, 60_000);
});
