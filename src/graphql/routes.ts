import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import {
  type ExecutionArgs,
  GraphQLError,
  getOperationAST,
  getVariableValues,
  NoSchemaIntrospectionCustomRule,
} from "graphql";
import { createYoga, type Plugin } from "graphql-yoga";
import type { Db } from "mongodb";
import { type Config, readGraphqlCursorKey } from "../config.ts";
import { queryCost } from "./limits/cost.ts";
import { queryDepth } from "./limits/depth.ts";
import { fragmentsOf, limitError, parseDocument } from "./limits/document.ts";
import { type ReadContext, readStore } from "./read-store.ts";
import { schema } from "./schema.ts";

type Identity = Config["authTokens"][string];
type Session = {
  identity: Identity | null;
  signal: AbortSignal;
  subscriber: string;
};

function authenticate(
  header: string | undefined,
  tokens: Config["authTokens"],
): Identity | null {
  const supplied = header?.match(/^Bearer ([^\s]+)$/i)?.[1];
  if (!supplied) {
    return null;
  }
  const digest = createHash("sha256").update(supplied).digest();
  let identity: Identity | null = null;
  for (const [hash, candidate] of Object.entries(tokens)) {
    if (timingSafeEqual(digest, Buffer.from(hash, "hex"))) {
      identity = candidate;
    }
  }
  return identity;
}

function enforceLimits(
  args: ExecutionArgs,
  config: Config,
  setResultAndStopExecution: (result: {
    errors: readonly GraphQLError[];
  }) => void,
) {
  const operation = getOperationAST(args.document, args.operationName);
  if (!operation) {
    return;
  }
  try {
    const fragments = fragmentsOf(args.document);
    if (
      queryDepth(operation.selectionSet, fragments) > config.graphqlMaxDepth
    ) {
      throw limitError("GraphQL depth limit exceeded", "GRAPHQL_MAX_DEPTH");
    }
    const variables = getVariableValues(
      args.schema,
      operation.variableDefinitions ?? [],
      args.variableValues ?? {},
    );
    if (variables.errors) {
      setResultAndStopExecution({ errors: variables.errors });
      return;
    }
    if (
      queryCost(
        operation.selectionSet,
        fragments,
        variables.variableValues.coerced,
      ) > config.graphqlMaxCost
    ) {
      throw limitError("GraphQL cost limit exceeded", "GRAPHQL_MAX_COST");
    }
  } catch (error) {
    if (!(error instanceof GraphQLError)) {
      throw error;
    }
    setResultAndStopExecution({ errors: [error] });
  }
}

function queryLimits(config: Config): Plugin {
  return {
    onParse({ setParseFn }) {
      setParseFn(parseDocument);
    },
    onValidate({ addValidationRule }) {
      if (!config.graphqlIntrospection) {
        addValidationRule(NoSchemaIntrospectionCustomRule);
      }
    },
    onExecute({ args, setResultAndStopExecution }) {
      enforceLimits(args, config, setResultAndStopExecution);
    },
    onSubscribe({ args, setResultAndStopExecution }) {
      enforceLimits(args, config, setResultAndStopExecution);
    },
  };
}

export function registerGraphql(
  app: FastifyInstance,
  db: Db,
  config: Config,
  cursorKey = readGraphqlCursorKey(process.env),
) {
  const graphiql =
    config.nodeEnv === "development" && config.graphqlIntrospection;
  const yoga = createYoga<Session, ReadContext>({
    schema,
    graphiql: (request) => graphiql && !new URL(request.url).search,
    landingPage: false,
    batching: false,
    multipart: false,
    logging: false,
    cors: false,
    plugins: [queryLimits(config)],
    context({ identity, signal, subscriber }) {
      if (!identity) {
        throw new GraphQLError("Unauthorized", {
          extensions: { http: { status: 401 } },
        });
      }
      let instant: number | undefined;
      return {
        ...identity,
        signal,
        subscriber,
        writes: config,
        db,
        cursorKey,
        now: () => (instant ??= Date.now()),
        reads: readStore(
          db,
          identity.tenantId,
          config.rawPayloadTtlDays,
          identity.role,
        ),
      };
    },
  });
  const sessions = new WeakMap<object, Session>();

  const shutdown = new AbortController();
  app.addHook("preClose", async () => {
    shutdown.abort();
  });
  app.route({
    url: "/graphql",
    method: ["GET", "POST"],
    async onRequest(request, reply) {
      const identity = authenticate(
        request.headers.authorization,
        config.authTokens,
      );
      const page =
        graphiql &&
        request.method === "GET" &&
        !request.url.includes("?") &&
        request.headers.accept
          ?.split(",")
          .some(
            (value) => value.split(";")[0].trim().toLowerCase() === "text/html",
          );

      if (!identity && !page) {
        return reply
          .code(401)
          .header("www-authenticate", "Bearer")
          .send({ error: "unauthorized" });
      }
      const disconnect = new AbortController();
      reply.raw.once("close", () => disconnect.abort());
      const signal = AbortSignal.any([shutdown.signal, disconnect.signal]);
      const subscriber = createHash("sha256")
        .update(request.headers.authorization?.slice(7) ?? "")
        .digest("hex");
      sessions.set(request, { identity, signal, subscriber });
    },
    async handler(request, reply) {
      const session = sessions.get(request);
      if (!session) return reply.code(401).send({ error: "unauthorized" });
      const response = await yoga.handleNodeRequestAndResponse(
        request,
        reply,
        session,
      );
      for (const [key, value] of response.headers) {
        reply.header(key, value);
      }
      return reply.code(response.status).send(response.body);
    },
  });
}
