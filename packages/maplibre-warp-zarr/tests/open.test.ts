import { afterEach, describe, expect, it, vi } from "vitest";
import * as zarr from "zarrita";
import { openZarrNode } from "../src/open.js";
import type { MemoryStore } from "./helpers.js";
import { createArray, createGroup } from "./helpers.js";

const signal = () => new AbortController().signal;

async function sample() {
  const { store, group } = await createGroup({ title: "root" }, [
    {
      path: "a",
      shape: [2, 2],
      chunkShape: [2, 2],
      dimensionNames: ["y", "x"],
    },
  ]);
  const child = await zarr.create(zarr.root(store).resolve("g"), {
    attributes: { title: "child" },
  });
  await createArray(zarr.root(store), {
    path: "g/0",
    shape: [2, 2],
    chunkShape: [2, 2],
  });
  return { store, group, child };
}

describe("openZarrNode with an opened node", () => {
  it("passes a Group or an Array through unchanged", async () => {
    const { group } = await sample();
    expect(await openZarrNode(group, { signal: signal() })).toEqual({
      node: group,
      parent: undefined,
    });
    const arr = await zarr.open(group.resolve("a"), { kind: "array" });
    expect(await openZarrNode(arr, { signal: signal() })).toEqual({
      node: arr,
      parent: undefined,
    });
  });

  it("resolves `variable` to a child array or group and remembers the parent", async () => {
    const { group } = await sample();
    const asArray = await openZarrNode(group, {
      variable: "a",
      signal: signal(),
    });
    expect(asArray.node.kind).toBe("array");
    expect(asArray.node.path).toBe("/a");
    expect(asArray.parent).toBe(group);
    const asGroup = await openZarrNode(group, {
      variable: "g",
      signal: signal(),
    });
    expect(asGroup.node.kind).toBe("group");
    expect(asGroup.node.attrs).toEqual({ title: "child" });
    expect(asGroup.parent).toBe(group);
  });

  it("refuses `variable` on an Array and a missing child", async () => {
    const { group } = await sample();
    const arr = await zarr.open(group.resolve("a"), { kind: "array" });
    await expect(
      openZarrNode(arr, { variable: "x", signal: signal() }),
    ).rejects.toThrow(RangeError);
    await expect(
      openZarrNode(group, { variable: "missing", signal: signal() }),
    ).rejects.toThrow(zarr.NotFoundError);
  });
});

describe("openZarrNode with a URL", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Serve a memory store over a stubbed `fetch`; returns the paths requested. */
  function serve(store: MemoryStore, base: string): string[] {
    const requested: string[] = [];
    vi.stubGlobal("fetch", async (input: Request | string) => {
      const url = new URL(typeof input === "string" ? input : input.url);
      const key = url.href.slice(base.length);
      requested.push(key);
      const bytes = store.get(key);
      return bytes
        ? new Response(new Uint8Array(bytes), { status: 200 })
        : new Response(null, { status: 404 });
    });
    return requested;
  }

  it("opens the root node over FetchStore", async () => {
    const { store } = await sample();
    const requested = serve(store, "http://example.test/store");
    const { node, parent } = await openZarrNode("http://example.test/store", {
      signal: signal(),
    });
    expect(node.kind).toBe("group");
    expect(node.attrs).toEqual({ title: "root" });
    expect(parent).toBeUndefined();
    expect(requested).toContain("/zarr.json");
  });

  it("resolves a relative URL against the document, as the example does", async () => {
    const { store } = await sample();
    // jsdom's document lives at http://localhost:3000/.
    const requested = serve(store, "http://localhost:3000/dem.zarr");
    const { node } = await openZarrNode("/dem.zarr", { signal: signal() });
    expect(node.kind).toBe("group");
    expect(requested).toContain("/zarr.json");
  });

  it("accepts a URL object and resolves `variable` with a trailing slash or not", async () => {
    const { store } = await sample();
    serve(store, "http://example.test/store");
    const { node } = await openZarrNode(new URL("http://example.test/store/"), {
      variable: "g/0",
      signal: signal(),
    });
    expect(node.kind).toBe("array");
  });

  it("uses consolidated metadata when the root carries it", async () => {
    const { store } = await sample();
    // Fold the child array's metadata into the root document, as
    // `zarr.consolidate_metadata` would.
    const root = JSON.parse(new TextDecoder().decode(store.get("/zarr.json")));
    const child = JSON.parse(
      new TextDecoder().decode(store.get("/a/zarr.json")),
    );
    root.consolidated_metadata = {
      kind: "inline",
      must_understand: false,
      metadata: { a: child },
    };
    store.set("/zarr.json", new TextEncoder().encode(JSON.stringify(root)));
    const requested = serve(store, "http://example.test/store");
    const { node } = await openZarrNode("http://example.test/store", {
      variable: "a",
      signal: signal(),
    });
    expect(node.kind).toBe("array");
    expect(requested).not.toContain("/a/zarr.json");
  });
});
