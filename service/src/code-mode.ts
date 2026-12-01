import { DynamicWorkerExecutor, generateTypesFromJsonSchema, normalizeCode, truncateResult } from "@cloudflare/codemode";
import { CODE, type CodeParts } from "./tools";

type Allow = CodeParts["allow"];

type Loader = ConstructorParameters<typeof DynamicWorkerExecutor>[0]["loader"];

// The agent's function is run inside this one, so whatever it throws becomes an error with a message,
// and whatever it returns is plain data of a bounded size before it leaves the sandbox.
export function wrap(code: string): string {
  return `async () => {
  let value;
  try {
    value = await (${normalizeCode(code)})();
  } catch (e) {
    const said = e && typeof e === "object" && "message" in e ? e.message : e;
    throw new Error(String(said === undefined || said === null || said === "" ? "the script threw without a message" : said).slice(0, 2000));
  }
  let text;
  try {
    text = JSON.stringify(value === undefined ? null : value);
  } catch {
    throw new Error("the script returned something that cannot be sent back, such as a value that refers to itself");
  }
  if (text === undefined) return null;
  if (text.length > 400000) throw new Error("the script returned too much. Return only what you need");
  return JSON.parse(text);
}`;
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
      const pretty = JSON.stringify(shaped, null, 2) ?? "undefined";
      return pretty.length <= maxChars ? pretty : JSON.stringify(shaped) ?? "undefined";
    },
  };
}
