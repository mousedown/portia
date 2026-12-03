import { join } from "node:path";
import { evalAnswerCommand } from "../cli/commands/eval-answer";
import { waitOf } from "../core/park";
import { underAnswersLock } from "../core/park-answer";
import { PLAN_FILE } from "../core/plan-snapshot";
import { runPath } from "../core/rundir";
import { appendRow, readRows } from "../core/runlog";
import type { RunRow } from "../core/types";
import { answerText, askedIn, recommendedAnswers } from "../questions/earlier";
import { type Called, call, reasonOf } from "./steps";
import type { Stop } from "./types";

/**
 * A scripted answer from PORTIA_EVAL_ANSWERS, applied through `portia eval-answer`, which
 * records it as the person's would be: `none` when the script is unset or has no answer
 * here (the stop stands), `no` when it answers no.
 */
export type Scripted =
	| { answered: "yes"; detail: string }
	| { answered: "none" }
	| { answered: "no"; reason: string };

function scripted(c: Called, detail: string): Scripted {
	if (c.code === 10) return { answered: "none" };
	if (c.code === 0) return { answered: "yes", detail };
	return { answered: "no", reason: reasonOf(c) };
}

/** The plan's yes, signed against the plan as the run directory recorded it. */
export const scriptPlan = async (parent: string, dir: string) =>
	scripted(
		await call(evalAnswerCommand, [
			"plan",
			parent,
			"--from",
			join(dir, PLAN_FILE),
		]),
		"the plan approved by the script",
	);

export const scriptSpecs = async (parent: string, spine: string) =>
	scripted(
		await call(evalAnswerCommand, ["specs", parent, "--child", spine]),
		"the specs signed off by the script",
	);

export const scriptQuestions = async (parent: string) =>
	scripted(
		await call(evalAnswerCommand, ["questions", parent]),
		"the questions answered by the script",
	);

/**
 * A parked child's answer without the person: the script's, else the worker's own
 * recommendations once the park's `defaultAt` (set from the profile's
 * `questions.defaultAfterMinutes`) has passed unanswered.
 */
export async function scriptPark(
	parent: string,
	child: string,
	question: string,
	now = Date.now(),
): Promise<Scripted> {
	const c = await call(evalAnswerCommand, [
		"parked",
		child,
		"--parent",
		parent,
		"--question",
		question,
	]);
	const s = scripted(
		c,
		`answered by the script: ${String(c.json?.answer ?? "")}`,
	);
	if (s.answered !== "none") return s;
	const taken = takeDefault(runPath(parent), child, now);
	return taken
		? {
				answered: "yes",
				detail: `no answer by ${taken.defaultAt}, so the worker's recommendation: ${taken.answer}`,
			}
		: s;
}

/**
 * The default `child`'s park waits on: its deadline and the worker's recommendations, when
 * it still waits on a question and the worker gave a recommendation it marked safe.
 */
function pendingDefault(rows: RunRow[], child: string) {
	const own = rows.filter((r) => r.child === child);
	const wait = waitOf(own);
	if (wait?.kind !== "question") return undefined;
	const last = own.filter((r) => r.stage === "result").at(-1);
	const defaultAt = last?.data?.defaultAt;
	if (last?.at !== wait.at || typeof defaultAt !== "string") return undefined;
	const due = Date.parse(defaultAt);
	const picks = recommendedAnswers(askedIn(last));
	if (Number.isNaN(due) || !picks) return undefined;
	return { wait, defaultAt, due, picks };
}

/**
 * Records the worker's recommended answers to `child`'s park as a decision by default, when
 * its deadline has passed and it still waits; undefined when it does not apply.
 */
export function takeDefault(
	dir: string,
	child: string,
	now = Date.now(),
): { answer: string; defaultAt: string } | undefined {
	// Looked up and recorded under the lock an answer is recorded under: one given in between
	// would otherwise be replaced by this default.
	return underAnswersLock(dir, () => {
		const p = pendingDefault(readRows(dir).rows, child);
		if (!p || p.due > now) return undefined;
		const answer = answerText(p.picks);
		appendRow(dir, {
			child,
			attempt: p.wait.attempt,
			stage: "decision",
			status: "answer",
			data: {
				kind: "parked",
				by: "default",
				answer,
				why: p.wait.text,
				defaultAt: p.defaultAt,
			},
		});
		return { answer, defaultAt: p.defaultAt };
	});
}

/** A held park drive answers itself once its default is due: not one it stopped asking on. */
const defaulting = (s: Stop, rows: RunRow[]) =>
	s.kind === "parked" && !s.repeats ? pendingDefault(rows, s.child) : undefined;

/**
 * Drops each held park whose default is due, so drive asks on it again and takes the
 * worker's recommendation, even while other children keep it busy.
 */
export function releaseDueDefaults(
	held: Map<string, Stop>,
	rows: RunRow[],
	now = Date.now(),
): void {
	for (const [k, s] of held) {
		const p = defaulting(s, rows);
		if (p && p.due <= now) held.delete(k);
	}
}

/**
 * The earliest time a held park takes its default: drive waits until then rather than
 * stopping, even while other held stops need someone, so their defaults still fire.
 * Undefined once no held park has a default to take, and drive stops on the rest.
 */
export function nextDefault(
	held: ReadonlyMap<string, Stop>,
	rows: RunRow[],
): number | undefined {
	let next: number | undefined;
	for (const s of held.values()) {
		const p = defaulting(s, rows);
		if (p) next = Math.min(next ?? p.due, p.due);
	}
	return next;
}
