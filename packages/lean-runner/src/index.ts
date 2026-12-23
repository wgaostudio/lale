import { spawn } from 'node:child_process';
import { writeFile, unlink, mkdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir, totalmem } from 'node:os';
import { randomUUID } from 'node:crypto';
export {
  parseObligation,
  fillObligation,
  sameObligation,
  containsObligation,
  declarationsForPrompt,
  equivalenceObligation,
  fillEquivalence,
} from './obligation.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface LeanDiagnostic {
  kind: 'error' | 'warning' | 'info';
  message: string;
  line?: number;
  column?: number;
}

export interface TrustViolation {
  name: string;
}

/** A name the compiled statement uses, and the library module it is from: null if this file declares it. */
export interface LeanConstant {
  name: string;
  module: string | null;
}

export interface LeanCheckResult {
  status: 'ok' | 'error' | 'timeout' | 'blocked';
  diagnostics: LeanDiagnostic[];
  trustViolations: TrustViolation[];
  elapsedMs: number;
  stdout: string;
  stderr: string;
  certificate?: { declarationName: string; normalizedGoalTerm: string; axioms: string[]; constants?: LeanConstant[] };
}

export interface LeanRunnerConfig {
  projectDir: string;
  wallClockCapMs?: number;
  memoryCap?: string;
  outputCapBytes?: number;
  command?: string;
  commandArgs?: string[];
}

export interface LeanCheckOptions {
  allowTrustViolations?: string[];
  declarationName?: string;
  /**
   * Overrides the runner's wall-clock cap for this check. A many-file agent
   * workspace takes longer to elaborate than a single obligation does.
   */
  wallClockCapMs?: number;
}

// ---------------------------------------------------------------------------
// Trust policy — static scan before execution
// ---------------------------------------------------------------------------

const TRUST_PATTERNS: Array<{ name: string; pattern: RegExp }> = [
  { name: 'sorry', pattern: /\bsorry\b/ },
  { name: 'admit', pattern: /\badmit\b/ },
  { name: 'unsafe', pattern: /\bunsafe\b/ },
  { name: '#eval', pattern: /#eval\b/ },
  { name: 'native_decide', pattern: /\bnative_decide\b/ },
  { name: 'IO', pattern: /\bIO\b/ },
  { name: 'custom-axiom', pattern: /\baxiom\b/ },
  { name: 'opaque', pattern: /\bopaque\b/ },
  {
    // Anything that can run at elaboration time, reach outside the kernel, or
    // name the kernel's own escape hatches.
    name: 'metaprogramming',
    pattern: new RegExp(
      '\\b(?:'
      + ['run_tac', 'run_elab', 'run_cmd', 'elab', 'elab_rules', 'macro', 'macro_rules',
         'syntax', 'initialize', 'builtin_initialize', 'implemented_by', 'extern', 'Lean',
         'eval_expr', 'ofReduceBool', 'ofReduceNat', 'sorryAx'].join('|')
      + ')\\b',
    ),
  },
  // `#` covers every `#command`, including ones Lean has not shipped yet.
  { name: 'commands', pattern: /#|\b(?:set_option|attribute)\b/ },
  // `«...»` can spell a name the plain-identifier rules above would reject.
  { name: 'quoted-identifiers', pattern: /[«»]/ },
];

/** Only Lean's own libraries and Mathlib. Anything else is unvetted source. */
const APPROVED_IMPORT = /^(?:Mathlib|Std|Init)(?:\.[A-Za-z0-9_]+)*$/;

export function scanTrustViolations(source: string): TrustViolation[] {
  const codeOnlySource = stripLeanCommentsAndStrings(source);
  return TRUST_PATTERNS
    .filter(({ pattern }) => pattern.test(codeOnlySource))
    .map(({ name }) => ({ name }));
}

export function stripLeanCommentsAndStrings(source: string): string {
  let result = '';
  let index = 0;
  let blockCommentDepth = 0;

  while (index < source.length) {
    const current = source[index] ?? '';
    const next = source[index + 1] ?? '';

    if (blockCommentDepth > 0) {
      if (current === '/' && next === '-') {
        blockCommentDepth += 1;
        result += '  ';
        index += 2;
        continue;
      }
      if (current === '-' && next === '/') {
        blockCommentDepth -= 1;
        result += '  ';
        index += 2;
        continue;
      }
      result += current === '\n' ? '\n' : ' ';
      index += 1;
      continue;
    }

    if (current === '-' && next === '-') {
      result += '  ';
      index += 2;
      while (index < source.length && source[index] !== '\n') {
        result += ' ';
        index += 1;
      }
      continue;
    }

    if (current === '/' && next === '-') {
      blockCommentDepth = 1;
      result += '  ';
      index += 2;
      continue;
    }

    if (current === '"') {
      let closed = false;
      result += ' ';
      index += 1;
      while (index < source.length) {
        const ch = source[index] ?? '';
        if (ch === '\\') {
          result += ' ';
          if (index + 1 < source.length) result += source[index + 1] === '\n' ? '\n' : ' ';
          index += 2;
          continue;
        }
        result += ch === '\n' ? '\n' : ' ';
        index += 1;
        if (ch === '"') { closed = true; break; }
      }
      if (!closed) throw new Error('Unterminated Lean string');
      continue;
    }

    result += current;
    index += 1;
  }

  if (blockCommentDepth > 0) throw new Error('Unterminated Lean comment');
  return result;
}

// ---------------------------------------------------------------------------
// Diagnostic parser
// ---------------------------------------------------------------------------

// Preserve multiline goals and Windows paths. Never infer success from output alone.
// A Lean name: `.`-joined components, each starting with a Unicode letter or
// `_`. Admitting no quote or backslash is a security property, not a style
// choice — the name is interpolated into harness-owned Lean source below.
const LEAN_NAME_PART = String.raw`[\p{L}_][\p{L}\p{N}_']*`;
const LEAN_DECLARATION_NAME = new RegExp(`^${LEAN_NAME_PART}(?:\\.${LEAN_NAME_PART})*$`, 'u');

export function isLeanDeclarationName(name: string): boolean {
  return name.length <= 200 && LEAN_DECLARATION_NAME.test(name);
}

const LEAN_SIMPLE_NAME = new RegExp(`^${LEAN_NAME_PART}$`, 'u');

/**
 * An unqualified name — no dots. Theorem names stay atomic because the
 * obligation parser matches a single identifier after `theorem`, so a namespaced
 * one would fail to parse later instead of being rejected here.
 */
export function isLeanSimpleName(name: string): boolean {
  return name.length <= 200 && LEAN_SIMPLE_NAME.test(name);
}

// elan's installer only appends to the shell profile, so a desktop started
// from a shell that predates provisioning — or from a GUI launcher — inherits a
// PATH without it and every check dies with `spawn lake ENOENT`. The health
// probe and the provisioner both resolve it this way; the runner must match, or
// the UI reports Lean as available while every run fails.
const ELAN_BIN_DIR = join(homedir(), '.elan', 'bin');

// `import Mathlib` — which the formalizer prompt tells the model to use when
// unsure — needs more than 4 GB to elaborate: measured around 6 GB against
// Mathlib v4.33.1, where 4 GB aborts with `lean::memory_exception`. `-M` is a
// ceiling rather than an allocation, but stay under half of RAM so a smaller
// machine gets a clean Lean error instead of swapping.
function defaultMemoryCapKb(): string {
  const halfRamKb = Math.floor(totalmem() / 2 / 1024);
  return String(Math.max(4 * 1024 * 1024, Math.min(8 * 1024 * 1024, halfRamKb)));
}

function leanSpawnEnv(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/API_KEY|TOKEN|SECRET|PASSWORD/i.test(key)),
  );
  const parts = (env['PATH'] ?? '').split(':').filter(Boolean);
  if (!parts.includes(ELAN_BIN_DIR)) parts.unshift(ELAN_BIN_DIR);
  env['PATH'] = parts.join(':');
  return env;
}

// `<path>:<line>:<col>: <kind>: <message>`. The leading `.*?` is lazy so a
// Windows drive letter does not eat the line number.
// Lean 4.33 tags some messages with a code: `error(lean.synthInstanceFailed): ...`.
const DIAGNOSTIC_LINE = /^.*?:(\d+):(\d+): (error|warning|info)(?:\([^)\s]*\))?: ?(.*)$/;

export function parseDiagnostics(output: string): LeanDiagnostic[] {
  const diagnostics: LeanDiagnostic[] = [];

  for (const line of output.split(/\r?\n/)) {
    const match = DIAGNOSTIC_LINE.exec(line);
    if (match) {
      diagnostics.push({
        kind: match[3] as LeanDiagnostic['kind'],
        message: match[4] ?? '',
        line: Number(match[1]),
        column: Number(match[2]),
      });
      continue;
    }

    // A goal state spans many lines and only the first carries a location, so
    // unlabelled text belongs to the diagnostic above it.
    const previous = diagnostics[diagnostics.length - 1];
    if (line.trim() && previous) previous.message += `\n${line}`;
  }

  return diagnostics;
}

/**
 * Calls `onTimeout` after `capMs` of time the computer was awake. A closed
 * laptop suspends Lean along with everything else, but a plain timer counts
 * the sleep: one closed for ten minutes failed the check of a finished proof,
 * and lale set about paying for it again. A tick that comes back much later
 * than asked was slept through, and counts only for what was asked.
 */
export function awakeTimeout(capMs: number, onTimeout: () => void, now: () => number = () => performance.now()): () => void {
  const LATE_MS = 5_000;
  let remaining = capMs;
  let timer: NodeJS.Timeout;
  const tick = (): void => {
    const step = Math.min(1_000, remaining);
    const from = now();
    timer = setTimeout(() => {
      const passed = now() - from;
      remaining -= passed > step + LATE_MS ? step : Math.max(step, passed);
      if (remaining <= 0) onTimeout();
      else tick();
    }, step);
  };
  tick();
  return () => clearTimeout(timer);
}

/** Prefix of every message for a check that never reached Lean. Callers match on it. */
export const LEAN_UNAVAILABLE = 'Lean could not run';
const OUTPUT_LIMIT_MESSAGE = 'Lean output limit exceeded';

export class LeanRunner {
  private readonly wallClockCapMs: number;
  private readonly outputCapBytes: number;

  constructor(private readonly config: LeanRunnerConfig) {
    this.wallClockCapMs = config.wallClockCapMs ?? 60_000;
    this.outputCapBytes = config.outputCapBytes ?? 1_000_000;
    // Interpolated into an argv entry below, so it admits digits and nothing else.
    if (config.memoryCap && !/^\d+$/.test(config.memoryCap)) throw new Error('Invalid memory cap');
  }

  /**
   * Checks one piece of Lean source, and is the only place untrusted source
   * reaches a toolchain. Three gates stand in front of that, in order: the
   * static trust scan, the import allowlist, and — once Lean has run — the
   * kernel certificate, which is what turns "Lean exited 0" into "Lean proved
   * this goal from these axioms". Every one of them fails closed.
   */
  async check(source: string, options: LeanCheckOptions = {}): Promise<LeanCheckResult> {
    const violations = this.scanSource(source, options.allowTrustViolations ?? []);
    if (typeof violations === 'string') return blockedResult(violations);
    if (violations.length > 0) {
      return {
        ...blockedResult(`Trust policy violation: ${violations.map((v) => v.name).join(', ')}`),
        trustViolations: violations,
      };
    }

    const name = options.declarationName;
    if (name !== undefined && !isLeanDeclarationName(name)) {
      return blockedResult('Invalid declaration name');
    }

    const nonce = randomUUID();
    const marker = `LALE_CERT_${nonce}:`;
    const checksDir = join(this.config.projectDir, 'Checks');
    const tmpFile = join(checksDir, `check_${nonce}.lean`);
    const certFile = join(checksDir, `cert_${nonce}.json`);

    try {
      await mkdir(checksDir, { recursive: true });
      // The probe is harness-owned and appended only after the scan above, so
      // it cannot be what smuggles something past it.
      const probe = name === undefined ? '' : certificateProbe(name, nonce, certFile);
      const preamble = name === undefined ? '' : 'import Lean\n';
      await writeFile(tmpFile, `${preamble}${source}\n${probe}`, 'utf8');

      const ran = await this.runLean(tmpFile, options.wallClockCapMs);
      const { unlocated, ...result } = ran as LeanCheckResult & { unlocated?: boolean };
      if (unlocated) {
        // Lean failed without saying where. If a trivial file fails too, Lean
        // itself is broken and the run should stop; otherwise the source is at
        // fault, and its author (often the prover) gets the full output.
        const canary = await this.environmentWorks();
        if (!canary.ok) {
          return blockedResult(`${LEAN_UNAVAILABLE}: a file with no imports fails too, so the Lean install is broken; `
            + `reprovision it. ${canary.output || result.diagnostics.at(-1)?.message || ''}`);
        }
        return withoutCertificate(result, marker);
      }
      if (name === undefined || result.status !== 'ok') return withoutCertificate(result, marker);
      return applyCertificate(result, marker, await readCertificate(certFile), name, options.allowTrustViolations ?? []);
    } catch (error) {
      return blockedResult(`Lean harness error: ${String(error)}`);
    } finally {
      await unlink(tmpFile).catch(() => undefined);
      await unlink(certFile).catch(() => undefined);
    }
  }

  /**
   * The trust scan, plus the import allowlist. Returns the violations found, or
   * a message when the source could not be scanned at all — an unterminated
   * comment or string means the scanner cannot say what is code, so nothing is
   * assumed to be safe.
   */
  private scanSource(source: string, allowed: string[]): TrustViolation[] | string {
    try {
      const violations = scanTrustViolations(source).filter((v) => !allowed.includes(v.name));

      const code = stripLeanCommentsAndStrings(source);
      for (const match of code.matchAll(/^\s*import\s+(.+)$/gm)) {
        for (const module of match[1]!.trim().split(/\s+/)) {
          if (!APPROVED_IMPORT.test(module)) {
            violations.push({ name: `unapproved-import:${module}` });
          }
        }
      }

      return violations;
    } catch (error) {
      return String(error);
    }
  }

  private runLean(filePath: string, capOverrideMs?: number): Promise<LeanCheckResult> {
    const startMs = Date.now();
    const wallClockCapMs = capOverrideMs !== undefined && Number.isSafeInteger(capOverrideMs) && capOverrideMs > 0
      ? capOverrideMs
      : this.wallClockCapMs;
    const memoryKb = Number(this.config.memoryCap ?? defaultMemoryCapKb());
    const memoryMb = Math.max(1, Math.floor(memoryKb / 1024));
    const args = [
      ...(this.config.commandArgs ?? ['env', 'lean']),
      `-M${memoryMb}`,
      '-DautoImplicit=false',
      '-DmaxHeartbeats=400000',
      filePath,
    ];

    return new Promise((resolve) => {
      const child = spawn(this.config.command ?? 'lake', args, {
        cwd: this.config.projectDir,
        stdio: ['ignore', 'pipe', 'pipe'],
        // Its own process group, so `kill` below takes the grandchildren too.
        detached: process.platform !== 'win32',
        env: leanSpawnEnv(),
      });

      let stdout = '';
      let stderr = '';
      let bytes = 0;
      let timedOut = false;
      let outputExceeded = false;
      let spawnError: Error | undefined;
      let unlocated = false;

      const kill = (): void => {
        if (child.pid && process.platform !== 'win32') {
          try {
            process.kill(-child.pid, 'SIGKILL');
            return;
          } catch {
            // Group already gone; fall through to the direct kill.
          }
        }
        child.kill('SIGKILL');
      };

      // Output is truncated at the cap rather than dropped, so whatever Lean
      // managed to say before overrunning is still available to diagnose it.
      const append = (chunk: Buffer, stream: 'stdout' | 'stderr'): void => {
        const remaining = Math.max(0, this.outputCapBytes - bytes);
        bytes += chunk.length;
        const text = chunk.subarray(0, remaining).toString();
        if (stream === 'stdout') stdout += text;
        else stderr += text;
        if (bytes > this.outputCapBytes) {
          outputExceeded = true;
          kill();
        }
      };

      child.stdout.on('data', (chunk: Buffer) => append(chunk, 'stdout'));
      child.stderr.on('data', (chunk: Buffer) => append(chunk, 'stderr'));

      const stopTimer = awakeTimeout(wallClockCapMs, () => {
        timedOut = true;
        kill();
      });

      child.on('error', (error) => { spawnError = error; });

      child.on('close', (code, signal) => {
        stopTimer();
        const diagnostics = parseDiagnostics(`${stdout}\n${stderr}`);
        let status: LeanCheckResult['status'] = 'ok';

        if (timedOut) {
          status = 'timeout';
          diagnostics.push({
            kind: 'error',
            message: `Lean timed out after ${wallClockCapMs}ms`,
          });
        } else if (spawnError) {
          // The toolchain could not be run at all. That is an environment
          // fault, not a flaw in the checked source, so it is `blocked`:
          // callers stop the run instead of asking the model to try again.
          status = 'blocked';
          diagnostics.push({
            kind: 'error',
            message:
              `${LEAN_UNAVAILABLE}: failed to spawn Lean (${spawnError.message}). Check that Lean is provisioned `
              + `and that ${ELAN_BIN_DIR} is readable.`,
          });
        } else if (!outputExceeded && signal === null && code !== 0 && diagnostics.length === 0) {
          // Nonzero, and nothing tied to a line of the file. Either Lean never
          // checked it (a broken `lake` workspace, a corrupt Mathlib checkout)
          // or it rejected the file in a way it reports without a position (an
          // import that does not exist). `check` tells the two apart; here it
          // is an error carrying all the output either way.
          status = 'error';
          unlocated = true;
          diagnostics.push({
            kind: 'error',
            message: `Lean exited with code ${code} without a diagnostic tied to a line of the file. Output: `
              + `${`${stdout.trim()}\n${stderr.trim()}`.trim().slice(-2000) || '(none)'}`,
          });
        } else if (outputExceeded || signal !== null || code !== 0) {
          status = 'error';
          diagnostics.push({
            kind: 'error',
            message: outputExceeded
              ? OUTPUT_LIMIT_MESSAGE
              : `Lean exited with code ${code}, signal ${signal ?? 'none'}: ${stderr.slice(0, 2000)}`,
          });
        } else if (diagnostics.some((d) => d.kind === 'error')) {
          status = 'error';
        }

        resolve({
          status,
          diagnostics,
          trustViolations: [],
          elapsedMs: Date.now() - startMs,
          stdout,
          stderr,
          ...(unlocated ? { unlocated: true } : {}),
        });
      });
    });
  }

  private canaryOkUntil = 0;

  /**
   * Can this toolchain check a trivial file with no imports? Used only after
   * a failure Lean did not tie to a line, to tell a broken environment from a
   * file Lean rejected. A pass is remembered for a few minutes; a failure is
   * not, so a repaired install is noticed at once.
   */
  private async environmentWorks(): Promise<{ ok: boolean; output: string }> {
    if (Date.now() < this.canaryOkUntil) return { ok: true, output: '' };
    const file = join(this.config.projectDir, 'Checks', `canary_${randomUUID()}.lean`);
    try {
      await mkdir(join(this.config.projectDir, 'Checks'), { recursive: true });
      await writeFile(file, 'example : True := trivial\n', 'utf8');
      const result = await this.runLean(file);
      const ok = result.status === 'ok';
      if (ok) this.canaryOkUntil = Date.now() + 5 * 60_000;
      return { ok, output: `${result.stdout.trim()}\n${result.stderr.trim()}`.trim().slice(-2000) };
    } finally {
      await unlink(file).catch(() => undefined);
    }
  }
}

// ---------------------------------------------------------------------------
// Kernel certificate
//
// Lean exiting 0 says the file elaborated. It does not say which declaration
// was produced, what goal it has, or what it leans on — a proof can elaborate
// cleanly and still rest on an axiom the author never sanctioned. The probe asks
// the kernel those questions directly, and the answer is what callers compare
// against the goal they froze.
// ---------------------------------------------------------------------------

const TRUSTED_AXIOMS = ['propext', 'Classical.choice', 'Quot.sound'];

// The goal is printed on one line. At Lean's default width of 120 a nested
// statement is mostly indentation: a research lemma's goal came to 2.8 MB at
// width 120 and 0.48 MB flat, the same text without the whitespace, and the
// former overran the output cap, so a statement Lean accepted was reported as
// an error. Changing the printing changes every goal string, so proofs cached
// under the old format miss rather than match.
//
// Binder names are erased before printing. They are not part of what a
// proposition says (bound variables are de Bruijn indices; binder info, which
// is, is kept), and an anonymous instance binder such as `[Field K]` is named
// after the module being checked, `Checks.check_<nonce>`. Every check is a new
// file, so with names kept the same statement checked twice never had the same
// goal, and a complete proof of a step was refused as a different theorem.
//
// A side proof inside a statement (`⟨i, by omega⟩`) is stored as a lemma of its
// own, `<theorem>._proof_1`, and Lean reuses an earlier theorem's lemma when it
// proves the same thing. So the name depends on which declarations come first,
// and a complete proof of a step was refused because the step before it had the
// same side proof. Such a lemma is printed as the proposition it proves: Lean
// holds any two proofs of one proposition equal, so nothing that could tell two
// statements apart is lost. This is done only for theorems, never definitions,
// whose value is part of the statement.
//
// The payload goes to a file, not to Lean's output: a research step's goal can
// run past the 1 MB output cap even flat, and the cap exists to stop runaway
// diagnostics, not to bound how large a statement may be. Only the probe can
// write it: the trust scan refuses `IO`, `run_cmd` and `Lean` in checked
// source, so nothing the source does can produce or alter the file.
const FLAT_WIDTH = 1_000_000_000;
const CERTIFICATE_CAP_BYTES = 64 * 1024 * 1024;

async function readCertificate(path: string): Promise<string | null> {
  try {
    const { size } = await stat(path);
    if (size > CERTIFICATE_CAP_BYTES) return null;
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

function certificateProbe(declarationName: string, nonce: string, certPath: string): string {
  if (/["\\\n]/.test(certPath)) throw new Error('Certificate path cannot be written into Lean source');
  // Namespaced names must be rebuilt component by component: `mkSimple` on a
  // dotted string yields one atom containing a dot, which no constant has.
  // `isLeanDeclarationName` admits no quote or backslash, so each component is
  // safe to interpolate into the string literals here.
  const components = declarationName.split('.').map((part) => `"${part}"`).join(', ');
  return `
run_cmd do
  let declName := [${components}].foldl Lean.Name.mkStr Lean.Name.anonymous
  let info ← Lean.getConstInfo declName
  let axioms ← Lean.collectAxioms declName
  let env ← Lean.getEnv
  let sideProof? (e : Lean.Expr) : Option Lean.Expr := do
    let .const (.str _ last) us := e | none
    guard (last.startsWith "_proof_")
    let .thmInfo side ← env.find? e.constName! | none
    return .app (.const \`lale.proofOf []) (side.type.instantiateLevelParams side.levelParams us)
  let goal ← Lean.Elab.Command.liftCoreM <| Lean.Core.transform info.type
    (pre := fun e => pure <| match sideProof? e with | some e' => .visit e' | none => .continue)
    (post := fun e => pure <| .done <|
    match e with
    | .forallE _ t b bi => .forallE .anonymous t b bi
    | .lam _ t b bi => .lam .anonymous t b bi
    | .letE _ t v b nd => .letE .anonymous t v b nd
    | e => e)
  -- What the statement is made of. A definition's meaning is in its body, and
  -- in the helpers declared beside it; a theorem's is in its type alone.
  let parts (i : Lean.ConstantInfo) : List Lean.Name :=
    i.type.getUsedConstants.toList ++ match i with
      | .defnInfo d => d.value.getUsedConstants.toList
      | .inductInfo d => d.ctors
      | _ => []
  let isDefinition := match info with | .defnInfo _ | .inductInfo _ => true | _ => false
  let mut queue := if isDefinition then parts info else info.type.getUsedConstants.toList
  let mut seen : Lean.NameSet := {}
  let mut constants : Array Lean.Json := #[]
  while !queue.isEmpty do
    let name := queue.head!
    queue := queue.tail!
    if seen.contains name then continue
    seen := seen.insert name
    let home := (env.getModuleIdxFor? name).bind fun i => env.header.moduleNames[i.toNat]?
    constants := constants.push <| Lean.Json.mkObj [
      ("name", Lean.Json.str name.toString),
      ("module", match home with | some m => Lean.Json.str m.toString | none => Lean.Json.null)]
    if isDefinition && home.isNone then
      if let some i := env.find? name then queue := parts i ++ queue
  let payload := Lean.Json.mkObj [
    ("constants", Lean.Json.arr constants),
    ("goal", Lean.Json.str ((repr goal).pretty ${FLAT_WIDTH})),
    ("axioms", Lean.toJson (axioms.toList.map Lean.Name.toString))]
  IO.FS.writeFile ${JSON.stringify(certPath)} payload.compress
  Lean.logInfo "LALE_CERT_${nonce}:file"
`;
}

function applyCertificate(
  result: LeanCheckResult,
  marker: string,
  certificateText: string | null,
  declarationName: string,
  allowTrustViolations: string[],
): LeanCheckResult {
  if (certificateText === null || !result.stdout.includes(marker)) {
    // Lean succeeded but the declaration is not there under that name, so there
    // is nothing to attest. Never treat that as a pass.
    return { ...result, status: 'blocked', diagnostics: [certificateError('Missing')] };
  }

  let payload: { goal: string; axioms: string[]; constants?: unknown };
  try {
    payload = JSON.parse(certificateText) as typeof payload;
    if (
      typeof payload.goal !== 'string'
      || !Array.isArray(payload.axioms)
      || payload.axioms.some((axiom) => typeof axiom !== 'string')
    ) {
      throw new Error('Invalid certificate');
    }
  } catch {
    return { ...result, status: 'blocked', diagnostics: [certificateError('Invalid')] };
  }

  // `sorryAx` is admissible only where the caller asked for `sorry` — a frozen
  // statement header is supposed to carry one until the proposer fills it.
  const allowed = new Set(
    allowTrustViolations.includes('sorry') ? [...TRUSTED_AXIOMS, 'sorryAx'] : TRUSTED_AXIOMS,
  );
  const untrusted = payload.axioms.filter((axiom) => !allowed.has(axiom));
  if (untrusted.length > 0) {
    return {
      ...result,
      status: 'blocked',
      trustViolations: untrusted.map((name) => ({ name })),
      diagnostics: [
        { kind: 'error', message: `Untrusted proof axioms: ${untrusted.join(', ')}` },
      ],
    };
  }

  return {
    ...result,
    certificate: {
      declarationName,
      normalizedGoalTerm: payload.goal,
      axioms: payload.axioms,
      ...(Array.isArray(payload.constants) ? { constants: payload.constants.filter(isLeanConstant) } : {}),
    },
    // The marker is harness plumbing, not something a caller should see.
    diagnostics: result.diagnostics.filter((d) => !d.message.includes(marker)),
  };
}

/**
 * A failed check still ran the probe, so its output can carry the certificate
 * line, glued by the diagnostic parser onto whatever message preceded it. That
 * line is harness plumbing and can be as large as the statement's goal term;
 * callers feed diagnostics back to a model, so it must not reach them.
 */
function withoutCertificate(result: LeanCheckResult, marker: string): LeanCheckResult {
  const printed = result.stdout.includes(marker);
  if (!printed && !result.diagnostics.some((d) => d.message.includes(marker))) return result;
  const diagnostics: LeanDiagnostic[] = [];
  for (const diagnostic of result.diagnostics) {
    const at = diagnostic.message.indexOf(marker);
    if (at >= 0) {
      const message = diagnostic.message.slice(0, at).trimEnd();
      if (message) diagnostics.push({ ...diagnostic, message });
    } else if (printed && diagnostic.message === OUTPUT_LIMIT_MESSAGE) {
      diagnostics.push({
        ...diagnostic,
        message: `${OUTPUT_LIMIT_MESSAGE} while printing the kernel certificate: the elaborated statement is too large to read back.`,
      });
    } else {
      diagnostics.push(diagnostic);
    }
  }
  const stdout = result.stdout.split('\n').filter((line) => !line.includes(marker)).join('\n');
  return { ...result, diagnostics, stdout };
}

function isLeanConstant(value: unknown): value is LeanConstant {
  const c = value as LeanConstant | null;
  return typeof c?.name === 'string' && (c.module === null || typeof c.module === 'string');
}

function certificateError(kind: 'Missing' | 'Invalid'): LeanDiagnostic {
  return { kind: 'error', message: `${kind} kernel declaration certificate` };
}

function blockedResult(message: string): LeanCheckResult {
  return {
    status: 'blocked',
    diagnostics: [{ kind: 'error', message }],
    trustViolations: [],
    elapsedMs: 0,
    stdout: '',
    stderr: '',
  };
}
