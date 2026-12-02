import { realExec } from "../../core/exec";
import { EXIT, PortiaProblem } from "../../core/exit";
import { checkRunOwner } from "../../core/rundir";
import { listRuns } from "../../core/runs";
import { fileFilings, isFinished, planFilings } from "../../insights/file";
import { collectRepoMisses, reviewBrief } from "../../insights/misses";
import { insights, renderInsights } from "../../insights/report";
import { cliContext } from "../context";
import type { Command } from "../main";

const USAGE =
	"usage: portia insights [KEY...] [--since <date>] [--json] [--detailed] [--file] | --review-brief";

/** Rework and failure across runs; a run counts when its first row is at or after --since. */
export const insightsCommand: Command = async (args, io) => {
	if (args.includes("--review-brief")) {
		if (args.length > 1) throw new PortiaProblem(USAGE);
		const { profile } = await cliContext();
		const brief = profile.insights.reviewMisses
			? reviewBrief(profile.repo)
			: "";
		if (brief) io.out(brief);
		return EXIT.OK;
	}
	const keys: string[] = [];
	let since: number | undefined;
	for (let i = 0; i < args.length; i++) {
		const a = args[i] as string;
		if (a === "--since") {
			since = Date.parse(args[++i] ?? "");
			if (Number.isNaN(since)) throw new PortiaProblem(USAGE);
		} else if (a === "--json" || a === "--detailed" || a === "--file") continue;
		else if (a.startsWith("--")) throw new PortiaProblem(USAGE);
		else keys.push(a);
	}
	const runs = listRuns(keys).filter(
		(r) =>
			since === undefined ||
			(r.rows[0] !== undefined && Date.parse(r.rows[0].at) >= since),
	);
	for (const r of runs) for (const w of r.warnings) io.err(w);
	// A run log can be read anywhere; without a profile the default test globs classify a ripple.
	const ctx = await cliContext().catch(() => undefined);
	const globs = ctx?.profile.ripple;
	if (args.includes("--file")) {
		if (!keys.length) throw new PortiaProblem(USAGE);
		if (!ctx) throw new PortiaProblem("--file needs a profile");
		const { file, fileAbove } = ctx.profile.insights;
		for (const r of runs) checkRunOwner(r.key);
		const finished = runs.filter(isFinished);
		for (const r of runs)
			if (!finished.includes(r)) io.err(`${r.key}: not finished, not filed`);
		const filings = planFilings(finished, fileAbove ?? {}, globs);
		if (!file) {
			io.out(
				filings.length
					? filings
							.map((f) => `would file: ${f.summary}\n${f.description}`)
							.join("\n\n")
					: "would file: nothing",
			);
			return EXIT.OK;
		}
		const done = filings.length ? await fileFilings(ctx.tracker, filings) : [];
		io.out(
			done.length
				? done.map((d) => `${d.action} ${d.key}: ${d.cause}`).join("\n")
				: "nothing over the filing threshold",
		);
		return EXIT.OK;
	}
	if (ctx?.profile.insights.reviewMisses)
		await collectRepoMisses(runs, {
			repo: ctx.profile.repo,
			exec: realExec,
			cwd: ctx.repoRoot,
		});
	const report = insights(runs, args.includes("--detailed"), globs);
	io.out(
		args.includes("--json") ? JSON.stringify(report) : renderInsights(report),
	);
	return EXIT.OK;
};
