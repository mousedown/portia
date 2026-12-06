import { describe, expect, it } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	checkRelease,
	figuresEverRecorded,
	figuresFor,
	measuredAtHead,
	releaseCheck,
	releasedVersions,
	releasePublished,
	taggedFigures,
} from "../src/release";
import { aggregate, loadResults, markdown } from "../src/report";
import { ARMS, resultsDir } from "../src/run";
import { loadSuite } from "../src/suite";
import { emptyScores, type RunResult } from "../src/types";
import { fileIssueOnce, voidRun } from "../src/void";
import { fileVoidIssue } from "../src/void-issue";

const suite = loadSuite(join(import.meta.dir, "../suites/v1/suite.json"));

const run = (epic: string, n: number, voided = false): RunResult => {
	const scores = emptyScores();
	scores.correctness.passRate = 1;
	scores.cost.tokens = epic === "ACME-400" ? 100 : 300;
	return {
		schema: 1,
		suite: "v1",
		arm: "portia",
		repo: "acme-shop",
		epic,
		n,
		startedAt: "2026-12-01T08:00:00Z",
		finishedAt: "2026-12-01T09:00:00Z",
		artifacts: "",
		exitCode: 0,
		tools: { portia: { sha: "abc123", executable: { sha: "abc123" } } },
		scores,
		...(voided ? { void: { reason: "crash", at: "2026-12-01" } } : {}),
	};
};
const three = ["ACME-400", "ACME-500"].flatMap((e) =>
	[1, 2, 3, 4, 5].map((n) => run(e, n)),
);
const others = Object.values(ARMS)
	.filter((a) => !a.free && a.name !== "portia")
	.flatMap((a) =>
		["ACME-400", "ACME-500"].flatMap((e) =>
			[1, 2, 3].map((n) => ({ ...run(e, n), arm: a.name, tools: {} })),
		),
	);
const all = [...three, ...others];

function releases(figures: Record<string, [number, number]>) {
	const dir = mkdtempSync(join(tmpdir(), "eval-releases-"));
	for (const [version, [passRate, tokens]] of Object.entries(figures))
		writeFileSync(
			join(dir, `${version}.json`),
			JSON.stringify({ version, suite: "v1", sha: "a", passRate, tokens }),
		);
	return dir;
}

describe("releaseCheck", () => {
	it("allows tokens up to the margin", () => {
		const last = { passRate: 1, tokens: 100 };
		expect(releaseCheck(last, { passRate: 1, tokens: 110 }).ok).toBe(true);
		expect(releaseCheck(last, { passRate: 1, tokens: 112 }).ok).toBe(false);
	});

	it("fails on a margin that is not a number of 0 or more", () => {
		const same = { passRate: 1, tokens: 100 };
		for (const tokens of [Number.NaN, -0.1, Number.POSITIVE_INFINITY]) {
			const r = releaseCheck(same, same, { tokens });
			expect(r.ok).toBe(false);
			expect(r.reasons.join()).toContain("token margin");
		}
		expect(releaseCheck(same, same, { tokens: 0 }).ok).toBe(true);
	});
});

describe("checkRelease", () => {
	it("fails figures filed under a name later checks will not read", () => {
		const dir = releases({ "0.1.0": [1, 100] });
		writeFileSync(
			join(dir, "latest.json"),
			JSON.stringify({
				version: "0.2.0",
				suite: "v1",
				sha: "a",
				passRate: 1,
				tokens: 100,
			}),
		);
		const r = checkRelease(dir, "0.2.0");
		expect(r.ok).toBe(false);
		expect(r.reasons.join()).toContain(
			"later checks read them from 0.2.0.json",
		);
	});

	it("fails figures out of range", () => {
		for (const [passRate, tokens, said] of [
			[1.5, 100, "passRate is 1.5, outside 0 to 1"],
			[-0.1, 100, "passRate is -0.1, outside 0 to 1"],
			[0.5, -1, "tokens is -1, below 0"],
		] as const) {
			const r = checkRelease(
				releases({ "0.2.0": [passRate, tokens] }),
				"0.2.0",
			);
			expect(r.ok).toBe(false);
			expect(r.reasons.join()).toContain(said);
		}
		const tagged = checkRelease(
			releases({ "0.2.0": [1, 100] }),
			"0.2.0",
			undefined,
			undefined,
			undefined,
			() => [
				{
					version: "0.1.0",
					text: JSON.stringify({
						version: "0.1.0",
						suite: "v1",
						sha: "a",
						passRate: 2,
						tokens: 100,
					}),
				},
			],
		);
		expect(tagged.ok).toBe(false);
		expect(tagged.reasons.join()).toContain("passRate is 2, outside 0 to 1");
	});

	it("compares with the latest earlier version, by number", () => {
		const dir = releases({
			"0.9.0": [1, 100],
			"0.10.0": [0.5, 100],
			"0.11.0": [0.75, 100],
		});
		expect(checkRelease(dir, "0.11.0")).toMatchObject({
			ok: true,
			note: "compared with 0.10.0",
		});
		expect(checkRelease(dir, "0.10.0").ok).toBe(false);
	});

	const figures = (version: string, passRate: number) => ({
		version,
		text: JSON.stringify({
			version,
			suite: "v1",
			sha: "a",
			passRate,
			tokens: 100,
		}),
	});
	const against = (
		dir: string,
		version: string,
		tags: { version: string; text?: string }[],
	) => checkRelease(dir, version, undefined, undefined, undefined, () => tags);

	it("compares only with a tagged release, skipping figures that never were", () => {
		const dir = releases({
			"0.1.0": [1, 100],
			"0.2.0": [0.5, 100],
			"0.3.0": [0.75, 100],
		});
		expect(against(dir, "0.3.0", [figures("0.1.0", 1)])).toMatchObject({
			ok: false,
			note: "compared with 0.1.0",
		});
	});

	it("reads the earlier release's figures from its tag, not the working tree", () => {
		// Edited after the tag to let a worse release through.
		const dir = releases({ "0.1.0": [0.5, 100], "0.2.0": [0.75, 100] });
		const r = against(dir, "0.2.0", [figures("0.1.0", 1)]);
		expect(r.ok).toBe(false);
		expect(r.reasons.join()).toContain("pass rate fell from 100.0%");
	});

	it("passes with a note when no earlier tag holds figures", () => {
		const dir = releases({ "0.1.0": [1, 100], "0.2.0": [0.5, 100] });
		expect(against(dir, "0.2.0", [{ version: "0.1.0" }])).toMatchObject({
			ok: true,
			note: "no earlier release has figures for suite v1",
		});
	});

	it("fails on bad tagged figures, naming the tag and the field", () => {
		const dir = releases({ "0.1.0": [1, 100], "0.2.0": [1, 100] });
		const check = (text: string) =>
			against(dir, "0.2.0", [{ version: "0.1.0", text }]);
		const lacking = check('{"version":"0.1.0","suite":"v1","sha":"a"}');
		expect(lacking.ok).toBe(false);
		expect(lacking.reasons.join()).toContain(
			"v0.1.0:eval/releases/0.1.0.json: passRate",
		);
		const broken = check("{");
		expect(broken.ok).toBe(false);
		expect(broken.reasons.join()).toContain(
			"v0.1.0:eval/releases/0.1.0.json does not parse",
		);
	});

	it("orders prereleases before their release, and among themselves", () => {
		const dir = releases({
			"1.2.0-rc.1": [1, 100],
			"1.2.0-rc.2": [0.5, 100],
			"1.2.0": [0.75, 100],
		});
		expect(checkRelease(dir, "1.2.0")).toMatchObject({
			ok: true,
			note: "compared with 1.2.0-rc.2",
		});
		expect(checkRelease(dir, "1.2.0-rc.2")).toMatchObject({
			ok: false,
			note: "compared with 1.2.0-rc.1",
		});
	});

	it("passes before any figures, and fails a release missing them after", () => {
		const first = checkRelease(releases({}), "0.1.0");
		expect(first.ok).toBe(true);
		expect(first.note).toContain(
			"release.ts record suites/v1/suite.json --version 0.1.0",
		);
		expect(checkRelease(releases({ "0.1.0": [1, 1] }), "0.2.0").ok).toBe(false);
	});

	it("fails a backport without figures once any release has them", () => {
		expect(checkRelease(releases({ "0.2.0": [1, 1] }), "0.1.1").ok).toBe(false);
	});

	it("fails on a figures file that lacks a field, naming both", () => {
		const dir = releases({ "0.2.0": [1, 100] });
		writeFileSync(
			join(dir, "0.1.0.json"),
			JSON.stringify({ version: "0.1.0", suite: "v1", sha: "a", passRate: 1 }),
		);
		const r = checkRelease(dir, "0.2.0");
		expect(r.ok).toBe(false);
		expect(r.reasons.join()).toContain("0.1.0.json: tokens");
	});

	it("fails on a figures file that does not parse, though it is the only one", () => {
		const dir = releases({});
		writeFileSync(join(dir, "0.1.0.json"), "{");
		const r = checkRelease(dir, "0.2.0");
		expect(r.ok).toBe(false);
		expect(r.reasons.join()).toContain("0.1.0.json does not parse");
	});

	it("passes an empty checkout only when no figures were ever recorded", () => {
		const check = (ever: boolean) =>
			checkRelease(releases({}), "0.2.0", undefined, undefined, () => ever);
		expect(check(false).ok).toBe(true);
		expect(check(true).ok).toBe(false);
		expect(check(true).reasons.join()).toContain("missing from this checkout");
	});

	it("holds the figures to the code being released", () => {
		const repo = mkdtempSync(join(tmpdir(), "eval-repo-"));
		const git = (...args: string[]) => {
			const p = Bun.spawnSync(
				[
					"git",
					"-c",
					"user.name=t",
					"-c",
					"user.email=t@example.com",
					"-c",
					"commit.gpgsign=false",
					...args,
				],
				{ cwd: repo },
			);
			expect(p.exitCode).toBe(0);
			return p.stdout.toString().trim();
		};
		const commit = (file: string) => {
			writeFileSync(join(repo, file), file);
			git("add", "-A");
			git("commit", "-qm", file);
			return git("rev-parse", "HEAD");
		};
		git("init", "-q");
		const sha = commit("code.ts");
		expect(figuresEverRecorded(repo)).toBe(false);
		mkdirSync(join(repo, "eval/releases"), { recursive: true });
		const figures = releases({ "0.1.0": [1, 100] });
		const check = () =>
			checkRelease(figures, "0.1.0", undefined, () =>
				measuredAtHead(repo, sha),
			);

		commit("eval/releases/0.1.0.json");
		expect(check().ok).toBe(true);
		const later = commit("more.ts");
		expect(check().reasons.join()).toContain("not of this code");

		// Only the release tags HEAD descends from count.
		git("tag", "v0.0.9", sha);
		git("tag", "v0.1.0");
		git("tag", "other", sha);
		expect(releasedVersions(repo).sort()).toEqual(["0.0.9", "0.1.0"]);
		// Each tag's own figures file: v0.0.9 was tagged before there was one.
		writeFileSync(join(repo, "eval/releases/0.1.0.json"), "edited");
		expect(
			taggedFigures(repo).sort((a, b) => a.version.localeCompare(b.version)),
		).toEqual([
			{ version: "0.0.9" },
			{ version: "0.1.0", text: "eval/releases/0.1.0.json" },
		]);
		git("checkout", "-q", "--", "eval/releases");

		// A commit that is not an ancestor, though it differs in nothing else.
		git("checkout", "-q", sha);
		// The figures are on another ref than the one checked out.
		expect(figuresEverRecorded(repo)).toBe(true);
		expect(measuredAtHead(repo, later)).toBe(false);
	});
});

describe("a tag whose release was never published", () => {
	it("does not lower the bar: v3 is compared with v1, not the rejected v2", () => {
		const repo = mkdtempSync(join(tmpdir(), "eval-rejected-"));
		const git = (...args: string[]) => {
			const p = Bun.spawnSync(
				[
					"git",
					"-c",
					"user.name=t",
					"-c",
					"user.email=t@example.com",
					"-c",
					"commit.gpgsign=false",
					...args,
				],
				{ cwd: repo },
			);
			expect(p.exitCode).toBe(0);
		};
		git("init", "-q");
		mkdirSync(join(repo, "eval/releases"), { recursive: true });
		const dir = releases({
			"1.0.0": [1, 100],
			"2.0.0": [0.5, 100],
			"3.0.0": [0.75, 100],
		});
		for (const v of ["1.0.0", "2.0.0", "3.0.0"]) {
			writeFileSync(
				join(repo, `eval/releases/${v}.json`),
				readFileSync(join(dir, `${v}.json`)),
			);
			git("add", "-A");
			git("commit", "-qm", v);
			git("tag", `v${v}`);
		}
		const published = (v: string) =>
			releasePublished(repo, v, () =>
				v === "1.0.0"
					? { exitCode: 0, stderr: "" }
					: { exitCode: 1, stderr: "release not found\n" },
			);
		const r = checkRelease(dir, "3.0.0", undefined, undefined, undefined, () =>
			taggedFigures(repo, published),
		);
		expect(r).toMatchObject({ ok: false, note: "compared with 1.0.0" });
		expect(r.reasons.join()).toContain("pass rate fell from 100.0%");
	});

	it("is not assumed when gh cannot say", () => {
		const asked: string[] = [];
		expect(() =>
			releasePublished(".", "1.0.0", (tag) => {
				asked.push(tag);
				return { exitCode: 4, stderr: "HTTP 401: Bad credentials" };
			}),
		).toThrow("Bad credentials");
		expect(asked).toEqual(["v1.0.0"]);
	});
});

describe("figuresFor", () => {
	it("is the mean of the epics' means", () => {
		expect(figuresFor(all, suite, "abc")).toEqual({
			passRate: 1,
			tokens: 200,
		});
	});

	it("refuses one void in ten, or too few runs", () => {
		expect(() =>
			figuresFor([...all.slice(1), run("ACME-400", 9, true)], suite, "abc"),
		).toThrow("not counted");
		expect(() => figuresFor(all.slice(3), suite, "abc")).toThrow("2 run(s)");
	});

	it("does not count a run whose portia executable is not its recorded commit, clean", () => {
		const exe = (executable?: object): RunResult => ({
			...run("ACME-400", 9),
			tools: {
				portia: { sha: "abc123", ...(executable ? { executable } : {}) },
			},
		});
		const firstThree = (extra: RunResult[]) => [
			...all.filter((r) => !(r.arm === "portia" && r.epic === "ACME-400")),
			...three.filter((r) => r.epic === "ACME-400").slice(0, 2),
			...extra,
		];
		// Two good runs and one that cannot show its executable: two, not three, count.
		for (const bad of [
			exe(),
			exe({ sha: "def456" }),
			exe({ sha: "abc123", dirty: true }),
		])
			expect(() => figuresFor(firstThree([bad]), suite, "abc")).toThrow(
				"ACME-400 has 2 run(s)",
			);
		expect(
			figuresFor(firstThree([exe({ sha: "abc123" })]), suite, "abc"),
		).toEqual({ passRate: 1, tokens: 200 });
	});

	it("refuses an arm short of runs on an epic", () => {
		const short = all.filter(
			(r) => !(r.arm === "bernstein" && r.epic === "ACME-500" && r.n === 3),
		);
		expect(() => figuresFor(short, suite, "abc")).toThrow(
			"bernstein has 2 run(s) on ACME-500",
		);
	});
});

describe("voids", () => {
	it("mark the report not counted from one in ten", () => {
		const rs = [...three.slice(1), run("ACME-400", 9, true)];
		expect(markdown(aggregate(rs, "v1"))).toContain("Not counted");
		expect(markdown(aggregate(three, "v1"))).not.toContain("Not counted");
	});

	it("are filed again after a failed filing, and not after a filed one", async () => {
		const root = mkdtempSync(join(tmpdir(), "eval-file-"));
		const dir = resultsDir(root, "v1", "portia", "ACME-400");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "1.json"), JSON.stringify(run("ACME-400", 1)));
		const target = {
			root,
			suite: "v1",
			arm: "portia",
			epic: "ACME-400",
			n: 1,
		};
		let calls = 0;
		const exec = (exitCode: number) => async () => {
			calls++;
			return { exitCode, stdout: "https://x/1\n", stderr: "offline" };
		};
		voidRun({ ...target, reason: "crash" });
		await expect(fileIssueOnce(target, "o/r", exec(1))).rejects.toThrow(
			"offline",
		);
		voidRun({ ...target, reason: "crash" });
		expect(await fileIssueOnce(target, "o/r", exec(0))).toBe("https://x/1");
		voidRun({ ...target, reason: "crash, again" });
		expect(await fileIssueOnce(target, "o/r", exec(0))).toBeUndefined();
		expect(calls).toBe(2);
		expect(
			JSON.parse(readFileSync(join(dir, "1.json"), "utf8")).void,
		).toMatchObject({ reason: "crash, again", issue: "https://x/1" });
		expect(loadResults(root, "v1")).toHaveLength(1);
	});

	it("are filed once by two calls at the same time", async () => {
		const root = mkdtempSync(join(tmpdir(), "eval-race-"));
		const dir = resultsDir(root, "v1", "portia", "ACME-400");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "1.json"),
			JSON.stringify(run("ACME-400", 1, true)),
		);
		const target = {
			root,
			suite: "v1",
			arm: "portia",
			epic: "ACME-400",
			n: 1,
		};
		let calls = 0;
		const exec = async () => {
			calls++;
			await Bun.sleep(10);
			return { exitCode: 0, stdout: "https://x/1\n", stderr: "" };
		};
		const said: string[] = [];
		const log = (m: string) => said.push(m);
		const filed = await Promise.all([
			fileIssueOnce(target, "o/r", exec, log),
			fileIssueOnce(target, "o/r", exec, log),
		]);
		expect(said).toHaveLength(1);
		expect(said[0]).toContain("no issue filed: another call");
		expect(said[0]).toContain(join(dir, "1.json.lock"));
		expect(calls).toBe(1);
		expect(filed).toEqual(["https://x/1", undefined]);
		expect(readdirSync(dir)).toEqual(["1.json"]);
	});

	it("are not voided again while being filed, so the issue URL survives", async () => {
		const root = mkdtempSync(join(tmpdir(), "eval-held-"));
		const dir = resultsDir(root, "v1", "portia", "ACME-400");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "1.json"),
			JSON.stringify(run("ACME-400", 1, true)),
		);
		const target = {
			root,
			suite: "v1",
			arm: "portia",
			epic: "ACME-400",
			n: 1,
		};
		await fileIssueOnce(target, "o/r", async () => {
			expect(() => voidRun({ ...target, reason: "again" })).toThrow(
				"run is being updated, try again",
			);
			return { exitCode: 0, stdout: "https://x/1\n", stderr: "" };
		});
		expect(voidRun({ ...target, reason: "again" }).void?.issue).toBe(
			"https://x/1",
		);
		expect(readdirSync(dir)).toEqual(["1.json"]);
	});

	it("file an issue that says where the log is, without posting it", async () => {
		const artifacts = mkdtempSync(join(tmpdir(), "eval-log-"));
		writeFileSync(join(artifacts, "eval.log"), "the session was cut off\n");
		let sent: string[] = [];
		const url = await fileVoidIssue(
			{ ...run("ACME-400", 1, true), artifacts },
			"o/r",
			async (cmd) => {
				sent = cmd;
				return { exitCode: 0, stdout: "https://x/1\n", stderr: "" };
			},
		);
		expect(url).toBe("https://x/1");
		expect(sent.slice(0, 5)).toEqual([
			"gh",
			"issue",
			"create",
			"--repo",
			"o/r",
		]);
		const body = sent.at(-1);
		for (const part of [
			"Suite: v1",
			"Arm: portia",
			"Epic: ACME-400",
			"Run: 1",
			"crash",
			join(artifacts, "eval.log"),
			"by hand",
		])
			expect(body).toContain(part);
		expect(body).not.toContain("the session was cut off");
	});
});
