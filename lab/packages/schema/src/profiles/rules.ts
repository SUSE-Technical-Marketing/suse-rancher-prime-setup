import { Credentials, OsFamily } from "../primitives";
import type { HostKind } from "../host-model";
import { usesSecrets } from "../secrets";
import { valuePaths } from "../catalog";
import { ProfileDefinition, profileTargets, ProfileRegistry } from "./define";
import { secretSettings } from "../settings-schema";
import { capabilitiesOf, Profiles, providersOf } from "./index";

/** Value at a dot path (`fleet.secrets.appco`), or undefined. */
export function getPath(obj: unknown, path: string): unknown {
    return path.split(".").reduce<unknown>((v, key) => (v !== null && typeof v === "object" ? (v as Record<string, unknown>)[key] : undefined), obj);
}

/** "Set" for `requiresWhen`: present and, for lists and maps, not empty. */
function isSet(value: unknown): boolean {
    if (value === undefined || value === null || value === "") return false;
    if (Array.isArray(value)) return value.length > 0;
    if (typeof value === "object") return Object.keys(value).length > 0;
    return true;
}

/** The capabilities a profile requires with these settings: `requires` plus the `requiresWhen` that apply. */
export function activeRequirements(def: ProfileDefinition, settings: unknown): string[] {
    return [
        ...(def.requires ?? []),
        ...(def.requiresWhen ?? []).filter(r => (r.equals === undefined ? isSet(getPath(settings, r.field)) : getPath(settings, r.field) === r.equals)).map(r => r.capability),
    ];
}


/** The profiles set on a host, in a stable order. */
export function activeProfiles(profiles: Profiles): string[] {
    return Object.keys(profiles).filter(n => profiles[n] !== undefined).sort();
}

/** Capability -> the profiles on this host that provide it; a `fallback` only when no other profile does. */
export function hostCapabilities(registry: ProfileRegistry, profiles: Profiles): Map<string, string[]> {
    const caps = new Map<string, string[]>();
    const names = activeProfiles(profiles).filter(n => registry[n]);
    for (const name of names) {
        for (const cap of capabilitiesOf(registry[name])) caps.set(cap, [...(caps.get(cap) ?? []), name]);
    }
    const fallbacks = new Map<string, string[]>();
    for (const name of names) {
        for (const cap of registry[name].fallback ?? []) if (!caps.has(cap)) fallbacks.set(cap, [...(fallbacks.get(cap) ?? []), name]);
    }
    for (const [cap, providers] of fallbacks) caps.set(cap, providers);
    return caps;
}

/** "kubernetes (k3s or rke2)" for a shared capability, just "mlm-server" for a profile's own name. */
export function describeCapability(registry: ProfileRegistry, capability: string): string {
    const providers = providersOf(registry, capability);
    if (providers.length === 1 && providers[0] === capability) return capability;
    return providers.length > 0 ? `${capability} (${providers.join(" or ")})` : capability;
}

export interface HostRulesContext {
    registry: ProfileRegistry;
    host: { name: string; os: string; kind: HostKind; profiles: Profiles };
    osFamily: OsFamily | undefined;
    /**
     * What the host's network provides, when the site models it (a Harvester's network does). Undefined
     * when it isn't modelled (an existing machine): a profile's `networkFeatures` is then not checked.
     */
    networkFeatures?: ("dhcp" | "loadBalancer")[];
    /**
     * Where the host's network is declared (`harvesters.asgard.networks.vlans[0]`), when the lab
     * declares it: a feature a profile needs and it lacks is reported there too, where it's added.
     */
    networkAt?: string;
    /** Other hosts' profiles, for `hostRefs`. */
    profilesOf(host: string): Profiles | undefined;
    error(path: string, message: string): void;
    /** A setting typed `secret` or `credentials`: registers the secret(s) or warns about plain values. */
    secretField(value: string | Credentials | undefined, path: string, shape: "string" | "credentials"): void;
    /** Any other string in a profile's settings that uses `secrets` (chart values, say). */
    secretTemplate(template: string, path: string): void;
}

/** Check every profile on a host against its declared rules. */
export function checkHostProfiles(ctx: HostRulesContext): void {
    const { host, registry } = ctx;
    const caps = hostCapabilities(registry, host.profiles);
    const describe = (c: string) => describeCapability(registry, c);
    const reportedConflicts = new Set<string>();

    for (const name of activeProfiles(host.profiles)) {
        const def = registry[name];
        if (!def) continue; // reported by the resolver
        const settings = host.profiles[name];
        const at = `hosts.${host.name}.profiles.${name}`;
        if (!profileTargets(def).includes("host")) {
            ctx.error(at, `doesn't go on a lab host; it goes on ${profileTargets(def).map(t => `${t}s`).join(" and ")}`);
            continue;
        }

        for (const required of activeRequirements(def, settings)) {
            const providers = (caps.get(required) ?? []).filter(p => p !== name);
            if (providers.length === 0) ctx.error(at, `needs ${describe(required)} on the same host`);
        }

        for (const conflict of def.conflicts ?? []) {
            for (const other of (caps.get(conflict) ?? []).filter(p => p !== name)) {
                const key = [name, other].sort().join("+");
                if (reportedConflicts.has(key)) continue;
                reportedConflicts.add(key);
                ctx.error(`hosts.${host.name}.profiles`, `${[name, other].sort().join(" and ")} can't run on the same host`);
            }
        }

        if (def.hostKinds && !def.hostKinds.includes(host.kind)) {
            ctx.error(at, `only runs on ${def.hostKinds.map(k => (k === "harvester" ? "Harvester VMs" : "existing (ssh) machines")).join(" or ")}`);
        }
        for (const feature of def.networkFeatures ?? []) {
            if (ctx.networkFeatures && !ctx.networkFeatures.includes(feature)) {
                ctx.error(at, `needs the host's network to have a ${feature} section on its Harvester`);
                if (ctx.networkAt) ctx.error(`${ctx.networkAt}.${feature}`, `required: ${host.name}'s ${name} profile needs it on this network`);
            }
        }

        if (def.osFamilies && ctx.osFamily && !def.osFamilies.includes(ctx.osFamily)) {
            ctx.error(at, `needs an OS of the ${def.osFamilies.join(" or ")} family; "${host.os}" is ${ctx.osFamily}`);
        }

        for (const ref of def.hostRefs ?? []) {
            const target = settings[ref.field];
            if (typeof target !== "string") continue; // the schema reports missing fields
            const targetProfiles = ctx.profilesOf(target);
            if (target === host.name) ctx.error(`${at}.${ref.field}`, "can't point at its own host");
            else if (!targetProfiles) ctx.error(`${at}.${ref.field}`, `unknown host "${target}"`);
            else if (!hostCapabilities(registry, targetProfiles).has(ref.provides)) ctx.error(`${at}.${ref.field}`, `host "${target}" doesn't run ${describe(ref.provides)}`);
        }

        checkSettings(def, settings, at, ctx);
    }
}

/** What a profile's settings may not do (override its locked values), and the secrets they use. */
function checkSettings(def: ProfileDefinition, settings: Record<string, unknown>, at: string, ctx: Pick<HostRulesContext, "error" | "secretField" | "secretTemplate">): void {
    const values = settings.values as Record<string, unknown> | undefined;
    for (const leaf of values ? valuePaths(values) : []) {
        const owned = (def.protectedValues ?? []).find(p => leaf === p || leaf.startsWith(`${p}.`) || p.startsWith(`${leaf}.`));
        if (owned) ctx.error(`${at}.values.${leaf}`, `is set by the lab engine (${owned}); it can't be overridden`);
    }
    const declared = secretSettings(def.settingsSchema);
    for (const { field, shape } of declared) {
        ctx.secretField(getPath(settings, field) as string | Credentials | undefined, `${at}.${field}`, shape);
    }
    // Secrets in other settings (chart values) are string secrets.
    walkSecretTemplates(settings, at, ctx.secretTemplate, new Set(declared.map(d => `${at}.${d.field}`)));
}

/** A downstream cluster's capabilities: `kubernetes`, its own, and what its ChartProfiles provide. */
export function clusterCapabilities(registry: ProfileRegistry, profiles: Profiles): Map<string, string[]> {
    const caps = hostCapabilities(registry, profiles);
    caps.set("kubernetes", ["the cluster"]);
    return caps;
}

/**
 * Check the profiles on a Harvester itself (those that target Harvesters): it is a Kubernetes
 * cluster, and nothing else on it provides anything.
 */
export function checkHarvesterProfiles(ctx: Pick<HostRulesContext, "registry" | "error" | "secretField" | "secretTemplate"> & { harvester: { name: string; profiles: Profiles } }): void {
    const { harvester, registry } = ctx;
    for (const name of activeProfiles(harvester.profiles)) {
        const def = registry[name];
        if (!def) continue;
        const at = `harvesters.${harvester.name}.profiles.${name}`;
        for (const required of activeRequirements(def, harvester.profiles[name]).filter(c => c !== "kubernetes")) {
            ctx.error(at, `needs ${describeCapability(registry, required)}, which a Harvester doesn't have`);
        }
        checkSettings(def, harvester.profiles[name], at, ctx);
    }
}

/** Check the profiles on a downstream cluster against their rules: as on a host, `kubernetes` being the cluster's. */
export function checkClusterProfiles(ctx: Pick<HostRulesContext, "registry" | "error" | "secretField" | "secretTemplate"> & {
    cluster: { name: string; profiles: Profiles; /** Capabilities its Fleet profiles provide, and which: they count for requires and conflicts. */ fleet?: Record<string, string[]> };
}): void {
    const { cluster, registry } = ctx;
    const caps = clusterCapabilities(registry, cluster.profiles);
    for (const [cap, names] of Object.entries(cluster.fleet ?? {})) caps.set(cap, [...(caps.get(cap) ?? []), ...names.map(n => `Fleet profile ${n}`)]);
    const reported = new Set<string>();
    for (const name of activeProfiles(cluster.profiles)) {
        const def = registry[name];
        if (!def) continue;
        const settings = cluster.profiles[name];
        const at = `downstream.${cluster.name}.profiles.${name}`;
        for (const required of activeRequirements(def, settings)) {
            if ((caps.get(required) ?? []).filter(p => p !== name).length === 0) {
                ctx.error(at, `needs ${describeCapability(registry, required)} on the same cluster`);
            }
        }
        for (const conflict of def.conflicts ?? []) {
            for (const other of (caps.get(conflict) ?? []).filter(p => p !== name && p !== "the cluster")) {
                const key = [name, other].sort().join("+");
                if (reported.has(key)) continue;
                reported.add(key);
                ctx.error(`downstream.${cluster.name}.profiles`, `${[name, other].sort().join(" and ")} can't run on the same cluster`);
            }
        }
        checkSettings(def, settings, at, ctx);
    }
}


function walkSecretTemplates(value: unknown, path: string, found: (template: string, path: string) => void, skip: Set<string>): void {
    if (skip.has(path)) return;
    if (typeof value === "string") {
        if (usesSecrets(value)) found(value, path);
    } else if (Array.isArray(value)) {
        value.forEach((v, i) => walkSecretTemplates(v, `${path}[${i}]`, found, skip));
    } else if (typeof value === "object" && value !== null) {
        for (const [k, v] of Object.entries(value)) walkSecretTemplates(v, `${path}.${k}`, found, skip);
    }
}

/**
 * Order the profiles on a host so every profile comes after the ones providing what it
 * `requires` (k3s before rancher). Ties keep alphabetical order, so the result is stable.
 */
export function profileBuildOrder(registry: ProfileRegistry, profiles: Profiles): string[] {
    const names = activeProfiles(profiles);
    const caps = hostCapabilities(registry, profiles);
    const deps = new Map(names.map(n => [n, new Set(
        [...activeRequirements(registry[n], profiles[n]), ...(registry[n].uses ?? [])]
            .flatMap(c => caps.get(c) ?? []).filter(p => p !== n),
    )]));
    const order: string[] = [];
    while (order.length < names.length) {
        const next = names.find(n => !order.includes(n) && [...deps.get(n)!].every(d => order.includes(d)));
        if (!next) throw new Error(`profiles on a host depend on each other in a cycle: ${names.filter(n => !order.includes(n)).join(", ")}`);
        order.push(next);
    }
    return order;
}

/** Whether a host may become a node of a metal cluster, which brings its own Kubernetes. */
export function blocksMetalClusterNode(registry: ProfileRegistry, profiles: Profiles): string[] {
    return activeProfiles(profiles).filter(n => {
        const def = registry[n];
        return capabilitiesOf(def).includes("kubernetes") || (def.conflicts ?? []).includes("kubernetes");
    });
}

/** What a host's, cluster's or Harvester's profiles provide, and what they need that nothing there provides. */
export interface CapabilityReport {
    provided: string[];
    needs: string[];
}

/**
 * The capabilities on a lab host, a downstream cluster or a Harvester, judged as the checks above
 * judge them: what its profiles provide (a cluster's and a Harvester's `kubernetes` included), and
 * the requirements no other profile there meets. A cluster's Fleet profiles count among themselves,
 * as the resolver checks them. For the composer, which shows them as it edits.
 */
export function capabilityReport(
    registry: ProfileRegistry,
    target: "host" | "cluster" | "harvester",
    profiles: Profiles,
    fleet?: { names: string[]; known: Record<string, { requires?: string[]; provides?: string[] }> },
): CapabilityReport {
    const caps = target === "host" ? hostCapabilities(registry, profiles) : clusterCapabilities(registry, profiles);
    const needs = new Set<string>();
    for (const name of activeProfiles(profiles)) {
        const def = registry[name];
        if (!def) continue;
        for (const required of activeRequirements(def, profiles[name])) {
            // A Harvester is a Kubernetes cluster and nothing more; elsewhere another profile must provide it.
            const met = target === "harvester" ? required === "kubernetes" : (caps.get(required) ?? []).some(p => p !== name);
            if (!met) needs.add(required);
        }
    }
    const provided = new Set(caps.keys());
    if (fleet) {
        const known = fleet.names.filter(n => fleet.known[n]);
        const fleetCaps = new Set(known.flatMap(n => [n, ...(fleet.known[n].provides ?? [])]));
        for (const n of known) for (const r of fleet.known[n].requires ?? []) if (!fleetCaps.has(r)) needs.add(r);
        for (const c of fleetCaps) provided.add(c);
    }
    return { provided: [...provided].sort(), needs: [...needs].sort() };
}
