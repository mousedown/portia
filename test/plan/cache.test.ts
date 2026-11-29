import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GitHubTracker } from "../../src/plan/github";
import subIssues from "../fixtures/github/issue-1-sub-issues.json";
import { type ExecCall, fakeExec } from "../helpers/fake-exec";

const REPO = "mousedown/portia-fixture";
const pathOf = (c: ExecCall) => (c.args[1] ?? "").split("?")[0] ?? "";
const reads = (calls: ExecCall[]) =>
	calls.filter((c) => pathOf(c).endsWith("/sub_issues")).length;

function tracker() {
	const f = fakeExec((c) => {
		const p = pathOf(c);
		if (p.endsWith("/sub_issues"))
			return { stdout: JSON.stringify([subIssues]) };
		if (p.endsWith("/dependencies/blocked_by")) return { stdout: "[[]]" };
		if (p.match(/issues\/\d+$/))
			return {
				stdout: JSON.stringify({
					number: 2,
					title: "x",
					body: "",
					state: "open",
					labels: [],
				}),
			};
		return { stdout: "{}" };
	});
	return { f, make: () => new GitHubTracker(REPO, "GH", f.exec) };
}

describe("the children reading cache", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "gh-cache-"));
		process.env.PORTIA_GH_CACHE_DIR = dir;
	});
	afterEach(() => {
		delete process.env.PORTIA_GH_CACHE_SECONDS;
		delete process.env.PORTIA_GH_CACHE_DIR;
		rmSync(dir, { recursive: true, force: true });
	});

	it("reads GitHub every time when it is off", async () => {
		const { f, make } = tracker();
		await make().children("GH-1");
		await make().children("GH-1");
		expect(reads(f.calls)).toBe(2);
	});

	it("reuses one reading across commands while it is fresh", async () => {
		process.env.PORTIA_GH_CACHE_SECONDS = "600";
		const { f, make } = tracker();
		const first = await make().children("GH-1");
		const again = await make().children("GH-1");
		expect(again).toEqual(first);
		expect(reads(f.calls)).toBe(1);
	});

	it("reads again once a write has changed the repository's issues", async () => {
		process.env.PORTIA_GH_CACHE_SECONDS = "600";
		const { f, make } = tracker();
		await make().children("GH-1");
		await make().transition("GH-2", "landed");
		await make().children("GH-1");
		expect(reads(f.calls)).toBe(2);
	});
});
