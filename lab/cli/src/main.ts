import * as fs from "node:fs";
import * as path from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { defaultPersonalConfigPath, formatDiagnostic, loadCatalog, loadLab, PersonalConfig, ResolvedLab } from "@lab/schema";
import { awsKeys } from "./aws";
import { CloudInitWatch } from "./cloudinit";
import { ConcurrentUpdateError, type Stack } from "@pulumi/pulumi/automation";
import {
    checkOwnership, claimHarvesters, closeSessions, currentUser, HarvesterSession, openReachable, openSessions, releaseHarvesters, writeRunFiles,
} from "./harvesters";
import { expiryOf, reapDecision, relative } from "./ttl";
import { reapEach, reapSummary, type ReapResult } from "./reap";
import { findExample, listExamples, renderExamples } from "./examples";
import { kubeconfigPath, mergeKubeconfigs, writeKubeconfig } from "./kubeconfig";
import { findLeftovers, leftoverExitCode } from "@lab/backends";
import { siteBackends } from "./sites";
import { log } from "./log";
import { renderCatalog, renderPlan, renderProfiles } from "./plan";
import { buildCatalogStackPacks, stackPackProblems } from "./stackpacks";
import { resolveSecrets, ResolvedSecret } from "./secrets";
import { createOrSelectStack, isDeployed, selectStack, stateLocks, workspaceSettings, writeStackConfig } from "./workspace";

const USAGE = `Usage: lab <command> <lab.yaml> [options]
       lab profiles
       lab catalog [lab.yaml]
       lab stackpacks [lab.yaml]
       lab examples [name]
       lab reap <lab.yaml>...
       lab <validate|plan|preview|up> --example <name>

Commands
  validate   Check the lab file, personal config and secrets; changes nothing
  plan       Show what the lab consists of; changes nothing
  preview    Show what "up" would change
  up         Create or update the lab
  destroy    Remove everything the lab created and release its Harvesters
  outputs    Show the lab's outputs (URLs, addresses)
  kubeconfig Write the lab's kubeconfig again (as "up" does): one context per cluster, next to the lab file
  release    Remove this lab's claim on its Harvesters without destroying anything
  profiles   List the host profiles and their rules (no lab file needed)
  catalog    Show the effective catalog (components, plugins, Fleet, OS profiles) and where
             each entry comes from; with a lab file, including its overrides
  reap       Destroy the given labs that are past their ttl (a Lab's \`ttl\`, counted from its creation);
             with --dry-run, only say which. Meant for cron: lab reap --yes labs/*.yaml. Checks each
             destroyed lab for leftovers and exits as destroy --check does
  examples   List the example labs; with a name, print that one (lab examples single-vm > my-lab.yaml)
  stackpacks Build the catalog's StackPacks that come from source (suse-ai) into lab/.cache/stackpacks/,
             for "up" to upload; with a lab file, its own catalog's too

Options
  --config <file>       Personal config (default: $LAB_CONFIG or ~/.config/lab/config.yaml)
  --example <name>      Use an example lab instead of a lab file (see "lab examples")
  --yes, -y             Don't ask for confirmation
  --refresh             Read what's really there first (preview, up): an add-on deleted or
                        changed in the Harvester UI is put back
  --show-secrets        Show secret outputs in plain text (outputs)
  --harvester <name>    Only this Harvester (release; repeatable)
  --force               Release a claim owned by another lab or user (release); build again (stackpacks)
  --dry-run             Say what would be destroyed, destroy nothing (reap)
  --check               List what the lab left on its sites; destroys nothing (destroy). Exits 0 when
                        clean, 1 when something is left, 3 when a check couldn't run
`;

/**
 * Write the lab's kubeconfig from its outputs: every cluster it provisioned, one context each, the
 * Rancher host's current. Next to the lab file; where it goes from there is the user's choice.
 */
async function writeLabKubeconfig(stack: { outputs(): Promise<Record<string, { value: unknown }>> }, labFile: string, lab: string): Promise<void> {
    const outputs = await stack.outputs();
    const configs = (outputs.kubeconfigs?.value ?? {}) as Record<string, string>;
    if (Object.keys(configs).length === 0) return;
    const rancher = Object.keys((outputs.rancher?.value ?? {}) as Record<string, string>)[0];
    const file = kubeconfigPath(labFile, lab);
    writeKubeconfig(file, mergeKubeconfigs(configs, rancher));
    log.ok(`kubeconfig with ${Object.keys(configs).sort().join(", ")}: ${path.relative(process.cwd(), file) || file} (export KUBECONFIG=${file})`);
}

class UsageError extends Error {}
/** A problem already printed: exit 1 without repeating it. */
class ReportedError extends Error {}

interface Context {
    lab: ResolvedLab;
    personal: PersonalConfig;
    personalSource: string;
}

/** Load and check everything; print diagnostics; exit on errors. */
/** The lab a command works on, for a locked state's message. */
let currentLab: string | undefined;

function load(labFile: string, configPath: string | undefined): Context {
    const result = loadLab({ labFile, personalConfig: configPath });
    for (const d of result.diagnostics.warnings) log.warn(formatDiagnostic(d).replace(/^warning: /, ""));
    for (const d of result.diagnostics.errors) log.error(formatDiagnostic(d).replace(/^error: /, ""));
    if (!result.lab || !result.personal) {
        const message = `${result.diagnostics.errors.length} problem(s) in the lab definition`;
        log.error(message);
        throw new ReportedError(message);
    }
    currentLab = result.lab.name;
    return { lab: result.lab, personal: result.personal, personalSource: result.personalSource };
}

function secretsFor(ctx: Context, strict: boolean): { values: Record<string, ResolvedSecret>; missing: Set<string> } {
    const { values, problems } = resolveSecrets(ctx.lab.secrets, ctx.personal.secrets, { configDir: path.dirname(ctx.personalSource) });
    for (const p of problems) (strict ? log.error : log.warn)(p);
    if (strict && problems.length > 0) throw new ReportedError(problems.join("; "));
    const missing = new Set(Object.keys(ctx.lab.secrets).filter(n => !(n in values)));
    return { values, missing };
}

async function confirm(question: string): Promise<boolean> {
    if (!process.stdin.isTTY) throw new UsageError("not running interactively; pass --yes to confirm");
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
        return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim());
    } finally {
        rl.close();
    }
}

async function confirmByName(name: string, action: string): Promise<boolean> {
    if (!process.stdin.isTTY) throw new UsageError("not running interactively; pass --yes to confirm");
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
        return (await rl.question(`${action}\nType the lab name (${name}) to confirm: `)).trim() === name;
    } finally {
        rl.close();
    }
}

/**
 * Log in to every Harvester of the lab, write this run's kubeconfig and AWS credentials, and clean
 * them up afterwards, whatever happens. `env` is what Pulumi needs to reach the Harvesters and AWS.
 */
async function withHarvesters(
    lab: ResolvedLab,
    secrets: Record<string, ResolvedSecret>,
    fn: (sessions: HarvesterSession[], env: Record<string, string>) => Promise<void>,
): Promise<void> {
    if (lab.harvesters.length === 0 && lab.awsSites.length === 0) return fn([], {});
    const sessions = await openSessions(lab, secrets);
    const run = writeRunFiles(lab.name, sessions, awsKeys(lab, secrets));
    try {
        await fn(sessions, run.env);
    } finally {
        run.cleanup();
        await closeSessions(sessions);
    }
}

const versionsOf = (sessions: HarvesterSession[]) => Object.fromEntries(sessions.map(s => [s.harvester.name, s.version]));

let pulumiStreamed = false;
// Pulumi's output and its errors as it runs: what it says before the engine starts (a locked stack)
// is only on stderr.
const pulumiOutput = {
    onOutput: (s: string) => { pulumiStreamed = true; process.stdout.write(s); },
    onError: (s: string) => process.stderr.write(s),
    color: (process.stdout.isTTY ? "always" : "never") as "always" | "never",
};

/** Destroy the lab's stack (when it has one), then release its Harvesters. */
async function destroyLab(ctx: Context, labFile: string, sessions: HarvesterSession[], stack: Stack | undefined, yes: boolean): Promise<void> {
    if (!stack) {
        log.info(`Lab ${ctx.lab.name} doesn't exist (never created, or already destroyed).`);
    } else {
        if (!yes && !(await confirmByName(ctx.lab.name, `This removes everything lab ${ctx.lab.name} created, on: ${[...ctx.lab.harvesters.map(h => h.name), ...ctx.lab.awsSites.map(s => `${s.name} (AWS ${s.region})`)].join(", ") || "no Harvesters"}.`))) {
            log.info("Cancelled.");
            return;
        }
        log.step(`Destroying lab ${ctx.lab.name}`);
        await stack.destroy(pulumiOutput);
        await stack.workspace.removeStack(ctx.lab.name);
        // Its clusters are gone, and their credentials with them.
        fs.rmSync(kubeconfigPath(labFile, ctx.lab.name), { force: true });
    }
    if (sessions.length > 0) {
        log.step("Releasing Harvesters");
        await releaseHarvesters(ctx.lab, sessions);
    }
    log.ok(`Lab ${ctx.lab.name} is gone.`);
}

/**
 * List what the lab left on its sites, and say whether it is clean. Returns the check's exit code:
 * 0 clean, 1 something is left, 3 something couldn't be checked.
 */
async function checkLeftovers(lab: ResolvedLab, sessions: HarvesterSession[], secrets: Record<string, ResolvedSecret>, unreachable: string[] = []): Promise<0 | 1 | 3> {
    const left = await findLeftovers(siteBackends, lab, { sessions, aws: awsKeys(lab, secrets) });
    left.unknown.unshift(...unreachable);
    for (const l of left.found) console.log(l);
    for (const l of left.terminating) console.log(`${l}  (still shutting down)`);
    for (const l of left.unknown) log.warn(l);
    const where = [...sessions.map(s => s.harvester.name), ...lab.awsSites.map(s => `${s.name} (AWS ${s.region})`)].join(", ") || "any site";
    const code = leftoverExitCode(left);
    const dying = left.terminating.length > 0 ? " (some objects are still shutting down)" : "";
    if (code === 0) log.ok(`Nothing of lab ${lab.name} is left on ${where}${dying}.`);
    else if (code === 1) log.error(`Lab ${lab.name} left ${left.found.length} kind(s) of thing behind on ${where}.`);
    else log.warn(`Nothing of lab ${lab.name} found on ${where}, but ${left.unknown.length} check(s) couldn't run: not known to be clean.`);
    return code;
}

/** `lab reap`: destroy the lab if it is past its ttl. Returns what it did, for the summary. */
async function reapLab(labFile: string, configPath: string, opts: { yes?: boolean; dryRun?: boolean }): Promise<ReapResult> {
    const ctx = load(labFile, configPath);
    const name = ctx.lab.name;
    if (!ctx.lab.ttl) {
        log.info(`${name}: no ttl, kept`);
        return "kept";
    }
    // Decide from the state alone: logging in rewrites the lab's run files, which a running
    // command (an `up` of this lab) is using.
    const settings = workspaceSettings();
    const found = await selectStack(name, settings);
    const deployed = found && await isDeployed(found) ? found : undefined;
    const createdAt = deployed ? await deployed.getConfig("lab:createdAt").then(c => c.value, () => undefined) : undefined;
    const decision = reapDecision(ctx.lab.ttl, !!deployed, createdAt);
    const { at } = expiryOf(createdAt, ctx.lab.ttl);
    if (decision === "no-lab") {
        log.info(`${name}: nothing deployed, nothing to reap`);
        return "kept";
    }
    if (decision === "unknown-age") {
        log.warn(`${name}: can't read when it was created (lab:createdAt, in program/Pulumi.${name}.yaml), so not known whether it expired; kept`);
        return "unchecked";
    }
    if (decision !== "expired") {
        log.info(`${name}: expires ${relative(at!)} (${at!.toISOString()}), kept`);
        return "kept";
    }
    log.warn(`${name}: expired ${relative(at!)} (${at!.toISOString()})`);
    if (stateLocks(name, settings).some(l => l.running !== false)) {
        log.warn(`${name}: another lab command is running on it; kept for now`);
        return "kept";
    }
    if (opts.dryRun) return "would-destroy";
    if (!opts.yes && !(await confirm(`Destroy expired lab ${name}?`))) {
        log.info("Cancelled.");
        return "kept";
    }
    const { values } = secretsFor(ctx, true);
    let result: ReapResult = "kept";
    await withHarvesters(ctx.lab, values, async (sessions, env) => {
        // Confirmed (or --yes): no second prompt for the name.
        await destroyLab(ctx, labFile, sessions, await selectStack(name, settings, env), true);
        // A destroy that succeeded can still leave things behind (a leak, a resource Rancher made): look.
        log.step(`Checking what lab ${name} left behind`);
        const code = await checkLeftovers(ctx.lab, sessions, values);
        result = code === 0 ? "destroyed" : code === 1 ? "left-behind" : "unchecked";
    });
    return result;
}

async function main(argv: string[]): Promise<void> {
    const { values: opts, positionals } = parseArgs({
        args: argv,
        allowPositionals: true,
        options: {
            config: { type: "string" },
            yes: { type: "boolean", short: "y" },
            "show-secrets": { type: "boolean" },
            harvester: { type: "string", multiple: true },
            force: { type: "boolean" },
            refresh: { type: "boolean" },
            check: { type: "boolean" },
            example: { type: "string" },
            "dry-run": { type: "boolean" },
            help: { type: "boolean", short: "h" },
        },
    });
    const [command, labArg, ...rest] = positionals;
    if (opts.example && labArg && command !== "examples") throw new UsageError("give a lab file or --example, not both");
    const labFile = opts.example && command !== "examples" ? findExample(opts.example).file : labArg;
    if (opts.help || !command) {
        process.stderr.write(USAGE);
        return;
    }
    if (command === "profiles") {
        const { diagnostics, catalog } = loadCatalog({ personalConfig: opts.config ?? defaultPersonalConfigPath() });
        for (const d of diagnostics.items) console.error(formatDiagnostic(d));
        if (!catalog) process.exit(1);
        console.log(renderProfiles(catalog.profiles));
        return;
    }
    if (command === "examples") {
        if (rest.length > 0) throw new UsageError(`unexpected arguments: ${rest.join(" ")}`);
        if (labFile) process.stdout.write(fs.readFileSync(findExample(labFile).file, "utf8"));
        else console.log(renderExamples(listExamples()));
        return;
    }
    if (command === "catalog") {
        if (rest.length > 0) throw new UsageError(`unexpected arguments: ${rest.join(" ")}`);
        const { diagnostics, catalog } = loadCatalog({ labFile, personalConfig: opts.config ?? defaultPersonalConfigPath() });
        for (const d of diagnostics.items) console.error(formatDiagnostic(d));
        if (!catalog) process.exit(1);
        console.log(renderCatalog(catalog));
        return;
    }
    if (command === "stackpacks") {
        if (rest.length > 0) throw new UsageError(`unexpected arguments: ${rest.join(" ")}`);
        const { diagnostics, catalog } = loadCatalog({ labFile, personalConfig: opts.config ?? defaultPersonalConfigPath() });
        for (const d of diagnostics.items) console.error(formatDiagnostic(d));
        if (!catalog) process.exit(1);
        for (const line of await buildCatalogStackPacks(catalog, { force: !!opts.force })) log.ok(line);
        return;
    }
    if (command === "reap") {
        const files = [labFile, ...rest].filter((f): f is string => !!f);
        if (files.length === 0 || opts.example) throw new UsageError('"reap" needs one or more lab files');
        const configPath = opts.config ?? defaultPersonalConfigPath();
        const results = await reapEach(files, file => reapLab(file, configPath, { yes: opts.yes, dryRun: opts["dry-run"] }), (file, e) => {
            if (e instanceof UsageError) throw e;
            log.error(`${file}: ${e instanceof ReportedError ? "not reaped (see above)" : (e as Error).message}`);
        });
        const { text, code } = reapSummary(results);
        process.exitCode = code;
        (code === 0 ? log.ok : log.warn)(text);
        return;
    }
    if (!labFile) throw new UsageError(`"${command}" needs a lab file`);
    if (rest.length > 0) throw new UsageError(`unexpected arguments: ${rest.join(" ")}`);
    const configPath = opts.config ?? defaultPersonalConfigPath();

    switch (command) {
        case "validate": {
            const ctx = load(labFile, configPath);
            const { missing } = secretsFor(ctx, false);
            log.ok(`${labFile}: valid${missing.size > 0 ? `, but ${missing.size} secret(s) are not set yet` : ""}`);
            return;
        }

        case "plan": {
            const ctx = load(labFile, configPath);
            const { missing } = secretsFor(ctx, false);
            console.log(renderPlan(ctx.lab, missing));
            return;
        }

        case "preview":
        case "up": {
            const ctx = load(labFile, configPath);
            // A design for later validates; deploying it would leave out what isn't built yet.
            if (ctx.lab.planned.length > 0) {
                throw new UsageError(`${labFile} uses ${ctx.lab.planned.join(", ")}, which the engine doesn't build yet (status: planned); "${command}" needs a lab without them`);
            }
            // StackPacks built from source are built before, by "lab stackpacks": "up" uploads them.
            const unbuilt = stackPackProblems(ctx.lab);
            if (unbuilt.length > 0) throw new Error(unbuilt.join("\n"));
            const { values } = secretsFor(ctx, true);
            const settings = workspaceSettings();
            if (settings.createdPassphrase) {
                log.warn(`created ${settings.createdPassphrase}; it encrypts the secrets in your lab state. Keep it: without it you can't update or destroy your labs.`);
            }
            await withHarvesters(ctx.lab, values, async (sessions, env) => {
                if (sessions.length > 0) {
                    log.step("Checking Harvesters");
                    await checkOwnership(ctx.lab, sessions);
                }
                const stack = await createOrSelectStack(ctx.lab, settings, env);
                await writeStackConfig(stack, ctx.lab, values, versionsOf(sessions), currentUser());

                if (command === "preview" || !opts.yes) {
                    log.step(`Preview of lab ${ctx.lab.name}`);
                    const watch = new CloudInitWatch();
                    await stack.preview({ ...pulumiOutput, onEvent: watch.onEvent, refresh: !!opts.refresh });
                    for (const w of watch.warnings(labFile)) log.warn(w);
                    if (command === "preview") return;
                    if (!(await confirm(`Apply these changes to lab ${ctx.lab.name}?`))) {
                        log.info("Cancelled.");
                        return;
                    }
                }
                if (sessions.length > 0) {
                    log.step("Claiming Harvesters");
                    await claimHarvesters(ctx.lab, sessions);
                }
                log.step(`Updating lab ${ctx.lab.name}`);
                // With --yes there was no preview to warn in; warn after the update, also when it fails.
                const watch = new CloudInitWatch();
                try {
                    await stack.up({ ...pulumiOutput, onEvent: opts.yes ? watch.onEvent : undefined, refresh: !!opts.refresh });
                } finally {
                    for (const w of watch.warnings(labFile)) log.warn(w);
                }
                await writeLabKubeconfig(stack, labFile, ctx.lab.name);
                log.ok(`Lab ${ctx.lab.name} is up. Run "lab outputs ${labFile}" to see its addresses.`);
            });
            return;
        }

        case "destroy": {
            const ctx = load(labFile, configPath);
            const { values } = secretsFor(ctx, true);
            const settings = workspaceSettings();
            if (opts.check) {
                // No run files and no Pulumi: a check changes nothing, also while another command runs.
                const { sessions, unreachable } = await openReachable(ctx.lab, values);
                try {
                    process.exitCode = await checkLeftovers(ctx.lab, sessions, values, unreachable);
                } finally {
                    await closeSessions(sessions);
                }
                return;
            }
            await withHarvesters(ctx.lab, values, async (sessions, env) => {
                await destroyLab(ctx, labFile, sessions, await selectStack(ctx.lab.name, settings, env), !!opts.yes);
            });
            return;
        }

        case "kubeconfig": {
            const ctx = load(labFile, configPath);
            const stack = await selectStack(ctx.lab.name, workspaceSettings());
            if (!stack) throw new Error(`lab ${ctx.lab.name} doesn't exist; run "lab up ${labFile}" first`);
            await writeLabKubeconfig(stack, labFile, ctx.lab.name);
            return;
        }

        case "outputs": {
            const ctx = load(labFile, configPath);
            const stack = await selectStack(ctx.lab.name, workspaceSettings());
            if (!stack) throw new Error(`lab ${ctx.lab.name} doesn't exist; run "lab up ${labFile}" first`);
            const outputs = await stack.outputs();
            for (const [key, { value, secret }] of Object.entries(outputs)) {
                const shown = secret && !opts["show-secrets"] ? "[secret]  (use --show-secrets)" : typeof value === "string" ? value : JSON.stringify(value, null, 2);
                console.log(`${key}: ${shown}`);
            }
            return;
        }

        case "release": {
            const ctx = load(labFile, configPath);
            const { values } = secretsFor(ctx, true);
            if (opts.force && !opts.yes && !(await confirm("Release the claim even if another lab or user owns it?"))) {
                log.info("Cancelled.");
                return;
            }
            const sessions = await openSessions(ctx.lab, values, opts.harvester);
            try {
                await releaseHarvesters(ctx.lab, sessions, opts.force);
            } finally {
                await closeSessions(sessions);
            }
            return;
        }

        default:
            throw new UsageError(`unknown command "${command}"`);
    }
}

main(process.argv.slice(2)).catch(e => {
    if (e instanceof ReportedError) process.exit(1);
    if (e instanceof UsageError) {
        log.error(e.message);
        process.stderr.write(`\n${USAGE}`);
        process.exit(2);
    }
    // A stack is locked while a command runs on it, and stays locked if one was stopped halfway.
    if (e instanceof ConcurrentUpdateError) {
        const locks = currentLab ? stateLocks(currentLab, workspaceSettings()) : [];
        log.error(`the state of lab ${currentLab ?? "?"} is locked: another lab command is running on it, or one was stopped halfway`);
        for (const l of locks) {
            const who = `${l.user ?? "?"}@${l.host ?? "?"}, pid ${l.pid ?? "?"}, since ${l.since ?? "?"}`;
            const state = l.running === true ? "that process still runs: let it finish"
                : l.running === false ? "that process is gone: the lock is stale, remove the file and try again"
                : "it ran on another machine: check it isn't running there, then remove the file";
            log.error(`  ${l.file} (${who}): ${state}`);
        }
        process.exit(1);
    }
    // Pulumi's own output and errors were already streamed; its error repeats all of it.
    const message = (e as Error).message;
    // Only abbreviate when Pulumi actually streamed something; otherwise the message is all there is.
    log.error(pulumiStreamed && /Command failed with exit code \d+: pulumi /.test(message) ? "Pulumi reported errors; see the output above" : message);
    process.exit(1);
});
