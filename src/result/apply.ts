import { basename } from "node:path";
import picomatch from "picomatch";
import { integrationBranch } from "../core/branches";
import type { Profile } from "../core/config";
import { type Exec, must } from "../core/exec";
import { appendRow, readRows } from "../core/runlog";
import type { Ripple, RunRow, SpecClaim } from "../core/types";
import { PARK_REPEATS, parkRepeats } from "../drive/steps";
import { readEnv } from "../env/env";
import { withLock } from "../gate/lock";
import type { Tracker } from "../plan/tracker";
import {
	type Asked,
	answerByRule,
	answerText,
	knownAnswers,
	quoted,
	type RuleAnswer,
	recommendedAnswers,
} from "../questions/earlier";
import type { ParseOutcome } from "./parse";
import {
	describeBlockers,
	namesSibling,
	type Sibling,
	splitOutside,
} from "./ripples";

export interface ApplyCtx {
	exec: Exec;
	profile: Pick<
		Profile,
		"branchPrefix" | "ripple" | "sensitiveGlobs" | "questions"
	>;
	dir: string;
	parent: string;
	tracker: Pick<Tracker, "comment">;
	touches: string[];
	/** The acceptance specs of the scenarios this child owns: the only ones it may claim cannot pass. */
	owned?: { id: string; path: string }[];
	/** The other children in this child's wave; a file in their touches is never a ripple. */
	siblings?: Sibling[];
	attempt: number;
	requestedModel: string;
	tokens?: number;
	decideTouches?: (outside: string[]) => Promise<"accept" | "park">;
	/** Called once a park is recorded, to tell the person. */
	onPark?: (park: { question: string; attempt: number }) => Promise<unknown>;
}
export interface Applied {
	status: "done" | "parked" | "failed";
	duplicate: boolean;
	outside: string[];
	message: string;
}

/** The result already recorded for this attempt, as a duplicate (S2). */
function applied(ctx: ApplyCtx, key: string): Applied | undefined {
	const prior = readRows(ctx.dir).rows.find(
		(r) => r.child === key && r.stage === "result" && r.attempt === ctx.attempt,
	);
	return prior
		? {
				status: prior.status as Applied["status"],
				duplicate: true,
				outside: [],
				message: "this attempt was already applied (S2)",
			}
		: undefined;
}

const bare = (p: string) => p.trim().replace(/^\.\//, "");

/**
 * The scenario whose spec a claim names, when the child owns it: the claim's path is the
 * spec's, or ends with it (a path from the repo root for a spec under the package).
 */
export function claimedScenario(
	claim: SpecClaim,
	owned: { id: string; path: string }[],
): { id: string; path: string } | undefined {
	const p = bare(claim.path);
	return owned.find(
		(o) => p === bare(o.path) || p.endsWith(`/${bare(o.path)}`),
	);
}

/**
 * Records a worker's outcome once per attempt. The slow checks run first; the re-check
 * and the row are taken under a per-child lock, so concurrent reconcilers (`worker wait`,
 * `resume`, `dispatch`) never record one attempt twice.
 */
export async function applyOutcome(
	outcome: ParseOutcome,
	key: string,
	ctx: ApplyCtx,
): Promise<Applied> {
	const early = applied(ctx, key);
	if (early) return early;

	let status: Applied["status"];
	let message: string;
	let outside: string[] = [];
	let ripples: Ripple[] = [];
	let touchesMatched: boolean | undefined;
	let head: string | undefined;
	let spec: (SpecClaim & { scenario: string }) | undefined;
	let suggested: { options?: string[]; recommended?: number } = {};
	let asked: Asked[] = [];
	if (!outcome.ok) {
		status = "failed";
		message = outcome.error;
	} else {
		const r = outcome.result;
		status = r.status;
		message =
			r.question ??
			r.reason ??
			`done; evidence for ${Object.keys(r.evidence).join(", ")}`;
		// A spec that cannot pass is a question about the spec, whether the worker parked or
		// failed on it: parked, for the spine to amend. Only a spec of its own scenarios counts.
		const owns = r.spec && claimedScenario(r.spec, ctx.owned ?? []);
		if (r.spec && owns) {
			spec = { ...r.spec, path: owns.path, scenario: owns.id };
			status = "parked";
			message = `its acceptance spec ${owns.path} (${owns.id}) cannot pass as written: ${r.spec.assertion}${r.question ? `\n\n${r.question}` : ""}`;
		} else if (r.spec && !r.question && !r.reason)
			message = `it names ${r.spec.path} as a spec that cannot pass, which is not an acceptance spec of its own scenarios: ${r.spec.assertion}`;
		const env = readEnv(ctx.dir, key);
		head = (
			await must(ctx.exec, "git", ["rev-parse", "HEAD"], { cwd: env.worktree })
		).trim();
		const changed = (
			await must(
				ctx.exec,
				"git",
				[
					"diff",
					"--name-only",
					`origin/${integrationBranch(ctx.profile, ctx.parent)}...HEAD`,
				],
				{ cwd: env.worktree },
			)
		)
			.split("\n")
			.filter(Boolean);
		const inTouches = picomatch(ctx.touches, { dot: true });
		outside = changed.filter((f) => !inTouches(f));
		touchesMatched = outside.length === 0;
		if (status === "done" && !head.startsWith(r.head)) {
			status = "failed";
			message = `the result's head ${r.head} is not the worktree HEAD ${head.slice(0, 12)}`;
		} else if (status === "done" && outside.length) {
			const split = splitOutside(outside, ctx.profile, ctx.siblings ?? []);
			const collides = split.blockers.some((b) => b.sibling);
			const blocked =
				split.blockers.length > 0 &&
				(collides ||
					((await ctx.decideTouches?.(split.blockers.map((b) => b.file))) ??
						"park") === "park");
			if (blocked) {
				status = "parked";
				message = `touched files outside its Touches: ${describeBlockers(split.blockers)}`;
			} else ripples = split.ripples;
		}
		// Suggestions answer the worker's own question, not one the run put in its place.
		if (status === "parked" && r.options && message === r.question)
			suggested = { options: r.options, recommended: r.recommended };
		if (status === "parked" && r.question && message === r.question)
			asked = r.questions ?? [
				{
					question: r.question,
					...suggested,
					...(r.safeDefault ? { safeDefault: r.safeDefault } : {}),
				},
			];
	}
	// A park naming a sibling waits on that sibling's landing, which drive settles itself:
	// neither an earlier answer nor a default may move the child past it.
	const own = [
		message,
		...asked.flatMap((a) => [a.question, ...(a.options ?? [])]),
	].every((text) => siblingFree(text, key, ctx.siblings))
		? asked
		: [];
	const rows = own.length ? readRows(ctx.dir).rows : [];
	// The same park again and again on one head: an earlier answer did not move it, so the person decides.
	const repeated =
		own.length &&
		parkRepeats(
			[
				...rows,
				{
					at: new Date().toISOString(),
					child: key,
					attempt: ctx.attempt,
					stage: "result",
					status: "parked",
					data: { message, head },
				} satisfies RunRow,
			],
			key,
		).length >= PARK_REPEATS;
	const ruled =
		own.length && !repeated
			? answerByRule(own, knownAnswers(ctx.dir, { rows, except: key }), {
					rows,
					child: key,
					run: basename(ctx.dir),
				})
			: undefined;
	const defaultAt = defaultDeadline(own, ctx.profile.questions);
	const dup = await withLock(
		ctx.dir,
		async () => {
			const prior = applied(ctx, key);
			if (prior) return prior;
			appendRow(ctx.dir, {
				child: key,
				attempt: ctx.attempt,
				stage: "result",
				status,
				tokens: ctx.tokens,
				touchesMatched,
				...(ripples.length ? { ripples } : {}),
				model: { requested: ctx.requestedModel },
				data: {
					message,
					outside,
					evidence: outcome.ok ? outcome.result.evidence : undefined,
					head,
					...(spec ? { spec } : {}),
					...suggested,
					...(asked.length ? { questions: asked } : {}),
					...(defaultAt && !ruled ? { defaultAt } : {}),
				},
			});
			if (ruled) recordRuled(ctx, key, message, ruled);
			return undefined;
		},
		{ name: `apply-${key}.lock`, pollMs: 200, timeoutMs: 60_000 },
	);
	if (dup) return dup;
	if (status === "parked" && !ruled)
		await ctx.onPark?.({ question: message, attempt: ctx.attempt });
	const settled = ruled
		? `\n\nAnswered from earlier answers: ${ruled.map((a) => `${a.question} ${a.answer} (${a.source.run})`).join("; ")}`
		: "";
	// The row is the record; a tracker outage must not undo it or stop the caller's loop.
	await ctx.tracker
		.comment(key, `Attempt ${ctx.attempt}: ${status}.\n\n${message}${settled}`)
		.catch((e: unknown) =>
			console.error(
				`${key}: tracker comment not posted: ${(e as Error).message}`,
			),
		);
	return { status, duplicate: false, outside, message };
}

/** Whether a park's text names no other child of the wave, by key or by a path it owns. */
const siblingFree = (text: string, key: string, siblings: Sibling[] = []) =>
	!siblings.some((s) => s.key !== key && namesSibling(text, s));

/**
 * When an unanswered park takes the worker's recommendations: `defaultAfterMinutes` from
 * now, when the profile sets it and every question has a recommendation a default may take.
 */
function defaultDeadline(
	asked: Asked[],
	questions: Profile["questions"],
): string | undefined {
	const minutes = questions?.defaultAfterMinutes;
	if (!minutes || !recommendedAnswers(asked)) return undefined;
	return new Date(Date.now() + minutes * 60_000).toISOString();
}

/** Records a park settled from earlier answers: a decision by rule, quoting each source. */
function recordRuled(
	ctx: ApplyCtx,
	key: string,
	why: string,
	ruled: RuleAnswer[],
): void {
	appendRow(ctx.dir, {
		child: key,
		attempt: ctx.attempt,
		stage: "decision",
		status: "answer",
		data: {
			kind: "parked",
			by: "rule",
			answer: answerText(ruled),
			why,
			sources: quoted(ruled),
		},
	});
}
