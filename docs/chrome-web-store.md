# Chrome Web Store submission

Package: `pnpm --filter @lale/extension pack:store` → `apps/extension/release/lale-extension-<version>.zip`.
Upload at <https://chrome.google.com/webstore/devconsole>. For a pre-release set
**Visibility: Unlisted** — reviewed like any other item, but not searchable, and
installable by anyone with the link.

## Single purpose

> lale checks the mathematical claims in an Overleaf document by formalizing them
> in the Lean 4 proof assistant, using a companion app the user installs and runs
> on their own machine.

Reviewers reject vague single-purpose statements. This one is narrow and matches
what the code does.

## Short description (132 characters max)

> Find gaps in the proofs of your Overleaf paper before you submit. Checks each step in Lean 4, with a free companion app for Mac.

The manifest's `description` is the same sentence. Keep the two in step.

## Detailed description

> About to submit a math paper? lale helps you find the gaps in your proofs before the reviewer does.
>
> It reads the theorems, lemmas and definitions in the Overleaf document you have open, and goes through the proof you choose one step at a time:
>
> • Why does this step follow? Each step you wrote is stated and proved in Lean 4. If one doesn't go through, you see which.
> • Does this still hold when n = 0? The proved steps have to add up to your theorem. A missing case stops that from working.
> • What does this word mean here? lale looks for where each term in your claim is defined, and flags the ones it can't find.
>
> You keep writing LaTeX, and you don't need to know Lean. You can also have lale only state a claim in Lean, which is the cheapest check.
>
> It works best when the background is already in Mathlib, Lean's library. This is an early release: lale can miss things, and it doesn't replace a reviewer.
>
> Lean runs on your own computer. You need the free lale app for Mac (Apple silicon), about 11 GB of disk space, and your own OpenRouter account, which pays for the AI model. Checking a long proof can cost several dollars or more.
>
> Open source under the MIT license. Not affiliated with Overleaf.

Category: Tools (Productivity). Language: English.

## Permission justifications

Each field below maps to a box in the listing. Say what the permission is used
for, not what it grants.

| Permission | Justification |
|---|---|
| `sidePanel` | The extension's entire interface is a side panel next to the Overleaf editor: the list of claims, their status, and the steps and log of a check. |
| `storage` | Stores the connection token for the local companion app and the user's prover settings and, until Chrome closes, the panel's last known state. Nothing is stored remotely. |
| `tabs` | Used to find the active Overleaf project tab and send it a message when the user clicks a claim, so the editor scrolls to that claim's source. |
| `alarms` | A verification run can take several minutes with no network traffic while Lean compiles. A periodic alarm keeps the service worker alive so the run's progress stream is not dropped. |
| `https://*.overleaf.com/*` | The extension only runs on Overleaf project pages, where it reads the LaTeX source of the open document to find theorem environments. The subdomain wildcard covers Overleaf's regional and institutional hosts; the content script is still restricted to `/project/` pages. |
| `http://127.0.0.1:8765/*` | The companion app runs on the user's own machine and listens on this loopback port. All formalization and Lean checking happens there. The extension talks to no remote server of ours. |

## Data disclosures

Answer the "data usage" questions as follows, and do not understate the third:

- **Personally identifiable information**: not collected.
- **Authentication information**: not collected. (The connection token is issued
  by the user's own local app and never leaves the machine.)
- **Website content**: **collected**. The extension reads the full LaTeX source of
  the Overleaf document the user has open, and sends it to the local companion
  app when the user starts a check. That app sends the claim, its proof, the
  surrounding definitions and the claims it cites to the model provider the user
  has configured (OpenRouter), under the user's own API key.
- **Not sold to third parties**, **not used for creditworthiness or lending**,
  **not used for purposes unrelated to the single purpose** — all true here.

Because "website content" is collected, a **privacy policy URL is required**:
<https://wgaostudio.github.io/lale-demo/privacy.html>. If what the extension or the
app reads, stores or sends changes, change that page first.

## What you still have to supply

- At least one screenshot, 1280×800 or 640×400. The side panel mid-run, next to
  an Overleaf document, is the honest shot.
- A support contact. The policy points to the repository's GitHub issues.

## Before each upload

- Bump `version` in `apps/extension/package.json`, which the manifest reads — the
  store rejects a re-upload of an existing version.
- Rebuild and re-zip; upload `dist`, never the source tree.
