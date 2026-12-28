import {
  type FragmentDefinitionNode,
  Kind,
  type SelectionSetNode,
  valueFromASTUntyped,
} from "graphql";
import { badInput, defaultPageSize, maxPageSize } from "../pagination.ts";
import { introspectionField } from "./depth.ts";

const connections = new Set([
  "events",
  "deliveries",
  "discrepancies",
  "attempts",
]);
const fixedPaymentLists = new Set([
  "captures",
  "refunds",
  "disputes",
  "anomalies",
]);

export function queryCost(
  root: SelectionSetNode,
  fragments: ReadonlyMap<string, FragmentDefinitionNode>,
  variables: Record<string, unknown> = {},
): number {
  const costs = new Map<SelectionSetNode, Map<number, number>>();

  function cost(set: SelectionSetNode, edgeMultiplier = 1): number {
    const byMultiplier = costs.get(set) ?? new Map<number, number>();
    const previous = byMultiplier.get(edgeMultiplier);
    if (previous !== undefined) {
      return previous;
    }

    let total = 0;
    for (const selection of set.selections) {
      if (selection.kind !== Kind.FIELD) {
        const children =
          selection.kind === Kind.INLINE_FRAGMENT
            ? selection.selectionSet
            : fragments.get(selection.name.value)?.selectionSet;
        if (children) {
          total += cost(children, edgeMultiplier);
        }
        continue;
      }

      const field = selection.name.value;
      if (field === "__typename" || introspectionField(field)) {
        continue;
      }
      let nextEdgeMultiplier = 1;
      if (connections.has(field)) {
        const first = selection.arguments?.find(
          ({ name }) => name.value === "first",
        );
        const size: unknown =
          (first && valueFromASTUntyped(first.value, variables)) ??
          defaultPageSize;
        if (
          typeof size !== "number" ||
          !Number.isInteger(size) ||
          size < 1 ||
          size > maxPageSize
        ) {
          throw badInput("first must be between 1 and 100");
        }
        nextEdgeMultiplier = size;
      }
      const children = selection.selectionSet
        ? cost(selection.selectionSet, nextEdgeMultiplier)
        : 0;
      const listMultiplier = fixedPaymentLists.has(field) ? 50 : 1;
      total +=
        (1 + listMultiplier * children) *
        (field === "edges" ? edgeMultiplier : 1);
    }
    byMultiplier.set(edgeMultiplier, total);
    costs.set(set, byMultiplier);
    return total;
  }

  return cost(root);
}
