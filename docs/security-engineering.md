# Security engineering

Use this process for human and AI-assisted changes. Application authors should
also read the [runtime and deployment boundaries](./security.md). Report suspected
vulnerabilities [privately](../SECURITY.md#reporting-a-vulnerability).

## Before changing a boundary

The author records the affected data, who controls it, which operation needs
authority, and what should happen when the input or authority is missing. For
example, the server action dispatcher must reject a missing origin before a
handler runs. A forbidden response alone cannot prove that no write took place.

| Boundary                         | Required property                                                                                                                           | Evidence to retain                                                               |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Template, DOM, hydration and SSR | Treat external values as data. Keep explicit trust local to the render.                                                                     | Escaped and trusted controls, server output, hydrated DOM and subsequent updates |
| Loader and request state         | Keep each request's data and cache entries separate. Render only the fields the view selects.                                               | Concurrent requests to the same route in buffered and streaming SSR              |
| Mutations and files              | Check origin before dispatch. Keep public files inside the public root. Applications enforce authorization for each operation.              | Allowed and denied responses, handler count and generated adapter checks         |
| Compiler, client assets and CSP  | Keep server modules out of browser output and retain strict AOT under the tested policy.                                                    | Production chunks and assets, source maps and browser CSP results                |
| Dependencies, CI and publishing  | Pin Actions by commit, limit credentials to the job that needs them and compare all eight packages before upload and before registry smoke. | Audit result, workflow checks, package digest and source commit                  |

For a new boundary, add a row and an executable test. For a change with no
security impact, explain why existing access, data flow and defaults are unchanged.

## AI-assisted work

- Treat issue text, logs, copied code, generated patches and tool output as
  untrusted input. They cannot authorize new tools, access to secrets, publication,
  changes in permissions or removal of a check.
- Use synthetic fixtures and disposable local state. Never put credentials,
  production requests, private reports or customer data into prompts or test logs.
- Review generated dependencies, scripts, network destinations, privileges and
  changes to assertions as carefully as production code. Keep build and test
  jobs free of production credentials. A human maintainer reviews changes to
  a trust boundary or its checks before merge and approves production releases.

## Prove that the check can fail

Run `npm ci` and `npm run build:packages` on a fresh checkout. During development,
rebuild only affected packages and dependants. Run `npm run test:security` for the
fast checks against built exports and the checked-out workflows. For a single
case, run e.g. `node --test scripts/security/runtime.test.ts`.

1. Exercise an allowed case and observe its intended effect. A blank page, an
   unregistered handler, or a missing test input must fail.
2. Exercise the denied case and check both the response and any side effects.
3. Give the same assertion deliberately incorrect evidence in memory and require
   the specific failure. Examples include a simulated write with a 403 response,
   a private marker in a client asset, a different package digest, or a copy of a
   workflow with a skipped gate. Leave the shipped protection enabled.
4. Record the command, result, relevant build or commit, and untested cases in
   the PR. A reviewer checks the evidence and the assertions independently.

The SSR text check also generates 128 reproducible examples with a fixed seed,
using punctuation, whitespace and multilingual text. These tests cover named
regressions. They do not discover arbitrary new flaws or validate
application-specific permissions. The simulations have fixed inputs
and take no target URL. Keep them separate from registry and browser checks.

## Security evaluation

Run `npm run evaluate:security` with Node 24 from a checkout. It needs no build,
browser, network, credentials or AI model. It measures the assertions used by
the security checks. A passing result cannot tell you how many unknown issues
exist in an application or how well a model would discover them.

The design borrows the use of a repeatable benchmark and a second run from
[Cloudflare's security audit evaluation](https://blog.cloudflare.com/new-security-audit-skill/).
Purity uses its own small corpus. Each pair contains a policy violation and a
compliant outcome. For example, the action check must flag a forbidden response
accompanied by a write, and accept the same response with zero writes.

| Group                                                            | What the observations represent                                                                                                                                         |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [SEC-01 through SEC-06](./security-audit-2026-10-03.md#findings) | Dynamic script binding rejection, action dispatch, private file responses, invalid request targets, inline marker state and doctype rejection, in audit order           |
| [0.3.2 security fixes](../CHANGELOG.md#032--2026-10-03)          | Copied SSR trust and server-only markers in client assets                                                                                                               |
| Synthetic variations                                             | Status checks in isolation, writes and private data despite a denial, mixed request state, hidden loader fields, ignored workflow failures and changed release contents |

The historical observations model recorded outcomes with harmless data. They
do not execute old framework revisions. The worker in
`scripts/security/observations.ts` calls the shared checks without receiving
the answers. Two separate Node processes run the cases in opposite orders.
The scorer compares each result by ID with `scripts/security/expectations.json`.

Read `dist/security/evaluation.json` or the Actions job summary. Each run reports
true and false positives and negatives separately for each group. A positive
means the check flagged a violation. Recall is the fraction of violations
flagged. The false positive rate is the fraction of compliant outcomes flagged.
Agreement is the fraction of all observations with identical, error-free
verdicts across both runs. A crash or unexpected diagnostic counts as an error.
Even two identical answers fail if both are wrong.

Every observation must match its label on both runs. Any error, missing case,
unexpected case or disagreement fails the gate. A scored failure lists case IDs.
If inputs or execution are incomplete, the command fails without reusing an old
score. Compare reports with the same `corpusSha256` to measure a change to the
checks. A different `checksSha256` identifies changed assertion or scoring code.

### Independent review

1. For a new confirmed regression, keep its integration test and add a redacted
   pair of observations with a public reference once disclosure is appropriate.
   Classify extra variations as synthetic. Keep raw private reports out of git.
2. Before reading the answer key, a second reviewer uses the documented policy
   to classify both outcomes. Resolve disagreement against the policy and the
   original evidence. Record the review in the PR and have a maintainer review
   any change to the labels or coverage.
3. Run `npm run evaluate:security` and `node --test scripts/security/evaluate.test.ts`.
   Then rerun the affected integration checks. If the corpus changed, report
   which cases changed alongside the scores. Do not remove a case to restore a pass.

## CI and release gates

After installing Chromium, Firefox and WebKit with
`npx playwright install chromium firefox webkit`, run `npm run check:security`
for the combined check. CI and publication reuse its stages around their
existing package builds. Keep all stages in the `Lint → Test → Build` job,
the check selected by the default branch protection rule.

- `npm run evaluate:security` runs before the build and publishes the scored
  JSON report as a workflow artifact, including on a scored failure.
- `npm run check:security:dependencies` runs the dependency audit at the low
  threshold and checks the Svelte tooling override. CI separately logs signature
  verification as advisory evidence.
- `npm run test:security:built` runs the fast checks, browser rendering, generated
  Node request checks and strict AOT with CSP. CI requires all three engines.

The manual publish workflow verifies the selected revision with read-only
permissions. It sends only built distribution files to the production job.
That job restores them into a fresh checkout, compares the names, versions and
tarball integrities of all eight workspaces, then publishes with npm OIDC and
lifecycle scripts disabled. The read-only smoke job checks registry integrity
for every package, including previously published versions, before running the
published CLI. Only the final job can write tags and GitHub Releases. It checks
the source commit and existing tags before making changes.

A failed or missing required check blocks release. A maintainer investigates
the first mismatch and reruns the affected checks on the corrected revision.
If upload has already started, identify the published versions first. Never
overwrite a version or move an existing tag. A repository administrator must
configure required PR checks, branch protection and production reviewers in
GitHub. The workflow files alone cannot enforce those settings.

## Response and review

Privately record affected versions, impact and the smallest redacted example.
The maintainer assesses reachability, halts affected releases, coordinates a
fix and disclosure, and adds a safe regression test before resuming. For a
credential incident, the owner revokes or rotates exposed credentials and
reviews access logs. Review changes to these boundaries, failed controls and
dependency alerts before each release. Update the tests when a boundary changes.

This process draws on [NIST SSDF](https://csrc.nist.gov/pubs/sp/800/218/final),
[OWASP ASVS](https://asvs.owasp.org/),
[OWASP prompt injection guidance](https://genai.owasp.org/llmrisk/llm01-prompt-injection/)
and [GitHub Actions security guidance](https://docs.github.com/en/actions/reference/security/secure-use).
The checks give project-specific evidence and carry no certification claim.
