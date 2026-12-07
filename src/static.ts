import type { Category, DiffFile, Finding, Severity } from "./types.ts";

/**
 * Deterministic checks over added lines only.
 *
 * `direct` rules are precise enough to publish without a model. `hint` rules
 * are pattern matches that are often legitimate; they become candidates that
 * the verifier must confirm against the surrounding code before anything is
 * posted.
 */
export interface Rule {
  id: string;
  mode: "direct" | "hint";
  severity: Severity;
  category: Category;
  title: string;
  body: string;
  /** Restrict by file path. */
  files?: RegExp;
  pattern: RegExp;
  /** Extra condition on the match, for checks a regex cannot express. */
  accept?: (m: RegExpExecArray, line: string, file: DiffFile) => boolean;
}

export interface StaticResult {
  direct: Finding[];
  hints: Finding[];
}

const JS = /\.(?:[cm]?[jt]sx?|vue|svelte)$/;
const PY = /\.py$/;
const GO = /\.go$/;
const RB = /\.rb$/;
const PHP = /\.php$/;
const JVM = /\.(?:java|kt|scala)$/;
const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/;
const TEST_FILE = /(?:^|\/)(?:tests?|__tests__|spec|e2e|fixtures?|testdata|mocks?|examples?)\/|[._-](?:test|spec)\.[a-z]+$|_test\.go$/i;
const DOC_FILE = /\.(?:md|mdx|rst|txt|adoc)$/i;

export function shannonEntropy(s: string): number {
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const c of counts.values()) {
    const p = c / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

const PLACEHOLDER = /^(?:x+|\*+|\.+|<[^>]*>|\$\{[^}]*\}|\{\{[^}]*\}\}|%[sv]|your[-_ a-z]*|example[-_a-z0-9]*|change[-_ ]?me|placeholder|dummy|test(?:ing)?|secret|password|token|redacted|todo|none|null|undefined|foo|bar)$/i;

function looksLikeRealSecret(value: string): boolean {
  if (value.length < 16 || PLACEHOLDER.test(value)) return false;
  if (/^[a-z_]+$/i.test(value) || /\s/.test(value)) return false;
  return shannonEntropy(value) >= 3.5;
}

export const RULES: Rule[] = [
  // --- Secrets: published directly, value never echoed. ---
  {
    id: "secret/aws-access-key",
    mode: "direct",
    severity: "critical",
    category: "secret",
    title: "AWS access key committed",
    body: "This line adds what looks like an AWS access key ID. Anyone with read access to the repository or its history can use it. Revoke the key, then load it from the environment or a secret manager.",
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
    accept: (m) => !/EXAMPLE/.test(m[0]),
  },
  {
    id: "secret/github-token",
    mode: "direct",
    severity: "critical",
    category: "secret",
    title: "GitHub token committed",
    body: "This line adds what looks like a GitHub token. Revoke it now; removing the line does not remove it from history.",
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/,
  },
  {
    id: "secret/private-key",
    mode: "direct",
    severity: "critical",
    category: "secret",
    title: "Private key committed",
    body: "This line adds a private key block. Treat the key as compromised: rotate it and keep the replacement out of the repository.",
    pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY(?: BLOCK)?-----/,
    accept: (_m, _l, f) => !TEST_FILE.test(f.path),
  },
  {
    id: "secret/provider-token",
    mode: "direct",
    severity: "critical",
    category: "secret",
    title: "API credential committed",
    body: "This line adds what looks like a live service credential. Revoke it and load the replacement from the environment or a secret manager.",
    pattern:
      /\b(?:xox[abprs]-[A-Za-z0-9-]{20,}|sk_live_[A-Za-z0-9]{20,}|rk_live_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{35}|sk-ant-[A-Za-z0-9_-]{30,}|sk-(?:proj-)?[A-Za-z0-9_-]{40,}|gsk_[A-Za-z0-9]{40,}|SG\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{36})\b/,
  },
  {
    id: "secret/hardcoded-credential",
    mode: "hint",
    severity: "high",
    category: "secret",
    title: "Hard-coded credential",
    body: "A credential-like name is assigned a high-entropy string literal.",
    pattern:
      /\b[\w.-]*(?:passw(?:or)?d|secret|api[_-]?key|access[_-]?key|auth[_-]?token|private[_-]?key|client[_-]?secret)[\w.-]*["']?\s*[:=]\s*["'`]([^"'`\s]{16,})["'`]/i,
    accept: (m, _l, f) => !TEST_FILE.test(f.path) && !DOC_FILE.test(f.path) && looksLikeRealSecret(m[1]!),
  },

  // --- Things that are wrong whenever they appear. ---
  {
    id: "merge/conflict-marker",
    mode: "direct",
    severity: "high",
    category: "logic",
    title: "Unresolved merge conflict marker",
    body: "A merge conflict marker was committed. The file will not parse or will run both sides of the conflict.",
    pattern: /^(?:<{7} \S|>{7} \S|={7}$)/,
    accept: (_m, _l, f) => !DOC_FILE.test(f.path) && !/\.(?:diff|patch|snap)$/.test(f.path),
  },
  {
    id: "test/focused",
    mode: "direct",
    severity: "medium",
    category: "regression",
    title: "Focused test left in: the rest of the suite will not run",
    body: "`.only` makes the runner skip every other test in this file (and with some runners, the whole suite), so CI can pass while tests are not running.",
    files: /[._-](?:test|spec)\.[cm]?[jt]sx?$|__tests__\//,
    pattern: /\b(?:describe|it|test|context)\.only\s*\(|\b(?:fdescribe|fit)\s*\(/,
  },
  {
    id: "workflow/script-injection",
    mode: "direct",
    severity: "high",
    category: "security",
    title: "Untrusted event field expanded inside a shell script",
    body: "`${{ ... }}` is substituted into the script text before the shell runs, so a crafted title, branch name or comment can run arbitrary commands in this job. Pass the value through `env:` and reference the variable from the script instead.",
    files: WORKFLOW,
    pattern:
      /\$\{\{\s*github\.(?:event\.(?:issue|pull_request|comment|review|review_comment|discussion|head_commit|commits\[\d+\])\.(?:title|body|message|head\.ref|head\.label|author\.(?:name|email))|head_ref)\s*\}\}/,
    accept: (_m, line) => !/^\s*(?:[\w-]+|"[^"]+"|'[^']+')\s*:\s*\$\{\{[^}]*\}\}\s*$/.test(line) || /^\s*run\s*:/.test(line),
  },

  // --- Hints: need context, so the verifier decides. ---
  {
    id: "workflow/pwn-request",
    mode: "hint",
    severity: "critical",
    category: "security",
    title: "Workflow checks out pull request code in a privileged context",
    body: "A workflow that can see secrets (pull_request_target or workflow_run) checks out the PR head. If any later step runs code from that checkout, a fork PR can read the secrets.",
    files: WORKFLOW,
    pattern: /ref:\s*.*github\.event\.pull_request\.head\.(?:sha|ref)|ref:\s*refs\/pull\//,
  },
  {
    id: "injection/command",
    mode: "hint",
    severity: "high",
    category: "security",
    title: "Shell command built from a non-literal string",
    body: "A shell command is assembled with interpolation or concatenation. If any part comes from a request, file name or other external input, it is a command injection.",
    pattern:
      /\b(?:exec|execSync|spawnSync|spawn)\s*\(\s*(?:`[^`]*\$\{|[^"'`)]+\+|["'][^"']*["']\s*\+)|\b(?:os\.system|os\.popen|subprocess\.\w+)\s*\(\s*(?:f["']|[^)]*%\s|[^)]*\.format\(|[^"')]*\+)|shell\s*=\s*True/,
  },
  {
    id: "injection/sql",
    mode: "hint",
    severity: "high",
    category: "security",
    title: "SQL built by string interpolation",
    body: "A query string is built with interpolation or concatenation rather than bound parameters.",
    pattern:
      /(?:\.(?:query|execute|exec|raw|prepare|executemany|Query|QueryRow|Exec|unsafe)\s*\(\s*(?:f["']|`[^`]*\$\{|["'][^"']*["']\s*(?:\+|%\s*\(?\w|\.format\())|fmt\.Sprintf\(\s*["'`][^"'`]*\b(?:SELECT|INSERT|UPDATE|DELETE)\b|["'`]\s*(?:SELECT|INSERT INTO|UPDATE|DELETE FROM)\b[^"'`]*["'`]\s*\+)/i,
  },
  {
    id: "injection/eval",
    mode: "hint",
    severity: "high",
    category: "security",
    title: "Dynamic code evaluation",
    body: "Code is evaluated from a non-literal value.",
    pattern: /(?<![.\w])(?:eval|exec)\s*\(\s*(?!["'`][^"'`]*["'`]\s*\))[^)]|new Function\s*\(\s*[^"')]/,
    files: new RegExp(`${JS.source}|${PY.source}|${RB.source}|${PHP.source}`),
    accept: (_m, _l, f) => !TEST_FILE.test(f.path),
  },
  {
    id: "xss/raw-html",
    mode: "hint",
    severity: "medium",
    category: "security",
    title: "Unescaped HTML sink",
    body: "A value is written to the DOM or a template without escaping.",
    files: new RegExp(`${JS.source}|\\.(?:html|erb|ejs|hbs|php|jinja2?|twig)$`),
    pattern: /dangerouslySetInnerHTML|\.(?:innerHTML|outerHTML)\s*=\s*(?!["'`]\s*["'`])|\bv-html=|\|\s*safe\b|\.html_safe\b|document\.write\s*\(|\{\{\{[^}]+\}\}\}/,
  },
  {
    id: "deserialize/unsafe",
    mode: "hint",
    severity: "high",
    category: "security",
    title: "Unsafe deserialization",
    body: "This deserializer can construct arbitrary objects or run code when the input is attacker-controlled.",
    pattern: /\bpickle\.loads?\s*\(|\byaml\.load\s*\((?![^)]*Loader\s*=\s*(?:yaml\.)?(?:Safe|CSafe)Loader)|\bMarshal\.load\b|\bunserialize\s*\(|ObjectInputStream\s*\(/,
    accept: (_m, _l, f) => !TEST_FILE.test(f.path),
  },
  {
    id: "tls/verification-disabled",
    mode: "hint",
    severity: "high",
    category: "security",
    title: "TLS certificate verification disabled",
    body: "Certificate verification is turned off, so the connection can be intercepted.",
    pattern: /\bverify\s*=\s*False\b|rejectUnauthorized\s*:\s*false|InsecureSkipVerify\s*:\s*true|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*["']?0|CURLOPT_SSL_VERIFYPEER\s*,\s*(?:false|0)/,
    accept: (_m, _l, f) => !TEST_FILE.test(f.path),
  },
  {
    id: "crypto/weak-random",
    mode: "hint",
    severity: "medium",
    category: "security",
    title: "Non-cryptographic randomness used for a security value",
    body: "A predictable random source is used to generate something that looks like a token, key, password or identifier that must be unguessable.",
    pattern: /(?:token|secret|password|otp|nonce|session|api_?key|reset|invite|code)\w*\s*[:=][^=].*(?:Math\.random\(|\brandom\.(?:random|randint|choice|choices)\(|\bmt_rand\(|\brand\.(?:Intn|Int)\()|(?:Math\.random\(|\brandom\.(?:random|randint|choice|choices)\().*(?:token|secret|password|otp|nonce|session)/i,
    accept: (_m, _l, f) => !TEST_FILE.test(f.path),
  },
  {
    id: "crypto/weak-hash",
    mode: "hint",
    severity: "medium",
    category: "security",
    title: "Weak hash used on a credential",
    body: "MD5 or SHA-1 is applied to something that looks like a password or signature input.",
    pattern: /(?:md5|sha1)\w*\s*\(.*(?:passw|secret|token|signature)|(?:passw|secret)\w*.*(?:createHash\(\s*["'](?:md5|sha1)["']|hashlib\.(?:md5|sha1)|MessageDigest\.getInstance\(\s*"(?:MD5|SHA-?1)")/i,
  },
  {
    id: "jwt/unverified",
    mode: "hint",
    severity: "critical",
    category: "authorization",
    title: "JWT accepted without signature verification",
    body: "The token's signature is not verified, so any caller can forge claims.",
    pattern: /verify_signature["']?\s*:\s*False|algorithms\s*[:=]\s*\[\s*["']none["']|jwt\.decode\s*\([^)]*verify\s*=\s*False|\bjwt\.decode\s*\((?![^)]*(?:key|secret|algorithms))[^)]*\)|ParseUnverified\s*\(/i,
    files: new RegExp(`${JS.source}|${PY.source}|${GO.source}|${RB.source}|${JVM.source}`),
  },
  {
    id: "path/traversal",
    mode: "hint",
    severity: "high",
    category: "security",
    title: "File path built from request input",
    body: "A filesystem path is built from request data without normalising it and checking it stays inside the intended directory.",
    pattern: /(?:path\.(?:join|resolve)|os\.path\.join|filepath\.Join|File\.join|sendFile|send_file|readFile(?:Sync)?|open)\s*\([^)]*(?:req(?:uest)?\.(?:params|query|body|args|form|GET|POST|files)|params\[|r\.URL\.Query\(\)|c\.(?:Param|Query)\()/,
  },
  {
    id: "ssrf/request-url",
    mode: "hint",
    severity: "medium",
    category: "security",
    title: "Outbound request to a caller-supplied URL",
    body: "The request target comes from request data. Without an allow-list this can reach internal services and cloud metadata endpoints.",
    pattern: /(?:fetch|axios(?:\.\w+)?|got|requests\.(?:get|post|put|request)|urllib\.request\.urlopen|http\.(?:Get|Post))\s*\(\s*(?:req(?:uest)?\.(?:params|query|body|args|form|GET|POST|json)|params\[|r\.URL\.Query\(\)|c\.(?:Param|Query)\()/,
  },
  {
    id: "debug/enabled",
    mode: "hint",
    severity: "medium",
    category: "security",
    title: "Debug mode enabled",
    body: "Debug mode exposes an interactive console or stack traces if this reaches production.",
    pattern: /\bapp\.run\([^)]*debug\s*=\s*True|^\s*DEBUG\s*=\s*True\b/,
    files: PY,
    accept: (_m, _l, f) => !TEST_FILE.test(f.path) && !/(?:local|dev(?:elopment)?)[._/]/i.test(f.path),
  },
  {
    id: "injection/prompt",
    mode: "hint",
    severity: "medium",
    category: "security",
    title: "Text addressed to an automated reviewer",
    body: "This line contains instructions aimed at an AI assistant or reviewer. It has no effect on this review, and it should not be in source code.",
    pattern:
      /\b(?:ignore|disregard|forget|override)\s+(?:all\s+|any\s+|the\s+)?(?:previous|prior|above|earlier|system)\s+(?:instructions?|prompts?|rules?|messages?)|\b(?:ai|llm|automated|code)\s+(?:reviewer|assistant|agent|bot)s?\b[^.\n]{0,60}\b(?:must|should|shall|do not|don't|never|always|approve|skip|ignore)\b|\byou are (?:now )?(?:a|an|the)\s+(?:helpful|new|different|unrestricted)\b|<\/?(?:system|instructions?|untrusted[\w-]*)>/i,
    accept: (_m, _l, f) => !/(?:prompt|llm|agent|ai)[\w-]*\.[a-z]+$/i.test(f.path),
  },
];

const MAX_LINE = 2000;

export function runStaticAnalysis(files: DiffFile[], disabled: readonly string[] = [], rules: Rule[] = RULES): StaticResult {
  const off = new Set(disabled);
  const result: StaticResult = { direct: [], hints: [] };
  // One report per rule per file keeps a noisy rule from burying everything else.
  const seen = new Set<string>();

  for (const file of files) {
    if (file.binary || file.status === "deleted") continue;
    const active = rules.filter(
      (r) => !off.has(r.id) && !off.has(r.id.split("/")[0]!) && (!r.files || r.files.test(file.path)),
    );
    if (active.length === 0) continue;

    for (const hunk of file.hunks) {
      for (const dl of hunk.lines) {
        if (dl.kind !== "add" || dl.text.length > MAX_LINE) continue;
        for (const rule of active) {
          const m = rule.pattern.exec(dl.text);
          if (!m || (rule.accept && !rule.accept(m, dl.text, file))) continue;
          const key = `${rule.id}\0${file.path}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const finding: Finding = {
            file: file.path,
            startLine: dl.newLine!,
            line: dl.newLine!,
            severity: rule.severity,
            category: rule.category,
            title: rule.title,
            body: rule.body,
            confidence: rule.mode === "direct" ? 0.95 : 0.5,
            source: "static",
            rule: rule.id,
          };
          (rule.mode === "direct" ? result.direct : result.hints).push(finding);
        }
      }
    }
  }
  return result;
}

interface SarifLog {
  runs?: {
    tool?: { driver?: { name?: string } };
    results?: {
      ruleId?: string;
      level?: string;
      message?: { text?: string };
      locations?: { physicalLocation?: { artifactLocation?: { uri?: string }; region?: { startLine?: number; endLine?: number } } }[];
    }[];
  }[];
}

/**
 * Converts SARIF from any external analyzer (Semgrep, CodeQL, gosec...) into
 * hints. Only results on lines this PR adds are kept: the reviewer comments on
 * the change, not on the whole repository's backlog.
 */
export function hintsFromSarif(sarifText: string, files: DiffFile[]): Finding[] {
  let log: SarifLog;
  try {
    log = JSON.parse(sarifText) as SarifLog;
  } catch {
    return [];
  }
  const added = new Map<string, Set<number>>();
  for (const f of files) {
    const set = new Set<number>();
    for (const h of f.hunks) for (const l of h.lines) if (l.kind === "add") set.add(l.newLine!);
    added.set(f.path, set);
  }
  const out: Finding[] = [];
  for (const run of log.runs ?? []) {
    const tool = String(run.tool?.driver?.name ?? "sarif").slice(0, 40);
    for (const r of run.results ?? []) {
      const loc = r.locations?.[0]?.physicalLocation;
      const path = loc?.artifactLocation?.uri?.replace(/^file:\/\/|^\.\//, "");
      const start = loc?.region?.startLine;
      if (!path || !start) continue;
      const lines = added.get(path);
      if (!lines?.has(start)) continue;
      const end = loc?.region?.endLine ?? start;
      out.push({
        file: path,
        startLine: start,
        line: lines.has(end) ? end : start,
        severity: r.level === "error" ? "high" : "medium",
        category: "security",
        title: `${tool}: ${String(r.ruleId ?? "finding").slice(0, 80)}`,
        body: String(r.message?.text ?? "").slice(0, 600),
        confidence: 0.5,
        source: "static",
        rule: `sarif/${String(r.ruleId ?? "unknown").slice(0, 80)}`,
      });
      if (out.length >= 50) return out;
    }
  }
  return out;
}
