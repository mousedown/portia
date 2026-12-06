// The release gate: Portia's figures on the suite, one file per release in eval/releases/,
// each checked against the release before it.
//   bun src/release.ts record <suite.json> --version X.Y.Z --sha <portia commit>   (from eval/, after the runs)
//   bun src/release.ts check --version X.Y.Z                                      (in the release workflow)
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { mean } from "./metrics/time";
import { counted, loadResults, voidShare } from "./report";
import { ARMS } from "./run";
import { type LoadedSuite, loadSuite } from "./suite";
import type { RunResult } from "./types";

export interface EvalFigures {
	/** Share of scenarios passed, 0 to 1. */
	passRate: number;
	/** Mean tokens per run. */
	tokens: number;
}

export interface ReleaseFigures extends EvalFigures {
	version: string;
	suite: string;
	/** The Portia commit the runs were on. */
	sha: string;
}

export const TOKEN_MARGIN = 0.1;
export const MIN_RUNS = 3;

const isMargin = (x: number) => Number.isFinite(x) && x >= 0;

export function releaseCheck(
	last: EvalFigures,
	current: EvalFigures,
	margin: { tokens?: number } = {},
): { ok: boolean; reasons: string[] } {
	const reasons: string[] = [];
	const allowed = margin.tokens ?? TOKEN_MARGIN;
	if (!isMargin(allowed))
		return {
			ok: false,
			reasons: [`the token margin is no number of 0 or more: ${allowed}`],
		};
	const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
	// A mean of the same fractions in another order may differ in its last bits.
	if (current.passRate < last.passRate - 1e-9)
		reasons.push(
			`pass rate fell from ${pct(last.passRate)} to ${pct(current.passRate)}`,
		);
	if (current.tokens > last.tokens * (1 + allowed))
		reasons.push(
			`tokens per run rose from ${Math.round(last.tokens)} to ${Math.round(current.tokens)}, more than ${pct(allowed)}`,
		);
	return { ok: !reasons.length, reasons };
}

/**
 * Whether the `portia` a run's sessions called was built from the commit the run records:
 * its own checkout at that sha, with no changes. A run that cannot show it (an installed
 * copy that differs from the checkout, or no record of the executable) measured something
 * else, so it is not counted.
 */
export function ranRecordedPortia(r: RunResult): boolean {
	const p = r.tools?.portia;
	const exe = p?.executable;
	return !!p?.sha && !!exe?.sha && exe.sha === p.sha && !exe.dirty;
}

/**
 * Portia's figures on one commit: the mean over the suite's epics of each epic's mean, so
 * extra repeats of one epic do not weigh it more. Refused while too many of that commit's
 * runs are void, or any arm that spends tokens has too few on an epic. A run whose
 * executable is not its recorded commit is not counted (`ranRecordedPortia`).
 */
export function figuresFor(
	results: RunResult[],
	suite: LoadedSuite,
	sha: string,
): EvalFigures {
	const mine = results.filter(
		(r) =>
			r.arm === "portia" &&
			r.tools?.portia?.sha?.startsWith(sha) &&
			!r.tools.portia.dirty &&
			ranRecordedPortia(r),
	);
	const voids = voidShare(mine);
	if (!voids.ok)
		throw new Error(
			`not counted: ${voids.voided} of ${voids.runs} runs on ${sha} are void, and under one in ten may be`,
		);
	const epics = suite.repos.flatMap((r) => r.epics);
	const perEpic = epics.map((e) => {
		const runs = counted(mine).filter((r) => r.epic === e.key);
		if (runs.length < MIN_RUNS)
			throw new Error(
				`${e.key} has ${runs.length} run(s) on ${sha}; ${MIN_RUNS} are needed`,
			);
		return {
			passRate: mean(runs.map((r) => r.scores.correctness.passRate)),
			tokens: mean(runs.map((r) => r.scores.cost.tokens)),
		};
	});
	for (const arm of Object.values(ARMS)) {
		if (arm.free || arm.name === "portia") continue;
		for (const e of epics) {
			const n = counted(results).filter(
				(r) => r.arm === arm.name && r.epic === e.key,
			).length;
			if (n < MIN_RUNS)
				throw new Error(
					`${arm.name} has ${n} run(s) on ${e.key}; ${MIN_RUNS} are needed`,
				);
		}
	}
	return {
		passRate: mean(perEpic.map((e) => e.passRate)),
		tokens: mean(perEpic.map((e) => e.tokens)),
	};
}

/**
 * Whether `repo`'s HEAD is the code measured at `sha`: it descends from that commit, and
 * nothing but the release figures has changed since.
 */
export function measuredAtHead(repo: string, sha: string): boolean {
	const git = (...args: string[]) =>
		Bun.spawnSync(["git", ...args], { cwd: repo }).exitCode === 0;
	return (
		git("merge-base", "--is-ancestor", sha, "HEAD") &&
		git("diff", "--quiet", sha, "HEAD", "--", ".", ":(exclude)eval/releases")
	);
}

/** Whether any commit on any ref of `repo` holds release figures. */
export function figuresEverRecorded(repo: string): boolean {
	const p = Bun.spawnSync(
		["git", "log", "--all", "-1", "--format=%H", "--", "eval/releases/*.json"],
		{ cwd: repo },
	);
	if (p.exitCode)
		throw new Error(`could not look for release figures: ${p.stderr}`);
	return !!p.stdout.toString().trim();
}

/** The versions with a release tag that `repo`'s HEAD descends from. */
export function releasedVersions(repo: string): string[] {
	const p = Bun.spawnSync(["git", "tag", "--list", "v*", "--merged", "HEAD"], {
		cwd: repo,
	});
	if (p.exitCode) throw new Error(`could not list release tags: ${p.stderr}`);
	return p.stdout
		.toString()
		.split("\n")
		.filter(Boolean)
		.map((tag) => tag.slice(1));
}

type ViewRelease = (
	tag: string,
	repo: string,
) => { exitCode: number; stderr: string };

const ghReleaseView: ViewRelease = (tag, repo) => {
	const p = Bun.spawnSync(["gh", "release", "view", tag, "--json", "tagName"], {
		cwd: repo,
	});
	return { exitCode: p.exitCode, stderr: p.stderr.toString() };
};

/**
 * Whether `version`'s tag has a GitHub release: a tag whose release check failed has none.
 * Throws when `gh` fails for any other reason, as skipping a release would lower the bar.
 */
export function releasePublished(
	repo: string,
	version: string,
	view: ViewRelease = ghReleaseView,
): boolean {
	const r = view(`v${version}`, repo);
	if (!r.exitCode) return true;
	if (r.stderr.includes("release not found")) return false;
	throw new Error(`could not look for the release of v${version}: ${r.stderr}`);
}

/**
 * Each version `releasedVersions` lists and `published` accepts, with its figures file as
 * its tag holds it.
 */
export function taggedFigures(
	repo: string,
	published: (version: string) => boolean = () => true,
): { version: string; text?: string }[] {
	return releasedVersions(repo)
		.filter(published)
		.map((version) => {
			const p = Bun.spawnSync(
				["git", "show", `v${version}:eval/releases/${version}.json`],
				{ cwd: repo },
			);
			return p.exitCode ? { version } : { version, text: p.stdout.toString() };
		});
}

/** The figures in `text`, or what is wrong with them, naming where it was read from. */
function parseFigures(text: string, from: string): ReleaseFigures | string {
	let f: Record<string, unknown>;
	try {
		f = JSON.parse(text);
	} catch (e) {
		return `${from} does not parse: ${(e as Error).message}`;
	}
	for (const field of ["version", "sha", "suite"])
		if (typeof f?.[field] !== "string") return `${from}: ${field} is no string`;
	for (const field of ["passRate", "tokens"])
		if (!Number.isFinite(f[field])) return `${from}: ${field} is no number`;
	const { passRate, tokens } = f as { passRate: number; tokens: number };
	if (passRate < 0 || passRate > 1)
		return `${from}: passRate is ${passRate}, outside 0 to 1`;
	if (tokens < 0) return `${from}: tokens is ${tokens}, below 0`;
	return f as unknown as ReleaseFigures;
}

/**
 * Whether `version` may be released, from the figures in `dir`; any file there that is
 * not complete figures fails it. Before any release has figures there is nothing to hold
 * it to; after that, a release without its own fails. With `everRecorded`, an empty `dir`
 * fails when figures were recorded elsewhere. Each file must be named for its version
 * (`<version>.json`), the path a later release's check reads from this one's tag, so figures
 * filed under another name fail. With `measured`, so does a release whose
 * figures are not of the code being released. With `tagged`, the earlier releases and
 * their figures are the ones it lists, not those in `dir`.
 */
export function checkRelease(
	dir: string,
	version: string,
	margin?: { tokens?: number },
	measured?: (sha: string) => boolean,
	everRecorded?: () => boolean,
	tagged?: () => { version: string; text?: string }[],
): { ok: boolean; reasons: string[]; note?: string } {
	const read = existsSync(dir)
		? readdirSync(dir)
				.filter((f) => f.endsWith(".json"))
				.map((f) => {
					const file = join(dir, f);
					const figures = parseFigures(readFileSync(file, "utf8"), file);
					// A later check reads <version>.json from this release's tag, and finds no other name.
					return typeof figures === "string" || f === `${figures.version}.json`
						? figures
						: `${file} holds the figures for ${figures.version}, but later checks read them from ${figures.version}.json: rename it`;
				})
		: [];
	const bad = read.filter((f) => typeof f === "string");
	if (bad.length) return { ok: false, reasons: bad };
	const all = read.filter((f) => typeof f !== "string");
	if (!all.length && everRecorded?.())
		return {
			ok: false,
			reasons: [
				`release figures have been recorded, but are missing from this checkout: ${dir} holds none`,
			],
		};
	const current = all.find((f) => f.version === version);
	if (!current)
		return all.length
			? {
					ok: false,
					reasons: [
						`no eval figures for ${version}: run the suite on it and record them`,
					],
				}
			: {
					ok: true,
					reasons: [],
					note: `no release has eval figures yet. After the runs in eval/README.md ("First baseline"), record them from eval/ with: bun src/release.ts record suites/v1/suite.json --version ${version} --sha <portia commit>`,
				};
	if (measured && !measured(current.sha))
		return {
			ok: false,
			reasons: [
				`the figures for ${version} are of ${current.sha}, not of this code: only eval/releases may change after the measured commit`,
			],
		};
	const before = (v: string) => Bun.semver.order(v, version) < 0;
	// A tag's own copy: the one in `dir` may have been edited since.
	const published = tagged?.().flatMap((t) => {
		if (t.text === undefined || !before(t.version)) return [];
		const f = parseFigures(
			t.text,
			`v${t.version}:eval/releases/${t.version}.json`,
		);
		return [typeof f === "string" ? f : { ...f, version: t.version }];
	});
	const broken = published?.filter((f) => typeof f === "string");
	if (broken?.length) return { ok: false, reasons: broken };
	const earlier = (
		published?.filter((f) => typeof f !== "string") ??
		all.filter((f) => before(f.version))
	).sort((a, b) => Bun.semver.order(b.version, a.version));
	// Another suite's figures measure something else.
	const last = earlier.find((f) => f.suite === current.suite);
	if (!last)
		return {
			ok: true,
			reasons: [],
			note: `no earlier release has figures for suite ${current.suite}`,
		};
	return {
		...releaseCheck(last, current, margin),
		note: `compared with ${last.version}`,
	};
}

if (import.meta.main) {
	const [cmd, ...rest] = process.argv.slice(2);
	const flag = (name: string) => {
		const i = rest.indexOf(name);
		return i >= 0 ? rest[i + 1] : undefined;
	};
	const dir = join(import.meta.dir, "../releases");
	const version = flag("--version");
	const file = rest[0];
	const sha = flag("--sha");
	const usage =
		"usage: release.ts record <suite.json> --version V --sha S | release.ts check --version V [--token-margin 0.1]";
	if (cmd === "check" && version) {
		let margin: { tokens: number } | undefined;
		if (rest.includes("--token-margin")) {
			const given = flag("--token-margin");
			// Number("") is 0, so a blank value is told apart first.
			const tokens = given?.trim() ? Number(given) : Number.NaN;
			if (!isMargin(tokens)) {
				console.error(`${usage}\nbad --token-margin: ${given ?? "(no value)"}`);
				process.exit(1);
			}
			margin = { tokens };
		}
		const repo = join(import.meta.dir, "../..");
		const r = checkRelease(
			dir,
			version,
			margin,
			(measured) => measuredAtHead(repo, measured),
			() => figuresEverRecorded(repo),
			() => taggedFigures(repo, (v) => releasePublished(repo, v)),
		);
		if (r.note) console.log(r.note);
		for (const reason of r.reasons) console.error(reason);
		process.exit(r.ok ? 0 : 1);
	} else if (cmd === "record" && file && version && sha) {
		const suite = loadSuite(file);
		const figures: ReleaseFigures = {
			version,
			suite: suite.version,
			sha,
			...figuresFor(loadResults(process.cwd(), suite.version), suite, sha),
		};
		mkdirSync(dir, { recursive: true });
		const out = join(dir, `${version}.json`);
		writeFileSync(out, `${JSON.stringify(figures, null, "\t")}\n`);
		console.log(out);
	} else {
		console.error(usage);
		process.exit(1);
	}
}
