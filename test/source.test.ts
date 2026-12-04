import { beforeAll, describe, expect, it } from "vitest";
import { PyramidSource, WORLD } from "../src/source.js";
import { handleRequest } from "../src/tile-core.js";
import { BASE_BUDGET } from "../src/budget.js";
import { ORIGIN, installFetch, localWorker, readSet, served } from "./helpers.js";

beforeAll(installFetch);

const open = (name: string) => PyramidSource.open(ORIGIN + name + "/", { workers: 2, worker: localWorker });

describe("PyramidSource", () => {
  it("opens a set and its levels", async () => {
    const s = await open("bands");
    expect(s.lods).toEqual(Array.from({ length: 17 }, (_, i) => i + 2));
    expect(s.columns).toEqual(["A", "B", "C"]);
    expect(s.vector).toBeNull();
    const v = await open("vector");
    expect(v.vector).toEqual({ name: "embedding", dim: 64 });
    expect(v.pca).toBe(true);
    s.close();
    v.close();
  });

  it("knows a view's cost only once its tier's shards have opened, then exactly", async () => {
    const s = await open("bands");
    expect(s.costIn(18, WORLD)).toBeNull();
    await s.ensure(s.tierOf(18), WORLD);
    const c = s.costIn(18, WORLD)!;
    const refs = s.tilesIn(18, WORLD);
    expect(c.tiles).toBe(refs.length);
    // every leaf of the fixture, in its tiles
    expect(c.rows).toBe(1011);
    expect(c.bytes).toBeGreaterThan(0);
    // a box meeting one tile costs that tile alone
    const one = s.costIn(18, refs[0].box)!;
    expect(one.tiles).toBeGreaterThanOrEqual(1);
    expect(one.tiles).toBeLessThan(refs.length);
    s.close();
  });

  it("finds the base level: the finest of tier 0 within the budget", async () => {
    const s = await open("vector");
    expect(await s.baseLevel(BASE_BUDGET)).toBe(12);
    // the fixture's patch is one cell at LOD 9 and coarser
    expect(await s.baseLevel({ cells: 1, bytes: 1e9 })).toBe(9);
    expect(await s.baseLevel({ cells: 0, bytes: 1e9 })).toBe(null);
    s.close();
  });

  it("reads a tile once, then serves it from the cache", async () => {
    const s = await open("vector");
    await s.ensure(s.tierOf(17), WORLD);
    const [ref] = s.tilesIn(17, WORLD);
    const before = served.length;
    const t = await s.tile(ref.key, 17);
    const reads = served.length - before;
    expect(reads).toBeGreaterThan(0);
    expect(await s.tile(ref.key, 17)).toBe(t);
    expect(served.length - before).toBe(reads);
    expect(t.vector).not.toBeNull();
    expect(s.stats.tilesDecoded).toBe(1);
    s.close();
  });

  it("sends cookies with every read when asked, and not otherwise", async () => {
    const before = served.length;
    const s = await PyramidSource.open(ORIGIN + "vector/", { workers: 2, worker: localWorker, credentials: "include" });
    await s.ensure(s.tierOf(17), WORLD);
    await s.tile(s.tilesIn(17, WORLD)[0].key, 17);
    const reads = served.slice(before);
    // the set, footers and the tile's ranges
    expect(reads.length).toBeGreaterThan(2);
    for (const r of reads) expect(r.credentials).toBe("include");
    s.close();
    const plain = served.length;
    const p = await open("vector");
    await p.ensure(p.tierOf(17), WORLD);
    for (const r of served.slice(plain)) expect(r.credentials).toBeNull();
    p.close();
  });

  it("sends cookies with a worker's own reads when asked", async () => {
    // a decode without pieces: the worker reads the file itself
    const set = readSet("vector");
    const shard = set.shards.find((x) => x.path && x.tier === set.tiers.length - 1)!;
    // a URL of its own: a worker keeps a shard it has opened by its URL
    const url = ORIGIN + "vector/" + shard.path + "?own";
    const footer = await (await fetch(url, { headers: { Range: `bytes=${shard.bytes - shard.footer_bytes}-${shard.bytes - 1}` } })).arrayBuffer();
    await handleRequest({ id: 1, type: "index", url, bytes: shard.bytes, footer, credentials: "include" });
    const before = served.length;
    const lod = set.tiers[set.tiers.length - 1].lods[1];
    const { reply } = await handleRequest({ id: 2, type: "decode", url, bytes: shard.bytes, tile: 0, lod, columns: [], credentials: "include" });
    expect(reply.error).toBeUndefined();
    const reads = served.slice(before);
    expect(reads.length).toBeGreaterThan(0);
    for (const r of reads) expect(r.credentials).toBe("include");
  });

  it("reads every footer with one plain range request", async () => {
    const s = await open("bands");
    const before = served.length;
    await s.ensure(0, WORLD);
    const reqs = served.slice(before);
    expect(reqs.length).toBe(readSet("bands").shards.filter((x) => x.tier === 0).length);
    for (const r of reqs) expect(r.range).toMatch(/^bytes=\d+-\d+$/);
    s.close();
  });
});
