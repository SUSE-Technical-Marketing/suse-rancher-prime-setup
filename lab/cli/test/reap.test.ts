import { describe, expect, it } from "vitest";
import type { Stack } from "@pulumi/pulumi/automation";
import type { ResolvedLab } from "@lab/schema";
import { openReachable } from "../src/harvesters";
import { reapEach, reapSummary } from "../src/reap";
import { writeStackConfig } from "../src/workspace";

describe("reap over several labs", () => {
    it("goes on after one that fails, and exits 1", async () => {
        const failed: string[] = [];
        const results = await reapEach(["a", "b", "c"], async f => {
            if (f === "a") throw new Error("broken");
            return "destroyed";
        }, f => failed.push(f));
        expect(results).toEqual(["failed", "destroyed", "destroyed"]);
        expect(failed).toEqual(["a"]);
        expect(reapSummary(results)).toEqual({ text: "2 destroyed (1 failed), 0 would be destroyed, 0 kept", code: 1 });
    });

    it("exits 3 for what couldn't be checked, 0 when all is well", () => {
        expect(reapSummary(["unchecked", "kept"]).code).toBe(3);
        expect(reapSummary(["destroyed", "kept"]).code).toBe(0);
    });
});

describe("a lab's creation time", () => {
    const old = "2026-01-01T00:00:00.000Z";
    const written = async (resources: string[]) => {
        const config: Record<string, { value: string }> = {};
        const stack = {
            exportStack: async () => ({ deployment: { resources: resources.map(type => ({ type })) } }),
            getConfig: async () => ({ value: old }),
            setAllConfig: async (c: typeof config) => { Object.assign(config, c); },
        } as unknown as Stack;
        await writeStackConfig(stack, {} as ResolvedLab, {}, {}, "me");
        return config["lab:createdAt"].value;
    };

    it("is set anew while nothing is deployed (after a preview or a cancelled up)", async () => {
        expect(await written([])).not.toBe(old);
        expect(await written(["pulumi:pulumi:Stack", "pulumi:providers:kubernetes"])).not.toBe(old);
    });

    it("is kept once something is", async () => {
        expect(await written(["pulumi:pulumi:Stack", "kubernetes:core/v1:Namespace"])).toBe(old);
    });
});

describe("a Harvester that can't be reached", () => {
    it("is reported for the check, not thrown", async () => {
        const lab = { harvesters: [{ name: "hv", url: "http://127.0.0.1:1", credentials: "{{ secrets.hv }}", insecure: false }] } as unknown as ResolvedLab;
        const { sessions, unreachable } = await openReachable(lab, { hv: { username: "u", password: "p" } });
        expect(sessions).toEqual([]);
        expect(unreachable).toEqual([expect.stringMatching(/^hv: couldn't check \(can't reach Harvester/)]);
    });
});
