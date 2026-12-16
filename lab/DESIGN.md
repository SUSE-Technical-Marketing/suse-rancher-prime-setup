# Lab engine — design

Status: M0, M1, M2 (Rancher on a lab VM), M4 (metal clusters) built, and most of M3 (Rancher-provisioned
clusters on Harvester, EC2, EKS, k3k). Open: the Multi-Linux Manager profiles (M6). Next: more VM
backends than Harvester (§18).

A config-driven way to build complete demo/lab environments on SUSE Virtualization (Harvester):
describe a lab in one YAML file, run one command, get VMs, Kubernetes, Rancher, Multi-Linux
Manager, an air-gap registry, and downstream clusters — and tear it all down again just as easily.

This lives in `lab/` and is **independent of `pulumi/`**. The existing setup is not modified; useful
code from `pulumi/modules` is ported (copied and adapted), not imported.

---

## 1. Goals and non-goals

**Goals**

- A lab is fully described by a single YAML file. Mixing and matching setups means editing YAML,
  not TypeScript.
- One command to create, preview, inspect and destroy a lab. No `pulumi stack` / `pulumi config`
  for users.
- A lab owns everything on the Harvester machines it uses, including base resources (networks,
  images, add-ons). `destroy` leaves those Harvesters clean.
- One lab may span several Harvester machines.
- Lab files contain no secrets and can be shared.
- Supported building blocks (v1): Harvester VMs and existing SSH hosts; openSUSE/SLES/SL Micro/
  Ubuntu/Rocky guests; k3s/RKE2; Rancher (plugins, Fleet); Rancher-provisioned clusters on
  Harvester clusters and metal clusters on existing machines; Hauler; Multi-Linux Manager server + clients.

**Non-goals**

- Several labs sharing one Harvester at the same time. One Harvester runs one lab. (Other kinds of site
  host many labs, §18.3.)
- Managing application workloads. Apps stay in Fleet (`apps/` + GitRepos); the lab only
  bootstraps Fleet.
- Long-lived production environments, upgrades in place, or day-2 operations beyond re-running
  `up`.
- A general-purpose plugin system. New kinds of profile are added in TypeScript by maintainers.

---

## 2. Principles

1. **One lab per Harvester, lab owns all of it.** Base resources are created by the lab and removed
   by `destroy`. Nothing on a Harvester is `retainOnDelete` unless a field explicitly asks for it.
2. **Config over code.** The YAML is the interface. The TypeScript engine reads it, validates it,
   and builds components. Users never write TypeScript.
3. **Fail before creating anything.** Every reference (host, harvester, OS, secret, profile
   dependency) is checked up front with readable errors (`hosts.sles-01.profiles.mlm-client.server:
   host "mlm" has no mlm-server profile`).
4. **Hosts are machines, profiles are what runs on them.** A host's name is its DNS name. Profiles
   (`k3s`, `rancher`, `hauler`, `mlm-server`, ...) are attached to hosts and may depend on each other.
5. **Unique names by construction.** Every Pulumi resource name is derived from the lab entry it
   belongs to (`<host>/<thing>`, `<harvester>/<thing>`). No fixed names, so two VMs or two
   Harvesters can never collide.
6. **Components talk through small value types**, not through each other's internals (§7.3). Any
   component that produces a `ClusterAccess` can feed any component that needs one.
7. **Versions are centralised** in one engine `versions.ts`, overridable per lab under `versions:`.

---

## 3. User workflow

```bash
cd lab
mise install                      # node, bun, pulumi
mise run lab -- validate labs/rancher-airgap.yaml   # schema + reference checks, no Pulumi
mise run lab -- plan     labs/rancher-airgap.yaml   # print the resolved graph (hosts, profiles, order)
mise run lab -- preview  labs/rancher-airgap.yaml   # pulumi preview
mise run lab -- up       labs/rancher-airgap.yaml   # create / update
mise run lab -- outputs  labs/rancher-airgap.yaml   # URLs, addresses, kubeconfig paths
mise run lab -- destroy  labs/rancher-airgap.yaml   # remove everything
```

`outputs --write-kubeconfigs` writes each cluster's kubeconfig to
`~/.kube/lab-<lab>-<cluster>.yaml`.

---

## 4. Directory layout

```
lab/
  DESIGN.md
  mise.toml                 # node, bun, pulumi; tasks install (bun install) first
  package.json              # workspace root: workspaces packages/*, cli, program (bun)
  cli/                      # `lab` command: Automation API driver, secret resolution
  program/                  # the Pulumi project (Pulumi.yaml) the CLI runs
  packages/
    schema/                 # lab YAML schema (zod), loader, validation, reference resolution
    core/                   # waitFor, KubeWait, RancherClient, ssh/command helpers, naming, opts
    crds/                   # typed CRD classes, generated with crd2pulumi from crd-sources/
    os/                     # cloud-init builders per OS family (suse, rhel, debian)
    harvester/              # Harvester base, VMs, images, networks, add-ons
    kubernetes/             # k3s/RKE2 install on hosts, kubeconfig retrieval, HelmApp, Hauler
    apps/                   # cert-manager, Sprouter, Traefik, Outrider, observability, ...
    kube/                   # Kubernetes and Rancher API clients, polling
    aws/                    # AWS sites: network, pinned values
    backends/               # the host and site backend contracts (§18): HostBackend, SiteBackend
    rancher/                # Rancher install, plugins, Fleet, Harvester import, downstream clusters
  catalog/                  # built-in defaults as data (§16): components/, plugins.yaml, secrets/, fleet/, os/ (§6)
  labs/                     # example lab files (the four reference labs, §13)
```

Packages are consumed as TypeScript source: no `main: bin/...`, so there is no stale build output
(the problem fixed in `pulumi/` earlier).

---

## 5. Lab file reference

> **File format (§17).** The examples here show a lab in the compact, single-map form. In a lab
> file the lab-wide fields are the `Lab` document's `spec`, and each entry under `harvesters`,
> `hosts` and `downstream` is a `Harvester`, `HarvesterVM` (`harvester:` instead of `on:`),
> `Machine` (`on: ssh`) or `DownstreamCluster` document. See `lab/labs/` for real files.

### 5.1 Top level

```yaml
lab: rancher-airgap            # unique name; also the Pulumi stack name
domain: lab.geeko.me           # base DNS domain for every host
ttl: 8h                        # optional: how long the lab is meant to live from its first `up`; `lab reap` destroys it after that
tls:
  acme: letsencrypt            # an AcmeServer (letsencrypt, letsencrypt-staging) or none
  email: me@example.com
  cloudflare: "{{ secrets.cloudflare.token }}"

ssh:                           # default login installed on every VM
  user: jeroen
  publicKey: { file: ~/.ssh/id_ed25519.pub }
  privateKey: "{{ secrets['ssh-key'] }}"

catalog:                       # optional overrides of the engine's defaults (§16)
  components:
    rancher: { version: v2.15.2 }
    k3s: { version: v1.36.4+k3s1 }

harvesters: { ... }            # §5.2
hosts: { ... }                 # §5.3
downstream: { ... }            # §5.5
os: { ... }                    # optional extra/overridden OS profiles, §6
images: { ... }                # optional image sources per OS, §6
```

**Secrets are templates.** Anywhere a secret is accepted, the value is a Jinja2 template over the
personal config's `secrets` (§10): `"{{ secrets.appco }}"`, or with brackets for a name with a dash,
`"{{ secrets['ssh-key'] }}"`. A secret can be a map: one holding a username and password is used
whole where a field takes credentials (`credentials: "{{ secrets.harbor }}"`), or by field
(`"{{ secrets.scc.password }}"`); AWS keys are a map with `accessKey` and `secretKey`
(`credentials: "{{ secrets.aws }}"` on an AwsSite, or `"{{ secrets.aws.accessKey }}"`). A path goes
deeper into nested maps: `"{{ secrets.cloudflare.tunnel.token }}"` for a field, or
`credentials: "{{ secrets.infra.harvester }}"` for a map inside one. Text around it is fine (`"Bearer {{ secrets.token }}"`). The lab file only names secrets; values come from the
user's environment (§10).

**References to the lab.** Any string in the lab file's Lab document and its Harvester, AwsSite,
HarvesterVM, Machine and DownstreamCluster documents (in the file or one it includes) can refer to
`lab`: the Lab document's spec with its `name`, as profile templates see it (§17). So
`hosted-domain: "{{ lab.domain }}"`, `address: "nuc.{{ lab.domain }}"`, `"{{ lab.tls.email }}"`,
`"{{ lab.ssh.user }}"`. For values of your own, the Lab document has `vars`: any keys at any depth
(`vars: { team: tmm, dns: { zone: geeko.me } }`, then `"{{ lab.vars.dns.zone }}"`), checked like the
rest; profiles' chart values and OS profiles' cloud-init see `lab.vars` too, and a secret in it
(`token: "{{ secrets.tok }}"`) is fetched like any other. The personal config's `vars` are defaults
for every lab's: merged under the Lab document's own key by key (maps merged, the lab's values
winning), before it's rendered, so they can refer to `lab` and secrets too and a lab can override
any of them; a problem in a var only the personal config has is reported there, naming the lab. The Lab document is rendered first, and its values can refer to each other at any depth, in any
order (`a: x`, `b: "{{ lab.vars.a }}-y"`, `c: "{{ lab.vars.b }}-z"`): it's filled in round by round,
each round the values whose references are done. A circle is an error at each value in it, naming
its links (`lab.vars.a → lab.vars.b → lab.vars.a`), and a value waiting on one with a problem says
so. The other documents see it rendered, with its schema defaults (`lab.tls.acme`). They're rendered when the file loads, before
the documents are checked, so a rendered address is checked as an address. A reference to anything
the Lab document doesn't have (`lab.spec.domain`, `lab.tls.mail`, a bare `domain`), even under a
`default` filter, is an error at that field naming what it does have, never left in the lab as text. Values using secrets are rendered
later, with the secrets (§10): in one that uses both, the `{{ … }}` blocks with `secrets` stay as
written and the rest is filled in (`"{{ secrets.k }}@{{ lab.domain }}"`); one with `{% … %}` tags
can't be taken apart, so it uses secrets or the lab, not both. A Lab value holding a secret passes
it on as its template (`{{ lab.vars.token }}` is `{{ secrets.tok }}`). Secrets only get their values
in secret fields and chart values; a secret anywhere else (an annotation, an address), written there
or arriving through a reference, is an error, since the lab would use the template as text; catalog documents have templates of their own (§17). A `{{` that has
to stay one is written `{{ '{{' }}`.

`validate` renders each template against placeholders: that checks it and finds which secrets it
uses, and how, so `lab plan` can list them with their shape (a secret used whole is a string; one
used by field is a map with at least those fields, credentials when they're `username` and
`password`; both at once is an error). The CLI checks a map secret has every field the lab uses,
and only those fields travel on to the program. The CLI resolves those
values, and the program renders the templates with them; whatever comes out stays a Pulumi
secret. A plain value in a secret field works, with a warning in a lab file. Templates using
`secrets` are allowed in secret fields, in profile settings (chart values), in catalog inputs and
in OS profiles' `cloudInit`; other strings that aren't templates are left alone. Non-secret file
contents can be pulled in with `{ file: <path> }`.

### 5.2 Harvesters

```yaml
harvesters:
  hv-north:
    url: https://hv-north.lab.geeko.me
    credentials: "{{ secrets['hv-north'] }}"      # { username, password }
    clusterNetwork: mgmt                    # default: the catalog's Defaults (§17)
    storageClass:                           # created by the lab; merged over the Defaults
      name: longhorn-single
      replicas: 1
      parameters: { staleReplicaTimeout: "30", migratable: "true" }   # Longhorn parameters
      imageClass: longhorn-single           # optional: where OS images (and the VM disks cloned from them) live; default `name`
    profiles:                               # profiles on the Harvester itself
      harvester-dns-controller:             # DNS records on your router (§8)
        backend: routeros                   # or glinet
        host: 10.29.100.1                   # the router: an address or a name
        credentials: "{{ secrets.routeros }}" # required; GL.Inet only uses the password
        ttl: 15m                            # optional, as are useTls / tlsVerify
        values: { logLevel: debug }         # any other chart values
    networks:
      default: vlan100                      # network used by hosts that don't name one
      untagged:                             # always present; dhcp optional (existing DHCP server)
        dhcp: { cidr: 10.29.0.0/24, gateway: 10.29.0.1, range: [10.29.0.100, 10.29.0.150] }
      vlans:                                # optional
        - id: 100
          dhcp: { cidr: 10.29.100.0/24, gateway: 10.29.100.1, range: [10.29.100.100, 10.29.100.150] }
          loadBalancer: { range: [10.29.100.200, 10.29.100.220] }   # optional Harvester LB pool
        - id: 120                           # no lab DHCP: the subnet only, for fixed addresses
          cidr: 10.29.120.0/24
          gateway: 10.29.120.1
          dns: [10.29.120.1]                # optional; default the gateway

  hv-south: {}                              # url and credentials from the personal config (§10)
```

Everything here used to be hard-coded in `pulumi/setups/sample-setup/harvester-base.ts`
(`10.29.<vlan>` addressing, `lab.geeko.me`, the RouterOS credentials).

- **DHCP is optional, per network.** A network with `dhcp` gets a vm-dhcp-controller pool; the
  vm-dhcp-controller add-on is installed only when some network has one. Leave `dhcp` out when the
  physical network already has a DHCP server (for example a home router), so the two don't
  conflict, or when its VMs all get fixed addresses (§5.3). A network without `dhcp` can still give
  its subnet (`cidr`, `gateway`, `dns`), which fixed addresses are checked against. VLANs are
  optional.
- **Networks already on the Harvester** can be used by name: a host's `network: default/vlan40`
  attaches it to that NetworkAttachmentDefinition. The lab doesn't create, change or delete it, and
  knows nothing of its addressing.
- **DNS records come from the harvester-dns-controller**, installed only when the Harvester has
  the `harvester-dns-controller` profile. It registers `<host>.<domain>` for the VMs it can see an address for: those on a network
  with lab DHCP. A VM with a fixed address or on a network with someone else's DHCP gets no record
  from it; give it an `fqdn` that resolves elsewhere, or add the record yourself.
- **Load-balancer pools** (`loadBalancer:` on a network) become a Harvester load-balancer IPPool,
  limited to the lab's namespace. Guest clusters on that network with the
  `harvester-cloud-provider` profile take their LoadBalancer addresses from it instead of using
  ServiceLB; the DNS controller points `*.<host>.<domain>` at the load balancer. `cidr` and
  `gateway` default to the network's subnet: its DHCP settings, or on a network without lab DHCP
  its own `cidr` and `gateway` (a network with neither needs them on the pool); the range must
  lie inside the network and outside the DHCP range.
- **Supported Harvester versions: 1.8 and newer** (1.9 is current). The engine reads the version
  when it connects and fails on older versions. Add-on versions are chosen per Harvester minor
  version in `versions.ts`.
- **Where a Harvester's `url` and `credentials` come from.** Either directly in the lab file, or
  from the `harvesters:` section of the personal config (§10) under the same name. Fields in the
  lab file win. This lets a team share lab files while each person points `hv-north` at their own
  machine.

**Image storage and VM disk storage.** Each `VirtualMachineImage` sets both
`spec.targetStorageClassName` and the `harvesterhci.io/storageClassName` annotation to
`storageClass.imageClass` (default: the class the lab creates). The target selects where the image
data lives. The annotation selects the template for the separate, per-image `longhorn-<image>`
StorageClass that Harvester generates for VM disks, including its replica count. Harvester 1.8/1.9
reads that annotation before defaulting it from the target field: setting only the target (or
`spec.storageClassParameters`) can leave the generated class using the cluster default's three
replicas. The webhook fills in `storageClassParameters`, which are immutable and ignored on updates.

VM disk PVCs use the generated class reported in `status.storageClassName`, not the target class.
Downstream pools reference the imported image, so Rancher's Harvester driver uses the same class;
both paths wait for the image to import. An explicit `imageClass` names an existing class, whose
parameters determine the image's disk policy; changing it replaces the image.

**Already-created images and volumes are not repaired by re-running `up`.** Image parameters and
StorageClass parameters are immutable, and changing a StorageClass does not change existing
Longhorn volumes. For a disposable lab, destroy and recreate it with the corrected engine. To keep
data, change each affected volume's replica count to the intended value through Longhorn's UI/API.
That repairs existing volumes only: before creating more disks, also repair the per-image class
using a Harvester-supported procedure, or recreate the image after removing its dependent VMs,
volumes, backups and templates. Do not delete in-use images or PVCs to change a replica count.

**Images are not listed per Harvester.** The engine puts exactly the images needed by the hosts
and downstream pools on each Harvester (§6).

**Default storage class.** The lab's class becomes the Harvester's default during `up`, so PVCs
without an explicit class use its replica policy. Harvester permits only one default: a dynamic
resource records and clears the previous default, the Kubernetes resource creates the lab's class
without a default annotation, and a second dynamic resource promotes it. Preview dry-runs only
the non-default class; it never clears or changes the live default. VMs and downstream clusters
wait for promotion. On destroy, the lab's class is demoted and deleted before the previous default
is restored. The default annotation is managed by the promotion resource, not the Kubernetes
StorageClass resource.

### 5.3 Hosts

```yaml
hosts:
  rancher:
    on: hv-north                 # a harvester name, or `ssh`
    os: leap-16                  # OS profile (§6)
    cpu: 4
    memory: 16Gi
    disk: 100Gi
    network: vlan100             # optional; default = the harvester's default network
    macAddress: 52:54:00:aa:bb:01   # optional; default a random one (a stable one with `ip`)
    ip: 10.29.100.20             # optional fixed address, set in the guest (no DHCP)
    fqdn: rancher.example.com    # optional; default <host>.<domain>
    profiles:
      k3s: {}
      rancher: { plugins: [harvester, kubewarden] }

  nuc-01:                        # an existing machine
    on: ssh
    address: nuc-01.lab.geeko.me # its existing DNS name (or an IP)
    user: root                   # optional; default = ssh.user
    os: sles-16                  # what's installed; its kubernetes part runs over SSH if it runs Kubernetes
    profiles: {}                 # used as a metal-cluster node in downstream.edge
```

- `cpu`, `memory`, `disk` of a Harvester host (and of a downstream pool) default to the catalog's `Defaults` (`vm`: 4 CPUs, 8Gi, 40Gi). There are no size presets.
- A Harvester host's FQDN is `<host>.<domain>`, registered by the DNS controller. Rancher is
  served at that FQDN by default (`https://rancher.lab.geeko.me`). With `fqdn` the host has a name
  outside the lab (`gitlab.example.com`), used instead of `<host>.<domain>` everywhere (TLS
  certificates, Rancher's hostname, `host.fqdn` in templates, outputs); its DNS record is
  up to you.
- **Fixed addresses.** `ip` gives a Harvester VM a fixed IPv4 address, written into the guest as
  cloud-init network config (v2: the NIC matched by its MAC, DHCP off, the address, a default
  route via the gateway, the DNS servers and the lab's domain as search domain). No DHCP
  reservation is involved: vm-dhcp-controller 1.8 doesn't keep reservations, and 1.9 only for
  addresses inside its pool range. Without a `macAddress` the VM gets a stable one derived from the
  lab and host names, so the config keeps matching. `validate` checks the address against the
  network: inside its subnet, not its network or broadcast address, the gateway or the DHCP server,
  outside the DHCP range and the load-balancer pool, and unique in the lab. On a network the lab
  declares, the prefix, gateway and DNS servers come from its subnet (`ip: 10.29.100.20`); on a
  network already on the Harvester the host gives them (`ip: 10.29.40.200/24`, `gateway`, and
  optionally `dns`, default the gateway). A VM on a network without lab DHCP needs no `ip`: the
  network's own DHCP may serve it.
- **A Harvester cluster's pool** takes the same `ip` (with `gateway` and `dns` on a network the lab
  doesn't declare) and `macAddress`, with the same checks (an address is unique across VMs and
  pools), but only with `quantity: 1`: Rancher gives every machine in a pool one machine config,
  so the same network settings. A cluster of several machines without DHCP is several one-machine
  pools; pools without them take any quantity. The engine sets them through the Harvester node
  driver (`networkData`: the same network config a VM gets, on an interface with its MAC in
  `networkInfo`, one of its own unless given), and Rancher removes such a machine before creating
  its replacement (`rollingUpdate: { maxSurge: 0 }`), so two machines never hold its address.
- **A running VM keeps its first setup.** Its cloud-init (user data and network config) is only
  read on first boot, so a change to it (a profile added, a new `ip`, `dns` or `fqdn`) doesn't
  reach the VM, and the engine doesn't recreate the VM for it. `preview` and `up` warn about each
  such host (with `--yes`, after the update); recreate the lab to apply the change. Likewise a new
  `network` changes the VM's spec, but KubeVirt only applies it on a restart.
- SSH hosts already have a DNS record. Their `address` is used as-is; the lab creates no records
  for them.

### 5.4 Profiles

Profiles are a map from profile name to its settings. Each profile declares its own rules (§7.6);
validation and build order come from those declarations, never from code that knows a specific
profile. `lab profiles` prints the current list with all rules.

| Profile | Rules it declares | Settings (main ones) | Produces |
|---|---|---|---|
| `k3s` | provides `kubernetes`; one `kubernetes` per host; fallback `load-balancer` and `ingress` (its own ServiceLB and Traefik) | `version` | `ClusterAccess`; its Traefik is the ingress unless the `traefik` profile is on the host |
| `rke2` | provides `kubernetes`; one `kubernetes` per host; fallback `load-balancer` and `ingress` (its own ServiceLB and Traefik, which runs on the node's host ports) | `version` | `ClusterAccess`; as k3s |
| `harvester-cloud-provider` | requires `kubernetes`; provides `load-balancer` and `cloud-provider`; Harvester VMs only; the host's network needs a `loadBalancer` pool | `version` | Harvester cloud provider (+ kube-vip) in the guest cluster; k3s/RKE2 then run without ServiceLB and with an external cloud provider |
| `metallb` | a ChartProfile (hosts and clusters); requires `kubernetes`; provides `load-balancer` | `addresses` (required), `version`, `values` | MetalLB in L2 mode with one address pool; k3s/RKE2 then run without ServiceLB. For machines and VMs without a cloud provider |
| `cert-manager` | requires `kubernetes`; provides `tls` | `version` | ClusterIssuers (Let's Encrypt prod + staging, Cloudflare DNS-01) and a wildcard certificate for `<host>.<domain>` + `*.<host>.<domain>`, labelled for Sprouter |
| `sprouter` | requires `kubernetes`; provides `secret-propagation` | `version` | Copies labelled secrets (the wildcard certificate) into every namespace |
| `open-webui` | a ChartProfile for downstream clusters; `uses` `opentelemetry`; needs the lab's `appco` input, a `hosted-domain` (Fleet's wildcard certificate) | `openaiUrl` (required, an OpenAI-compatible API: a vLLM's router), `openaiApiKey`, `defaultModel`, `title`, `host` (default `open-webui.<cluster>.<domain>`), `storageClass`, `pipelines` (default true), `filterVersion` (default `v2.0.0`), `version`, `values` | Open WebUI (Application Collection; chart 8.19.1, as 7.2.0's image can't sign anyone up) in `suse-ai`, the API through the chart's `openaiBaseApiUrl`, at its ingress with the wildcard certificate; with `pipelines`, SUSE AI's Open WebUI filter (GenAI traces for SUSE Observability) in front of the API; with the opentelemetry profile on the cluster, its own traces (`ENABLE_OTEL_TRACES`: off by default in Open WebUI; its client spans to the model make the service graph's edge) and metrics to the collector |
| `opentelemetry` | a ChartProfile for downstream clusters; `clusterRefs` `observer` (a cluster with SUSE Observability); `uses` `vllm`; needs the lab's `appco` input, and the SUSE registry pull secret (Sprouter) for the collector image | `observer` (required), `apiKey` (a secret, default the instance's bootstrap token), `clusterName`, `suseAiNamespace` (default `suse-ai`), `collectorImage` (default SUSE AI's, amd64 only; `otel/opentelemetry-collector-contrib` on arm64), `topology` (default true: SUSE's topology exporter, only in SUSE AI's image), `gateway` (a cluster whose collector serves one: this one sends its client and server spans there), `serveGateway` (be that gateway), `collectorVersion` (default `0.149.0`), `vllm`, `qdrant`, `milvus`, `opensearch` (what to scrape that the lab doesn't deploy), `version`, `values` | SUSE AI Factory's AI monitoring: the OpenTelemetry Operator (Application Collection), once Fleet's cert-manager and pull secrets are on the cluster; SUSE AI's collector in `observability` (its RBAC, the API key Secret), sending OTLP to the observer's `otlp` endpoint and GenAI topology to its `url` (the exporter's `instance_url` before 0.160, `cluster_name` from it), as the cluster's name; overlays scrape the GPU Operator's DCGM exporter (`'gpu' in target.capabilities`), vLLM (the vllm profile's `outputs`, or the setting), Qdrant, Milvus, OpenSearch, each with the resource attributes SUSE AI 3.0's monitors select on (`suse.ai.product`, `service.namespace`; the GPU's node as `k8s.node.name` and its pod labels as `pod_namespace`/`pod_name`), and the pushed traces and metrics get a nonempty `service.namespace` (the Kubernetes namespace, else `default`); with `gateway`, the CLIENT and SERVER spans (unsampled) also go to `otlp-gateway.<cluster>.<domain>:443`, where the `serveGateway` collector (an ingress with the wildcard certificate, an unauthenticated receiver on 4319, no sampling) pairs them with the `servicegraph` connector into SUSE AI 3.0's `suse.ai.service.calls`, the edges between services of different clusters (Open WebUI to vLLM); the usual address `opentelemetry-collector.observability.svc.cluster.local`; `outputs` `opentelemetry.grpc`/`.http` (that address) for the cluster's apps, and expects `open-telemetry` and `suse-ai` on its observer (`observerStackPacks`: a warning without them); an `Instrumentation` workloads opt in to by annotation (`instrumentation.opentelemetry.io/inject-python: observability/otel-instrumentation`) |
| `gpu-operator` | a ChartProfile (hosts and clusters); requires `kubernetes`; provides `gpu`; one per host or cluster, and not on a cluster with the `gpu-operator` Fleet profile (a cluster's Fleet profiles count for its ChartProfiles' `requires` and `conflicts`) | `driver` (default true; false where the OS has NVIDIA's driver), `precompiledDriver`, `driverRepository`, `driverVersion` (a precompiled driver's image: SLES 16 has none from NVIDIA yet), `version`, `values` | NVIDIA's GPU Operator (driver, container toolkit on k3s/RKE2's containerd, device plugin, DCGM exporter), as the Fleet profile's bundle `apps/ai/nvidia-gpu-operator` installs it. **Not yet tried on a GPU** (rendered with `helm template` against chart v26.7.2) |
| `vllm` | a ChartProfile for downstream clusters with NVIDIA GPUs (the gpu-operator Fleet profile); needs the lab's `appco` input | `model` (required, a Hugging Face model), `name`, `imageRegistry`/`imageRepository`/`imageTag` (default Application Collection's `vllm-openai` 0.19.0), `requestCPU`, `requestMemory`, `requestGPU`, `shmSize`, `pvcStorage`, `storageClass`, `runtimeClassName` (default `nvidia`), `nodePort` (the router on every node's address, for other clusters), `hostCache` (a node directory for the model and compiled kernels), `startupMinutes` (default 30), `otlpTracesEndpoint` (vLLM's `--otlp-traces-endpoint`, the engine's request spans, as service `vllm`), `dropCaches` (a privileged init container freeing the page cache first: shared CPU/GPU memory), `hfToken` (a secret); engine settings defaulting to the DGX Spark stack's (`~/stacks/vllm-node`): `maxNumSeqs` 8, `maxNumBatchedTokens` 16384, `gpuMemoryUtilization` 0.7, `kvCacheDtype` fp8, `tensorParallelSize` 1, chunked prefill, prefix caching, async scheduling, `trustRemoteCode`; the model's own: `maxModelLen`, `loadFormat`, `speculativeConfig`, `reasoningParser`, `toolCallParser` (with automatic tool choice); `version`, `values` | The vLLM production stack (Application Collection) in `suse-ai`, serving one model (Recreate: the old engine lets go of its GPUs first), once the GPU Operator's ClusterPolicy is Ready and the pull secret is there; flags without a field of the chart's `vllmConfig` go to its `extraArgs`, unset ones left out; `outputs` `vllm.namespace` for the opentelemetry profile to scrape |
| `keycloak` | a ChartProfile (hosts and clusters); requires `kubernetes`; uses `ingress`, `tls`, `secret-propagation`; provides and conflicts `oidc`; the codecentric `keycloakx` chart (Application Collection has none) | `adminPassword` (required, a secret), `hostname` (default `keycloak`), `realm` (default `lab`), `users` (default `[demo]`) and `userPassword` (without it no users), `rancherUrl` and `clientSecret` (a client `rancher` redirecting to Rancher, with a groups claim), `storage` (2Gi), `version`, `values` | Keycloak at `<hostname>.<target>.<domain>` with the target's ingress and wildcard certificate; one replica on Keycloak's own file store (`--db=dev-file`) on a volume: a demo, not a production database. The realm is imported at the first start from a Secret (an existing realm is kept, so changing users later means doing it in Keycloak). Rendered with `helm template` against chart 7.4.0; **not yet run on a cluster** |
| `rancher-sso` | a ResourceProfile for the Rancher host only; requires `rancher` | `issuer` (required: `https://keycloak.<target>.<domain>/realms/<realm>`), `clientSecret` (required, the keycloak profile's), `clientId` (default `rancher`), `hostname` (default `rancher`), `accessMode` (default `unrestricted`) | Rancher's `keycloakoidc` AuthConfig and its client secret in `cattle-global-data`; the local admin keeps working. **Not yet tried against a running Rancher** (the object's fields and the secret's name follow Rancher's conventions, not checked against one) |
| `traefik` | a ChartProfile (hosts and clusters); requires `kubernetes`; uses `load-balancer`; provides `ingress` and `gateway-api` (replacing the distribution's own Traefik) | `version`, `gatewayApi` | Gateway API CRDs + Traefik with its Gateway provider |
| `outrider` | requires `kubernetes`; provides `downstream-secrets` | `version` | Propagates annotated secrets to downstream clusters |
| `public-ingress` | requires `kubernetes`; `status: planned` | none yet | Placeholder for the Cloudflare tunnel operator: makes the host's ingress reachable from the internet, which `ec2` and `eks` clusters need of their Rancher's host |
| `rancher` | requires `kubernetes`, `ingress`, `tls`, `secret-propagation`, and `gateway-api` when `exposure: gateway`; uses `downstream-secrets` (a Fleet secret can need it, §16.3) and `gateway-api`; secret `adminPassword` | `version`, `hostname`, `adminPassword`, `exposure` (`auto`, `gateway`, `ingress`; §9.1), `plugins`, `liz`, `fleet`, `values`, `settings` (Rancher settings by name; `server-url` is the engine's), `features` (feature flags, merged over the default `harvester-baremetal-container-workload: true`) | `RancherAccess` |
| `hauler` | provides `registry`; one `registry` per host | `manifests` (HaulManifest names), `port` (5000), `fileserverPort`, `version` | Hauler as systemd services on the host, with a lego certificate (§9.4) |
| `hauler-chart` | a ChartProfile (hosts and clusters); requires `kubernetes`, `ingress`, `tls`, `secret-propagation`; provides `registry`; one `registry` per host | `manifests`, `storage` (the store's volume, 50Gi), `fileserver`, `version`, `values` | The `hauler-helm` chart at `registry.<target>` (and `files.<target>`) with the wildcard certificate; its store synced by a Job (§9.4) |
| `mlm-server` | OS family `suse`; conflicts with `kubernetes` and `mlm-client`; secret `adminPassword` | `version`, `adminPassword`, `products` | `MlmAccess` |
| `mlm-client` | `server` must name a host running `mlm-server` | `server`, `activationKey` | — |
| `ai-demos` | a ResourceProfile; requires `ai-factory` | `repo` (default `https://github.com/wiredquill/ai-demos`), `blueprintsBranch` (`main`), `chartsBranch` (`aif/hr-assistant-vllm`), `upstreamBranch` (`aif/upstream-charts`) | The AI demos as SUSE AI Factory blueprints: the ClusterRepos their components name (`wiredquill-ai-demos`, `wiredquill-upstream`, git ClusterRepos), and a Fleet GitRepo `fleet-local/ai-demos-blueprints` applying `catalog/blueprints` (the Blueprints and their BlueprintCatalog) on Rancher's cluster, as aif-operator does its partner catalog. Deploying one needs AI Factory's Rancher catalog token (Settings `rancherCatalog`), not set yet |
| `ai-factory` | requires `rancher`; secrets `applicationCollection`, `suseRegistry`, `nvidia` (credentials) | `version`, `applicationCollection` (required), `suseRegistry` (required; SCC), `nvidia` (the NGC login: user `$oauthtoken`, the API key as password), `values` | SUSE AI Factory on Rancher's cluster: the `aif-operator` chart, which installs the `aif-ui` extension and gets the registry logins as values, so its Settings need no Test and Apply |
| `landlock` | a Profile for hosts and clusters (`targets`); not on k3k clusters (put it on the parent) or EKS; the OS profile needs `landlock.enable` | — | Landlock active on every node, which OpenShell's agent sandboxes need: turned on at first boot (VMs, a cluster's machines) or over SSH (machines), with one reboot, only where it isn't already; checked before `up` goes on (§9.7) |
| `harvester-dns-controller` | a ChartProfile for Harvesters only (`targets: [harvester]`, an add-on); secret `credentials` | `backend` (`routeros`, `glinet`), `host`, `credentials` (all required), `ttl`, `useTls`, `tlsVerify`, `values` | The harvester-dns-controller add-on with the Harvester's base: a record on the router for every VM (§8). It used to be the Harvester's `dns:` |

The apps a cluster needs are separate profiles, so they compose: a host can run Traefik without
Rancher, or cert-manager for its own workloads. A Rancher host lists them all:

```yaml
profiles:
  k3s: {}
  cert-manager: {}
  sprouter: {}
  traefik: {}
  outrider: {}
  rancher:
    adminPassword: "{{ secrets['rancher-admin'] }}"
    fleet:
      secrets:
        appco: "{{ secrets.appco }}"
        scc: "{{ secrets.scc }}"
        suse-observability-license: "{{ secrets.observability.license }}"
```

Rancher is served at `rancher.<host>.<domain>` (the `hostname` setting changes the first label).
DNS for `*.<host>.<domain>` already points at the host (the DNS controller / RouterOS), and the
wildcard certificate covers it: any app on the host gets a name and TLS without extra records.

`rancher.fleet`:

```yaml
fleet:
  secrets: default               # the appco / SCC / cert-manager / cloudflare secrets used by apps/
  groups:
    edge:  { env: edge }         # ClusterGroup name -> label selector
  repos: default                 # `default` = the current lab-setup-* GitRepos, or a list:
  # repos:
  #   - name: lab-setup-base
  #     url: https://github.com/SUSE-Technical-Marketing/suse-rancher-prime-setup.git
  #     paths: [/apps/base]
  #     group: edge
```

### 5.5 Downstream clusters (created by Rancher)

Every type needs a host with the `rancher` profile. Rancher creates them all; the engine never
imports a cluster it didn't make (k3k clusters are imported, but the engine makes those too).

**On Harvester** — Rancher creates the VMs through its Harvester node driver:

```yaml
downstream:
  apps:
    type: harvester
    rancher: rancher             # host with the rancher profile
    harvester: hv-south          # any harvester in this lab
    distro: rke2
    version: v1.36.4+rke2r3
    labels: { env: demo, team: apps }
    pools:
      - name: control
        quantity: 1
        roles: [etcd, controlplane]
        cpu: 4
        memory: 8Gi
        disk: 60Gi
        os: sles-16
        network: vlan100
      - name: workers
        quantity: 2
        roles: [worker]
        cpu: 4
        memory: 16Gi
        disk: 100Gi
        os: sles-16
```

**On EC2** — Rancher creates the machines through its Amazon EC2 node driver, in the lab's VPC on
an AWS site (§5.6), with the site's keys as its cloud credential:

```yaml
downstream:
  cloud:
    type: ec2
    rancher: rancher             # must be public: the machines register over the internet
    site: aws-eu                 # an AwsSite of this lab
    distro: rke2
    pools:
      - name: control
        quantity: 1
        roles: [etcd, controlplane]
        instanceType: t3.large   # default: Defaults aws.instanceType
        disk: 60Gi               # root volume (gp3); default: Defaults vm.disk
        os: ubuntu-24.04     # an OS profile with an ami
        zone: a                  # default: the site's first zone
      - name: workers
        quantity: 2
        roles: [worker]
        instanceType: m6i.xlarge
        os: ubuntu-24.04
        zone: b
```

The machines get the same user data as Harvester pools (the OS profile's cloud-config, the lab's
login, the helm Job watch on servers); the node driver logs in as the AMI's user with a key pair it
makes per machine. They run in the site's security group with public addresses, IMDSv2 only, and
carry the lab's tags. An OS profile's AMI is looked up in the site's region on first use (the newest
matching one) and kept: a new AMI release doesn't replace the pool's machines. No AWS cloud
provider yet, so LoadBalancer Services get no load balancer.

**On EKS** — Rancher creates and manages the EKS cluster itself (a hosted cluster), in the lab's
VPC on an AWS site, with the same cloud credential:

```yaml
downstream:
  eks:
    type: eks
    rancher: rancher             # must be public: the cluster agent registers over the internet
    site: aws-eu                 # an AwsSite of this lab, with two zones at least
    version: "1.34"              # an EKS minor; default: Defaults aws.eksVersion
    publicAccessSources: [ 203.0.113.0/24 ]   # who may reach the EKS API directly; default anyone
    logging: [ audit ]           # control plane logs to CloudWatch; default none
    nodeGroups:
      - name: general
        quantity: 2              # nodes it starts with
        max: 4                   # it scales between min and max; both default to quantity
        instanceType: t3.large   # default: Defaults aws.instanceType; Graviton types get arm64
        disk: 60Gi               # default: Defaults vm.disk
        zones: [ a, b ]          # by letter; default all of the site's
        labels: { tier: general }
```

The engine creates the cluster the way Rancher's UI does: a management cluster (`/v3/clusters`)
with an `eksConfig`, which Rancher's eks-operator turns into the EKS cluster (public and private
API endpoint, the EBS CSI add-on, the lab's tags) and managed node groups (the lab's tags on their
instances and volumes) in the site's subnets. Rancher makes the IAM roles both need, as
CloudFormation stacks named after the cluster (`<name>-eks-service-role`, `-node-instance-role`,
`-ebs-csi-driver-role`), and a launch template `rancher-managed-lt-<name>`; it deletes all of them
when the cluster goes. EKS makes the cluster's security group. The nodes run EKS's own image: no
OS profile, no lab login, no SSH key. The engine waits until Rancher reports the cluster active
(`timeouts.downstreamReady`), then talks to it through Rancher's proxy with a token from Rancher's
`generateKubeconfig`. Node group sizes, the version and the tags change in place; the site, its
subnets and the name make another cluster. EKS names clusters per account and region, so two labs
sharing a site can't both have an EKS cluster with the same name: the eks-operator refuses the
second.

The account's keys need what Rancher's EKS docs list beyond EC2: EKS, CloudFormation, IAM roles
and instance profiles (create, pass, delete), launch templates, and KMS only for secrets
encryption (off).

**Not tried against AWS yet.** The schema, the program and the UI are done and tested under
mocks; the first real `up` waits for a public Rancher. To check then: that the management
cluster's labels reach its Fleet cluster (`fleet.groups` selectors), how long the
`generateKubeconfig` token lives (Rancher's `kubeconfig-default-token-ttl-minutes`), whether k3k
needs a default StorageClass set on EKS (EKS marks none default), and the update path.

**Reachability.** EC2 machines and EKS clusters reach Rancher over the internet, so `validate`
rejects an `ec2` or `eks` cluster whose Rancher host doesn't provide `public-ingress`: their cluster
types' `rancherNeeds` (a capability and why), which the resolver checks and the UI's cluster form
says. The catalog's `public-ingress` profile is a placeholder (`status: planned`) for the
Cloudflare tunnel operator, still to come: a lab with it validates and plans (the
`ai-factory-gpu` example does), and `preview` and `up` refuse it. The program tests preview such
labs with a stub of their own.

**Metal** — Rancher installs Kubernetes on the lab's own hosts (what Rancher calls a custom
cluster: it doesn't create the machines, the lab supplies them):

```yaml
downstream:
  edge:
    type: metal
    rancher: rancher
    distro: rke2
    labels: { env: edge }
    nodes:
      - host: nuc-01             # an `ssh` host, or a Harvester host with no k8s profile
        roles: [etcd, controlplane, worker]
```

**k3k** — a virtual cluster inside another downstream cluster of the same Rancher, imported into
Rancher the way its UI does it:

```yaml
downstream:
  team-blue:
    type: k3k
    rancher: rancher
    parent: apps                 # a harvester or metal cluster of this lab
    mode: shared                 # shared (its workloads are pods of the parent) | virtual (own nodes, as pods) | hcp
    servers: 1
    agents: 0
    version: v1.33.1-k3s1        # default: the parent's Kubernetes version
    namespace: k3k-team-blue     # on the parent; the default
    persistence: { type: dynamic, size: 5Gi }   # etcd on a PVC of the parent's default StorageClass, or type: ephemeral
    labels: { team: blue }
```

The engine installs the k3k operator (the `k3k` HelmChart in the catalog) on every parent, once
however many k3k clusters run in it. Per cluster it creates the `k3k.io` Cluster on the parent
and waits for it, a `provisioning.cattle.io` Cluster without a spec (an imported cluster) whose
`ui.rancher/*` annotations make Rancher's UI show it as k3k under its parent, and a Job on the
parent that applies Rancher's import manifest with the virtual cluster's kubeconfig (its server is
a Service only reachable from inside the parent; the Job's image is the Defaults `images.kubectl`).
Then it waits for Ready, like the other clusters. On destroy the Rancher cluster goes first, then
the k3k Cluster and its namespace; when the parent goes too, what's on it goes with it.

`labels` and `annotations` are set on the `provisioning.cattle.io` Cluster. Rancher copies them to
the Fleet cluster, so `fleet.groups` selectors match the labels and a `fleet.yaml` reads both
(`.ClusterLabels`, `.ClusterAnnotations`; the apps use `hosted-domain`, usually
`hosted-domain: "{{ lab.domain }}"`, §5.1).

`fleetProfiles` names the cluster's Fleet profiles (§16.3), the usual way to ask Fleet for an app:
`fleetProfiles: { storage: {}, security: {} }` instead of the `needs-storage` and `needs-security`
labels and the annotations their apps read. Their labels and annotations join the cluster's own.
`profiles` installs ChartProfiles on it, with the engine's Helm through Rancher (§17).

**How the code is organized: one module per type.** Each cluster type is a module in each layer,
registered in a table keyed by the type, so a type missing from a table fails to compile (and
`assertNever` ends what still branches on the type):

| Layer | Module | What it holds |
|---|---|---|
| Schema | `packages/schema/src/clusters/<type>.ts` | its zod schema (a member of `DownstreamInput`), its resolve step (defaults, checks against the lab around it, through a `ClusterContext`), its `lab plan` lines, its form (each field's `.meta(form({ … }))`: label, hint, which of the lab's lists it picks from, a placeholder template, its section, lists of objects as cards; `packages/schema/src/form.ts`), `rancherNeeds` (a capability its Rancher's host must have, and why: `public-ingress` for machines that reach it over the internet), and on AWS its footprint (`aws`: its site, the machines and control planes billed there, what `destroy --check` looks for) |
| Program | `program/clusters/<type>.ts` | its Pulumi build, through a `ClusterBuildContext` (its Rancher, one credential per Rancher and Harvester or site, the site's network, pool user data), and whether it runs inside another (built after the others) |
| UI | `ui/src/clusters.ts` | its palette block, icon and board column, how a new one is made and where it can be dropped, its board tile and arrows |

The resolver only checks what all clusters share (their Rancher, with what their type's
`rancherNeeds` names). The UI can't build the schema's modules, so it keys its table by
`packages/schema/src/clusters/names.ts`, a file without imports; the schema checks those names
are its own. Adding a cluster type is three modules and three table entries, plus the name.

Every document's form is generated from its schema: the Lab, Harvester, AwsSite, HarvesterVM
and Machine specs (`documentFormSchemas`) and each cluster type (`clusterFormSchemas`). The server
serves them as JSON Schema (zod's `toJSONSchema`), with each field's form metadata
(`.meta(form({ … }))`, `packages/schema/src/form.ts`): label, hint, which of the lab's lists it
picks from or suggests, a placeholder template (`default {defaults.vm.cpu}`), an address format,
its section, a widget (secret, credentials, range, roles), lists of objects as cards, objects
whose fields sit inline, and when it shows (`unless`, `when`). The UI's `SchemaForm` renders a
section of a schema, or a part of the document (`spec.tls`, one network), with `SchemaField`, the
control the profile settings use too. An editor only provides the lab's lists and the values
placeholders name, and keeps what isn't a field: the cluster type switch and Rancher notice, a
Harvester's DHCP switch between its network's fields, the SSH key as text or a file, the inputs
the catalog names, Fleet profiles, ChartProfiles and the personal-config notices. A slot named
after a field replaces its control. An error the engine reports on an object below `spec` (a
network's missing load-balancer pool) shows on that object's required fields, which are then
required even while the object isn't there yet. A new field shows in its form without UI code; switching a
cluster's type drops the fields the new type's schema hasn't.

### 5.6 AWS sites

An `AwsSite` is an AWS account and region Rancher creates machines in. The lab gets a VPC of its
own there; nothing is claimed, so several labs (and people) can share an account.

```yaml
apiVersion: lab.geeko.me/v1alpha1
kind: AwsSite
metadata: { name: aws-eu }
spec:
  region: eu-west-1                         # or from the personal config (awsSites.aws-eu.region)
  credentials: "{{ secrets.aws }}"          # a map secret with accessKey and secretKey, or { accessKey, secretKey }
  vpc: { cidr: 10.100.0.0/16 }              # default: Defaults aws.vpcCidr
  zones: [ a, b ]                           # default: Defaults aws.zones
  ttl: 8h                                   # tagged as lab.geeko.me/expires; nothing enforces it (the Lab's own `ttl` is enforced by `lab reap`)
```

The engine creates the VPC, an internet gateway, a route table with the default route, a public
subnet per zone (a sixteenth of the VPC each: `10.100.0.0/20` in `a`, `10.100.16.0/20` in `b`,
tagged for Kubernetes load balancers) and the security group the machines run in, `<lab>-nodes`:
everything between the lab's machines, SSH (Rancher's node driver sets machines up over SSH, from
wherever Rancher runs), HTTP and HTTPS in; everything out. Pick `zones` for a region where the
account lacks `a` or `b`.

Everything is tagged `lab.geeko.me/lab`, `lab.geeko.me/site` and `lab.geeko.me/owner` (who ran
`up`), and with a `ttl`, `lab.geeko.me/expires` (from when the lab was first created). Rancher's
machines carry the same tags, through the node driver, and EKS clusters and their node groups
through the eks-operator. A site no `ec2` or `eks` cluster uses is a warning: its VPC is still
created.

---

## 6. OS profiles

OS profiles are **data, not code**. Each is a YAML document holding the host's whole cloud-config;
adding an OS, or a variant of one, never needs TypeScript. Only the families (how an existing
machine installs packages over SSH) are code, in `packages/os`.

```yaml
# lab/catalog/os/sles-16.yaml
kind: OperatingSystem
metadata: { name: sles-16, description: SUSE Linux Enterprise Server 16.0 }
spec:
  family: suse                     # suse (zypper) | rhel (dnf) | debian (apt): for Machines
  image:
    url: null                      # no public download; needs an images: entry (below)
  defaultUser: sles                # the image's built-in user, disabled by cloud-init
  cloudInit:                       # a host the lab creates: a VM, a cluster's machine
    bootcmd:                       # before cloud-init installs packages; once, on the first boot
      - cloud-init-per once register suseconnect --regcode '{{ secrets["scc-regcode-sles"] }}'
    package_update: true
    packages: [curl, vim, firewalld]
    runcmd:
      - systemctl enable --now firewalld
  harvester:                       # added on Harvester VMs only
    cloudInit:
      packages: [qemu-guest-agent]
      runcmd: [systemctl enable --now qemu-guest-agent]
  kubernetes:                      # added on every host that runs Kubernetes
    cloudInit:
      packages: [k3s-selinux, open-iscsi, nfs-client, cryptsetup]
      runcmd:
        - systemctl enable --now iscsid
        - systemctl disable --now firewalld 2>/dev/null || true
  landlock:                        # for the landlock profile (§9.7): lsm=$lsm on the kernel command line
    enable: |
      . /etc/sysconfig/bootloader
      case "$LOADER_TYPE" in
        grub2|grub2-efi) sed -i ... /etc/default/grub; update-bootloader --refresh ;;
        systemd-boot|grub2-bls) sed -i ... /etc/kernel/cmdline; sdbootutil update-all-entries ;;
      esac
```

The engine only adds what depends on the host: the login (the lab's ssh user and key) and the
hostname. The host's own commands (the distribution install, the profiles' commands) are appended
to the profile's `runcmd`. A profile can't set the login or hostname keys (`users`,
`system_info`, `ssh_authorized_keys`, `hostname`, `fqdn`, ...): `validate` rejects them.

Strings in `cloudInit` can be Jinja2 templates (as in §17), with `secrets` (as everywhere, §5.1)
and `lab` (`name`, `domain`, `vars`). Registration is such a template: a `bootcmd`, because bootcmd runs
before cloud-init installs `packages` and an unregistered SLES can't install anything, with
`cloud-init-per once` so it runs on the first boot only. `validate` renders the templates with
placeholders, so an unknown name is an error and the secrets they use are needed by the lab; the
program renders them with the values, and the user data is a Pulumi secret. Shell such as `${x%.*}` or `%{VERSION}` is left alone: only `{{` and `{%`
start a template (`{% raw %}` keeps one literal).

**Sections by where the host runs and what it runs.** A host's cloud-config is put together from
its OS profile by the engine, from what the host is; the OS is just the OS (`os: leap-16`):

| Host | Gets |
|---|---|
| Harvester VM | `cloudInit`, `harvester`, and `kubernetes` when it runs k3s / RKE2 or is a metal cluster's node |
| Harvester cluster's machine (a pool) | `cloudInit`, `harvester`, `kubernetes` |
| EC2 cluster's machine | `cloudInit`, `kubernetes` |
| Existing `Machine` | `kubernetes` when it runs k3s / RKE2 or is a metal cluster's node; otherwise nothing |

`harvester` is the guest agent, which reports the VM's address and lets Harvester shut it down; it
means nothing on EC2 or on someone's own machine. `kubernetes` has the SELinux policy and Longhorn's
needs (iSCSI, NFS, cryptsetup, `iscsid` started), and turns firewalld off, as the k3s and RKE2 docs
advise (it conflicts with their CNIs and blocks the API and ingress); the base starts it on the
first boot, so a VM behaves the same before and after a reboot. The SUSE profiles' `kubernetes`
also swaps a minimal image's `kernel-default-base` (Leap 16 Minimal-VM) for the `kernel-default` of
the same version: only that has `iscsi_tcp`, and the same version means the running kernel finds it
without a reboot. If the repositories no longer have that version, cloud-init says so and Longhorn
can't attach volumes until the VM runs a full kernel.

**`landlock`** is not cloud-config but a shell script, `enable`, for the `landlock` profile: it
puts `lsm=$lsm` on the kernel command line, however the OS's bootloader keeps it. `$lsm` is the new
LSM list (landlock, then the active ones), and the engine reboots afterwards (§9.7). An OS profile
without it can't take the `landlock` profile: `validate` says so. The SUSE profiles read the
bootloader from `/etc/sysconfig/bootloader` (GRUB 2, or systemd-boot / GRUB 2 with BLS), SL Micro
writes it in a new snapshot (`transactional-update`), Rocky uses `grubby`, Ubuntu a `grub.d` file.
Only Leap 16's has been tried on a real machine. Leap 16's image has Landlock active already, as
Ubuntu's kernels should (not tried), so there it doesn't run.

**Existing machines** get no user data, and are someone's own: no base packages, no guest agent, no
firewall changes. One that runs Kubernetes gets its profile's `kubernetes` `packages` (with the
family's package manager) and `runcmd` over SSH; any other cloud-config key there only applies to
VMs, and `validate` warns about it.

**Where profiles come from**, later sources winning:

1. built-in: `lab/catalog/os/*.yaml` (initially `leap-16`, `sles-16`, `sl-micro-6.1`,
   `ubuntu-24.04`, `rocky-9`),
2. the personal config's `catalog.os:` section,
3. the lab file's `catalog.os:` section.

OS profiles are one section of the catalog (§16).

An entry with `extends: <name>` starts from another profile. Its own fields win, and its
`cloudInit` (and each section's) is merged into the parent's: lists (`packages`, `runcmd`, ...) are
joined, parent first; maps are merged; other values are replaced. A variant with extra packages:

```yaml
catalog:
  os:
    sles-16-dev:
      extends: sles-16
      cloudInit: { packages: [git, make] }   # added to sles-16's
```

A variant without an `image` of its own boots its parent's: Harvester images and `images:`
entries go by the name of the profile that sets the image, so `sles-16` and `sles-16-dev` share
one download and `images.sles-16` serves both.

Layers are different from `extends`: a profile of the same name in the personal config or lab
file replaces the built-in one's fields whole (its `cloudInit` too).

`validate` checks every profile against the schema, that `family` is a known family, that
`extends` chains end at an existing profile, and that each OS used has an image source.

**Image sources.** Each OS used in a lab needs an image, from a URL or from a file on the machine
running the CLI (for images that need a login to download, such as SLES 16 and SL Micro):

```yaml
images:
  sles-16:      { file: ~/images/SLES-16.0-Minimal-VM.x86_64-Cloud.qcow2 }
  sl-micro-6.1: { url: https://mirror.internal/images/SL-Micro.x86_64-6.1-Base-qcow-GM.qcow2 }
  # leap-16, ubuntu-24.04, rocky-9: default public URL from the catalog, nothing needed here
```

- `url` creates a Harvester `VirtualMachineImage` with `sourceType: download`.
- `file` uploads the local file to each Harvester that needs it (`sourceType: upload`, through the
  Harvester upload API, a dynamic provider). The file's checksum is part of the resource, so a
  changed file is uploaded again.
- `images:` can be set in the lab file or in the personal config (§10); the lab file wins. That way
  each person keeps their own local image paths.
- `validate` fails if a host uses an OS with no public default and no `images:` entry.

The cloud-init processors from `pulumi/modules/common/src/cloud-init.ts` are ported and split by
family: package installation, repos, guest agent, firewall, user creation, DHCP interfaces.

The same profile produces both host cloud-init and `HarvesterConfig.userData` for
Rancher-provisioned pool nodes, so a `sles-16` downstream node is set up like a `sles-16` host.

---

## 7. Engine architecture

### 7.1 Pipeline

```
lab.yaml ──► load ──► validate (zod) ──► resolve ──► graph ──► build components (Pulumi)
               │                             │
            secrets (§10)            references, defaults, derived data:
                                     images per harvester, DNS names,
                                     which harvesters Rancher must import
```

- **validate**: shape and types, with field paths in errors.
- **resolve**: cross-references (`on`, `server`, `rancher`, `harvester`, `host`), profile
  requirements, OS/profile compatibility, and derived data. It produces a `ResolvedLab` that the
  Pulumi program uses directly. This step is pure TypeScript and fully unit-testable.
  `resolveLab` (`packages/schema/src/resolve.ts`) is a list of phases (`phases/`), each a function on
  the shared `Resolution` (`phases/context.ts`: the lab, the diagnostics, the catalog, the maps of
  Harvesters, sites, hosts and clusters filled in so far, and the helpers they share, such as
  `useOs`, `needSecret`, `checkNetwork`, `renderProfile`). They run in this order, each on what
  the ones before resolved, and report in that order: the catalog (with the shared state),
  Harvesters, AWS sites, hosts (with their profiles' rules, order and chart values), the catalog
  secrets and configmaps, Fleet repos, downstream clusters (each by its type, §5.5), their Fleet
  profiles, hosts' charts, clusters' profiles, Harvesters' profiles, profiles' own checks, the
  objects' placement, images, and the top level (vars, TLS, SSH, unused Harvesters and sites,
  secrets used as text). A new check goes in the phase that has what it needs, or a new phase in
  the list.
- **build**: one function per entry kind creates Pulumi components, passing outputs between them.

`validate` and `plan` (§3) stop after resolve.

### 7.2 Build order (dependency graph)

```
per harvester:   connection ─► base (storage class, networks, VLAN/DHCP, DNS add-on, images, keypair)
per host:        VM (Harvester) | SSH target ─► cloud-init done ─► TLS cert
                   ─► k3s/rke2 ─► kubeconfig
                   ─► profiles (rancher, hauler, mlm-server, mlm-client)
per rancher:     install ─► local cluster Ready ─► webhook + CAPI ready, bootstrap ─► plugins, fleet
                   ─► import each harvester used by downstream (once per harvester)
per downstream:  cloud credential + machine configs ─► Cluster ─► (metal: run registration on nodes)
                   ─► Ready ─► kubeconfig
mlm:             server up ─► products synced ─► activation keys ─► clients bootstrap
```

Pulumi's dependency graph does the actual ordering; the resolver only makes sure the edges exist.

### 7.3 Interfaces between components

```ts
interface HostAccess    { name: string; fqdn: string; address: Output<string>; ssh: SshConnection; os: OsProfile }
interface ClusterAccess { name: string; kubeconfig: Output<string>; provider: k8s.Provider }
interface RancherAccess { url: Output<string>; login: RancherLoginInputs; cluster: ClusterAccess }
interface HarvesterAccess { name: string; url: string; login: RancherLoginInputs; cluster: ClusterAccess }
interface MlmAccess     { url: Output<string>; login: MlmLogin; host: HostAccess }
interface RegistryAccess { url: Output<string> }
```

Every component takes some of these and returns one. That is what makes them composable from config.

### 7.4 Pulumi resources

- **Prefer real resources** (Kubernetes objects through CRD bindings, Helm releases,
  `@pulumi/command`) wherever they cover the need.
- **No `@pulumi/rancher2`.** Rancher objects are created as Kubernetes resources on the Rancher
  cluster (generated CRD bindings) or through the Rancher API, as in `pulumi/`.
- **Dynamic providers only for real API gaps** (Harvester cloud-provider kubeconfig, image upload,
  MLM API, readiness polling), following the rules in
  `pulumi/modules/rancher/src/PROVIDER_PATTERNS.md`.
  Every dynamic provider implements `delete` properly: a lab must clean up. Each waits with the one
  helper `poll` (`@lab/kube`: try until done, then fail with what it saw last), self-contained like
  `kubeRequest` since dynamic providers are serialized into the state. `HarvesterAddon` implements
  `read`, so a refresh (`lab up --refresh`) sees an add-on deleted, disabled or changed in the
  Harvester UI and the update puts the lab's back; the others only wait for something or do a
  one-time job, with nothing of their own to drift.
- Secrets inside outputs use `additionalSecretOutputs`, as in `pulumi/`.

### 7.5 Resource naming

`naming.ts` builds every logical name from its owner: `hv-north/network/vlan100`,
`rancher/k3s/kubeconfig`, `apps/pool/workers`. Components never hard-code a name. This fixes the
collisions in today's `provisionVmOnHarvester` (`wait-cloudinit`, `vm-kubeconfig`) and
`HarvesterCloudProvider` (`harvester-cluster`, `harvester-cloud-credential`).

### 7.6 Profile registry

A profile is data: a `Profile` document in `lab/catalog/profiles/` (§16.10, §17). It names the
HelmChart or KubernetesDistribution it installs:

```yaml
# lab/catalog/profiles/rancher.yaml (excerpt)
apiVersion: lab.geeko.me/v1alpha1
kind: Profile
metadata:
  name: rancher
  description: Rancher Manager on the host's Kubernetes cluster, with UI plugins and Fleet
spec:
  charts:                                                   # what it installs, in order
    - chart: rancher                                        # the first chart is its own
      namespace: cattle-system
      values: { global: { cattle: { psp: { enabled: false } } } }   # defaults; the lab's `values` merge over them
      lockedValues:                                         # merged last; a lab can't set them
        replicas: 1
        hostname: "{{ settings.hostname }}.{{ host.fqdn }}" # Jinja2, rendered per host by the resolver
        ingress: { tls: { source: secret, secretName: "{{ outputs.tls.secretName }}" } }
    - chart: rancher-ai-agent                               # Liz, only when the liz setting is on
      namespace: cattle-ai-agent-system
      when: "{{ settings.liz | default(false) }}"
  requires: [kubernetes, ingress, tls, secret-propagation]   # another profile on the host provides each
  uses: [downstream-secrets]
  settings:                                                 # JSON Schema's shape, with the lab's types
    type: object
    required: [adminPassword]
    properties:
      hostname: { type: dnsLabel, default: rancher }
      adminPassword: { type: secret, suggest: "{{ secrets['rancher-admin'] }}" }  # plain text -> warning
```

Rules are expressed in **capabilities**. Every profile provides its own name, plus anything in
`provides` (k3s and rke2 both provide `kubernetes`).

| Rule | Meaning | Checked by |
|---|---|---|
| `provides` | Extra capabilities the profile gives its host | — |
| `fallback` | Capabilities it provides itself only when no other profile on the host does: k3s's and RKE2's own ServiceLB (`load-balancer`) and Traefik (`ingress`). Each host's `providers` says who provides what; a replaced fallback's `outputs` don't apply, and its KubernetesDistribution's `withCapability` turns it off | resolver, program |
| `requires` | Capabilities another profile on the same host must provide; those profiles are built first | resolver, build order |
| `uses` | Capabilities used when present, not required; their providers are built first | build order |
| `conflicts` | Capabilities no other profile on the same host may provide (listing its own capability makes it "one per host") | resolver |
| `hostKinds` | Kinds of host allowed (`harvester`, `ssh`) | resolver |
| `networkFeatures` | What the host's network must have on its Harvester (`dhcp`, `loadBalancer`). One it lacks is reported on the profile and on the network itself (`Harvester/<name>.spec.networks.vlans[i].loadBalancer`), where the lab UI shows it on the section's required fields | resolver, UI |
| `osFamilies` | Allowed OS families for the host | resolver |
| `osFeatures` | Sections every node it's on needs in its OS profile (`landlock`: how the OS turns Landlock on). On a host its OS; on a cluster its machines' or nodes' OS | resolver |
| `labRequires` | What it needs of the lab itself (`acme`: an ACME server, so `tls.acme` isn't `none`) | resolver |
| `notOnClusterTypes` | Downstream cluster types it can't go on, each with the reason the error gives (Landlock: `k3k` runs on its parent's nodes, `eks` nodes are images the lab doesn't make) | resolver |
| `hostRefs` | Settings fields naming another host, and the capability that host must provide | resolver |
| `targets` | Where it goes: `host`, `cluster` (a downstream cluster's `profiles`) and `harvester` (a Harvester document's `profiles`, the HCI cluster itself). Default `[host]` for a Profile, `[host, cluster]` for a ChartProfile or ResourceProfile. A ChartProfile on a Harvester is an add-on: one chart (no manifests), its objects made before it, none with `admitted` or `wait` | resolver, UI (where a profile can be dropped) |
| `clusterRefs` | Settings fields naming a downstream cluster in the lab, and the capability its Fleet profiles must provide (`observer` → `suse-observability`) | resolver, UI (a select of the clusters that qualify, and a "reports to" arrow) |
| `requiresWhen` | Like `requires`, but only when a settings field is set | resolver, build order |
| `charts` | What the profile installs, in order, each after the one before: entries with a `chart` (and `namespace`, `values`, `lockedValues`) or a `manifest` (and `vars` for its URL placeholders), each with an optional `when` and `version`, `waitFor` (API paths, templates, optionally with a `condition` True: what must exist on the cluster before it's installed, put there by something else, Fleet's cert-manager), and `valueOverlays`: values for some targets only, each `{ when, values, lockedValues }` merged over the entry's, in order, when its `when` is true (`{{ target.kind == 'harvester' }}`, `{{ 'gpu' in target.capabilities and target.kind == 'cluster' }}`; Jinja's `and`, `or`, `not`); an overlay's locked paths are protected as the entry's. The first chart is the profile's own: the lab's `values` and the `version` setting go to it, and the leaves of its `lockedValues` are protected. Entries before it are installed before its builder runs, entries after it once the builder's work is ready | resolver (renders), program |
| `objects` | Kubernetes objects it creates after its charts (`before: true`: before its own chart, for what the pods need to start, as the release waits for them), in order, each after the one before: entries with a `name` (its name in the lab's state, under the profile; a template), the `object` (strings are templates, as chart values; secret templates filled in when the lab is built, kept secret), an optional `when`, `aliases` (its whole names in the state before, templates), `admitted: true` (wait until the API server admits it: a webhook), and `wait: { condition, timeout }` (a condition to wait for, up to one of the lab's timeouts). The profile's capabilities are ready once the last is: cert-manager's ACME issuer and wildcard certificate are such objects; and `objectOverlays`: parts for some targets only, each `{ when, object }` merged into the object, in order, when its `when` is true (maps key by key, lists replaced): the opentelemetry collector's receivers, processors and pipelines for GPUs, vLLM, Qdrant, Milvus and OpenSearch, each keyed on its own | resolver (renders), program |
| `aliases` | What its own chart's resource was created as before, from when the profile was code: a component type (`lab:apps:CertManager`), or `{ type, name }` with a whole name, a template (`"{{ target.name }}/dns-controller"`). A running lab keeps it rather than replacing it | resolver (renders), program |
| `observerStackPacks` | What the SUSE Observability it sends to should have: `on` (a `clusterRefs` field providing `suse-observability`), `expects` (StackPack names); one missing from that cluster's `stackPacks` is a warning. It installs nothing (§9.6) | resolver (warns) |
| `outputs` | Data other profiles on the host can use in their templates, by capability this profile provides (`tls: { secretName: wildcard-cert }`); only from the profile actually providing it on the host | resolver |
| `settings` | The settings under `profiles.<name>`: a JSON Schema object (subset; `required` inside it) | resolver |
| `status` | `planned`: in the catalog with its rules and settings, but not built yet (MLM). A lab using it validates with a warning (a design for later); `preview` and `up` refuse it; the composer doesn't offer it | resolver, CLI, UI |

Strings using `secrets` anywhere else in a profile's settings (chart values) are collected too, as string secrets.

The rule checker (`profiles/rules.ts`) and the build order (`profileBuildOrder`, a topological sort
over `requires`) only read these declarations, from the registry the catalog builds. Downstream
checks use capabilities too: a metal cluster needs a host providing `rancher`, and a
metal-cluster node may not run anything that provides or conflicts with `kubernetes`. Resolved
hosts carry their capabilities, so the program never needs the registry.

The **builders** live in `program/profiles.ts`, typed against `ProfileSettings`, which is generated
from the catalog (`program/generated/profile-settings.ts`, `mise run profile-types`): a builder
reading a setting its profile doesn't declare is a compile error, and a test fails when the
generated file is out of date. Only profiles that need code have a builder, for real wiring:
Rancher (bootstrap, plugins, Fleet, staging CA), the cloud provider (its kubeconfig secret), Hauler,
Landlock, the Observability agent. A profile with a `distribution` (k3s, RKE2)
gets the one Kubernetes builder, for its KubernetesDistribution document: a new distribution is a
KubernetesDistribution and a Profile naming it, no code. No builder sets chart values. A profile that only installs
its chart (Sprouter, Outrider) has none: the generic chart builder installs it once the profiles it
requires or uses are ready, with its Profile document's namespace and values, and reports the
release as the `ready` of each of its capabilities. A test checks that every profile has a builder
or a chart. The program builds each host's profiles in
`profileOrder` (from the resolver), and the build loop does all the capability wiring from the
Profile documents (`lab.profiles`: each one's `provides` and what it waits for): a builder gets
`after`, what its `requires`, `uses` and `requiresWhen` name, ready, and returns its own `ready`,
which the loop reports under every capability the profile provides on the host. Only k3s and RKE2
report their fallbacks apart (ServiceLB, Traefik and the Gateway API are ready at different
moments). What a builder hands on in code is access only: the host's cluster (`kubernetes`),
Rancher (`rancher`) and Rancher's Fleet installs. No builder names another profile's capabilities.

A builder (`ProfileBuilder`) has a step for each place and moment it acts, and the program runs
every profile through the same loops; none is wired by name:

| Step | Runs | Example |
|---|---|---|
| `boot` | `bootcmd` lines for nodes the lab creates (VMs, a cluster's machines; a metal cluster's profiles for its nodes) | Landlock turned on |
| `setup` | on a host or metal node before anything uses it: an existing machine before its own setup, a VM once cloud-init is done | the Landlock check, a machine's reboot |
| `cloudInit` | the host's `runcmd` (over SSH on a machine), and its uninstall | k3s, RKE2 |
| `host` | on a lab host once it's up, in `profileOrder` | Rancher, Hauler, ChartProfiles |
| `cluster` | on a downstream cluster once it's Ready, in its build order | ChartProfiles, the Landlock DaemonSet |
| `harvester` | on a Harvester with its base, before its VMs (children of the base) | ChartProfiles as add-ons (the DNS controller) |
| `last` | once every cluster exists, on each target the profile is on | SUSE Observability agents |

A test checks that every target a profile declares has a step that runs there. Builders with
more than a few lines live in `program/builders/<profile>.ts`.

Profiles' checks are all declarations (`phases/checks.ts` runs them on each host, cluster and
Harvester a profile is on): no profile has resolver code of its own. Landlock declares
`osFeatures: [landlock]` and `notOnClusterTypes` (k3k, EKS), cert-manager `labRequires: [acme]`.
What the engine sets in a chart's values is `lockedValues`, templates included: the DNS
controller's connection, the lab's domain and its records' comment.

**Adding a profile**: a `Profile` document in `lab/catalog/profiles/` and `mise run profile-types`.
A profile that only installs charts or manifests needs nothing else (its HelmChart documents and
its Profile's `charts` say it all, Kubewarden's three charts included); one with real wiring also gets
a builder (plus its components in a package). A check no declaration covers is a new declaration,
not code for one profile. No changes to
the resolver's or the program's main loops, or the CLI.

---

### 7.7 How the program reaches Harvester (M1)

- **One namespace per lab** on every Harvester it uses, named after the lab. VMs, disks, cloud-init
  secrets, networks, IP pools, the key pair and images live there. Cluster-wide pieces (the storage
  class, the DHCP add-on, the DNS controller in `harvester-system`) are the only exceptions.
- **No Harvester credentials in state.** For every run the CLI logs in (8-hour token, logged out
  afterwards) and writes a temporary kubeconfig with one context per Harvester, named after it.
  Kubernetes providers only record the context name, so `destroy` works later with a fresh login.
  `KubeValue` (a small dynamic resource that waits for fields Harvester fills in, such as a VM's IP
  address) reads the same file.
- **Isolated registry config.** Pulumi runs get empty `DOCKER_CONFIG`/`HELM_REGISTRY_CONFIG`, so
  public OCI charts don't depend on the user's Docker credential helpers.
- **Networks** are only created when a host or pool uses them or they have DHCP.
- **VM readiness** is the KubeVirt `AgentConnected` condition: the guest agent reports the IP,
  which the DNS controller needs. Every OS profile therefore installs `qemu-guest-agent`.
- **Cloud-init** is the OS profile's cloud-config (§6). SLES registration is the profile's once-only `bootcmd`,
  because cloud-init's `packages:` module runs before `runcmd` and an unregistered SLES can't install.
  No network-data is sent: cloud-init's fallback configures DHCP on the first NIC.
- **Image uploads from local files** are not implemented yet (download URLs only).

### 7.8 How the program reaches AWS

- **No AWS keys in state either.** For every run the CLI writes a shared credentials file with a
  profile per site (`lab-<site>`) and an empty AWS config, next to the run's kubeconfig, and points
  `AWS_SHARED_CREDENTIALS_FILE` / `AWS_CONFIG_FILE` at them. Each site's AWS provider records only
  its region and profile name, so `destroy` works with the keys of the day; the user's own
  `~/.aws/config` (SSO, a default region) doesn't mix in.
- **Rancher does hold the keys**: its Amazon EC2 cloud credential (EC2 machines and EKS clusters both use it) is the site's keys (the dynamic
  resource creating it keeps them, encrypted, in state, as the Harvester credential does Rancher's
  password). A key change updates the credential in place.
- **Default tags** on each site's provider tag everything the engine creates there.

## 8. DNS and TLS

- **DNS**: the `harvester-dns-controller` ChartProfile on a Harvester (its `profiles:`) installs the
  harvester-dns-controller as a Harvester add-on (the generic add-on install: no code of its own) (`Addon` in `harvester-system`, labelled
  experimental, from its `oci://` chart with an empty repo, which Harvester's helm-controller pulls
  by reference) as part of the Harvester's base, so VMs come after it and go before it, and gives
  every Harvester VM a record under `domain`. Its settings: `backend` (`routeros` or `glinet`),
  `host`, `credentials`, `ttl`, `useTls`, `tlsVerify`, and `values` for any other chart value; the connection, the login, the lab's domain and namespace, and the comment its records
  carry on the router are its `lockedValues` (templates) and `values` can't override them. That comment is
  `managed-by=harvester-dns-controller/<harvester>`: the controller lists, and at startup cleans
  up, the router's records by exact comment, so controllers of Harvesters that share a router never
  remove each other's records. It takes over a record of a name it manages that carries another
  comment, so changing the comment re-tags the live records. The add-on's values are visible (and editable) under the Harvester's
  Add-ons, so the router's password is a Secret of its own (`existingSecret`). It used to be a Helm
  release of the same name; the add-on replaces it, the release removed first. Physical (SSH) machines
  already have DNS records; the lab doesn't manage them.
- **TLS**: ACME with Let's Encrypt and Cloudflare DNS-01. This works for internal-only names
  because only the `_acme-challenge` TXT record is public.
  - Kubernetes hosts: cert-manager with a Cloudflare ClusterIssuer and a certificate for
    `<host>.<domain>`.
  - Hosts without Kubernetes (MLM, Hauler on systemd): `lego` (a catalog `Binary`) gets the
    certificate for `<host>.<domain>` with the lab's Cloudflare token, with a systemd timer for
    renewal. MLM receives it during `mgradm install`.
- `tls.acme` names an `AcmeServer` document (§17): `letsencrypt`, `letsencrypt-staging`, or one a
  team adds. An AcmeServer with a `ca` (staging) is a CA nothing trusts: Rancher serves those
  roots as its private CA, its agents verify against them strictly, and the engine's own clients
  skip verification.

---

## 9. Feature notes

### 9.1 Rancher

The `pulumi/` flow is ported as-is: Rancher Helm install, wait for the `local` Fleet cluster to be
Ready, bootstrap the admin password, UI plugins, Fleet secrets/groups/repos, optional Liz.

Before proceeding, the engine also waits for Rancher's webhook to roll out and admit a dry-run
Secret, then for `cattle-capi-system/capi-controller-manager` to finish its rollout. Local Ready
alone does not mean Cluster API (CAPI) is ready: Rancher installs it separately. The CAPI wait uses
`timeouts.rancherReady`, requires the Deployment's latest generation to be observed and all updated
replicas available, and fails explicitly on timeout. Harvester imports, downstream machine configs
and clusters depend on this readiness gate. It is not a fixed delay or a repair for an existing
false `Bootstrapped` condition; Rancher's first-bootstrap driver-config race still needs an
upstream fix.

How Rancher is reached is the `rancher` profile's `exposure` setting: `gateway` (the chart's
`networkExposure.type: gateway`: a Gateway on the host's GatewayClass, terminating TLS with the host's
wildcard certificate, and HTTPRoutes, plus the HTTP to HTTPS redirect), `ingress` (an Ingress), or
`auto` (the default: gateway when the host has the `gateway-api` capability). `gateway` requires it
(`requiresWhen` with `equals`), so asking for it on a host without one is a validation error.
`gateway-api` is a capability of its own, "a GatewayClass on this host", next to `ingress`: the
`traefik` profile provides it, and k3s and RKE2 as a fallback, with their own Traefik. For the latter
the engine turns on Traefik's Gateway provider with the distribution's HelmChartConfig
(`rke2-traefik`, `traefik`), applying the Gateway API CRDs first where the distribution doesn't ship
them (k3s; RKE2 does), and waits for the GatewayClass before Rancher.

### 9.2 Rancher-provisioned clusters on Harvester

1. **Import the Harvester into Rancher**: a management cluster with label
   `provider.cattle.io=harvester`, then Harvester's `cluster-registration-url` setting = the
   registration URL. Once per Harvester, only when a downstream cluster uses it.
2. **Cloud credential** for that Harvester.
3. **Cloud-provider kubeconfig**: `POST /k8s/clusters/<harvester-id>/v1/harvester/kubeconfig`
   (dynamic provider). Needed for LoadBalancer and CSI support in the new cluster.
4. **`HarvesterConfig`** per pool (`rke-machine-config.cattle.io/v1`): CPU, memory, disk JSON
   (image `namespace/name`, size, storage class), network, VM namespace, SSH user, user data from
   the OS profile.
5. **`provisioning.cattle.io/v1` Cluster** with machine pools, cloud credential, labels,
   `cloud-provider-name: harvester` and the kubeconfig from step 3 as `cloud-provider-config`.
6. Wait for `Ready`; export the kubeconfig.

The `HarvesterConfig` and `Cluster` classes for steps 4–5 come from `@lab/crds` (§12).

### 9.3 Metal clusters

Same Cluster object without machine pools (`MetalCluster` in `@lab/rancher`; Rancher calls it a custom
cluster, and the component was `CustomCluster` until it was renamed: an alias keeps existing stacks'
clusters). The node command
comes from the cluster's `ClusterRegistrationToken` (the insecure one with Let's Encrypt staging;
the token itself from the Secret it names), gets the node's role flags and `--node-name`, and runs
as root on each node with `@pulumi/command` `remote.Command`. Then the Cluster is waited on until
Ready.

A node is any host without a Kubernetes profile: a `Machine`, or a `HarvesterVM` with no
profiles; as a Kubernetes host it gets its OS profile's `kubernetes` part (§6). A lab VM gets it from
its user data and is waited on until cloud-init is done; a `Machine` gets that part's packages and
`runcmd` over SSH before it registers (it has to be registered with its vendor already, and is never waited on for cloud-init).

On destroy the Cluster is deleted first, while the nodes' agents still run; then every `Machine`
node is cleaned up with the RKE2/k3s and `rancher-system-agent` uninstall scripts, because it is
not deleted. A lab VM is just deleted.

**Profiles on existing machines.** A `Machine` with profiles gets no user data (it may not even
have cloud-init). What a VM's user data would run (the OS profile's `packages` and `runcmd`, then
the profiles' install commands, e.g. the distribution's config file and
`install`) runs over SSH as root instead, as one `remote.Command`. Its delete runs the profiles'
uninstall scripts (a distribution's `uninstall`), last built first, because the machine stays;
everything the profiles created on the machine's cluster is `deletedWith` that command, as it is
with a VM. The machine needs SSH with the lab's key as root or a passwordless sudoer, and its OS
already registered.

### 9.4 Hauler

What a store holds is a `HaulManifest` document (§17), by name: `images` (`name`, `platform`),
`charts` (`name`, `repoURL`, `version`, `addImages`, `addDependencies`) and `files` (`path`,
`name`), rendered into Hauler's own content documents (`content.hauler.cattle.io/v1` Images,
Charts, Files). The built-in ones are in `catalog/hauler/` (`rancher-2.15`, a starter set); a lab
or the personal config can add its own. A profile's `manifests` setting is typed
`type: haulManifest`, so the resolver checks each name, and the lab carries only the ones it uses.
Hauler copies its store into what it serves when it starts, so each sync is followed by a restart.
Content a dropped manifest brought stays in the store.

- **`hauler`** (systemd, for a host without Kubernetes; a Profile with code). One uploaded script
  (`HaulerRegistry`, `packages/kubernetes/src/hauler.ts`), run again in place when anything
  changes: the `hauler` and `lego` Binaries for the host's architecture, the manifests in
  `/var/lib/hauler/manifests`, `hauler store sync`, a certificate for `<host>.<domain>` from the
  lab's ACME server (lego, DNS-01 with `tls.cloudflare`, the token in a root-only env file), the
  `hauler-registry` service (`hauler store serve registry --port <port>` with that certificate),
  `hauler-fileserver` when `fileserverPort` is set, a daily `hauler-cert.timer` that renews and
  restarts them, and the ports as a firewalld service when firewalld runs. With `tls.acme: none`
  it serves plain HTTP. Its delete removes all of it, the store too; a VM is just deleted. The
  script holds the token: it's a secret, and removed from the host once it ran. It may take
  `timeouts.haulerSync`.
- **`hauler-chart`** (Kubernetes, a ChartProfile). The official `hauler-helm` chart, its registry's
  ingress at `registry.<target fqdn>` (and the fileserver's at `files.<target fqdn>`) with the
  wildcard certificate, its store a `ReadWriteOnce` volume. The chart's own loader only takes
  manifests from URLs or a node's disk, so the profile's objects do it: a ConfigMap with the
  manifests (`haulManifests(settings.manifests)` in a template), and a Job that syncs them into
  the chart's volume and restarts its Deployments. The Job carries a hash of the manifests, so a
  change replaces it; the profile is ready when it completes (`timeouts.haulerSync`).
- Manifests are hand-written for now; generating them from a Rancher version can come later.
- A `harbor` profile can come later as a separate profile; it is not in v1.
- Syncing a full Rancher image set is large and slow; disk size is the user's responsibility.

### 9.5 Multi-Linux Manager

The subscriptions below are not available yet. They will be added as secrets (`mlm-regcode`,
`scc-org`) in the personal config when needed; this milestone is last for that reason.

1. SL Micro VM registered with SCC using the **MLM server registration code**.
2. `mgradm install podman <fqdn>` with admin password, organisation credentials, and the ACME
   certificate.
3. Add SCC **organisation mirror credentials**; sync products. `products: auto` (the default)
   syncs only what the lab's `mlm-client` hosts need (their OS profiles), to keep rebuilds short.
4. Create activation keys (one per client OS by default) and bootstrap repositories.
5. Clients bootstrap through the MLM API (salt-ssh) after products for their OS are synced.

Because a lab is always rebuilt from scratch, the channel sync is paid on every `up` (tens of
minutes to hours). Accepted for now; an external mirror can be added later.

### 9.6 SUSE Observability agents

SUSE Observability itself is a Fleet HelmOp, on the clusters with the `observability` Fleet profile
(which provides `suse-observability` and outputs its URL). The `suse-observability-agent` Profile
puts an agent on a lab host's cluster, a downstream cluster, or a Harvester itself (`targets`), and
reports it to one of those clusters: `observer` (a `clusterRef`). In the UI an arrow runs from what
it's on to its observer.

- **Admin token.** The instance's bootstrap service token comes from `fleet-secrets` (the
  `suse-observability-token` input, a secret) with a long `ttl` (the chart's default is 24h, after
  which nothing could be registered or cleaned up). The agent's `adminToken` defaults to the same
  secret. It's an API credential (the API, like `sts`, takes tokens, not a login), apart from the
  `admin` user's UI password: the `suse-observability-password` input, `global.suseObservability.adminPassword`.
  The instance's values file (`fleet-secrets`) needs the license, token and password inputs.
- **Registration** (`ObservabilityRegistration`, a dynamic resource), the calls `sts` makes, through
  the REST API with the admin token in `X-API-Key`: it waits until `/api` answers
  (`timeouts.observabilityReady`: Fleet installs the instance in its own time; a rejected token fails
  at once), then `PUT /api/security/subjects/agent-<name>`, `POST /api/security/permissions/agent-<name>`
  (`update-metrics` on `system`), and `POST /api/security/tokens` (`agent-<name>`, role `agent-<name>`),
  replacing a token of that name left by an earlier attempt (a token's value is only shown when it's
  made). Then the cluster's instance of the `kubernetes-v2` StackPack (`sts stackpack install`):
  `POST /api/stackpack/kubernetes-v2/provision?unlocked=fail` with `kubernetes_cluster_name` the
  agent's cluster name, reusing an instance that has that name (`GET /api/stackpack`). Its delete
  uninstalls that instance (`POST …/deprovision/{id}`) and removes the tokens and the subject; an
  instance that's gone is skipped. A registration made before StackPacks gets its instance in place.
  An agent on a Harvester also makes sure the `suse-virtualization` StackPack has its one instance
  (no parameters; reused when it's there, and left when an agent goes, since it serves every
  Harvester), and its add-on gets `otel: { enabled: true, integrations: { suseVirtualization: true,
  rancherAgent } }`, `rancherAgent` true when the Harvester is imported into a Rancher of the lab (a
  Harvester downstream cluster runs on it).
- **Install**: the `suse-observability-agent` chart in namespace `suse-observability-agent`, its
  service token in a Secret (`global.apiKey.fromSecret`), `stackstate.url` the observer's receiver
  (`<url>/receiver/stsAgent`), `stackstate.cluster.name` the host's, cluster's or Harvester's name
  (`clusterName`). On a Harvester it's a Harvester add-on, the Secret next to it. Images come from
  registry.rancher.com, which allows anonymous pulls.
- **Order**: agents are built last (the builder's `last` step, `program/builders/suse-observability-agent.ts`), after their observer cluster, so a
  Rancher host or a Harvester can report to a cluster built after it.
- **StackPacks on an instance** (`stackPacks` on the cluster running it): a downstream cluster
  with a Fleet profile providing `suse-observability` lists the catalog StackPacks its instance gets
  (`stackPacks: [ open-telemetry, suse-ai ]`), installed with its bootstrap token (the lab's
  `suse-observability-token` input, which its values file uses too; required then). Nothing installs
  a StackPack on another cluster's say: a profile's `observerStackPacks` (`on` one of its
  `clusterRefs` fields providing `suse-observability`, `expects` StackPack names) only states what
  the instance it sends to should have, and one missing from that cluster's `stackPacks` is a
  warning (the `opentelemetry` profile expects `open-telemetry` and `suse-ai`). The program makes
  one `ObservabilityStackPack` (a dynamic resource, `packages/apps/src/stackpack.ts`) per cluster and
  StackPack, after the cluster and its Rancher's Fleet HelmOps; one taken out of the list is
  uninstalled by its delete (`POST /api/stackpack/<name>/deprovision/{id}`), skipped when the
  instance is gone. In the UI they're square tokens on the cluster's box, dragged from the
  palette's StackPacks section (a cluster without a Fleet profile providing `suse-observability`
  refuses them) or added in its form, and dragged back to the palette to remove. The calls `sts stackpack` makes:
  - A `StackPack` document without a `url` is in every instance's catalog: `POST /api/stackpack/<name>/provision?unlocked=<strategy>`
    (its latest version, or `&version=`).
  - One with a `url` is built from source, as SUSE doesn't publish the `.sts`, before `up`, by
    `lab stackpacks` (`mise run stackpacks`, `cli/src/stackpacks.ts`): it downloads the archive (a
    GitHub tag's zip, `{version}` in the URL), takes the StackPack's directory (`path`; what
    `scripts/package-stackpack.sh` packs: `README.md`, `stackpack.yaml`, `settings`, `resources`,
    `icons`, `includes`), and zips it sorted, stored, one timestamp, so the same source gives the
    same bytes (`fflate`), into `lab/.cache/stackpacks/<name>-<version>.sts` (not in git). Its
    `sha256` must match, or nothing is written: a tag moved to other content is refused. One that's
    there with that sha256 is kept (`--force` builds it again). `preview` and `up` refuse a lab whose
    StackPacks from source aren't built, or aren't the pinned ones, before Pulumi runs. Built there,
    not in the resource's provider: that's serialized into the state, and can't capture modules or
    objects. The provider reads the file (checking its sha256 again) and uploads it: `POST /api/stackpack`
    (multipart, field `stackPack`) unless `GET /api/stackpack/<name>/versions` has that version
    already (uploads are immutable), then the provision with `&version=`; a StackPack at another
    version is upgraded (`POST …/upgrade?unlocked=`).
  - It's waited on (every 3s, `timeouts.observabilityReady`) until its instance is `INSTALLED` or
    `WAITING_FOR_DATA`, at that version; `ERROR` fails at once.

### 9.7 Landlock

[Landlock](https://docs.kernel.org/userspace-api/landlock.html) is the kernel's sandboxing LSM.
OpenShell's agent sandboxes need it on every node they can run on, or no sandbox starts (the
[OpenShell writeup](https://github.com/wiredquill/openshell/tree/main/docs/landlock)); inference
engines don't. So it's a profile, `landlock`, on just the hosts and clusters that run sandboxes,
and a capability, so what needs it can `requires: [landlock]`. The lab's kernels have it built in
(`CONFIG_SECURITY_LANDLOCK=y`); what differs is whether it's in the active LSM list, which only
`lsm=` on the kernel command line changes, and that takes a reboot.

- **The script** (`packages/os/src/landlock.ts`): nothing when `/sys/kernel/security/lsm` has
  landlock. Otherwise `lsm=landlock,<the active list>`, so SELinux or AppArmor stay on, written by
  the OS profile's `landlock.enable` (§6), then a reboot. If the command line already asks for
  landlock and it still isn't active, the kernel can't: it fails rather than rebooting again.
- **A VM or a cluster's machine** (Harvester VMs, Harvester and EC2 pools) runs it from its user
  data's `bootcmd`, after the OS profile's own. bootcmd comes before sshd and before cloud-init
  installs packages or runs `runcmd`, so Kubernetes and Rancher's agent are installed after the
  reboot, on a node that has Landlock. It runs on every boot, and does nothing once it's on.
- **An existing machine** (a `Machine`, or a metal cluster's node) gets it over SSH before its setup:
  the script, a reboot 5 seconds after it returns, a minute's wait, then the check, whose connection
  retries until the machine is back. The machine keeps Landlock when the lab goes.
- **The check.** A host is checked over SSH once it's up (a VM after cloud-init); `up` fails with
  the LSMs it has. A cluster's machines are checked by a `landlock-check` DaemonSet in `kube-system`:
  its pods read the node's LSM list (`/sys/kernel/security` from the host) and only get ready where
  landlock is in it, so `up` waits for all of them (`timeouts.resourceReady`). It stays, so a node
  added later is checked too. A metal cluster's nodes were checked over SSH before they joined.
  What requires `landlock` on a cluster waits for the check.
- **Not on k3k or EKS.** A k3k cluster runs on its parent's nodes: `validate` asks for the profile on
  the parent. An EKS cluster's nodes come from images the lab doesn't make.
- **Adding it later** changes a VM's or machine's user data, which a running VM doesn't read again:
  `up` warns, and the lab has to be recreated (§5.3). An existing machine gets it in place.
- Tried on prod-virt-ams01, on Leap 16 VMs first booted without Landlock (`lsm=` without it): an
  RKE2 VM with the profile turned it on at first boot, replacing that `lsm=`, and installed RKE2
  after the reboot; a `Machine` got it over SSH, rebooted and passed the check; the DaemonSet's pod
  got ready on a node with Landlock and kept failing, naming the LSMs, on one without. Inside pods,
  Landlock works on RKE2 (containerd 2.3) with the `RuntimeDefault` seccomp profile and without one.

---

## 10. Secrets, state and stacks

**Stacks are invisible.** The CLI uses Pulumi's Automation API with a `LocalWorkspace` on
`lab/program` (a regular Pulumi project rather than an inline program, which is the safer choice
with dynamic providers). For every command it:

1. loads and resolves the lab file,
2. resolves the secrets the lab's templates use,
3. logs in to the state backend,
4. creates or selects the stack named after `lab:`,
5. writes the resolved lab (non-secret) and the secret values (as Pulumi secrets) into stack config,
6. runs the requested operation and streams output.

**The lab's kubeconfig.** The program exports each cluster it provisioned's kubeconfig as one
secret output, `kubeconfigs`: its hosts' k3s / RKE2 (the admin kubeconfig from the host, pointed at
its address) and its downstream clusters (through Rancher's proxy, with the token Rancher keeps for
the cluster). After `up` the CLI merges them into `<lab>.kubeconfig` next to the lab file (mode
0600, git-ignored): one context per cluster, named after it, the Rancher host's current. Where it
goes from there is the user's choice; `lab kubeconfig` writes it again, `destroy` removes it.
Harvesters aren't in it: the lab doesn't provision them.

**Personal config** `~/.config/lab/config.yaml` (path overridable with `LAB_CONFIG`) holds
everything that is per person rather than per lab:

```yaml
secrets:
  hv-north:         { username: admin, password: "cmd:pass show lab/hv-north" }
  cloudflare:       { token: env:CF_API_TOKEN }
  ssh-key:          file:~/.ssh/id_ed25519
harvesters:
  hv-north: { url: https://hv-north.lab.geeko.me, credentials: "{{ secrets['hv-north'] }}" }
awsSites:
  aws-eu: { region: eu-west-1, credentials: "{{ secrets.aws }}" }   # secrets.aws: { accessKey, secretKey }
images:
  sles-16: { file: ~/images/SLES-16.0-Minimal-VM.x86_64-Cloud.qcow2 }
os: {}                    # personal OS profiles (§6)
```

**Secret values** come only from the user's environment:

- `LAB_SECRET_<NAME>` environment variables (`LAB_SECRET_HV_NORTH`; a map secret as JSON), or
- the `secrets:` section of the personal config, whose values may be literal, `env:VAR`,
  `file:path`, or `cmd:<command>` (for password managers).

A secret the lab uses is a string, or a map whose fields the lab uses (by path, `tunnel.token`) are
strings. Anything else in
`secrets:` (a nested map another tool reads, a list) is let through when the file loads, and only
a lab that uses it gets an error naming the secret and what it holds, never its value. Only the
used fields are resolved, so a `cmd:` in a field no lab uses never runs. A personal config that
doesn't load at all doesn't stop the UI: it falls back to the built-in catalog alone and shows the
config's problems.

`cmd:` is only allowed in the personal config, never in a lab file, so a shared lab file cannot
run commands on someone's machine. A lab file may contain literal credentials (for example a
Harvester password written inline); `validate` then warns that the file should not be shared.

**State** uses the local file backend in `~/.local/share/lab/state` by default
(`LAB_STATE_URL` to override). The passphrase comes from `PULUMI_CONFIG_PASSPHRASE` or
`PULUMI_CONFIG_PASSPHRASE_FILE` if set; otherwise the CLI creates a random one in
`~/.config/lab/passphrase` on first use and tells the user to keep it.

**Ownership guard.** Since several team members use the same Harvesters, `up` first writes a
`lab-owner` ConfigMap on each Harvester (`default` namespace) with the lab name, the user
(`git config user.email`, else `$USER`) and a timestamp. If one already exists for a different lab
or user, `up` stops and says who owns it. `destroy` removes it last. `lab release <harvester>`
removes a stale guard by hand.

---

## 11. Teardown guarantees

`destroy` must leave every Harvester as clean as before `up`. That means:

- No `retainOnDelete` on anything that lives on a Harvester (add-ons, networks, IP pools, images,
  storage classes, key pairs, settings, the DNS controller). Defaults are reversed compared with
  `pulumi/`'s `HelmApp`.
- **Downstream VMs first.** Each downstream cluster deletion waits until Rancher reports its
  machines gone *and* no VMs with its labels remain on the Harvester. Only then may Rancher itself
  go.
- **Harvester import is undone**: reset `cluster-registration-url` and remove the Rancher agent
  (`cattle-system` on the Harvester). To be verified in M3: whether resetting the setting is enough.
- Images are deleted only after all VMs using them.
- **Nothing on a lab VM's cluster is deleted one by one.** Everything installed on a VM's
  Kubernetes (charts, Rancher, its settings and plugins) is `deletedWith` the VM: deleting the VM
  removes it all. Uninstalling Rancher piece by piece is slow, and its `rancher-post-delete` job
  can fail and block the whole teardown. Clusters on existing (ssh) machines don't get this; their
  resources are removed normally.
- SSH hosts are restored as far as possible (k3s/RKE2 uninstall scripts, MLM client removal).
  Packages installed on them are not removed.
- A `lab destroy --check` command lists anything still left on each Harvester (VMs, volumes,
  networks, images not present before), to catch leaks during development, and on each AWS site
  (by the lab's tags: instances, volumes, the VPC and what's in it, network interfaces left in the
  VPC, and key pairs named like the lab's machines; for EKS clusters, the EKS cluster, the
  CloudFormation stacks and the launch template Rancher names after it). It exits 0 when clean, 1
  when something is left, and 3 when a check couldn't run (no access, an API error) and nothing was
  found: not known to be clean. `lab reap` runs it after each lab it destroys and exits the same way.
- **AWS: machines before the network.** An `ec2` or `eks` cluster depends on its site's network,
  so destroy deletes the cluster (Rancher terminates its machines, or deletes the EKS cluster, its
  node groups and IAM stacks, waiting up to `timeouts.downstreamDelete`) before the security group,
  subnets and VPC. Network interfaces that something else left in the VPC (a load balancer) would block
  deleting it; with no AWS cloud provider yet, the engine's clusters make none.

---

## 12. Toolchain and quality

- `lab/mise.toml`: node, bun, pulumi, plus the tasks `lab` (the CLI, run from the caller's directory
  so relative lab paths work), `test` and `typecheck`, each after `install` (`bun install`). Bun is
  the package manager only: the CLI runs on Node (tsx), and so does the Pulumi program (Pulumi's
  Node.js host; `packagemanager: bun` in Pulumi.yaml). `lab/ui` is a Bun project of its own; its
  `install` installs `lab/` too, since its server uses the engine's packages.
- **The composer and its server agree by construction.** The server (`ui/server/index.ts`) runs the
  engine itself: `/api/check` is `lab validate` and `lab plan`, plus each host's, cluster's and
  Harvester's capabilities (`capabilityReport` in `profiles/rules.ts`: what its profiles provide, what
  nothing there provides that they need), from the text as it is, errors and all. The composer shows
  those (a profile's "needs" chips, the palette's suggestions, which clusters can be an observer)
  and computes no rules of its own. The API's types are in `ui/src/api-types.ts`, a file of types
  only: the UI reads the answers with them and the server declares its answers with them, so a field
  added or dropped on one side fails to compile on the other. (The UI can't build the engine's
  modules; the cluster types' names come from `packages/schema/src/clusters/names.ts`, §5.5.)
- TypeScript is pinned to 5.9: Pulumi's TypeScript runtime (ts-node) doesn't support TypeScript 7.
- TypeScript, strict mode, a Bun workspace. Packages are consumed as source; `typecheck` runs
  `tsc --noEmit` in every package (`bun run --filter '@lab/*' typecheck`).
- **Tests**
  - `schema`: unit tests for validation and resolution, using the four example labs plus broken
    variants (missing references, profile requirements, unknown OS).
  - Components: Pulumi unit tests with mocks to check generated resources and names.
  - CI-friendly: `lab validate labs/*.yaml` must pass for every example.
- CRD bindings are generated with crd2pulumi, as in `pulumi/`, but into one package
  (`packages/crds`, `mise run crds`) rather than per package: Harvester, Rancher and cert-manager
  kinds are used across packages. Every Kubernetes object of a CRD kind uses a generated class,
  never a bare `CustomResource`. The sources are taken from the clusters the lab runs against.

---

## 13. Reference labs

> **File format (§17).** The examples here show a lab in the compact, single-map form. In a lab
> file the lab-wide fields are the `Lab` document's `spec`, and each entry under `harvesters`,
> `hosts` and `downstream` is a `Harvester`, `HarvesterVM` (`harvester:` instead of `on:`),
> `Machine` (`on: ssh`) or `DownstreamCluster` document. See `lab/labs/` for real files.

These four go into `lab/labs/` and act as acceptance tests for the design. Harvester and TLS
sections are left out for brevity.

**1. Rancher + MLM + air-gap registry**

```yaml
lab: rancher-mlm-airgap
hosts:
  rancher:  { on: hv-north, os: leap-16,  cpu: 4, memory: 16Gi, disk: 100Gi, profiles: { k3s: {}, rancher: {} } }
  mlm:      { on: hv-north, os: sl-micro-6.1, cpu: 4, memory: 16Gi, disk: 300Gi, profiles: { mlm-server: {} } }
  registry: { on: hv-north, os: leap-16,      cpu: 2, memory: 4Gi,  disk: 200Gi, profiles: { hauler: { manifests: [rancher-2.15] } } }
```

**2. Rancher provisioning RKE2 on Harvester, labelled for Fleet**

```yaml
lab: rancher-harvester-rke2
hosts:
  rancher: { on: hv-north, os: leap-16, cpu: 4, memory: 16Gi, disk: 100Gi,
             profiles: { k3s: {}, rancher: {} } }
catalog:
  fleet: { groups: { demo: { matchLabels: { env: demo } } } }
downstream:
  apps:
    type: harvester
    rancher: rancher
    harvester: hv-north
    distro: rke2
    labels: { env: demo }
    pools:
      - { name: all, quantity: 3, roles: [etcd, controlplane, worker], cpu: 4, memory: 8Gi, disk: 60Gi, os: sles-16 }
```

**3. MLM managing four Linux distributions**

```yaml
lab: mlm-multi-os
hosts:
  mlm:      { on: hv-north, os: sl-micro-6.1, cpu: 4, memory: 16Gi, disk: 400Gi, profiles: { mlm-server: {} } }
  sles-01:  { on: hv-north, os: sles-16,      cpu: 2, memory: 4Gi,  disk: 40Gi,  profiles: { mlm-client: { server: mlm } } }
  ubuntu-01:{ on: hv-north, os: ubuntu-24.04, cpu: 2, memory: 4Gi,  disk: 40Gi,  profiles: { mlm-client: { server: mlm } } }
  rocky-01: { on: hv-north, os: rocky-9,      cpu: 2, memory: 4Gi,  disk: 40Gi,  profiles: { mlm-client: { server: mlm } } }
  leap-01:  { on: hv-north, os: leap-16,      cpu: 2, memory: 4Gi,  disk: 40Gi,  profiles: { mlm-client: { server: mlm } } }
```

**4. Rancher + metal cluster on a physical machine**

```yaml
lab: rancher-custom-edge
hosts:
  rancher: { on: hv-north, os: leap-16, cpu: 4, memory: 16Gi, disk: 100Gi, profiles: { k3s: {}, rancher: {} } }
  nuc-01:  { on: ssh, address: nuc-01.lab.geeko.me, user: root, os: sles-16 }
downstream:
  edge:
    type: metal
    rancher: rancher
    distro: rke2
    labels: { env: edge }
    nodes: [{ host: nuc-01, roles: [etcd, controlplane, worker] }]
```

---

## 14. Milestones

| # | Scope | Done when |
|---|---|---|
| M0 | `lab/` skeleton: mise, workspace, CLI (`validate`, `plan`, `preview`, `up`, `destroy`, `outputs`), schema + resolver with tests, secrets, ownership guard | `validate` passes on the four example labs; `up` of an empty lab works |
| M1 ✅ | Harvester base (per-lab, derived images), Harvester hosts, OS profiles, DNS, unique naming | Plain VMs on one Harvester; `destroy --check` is clean. Deferred: a lab across two Harvesters (advanced), uploading local image files, host TLS with lego (moves to the first profile that needs it, M5/M6) |
| M2 🟡 | SSH access, `k3s`/`rke2`, cluster TLS (cert-manager + Let's Encrypt), `rancher` (plugins, Fleet, Liz) | See §14.1. Done on asgard with k3s and RKE2, including clean teardown; open: a run with `letsencrypt` (production) and with the Fleet secrets |
| M3 | Harvester import per harvester, `downstream.type: harvester`, cloud-provider config, labels → Fleet groups, teardown ordering | Reference lab 2 builds and destroys cleanly |
| M4 ✅ | SSH hosts, `downstream.type: metal` (was `custom`), node cleanup | Reference lab 4. Done on asgard: a metal cluster on a lab VM (`labs/asgard-m4.yaml`); profiles on `Machine`s (`labs/asgard-m4-machines.yaml` on the bare VMs of `labs/asgard-m4-vms.yaml`: k3s with ServiceLB, RKE2 with MetalLB); Rancher on a `Machine` with a metal RKE2 cluster on two more (`labs/asgard-m4-custom.yaml`, on the same VMs); each with clean teardown and uninstall |
| M5 | `hauler` (systemd) and `hauler-chart` (Kubernetes), HaulManifests, lego certificates | Registry part of reference lab 1. Built and tested under mocks; not yet run against a lab |
| M6 | `sl-micro-6.1`, `ubuntu-24.04`, `rocky-9`; `mlm-server`, `mlm-client` | Reference labs 1 and 3 |
| M7 | Docs for lab authors (`lab/README.md`), more examples, `AGENTS.md` | Someone new can write a lab without reading TypeScript |
| M8 | More backends than Harvester: the host/site seam (phase 1), libvirt, EC2 and Hetzner VMs, stop/start, hybrid | §18 |

---

### 14.1 M2 — Rancher on a lab VM

**Goal**: a lab file with one Harvester VM carrying `k3s` + the app profiles + `rancher` gives a
working Rancher at `https://rancher.<host>.<domain>` with a trusted wildcard certificate, UI
plugins and Fleet, and destroys cleanly. That is `pulumi/setups/sample-setup` minus the Harvester
import, which belongs with Rancher-provisioned clusters in M3.

**Separation.** Every app is its own profile and its own component; Rancher only consumes what
they provide (§5.4):

```
packages/kubernetes   k3s/RKE2 cloud-init, kubeconfig over SSH -> ClusterAccess, HelmApp
packages/apps         CertManager, Sprouter, Traefik, Outrider (each: ClusterAccess in, outputs out)
packages/rancher      RancherServer, bootstrap, UI plugins, Fleet (consumes ClusterAccess + app outputs)
```

Profile builders get two phases: `cloudInit` (contributions to the VM's cloud-init, e.g. the k3s
install, before the VM exists) and `build` (resources after it is up).

**Work items**

1. **SSH access to hosts.** A `HostAccess` per host (address, user, private key from
   `ssh.privateKey`). `@pulumi/command` waits for `cloud-init status --wait` over SSH and fails
   with the tail of `cloud-init-output.log` when cloud-init failed. Works for Harvester VMs and
   `ssh` hosts alike.
2. **`k3s` / `rke2`.** Installed from cloud-init as their `KubernetesDistribution` documents say
   (install command, config file; §17), with the built-in ingress disabled there (Traefik is its own profile), with the OS
   profile's `kubernetes` part (§6), which turns firewalld off. The kubeconfig is read over SSH, its server
   rewritten to the host's address, and kept as a Pulumi secret: the one credential in state,
   encrypted, gone with the lab.
3. **`cert-manager`.** Chart, Cloudflare token secret, a ClusterIssuer for the `AcmeServer`
   `tls.acme` names (named after it), and the wildcard certificate labelled
   `sprouter.geeko.me/enabled`.
4. **`sprouter`**, **`traefik`** (Gateway API CRDs first), **`outrider`**: as in `pulumi/` today.
5. **`rancher`.** Rancher Prime chart with the Traefik ingress and the propagated wildcard secret,
   `server-url`, the profile's `settings` and `features` (by default the
   `harvester-baremetal-container-workload` feature), wait for the `local` Fleet
   cluster to be Ready, bootstrap the admin password. Produces `RancherAccess`.
6. **Plugins and Liz** inside the `rancher` profile (they are Rancher extensions).
7. **Fleet** inside the `rancher` profile: the Fleet secrets named explicitly under
   `fleet.secrets` (appco and scc as credentials, the observability license as a string),
   ClusterGroups from `fleet.groups`, GitRepos (`default` = today's `lab-setup-*` repos).
   Since replaced by the Fleet catalog (§16.3).
8. **Versions** of everything in `program/versions.ts`, overridable per lab. Since moved to the
   catalog (§16.2).
9. **Profile rules**: `requiresWhen` and secret settings of the shape `credentials`, with tests.

**Done when**

- `labs/asgard-m2.yaml` comes up with `tls.acme: letsencrypt-staging` during development and
  `letsencrypt` for the final run (Let's Encrypt allows 5 certificates per week for the same
  names); Rancher answers at `rancher.<host>.<domain>`; the admin password logs in; plugins are
  installed; the Fleet GitRepos exist and the `local` cluster is Ready.
- The same lab with `rke2` instead of `k3s` comes up.
- `lab destroy` followed by `lab destroy --check` is clean.

**Not in M2**: importing Harvester into Rancher, downstream clusters (M3, M4), HA Rancher,
profile bundles (a shorthand for "the Rancher stack"; possible later, as data).

## 15. Decisions and open questions

Decided:

- **Users write YAML only.** TypeScript and Pulumi are the engine; lab authors never touch them.
- **Team use.** Other team members run labs too: shared lab files, personal config for endpoints,
  credentials and image paths, an ownership guard on each Harvester, and clear validation errors
  and author docs are first-class requirements, not polish.
- **Secrets** from env vars or the personal config (§10).
- **Rancher is single-node**: the `rancher` profile attaches to one host.
- **MLM subscriptions** are added to the personal config as secrets when MLM work starts.
- **No `@pulumi/rancher2`** (§7.4).
- **Images** from a download URL or a local file (§6).
- **Harvester `url`/`credentials`** in the lab file or the personal config (§5.2).
- **DNS**: every Harvester VM gets a record; physical machines already have one.
- **DHCP and DNS add-ons always**; VLANs optional. Harvester 1.8 and newer.
- **Hauler manifests** are hand-written.

- **OS profiles are YAML**, extensible from the personal config and the lab file (§6).
- **DHCP on the untagged network is optional** (§5.2).

Still open (doesn't block M0–M2):

1. **Extra hostnames on a host** (for example several ingress names on one k3s VM). Today every
   host gets exactly one name; if a profile needs more, we need to know whether the DNS controller
   can create extra or wildcard records.

---

## 16. Catalog: defaults as data

> **File format.** The catalog, lab files and the personal config are documents now (§17), and a
> lab's Harvesters, hosts and downstream clusters are documents of their own. This
> section describes *what* the catalog holds; where its examples show the earlier map-style
> syntax (`catalog.components.rancher.version`, `components/<name>.yaml` with a `profile:`
> section), read them through §17's mapping: each entry is a document of the matching kind, and an
> override is a document of the same kind and name.

**Problem.** Much of what a lab installs is fixed in TypeScript: the Fleet GitRepos and their
ClusterGroup (`DEFAULT_REPOS`), which secrets and values files the `apps/` tree expects and how
they're rendered (`fleet.ts`), chart repositories and names (Rancher Prime, cert-manager, Traefik,
Sprouter, Outrider, the DNS controller, the cloud provider, Liz), the UI plugin repository and the
default plugin set, default versions (`versions.ts`), and smaller choices (downstream CNI, chart
values like Sprouter's excluded namespaces). Changing any of them means changing code, which goes
against §2: lab authors write YAML only. Typical needs we can't meet today:

- test a branch or fork of the `apps/` tree, or only some of its repos;
- add a team's own Fleet repo with its own secrets;
- use community Rancher instead of Prime, or a mirror for charts (needed for the airgap lab, M5);
- bump a version or add a UI plugin for everyone without a code change;
- set a chart value the profile doesn't expose.

**Idea.** Same model as OS profiles (§6): defaults are YAML documents in a **catalog** shipped with
the engine, and the personal config and the lab file can override or extend them, later sources
winning. The engine keeps only what is truly its contract (Rancher's namespaces, Kubernetes and
Harvester API paths, the labels that tie cert-manager to Sprouter, the ACME endpoints behind
`tls.acme`).

### 16.1 Layout and layering

```
lab/catalog/
  components/            # one file per component: chart/manifest, version, its profile (16.2, 16.10)
  plugins.yaml           # UI plugin repository, plugin versions, the default set
  os/                    # OS profiles, one file each (§6)
  secrets/, configmaps/  # built from the lab's inputs, placed on any cluster (16.6)
  fleet/
    groups.yaml, repos/  # Fleet: one file per GitRepo (16.3)
```

Each catalog section can be overridden under `catalog:` in the personal config and in the lab
file, entry by entry and field by field (a lab can set just a component's `version`; lists are
replaced, not merged). `lab catalog [lab.yaml]` lists the effective catalog and the layer each
entry comes from.

A version is a string, or a map of Harvester minor to version for components that follow the
Harvester they run on (the vm-dhcp-controller add-on); an unknown, newer Harvester gets the newest
version listed.

### 16.2 Components and chart values

Every component the lab installs is one entry with its version: a Helm chart, a manifest URL
template, or only a version for what the engine installs itself (k3s, RKE2).

```yaml
# lab/catalog/components/*.yaml (excerpts, one file each)
k3s:          { version: v1.36.4+k3s1 }
rancher:      { repo: https://charts.rancher.com/server-charts/prime, chart: rancher, version: v2.15.2 }
sprouter:     { chart: oci://ghcr.io/hierynomus/sprouter/charts/sprouter, version: 0.11.1 }
gateway-api:  { manifest: "https://github.com/kubernetes-sigs/gateway-api/releases/download/{version}/{channel}-install.yaml", version: v1.6.2 }
harvester-vm-dhcp-controller:
  repo: https://charts.harvesterhci.io
  chart: harvester-vm-dhcp-controller
  version: { "1.8": 1.8.2, "1.9": 1.9.0 }   # per Harvester minor
```

- A version is a string, or a map of Harvester minor to version for components that follow the
  Harvester they run on; an unknown, newer Harvester gets the newest version listed.
- A profile's own `version:` setting still wins over the catalog (a downstream cluster's
  `version:` likewise).
- Every chart-based profile gets an optional `values:` setting, deep-merged over the engine's
  values. Values the engine depends on (Rancher's `hostname`, `ingress.tls`, `privateCA`) are
  checked: overriding one is a validation error, so a lab can't break the wiring silently. Each
  Profile document declares them in `lockedValues` (merged last), next to `values` (defaults) and
  `namespace` (§7.6). The merge order is profile `values`, the lab's `values`, `lockedValues`.
  Values that depend on the host or other profiles are Jinja2 templates (§17).
  `"{{ secrets.name }}"` works anywhere in a lab's `values`.

```yaml
hosts:
  rancher:
    profiles:
      rancher:
        adminPassword: "{{ secrets['rancher-admin'] }}"
        values: { auditLog: { enabled: true } }
catalog:
  components:
    rancher: { repo: https://releases.rancher.com/server-charts/latest, version: v2.14.3 }   # community Rancher
```

### 16.3 Fleet: repos, HelmOps, groups and Fleet profiles

Fleet is four catalog sections, one GitRepo, HelmOp or Fleet profile per file, so each can be read,
overridden and added on its own. The secrets its bundles need are ordinary catalog secrets (16.6).

```
lab/catalog/fleet/
  groups.yaml                              # ClusterGroups by name
  repos/<name>.yaml                        # one GitRepo each
  helmops/<name>.yaml                      # one HelmOp each
  profiles/<name>.yaml                     # one Fleet profile each
```

**Fleet profiles** are what a downstream cluster asks Fleet for. A `FleetProfile` is only `labels`
and `annotations` (templates over `lab` and `cluster`: `name`, `type`, `rancher`, the Rancher host's
name), with `requires`, `provides` and `conflicts` among the Fleet profiles on one cluster; it installs
nothing itself. The bundles and HelmOps whose targets select its labels install the app, reading its
annotations. A Fleet profile can also declare `outputs` by capability it provides, templates as its
labels are, rendered per cluster for the engine: the `observability` profile's
`suse-observability: { url: "https://observability.{{ cluster.name }}.{{ lab.domain }}" }` is where
agents report and register (§9.6). They're a kind of their own, apart from a host's `Profile` (whose charts and objects the
engine installs), and the UI keeps them apart: a separate list, square tokens on cluster boxes.

```yaml
# profiles/security.yaml
kind: FleetProfile
metadata: { name: security, description: SUSE Security (NeuVector) }
spec:
  icon: shield-check
  labels: { needs-security: "true" }        # apps/platform/suse-security selects on it
  annotations:                               # and reads these
    hosted-domain: "{{ lab.domain }}"
    rancher-host: "{{ cluster.rancher }}"
  requires: [ block-storage ]                # storage or longhorn provides it
```

A cluster's `fleetProfiles` must exist and satisfy each other's `requires` and `conflicts`. Their
labels and annotations are merged into the cluster's own; a key set to two different values (two
profiles, or a profile and the cluster) is an error, not a silent override.

**HelmOps** are for charts too big for a GitRepo. Fleet puts a GitRepo's remote charts, every file of
them, in the Bundle; etcd refuses one over ~1.5 MiB (`etcdserver: request is too large`), and the
whole repo stops. A HelmOp's Bundle only names the chart: Fleet's agents pull it from the repo
themselves (on by default since Fleet 0.13). `FleetHelmOp` has a fleet.yaml's helm fields (`repo`,
`chart`, `version`, `releaseName`, `values` with Fleet's `${ }` templates, `valuesFrom`),
`defaultNamespace`, `labels`, `diff`, and a `target` group or a cluster `selector`; `default`,
`helm.secret` and `uses` as a repo's. A `rancher` profile creates the defaults, or the ones its
`fleet.helmOps` lists. suse-observability is one: it was `apps/platform/suse-observability`, and its
chart's subcharts made the `lab-setup-platform` repo fail.

```yaml
# repos/lab-setup-appco.yaml
default: true                              # created when a rancher profile lists no fleet.repos
url: https://github.com/SUSE-Technical-Marketing/suse-rancher-prime-setup.git
branch: main
paths: [/apps/appco]
target: all-downstream-clusters            # a group from groups.yaml
helm: { secret: application-collection-basicauth, repoURLRegex: "oci://dp.apps.rancher.io/*" }
uses: [fleet-secrets]                      # catalog secrets its bundles read when there
```

**In the lab file** the `rancher` profile picks repos; inputs are lab-wide (16.6), and
everything else is a catalog override:

```yaml
hosts:
  rancher:
    profiles:
      rancher:
        adminPassword: "{{ secrets['rancher-admin'] }}"
        fleet:
          repos: [lab-setup-base, lab-setup-appco, team-apps]   # default: repos with default: true
inputs:
  appco: "{{ secrets.appco }}"
catalog:
  fleet:
    groups: { demo: { matchLabels: { env: demo } } }
    repos:
      lab-setup-base: { branch: my-feature }                   # change one field
      team-apps: { url: https://github.com/example/team-apps.git, paths: [/], target: demo }
```

Rules, all checked by `validate`:

- A repo's secrets are created on the Rancher host, in the GitRepo's namespace (where Fleet looks
  for them), whatever namespace the secret's own definition names.
- **A repo's `helm.secret` is required**: Fleet rejects the GitRepo without it. A default repo
  whose Helm secret can't be built is skipped; one the lab lists by name is an error. Secrets in
  `uses:` are created when possible and otherwise only reported.
- **One vocabulary with profiles**: `requires` is a hard dependency, `uses` a soft one. A repo
  requires its `helm.secret` and uses the secrets in `uses:`; a secret `requires` capabilities of
  the host it lands on, exactly like a profile.
- Every catalog group is created, so groups are also there for GitRepos made in the UI.
- `lab plan` lists each repo, and every repo skipped with what it waits for.

### 16.4 UI plugins

```yaml
# lab/catalog/plugins.yaml
repo: { name: rancher-ui-plugins, gitRepo: https://github.com/rancher/ui-plugin-charts, branch: main }
versions: { harvester: 1.8.2, kubewarden: 4.2.1, ... }
default: [harvester, virtual-clusters, kubewarden, vulnerability-scanner, rancher-ai-ui]
```

The `rancher` profile's `plugins:` takes names (versions from the catalog; default set when
absent, `[]` for none) or `{ name: version }`. A layer can override parts of `repo` (a fork, a
branch) and single versions; `default` is replaced whole.

### 16.5 Downstream clusters

`downstream.<name>` (harvester, ec2, metal) gets `distro`, a KubernetesDistribution in the catalog
(default `rke2`; an unknown one is a validation error), `cni` (default the distribution's `cni`:
`calico` for RKE2, `flannel` for k3s), and two
passthroughs for anything else Rancher supports: `machineGlobalConfig` and `chartValues`, merged
over the engine's. `machineGlobalConfig.cni` (use `cni`) and `chartValues.harvester-cloud-provider`
stay engine-owned: setting them is a validation error, like 16.2's protected values.

Every k3s or RKE2 server the lab makes (a single-node host, a downstream pool or metal-cluster node with
the etcd or control-plane role) starts `lab-helm-watch` first: a transient systemd unit that, for
`timeouts.helmJobWatch` (60m), deletes helm-controller Jobs (`helmcharts.helm.cattle.io/chart`)
that stay suspended for 90s. helm-controller suspends a Job before it replaces it and sometimes
never comes back to it; then that chart is never installed (once, the Harvester cloud provider,
which kept a downstream node tainted for an hour). Deleted, helm-controller makes it again. The
fix runs on the node because the cluster can't be reached through Rancher before its agent runs.
`journalctl -u lab-helm-watch` shows what it deleted.

### 16.6 Secrets and configmaps

Credentials, licenses and settings that clusters need are catalog entries of their own, built from
the lab's **inputs** and placed on any cluster: a host's k3s/RKE2, a downstream cluster, or the
Rancher cluster for Fleet (16.3).

```
lab/catalog/
  secrets/<name>.yaml                      # one Secret each
  configmaps/<name>.yaml                   # one ConfigMap each (same fields, no `type`)
```

```yaml
# secrets/application-collection-basicauth.yaml
type: kubernetes.io/basic-auth
inputs: { appco: credentials }             # input name -> shape (string | credentials)
data:
  username: "{{ inputs.appco.username }}"
  password: "{{ inputs.appco.password }}"

# secrets/fleet-secrets.yaml (excerpt)
requires: [downstream-secrets]             # Outrider, on the host it lands on, copies it downstream
annotations: { outrider.geeko.me/enabled: "true", outrider.geeko.me/namespace: kube-system }
inputs: { appco: credentials, scc: credentials, suse-observability-license: string }
data:                                      # a map is stored as a YAML document (a values file)
  appco-values.yaml: { username: "{{ inputs.appco.username }}", token: "{{ inputs.appco.password }}" }
  cert-manager-values.yaml: { letsencrypt: { prod: { email: "{{ lab.tls.email }}" } }, cloudflare: { token: "{{ lab.tls.cloudflare }}" } }
```

**In the lab file**, `inputs:` gives the values (the personal config can hold defaults, the lab
wins), and hosts and downstream clusters list what they want:

```yaml
inputs:
  appco: "{{ secrets.appco }}"
  scc: { username: me, password: "{{ secrets['scc-pw'] }}" }
hosts:
  rancher:
    secrets: [scc-suse-basicauth]                        # default namespace from the definition
    configmaps: [{ name: proxy-config, namespace: kube-system }]
downstream:
  apps:
    secrets: [{ name: application-collection-basicauth, namespace: apps }]
```

Rules, all checked by `validate`:

- **Values.** A `data` value is a single value, or a map or list stored as a YAML document. A key
  whose inputs aren't all given is left out; an object with no keys left isn't created.
- **Jinja2 templates.** Strings in `data` are templates over `inputs` and `lab`, as in Profiles.
  `inputs.<name>` must be an input the object lists, used as its shape says
  (`inputs.appco.username`, plain `inputs.license`); `lab` has `tls.email`, `tls.cloudflare` and
  `domain`. A template must give a single value. Each is rendered once by the resolver against
  placeholders, which checks it and finds what it uses. Without secrets in it, the resolver
  renders it; with them, it goes to the program as `{ $template, inputs, lab }` with only the
  values (secret refs) it uses, and the program renders it with the secrets.
- **Inputs**: a lab can only pass inputs some object takes, in the declared shape; two objects
  declaring the same input with different shapes is an error.
- **Listed by name means wanted**: an object a host or downstream cluster lists that can't be
  built (missing inputs, unmet `requires`) is an error. Only used by a Fleet repo, it is left out
  and reported.
- **`requires`** is checked on the host it lands on, like a profile's; downstream clusters have
  no profiles to check.
- Namespaces other than `default` and `kube-system` are created, or shared when they exist
  (Rancher's `fleet-default`, a chart's), and left in place when the objects go.
- On a host the objects go with the VM. On a downstream cluster they're applied through Rancher's
  proxy once the cluster is Ready, and go with the cluster.

### 16.7 Out of scope

- Fetching a source's contract from its own repository (e.g. `apps/lab-source.yaml`): appealing,
  but it makes `validate` depend on the network. Revisit when a second team source exists.
- Profile bundles (§14.1): unchanged, still possible later as data.

### 16.8 Decisions

- **The lab file format breaks**: `fleet.repos` and `fleet.secrets` are replaced by
  `fleet.repos` (names) and a lab-wide `inputs:`, and the top-level `os:` by `catalog.os`. Only our own lab files used them; they
  are migrated, with no compatibility layer.
- **Fleet's contract lives in the catalog**, not in the repository it describes (16.7).
- **One file per GitRepo and per secret** (a revision of the first version, which bundled a whole
  Git repository's repos, secrets and inputs into one "source" file): each piece can be
  overridden or added on its own, and repos only name the secrets they need.
- **Secrets and configmaps are top-level catalog entries** (16.6), not part of Fleet: the same
  definitions serve Fleet repos, host clusters and downstream clusters, and `inputs:` is lab-wide.
- **Protected chart values are rejected**, not overridden with a warning.
- **Profiles are catalog data** (16.10), with generated settings types for the builders, and their
  rules can only be changed in the built-in catalog.
- **OS profiles moved** to `lab/catalog/os/` (done in C1).
- **Versions live with their component** in `components/<name>.yaml` (and plugin versions in
  `plugins.yaml`); there is no separate versions file and no top-level `versions:` in a lab file.
  A lab overrides `catalog.components.<name>.version`.

### 16.9 Plan

Each step keeps `asgard-m2*` and `asgard-m3` working and ends with typecheck, tests and a
`preview` of the running lab that shows no unintended changes.

| Step | Scope | Done when |
|---|---|---|
| C1 ✅ | Catalog loader in `@lab/schema`: built-in → personal → lab layering (generalized from the OS loader), `catalog:` in both config files, `lab catalog` command; `versions.ts` → catalog data; `os/` → `catalog/os/` | Same versions resolved as today; loader tests (override, extend, unknown key errors) |
| C2 ✅ | `catalog/components/` (chart, manifest or plain version, each with its version; replaces separate versions and charts files); components take `{repo, chart, version}` from the resolved catalog; `values:` on chart profiles with protected keys | No literal chart URL left in `packages/`; preview of asgard-m3 unchanged |
| C3 ✅ | Fleet catalog (groups, secrets, repos): schema, `$input`/`$lab` refs, resolver checks (unknown repo, undeclared input, duplicate names, skip report in `plan`); generic rendering in `Fleet`; `catalog/fleet/suse-tmm.yaml`; lab files migrated | `DEFAULT_REPOS` and the hand-written secrets gone; asgard-m3 preview unchanged for GitRepos; a lab with `branch:` override and a repo subset previews as expected |
| C4 ✅ | `catalog/plugins.yaml`, plugin repo and default set from data | Preview unchanged |
| C5 ✅ | Downstream `cni`, `machineGlobalConfig`, `chartValues` | Schema tests; asgard-m3 preview unchanged |
| C6 ✅ | Docs: catalog section in `lab/README.md` (how to override, how to add a Fleet repo), DESIGN §5/§9 updated | Someone can add a Fleet repo without reading TypeScript |
| C7 ✅ | Profiles as data: `profile:` sections in `catalog/components/*.yaml` (rules, JSON Schema settings), registry built by the catalog, generated `ProfileSettings` for the builders; `packages/schema/src/profiles/<name>.ts` gone | Same validation messages and 87-unchanged preview of asgard-m3; generated-file and builder-coverage checks |

### 16.10 Profiles in the catalog

A host profile's contract is the `profile:` section of its component file (§7.6 lists the rules);
what it does stays a builder in `program/profiles.ts`.

- **Settings** have JSON Schema's shape: `type`, `enum`, `const`, `anyOf`/`oneOf`, `default`,
  `minimum`/`maximum`, `minLength`, `pattern`, `items`, `properties`, `required`,
  `additionalProperties`, `description`. Besides JSON Schema's types, `type` can be one of the
  lab's own (`dnsLabel`, `dnsName`, `quantity`, `ipv4`, `address`, `url`, `secret`, `credentials`,
  `chartValues`, `haulManifest`), so its checks and messages are the lab's own. Not JSON Schema
  proper (that would be a `$ref` to a definition): nothing outside the lab reads these.
  Settings typed `secret` (a secret template, or plain text) or `credentials` (a secret template,
  or `{ username, password }`) hold secrets: plain text in a lab file causes a warning, and
  `lab profiles` lists them. Such a setting can `suggest` a secret template, which the lab UI
  fills in when the profile is added and the personal config has that secret (`"{{ secrets.appco
  }}"` for AI Factory's `applicationCollection`); it's written into the lab file as it is, so a lab never depends on what the
  personal config happens to call its secrets. Objects reject unknown fields unless
  `additionalProperties` allows them. An unsupported keyword or unknown type is an error in the
  catalog file.
- The resolver checks each `profiles.<name>` on a host against its schema and applies defaults;
  an unknown profile name is an error that lists the known ones.
- **Generated types**: `mise run profile-types` writes `program/generated/profile-settings.ts`, one
  settings type per profile and the `ProfileSettings` map the builders are typed against (as
  `@lab/crds` does for CRDs). A test fails when it's out of date.
- **Locked**: a personal config or lab file can override a component's `version`, `repo` or
  `chart`, but not its `profile:` (the schema rejects the field), because the builders are written
  against those rules.

---

## 17. Files are documents

The catalog, lab files and the personal config are Kubernetes-style documents:

```yaml
apiVersion: lab.geeko.me/v1alpha1        # may be left out; anything else is an error
kind: HelmChart
metadata:
  name: rancher                          # unique per kind; how other documents refer to it
  description: Rancher Manager (Prime)   # one line, shown by `lab catalog` / `lab profiles`
  labels: {}                             # optional, free-form
spec: { ... }
```

A file can hold several documents, separated by `---`. Directories and file names mean nothing
to the loader: it reads every `*.yaml` under `lab/catalog/`, and the `kind` says what each
document is.

**Kinds**

| Kind | `spec` | Catalog section it fills |
|---|---|---|
| `KubernetesDistribution` | `version`; `install` (a template with `version`, run as root); `configFile` and `config` (written before installing, with the host's FQDN as a `tls-san`); `withCapability.<capability>` (merged into `config`, lists joined, when another profile on the host provides that capability: `ingress` turns the distribution's own Traefik off, `load-balancer` its ServiceLB, `cloud-provider` sets up an external cloud controller); `kubeconfig`, `kubectl`, `dataDir`; `uninstall` (scripts for metal-cluster machines); `cni` (downstream default); `cloudProviders` (the ones it bundles, which Rancher turns on in a cluster it provisions: `harvester` on RKE2, so a Harvester cluster gets the cloud provider's config); `ingress` (its own Traefik when no profile replaces it: the HelmChart it deploys, `values` set on it with a HelmChartConfig, the Gateway provider, and `manifests` applied first, the Gateway API CRDs where it doesn't ship them, k3s). An override's `config` and `withCapability` merge key by key (lists replaced) | components (k3s, RKE2) |
| `AcmeServer` | `url` (the ACME directory), `ca` (PEM roots, for a CA nothing trusts) | ACME servers (`tls.acme`) |
| `Defaults` | one, named `default`: `ssh.user` (a lab's `ssh.user`, and a Machine's `user`, default to it), `vm` (`cpu`, `memory`, `disk` of a HarvesterVM or downstream pool that doesn't give them), `harvester.clusterNetwork`, `harvester.storageClass` (`name`, `replicas`, `parameters`), `timeouts.<step>` (durations like `15m`: `harvesterAddon`, `image`, `vmStart`, `vmAddress`, `cloudInit`, `loadBalancerCleanup`, `kubernetesApi`, `resourceReady`, `certificate`, `rancherReady`, `uiPlugin`, `harvesterImport`, `clusterRegistration`, `downstreamReady`, `downstreamDelete`, `helmJobWatch`, `haulerSync`), `aws` (`vpcCidr`, `zones` and `instanceType` of an AwsSite, EC2 pool or EKS node group that doesn't give them; `eksVersion` of an EKS cluster), `images.kubectl` (an image with kubectl and curl for jobs the engine runs on a cluster: a k3k cluster's import). Later layers override single fields, so a personal config can make one wait longer | what the engine uses where a lab doesn't say (`catalog/defaults.yaml`) |
| `HelmChart` | `repo`, `chart`, `version`, `namespace` (default for host placements), `credentials` (the lab input holding its registry's login: Application Collection's `appco`; a lab installing it must set it under inputs, and the engine logs Helm in with it) | components |
| `Manifest` | `url` (template), `version` | components |
| `Binary` | `url` (a release tarball; `{version}` and `{arch}`, amd64 or arm64), `version` | components (`hauler`, `lego`: installed on hosts by the `hauler` profile) |
| `StackPack` | `unlocked` (`fail`, `skip`, `overwrite`); for one built from source: `url` (a zip, `{version}`), `path` (its directory in it), `version`, `sha256` (of the built `.sts`) | components (`open-telemetry`, `suse-ai`: installed on SUSE Observability instances by their clusters' `stackPacks`, §9.6) |
| `HaulManifest` | `images`, `charts`, `files` (§9.4); a later one replaces an earlier one whole | Hauler manifests, for the hauler profiles' `manifests` |
| `Recipe` | `label`, `icon`, `documents`: complete lab documents (`apiVersion`, `kind` HarvesterVM, Machine, DownstreamCluster, Harvester or AwsSite, `metadata.name`, `spec`) with `${ }` variables the composer fills in on a drop: `drop.harvester`, `drop.network`, `drop.site` (what it was dropped on, else the board's first; unset ones leave their key out), `rancher` (the board's), `os` (the composer's default), `names.<document>` (a document of the recipe, as it's named on the board: each made unique first). `{{ }}` is a lab template, copied as it is. Checked as lab documents with sample values (their spec schemas, but required fields left out; profiles known, where they can go, settings valid; Fleet profiles, StackPacks, OS known; variables known; names unique); a later one replaces an earlier one whole | the composer's palette, a Recipes group (`catalog/recipes/`: Rancher VM, Registry VM, Observability cluster). Dropped on a Harvester or AWS site when its documents use `drop.harvester` or `drop.site`, else the board; it adds ordinary documents. The engine never reads them. A recipe combines existing kinds: a new kind still needs code |
| `Profile` | `charts` / `distribution`, the rules of §7.6, `outputs`, `settings` (JSON Schema object) | profiles (§16.10) |
| `SecretTemplate`, `ConfigMapTemplate` | `inputs`, `requires`, `template: { metadata: { namespace, labels, annotations }, type, data }` | secrets, configmaps (§16.6) |
| `FleetRepo` | as §16.3 | fleet repos |
| `ClusterGroup` | `selector` | fleet groups |
| `UiPluginRepository` | `gitRepo`, `branch` (one is supported) | UI plugins |
| `UiPlugin` | `repository`, `version`, `default` | UI plugins |
| `OperatingSystem` | as §6 (`metadata.description` is the display name) | OS profiles |
| `Lab` | the lab-wide fields of §5 (`domain`, `tls`, `ssh`, `inputs`, `images`), plus `include: [...]` | — (first document of a lab file) |
| `PersonalConfig` | secrets, harvesters, awsSites, images, inputs, `vars` (defaults for every lab's `vars`, §5.1), `include` | — (first document of the personal config) |
| `Harvester` | as `harvesters.<name>` in §5.2 | the lab's Harvesters (lab file and its includes only) |
| `AwsSite` | `region`, `credentials`, `vpc.cidr`, `zones`, `ttl` (§5.6) | the lab's AWS sites, each with a VPC of its own (lab file and its includes only) |
| `HarvesterVM` | as a host in §5.3, with `harvester:` instead of `on:` | the lab's hosts |
| `Machine` | as an `on: ssh` host in §5.3 (no `cpu`, `memory`, `disk`, `network`, `macAddress`, `ip`, `gateway`, `dns`, `fqdn`) | the lab's hosts |
| `DownstreamCluster` | as `downstream.<name>` in §5.5 | the lab's downstream clusters |

HelmChart, Manifest, Binary and KubernetesDistribution share one name space: profiles and the engine
refer to them by name.

**Lab documents.** `Harvester`, `HarvesterVM`, `Machine` and `DownstreamCluster` describe one lab:
they're only valid in a lab file and the files it includes (not in the personal config or the
built-in catalog). Each name is used once per kind; a HarvesterVM and a Machine can't share a name
(both are hosts). A second document with the same kind and name is an error for now; merging it
into the first, as catalog overrides do, could come later for "base lab plus variations".

**Layers.** Built-in documents first, then the personal config's (its `spec.include`
files and directories, then the documents after its first one), then the lab file's in the same
order. A document with the same kind and name as an earlier one merges its `spec` field by field
(a per-Harvester version map is replaced whole); a new name adds an entry. Rules:

- In the built-in catalog a name is defined once per kind.
- An override must have the same kind (a `Manifest/k3s` can't override `KubernetesDistribution/k3s`).
- `Profile` documents only come from the built-in catalog: the builders are written against them.
- `Lab` and `PersonalConfig` are only valid as the first document of their own file.

**Paths in messages** point into the file: `HarvesterVM/vm.spec.os` for a lab document (in the
file it's defined in, which may be an included one), `spec.tls.email` for the Lab's own fields,
`HelmChart/rancher.spec.version` for a catalog document, `document 3.kind` for one that couldn't
be read as a document at all.

**Four kinds of profile.** What goes on a host or a downstream cluster is one of:

| Kind | Document | Where | Who installs it |
|---|---|---|---|
| Profile | `Profile`, with a builder in the engine (Rancher, the Harvester cloud provider; k3s and RKE2 share the Kubernetes one) | lab hosts only | the engine, with code |
| ChartProfile | `ChartProfile`: `charts` and `objects`, templates, rules; no code (cert-manager, Traefik, MetalLB, Sprouter, Outrider, AI Factory) | lab hosts and downstream clusters | the engine: a Helm install, its manifests and objects, its waits |
| ResourceProfile | `ResourceProfile`: a ChartProfile's `objects` without a chart, for what's installed already (`ai-demos`: ClusterRepos and a Fleet GitRepo for AI Factory) | lab hosts and downstream clusters | the engine: its objects, in order, under a component of their own |
| Fleet profile | `FleetProfile`: labels and annotations (§16.3) | downstream clusters only | Fleet, from the repos and HelmOps that select them |

A ChartProfile has a Profile's fields but the host-only ones (`distribution`, `fallback`,
`hostKinds`, `osFamilies`, `networkFeatures`, `hostRefs`), and a chart of its own. Having no code,
any catalog can define one (a lab's, the personal config's), unlike a Profile. A ResourceProfile is
the same without charts (`charts` is refused, `objects` required, `aliases` are its objects' own) and
not on a Harvester, where a profile is an add-on, a chart. Its templates use
`target` (`kind`, `name`, `fqdn`) for where it's installed; a downstream cluster's `fqdn` is
`<cluster>.<domain>`, as the Fleet apps name things there, so cert-manager's wildcard on a cluster
covers `*.<cluster>.<domain>`. A cluster's `profiles` take ChartProfiles only, checked as on a host:
the cluster provides `kubernetes`, its ChartProfiles the rest (Fleet profiles don't count: the engine
can't tell when Fleet is done). The engine installs them through Rancher once the cluster is ready,
after its catalog secrets and configmaps, each after the profiles on it that it waits for.

On a host, a ChartProfile that replaces part of the distribution (Traefik its ingress, MetalLB its
ServiceLB) turns that part off through the KubernetesDistribution's `withCapability`, since the
engine writes the distribution's config. On a downstream cluster Rancher does, so turn it off in
the cluster's `machineGlobalConfig` (`disable: [traefik]` on k3s, `[rke2-traefik]` on RKE2,
`servicelb`); the engine can't know which add-ons Rancher left on.

An object entry with `admitted: true` waits first, with a dry run, until the cluster's API server
admits it: a chart's webhook (MetalLB's, for its address pool) can report Ready before the API
server reaches it, and the create would fail.

**Charts on hosts.** `charts: [{ name, namespace?, values? }]` on a host
(`HarvesterVM`, `Machine`) installs catalog HelmCharts on its cluster after all of its profiles and
objects, in the chart's namespace unless the placement names another. They're outside the profile rules and build order: something
other profiles must be able to `require` is a Profile. A profile's own chart is installed by its
builder, in the namespace its Profile document names; a HelmChart's `namespace` matters only to
`charts:` (a lab can override a HelmChart, but not a Profile).

**Templates in Profiles.** String values in a `charts` entry's `values` and `lockedValues`, and its
`when`, `version` and `vars`, may be Jinja2 templates (Nunjucks). `when` must render to `true` or
`false`; an empty `version` means the catalog's. A string that is exactly one `{{ expression }}` yields the expression's own
value, so `"{{ lab.tls.privateCA }}"` is a boolean and `"{{ outputs['load-balancer'].serviceAnnotations
| default({}) }}"` a map; any other template renders to a string. The resolver renders them per host,
in strict mode (an undefined variable is an error at the value's path, naming the host), with:

| Variable | Value |
|---|---|
| `settings` | the profile's settings on this host, defaults applied |
| `host` | `name`, `fqdn` |
| `target` | where it's installed: `kind` (`host`, `cluster`, `harvester`), `name`, `fqdn` (a cluster's `<cluster>.<domain>`, a Harvester's URL host), `capabilities` (what its profiles provide, and a cluster's Fleet profiles: `gpu` from `gpu-operator`), `imported` (a Harvester imported into a Rancher of the lab) |
| `refs` | by `clusterRefs` field: the downstream cluster it names, its `name` and `outputs` (what its Fleet profiles say Fleet installs: `refs.observer.outputs['suse-observability'].url`). A profile whose referenced cluster is missing isn't rendered (the rules report it) |
| `lab` | `name`, `domain`, `vars` (the Lab document's own values, §5.1), `tls.acme`, `tls.url` (its ACME directory), `tls.privateCA` (the AcmeServer has a `ca`: Let's Encrypt staging), `tls.email`, `tls.cloudflare` (the DNS-01 token, a secret template) |
| `outputs` | by capability: the `outputs` the profile on this host providing it declares; only for capabilities this profile `requires`, `uses` or `requiresWhen`, so it can't read a profile built after it |

A secret setting reaches a chart through the `field` filter: `"{{ settings.applicationCollection |
field('username') }}"` gives `"{{ secrets.appco.username }}"` for `applicationCollection:
"{{ secrets.appco }}"` (or the `username` of a `{ username, password }` map, and `""` for an unset
setting). A setting that may be unset takes `optional` as a whole value (`"{{ settings.ttl |
optional }}"`): unset, its key is left out of the values. Without it an unset value is an error,
which catches a misspelt setting. The program renders such secret templates in a chart-only profile's values when it
builds the lab, as a secret output, so the values stay encrypted in the state.

A profile whose requirements aren't met on a host isn't rendered there (the rules report that). The
program gets plain values; the protected paths are the leaves of `lockedValues`, templates or not.
Secret templates (§16.6) keep their `$input`/`$lab` refs: their values are secrets resolved at
deploy time, and a key is left out when its inputs are missing.

---

## 18. More backends than Harvester

Status: **Phase 0 and 1 built** (§18.7). Phases 2 to 5 are planned.

Today a VM lives on a Harvester. This section adds other places VMs can live (libvirt on an
existing machine, EC2, Hetzner) without touching what runs on them: profiles, Kubernetes, Rancher
and downstream clusters. The idea comes from comparing the engine with lab-in-a-box, which runs
labs on KVM and eight clouds; we keep our typed, declarative, previewable model and take its reach.
The full comparison, gap analysis and progress are in
[Lab engine vs lab-in-a-box: analysis and plan](https://claude.ai/artifact/Js7df1nNqAchg8KSBc2V3h)
(a shared doc, written 2026-11-26). The SUSE AI Factory deployment repos (Terraform on seven
providers, and Metal3 bare metal) are compared in
[docs/analysis/suse-ai-factory-repos.md](docs/analysis/suse-ai-factory-repos.md), and what we take from
them is planned in [docs/plans/ai-factory-learnings.md](docs/plans/ai-factory-learnings.md).

### 18.1 Decisions

1. **One kind per backend**, not one `VM` kind with `backend:`. `HarvesterVM` keeps its Harvester
   fields (`network`, namespaces), `Ec2VM` gets `instanceType`, `LibvirtVM` gets `pool` and `bridge`.
   Fields are typed per backend, errors name the right document (`Ec2VM/web.spec.instanceType`), the
   composer's per-kind forms keep working, and a new backend is additive. The cost (no one-field
   switch between backends) is met by a later `lab convert` command.
2. **A shared base spec** (`VmCommon`: `os`, `cpu`, `memory`, `disk`, `fqdn`, `profiles`) that every
   VM kind extends, so the common fields stay the same everywhere.
3. **A kind-agnostic resolved `Host`.** After resolution a Harvester VM, an EC2 VM and a `Machine`
   are all hosts; profiles, `plan`, kubeconfigs and cluster references read the host, never the
   kind. Only provisioning switches on the backend, and the compiler checks that every backend is
   handled (`exhaustive.ts`).
4. **A `Site` is where VMs live**: a `Harvester`, an `AwsSite`, later a `LibvirtSite` and a
   `HetznerSite`. A site holds the connection (its own credentials, or for libvirt an existing
   `Machine`) and **hosts many labs**: each lab owns a namespace, VPC, tag set or domain prefix on
   it. This relaxes "one lab per Harvester" (§1, §10).
5. **`Machine` stays its own kind**: an existing box reached over SSH, never created or destroyed.
   A `LibvirtSite` names a `Machine` as the place it runs on and reaches libvirt through that
   machine's SSH.
6. **`LibvirtSite` / `LibvirtVM`**, not `KvmSite`, with a `driver:` field that accepts only `qemu`
   for now. Other libvirt drivers (Xen, VirtualBox, VMware) need their own domain XML, cloud-init
   delivery and guest-agent readiness; they are a `driver` value and a builder each, built only if
   wanted. Proxmox and vSphere are not libvirt: they would be sites of their own.
7. **Downstream clusters on a backend without a Rancher node driver are custom (`metal`) clusters**,
   which the engine already builds on hosts.

### 18.2 Target model

```
Site kinds:   Harvester | AwsSite | LibvirtSite (-> Machine) | HetznerSite
VM kinds:     HarvesterVM | Ec2VM | LibvirtVM | HetznerVM        (each extends VmCommon)
Existing:     Machine (SSH; never created or destroyed)
Resolved:     Host { name, os, fqdn, kind, site?, ... }           profiles, plan and refs read this
Seam:         HostBackend { kind, created, provision(), leftovers() }   one per VM kind
```

### 18.3 Ownership on a shared site

A site's claim stops being "one lab" and becomes a set of claims, one per lab, each tied to the user
who runs it (the same lab name run by someone else is still refused). A Harvester stays
**exclusive** for now: its cluster-wide pieces (the DHCP and DNS add-ons, the default storage class)
have one owner, and sharing them needs reference counting that is not designed yet. A site kind
declares whether it is exclusive or shared; libvirt, EC2 and Hetzner are shared by construction
(domains, volumes, VPC and tags are per lab).

Every backend must implement `leftovers()`: what is still there for a lab after `destroy`, found by
the lab's name (namespace, tag, domain metadata). `destroy --check` runs it for every site.

### 18.4 Phases

| Phase | Scope | Done when |
|---|---|---|
| 0 | Groundwork: docs match the code, red test fixed, CI, every file in `labs/` validated by a test | CI green on main; `labs/` all load |
| 1 | The seam: `VmCommon`, `Host` traits, `Site`, `HostBackend` with Harvester and SSH behind it, claims per lab (§18.3) | Every existing lab plans identically; Pulumi resource addresses unchanged; no Harvester logic outside its backend |
| 2 | `LibvirtSite` + `LibvirtVM`: `virsh` over the Machine's SSH (spike the Pulumi libvirt provider first), preflight of `virsh`/pool/network, bridge networking with fixed addresses, deterministic addresses, dnsmasq or RouterOS DNS, image cache, ownership by domain metadata, `via: site` jump host | `rancher-harvester-rke2` with its `harvester:` references changed runs on one KVM box and `destroy` leaves nothing |
| 3 | `Ec2VM` (reuses `AwsSite`), `HetznerSite` + `HetznerVM`, Route53 and Cloudflare DNS profiles | The same Rancher + RKE2 lab runs on EC2 and on Hetzner; `destroy` leaves nothing tagged |
| 4 | `lab stop` / `lab start`, an active `ttl` with `lab reap`, `lab examples` and `lab up --example`, `lab convert` | A new user runs an example with no lab file; a cloud lab stops and starts |
| 5 | WireGuard overlay between sites, a version compatibility matrix in the catalog, catalog profile gaps, CI per backend | One lab spans Harvester and a cloud site |

### 18.5 Decided later, per phase

- Libvirt through the Pulumi provider or through `virsh` over SSH: a one-day spike at the start of
  phase 2, defaulting to SSH.
- Libvirt networking: bridge on the host's LAN first (fixed addresses, DNS records ours to make);
  NAT or an isolated network with lab DHCP after.
- Whether a `kvm-host` profile may install and configure libvirt on the `Machine`. Until decided the
  site is a precondition, checked by a preflight. Such a profile would be the one thing `destroy`
  leaves on a machine.

### 18.6 Not taken from lab-in-a-box

Its hosted-model-provider add-ons, its translated documentation and its imperative script contract.
Breadth stops at libvirt, EC2 and Hetzner until all three are in real use: each backend costs a
transport, DNS, leftovers, tests and documentation.

### 18.7 Progress

**Phase 0** (done)

- README status and §4 layout match the code.
- Version assertions in the program tests read the catalog (`catalogChartVersion`), so a catalog bump no longer breaks them.
- Every file in `labs/` is loaded by a test (`packages/schema/test/labs.test.ts`); `lab-polaris.yaml`
  was stale (`dns:` moved under `profiles`, a removed OS profile, a missing `tls.email`) and is repaired.
- `lab plan` of every example lab is a snapshot (`cli/test/plan-labs.test.ts`), taken before the phase 1
  refactor and unchanged after it.
- CI: `.github/workflows/lab.yml` runs `mise run typecheck` and `mise run test`. Written, **not yet run
  on GitHub**.

**Phase 1** (done, with the exceptions below)

| What | Where |
|---|---|
| `VmCommon`: the fields every VM kind has; `VM_SPECS` lists the VM kinds and a test requires each to contain all of it | `packages/schema/src/schema.ts` |
| `Host` traits (`created`, `bootstrap: user-data \| ssh`), `hostSite`, `sshUserOf`: callers ask these instead of comparing kinds | `packages/schema/src/host-model.ts` |
| `Site` registry (`SITE_TRAITS`: label and `sharing`), `sitesOf(lab)` | `packages/schema/src/sites.ts` |
| Claims per lab: `claimSite`, `releaseSite`, `checkSite` over a `ClaimStore`, exclusive or shared; the old single-owner `claim`/`release` are the exclusive case of them | `packages/core/src/claims.ts` |
| `HostBackend` and `SiteBackend` contracts, registries typed over every kind, `provisionHost`, `findLeftovers` | `packages/backends` |
| Harvester and SSH provisioning moved out of `program/index.ts` into backends | `program/backends/` |
| `destroy --check` asks every kind of site the lab uses through `siteBackends`; the Harvester's claim reads the site's `sharing` | `cli/src/sites.ts`, `cli/src/harvesters.ts` |

Not done, and why:

- **A Harvester is still exclusive.** The claim logic supports shared sites, and `SITE_TRAITS` is where
  a kind says which it is, but sharing a Harvester also needs its cluster-wide pieces (DHCP and DNS
  add-ons, the default storage class) to have a single owner or a reference count. Not designed. The
  first shared site is libvirt (phase 2).
- **Harvester knowledge outside its backend** remains in four places: the resolver's network lookup and
  fixed-address checks (`phases/hosts.ts`, `phases/checks.ts`), the profile rule that needs a network
  feature (`profiles/rules.ts`), the program's collection of the networks a Harvester's base must make
  (`program/index.ts`), and the composer's host form. These are about networks, which the second site
  kind will model its own way; they are phase 2's first job, not worth abstracting from one example.
- **`leftovers()` for a lab's sites is wired through `SiteBackend`** but a host backend has none: a
  Harvester and AWS site find leftovers by namespace or tag, and an existing machine has none to find.
- The **`Machine`** kind is unchanged and has no site; a `LibvirtSite` will name one (§18.1).

| Phase | State |
|---|---|
| 0 | done; CI written, not yet run on GitHub |
| 1 | done, with the above |
| 4 (part) | `lab examples [name]` and `--example <name>` done (`cli/src/examples.ts`, generic labs in `examples/`, each loaded and planned by `cli/test/examples.test.ts`) |
| 4 (part) | Lab `ttl` and `lab reap <lab.yaml>...` done (`cli/src/ttl.ts`; expiry = the stack's `lab:createdAt` (from the first `up` that creates something) + `ttl`; a lab a command is running on is kept, one that fails doesn't stop the rest; `--dry-run`, `--yes`). Reap needs the lab files: it logs in to the lab's sites to destroy it, so there is no registry of labs to sweep. Not covered: AWS-only labs have no claim, so nothing else shows them |
| 2, 3, 5 and the rest of 4 | planned |
