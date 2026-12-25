# 0064: Scope async routes to a server render session

**Status:** Proposed
**Date:** 2026-12-25

## Context

[ADR 0025](./0025-async-route-composer.md) keys an `asyncRoute` view factory
by prefix and pattern. In a single render, two outlets for `/items/:id` with
IDs `42` and `84` both displayed `42`. String and streaming SSR each ran only
the first loader.

## Decision

The [router](../../packages/router/src/async-route.ts) assigns a resource key
within each SSR session. It identifies a route by its boundary path, outlet
prefix, pattern, page file, ordered layout files, page and layout loader flags,
error boundary file and parameter pairs sorted by name. The mapping survives
render retries. A parameterless root route keeps its original prefix and
pattern key when available. Other instances receive a session-local suffix.

For custom `request` factories, the router counts occurrences within each
otherwise identical group on each pass. This isolates overrides from the
default request and from one another without inspecting request URLs,
headers or bodies. Give each such outlet a stable, unique `keyPrefix` if
the group can reorder, grow or shrink between passes.

## Consequences

The [regression tests](../../packages/router/tests/route-identity.test.ts)
render `42, 84, 42` with one load per ID in both modes. Separate requests
and sibling Suspense boundaries own separate work. The session retains a
mapping for each distinct identity until the render ends.

The view factory stays on the server. The router does not automatically
serialize loader results or response metadata into hydration scripts.
Client loaders still run during hydration. Any data a view renders into
HTML is visible to the browser.

## Alternatives considered

Requiring a prefix for every parameter value leaves the default collision
in place. Using request or function references loses reuse when a render
pass creates fresh objects.
