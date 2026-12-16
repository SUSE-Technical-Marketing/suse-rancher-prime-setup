// What `lab reap` does across several labs: one that fails doesn't stop the others.

export type ReapResult = "destroyed" | "left-behind" | "unchecked" | "would-destroy" | "kept" | "failed";

export async function reapEach(files: string[], reap: (file: string) => Promise<ReapResult>, failed: (file: string, error: unknown) => void): Promise<ReapResult[]> {
    const results: ReapResult[] = [];
    for (const file of files) {
        try {
            results.push(await reap(file));
        } catch (e) {
            failed(file, e);
            results.push("failed");
        }
    }
    return results;
}

/** The summary line, and the exit code for cron: 1 for a failure or a leak, else 3 for what couldn't be checked. */
export function reapSummary(results: ReapResult[]): { text: string; code: 0 | 1 | 3 } {
    const count = (r: ReapResult) => results.filter(x => x === r).length;
    const notes = [
        count("left-behind") > 0 && `${count("left-behind")} left things behind`,
        count("unchecked") > 0 && `${count("unchecked")} couldn't be checked`,
        count("failed") > 0 && `${count("failed")} failed`,
    ].filter(Boolean);
    const destroyed = count("destroyed") + count("left-behind");
    const text = `${destroyed} destroyed${notes.length > 0 ? ` (${notes.join(", ")})` : ""}, ${count("would-destroy")} would be destroyed, ${count("kept")} kept`;
    return { text, code: count("failed") > 0 || count("left-behind") > 0 ? 1 : count("unchecked") > 0 ? 3 : 0 };
}
