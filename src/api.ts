import type { ActionMap } from "./standalone/actions";
import type { LocalActionContext } from "./standalone/runtime";

type ActionName = keyof ActionMap;

type LocalApi = {
  [Name in ActionName]: (
    args: Parameters<ActionMap[Name]["handler"]>[1],
  ) => Promise<Awaited<ReturnType<ActionMap[Name]["handler"]>>>;
};

export type ApiResponse<T, Name extends keyof T> = T[Name] extends (
  ...args: never[]
) => infer Result
  ? Awaited<Result>
  : never;

interface AnyAction {
  request: { parse(value: unknown): unknown };
  response: { parse(value: unknown): unknown };
  handler: (ctx: LocalActionContext, args: never) => Promise<unknown> | unknown;
}

let enginePromise: Promise<{
  Actions: Record<ActionName, AnyAction>;
  createLocalContext: () => LocalActionContext;
}> | null = null;

function loadEngine() {
  enginePromise ??= Promise.all([
    import("./standalone/actions"),
    import("./standalone/runtime"),
  ]).then(([actionsModule, runtimeModule]) => ({
    Actions: actionsModule.Actions as unknown as Record<ActionName, AnyAction>,
    createLocalContext: runtimeModule.createLocalContext,
  }));
  return enginePromise;
}

async function callAction(name: ActionName, args: unknown): Promise<unknown> {
  const { Actions, createLocalContext } = await loadEngine();
  const action = Actions[name];
  const parsedArgs = action.request.parse(args ?? {});
  const result = await action.handler(createLocalContext(), parsedArgs as never);
  return action.response.parse(result);
}

/**
 * Typed in-browser equivalent of the original server-action client.
 * The planning engine and bundled timetable are lazy-loaded as a separate
 * chunk; no application server is required.
 */
export const api = new Proxy(
  {},
  {
    get(_target, property) {
      if (typeof property !== "string") return undefined;
      return (args: unknown) => callAction(property as ActionName, args);
    },
  },
) as LocalApi;
