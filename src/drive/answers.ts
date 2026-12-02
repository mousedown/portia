import { join } from "node:path";
import { evalAnswerCommand } from "../cli/commands/eval-answer";
import { waitOf } from "../core/park";
import { PLAN_FILE } from "../core/plan-snapshot";
import { runPath } from "../core/rundir";
import { appendRow, readRows } from "../core/runlog";
import { answerText, askedIn, recommendedAnswers } from "../questions/earlier";
import { type Called, call, reasonOf } from "./steps";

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
 * Records the worker's recommended answers to `child`'s park as a decision by default, when
 * its deadline has passed and it still waits; undefined when it does not apply.
 */
export function takeDefault(
	dir: string,
	child: string,
	now = Date.now(),
): { answer: string; defaultAt: string } | undefined {
	const rows = readRows(dir).rows.filter((r) => r.child === child);
	const wait = waitOf(rows);
	if (wait?.kind !== "question") return undefined;
	const last = rows.filter((r) => r.stage === "result").at(-1);
	const defaultAt = last?.data?.defaultAt;
	if (
		last?.at !== wait.at ||
		typeof defaultAt !== "string" ||
		!(Date.parse(defaultAt) <= now)
	)
		return undefined;
	const picks = recommendedAnswers(askedIn(last));
	if (!picks) return undefined;
	const answer = answerText(picks);
	appendRow(dir, {
		child,
		attempt: wait.attempt,
		stage: "decision",
		status: "answer",
		data: { kind: "parked", by: "default", answer, why: wait.text, defaultAt },
	});
	return { answer, defaultAt };
}
