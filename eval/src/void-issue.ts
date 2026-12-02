// A run the harness broke is a harness bug: file it, saying where the run's log is.
import { join } from "node:path";
import type { Exec } from "./arms/claude";
import type { RunResult } from "./types";

/** The log itself is not sent: it may hold what should not be posted. */
export function voidIssue(r: RunResult): { title: string; body: string } {
	return {
		title: `eval: ${r.arm} on ${r.epic} run ${r.n} voided: ${r.void?.reason}`,
		body: `Harness bug: ${r.void?.reason}

- Suite: ${r.suite}
- Arm: ${r.arm}
- Epic: ${r.epic}
- Run: ${r.n}
- Log, on the machine that ran it: \`${join(r.artifacts, "eval.log")}\`

Check the log, then attach the relevant part here by hand.
`,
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
