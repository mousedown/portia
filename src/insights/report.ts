import {
	CATCH_POINTS,
	CAUSES,
	type CatchPoint,
	type CauseTotal,
	PARK_KINDS,
	type ParkKind,
} from "../core/causes";
import { percent, type RunMetrics, runMetrics } from "../core/metrics";
import type { RippleGlobs } from "../core/ripple";
import type { Run } from "../core/runs";
import { DECIDING } from "../core/state";
import type { RunRow } from "../core/types";
import {
	type Classified,
	DEFAULT_RIPPLE_GLOBS,
	firstFailingStep,
	wastedAttempts,
} from "./classify";
import { type KindTotal, missesByKind, readMisses, repoOf } from "./misses";

export interface EpicGateFailure {
	step: string;
	/** Children landed on the integration branch when it failed: the changes it covers. */
	children: number;
}

/** A wave gate that failed: the wave it followed, and the same counts as an epic gate's. */
export interface WaveGateFailure extends EpicGateFailure {
	wave: number;
}

/** Where a gate failure in the detail happened: its run and its time. */
interface Located {
	run: string;
	at: string;
}

export interface Totals {
	runs: number;
	children: number;
	landed: number;
	firstPass: number;
	/** First-pass landings as a share of children, in percent. */
	firstPassRate: number;
	tokens: number;
	workMinutes: number;
	rework: RunMetrics["rework"];
	/** Rework as a share of all tokens and all minutes, in percent. */
	reworkShare: { tokens: number; minutes: number };
	epicGateFailures: number;
	waveGateFailures: number;
	/** Runs in which a wave gate ran at least once, so "caught none" is told from "never ran". */
	waveGateRuns: number;
	decisions: RunMetrics["decisions"];
	decisionsPerChild: number;
	answerRounds?: AnswerRounds;
	gateFailures: { step: string; count: number }[];
	caught: Record<CatchPoint, number>;
	epicGate: EpicGateFailure[];
	waveGate: WaveGateFailure[];
}

export interface Detail {
	runs: string[];
	attempts: (Classified & { answer?: string })[];
	epicGate: (EpicGateFailure & Located)[];
	waveGate: (WaveGateFailure & Located)[];
	/** Per run, each wave gate it ran; empty when none did. */
	waveGates: RunWaveGates[];
	/** Each run with answer rounds, per child, most rounds first. */
	answerRounds?: RunAnswerRounds[];
}

/** The parked cause split by what the park was on. */
export interface ParkTotal {
	on: ParkKind;
	count: number;
	tokens: number;
}

/** One wave gate a run ran: the wave it followed, the steps that ran, and whether it passed. */
export interface WaveGateRan {
	wave: number;
	steps: string[];
	ok: boolean;
}

/** Whether a run's wave gate ran at all, so "caught nothing" is told apart from "never ran". */
export interface RunWaveGates {
	run: string;
	ran: WaveGateRan[];
}

/** One run's answer rounds: each answer that let a parked child go on, per child. */
export interface RunAnswerRounds {
	run: string;
	rounds: number;
	/** Children with at least one round, most rounds first. */
	children: { child: string; rounds: number }[];
}

/**
 * Answer rounds over the runs: every answer a parked child went on with, whoever gave it.
 * `byRule` came from an earlier answer and `byDefault` from the worker's recommendation.
 */
export interface AnswerRounds {
	rounds: number;
	byRule: number;
	byDefault: number;
	/** Rounds answered by rule as a share of all rounds, in percent. */
	ruleShare: number;
	/** Rounds per child over every child of the runs. */
	perChild: number;
	/** The most rounds in one run, and for one child, so a run with many stands out. */
	mostInRun: number;
	mostForChild: number;
}

export interface Insights {
	totals: Totals;
	causes: CauseTotal[];
	parks: ParkTotal[];
	/** What got past the child review, by kind per repository; absent when none is recorded. */
	misses?: { repo: string; kinds: KindTotal[] }[];
	detail?: Detail;
}

function waveGatesRan(run: Run): RunWaveGates {
	const ran = run.rows.flatMap((r) =>
		r.stage === "wave-gate" && r.data?.wave !== undefined
			? [
					{
						wave: Number(r.data.wave),
						steps: (Array.isArray(r.data.steps) ? r.data.steps : []).map(
							(s: { name?: unknown }) => String(s?.name),
						),
						ok: r.status === "pass",
					},
				]
			: [],
	);
	return { run: run.key, ran };
}

function gateFailures(run: Run): {
	epic: (EpicGateFailure & Located)[];
	wave: (WaveGateFailure & Located)[];
} {
	const epic: (EpicGateFailure & Located)[] = [];
	const wave: (WaveGateFailure & Located)[] = [];
	const landed = new Set<string>();
	for (const r of run.rows) {
		if (r.stage === "landed") landed.add(r.child);
		else if (r.status !== "fail") continue;
		const failure = {
			step: firstFailingStep(r),
			children: landed.size,
			run: run.key,
			at: r.at,
		};
		if (r.stage === "epic") epic.push(failure);
		else if (r.stage === "wave-gate")
			wave.push({ ...failure, wave: Number(r.data?.wave) });
	}
	return { epic, wave };
}

/**
 * The answers a run's parked children went on with, one per answer round: a park answered
 * again before the child went on (a new answer replaces the earlier) is still one round,
 * counted as the answer that stood.
 */
function roundsOf(run: Run): RunRow[] {
	// Each child's last dispatch, result or land, by its place in the log: rows may share a time.
	const parkOf = new Map<string, number>();
	const rounds = new Map<string, RunRow>();
	run.rows.forEach((r, i) => {
		if (DECIDING.has(r.stage)) parkOf.set(r.child, i);
		else if (r.stage === "decision" && r.data?.kind === "parked")
			rounds.set(`${r.child}\u0000${parkOf.get(r.child) ?? -1}`, r);
	});
	return [...rounds.values()];
}

/** Each run's answer rounds per child, for runs with any, most rounds first. */
export function runAnswerRounds(runs: Run[]): RunAnswerRounds[] {
	return runs
		.flatMap((run) => {
			const counts = new Map<string, number>();
			for (const r of roundsOf(run))
				counts.set(r.child, (counts.get(r.child) ?? 0) + 1);
			const children = [...counts]
				.map(([child, rounds]) => ({ child, rounds }))
				.sort((a, b) => b.rounds - a.rounds || a.child.localeCompare(b.child));
			const rounds = children.reduce((s, c) => s + c.rounds, 0);
			return rounds ? [{ run: run.key, rounds, children }] : [];
		})
		.sort((a, b) => b.rounds - a.rounds || a.run.localeCompare(b.run));
}

/** Answer rounds over `runs` of `children` children in all; undefined when there were none. */
export function answerRounds(
	runs: Run[],
	children: number,
): AnswerRounds | undefined {
	const per = runAnswerRounds(runs);
	const rounds = per.reduce((s, r) => s + r.rounds, 0);
	if (!rounds) return undefined;
	const all = runs.flatMap(roundsOf);
	const byRule = all.filter((r) => r.data?.by === "rule").length;
	return {
		rounds,
		byRule,
		byDefault: all.filter((r) => r.data?.by === "default").length,
		ruleShare: percent(byRule, rounds),
		perChild: children ? Math.round((rounds / children) * 100) / 100 : 0,
		mostInRun: per[0]?.rounds ?? 0,
		mostForChild: Math.max(
			...per.flatMap((r) => r.children.map((c) => c.rounds)),
		),
	};
}

const causeId = (w: Classified) =>
	`${w.cause.kind}\u0000${"step" in w.cause ? w.cause.step : ""}`;

function rankCauses(wasted: Classified[]): CauseTotal[] {
	const by = new Map<string, CauseTotal & { seen: Set<string> }>();
	for (const w of wasted) {
		const id = causeId(w);
		const t = by.get(id) ?? {
			kind: w.cause.kind,
			...("step" in w.cause ? { step: w.cause.step } : {}),
			count: 0,
			tokens: 0,
			minutes: 0,
			runs: 0,
			seen: new Set<string>(),
		};
		t.count++;
		t.tokens += w.tokens;
		t.minutes = Math.round((t.minutes + w.minutes) * 10) / 10;
		t.seen.add(w.run);
		by.set(id, t);
	}
	return [...by.values()]
		.map(({ seen, ...t }) => ({ ...t, runs: seen.size }))
		.sort(
			(a, b) =>
				b.tokens - a.tokens ||
				b.minutes - a.minutes ||
				b.count - a.count ||
				CAUSES.indexOf(a.kind) - CAUSES.indexOf(b.kind) ||
				(a.step ?? "").localeCompare(b.step ?? ""),
		);
}

function parkTotals(wasted: Classified[]): ParkTotal[] {
	return PARK_KINDS.map((on) => {
		const mine = wasted.filter(
			(w) => w.cause.kind === "parked" && w.cause.on === on,
		);
		return {
			on,
			count: mine.length,
			tokens: mine.reduce((s, w) => s + w.tokens, 0),
		};
	});
}

/** Totals equal to `runMetrics` summed over `runs`, and every wasted attempt ranked by cause. */
export function insights(
	runs: Run[],
	detailed = false,
	globs: RippleGlobs = DEFAULT_RIPPLE_GLOBS,
): Insights {
	const metrics = runs.map((r) => runMetrics(r.plan.children, r.rows));
	const sum = (f: (m: RunMetrics) => number) =>
		metrics.reduce((s, m) => s + f(m), 0);
	const wasted = runs.flatMap((r) => wastedAttempts(r, globs));
	const gates = runs.map(gateFailures);
	const epic = gates.flatMap((g) => g.epic);
	const wave = gates.flatMap((g) => g.wave);
	const waveGates = runs.map(waveGatesRan);
	const children = runs.reduce((s, r) => s + r.plan.children.length, 0);
	const answers = answerRounds(runs, children);
	const tokens = sum((m) => m.tokens);
	const workMinutes = Math.round(sum((m) => m.workMinutes) * 10) / 10;
	const rework = {
		tokens: sum((m) => m.rework.tokens),
		minutes: Math.round(sum((m) => m.rework.minutes) * 10) / 10,
		retries: sum((m) => m.rework.retries),
		failedLands: sum((m) => m.rework.failedLands),
	};
	const decisions = {
		signoffs: sum((m) => m.decisions.signoffs),
		parks: sum((m) => m.decisions.parks),
		scripted: sum((m) => m.decisions.scripted),
	};
	const steps = new Map<string, number>();
	for (const m of metrics)
		for (const f of m.gateFailures)
			steps.set(f.step, (steps.get(f.step) ?? 0) + f.count);
	const caught = Object.fromEntries(CATCH_POINTS.map((p) => [p, 0])) as Record<
		CatchPoint,
		number
	>;
	const failures = new Map<string, CatchPoint>();
	for (const w of wasted)
		failures.set(`${w.run}\u0000${w.child}\u0000${w.source}`, w.caught);
	for (const p of failures.values()) caught[p]++;
	caught["wave-gate"] += wave.length;
	caught["epic-gate"] += epic.length;
	const totals: Totals = {
		runs: runs.length,
		children,
		landed: sum((m) => m.landed),
		firstPass: sum((m) => m.firstPass),
		firstPassRate: percent(
			sum((m) => m.firstPass),
			children,
		),
		tokens,
		workMinutes,
		rework,
		reworkShare: {
			tokens: percent(rework.tokens, tokens),
			minutes: percent(rework.minutes, workMinutes),
		},
		epicGateFailures: epic.length,
		waveGateFailures: wave.length,
		waveGateRuns: waveGates.filter((g) => g.ran.length).length,
		decisions,
		decisionsPerChild: children
			? Math.round(((decisions.signoffs + decisions.parks) / children) * 100) /
				100
			: 0,
		...(answers ? { answerRounds: answers } : {}),
		gateFailures: [...steps]
			.map(([step, count]) => ({ step, count }))
			.sort((a, b) => b.count - a.count || a.step.localeCompare(b.step)),
		caught,
		epicGate: epic.map(({ step, children }) => ({ step, children })),
		waveGate: wave.map(({ wave, step, children }) => ({
			wave,
			step,
			children,
		})),
	};
	const recorded = runs.flatMap((r) => {
		const found = readMisses(r.dir);
		const repo = repoOf(r.dir);
		return repo && found.length ? [{ run: r.key, repo, misses: found }] : [];
	});
	const misses = [...missesByKind(recorded)].map(([repo, kinds]) => ({
		repo,
		kinds,
	}));
	return {
		totals,
		causes: rankCauses(wasted),
		parks: parkTotals(wasted),
		...(misses.length ? { misses } : {}),
		...(detailed
			? {
					detail: {
						runs: runs.map((r) => r.key),
						attempts: wasted,
						epicGate: epic,
						waveGate: wave,
						waveGates,
						...(answers ? { answerRounds: runAnswerRounds(runs) } : {}),
					},
				}
			: {}),
	};
}

const LABEL: Record<CauseTotal["kind"], string> = {
	"child-gate": "gate failed on the child's head",
	"exit-gate-rebased": "exit gate failed on the rebased head (R6)",
	"rebase-conflict": "rebase conflict onto the integration branch",
	ci: "CI failed or timed out on the child PR",
	"changed-after-gate": "changed after its gate",
	parked: "parked",
	infra: "infra (not the child's fault; not rework)",
	unknown: "unknown",
};

const n = (v: number) => v.toLocaleString("en-GB");

/** The report as text, for a person at a terminal. */
export function renderInsights(r: Insights): string {
	const t = r.totals;
	const lines = [
		`Runs ${t.runs} · children ${t.children} · landed ${t.landed} · first pass ${t.firstPass} (${t.firstPassRate}%)`,
		`Tokens ${n(t.tokens)} · rework ${n(t.rework.tokens)} (${t.reworkShare.tokens}%)`,
		`Minutes ${t.workMinutes} · rework ${t.rework.minutes} (${t.reworkShare.minutes}%)`,
		`Retries ${t.rework.retries} · failed lands ${t.rework.failedLands} · wave-gate failures ${t.waveGateFailures} · epic-gate failures ${t.epicGateFailures} · decisions per child ${t.decisionsPerChild}`,
		"",
		"Causes, by tokens lost",
	];
	if (!r.causes.length) lines.push("  none");
	for (const c of r.causes)
		lines.push(
			`  ${LABEL[c.kind]}${c.step ? `: ${c.step}` : ""} — ${c.count} attempt(s), ${n(c.tokens)} tokens, ${c.minutes} min, ${c.runs} run(s)`,
		);
	const counted = r.causes.filter((c) => c.kind !== "infra");
	lines.push(
		`  rework counted: ${n(counted.reduce((s, c) => s + c.tokens, 0))} tokens`,
	);
	const parks = r.parks.filter((p) => p.count > 0);
	if (parks.length) {
		lines.push("", "Parked, by what it was on");
		for (const p of parks)
			lines.push(`  ${p.on} — ${p.count} attempt(s), ${n(p.tokens)} tokens`);
	}
	const a = t.answerRounds;
	if (a)
		lines.push(
			"",
			"Answer rounds",
			`  ${a.rounds} round(s) · ${a.perChild} per child · most in one run ${a.mostInRun} · most for one child ${a.mostForChild}`,
			`  answered by rule ${a.byRule} (${a.ruleShare}%) · by default ${a.byDefault}`,
		);
	for (const run of r.detail?.answerRounds ?? [])
		lines.push(
			`  ${run.run} — ${run.rounds} round(s): ${run.children.map((c) => `${c.child} ${c.rounds}`).join(", ")}`,
		);
	lines.push(
		"",
		"Wave gate",
		`  ran in ${t.waveGateRuns} of ${t.runs} run(s)`,
		...t.waveGate.map(
			(w) =>
				`  wave ${w.wave} failed at ${w.step}, covering ${w.children} child(ren)`,
		),
	);
	lines.push("", "Epic gate");
	if (!t.epicGate.length) lines.push("  no failures");
	for (const e of t.epicGate)
		lines.push(`  failed at ${e.step}, covering ${e.children} child(ren)`);
	for (const m of r.misses ?? []) {
		lines.push("", `Missed by the child review: ${m.repo}`);
		for (const k of m.kinds)
			lines.push(`  ${k.kind} — ${k.count} miss(es), ${k.epics} epic(s)`);
	}
	lines.push(
		"",
		"Where caught",
		...Object.entries(t.caught).map(([p, v]) => `  ${p}: ${v}`),
	);
	if (r.detail) {
		lines.push("", "Wasted attempts");
		for (const a of r.detail.attempts) {
			const c = a.cause;
			const what =
				c.kind === "parked"
					? `parked on ${c.on}, ${c.resolution ?? "unresolved"}${a.answer ? `: ${a.answer}` : ""}`
					: c.kind === "unknown"
						? `unknown (rows ${c.rows.join(", ")})`
						: `${c.kind}${"step" in c ? `: ${c.step}` : ""}${"outcome" in c ? ` (${c.outcome})` : ""}`;
			lines.push(
				`  ${a.run} ${a.child} attempt ${a.attempt}: ${what} — ${n(a.tokens)} tokens, ${a.minutes} min`,
			);
		}
		for (const g of r.detail.waveGates)
			lines.push(
				g.ran.length
					? `  ${g.run} wave gates: ${g.ran.map((w) => `wave ${w.wave} ${w.ok ? "passed" : "failed"} (${w.steps.join(", ") || "no steps"})`).join("; ")}`
					: `  ${g.run} wave gates: none ran`,
			);
		for (const w of r.detail.waveGate)
			lines.push(
				`  ${w.run} wave ${w.wave} gate failed at ${w.step}, ${w.at} (${w.children} child(ren))`,
			);
		for (const e of r.detail.epicGate)
			lines.push(
				`  ${e.run} epic gate failed at ${e.step}, ${e.at} (${e.children} child(ren))`,
			);
	}
	return lines.join("\n");
}
