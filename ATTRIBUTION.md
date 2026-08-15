# Attribution

## HydraDB

[HydraDB](https://github.com/hydra-db/hydradb) — the graph database this project is
built on — is licensed under **AGPL-3.0** and developed by the HydraDB team.

Sightline is a **separate application** that communicates with HydraDB over the network
using the Bolt and HTTP protocols. It does not link against, vendor, fork, embed, or copy
HydraDB source code, and no HydraDB code is present in this repository. HydraDB is
consumed as a running service, obtained as the published container image
`ghcr.io/hydra-db/hydradb`.

That network boundary is why this repository can carry a permissive Apache-2.0 licence
while HydraDB remains AGPL-3.0.

## Data sources

| Source | Used for | Terms |
|---|---|---|
| [deps.dev](https://deps.dev) (Google) | Pre-resolved transitive dependency graphs, publish times, deprecation, advisory keys, CVSS metadata | Public API, no authentication |
| [npm registry](https://registry.npmjs.org) | Package maintainers | Public API, no authentication |
| [OSV](https://osv.dev) | Advisory identifiers and descriptions, reached via deps.dev | Open data |
| [GitHub Security Advisories](https://github.com/advisories) | GHSA identifiers, reached via deps.dev / OSV | Open data |

Every HTTP response is cached to disk, both to make ingest re-runnable and to avoid
unnecessary load on public infrastructure.

## Analysed repositories

| Repository | Licence | Used for |
|---|---|---|
| [directus/directus](https://github.com/directus/directus) | GPL-3.0 / BSL | Its `pnpm-lock.yaml` only, as blast-radius demo data. No source code is analysed, copied, or redistributed. |
| `cattery-server` | Author's own project | Reachability demo target |

## Libraries

| Library | Licence | Used for |
|---|---|---|
| [neo4j-driver](https://github.com/neo4j/neo4j-javascript-driver) | Apache-2.0 | Bolt client for HydraDB |
| [TypeScript](https://github.com/microsoft/TypeScript) | Apache-2.0 | Code graph extraction via the compiler API |
| [Fastify](https://github.com/fastify/fastify) | MIT | HTTP API |
| [React](https://github.com/facebook/react) | MIT | UI |
| [Vite](https://github.com/vitejs/vite) | MIT | UI build and dev server |
| [Tailwind CSS](https://github.com/tailwindlabs/tailwindcss) | MIT | UI styling |
| [yaml](https://github.com/eemeli/yaml) | ISC | `pnpm-lock.yaml` parsing |
| [p-limit](https://github.com/sindresorhus/p-limit) | MIT | Rate-limiting outbound HTTP |

SQLite is used through Node.js's built-in `node:sqlite` module rather than a third-party
binding, so no native dependency is added.

## Notes

The demo's symbol-level vulnerability mapping is derived: public advisory data names
affected *packages and versions*, not affected *functions*. Sightline treats every
exported symbol of an affected version as vulnerable. This is stated in the README's
Limitations section and is deliberately conservative — it over-reports reachability
rather than under-reporting it.
