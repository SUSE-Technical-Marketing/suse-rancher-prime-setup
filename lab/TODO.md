# Lab engine: TODO

Written 2026-12-16, for picking the work up in a new session or handing it to other agents.
Paths are relative to `lab/`.

## 1. Where this comes from

We compared the engine with other projects and take selected ideas from them. We keep our own model
(typed, declarative, previewable, one Pulumi graph).

| Compared with | Analysis | Plan |
| --- | --- | --- |
| [lab-in-a-box](https://github.com/suse-technical-marketing/lab-in-a-box): Python, KVM, Harvester and 8 clouds, 102 add-ons | [shared doc](https://claude.ai/artifact/Js7df1nNqAchg8KSBc2V3h) (needs access; what matters is copied into §6 to §8 here) | `DESIGN.md` §18 (phases 0 to 5) |
| [suse-ai-factory-cloud-providers](https://github.com/e-minguez/suse-ai-factory-cloud-providers) and [suse-ai-factory-baremetal](https://github.com/e-minguez/suse-ai-factory-baremetal) | `docs/analysis/suse-ai-factory-repos.md` | `docs/plans/ai-factory-learnings.md` (phases A to F) |

"§18 phase 2" means the DESIGN plan; "phase C" or "B1" means the AI Factory plan. Read the named
section before starting an item. This file has the status, order and traps; the plans have the why.

## 2. State of the repo

- Branch `feat/lab-backend-seam`, [PR #4](https://github.com/SUSE-Technical-Marketing/suse-rancher-prime-setup/pull/4)
  into `main`, open. CI (workflow `lab`) passed on `eaf4604`.
- On 2026-12-16 `mise run typecheck` and `mise run test` pass.
- **Nothing built on this branch has run against real infrastructure.**
- Out of date: `DESIGN.md` §18.7 and the shared doc say CI has not run on GitHub. It has.

## 3. Latest commits

On 2026-12-16, after `eaf4604`. Check `git status` to see whether they are pushed.

- B3, a `gpu-operator` ChartProfile next to the Fleet profile of the same name. A cluster's Fleet
  profiles now count for its ChartProfiles' `requires` and `conflicts`. Not run on a GPU.
- A fix: a Harvester without a `url` crashed profile resolution.
- Fixes from a `/code-review` of the whole branch: `keycloak` made its Secrets and volume after a
  release that waits for them; `lab reap` could break a running `up`, counted the ttl from a
  `preview`, and stopped at the first bad lab; `destroy --check` exited 1 for an unreachable
  Harvester; quotes in Keycloak passwords broke the realm; `rancherUrl` without `clientSecret`
  passed; the UI had no `ttl` field (built, not looked at in a browser).
- This file.

## 4. How to work here

**Commands** (run in `lab/`):

| Command | What |
| --- | --- |
| `mise run typecheck`, `mise run test` | Both must pass before a commit |
| `mise run lab -- validate\|plan\|preview\|up\|destroy <lab.yaml>` | `validate` and `plan` are offline; the rest touch real sites |
| `mise run profile-types` | After changing a profile's settings |
| `mise run crds` | After changing `packages/crds/crd-sources/` |
| `mise run build` in `ui/` | After changing `ui/src`: the UI server serves `ui/dist` |

**Rules from the user:**

- Tooling is bun and mise. Ask before changing a package manager, runtime or install task.
- If mise can't install a tool, report it and wait. No corepack, npx or other fallback.
- Analysis and design documents are Markdown files in the repo.
- Don't run `up` or `destroy` on real infrastructure without being asked.

**Testing without special hardware:** `Machine` (SSH) code is tested with bare VMs from one lab,
targeted by `Machine` documents in a second lab. No physical machine is needed.

**Traps:**

- DGX Spark (`labs/asgard-odin*.yaml`): aarch64 Tumbleweed with the NVIDIA driver preinstalled
  (GPU operator `driver: false`), and CPU and GPU share memory. vLLM at 0.6 hung the host; use 0.5
  with `dropCaches`. SUSE AI's collector image is amd64 only.
- Don't switch a running lab from staging to production Let's Encrypt: it replaces downstream
  providers and everything on them. Rebuild.

**Adding a profile** (the method used for Keycloak and gpu-operator): YAML in `catalog/charts/` and
`catalog/profiles/`, `mise run profile-types`, resolver tests, a Pulumi-mock test,
`helm template` against the real chart, the row in `DESIGN.md`, and the profile lists asserted in
`packages/schema/test/profiles.test.ts`, `resolve.test.ts` and `program/test/builders.test.ts`.

**Adding a host or site kind:** the registries in `packages/backends` are typed over every kind, so
the compiler lists what is missing. See `DESIGN.md` §18.2 and §18.3.

## 5. Decisions waiting on the user

| Decision | Blocks | Recommendation |
| --- | --- | --- |
| Elemental images as a way to boot hosts: yes, no, later | F2 | Later, only if a demo needs it |
| Second cloud after EC2: Hetzner, or exoscale, vultr or evroc (which the cloud repo covers) | §18 phase 3, E3 | None made |
| release-please and Conventional Commits for `lab/` | Nothing else | None made |
| May a `kvm-host` profile install libvirt on a `Machine`? (`destroy` would leave it) | Part of §18 phase 2 | Until decided: a precondition checked by preflight |
| LDAP image: 389-ds, legacy Bitnami, or no LDAP | LDAP profile | Deferred |
| Put lab-in-a-box's add-on gap list into DESIGN as §18.8? | Nothing (§8 here holds it) | None made |

## 6. Work that can start now

Roughly in the recommended order. "Live" is what needs real infrastructure before the item counts
as done.

### 6.1 GPUs (phase B, 3 to 4 days)

- [ ] **B1. `gpus: [{ device, count? }]` on `HarvesterVM`.**
  `packages/schema/src/schema.ts`: add to `HarvesterVMSpec` only, not `VmCommon` or `HostInput`
  (cloud VMs get GPUs from an instance type). `packages/harvester/src/vm.ts`: one
  `domain.devices.hostDevices` entry per device instance. Pass it through
  `program/backends/harvester.ts`. Check the composer form. Schema test and Pulumi-mock test.
- [ ] **B2. A host with GPUs provides `gpu`** (after B1). `packages/schema/src/phases/hosts.ts` and
  `profiles/rules.ts`. `vllm` has no `requires` today: it waits for the GPU operator's
  ClusterPolicy at install time. Adding `requires: [gpu]` must keep the DGX working, so a `Machine`
  (or a custom cluster made of them) needs a way to declare a GPU, for example `provides: [gpu]`.
- [ ] **B4. GPUs in Rancher-provisioned Harvester clusters.** First look: the
  `harvesterconfigs` CRD in `packages/crds/crd-sources/` has a `vgpuInfo` string; I saw no PCI
  passthrough field. So vGPU is probably possible through `packages/schema/src/clusters/harvester.ts`
  and PCI is not. Confirm before designing.
- [ ] **B5. Example "inference in a box"** (after B1 to B3): one `HarvesterVM` with a GPU running
  rke2, rancher, ai-factory and gpu-operator, in `examples/`, covered by `cli/test/examples.test.ts`.
- Live: a Harvester with a GPU; `nvidia-smi` works in a pod. Also unproven there: whether NVIDIA's
  driver installs on our `sles-16` image (the cloud repo needed a precompiled driver override), and
  whether GPU nodes need a bigger root disk.

### 6.2 Preflight checks (phase C, 3 to 5 days)

- [ ] **C1.** `SiteBackend.preflight(lab, ctx) → Diagnostic[]` in `packages/backends/src/index.ts`.
  `up` and `preview` run it after login and before Pulumi; `validate --online` runs it alone;
  `plan` stays offline. Libvirt (§18 phase 2) reuses this.
- [ ] **C2. Harvester** (`cli/src/harvesters.ts`): storage class and networks exist; GPU resource
  names are allocatable; CPU and memory fit (warning only); each cloud-init Secret under 1 MiB
  (also checkable offline).
- [ ] **C3. AWS** (`cli/src/aws.ts`): instance type offered in the zone; vCPU quota for the family;
  the OS profile's AMI exists in the region.
- [ ] **C4.** Tests against fake API responses, as the leftover tests do.
- Live: Harvester and AWS logins. Done when an unavailable instance type fails before anything is
  created, naming `DownstreamCluster/<name>.spec.pools[0].instanceType`.

### 6.3 Cost estimate (phase D, 3 days)

- [ ] **D1.** `lab cost <lab.yaml>` in new `cli/src/cost.ts`: EC2 pools, EKS, NAT gateways and load
  balancers we create; on-premises hosts listed as 0; prices from the AWS price list, cached, with
  an offline file for tests and air-gap; per resource and, with `ttl`, total to expiry. Always say
  it is an estimate.
- [ ] **D2.** One cost-per-hour line in `lab plan` for labs using a cloud site.
- [ ] **D3.** Snapshot tests with a fixed price file over the example labs.
- Live: compare a total by hand with the AWS price page.

### 6.4 Write the provider findings into DESIGN (phase E, 1 day, writing only)

- [ ] **E1. libvirt** (into §18 phase 2): UEFI, q35, virtio, `host-passthrough`, `qemu:///system`;
  disk = qcow2 copy of the cached image, resized before first boot; delete with
  `--remove-all-storage`; `52:54:00` MACs derived from lab and host name.
- [ ] **E2. Harvester:** check our backend against the 1 MiB Secret limit, guest-agent address
  leases (`packages/harvester/src/vm.ts`), an API certificate with only IP SANs, and MetalLB as the
  only announcer of a VIP. Each becomes a test or a known limit.
- [ ] **E3. Clouds** (waits on the second-cloud decision): user-data size as a backend trait (EC2
  16 KiB, so gzip or check before `Ec2VM` lands; exoscale about 24 KiB, gcp 256 KiB, oci about
  22 KB), and the cloud repo's per-provider ADRs as starting notes.
- [ ] **E4.** Design note: sslip.io names with HTTP-01 for labs without a domain, as a DNS profile.
- [ ] **E5.** First compatibility-matrix entry (§18 phase 5): Rancher 2.15.1, turtles-providers
  307.0.8+up0.27.0, CAPI 1.13.3, CAPRKE2 0.25.0, CAPM3 1.13.2, RKE2 1.36.3. Known failure: with an
  older Rancher, Turtles pins a CAPI provider version the chart doesn't ship.

### 6.5 Profiles from the lab-in-a-box gap list

- [ ] `argocd` ChartProfile from Application Collection (chart `argo-cd`, 10.11.7 at analysis time;
  check for newer), `targets: [host, cluster]`.
- [ ] An `llm-providers` setting (a table of base URLs and keys) for Open WebUI and the Rancher AI
  agent.

## 7. §18 phases still open

| Phase | State | To do | Needs |
| --- | --- | --- | --- |
| 0, 1 | Done | Leftovers below | |
| 2 libvirt | Not started | See below | A KVM machine |
| 3 clouds | Not started | `Ec2VM` (reuses `AwsSite`), `HetznerSite` and `HetznerVM`, Route53 and Cloudflare DNS profiles | Schema and plan tests can start; live needs credentials |
| 4 lifecycle | Partly: `examples`, `--example`, `ttl`, `reap` | `lab stop` and `lab start`; `lab convert` (once a second VM kind exists) | Stop/start: only testable live on Harvester |
| 5 multi-site | Not started (Keycloak and Rancher SSO filled one catalog gap) | WireGuard overlay (after 2 and 3), version matrix (E5), more catalog, CI per backend | |

**§18 phase 2, in order:**

- [ ] One-day spike: Pulumi libvirt provider or `virsh` over SSH (default: SSH).
- [ ] Move the Harvester network knowledge behind its backend: `phases/hosts.ts`, `phases/checks.ts`,
  `profiles/rules.ts`, `program/index.ts`, and the composer's host form.
- [ ] `LibvirtSite` (names a `Machine`, `driver: qemu` only) and `LibvirtVM`; bridge networking with
  fixed addresses first; dnsmasq or RouterOS DNS; image cache; ownership by domain metadata;
  `via: site` jump host; `leftovers()`; preflight (C1).
- Done when `rancher-harvester-rke2` with its `harvester:` references changed runs on one KVM box and
  `destroy` leaves nothing.

**Left from phase 1:** a Harvester is still exclusive to one lab (its DHCP and DNS add-ons and
default storage class have one owner; sharing needs reference counting that isn't designed).

## 8. Live checks owed, and later ideas

**Built but never run for real:**

- [ ] `keycloak` and `rancher-sso`: the most useful single run. The `keycloakoidc` AuthConfig fields
  and the `cattle-global-data` secret follow Rancher conventions from memory.
- [ ] `lab reap` on an expired lab, and `destroy --check` exit codes (0 clean, 1 leftovers,
  2 usage, 3 couldn't check). AWS-only labs have no claim, so nothing else lists them.
- [ ] An example lab end to end with `--example`.
- [ ] An `up` of an existing lab after the phase 1 refactor (only plan snapshots prove it unchanged).
- [ ] `gpu-operator` ChartProfile on a GPU.
- [ ] `examples/ai-factory-gpu.yaml`: blocked. `public-ingress` is a placeholder
  (`status: planned`), so `preview` and `up` refuse it. It waits on the user's Cloudflare Tunnel
  operator, built outside this repo. Then: a real `public-ingress` profile installing it, with
  production Let's Encrypt and Rancher `agent-tls-mode: system-store`.

**Phase F, later:**

- [ ] **F1. `metal3` downstream cluster** (after §18 phase 2, 2 weeks or more): `metal3` and
  `capi-providers` profiles, a `BareMetalHost` kind (BMC, boot MAC, root device hints),
  `clusters/metal3.ts`, and a `sushy-tools` profile with empty `LibvirtVM`s as emulated hardware.
- [ ] **F2. Elemental images** (only if decided yes): an image-building OS profile, a build VM on
  the site, Ignition instead of cloud-init. Spike on Harvester first.

**lab-in-a-box add-ons we don't have** (matched by name only, so verify before building):

- Security: NeuVector (check our `security` profile), complianceascode, deliberately insecure apps.
- Mesh and observability: istio, linkerd, grafana, prometheus, fluentd.
- Platform: trento, uyuni. Data: postgresql, mariadb, milvus, qdrant, weaviate (we have
  `cloudnative-pg`). Delivery: jenkins. Registry: Harbor (check our `private-registry`). Identity:
  openldap, ds389.
- Not taking: its ~30 LLM-provider add-ons (one setting instead), consumer apps, ISO and desktop
  items, translated docs, the imperative script contract. Breadth stops at libvirt, EC2 and Hetzner
  until all three are in real use.

## 9. Splitting the work across agents

- **Start from this branch** (or `main` once PR #4 is merged): a fresh worktree sees only committed files.
- **Independent:** B1, D, E, `argocd`, `llm-providers`.
- **Share files, so sequence them:** B1 → B2 → B5. C1 before C2, C3 and §18 phase 2. Any two new
  profiles both edit the profile lists in the tests, `DESIGN.md` and the generated settings.
- **Give each agent:** this file, its item's plan section, §4's rules, and the done-when condition.
- Tick the box and note "not run live" where that is true.
