import { DynamicWorkerExecutor, generateTypesFromJsonSchema, truncateResult } from "@cloudflare/codemode";
import { CODE, type CodeParts } from "./tools";

type Allow = CodeParts["allow"];

type Loader = ConstructorParameters<typeof DynamicWorkerExecutor>[0]["loader"];

// The real parts behind the code tool: an isolated Dynamic Worker with no network access for each script.
export function codeParts(loader: unknown, allow: Allow): CodeParts {
  return {
    allow,
    execute(code, fns) {
      const executor = new DynamicWorkerExecutor({ loader: loader as Loader, timeout: CODE.timeoutMs });
      return executor.execute(code, [{ name: "codemode", fns }]);
    },
    types: (tools) => generateTypesFromJsonSchema(tools as Parameters<typeof generateTypesFromJsonSchema>[0]),
    shape(value, maxChars) {
      const shaped = truncateResult(value, { maxChars });
      if (typeof shaped === "string") return shaped;
      const pretty = JSON.stringify(shaped, null, 2) ?? "undefined";
      return pretty.length <= maxChars ? pretty : JSON.stringify(shaped) ?? "undefined";
    },
  };
}
