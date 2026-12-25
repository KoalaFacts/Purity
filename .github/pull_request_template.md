## Change and verification

Describe the user-visible change, the targeted checks run, their results and any gaps.

## Security review

<!-- Report suspected vulnerabilities privately via SECURITY.md. Omit secrets and private evidence. -->

- Which data, permissions or trust boundaries changed? If none, explain why.
- For each changed boundary, what is allowed, what is rejected, and which simulated failure did the check catch?
- If a check or evaluation case changed, record the two-run results, changed case IDs and independent review of the expected outcomes.
- Which generated code, dependencies, workflow permissions or test assertions need maintainer review?

See [security engineering](https://github.com/KoalaFacts/Purity/blob/main/docs/security-engineering.md).
