import type { DiffFile } from "../src/types.ts";

/**
 * Specific defect hypotheses. Each is a yes/no question about one part of a
 * diff, asked only when a cheap static test says that the part has the code
 * the hypothesis is about. `added` and `removed` are the text of the added and
 * removed lines; `path` is the file path.
 */
export interface Hypothesis {
  key: string;
  applies: (p: { added: string; removed: string; all: string; path: string }) => boolean;
  question: string;
}

const has = (re: RegExp) => (p: { all: string }) => re.test(p.all);

export const HYPOTHESES: Hypothesis[] = [
  { key: "unawaited", applies: has(/\b(async|await|Promise|\.then\(|forEach\(|asyncio|CompletableFuture|go func|goroutine)\b/), question: "Does the added code start an asynchronous operation whose result is not awaited, or whose error is lost, in a way that changes behaviour? Answer no if every such operation is awaited or handled." },
  { key: "race", applies: has(/\b(lock|mutex|synchroni[sz]ed|atomic|transaction|select_for_update|for update|concurrent|thread|goroutine|semaphore|counter|increment|cache)\b/i), question: "Can two concurrent requests or threads make the added code produce a wrong result, such as a check followed by an act, a lost update, or shared state changed without a lock or transaction? Answer no if the code is safe under concurrent use." },
  { key: "nullish", applies: has(/(\?\.|\bnull\b|\bNone\b|\bundefined\b|\bnil\b|Optional|\.get\(|\.find\(|\.first\b|\[0\])/), question: "Does the added code use a value that can be null, None, undefined, nil or missing without a check, on a path that realistic input reaches? Answer no if such values are checked or cannot occur." },
  { key: "boundary", applies: has(/(<=|>=|[^=!<>]<[^<=]|[^=!<>-]>[^>=]|\bslice\(|\bsubstr|\brange\(|\.length\b|\blen\(|\bindex\b|\boffset\b|\blimit\b|\[-?\d+:|:-?\d+\])/), question: "Does the added code have a boundary error: an off-by-one comparison, a wrong slice or index, a negative or zero value that is not handled, or a wrong limit or offset? Answer no if the boundaries are correct." },
  { key: "condition", applies: has(/\b(if|else|unless|when|while|switch|case|\?|&&|\|\||and|or|not)\b/), question: "Does the added code have a wrong condition: an inverted check, a wrong operator, a condition that is always true or always false, or a missing case? Answer no if the conditions are correct." },
  { key: "wrong_name", applies: () => true, question: "Does the added code use the wrong variable, field, key, constant, function or argument, such as a copy-paste mistake, a misspelled name, swapped arguments, or a name that does not exist? Answer no if every name refers to the intended thing." },
  { key: "authz", applies: has(/\b(auth|permission|role|admin|owner|token|session|login|user_id|current_user|scope|acl|policy|access)\w*/i), question: "Does the added code let a caller read or change data without the correct authentication or authorization check, or trust an identity or role that the client supplies? Answer no if access is checked correctly." },
  { key: "injection", applies: has(/\b(query|execute|exec|eval|sql|select|insert|update|delete|shell|command|innerHTML|dangerouslySetInnerHTML|html_safe|raw\(|render|redirect|url|path|open\(|readFile|sanitize|escape)\b/i), question: "Does the added code put untrusted input into a query, command, file path, URL, HTML or template without correct validation or escaping? Answer no if input is validated or escaped." },
  { key: "removed_guard", applies: (p) => /\b(if|assert|raise|throw|return|validate|check|require|ensure|lock|await|catch|except|rescue)\b/.test(p.removed), question: "Does the change remove a check, validation, lock, error handler, await or other safeguard without an equal replacement, so that a case that was handled is no longer handled? Answer no if nothing protective was removed or it was replaced." },
  { key: "error_handling", applies: has(/\b(try|catch|except|rescue|finally|raise|throw|panic|err\b|error|recover|Result|unwrap)\b/), question: "Does the added code handle errors incorrectly: an exception that is swallowed, the wrong exception type, an error path that leaves partial state, or a failure that is reported as success? Answer no if errors are handled correctly." },
  { key: "contract", applies: has(/^\s*(export\s+)?(async\s+)?(def|function|func|fn|public|private|protected|static|class|interface|type)\b/m), question: "Does the change alter a function signature, return value, type, default or data shape in a way that existing callers or implementers shown or implied by the code will not handle? Answer no if callers stay compatible." },
  { key: "api_misuse", applies: () => true, question: "Does the added code call a library, framework or language feature in a way that does not work as the author expects, such as an unsupported argument, a method that does not exist on that type, or wrong semantics? Answer no if the calls are valid." },
  { key: "data_integrity", applies: has(/\b(save|create|update|delete|destroy|insert|commit|persist|migration|schema|column|serialize|deserialize|cache|store|write)\w*/i), question: "Can the added code leave data wrong or inconsistent: a partial write, a stale cache, a duplicate record, a value stored in the wrong form, or schema and code that do not agree? Answer no if data stays consistent." },
  { key: "resource", applies: has(/\b(open|close|connect|disconnect|listener|subscribe|unsubscribe|timer|interval|timeout|stream|buffer|pool|leak|cleanup|dispose|defer|loop|recursion|query)\w*/i), question: "Does the added code leak or exhaust a resource: something opened and not closed, a listener or timer that is not removed, an unbounded loop, load or query, or work repeated needlessly for each item? Answer no if resources are bounded and released." },
  { key: "time_units", applies: has(/\b(date|time|timezone|utc|timestamp|duration|seconds|millis|ms\b|minutes|hours|days|expire|ttl|deadline|now\()\w*/i), question: "Does the added code mix up time zones, units, or date arithmetic, or compare times incorrectly? Answer no if time handling is correct." },
  { key: "types", applies: has(/\b(parseInt|parseFloat|Number\(|int\(|float\(|str\(|String\(|toString|as\s+\w+|cast|isinstance|typeof|instanceof|json|JSON|bool|boolean)\b/), question: "Does the added code treat a value as the wrong type, compare values of different types, or convert a value incorrectly? Answer no if types are handled correctly." },
];

/** The text a hypothesis test looks at, for one part of a file's diff. */
export function partText(part: DiffFile): { added: string; removed: string; all: string; path: string } {
  const lines = part.hunks.flatMap((h) => h.lines);
  const added = lines.filter((l) => l.kind === "add").map((l) => l.text).join("\n");
  const removed = lines.filter((l) => l.kind === "del").map((l) => l.text).join("\n");
  return { added, removed, all: `${added}\n${removed}`, path: part.path };
}
