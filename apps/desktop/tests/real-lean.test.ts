import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { LeanRunner } from '@lale/lean-runner';

// The certificate probe is Lean code, so only Lean can test it. Core library
// only: each check takes about a second. Skipped where Lean is not provisioned.
const projectDir = join(homedir(), '.lale', 'lean-project');
const skip = existsSync(join(projectDir, 'lean-toolchain')) ? false : 'Lean is not provisioned';

test('a statement has one goal, whatever is declared before it', { skip }, async () => {
  const runner = new LeanRunner({ projectDir });
  const goal = async (source: string): Promise<string> => {
    const result = await runner.check(source, { declarationName: 'target', allowTrustViolations: ['sorry'] });
    assert.ok(result.certificate, JSON.stringify(result.diagnostics));
    return result.certificate.normalizedGoalTerm;
  };
  // Lean stores each `by omega` as `<theorem>._proof_1`, and `target` reuses
  // `before`'s. A complete proof of a paper's step was refused over that name.
  const before = 'theorem before (n : Nat) (t : Fin (n + 2) → Nat) : t ⟨n, by omega⟩ = t ⟨n, by omega⟩ := rfl\n';
  const target = (index: string, size = 'n + 2') =>
    `theorem target (n : Nat) (t : Fin (${size}) → Nat) : t ⟨${index}, by omega⟩ + 0 = t ⟨n, by omega⟩ := by sorry\n`;
  const definition = 'def pick._proof_1 : Nat := 1\ntheorem target : pick._proof_1 = pick._proof_1 := rfl\n';

  const [alone, after, otherIndex, otherSize, named] = await Promise.all([
    goal(target('n')), goal(before + target('n')), goal(target('n + 1')), goal(target('n', 'n + 3')), goal(definition),
  ]);
  assert.equal(after, alone);
  assert.notEqual(otherIndex, alone, 'a different statement still differs');
  assert.notEqual(otherSize, alone, 'and so does a different side condition');
  assert.match(named!, /_proof_1/, 'a definition with such a name is part of the statement');
});

test('a statement lists what it uses, and which of it is from a library', { skip }, async () => {
  const runner = new LeanRunner({ projectDir });
  const constants = async (source: string, declarationName: string) => {
    const result = await runner.check(source, { declarationName, allowTrustViolations: ['sorry'] });
    assert.ok(result.certificate?.constants, JSON.stringify(result.diagnostics));
    return new Map(result.certificate.constants.map((c) => [c.name, c.module]));
  };
  const definitions = 'namespace Paper\ndef helper (n : Nat) : Nat := n.gcd 6\nstructure Tame (n : Nat) : Prop where\n  small : n.log2 < 3\n'
    + 'def grade (n : Nat) : Nat := helper n + 1\nend Paper\n';
  const [theorem, definition, structure] = await Promise.all([
    constants(`${definitions}theorem target (n : Nat) (h : n ∣ 4) : Paper.grade n = 1 := by sorry\n`, 'target'),
    constants(definitions, 'Paper.grade'),
    constants(definitions, 'Paper.Tame'),
  ]);
  assert.equal(theorem.get('Paper.grade'), null);
  assert.match(theorem.get('Dvd.dvd') ?? '', /^Init\./);
  assert.equal(theorem.has('Nat.gcd'), false, "a cited definition's insides are not the claim's");
  assert.match(definition.get('Nat.gcd') ?? '', /^Init\./, 'a definition is also what its helpers say');
  assert.ok(structure.has('Nat.log2'), 'a structure is what its fields say');
});
