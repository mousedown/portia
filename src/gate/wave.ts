import { relative } from "node:path";
import { integrationBranch } from "../core/branches";
import { must } from "../core/exec";
import { PortiaProblem } from "../core/exit";
import { appendRow, readRows } from "../core/runlog";
import { LAND_LOCK } from "../land/integration";
import { landedScenarios, spineSpecs } from "../plan/owned";
import { repoPath } from "../plan/paths";
import {
	type EpicReport,
	type IntegrationCtx,
	resetToTip,
	runIntegrationSteps,
	withIntegrationEnv,
} from "./epic";
import { withLock } from "./lock";
import { quote } from "./run";

export interface WaveReport extends EpicReport {
	wave: number;
	/** The integration commit the steps ran on. */
	tip: string;
	/** Set when a pass was already recorded for this wave at this tip, and nothing ran. */
	reused?: true;
}

/**
 * The spine specs whose every scenario this run's landed children have made pass. A spec
 * that still holds a scenario of a later wave would fail on it, so it waits for that wave.
 */
function provenSpecs(ctx: IntegrationCtx): string {
	const { plan, profile: p, integration: wt } = ctx;
	const proven = new Set(
		landedScenarios(plan, readRows(ctx.dir).rows).map((o) => o.id),
	);
	const byPath = new Map<string, string[]>();
	for (const [id, path] of Object.entries(spineSpecs(plan)))
		byPath.set(path, [...(byPath.get(path) ?? []), id]);
	return [...byPath]
		.filter(([, ids]) => ids.every((id) => proven.has(id)))
		.map(([f]) => quote(relative(p.packageDir, repoPath(f, p.packageDir, wt))))
		.join(" ");
}

/**
 * Brings the integration branch up to main, as the epic PR will merge into it, and pushes
 * it when main had moved. Returns the tip it left the branch at, or why it could not, when
 * main conflicts with it; any other failed merge is thrown with git's own error.
 */
async function upToBase(
	ctx: IntegrationCtx,
): Promise<{ conflict: string } | { tip: string }> {
	const { exec, integration: wt } = ctx;
	const branch = integrationBranch(ctx.profile, ctx.plan.key);
	const head = await resetToTip(ctx);
	const merged = await exec("git", ["merge", "--no-edit", "origin/main"], {
		cwd: wt,
	});
	if (merged.code !== 0) {
		const files = await exec(
			"git",
			["diff", "--name-only", "--diff-filter=U"],
			{ cwd: wt },
		);
		await exec("git", ["merge", "--abort"], { cwd: wt });
		const where = files.stdout.trim().split("\n").filter(Boolean).join(", ");
		if (!where)
			throw new PortiaProblem(
				`git merge --no-edit origin/main failed (${merged.code}): ${merged.stderr.trim().slice(-500)}`,
			);
		return {
			conflict: `main conflicts with ${branch} in ${where}: bring main into it by hand, push, then gate the wave again`,
		};
	}
	const now = (
		await must(exec, "git", ["rev-parse", "HEAD"], { cwd: wt })
	).trim();
	if (now !== head)
		await must(exec, "git", ["push", "origin", `HEAD:${branch}`], { cwd: wt });
	return { tip: now };
}

/** The integration worktree reset to `sha`; returns it. Call it under the heavy lock. */
async function resetToCommit(ctx: IntegrationCtx, sha: string) {
	const wt = ctx.integration;
	await must(ctx.exec, "git", ["reset", "--hard", sha], { cwd: wt });
	return (
		await must(ctx.exec, "git", ["rev-parse", "HEAD"], { cwd: wt })
	).trim();
}

/**
 * The profile's `waveGate` steps, in the epic gate's order, once, on the integration tip after
 * `wave` has landed and the branch has been brought up to main, so a change that breaks against
 * main fails here rather than at the epic gate. A pass is recorded by wave and tip, and the
 * same tip is never gated twice for one wave. Steps get `PORTIA_WAVE`, so a step shared with
 * the epic gate can tell the two apart.
 *
 * The steps run on exactly the tip the base update left, not on whatever the branch holds
 * once the heavy lock is free: a land that pushes between the two is gated by its own exit
 * gate, and never makes this gate pass on a tip the base update did not see.
 */
export async function runWaveGate(
	ctx: IntegrationCtx,
	wave: number,
): Promise<WaveReport> {
	const p = ctx.profile;
	const names = p.waveGate?.steps ?? [];
	const steps = p.gates.epic.filter((s) => names.includes(s.name));
	// Under land.lock, as a landing moves the branch, then the heavy lock, as a gate reads the
	// integration worktree this resets. Land takes them in the same order, so neither waits on
	// the other while holding the lock it needs.
	const based = await withLock(
		ctx.dir,
		() => withLock(ctx.dir, () => upToBase(ctx)),
		{ name: LAND_LOCK },
	);
	const conflict = "conflict" in based ? based.conflict : undefined;
	return withLock(ctx.dir, async () => {
		const tip =
			"tip" in based
				? await resetToCommit(ctx, based.tip)
				: await resetToTip(ctx);
		const record = (out: EpicReport["steps"]): WaveReport => {
			const ok = out.every((s) => s.ok);
			appendRow(ctx.dir, {
				child: ctx.plan.key,
				attempt: 0,
				stage: "wave-gate",
				status: ok ? "pass" : "fail",
				data: {
					wave,
					tip,
					steps: out.map((s) => ({ name: s.name, ok: s.ok })),
				},
			});
			return { ok, wave, tip, steps: out };
		};
		if (conflict) return record([{ name: "base", ok: false, tail: conflict }]);
		const passed = readRows(ctx.dir).rows.some(
			(r) =>
				r.stage === "wave-gate" &&
				r.status === "pass" &&
				r.data?.wave === wave &&
				r.data?.tip === tip,
		);
		if (passed) {
			console.error(
				`the wave ${wave} gate already passed on ${tip}; not running it again`,
			);
			return { ok: true, wave, tip, steps: [], reused: true };
		}
		const acceptance = provenSpecs(ctx);
		const out: EpicReport["steps"] = [];
		await withIntegrationEnv(ctx, steps, acceptance, (on) =>
			runIntegrationSteps(
				ctx,
				{ ...on, vars: { ...on.vars, PORTIA_WAVE: String(wave) } },
				steps,
				out,
				(s) =>
					s.cmd.includes("{acceptance}") && !acceptance
						? "skipped: no scenario has landed yet"
						: undefined,
			),
		);
		return record(out);
	});
}
