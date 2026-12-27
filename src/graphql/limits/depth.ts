import {
  type FragmentDefinitionNode,
  Kind,
  type SelectionSetNode,
} from "graphql";

export function introspectionField(name: string): boolean {
  return name === "__schema" || name === "__type";
}

export function queryDepth(
  root: SelectionSetNode,
  fragments: ReadonlyMap<string, FragmentDefinitionNode>,
): number {
  const depths = new Map<SelectionSetNode, number>();
  function depth(set: SelectionSetNode): number {
    const previous = depths.get(set);
    if (previous !== undefined) {
      return previous;
    }
    let max = 0;
    for (const selection of set.selections) {
      if (selection.kind === Kind.FIELD) {
        if (!introspectionField(selection.name.value)) {
          max = Math.max(
            max,
            1 + (selection.selectionSet ? depth(selection.selectionSet) : 0),
          );
        }
      } else {
        const children =
          selection.kind === Kind.INLINE_FRAGMENT
            ? selection.selectionSet
            : fragments.get(selection.name.value)?.selectionSet;
        if (children) {
          max = Math.max(max, depth(children));
        }
      }
    }
    depths.set(set, max);
    return max;
  }
  return depth(root);
}
