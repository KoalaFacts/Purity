// Both live rendering and hydration snapshot fragments before insertion.
export function extractNodes(content: Node | DocumentFragment | string): Node[] {
  if (content instanceof DocumentFragment) {
    const first = content.firstChild;
    return first && !first.nextSibling ? [first] : Array.from(content.childNodes);
  }
  if (content instanceof Node) return [content];
  return [document.createTextNode(String(content ?? ''))];
}

export function detachNodes(nodes: Node[]): void {
  for (let i = 0; i < nodes.length; i++) (nodes[i] as ChildNode).remove();
}

// A root can own a slot, a conditional branch or a list. Keep the same
// relative insertion point even when some old nodes are already gone.
export function replaceRoots(
  nodes: Node[],
  old: Set<Node>,
  next: Node[],
  marker?: Node,
): Node[] | undefined {
  const remaining = nodes.filter((node) => !old.has(node));
  const at = marker ? remaining.indexOf(marker) : nodes.findIndex((node) => old.has(node));
  if (at !== -1) return [...remaining.slice(0, at), ...next, ...remaining.slice(at)];
}
