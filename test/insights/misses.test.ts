import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { insightsCommand } from "../../src/cli/commands/insights";
import { appendRow, readRows } from "../../src/core/runlog";
import {
	classifyMiss,
	collectMisses,
	collectRepoMisses,
	MISSES_FILE,
	missesByKind,
	readMisses,
	reviewBrief,
} from "../../src/insights/misses";
import { fakeExec } from "../helpers/fake-exec";

const FIXTURE = join(import.meta.dirname, "../fixtures/profile.ts");
const saved = {
	PORTIA_HOME: process.env.PORTIA_HOME,
	PORTIA_PROFILE: process.env.PORTIA_PROFILE,
};
afterEach(() => {
	for (const [k, v] of Object.entries(saved))
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
});

const tmp = () => mkdtempSync(join(tmpdir(), "portia-misses-"));

/** A run of `repo` with one child reviewed clean and landed, under `epic.json`'s PR 7. */
function landedRun(dir: string, repo: string) {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "repo.json"), JSON.stringify({ repo }));
	writeFileSync(join(dir, "epic.json"), JSON.stringify({ epicPr: 7 }));
	const at = "2026-11-01T09:00:00.000Z";
	const row = { at, child: "GH-1", attempt: 1 };
	appendRow(dir, {
		...row,
		stage: "review",
		status: "clean",
		data: { base: "b", head: "h" },
	});
	appendRow(dir, { ...row, stage: "landed", status: "landed" });
	return { dir, rows: readRows(dir).rows };
}

/** git and gh behind exec: one changed file, one comment on it, and the commits after it. */
const github = (up: boolean, log = "") =>
	fakeExec((c) => {
		if (c.cmd === "gh")
			return up
				? {
						stdout: JSON.stringify([
							{ path: "src/a.ts", body: "add a test", user: { type: "User" } },
						]),
					}
				: { code: 1 };
		if (c.args[0] === "log") return { stdout: log };
		return { stdout: "src/a.ts\n" };
	}).exec;

describe("collectMisses", () => {
	it("keeps what it recorded when GitHub cannot be read again", async () => {
		const { dir } = landedRun(join(tmp(), "GH-9"), "r");
		await collectMisses(dir, { exec: github(true) });
		await collectMisses(dir, { exec: github(false) });
		expect(readMisses(dir)).toHaveLength(1);
	});

	it("does not take the epic's own squash merge for a follow-up", async () => {
		const { dir } = landedRun(join(tmp(), "GH-9"), "r");
		const log =
			"\u0001a1\tfix: the epic (#7)\nsrc/a.ts\n\u0001b2\tfix: empty basket (#8)\nsrc/a.ts\n";
		const found = await collectMisses(dir, { exec: github(false, log) });
		expect(found.map((m) => m.text)).toEqual(["fix: empty basket (#8)"]);
	});

	it("leaves another repository's runs alone", async () => {
		const home = tmp();
		const mine = landedRun(join(home, "GH-9"), "r");
		const theirs = landedRun(join(home, "GH-10"), "other");
		await collectRepoMisses([mine, theirs], { repo: "r", exec: github(true) });
		expect(readMisses(mine.dir)).toHaveLength(1);
		expect(readMisses(theirs.dir)).toEqual([]);
	});
});

describe("portia insights --review-brief", () => {
	async function brief(insights: string) {
		const home = tmp();
		for (const key of ["GH-9", "GH-10"]) {
			const dir = join(home, "runs", key);
			mkdirSync(dir, { recursive: true });
			writeFileSync(
				join(dir, MISSES_FILE),
				JSON.stringify({
					repo: "acme",
					misses: [
						{
							child: "GH-1",
							file: "src/a.ts",
							kind: "docs",
							source: "follow-up",
							text: "fix docs",
						},
					],
				}),
			);
		}
		const profile = join(home, "profile.ts");
		writeFileSync(
			profile,
			`import base from ${JSON.stringify(FIXTURE)};\nexport default { ...base, repo: "acme"${insights} };\n`,
		);
		process.env.PORTIA_HOME = home;
		process.env.PORTIA_PROFILE = profile;
		const out: string[] = [];
		await insightsCommand(["--review-brief"], {
			out: (s) => out.push(s),
			err: () => {},
		});
		return out.join("\n");
	}

	it("prints the repeat misses when reviewMisses is on", async () => {
		expect(await brief(", insights: { reviewMisses: true }")).toContain(
			"- docs: missed on 2 epics",
		);
	});

	it("prints nothing when reviewMisses is unset", async () => {
		expect(await brief("")).toBe("");
	});
});

describe("classifyMiss", () => {
	it.each([
		["add a test for the empty basket", "missing-test"],
		["this needs a migration", "migration"],
		["no permission check here", "authorisation"],
		["missing aria label", "accessibility"],
		["something odd", "other"],
	])("%s is %s", (text, kind) => {
		expect(classifyMiss(text)).toBe(kind);
	});
});

describe("missesByKind", () => {
	it("counts the epics a kind was missed on", () => {
		const m = (file: string) => ({
			child: "GH-1",
			file,
			kind: "docs" as const,
			source: "follow-up" as const,
			text: "fix docs",
		});
		const t = missesByKind([
			{ run: "A", repo: "r", misses: [m("a"), m("b")] },
			{ run: "B", repo: "r", misses: [m("c")] },
		]).get("r");
		expect(t?.[0]).toMatchObject({ kind: "docs", count: 3, epics: 2 });
	});
	it("gives an empty brief for an unknown repository", () => {
		expect(reviewBrief("none", { home: "/nonexistent" })).toBe("");
	});
});
