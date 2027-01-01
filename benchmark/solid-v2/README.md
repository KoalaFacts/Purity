# Solid comparison inputs

SV2-001 and SV2-015 use the benchmark workspace and the root npm lock.
The [target](./target.json) names the client runtime and build packages.
The runtime must resolve to one stable v2 release. The compiler and Vite
plugin follow their own releases. Dependabot groups the Solid dependencies
in weekly updates. Review and rerun the comparison before merging upgrades.

See the [benchmark guide](../tools/README.md#cross-framework-comparison)
for commands, scope and required checks. A build writes the resolved versions,
integrities, hashes and resolved build settings to `benchmark/dist/solid-target.json`.
The comparison checks reject stale locks and unminified profile builds.

The [original rc.18 target](./observations/rc18-target.json), reactive traces
and dated reports retain their original inputs. The [old isolated fixture](https://github.com/KoalaFacts/Purity/tree/e966a7c7c5295380efdcff293a58e5c1acd166a3/benchmark/solid-v2/app-fixture)
can reproduce earlier inputs. Do not mix those results with a new run.
