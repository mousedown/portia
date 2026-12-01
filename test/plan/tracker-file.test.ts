import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GitHubTracker } from "../../src/plan/github";
import { fakeExec } from "../helpers/fake-exec";

describe("GitHubTracker filing", () => {
	const saved = process.env.PORTIA_DRY_RUN;
	beforeEach(() => {
		delete process.env.PORTIA_DRY_RUN;
	});
	afterEach(() => {
		if (saved === undefined) delete process.env.PORTIA_DRY_RUN;
		else process.env.PORTIA_DRY_RUN = saved;
	});

	it("creates an issue with its labels and returns its key", async () => {
		const f = fakeExec(() => ({ stdout: JSON.stringify({ number: 41 }) }));
		const t = new GitHubTracker("o/r", "GH", f.exec);
		const key = await t.createIssue({
			summary: "s",
			description: "d",
			labels: ["insights:ci"],
		});
		expect(key).toBe("GH-41");
		expect(f.calls[0]?.args).toContain("repos/o/r/issues");
	});

	it("searches open issues by label and skips pull requests", async () => {
		const f = fakeExec(() => ({
			stdout: JSON.stringify([
				[
					{ number: 5, title: "a", body: "b", state: "open", labels: ["x"] },
					{ number: 6, title: "pr", body: "", state: "open", pull_request: {} },
				],
			]),
		}));
		const t = new GitHubTracker("o/r", "GH", f.exec);
		const found = await t.searchIssues({ labels: ["x"] });
		expect(found.map((i) => i.key)).toEqual(["GH-5"]);
		expect(f.line(f.calls[0] as never)).toContain("state=open");
		expect(f.line(f.calls[0] as never)).toContain("labels=x");
	});

	it("refuses to file where keys are read from titles", async () => {
		const t = new GitHubTracker(
			"o/r",
			"GH",
			fakeExec().exec,
			"portia",
			"title",
		);
		await expect(
			t.createIssue({ summary: "s", description: "d" }),
		).rejects.toThrow();
	});
});
