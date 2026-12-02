// A run the harness broke is a harness bug: file it, with the end of the run's log.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Exec } from "./arms/claude";
import type { RunResult } from "./types";

const LOG_LINES = 60;

export function voidIssue(r: RunResult): { title: string; body: string } {
	const log = join(r.artifacts, "eval.log");
	const tail =
		r.artifacts && existsSync(log)
			? readFileSync(log, "utf8")
					.trimEnd()
					.split("\n")
					.slice(-LOG_LINES)
					.join("\n")
			: "(no log was kept)";
	return {
		title: `eval: ${r.arm} on ${r.epic} run ${r.n} voided: ${r.void?.reason}`,
		body: `Suite ${r.suite}, harness bug: ${r.void?.reason}\n\nThe end of the run's log:\n\n~~~\n${tail}\n~~~\n`,
	};
}

/** Files the issue in `repo` with `gh`, and returns what `gh` printed (the issue's URL). */
export async function fileVoidIssue(
	r: RunResult,
	repo: string,
	exec: Exec,
): Promise<string> {
	const { title, body } = voidIssue(r);
	const p = await exec(
		["gh", "issue", "create", "--repo", repo, "--title", title, "--body", body],
		{
			cwd: process.cwd(),
			env: process.env as Record<string, string>,
		},
	);
	if (p.exitCode)
		throw new Error(`could not file the void's issue: ${p.stderr}`);
	return p.stdout.trim();
}
