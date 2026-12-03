import { DynamicWorkerExecutor, generateTypesFromJsonSchema, normalizeCode, truncateResult } from "@cloudflare/codemode";
import { wrapScript } from "./script-wrap";
import { CODE, type CodeParts } from "./tools";

type Allow = CodeParts["allow"];

type Loader = ConstructorParameters<typeof DynamicWorkerExecutor>[0]["loader"];

export function wrap(code: string): string {
  return wrapScript(normalizeCode(code));
}

// The real parts behind the code tool: an isolated Dynamic Worker with no network access for each script.
export function codeParts(loader: unknown, allow: Allow): CodeParts {
  return {
    allow,
    execute(code, fns) {
      const executor = new DynamicWorkerExecutor({ loader: loader as Loader, timeout: CODE.timeoutMs });
      return executor.execute(wrap(code), [{ name: "codemode", fns }]);
    },
    types: (tools) => generateTypesFromJsonSchema(tools as Parameters<typeof generateTypesFromJsonSchema>[0]),
    shape(value, maxChars) {
      const shaped = truncateResult(value, { maxChars });
      if (typeof shaped === "string") return shaped;
      return JSON.stringify(shaped) ?? "undefined";
    },
  };
}
