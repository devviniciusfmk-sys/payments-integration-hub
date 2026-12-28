import {
  type DocumentNode,
  type FragmentDefinitionNode,
  GraphQLError,
  parse,
  type Source,
  visit,
} from "graphql";

export function limitError(message: string, code: string): GraphQLError {
  return new GraphQLError(message, { extensions: { code } });
}

export function parseDocument(source: string | Source): DocumentNode {
  if (
    Buffer.byteLength(typeof source === "string" ? source : source.body) >
    16 * 1024
  ) {
    throw limitError("GraphQL document exceeds 16 KiB", "GRAPHQL_MAX_DOCUMENT");
  }
  return parse(source, { maxTokens: 2000 });
}

export function fragmentsOf(document: DocumentNode) {
  const fragments = new Map<string, FragmentDefinitionNode>();
  let aliases = 0;
  visit(document, {
    Field(node) {
      if (node.alias && ++aliases > 15) {
        throw limitError("GraphQL alias limit exceeded", "GRAPHQL_MAX_ALIASES");
      }
    },
    FragmentDefinition(node) {
      fragments.set(node.name.value, node);
    },
  });
  return fragments;
}
