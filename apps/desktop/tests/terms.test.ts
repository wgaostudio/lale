import assert from 'node:assert/strict';
import test from 'node:test';
import { parseLatexDocument } from '@lale/document-parser';
import type { LeanConstant } from '@lale/lean-runner';
import { formalizedTerms, type FormalizedTerm } from '@lale/translator';
import { buildAuditGraph, selectReachableContext } from '../src/pipeline/context.js';
import { resolveTerms } from '../src/pipeline/terms.js';

const paper = String.raw`\documentclass{article}
\begin{document}
\section{Preliminaries}
A graph is called \emph{docile} if every vertex has degree at most three.
% A graph is called \emph{wild} if it is not tame.
We say that a colouring is balanced when its classes have equal size.

\begin{definition}\label{def:tame}
A graph is \emph{tame} if it has no odd cycle.
\end{definition}
\begin{definition}
A graph is \emph{sparse} if it has fewer edges than vertices.
\end{definition}
\begin{definition}\label{def:gk}
The \emph{Gelfand--Kirillov dimension} of $A$ is $\limsup \log d(m)/\log m$.
\end{definition}

\section{Results}
Let $K(X)$ be the field of rational
functions in $\nu_1, \nu_2$.

\begin{lemma}\label{lem:first}It holds.\end{lemma}
\begin{proof}Call $G$ \emph{chordal} if it holds.\end{proof}

\begin{lemma}\label{lem:main}
Let $G$ be a tame graph, and let $A$ have Gelfand--Kirillov dimension $2$ (Definition~\ref{def:gk}). Then $G$ is linearly independent over $K(X)$.
\end{lemma}
\begin{proof}Clear.\end{proof}

We call $G$ \emph{chordal} later.
\end{document}
`;

const constants: LeanConstant[] = [
  { name: 'LinearIndependent', module: 'Mathlib.LinearAlgebra.LinearIndependent.Defs' },
  { name: 'SimpleGraph.degree', module: 'Mathlib.Combinatorics.SimpleGraph.Finite' },
  { name: 'Lale.gkDim', module: null },
];

function resolve(entry: Partial<FormalizedTerm> & { term: string }, over: { carriedOver?: boolean; constants?: undefined; text?: string; leanSource?: string } = {}) {
  const documentText = over.text ?? paper;
  const doc = parseLatexDocument(documentText);
  const context = selectReachableContext(buildAuditGraph(doc), 'lem:main', doc);
  for (const d of context.resolvedDependencies) d.leanDeclaration = 'namespace Lale\nnoncomputable def gkDim (A : Type) : Nat := 2\nend Lale';
  return resolveTerms(
    [{ lean: 'x', source: 'paper', quote: null, name: null, ...entry }],
    { context, doc, documentText, leanSource: over.leanSource ?? '', constants: 'constants' in over ? undefined : constants, carriedOver: over.carriedOver ?? false },
  )[0]!;
}

test('a quote counts only if the claim could be read with it, and says more than the term', () => {
  const quote = 'Let $K(X)$ be the field of rational functions';
  assert.deepEqual(resolve({ term: 'K(X)', quote }), {
    term: 'K(X)', lean: 'x', origin: 'paper', quote, definedIn: null, leanName: null, leftOpen: false, note: null,
  });
  assert.equal(resolve({ term: 'K(X)', quote: 'Let K(X) be the FIELD of\n rational functions' }).origin, 'paper', 'however it is spaced');
  assert.equal(resolve({ term: 'K(X)', quote: 'Let K(X) be the field of fractions' }).origin, 'unconfirmed');
  assert.equal(resolve({ term: 'tame graph', quote: 'tame' }).origin, 'unconfirmed');
  // "\nu" with one backslash arrives as a line break.
  assert.equal(resolve({ term: '\\nu_1', quote: 'functions in $\nu_1' }).origin, 'paper');
});

test('a term can come from a cited definition or from Mathlib, if the Lean uses it', () => {
  const gk = resolve({ term: 'Gelfand–Kirillov dimension', source: 'dependency', name: 'Lale.gkDim' });
  assert.deepEqual([gk.origin, gk.definedIn, gk.leanName], ['paper', 'def:gk', 'Lale.gkDim']);
  // Named as Mathlib's, but it is the paper's own.
  assert.equal(resolve({ term: 'GK dimension', source: 'mathlib', name: null, lean: 'Lale.gkDim A' }).definedIn, 'def:gk');

  assert.equal(resolve({ term: 'linearly independent', source: 'mathlib', name: 'LinearIndependent' }).origin, 'mathlib');
  assert.equal(resolve({ term: 'degree', source: 'mathlib', name: null, lean: 'G.degree v' }).origin, 'unconfirmed', 'a method on a variable names nothing');
  assert.equal(resolve({ term: 'compact', source: 'mathlib', name: 'IsCompact' }).origin, 'unconfirmed', 'Lean does not use it');
  assert.equal(resolve({ term: 'independent', source: 'mathlib', name: 'linearIndependent_iff', lean: 'LinearIndependent F v' }).leanName, 'LinearIndependent');
  assert.equal(resolve({ term: 'spread', source: 'mathlib', lean: 'LinearIndependent F v → P' }).origin, 'unconfirmed');
  assert.equal(resolve({ term: 'compact', source: 'mathlib', name: 'IsCompact' }, { constants: undefined }).origin, 'mathlib', 'nothing to check against');
  // A missing quote is not made up for by a library name that happens to occur.
  assert.equal(resolve({ term: 'tame', quote: 'tame means bipartite', lean: 'LinearIndependent' }).origin, 'unconfirmed');
});

test('an undefined term says where the paper may define it after all', () => {
  const note = (term: string, over = {}) => resolve({ term, source: 'assumed' }, over).note;
  assert.match(note('tame graph')!, /“def:tame” may define it.*Add \\ref\{def:tame\}/);
  assert.match(note('the sparse graphs')!, /definition at line \d+ may define it/);
  assert.match(note('docile')!, /^Line 4 may define it/);
  assert.match(note('balanced')!, /^Line 6 may define it/);
  assert.equal(note('wild'), null, 'a comment defines nothing');
  assert.equal(note('perfect graph'), null);
  assert.equal(note('chordal graph'), null, 'only another proof, and later text, say it');
  // The claim cites it, so the formalizer has read it already.
  assert.equal(note('Gelfand--Kirillov dimension of A'), null);
  assert.match(note('Gelfand--Kirillov dimension of A', { carriedOver: true })!, /Start over/);
  // It read this line, and says it is no definition.
  assert.equal(note('K(X)'), null);
  assert.match(note('K(X)', { text: paper.replace('Let $K(X)$ be', 'We write $K(X)$ for'), carriedOver: true })!, /^Line 19 .*Start over/);
});

test('a word left as a variable of the statement is not said to have a meaning', () => {
  // As a model wrote it, for a lemma about tame graphs whose vertices are docile.
  const leanSource = `theorem t : ∀ (V : Type*) [Finite V] (G : SimpleGraph V)
    (tame : SimpleGraph V → Prop) (docile calm : SimpleGraph V → (V → V) → Prop) (h : tame G → Prop),
    tame G → (∀ v : V, docile G v) → 0 = 0 := by sorry`;
  const open = (lean: string) => resolve({ term: 'word', lean, source: 'assumed' }, { leanSource }).leftOpen;
  assert.deepEqual(['tame G', 'tame', 'docile G v', 'fun v => calm G v', '(tame G)'].map(open), [true, true, true, true, true]);
  assert.deepEqual(['∀ v, G.degree v ≤ 3', 'G.Connected', 'V', 'G', 'Finite V', 'tam G'].map(open), [false, false, false, false, false, false]);
});

test('a term list that cannot be used costs nothing', () => {
  assert.deepEqual(formalizedTerms(undefined), []);
  assert.deepEqual(formalizedTerms({ tame: 'x' }), []);
  assert.deepEqual(formalizedTerms([null, 'x', { term: 'a', lean: 'b' }, { term: 'a', lean: 'b', source: 'guess' }]), []);
  assert.deepEqual(formalizedTerms([JSON.parse(String.raw`{"term":"\beta","lean":"b","source":"paper","quote":"$\frac{1}{2}$","name":""}`)]), [
    { term: '\\beta', lean: 'b', source: 'paper', quote: '$\\frac{1}{2}$', name: null },
  ]);
});
