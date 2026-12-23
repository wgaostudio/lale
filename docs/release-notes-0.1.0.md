# lale 0.1.0

Find the gaps in your proof before the reviewer does. This is the first release of
lale, which goes through the proofs in an Overleaf paper step by step and checks
each step in Lean 4 on your own Mac. Setup is in `tester-quickstart.md`.

## What it does

- **Formalize only** states a claim in Lean and checks the Lean says what your
  prose says.
- **Check proof steps** splits your proof into steps, states and proves each one,
  then checks that they give the theorem. A gap is reported at the step that has
  it, and a false step comes with a counterexample. The steps fill in as the
  check runs, and each links to its sentence in Overleaf.

A new check also lists the terms in the claim and where lale found each one's
meaning. A word it can't find a definition for is flagged **possibly undefined**.
This flag is new and has been tried on only a few claims.

A claim that cites one already verified in the same project uses that theorem.

## Tested on research mathematics

lale verified two consecutive lemmas of a published algebra paper, the second
using the first. The first passed only after two passages of its written proof
were revised. Both proofs were accepted again by Lean outside lale, using only
its three standard axioms. The match between the Lean statements and the paper
was rated "likely faithful", and has not been reviewed by a specialist. These
runs used the command line with GPT-6.3 Astra as the step prover, not the side
panel's defaults, and lale itself was fixed between runs.

## Before you start

- **Cost.** You pay your own model provider. *Check proof steps* can cost up to
  $2 for each step of a proof, plus the calls that state and check it. Proving
  stops at $10 a check unless you change the limit in Settings. Set a credit
  limit on your OpenRouter key too.
- **Interrupted checks.** A check that is stopped or reaches its limit keeps its
  steps, and you can continue it from the side panel.
- **Privacy.** The claim, its proof and the surrounding definitions go to your
  model provider. Lean runs on your Mac.
- **Install.** Apple silicon and macOS 13 or later, with about 11 GB of disk for
  Lean and Mathlib. `install.sh` sets up the app and the extension. An app
  downloaded in a browser instead is blocked at first launch; the quick start
  shows how to allow it.
