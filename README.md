# lale: find the gaps in your proof before the reviewer does

About to submit a math paper? lale goes through the proofs in your Overleaf
document one step at a time, states each step in Lean 4 with Mathlib, and checks
it on your own Mac. You keep writing LaTeX, and you don't need to know Lean.

It helps with three questions reviewers ask:

- **"Why does this step follow?"** Each step you wrote is stated and proved in
  Lean. If one doesn't go through, you see which.
- **"Does this still hold when *n* = 0?"** The proved steps have to add up to your
  theorem. A missing case stops that from working.
- **"What does this word mean here?"** lale looks for where each term in your claim
  is defined, and flags the ones it can't find.

[Video and demo](https://wgaostudio.github.io/lale-demo/) ·
[Install](#install) ·
[Who it's for](#who-its-for) ·
[What a result means](#what-a-result-means) ·
[Privacy](https://wgaostudio.github.io/lale-demo/privacy.html)

For example, all 15 steps of one research lemma were proved, and the proof still
had a gap. It used *D*<sub>*z*−1</sub> without covering *z* = 0, which lale's
audit pointed out. With that case written in, the lemma passed. (We checked a
retyped copy of the proof, not necessarily what the journal printed.)

lale is open source and at an early stage. It can miss things, and it doesn't
replace a reviewer.

Nothing is verified in the cloud: a local service runs Lean, and the only part of
your document that leaves the machine is the relevant claim, proof, surrounding
hypotheses, and dependency context, sent to the model provider under your own API
key.

## Who it's for

**A good fit:** you're writing a proof-heavy paper in Overleaf, in math or
theoretical computer science. One or two lemmas carry it, nobody else has checked
every line, and the background is mostly standard enough to be in Mathlib.

**Not yet:** homework and lecture notes, since a full check is too slow and costly
for those; fields whose basic theory isn't in Mathlib; and Windows, Linux or Intel
Macs.

## What a result means

This distinction matters more than any other in the project.

| Mode | What it does | What a pass means |
|---|---|---|
| **Formalize only** | Formalizes the statement and runs the faithfulness checks. No proof attempt. | The claim can be stated in Lean, and lale judged that the Lean says what your prose says. Nothing is proved. The cheapest check, and it flags words your paper may not define. |
| **Check proof steps** (`proofSkeleton`) | Splits *your* proof into the steps it argues and the results it cites. States each step in Lean, with the cited results it uses as hypotheses, checks the statement reads back as your step, proves it, then checks the steps compose to the theorem in a short proof. | Your argument holds up, step by step — and a gap is localised to a step, with the prover's account of what is missing. If you cite results lale does not prove, the pass is `verifiedGivenCitations`: your argument is checked *given* them. |

**Check proof steps** is the mode lale is built around. A prover left free to
prove a theorem will often find its own route — on research mathematics, usually
a different one — and a pass then says nothing about the proof on the page. So
lale holds the prover to your steps.

Both modes also list the claim's **terms** and where lale got each one's meaning:
your text, a definition you cite, or Mathlib. A word with no source is flagged
**possibly undefined**, with the meaning lale chose for it, or a note that it was
left open. The model picks the
terms and names the sources; lale checks that the quoted words are in your paper,
or that the Lean statement uses the definition named. Whether the quoted words
really define the term is for you to judge, so the quote is shown.

Lean's kernel is the thing that proves. The model that writes candidate proofs is
called the **proposer**, because proposing is what it does; a rejected proposal
says the model failed, not that the theorem is false.

## Install

On a Mac with Apple silicon, macOS 13 or later:

```bash
curl -fsSL https://raw.githubusercontent.com/wgaostudio/lale/main/install.sh | sh
```

This installs the menu-bar app and puts the Chrome extension in
`~/lale-extension`, then tells you how to load it. It checks both downloads
against the release's checksums and never uses `sudo`. Run it again to update.
You can also download both from [Releases](https://github.com/wgaostudio/lale/releases);
macOS then asks you to allow the app once. The rest of the setup is in
[the quick start](docs/tester-quickstart.md).

## Layout

```
apps/extension     Chrome MV3 extension: side panel, Overleaf content script
apps/desktop       The service: HTTP API on 127.0.0.1:8765, pipeline, Lean runner
apps/desktop-app   macOS menu-bar shell (Electron) that packages the service
packages/document-parser   LaTeX → claims, dependencies, ambient hypotheses
packages/lean-runner       Runs Lean, parses diagnostics, checks axioms
packages/translator        Model client, prompts, token budget
packages/protocol          Shared wire types (zod)
packages/ui                Shared UI primitives
```

## Requirements

- macOS (the app shell is macOS-only; the service itself is portable)
- Node ≥ 22 and pnpm ≥ 12 — `packageManager` pins pnpm 12.10.0, and pnpm will
  switch to it automatically
- ~11 GB free disk for Lean and Mathlib, downloaded on first provision
- An OpenRouter account with credit

## Development

```bash
pnpm install
pnpm desktop:dev      # service on 127.0.0.1:8765, logging to ~/Library/Logs/lale/
pnpm build:ext        # then load apps/extension/dist as an unpacked extension
pnpm typecheck        # tsc across every package; there is no linter
pnpm test             # offline regression tests; no model calls or Lean install
pnpm evals            # validate the bundled evaluation fixtures (no paid calls)
```

In a terminal the service approves its own pairing requests and says so in the
log. The packaged app asks you instead.

## Building the app and the extension package

```bash
pnpm run release   # app (.zip, .dmg), extension and SHA256SUMS → release/
```

Attach those files to a GitHub release tagged `v<version>`, not marked as a
pre-release: `install.sh` finds the latest full release by its tag.

The app has an ad-hoc signature, not an Apple Developer ID. Installed with
`install.sh` it opens normally. Downloaded in a browser, macOS blocks the first
launch: **System Settings → Privacy & Security → Open Anyway**. See
`docs/chrome-web-store.md` for the extension's review path.

## How the pieces talk

The extension asks the service to pair; the app shows a prompt; on approval the
bearer token travels back over that request. The token is stored by the
extension and never typed by hand. Only an extension origin that has completed a
pairing is accepted afterwards — an unpaired one is refused even with a valid
token, since an `Origin` header is not evidence when any local process can set
one.

## Where state lives

- `~/.lale/lale.db` — projects, runs, claims, the bearer token
- `~/.lale/lean-project` — the Lean project, Mathlib and its build artifacts
- `~/.elan` — the Lean toolchain (installed by provisioning)
- `~/Library/Logs/lale/desktop.log` — service and provisioning log
- OS keychain, service `lale` — your model provider API key

## Costs

Runs are metered in tokens against a per-run cap, and priced from the provider's
published rates before the first request. **Formalize only** costs
roughly **$0.20-$2 per claim**, with a $12.50 ceiling per run at the default
250k-token cap. A run refuses to start if the account cannot cover a single
worst-case request.

**Check proof steps** can cost much more. Its step prover is billed on top of
that ceiling, up to $2 for each step by default ($25 on the hard budget), and
the side panel stops it at $10 a check unless you change the limit in Settings.
A stopped check keeps its steps and can be continued. One 16-step research lemma took
about $18.50, including runs that were interrupted and resumed.

## Validation and known gaps

Parser 0.5.0 keeps the definitions nearest a claim when its surrounding
context is too long, and drops layout commands first: in a paper without
sections, front matter used to fill the budget and cut off the notation the
claim was stated in. Context feeds fingerprints, so claims accepted under 0.4.0
need rerunning before reuse.

Parser 0.4.0 widened the fingerprint hash from 32 to 128 bits — it decides
staleness, and 8 hex digits was a thin margin. Every stored
fingerprint therefore changed, so claims accepted under 0.3.0 need rerunning
before reuse. Runs keep their selected mode across a pause.

- Offline tests cover database migrations, context fingerprints, SSE framing,
  pipeline modes, staleness propagation, and the trust boundary — the scanner,
  obligation parser and Lean harness that decide what reaches the kernel. Pipeline tests stub the model, Lean, and keychain; they
  skip when the optional `keytar` module cannot load. Live Lean and browser
  integration remain manual checks. The obsolete `test:lean` command was removed.
- `pnpm evals` validates the bundled fixtures (`evals/claims/cases.json`). All
  run Check proof steps; six have known answers step by step: a sound proof, a true theorem with
  a false step, a false theorem with a plausible proof, a citation Mathlib can
  discharge, one it cannot, and a proof whose steps stop short of the theorem.
  A case passes only if the run fails *where* it should — a false step must be
  the step reported, not just an incomplete outcome — and a pass of a false
  theorem is flagged as a false acceptance. `--live` runs them against a running
  desktop service with paid model requests (`LALE_DESKTOP_TOKEN` required);
  `--only id,id` runs a subset.
- **Check proof steps** uses an agentic prover (`apps/desktop/src/pipeline/agent/`),
  the only prover lale has. It tries Lean's own tactics on a step first, for
  free. Past that, it works through typed tools (helper
  files in a per-theorem namespace, Lean checks with `sorry` allowed, `exact?`
  probes, `#check` lookups, Mathlib declaration search) within a dollar budget
  ($2 ceiling, $0.25 floor per step by default; below the floor a give-up is
  refused). It is told to justify the author's step, not to find its own route,
  and the step's statement is frozen so it cannot. A step it can show false is
  *refuted*: Lean accepts the negation of the frozen step, under the same
  clean-room rules, and the step is reported false with that counterexample.
  Composition must get the theorem from the steps by logic alone — no helper
  files, at most 30 lines, and no automation that proves new facts (`simp`,
  `linarith`, `omega`, `norm_num`, `positivity`, `aesop`, `decide`, `ring`,
  `induction`, …), so a piece of the argument the author left out is reported
  as a gap even when it is easy. Known gap: a Mathlib lemma named directly in a
  term (`exact ⟨step1 x, add_pos …⟩`) is not yet caught; that needs a check of
  the constants the proof uses. Acceptance is a clean-room gate: the frozen
  statement spliced in verbatim, no trust allowances, standard axioms only, and
  the kernel's goal term equal to the one frozen beforehand. The agent
  also tries to prove the results an author cites, by any route. lale does not
  look for a proof of its own: a claim with no proof can only be formalized.
  Requests from older extensions for the former Verify mode run this check, with
  the default $10 limit.
- A Check proof steps run saves its split, statements, proofs and unfinished
  proof files as it goes. `resumeFromRunId` (`pnpm research -- --resume-from`)
  continues from an earlier run of the same claim in the same project: steps
  whose passage is unchanged are reused once Lean rechecks them, and a step
  left unfinished goes on from its files. The side panel shows the steps as they
  are saved, stops a run through `POST /v1/runs/:id/stop`, and offers to
  continue an unfinished one or check an edited proof. An unfinished
  composition is not saved.
- Cited results are `def laleCiteN : Prop` premises, never axioms. A reference to
  a claim already verified in the same project uses that theorem instead. Each is
  back-translated against the author's wording and tried for a cheap refutation
  (a false premise would make every step after it vacuous); one Mathlib can
  prove is discharged. A subtly false or overstated citation can still slip
  through, which is why `verifiedGivenCitations` lists them for the author to
  review.
- A claim that cites a `verifiedGivenCitations` claim inherits its assumptions:
  in Check proof steps they become premises of every step and of the result,
  so the citing claim is at best `verifiedGivenCitations` too, and the side
  panel lists them as inherited. This is conservative — every step gets them,
  not only the steps that use the cited claim.
- Default models are GPT-6.2 Astra for every role, with GPT-6.3 Astra and
  Claude Fable 5.2 as supported alternatives (`ProverModel` in `packages/protocol`);
  compare them on the evals with `pnpm evals -- --live --model <id>`. A
  Check proof steps run stops before spending anything if OpenRouter lists no
  price for the chosen model, since its cost could not be limited. So it needs
  OpenRouter; another provider can only formalize.
- Feasibility tracks Mathlib's coverage. Arithmetic and finite case analysis land
  well; anything needing theory Mathlib lacks (multigraphs as multiplicity
  functions, say) will formalize but not prove.
- Provisioning readiness currently checks for project files and `.lake`, while
  its final probe only checks the Lean version. A partial Mathlib install can
  therefore appear ready after a restart.
- Extension state is shared across Overleaf tabs. Project switches and delayed
  responses need explicit isolation, and several UI actions discard errors.
- Staleness propagates transitively: editing a claim marks everything that cites
  it stale, walking the parser's resolved edges out of the stored snapshot. It
  only reaches claims present in that snapshot's parse.

## License

[MIT](LICENSE). Bundled third-party software keeps its own licenses; see
[NOTICE.md](NOTICE.md). lale is not affiliated with Overleaf, Lean or OpenRouter.
