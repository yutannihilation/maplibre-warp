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
  /** The group `variable` was resolved from, when it was. */
  parent: zarr.Group<zarr.Readable> | undefined;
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
  options: { variable?: string; signal: AbortSignal },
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
  return { node: child, parent: node };
}
