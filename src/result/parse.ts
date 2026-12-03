import { z } from "zod";
import { cleanOptions } from "../core/park";
import type { WorkerResult } from "../core/types";
import { type Asked, sameQuestion } from "../questions/earlier";

const Gate = z.enum(["pass", "fail"]);
/** A question with something in it: whitespace alone asks nothing, so it is no park. */
const Question = z.string().regex(/\S/, "a question cannot be blank");
export const ResultSchema = z
	.object({
		child: z.string().regex(/^[A-Z][A-Z0-9]+-\d+$/),
		status: z.enum(["done", "parked", "failed"]),
		head: z.string().regex(/^[0-9a-f]{7,40}$/),
		gates: z.object({ task: Gate, exit: Gate }),
		evidence: z.record(z.string(), z.string()),
		question: Question.optional(),
		// Every open question at once, each with its own suggestions: one park for them all.
		questions: z
			.array(
				z.object({
					question: Question,
					options: z.unknown().optional(),
					recommended: z.unknown().optional(),
					safeDefault: z.unknown().optional(),
				}),
			)
			.min(1)
			.optional(),
		// Unchecked here: a bad suggestion is dropped, and never fails the result.
		options: z.unknown().optional(),
		recommended: z.unknown().optional(),
		// The worker's word that its recommendation is safe to take by default; only `true` counts.
		safeDefault: z.unknown().optional(),
		reason: z.string().min(1).optional(),
		spec: z
			.object({
				path: z.string().min(1),
				assertion: z.string().min(1),
				evidence: z.string().min(1),
			})
			.strict()
			.optional(),
	})
	.strict()
	.refine(
		(r) => r.status !== "parked" || !!r.question || !!r.questions || !!r.spec,
		{
			message: "a parked result needs a question",
		},
	)
	.refine((r) => r.status !== "done" || !r.spec, {
		message: "a done result names no spec that cannot pass",
	})
	.refine((r) => r.status !== "failed" || !!r.reason, {
		message: "a failed result needs a reason",
	})
	.refine(
		(r) =>
			r.status !== "done" ||
			(r.gates.task === "pass" && r.gates.exit === "pass"),
		{ message: "a done result needs both gates passing" },
	);

/** A worker's result, with each question it asked when it asked any. */
export type ParsedResult = WorkerResult & {
	questions?: Asked[];
	safeDefault?: true;
};

export type ParseOutcome =
	| { ok: true; result: ParsedResult }
	| { ok: false; error: string };
const FENCED = /^`{3}(?:json)?[ \t]*\n([\s\S]*)\n`{3}$/;

export function parseResult(text: string, expectedChild: string): ParseOutcome {
	const trimmed = text.trim();
	const body = (FENCED.exec(trimmed)?.[1] ?? trimmed).trim();
	let raw: unknown;
	try {
		raw = JSON.parse(body);
	} catch {
		return {
			ok: false,
			error: "the worker's last message is not exactly one JSON object",
		};
	}
	const parsed = ResultSchema.safeParse(raw);
	if (!parsed.success)
		return {
			ok: false,
			error: parsed.error.issues.map((i) => i.message).join("; "),
		};
	if (parsed.data.child !== expectedChild)
		return {
			ok: false,
			error: `the result is for ${parsed.data.child}, expected ${expectedChild}`,
		};
	const { options, recommended, questions, safeDefault, ...result } =
		parsed.data;
	const safe = (v: unknown) =>
		v === true ? { safeDefault: true as const } : {};
	const own = { ...cleanOptions(options, recommended), ...safe(safeDefault) };
	const asked: Asked[] = [
		...(result.question ? [{ question: result.question, ...own }] : []),
		...(questions ?? []).map((q) => ({
			question: q.question.trim(),
			...cleanOptions(q.options, q.recommended),
			...safe(q.safeDefault),
		})),
	].filter(
		(a, i, all) =>
			all.findIndex(
				(b) => sameQuestion(b.question) === sameQuestion(a.question),
			) === i,
	);
	// One question reads as it always has; several are one park's numbered text.
	if (asked.length < 2)
		return {
			ok: true,
			result: { ...result, ...(asked[0] ?? {}) },
		};
	return {
		ok: true,
		result: { ...result, question: askedText(asked), questions: asked },
	};
}

/** Several questions as one park's text: numbered, each with its suggestions and the one recommended. */
export function askedText(asked: Asked[]): string {
	return asked
		.map((a, i) => {
			const pick =
				a.recommended === undefined ? undefined : a.options?.[a.recommended];
			const choices = a.options?.length
				? ` Options: ${a.options.join(" / ")}${pick ? ` (recommended: ${pick})` : ""}.`
				: "";
			return `${i + 1}. ${a.question}${choices}`;
		})
		.join("\n");
}
