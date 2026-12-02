import {
	closeSync,
	existsSync,
	openSync,
	readFileSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Exec } from "./arms/claude";
import { resultsDir } from "./run";
import type { RunResult } from "./types";
import { fileVoidIssue } from "./void-issue";

interface Target {
	root: string;
	suite: string;
	arm: string;
	epic: string;
	n: number;
}

const resultFile = (o: Target) =>
	join(resultsDir(o.root, o.suite, o.arm, o.epic), `${o.n}.json`);

const save = (file: string, r: RunResult) =>
	writeFileSync(file, `${JSON.stringify(r, null, "\t")}\n`);

/** Takes the lock file beside a result: what releases it, or nothing while it is held. */
export function lockResult(file: string): (() => void) | undefined {
	const lock = `${file}.lock`;
	let held: number;
	try {
		held = openSync(lock, "wx");
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "EEXIST") return;
		throw e;
	}
	return () => {
		closeSync(held);
		unlinkSync(lock);
	};
}

/**
 * `eval void`: marks a saved result as broken by the harness rather than the arm, with why
 * and when. The result, its artifacts and its ledger tokens stay; reports, comparisons and
 * the cache skip it from then on. Voiding again replaces the reason and keeps its issue.
 * Refused while another call holds the result's lock.
 */
export function voidRun(o: Target & { reason: string; now?: Date }): RunResult {
	const file = resultFile(o);
	if (!existsSync(file))
		throw new Error(
			`no result for run ${o.n} of ${o.arm} on ${o.epic}: expected ${file}`,
		);
	if (!o.reason.trim()) throw new Error("say why the run is void: --reason");
	const release = lockResult(file);
	if (!release)
		throw new Error(`run is being updated, try again: ${file}.lock`);
	try {
		const result: RunResult = JSON.parse(readFileSync(file, "utf8"));
		const voided = {
			...result,
			void: {
				reason: o.reason.trim(),
				at: (o.now ?? new Date()).toISOString(),
				...(result.void?.issue ? { issue: result.void.issue } : {}),
			},
		};
		save(file, voided);
		return voided;
	} finally {
		release();
	}
}

/**
 * Files a void run's issue in `repo` and records its URL on the void. A run with one
 * recorded is not filed again, so a filing that failed is retried by the next call.
 * A lock file beside the result lets one call file at a time; the others say so to `log`
 * and return nothing.
 */
export async function fileIssueOnce(
	o: Target,
	repo: string,
	exec: Exec,
	log: (message: string) => void = console.error,
): Promise<string | undefined> {
	const file = resultFile(o);
	const release = lockResult(file);
	if (!release) {
		log(
			`no issue filed: another call holds ${file}.lock and may be filing it; if none is running, delete the lock and void the run again`,
		);
		return;
	}
	try {
		const r: RunResult = JSON.parse(readFileSync(file, "utf8"));
		if (!r.void || r.void.issue) return;
		const issue = await fileVoidIssue(r, repo, exec);
		save(file, { ...r, void: { ...r.void, issue } });
		return issue;
	} finally {
		release();
	}
}
