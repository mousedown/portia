import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { writePlanSnapshot } from "../../../src/core/plan-snapshot";
import { RUN_REPO_FILE } from "../../../src/core/run-repo";
import { fakeExec } from "../../helpers/fake-exec";
import { child, parent, spine } from "../../helpers/plan";
import { runLog } from "../support";
import { missesModule } from "./support";

const REPO = "portia-fixture";
const COMMENT = "Nothing tests the empty basket here; add a test for it.";

const saved = process.env.PORTIA_HOME;
let home: string;
beforeEach(() => {
	home = join(mkdtempSync(join(tmpdir(), "portia-s5-")), "home");
	process.env.PORTIA_HOME = home;
});
afterEach(() => {
	if (saved === undefined) delete process.env.PORTIA_HOME;
	else process.env.PORTIA_HOME = saved;
});

/**
 * A landed epic in REPO: its child changed src/basket.ts, the child review passed it clean,
 * the epic PR merged, and an outside reviewer then commented on that file.
 */
function reviewedEpic(key: string, n: number) {
	const kid = `GH-${n + 2}`;
	const { dir, add } = runLog(home, key);
	writeFileSync(join(dir, RUN_REPO_FILE), JSON.stringify({ repo: REPO }));
	writeFileSync(join(dir, "epic.json"), JSON.stringify({ epicPr: n }));
	writePlanSnapshot(dir, {
		...parent([
			spine({ key: `GH-${n + 1}`, touches: ["src/spine.ts"] }),
			child(kid, { touches: ["src/basket.ts"] }),
		]),
		key,
	});
	add(0, kid, 1, "dispatched");
	add(10, kid, 1, "result", { status: "done", data: { head: `h${n}` } });
	add(11, kid, 1, "review", {
		status: "clean",
		data: { base: `b${n}`, head: `h${n}`, exit: 0, findings: [] },
	});
	add(12, kid, 1, "landed", {
		status: "landed",
		data: { pr: n + 10, sha: `h${n}`, onto: `b${n}` },
	});
	add(20, key, 0, "epic", { status: "pass", data: { steps: [] } });
	// GitHub, behind exec: the epic PR's review comments, and the child's changed files.
	const gh = fakeExec((c) => {
		const line = [c.cmd, ...c.args].join(" ");
		if (c.cmd === "gh" && line.includes(`/pulls/${n}/comments`))
			return {
				stdout: JSON.stringify([
					{
						path: "src/basket.ts",
						line: 4,
						body: COMMENT,
						user: { login: "outside-reviewer" },
					},
				]),
			};
		if (c.cmd === "gh" && line.includes("pulls/")) return { stdout: "[]" };
		if (c.cmd === "git" && c.args.includes("--name-only"))
			return { stdout: "src/basket.ts\n" };
		return undefined;
	});
	return { dir, kid, exec: gh.exec };
}

it("S5: Given an epic PR with an outside review comment on a file the child review passed, Then one miss is recorded with its kind", async () => {
	const { collectMisses } = await missesModule();
	const e = reviewedEpic("GH-100", 100);
	const misses = await collectMisses(e.dir, { exec: e.exec });
	expect(misses).toEqual([
		expect.objectContaining({
			child: e.kid,
			file: "src/basket.ts",
			kind: "missing-test",
			source: "outside-review",
		}),
	]);
	// Recorded: gathering again finds the same one miss, not a second.
	expect(await collectMisses(e.dir, { exec: e.exec })).toHaveLength(1);
});

it("S5: Given a kind missed on two epics, Then it appears in that repository's next review brief", async () => {
	const { collectMisses, reviewBrief } = await missesModule();
	const first = reviewedEpic("GH-100", 100);
	await collectMisses(first.dir, { exec: first.exec });
	// Missed on one epic only: not yet a named check.
	expect(reviewBrief(REPO, { home })).not.toContain("missing-test");

	const second = reviewedEpic("GH-200", 200);
	await collectMisses(second.dir, { exec: second.exec });
	const brief = reviewBrief(REPO, { home });
	expect(brief).toContain("missing-test");
	expect(brief).toContain(COMMENT);
	// Another repository's brief is untouched.
	expect(reviewBrief("acme-web", { home })).not.toContain("missing-test");
});
