import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { awakeTimeout, declarationsForPrompt, LeanRunner, parseDiagnostics } from '@lale/lean-runner';

// `LeanRunnerConfig.command` / `commandArgs` exist so the toolchain can be
// swapped, which makes the whole harness testable without Lean: a stub binary
// stands in for `lake env lean`, reads the file the runner wrote, and answers
// the way Lean would. What is under test is the harness — the trust gate, the
// certificate contract, the caps — not Lean itself.

interface Stub {
  /** What the stub prints to stdout. `$NONCE` becomes the run's real nonce. */
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  /** Milliseconds to hang before exiting, for the wall-clock cap. */
  hangMs?: number;
  /** Bytes of filler to print, for the output cap. */
  floodBytes?: number;
  /** Fail (exit 1, this stdout, no position) only for files that import something. */
  failImportsWith?: string;
}

function runnerWith(stub: Stub, config: Record<string, unknown> = {}): {
  runner: LeanRunner;
  projectDir: string;
  ran: () => boolean;
} {
  const projectDir = mkdtempSync(join(tmpdir(), 'lale-runner-'));
  const ranMarker = join(projectDir, 'stub-ran');
  const stubPath = join(projectDir, 'stub.cjs');

  writeFileSync(stubPath, `
const fs = require('fs');
fs.writeFileSync(${JSON.stringify(ranMarker)}, '1');
const file = process.argv[process.argv.length - 1];
const source = fs.readFileSync(file, 'utf8');
// The probe the harness appends carries the nonce a real Lean run would echo.
const nonce = (/LALE_CERT_([0-9a-f-]+)/.exec(source) || [])[1] || 'no-nonce';
const stub = ${JSON.stringify(stub)};
if (stub.failImportsWith && /^import /m.test(source)) { process.stdout.write(stub.failImportsWith + '\\n'); process.exit(1); }
if (stub.floodBytes) process.stdout.write('x'.repeat(stub.floodBytes));
// Like the real probe, a certificate goes to the file the probe names, and
// only the marker is printed.
const certPath = (/IO\\.FS\\.writeFile "([^"]+)"/.exec(source) || [])[1];
const marker = 'LALE_CERT_' + nonce + ':';
if (stub.stdout) {
  const lines = String(stub.stdout).split('$NONCE').join(nonce).split('\\n').map((line) => {
    if (!certPath || !line.startsWith(marker)) return line;
    fs.writeFileSync(certPath, line.slice(marker.length));
    return marker + 'file';
  });
  process.stdout.write(lines.join('\\n') + '\\n');
}
if (stub.stderr) process.stderr.write(String(stub.stderr) + '\\n');
if (stub.hangMs) { setTimeout(() => process.exit(stub.exitCode || 0), stub.hangMs); }
else process.exit(stub.exitCode || 0);
`);

  return {
    projectDir,
    ran: () => readdirSync(projectDir).includes('stub-ran'),
    runner: new LeanRunner({
      projectDir,
      command: process.execPath,
      commandArgs: [stubPath],
      wallClockCapMs: 5_000,
      ...config,
    }),
  };
}

const cert = (goal: string, axioms: string[]): string =>
  `LALE_CERT_$NONCE:${JSON.stringify({ goal, axioms })}`;

const THEOREM = 'import Mathlib\ntheorem t : True := by trivial';

test('the trust gate runs before Lean does', async () => {
  for (const source of [
    'import Mathlib\ntheorem t : True := by sorry',
    'import Mathlib\naxiom cheat : False\ntheorem t : True := by trivial',
    'import Evil.Backdoor\ntheorem t : True := by trivial',
  ]) {
    const { runner, ran } = runnerWith({ stdout: cert('True', []) });
    const result = await runner.check(source, { declarationName: 't' });
    assert.equal(result.status, 'blocked', source);
    assert.ok(result.trustViolations.length > 0, source);
    // The point of a static gate is that the untrusted source never executes.
    assert.equal(ran(), false, `stub should not have run for: ${source}`);
  }
});

test('an unapproved import is named in the violation', async () => {
  const { runner } = await Promise.resolve(runnerWith({ stdout: cert('True', []) }));
  const result = await runner.check('import Evil.Backdoor\ntheorem t : True := by trivial', {
    declarationName: 't',
  });
  assert.deepEqual(result.trustViolations, [{ name: 'unapproved-import:Evil.Backdoor' }]);
});

test('a declaration name that is not a Lean name is refused before spawning', async () => {
  const { runner, ran } = runnerWith({ stdout: cert('True', []) });
  const result = await runner.check(THEOREM, { declarationName: 't"; run_cmd unsafeIO' });
  assert.equal(result.status, 'blocked');
  assert.match(result.diagnostics[0]!.message, /Invalid declaration name/);
  assert.equal(ran(), false);
});

test('a clean run returns the kernel certificate and hides the marker line', async () => {
  const { runner, projectDir } = runnerWith({ stdout: cert('∀ (n : Nat), n + 0 = n', ['propext']) });
  const result = await runner.check(THEOREM, { declarationName: 't' });

  assert.equal(result.status, 'ok');
  assert.deepEqual(result.certificate, {
    declarationName: 't',
    normalizedGoalTerm: '∀ (n : Nat), n + 0 = n',
    axioms: ['propext'],
  });
  // The marker is harness plumbing and must not surface as a diagnostic.
  assert.equal(result.diagnostics.some((d) => d.message.includes('LALE_CERT')), false);
  // The scratch file is cleaned up even on success.
  assert.deepEqual(readdirSync(join(projectDir, 'Checks')), []);
});

test('a proof leaning on an axiom outside the trusted three is rejected', async () => {
  const { runner } = runnerWith({ stdout: cert('True', ['propext', 'myBackdoor']) });
  const result = await runner.check(THEOREM, { declarationName: 't' });

  assert.equal(result.status, 'blocked');
  assert.deepEqual(result.trustViolations, [{ name: 'myBackdoor' }]);
  assert.match(result.diagnostics.at(-1)!.message, /Untrusted proof axioms: myBackdoor/);
});

test('sorryAx counts as untrusted unless sorry was explicitly allowed', async () => {
  const withSorry = 'import Mathlib\ntheorem t : True := by sorry';

  const rejecting = runnerWith({ stdout: cert('True', ['sorryAx']) });
  const rejected = await rejecting.runner.check(withSorry, {
    declarationName: 't',
    allowTrustViolations: [],
  });
  assert.equal(rejected.status, 'blocked');

  // Statement formalization deliberately allows it: a frozen header is supposed
  // to carry `sorry` until the proposer fills it.
  const allowing = runnerWith({ stdout: cert('True', ['sorryAx']) });
  const allowed = await allowing.runner.check(withSorry, {
    declarationName: 't',
    allowTrustViolations: ['sorry'],
  });
  assert.equal(allowed.status, 'ok');
  assert.deepEqual(allowed.certificate?.axioms, ['sorryAx']);
});

test('a missing or malformed certificate fails closed, never open', async () => {
  const missing = runnerWith({ stdout: 'no certificate here' });
  const noCert = await missing.runner.check(THEOREM, { declarationName: 't' });
  assert.equal(noCert.status, 'blocked');
  assert.match(noCert.diagnostics.at(-1)!.message, /Missing kernel declaration certificate/);

  const malformed = runnerWith({ stdout: 'LALE_CERT_$NONCE:{not json' });
  const badCert = await malformed.runner.check(THEOREM, { declarationName: 't' });
  assert.equal(badCert.status, 'blocked');
  assert.match(badCert.diagnostics.at(-1)!.message, /Invalid kernel declaration certificate/);

  // Right shape, wrong types.
  const wrongTypes = runnerWith({ stdout: 'LALE_CERT_$NONCE:{"goal":1,"axioms":[]}' });
  const badTypes = await wrongTypes.runner.check(THEOREM, { declarationName: 't' });
  assert.equal(badTypes.status, 'blocked');
});

test('the wall-clock cap kills the process and reports a timeout', async () => {
  const { runner } = runnerWith({ hangMs: 10_000 }, { wallClockCapMs: 300 });
  const result = await runner.check(THEOREM, { declarationName: 't' });

  assert.equal(result.status, 'timeout');
  assert.match(result.diagnostics.at(-1)!.message, /Lean timed out after 300ms/);
});

test('output past the cap stops the run instead of buffering without bound', async () => {
  const { runner } = runnerWith({ floodBytes: 200_000 }, { outputCapBytes: 1_000 });
  const result = await runner.check(THEOREM, { declarationName: 't' });

  assert.equal(result.status, 'error');
  assert.ok(result.stdout.length <= 1_000);
  assert.match(result.diagnostics.at(-1)!.message, /Lean output limit exceeded/);
});

test('a failed check never hands its certificate line to the caller', async () => {
  // The probe runs even when the statement has errors. Its output is glued by
  // the diagnostic parser onto the message before it, and callers quote
  // diagnostics back to a model, so it must be cut off there.
  const { runner } = runnerWith({
    stdout: `check.lean:2:20: error: unknown identifier foo\n${cert('x'.repeat(5_000), ['sorryAx'])}`,
    exitCode: 1,
  });
  const result = await runner.check(THEOREM, { declarationName: 't' });

  assert.equal(result.status, 'error');
  assert.equal(result.diagnostics.some((d) => d.message.includes('LALE_CERT')), false);
  assert.equal(result.stdout.includes('LALE_CERT'), false);
  assert.match(result.diagnostics[0]!.message, /unknown identifier foo/);
});

test('a certificate larger than the output cap still reads back', async () => {
  // What two research steps did: Lean accepted the statement, but its goal
  // overran the 1 MB output cap when printed. It now goes to a file.
  const { runner, projectDir } = runnerWith(
    { stdout: `check.lean:26:8: warning: declaration uses \`sorry\`\n${cert('x'.repeat(5_000), ['sorryAx'])}` },
    { outputCapBytes: 2_000 },
  );
  const result = await runner.check(THEOREM, { declarationName: 't', allowTrustViolations: ['sorry'] });

  assert.equal(result.status, 'ok');
  assert.equal(result.certificate?.normalizedGoalTerm, 'x'.repeat(5_000));
  assert.equal(result.diagnostics.some((d) => d.message.includes('LALE_CERT')), false);
  assert.deepEqual(readdirSync(join(projectDir, 'Checks')), [], 'the certificate file is removed');
});

test("Lean's coded errors are read as located diagnostics", async () => {
  // Lean 4.33 writes `error(lean.synthInstanceFailed):`. Read as unlocated, the
  // message was buried in raw output and the formalizer never saw it.
  const { runner } = runnerWith({
    stdout: 'check.lean:52:16: error(lean.synthInstanceFailed): failed to synthesize instance of type class\n  Semiring (F ⊗[L] A)',
    exitCode: 1,
  });
  const result = await runner.check(THEOREM, { declarationName: 't', allowTrustViolations: ['sorry'] });

  assert.equal(result.status, 'error');
  assert.equal(result.diagnostics[0]!.line, 52);
  assert.match(result.diagnostics[0]!.message, /^failed to synthesize instance of type class\n  Semiring/);
});

test('a toolchain that cannot be spawned is an environment fault, not a bad proof', async () => {
  const { projectDir } = runnerWith({});
  const runner = new LeanRunner({
    projectDir,
    command: join(projectDir, 'does-not-exist'),
    commandArgs: [],
  });
  const result = await runner.check(THEOREM, { declarationName: 't' });

  // `blocked`, not `error`: callers stop the run rather than asking the model
  // to repair source that was never the problem.
  assert.equal(result.status, 'blocked');
  assert.match(result.diagnostics.at(-1)!.message, /Lean could not run: failed to spawn Lean/);
});

test('a nonzero exit before Lean checks the file is an environment fault, with the stderr', async () => {
  // What a corrupt Mathlib dependency looks like: lake fails to load the
  // workspace and Lean never sees the file. Reported as `error`, this once
  // ended runs as malformedClaim, blaming the author's statement.
  const { runner } = runnerWith({
    stderr: "error: .lake/packages/batteries: could not resolve 'HEAD' to a commit",
    exitCode: 1,
  });
  const result = await runner.check(THEOREM, { declarationName: 't' });

  // A file with no imports fails the same way, so it is the install.
  assert.equal(result.status, 'blocked');
  assert.match(result.diagnostics.at(-1)!.message, /^Lean could not run: a file with no imports fails too.*could not resolve 'HEAD'/s);
});

test('a failure Lean does not tie to a line, in a working install, is an error in the source', async () => {
  // The live case: the prover's file failed without a line number while Lean
  // itself was fine, and the old rule stopped the prover as "Lean is broken".
  const { runner } = runnerWith({ failImportsWith: 'error: object file Mathlib/NoSuch.olean of module Mathlib.NoSuch does not exist' });
  const result = await runner.check('import Mathlib.NoSuch\ntheorem t : True := by trivial', { declarationName: 't' });
  assert.equal(result.status, 'error');
  assert.match(result.diagnostics.at(-1)!.message, /without a diagnostic tied to a line.*Mathlib\.NoSuch does not exist/s);
  assert.ok(!('unlocated' in result), 'internal flag does not leak');
});

test('a nonzero exit with Lean errors about the file is still an error in the source', async () => {
  const { runner } = runnerWith({ stdout: 'check.lean:2:20: error: unknown identifier foo', exitCode: 1 });
  const result = await runner.check(THEOREM, { declarationName: 't' });

  assert.equal(result.status, 'error');
  assert.match(result.diagnostics[0]!.message, /unknown identifier foo/);
});

test('an invalid memory cap is rejected at construction', () => {
  assert.throws(
    () => new LeanRunner({ projectDir: '/tmp', memoryCap: '1024; rm -rf /' }),
    /Invalid memory cap/,
  );
});

test('diagnostics keep multi-line goals attached to the error that owns them', () => {
  const parsed = parseDiagnostics(
    [
      '/p/Checks/c.lean:12:4: error: unsolved goals',
      '⊢ ∀ (n : Nat),',
      '  n + 0 = n',
      '/p/Checks/c.lean:3:0: warning: unused variable',
      'plain trailing noise',
    ].join('\n'),
  );

  assert.equal(parsed.length, 2);
  assert.deepEqual(
    { kind: parsed[0]!.kind, line: parsed[0]!.line, column: parsed[0]!.column },
    { kind: 'error', line: 12, column: 4 },
  );
  assert.equal(parsed[0]!.message, 'unsolved goals\n⊢ ∀ (n : Nat),\n  n + 0 = n');
  assert.equal(parsed[1]!.kind, 'warning');
  assert.equal(parsed[1]!.message, 'unused variable\nplain trailing noise');
});

test.after(() => {
  for (const dir of readdirSync(tmpdir()).filter((d) => d.startsWith('lale-runner-'))) {
    rmSync(join(tmpdir(), dir), { recursive: true, force: true });
  }
});

test("time the computer spends asleep does not count towards Lean's limit", async () => {
  // Every reading is real time plus however long the lid was closed.
  let asleep = 0;
  const now = () => performance.now() + asleep;
  let fired = false;
  const stop = awakeTimeout(1_500, () => { fired = true; }, now);
  setTimeout(() => { asleep = 600_000; }, 200);
  await new Promise((resolve) => { setTimeout(resolve, 1_200); });
  assert.equal(fired, false, 'ten minutes asleep are not ten minutes of checking');
  await new Promise((resolve) => { setTimeout(resolve, 700); });
  assert.equal(fired, true, 'the limit still applies once awake');
  stop();
});

test('prompts show what accepted declarations say, not how they were proved', () => {
  const shown = declarationsForPrompt([
    'import Mathlib', 'namespace N', 'noncomputable def size (n : Nat) : Nat :=', '  n + 1', 'end N',
    'section', 'open Nat', 'theorem big_step1 : 1 = 1 := by', '  rfl', 'end',
    'section', '/-- Why it helps. -/', 'theorem helper (n : Nat := 2) (h : n = n) :', '    n = n := by', '  -- theorem inside a proof', '  exact h', 'end',
    'theorem big : (fun x : Nat => x) = id := by', '  have := big_step1', '  rfl',
    'theorem local_let : let y := 1; y = 1 := by', '  rfl',
    'theorem lone_step2 : 2 = 2 := rfl',
  ].join('\n'));
  assert.match(shown, /def size \(n : Nat\) : Nat :=\n  n \+ 1/, 'a definition is its body');
  assert.match(shown, /Why it helps[^]*theorem helper \(n : Nat := 2\) \(h : n = n\) :\n    n = n := by …/);
  assert.match(shown, /theorem big : \(fun x : Nat => x\) = id := by …/);
  assert.doesNotMatch(shown, /exact h|have := /);
  assert.doesNotMatch(shown, /big_step1|open Nat/, "an accepted theorem's own steps are not needed to use it");
  assert.match(shown, /lone_step2 : 2 = 2/, 'steps of a proof still under way are');
  assert.match(shown, /let y := 1; y = 1 := by\n  rfl/, 'kept whole where the end of the statement is in doubt');
  assert.equal(declarationsForPrompt(''), '');
});

test('the helpers behind an accepted claim are left out of prompts; those of a proof under way are not', () => {
  const block = (owner: string, lemma: string) => [`namespace LaleAux.${owner}`, `theorem ${lemma} : 1 = 1 := by`, '  rfl', `end LaleAux.${owner}`];
  const shown = declarationsForPrompt([
    'def kept : Nat := 1',
    ...block('done_step1', 'inner'), 'theorem done_step1 : 1 = 1 := by', '  rfl',
    ...block('done', 'glue'), 'theorem done : 1 = 1 := by', '  rfl',
    ...block('open_step1', 'useful'), 'theorem open_step1 : 2 = 2 := by', '  rfl',
  ].join('\n'));
  assert.doesNotMatch(shown, /inner|glue|done_step1/);
  assert.match(shown, /def kept/);
  assert.match(shown, /theorem done : 1 = 1/);
  assert.match(shown, /namespace LaleAux\.open_step1\ntheorem useful : 1 = 1[^]*theorem open_step1 : 2 = 2/);
});
