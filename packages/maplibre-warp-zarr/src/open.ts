/**
 * Opening the store: a URL goes through zarrita's `FetchStore` with
 * consolidated metadata when the root carries it; a node the caller opened
 * is used as is. `variable` descends from a group.
 */

import * as zarr from "zarrita";

export type ZarrNode =
  | zarr.Group<zarr.Readable>
  | zarr.Array<zarr.DataType, zarr.Readable>;

export type ZarrInput = string | URL | ZarrNode;

export interface OpenedZarr {
  node: ZarrNode;
  /**
   * The group that directly contains `node`, when `variable` named it: the
   * one group a node takes convention defaults from. `undefined` when the
   * caller named no `variable`, asked for no parent, or the store has no
   * metadata for that group.
   */
  parent: zarr.Group<zarr.Readable> | undefined;
}

/** A node path without trailing slashes; the root stays `"/"`. */
function trimmed(path: string): string {
  const cut = path.replace(/\/+$/, "");
  return cut === "" ? "/" : cut;
}

/** The last segment of a node path: the name its parent knows it by. */
export function nodeName(path: string): string {
  const cut = trimmed(path);
  return cut.slice(cut.lastIndexOf("/") + 1);
}

function isNode(input: ZarrInput): input is ZarrNode {
  return typeof input !== "string" && !(input instanceof URL);
}

/**
 * Resolve the layer's `zarr` input to a node. Store and network errors
 * propagate as zarrita raises them. `signal` cancels the metadata reads,
 * except the consolidated-metadata probe, which takes none and is followed
 * by a check instead.
 */
export async function openZarrNode(
  input: ZarrInput,
  options: {
    variable?: string;
    /** Whether the caller reads defaults from the parent. @default true */
    parent?: boolean;
    signal: AbortSignal;
  },
): Promise<OpenedZarr> {
  const { variable, signal } = options;
  signal.throwIfAborted();
  let node: ZarrNode;
  if (isNode(input)) {
    node = input;
  } else {
    // A relative URL is resolved against the page, as a `<script>` would
    // be; zarrita then resolves keys against the URL, so it needs a
    // trailing slash to keep the last path segment.
    const url = new URL(
      input instanceof URL ? input.href : input,
      typeof document === "undefined" ? undefined : document.baseURI,
    );
    if (!url.pathname.endsWith("/")) {
      url.pathname = `${url.pathname}/`;
    }
    const store = await zarr.withMaybeConsolidatedMetadata(
      new zarr.FetchStore(url),
    );
    signal.throwIfAborted();
    node = await zarr.open(zarr.root(store), { signal });
    signal.throwIfAborted();
  }
  if (variable === undefined) {
    return { node, parent: undefined };
  }
  if (node.kind !== "group") {
    throw new RangeError(
      `\`variable\` ${JSON.stringify(variable)} needs a group to resolve from, but the store opened as an array`,
    );
  }
  const child = await zarr.open(node.resolve(variable), { signal });
  signal.throwIfAborted();
  if (options.parent === false) {
    return { node: child, parent: undefined };
  }
  // The parent is found from where the child actually is, not from how
  // `variable` was spelled: it may descend several groups, start at the
  // store root with a leading slash, or end with one.
  const childPath = trimmed(child.path);
  // `variable` may also name the node itself (`"."`), which then gets no
  // parent: nothing above the node the caller handed over is read.
  if (childPath === "/" || childPath === trimmed(node.path)) {
    return { node: child, parent: undefined };
  }
  const parentPath = childPath.slice(0, childPath.lastIndexOf("/")) || "/";
  if (parentPath === trimmed(node.path)) {
    return { node: child, parent: node };
  }
  try {
    // Built from the path as it is: `resolve` would parse it as a URL a
    // second time, and mangle a name containing `%`, `?` or `#`.
    const location = new zarr.Location(
      node.store,
      parentPath as zarr.AbsolutePath,
    );
    const parent = await zarr.open(location, { kind: "group", signal });
    signal.throwIfAborted();
    return { node: child, parent };
  } catch (error) {
    // A store may keep no metadata for an intermediate group; the child
    // then has no defaults to take, which is not a failure.
    if (error instanceof zarr.NotFoundError) {
      signal.throwIfAborted();
      return { node: child, parent: undefined };
    }
    throw error;
  }
}
