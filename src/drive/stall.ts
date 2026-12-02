import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { accountsOf, allLimited } from "../core/accounts";
import type { Profile } from "../core/config";
import { appendRow } from "../core/runlog";
import { deriveStates, scheduleOf, wavePassed } from "../core/state";
import type { ParentPlan, RunRow, Stage } from "../core/types";
import { lockHolder, withLockSync } from "../gate/lock";
import { readWorker, running } from "../worker/detached";
import { specsSignoff } from "./steps";

/**
 * What holds a ready child back. `soft` holds (wave ordering the needs allow, a collision
 * on files the sibling has not edited, a stale lock whose holder is gone) may be released
 * once per stall; hard ones (usage limits, secrets, permissions, a failed gate) never are.
 */
export type HoldKind =
	| "collision"
	| "wave"
	| "lock"
	| "usage-limit"
	| "worker"
	| "job"
	| "secret"
	| "permission"
	| "gate";

export interface Hold {
	kind: HoldKind;
	soft: boolean;
	/** The rule or profile field behind it, e.g. `stall.jobMinutes` or `touches`. */
	rule: string;
	/** What it is, in a line: the lock's path, the sibling and its files, the account. */
	detail: string;
	/** Who holds it, where there is one: a lock's pid, a sibling's key, a job's child. */
	holder?: string;
	/** Since when, as an ISO time, where it is known. */
	since?: string;
}

/**
 * A stall: the top ready child, when the run last moved, and every hold on that child.
 * Written as one `stall` row (`child` the parent, `data` this object), with `released`
 * naming the soft holds drive relaxed for it.
 */
export interface Stall {
	child: string;
	/** The last dispatch, land or gate, as an ISO time. */
	since: string;
	holds: Hold[];
	released: Hold[];
}

/** What the sentinel reads: the run as drive sees it on one loop. */
export interface StallRun {
	plan: ParentPlan;
	rows: RunRow[];
	/** The run directory, where its locks and worker records live. */
	dir: string;
	profile: Profile;
	/** Background jobs drive has under way: each child and its kind, with when it began. */
	busy?: { child: string; kind: "land" | "wait" | "gate"; since: number }[];
}

/** The run log stage of a stall row. It is drive's own record, read by no state derivation. */
export const STALL_STAGE = "stall" as Stage;
export const isStallRow = (r: RunRow): boolean =>
	String(r.stage) === STALL_STAGE;

/** The rows that move a run: a dispatch, a result, a land, a gate or a sign-off. */
const MOVES = new Set<string>([
	"dispatched",
	"result",
	"land",
	"landed",
	"gate",
	"wave-gate",
	"epic",
	"approval",
	"signoff",
]);
const lastIndex = (rows: RunRow[], is: (r: RunRow) => boolean) => {
	for (let i = rows.length - 1; i >= 0; i--)
		if (is(rows[i] as RunRow)) return i;
	return -1;
};
const lastMoveIndex = (rows: RunRow[]) =>
	lastIndex(rows, (r) => MOVES.has(r.stage));

/**
 * The stall the run log records since the run last moved, if any: a stall is recorded once,
 * and the next is recorded only after the run moves again.
 */
export function currentStall(rows: RunRow[]): Stall | undefined {
	const at = lastIndex(rows, isStallRow);
	if (at < 0 || at < lastMoveIndex(rows)) return undefined;
	return rows[at]?.data as Stall | undefined;
}

/** A stall in one line: its child, since when, and each hold with its rule. */
export function stallText(s: Stall): string {
	const released = new Set(s.released.map((h) => h.detail));
	const holds = s.holds.map(
		(h) =>
			`${h.detail}${h.holder ? ` (held by ${h.holder})` : ""} [${h.rule}]${released.has(h.detail) ? ", released" : ""}`,
	);
	return `${s.child} stalled since ${s.since}: ${holds.join("; ") || "no hold found"}`;
}

const iso = (ms: number) => new Date(ms).toISOString();
const mtime = (path: string) => {
	try {
		return statSync(path).mtimeMs;
	} catch {
		return undefined;
	}
};

/** The pid a lock file names: JSON `{ pid }`, or a bare pid from older versions. */
function lockPid(path: string): number | undefined {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
	try {
		const pid = Number((JSON.parse(text) as { pid?: unknown }).pid);
		if (Number.isInteger(pid) && pid > 0) return pid;
	} catch {}
	const pid = Number(text.trim());
	return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

/**
 * The locks in the run directory and the one shared by every run beside it: one whose holder
 * is gone is a soft hold; one a live process has held since before the run last moved is a
 * hard one, named with its holder.
 */
function lockHolds(dir: string, since: number): Hold[] {
	const out: Hold[] = [];
	for (const d of [dir, dirname(dir)]) {
		let names: string[];
		try {
			names = readdirSync(d).filter((n) => n.endsWith(".lock"));
		} catch {
			continue;
		}
		for (const name of names) {
			const path = join(d, name);
			const pid = lockPid(path);
			const at = mtime(path);
			if (pid === undefined || at === undefined) continue;
			const live = lockHolder(d, name) !== undefined;
			if (live && at > since) continue;
			out.push({
				kind: "lock",
				soft: !live,
				rule: live
					? "stall.afterMinutes"
					: "a lock whose holder is gone is stale",
				detail: path,
				holder: String(pid),
				since: iso(at),
			});
		}
	}
	return out;
}

/** Running children whose worker record names no live process and left no result. */
function deadWorkers(run: StallRun, runningKeys: string[]): Hold[] {
	if (run.profile.workers.mode !== "detached") return [];
	const timeoutMs = run.profile.workers.probeTimeoutSec * 1000;
	return runningKeys.flatMap((key) => {
		const rec = readWorker(run.dir, key, run.rows);
		if (!rec || existsSync(rec.result) || running(rec, undefined, timeoutMs))
			return [];
		return [
			{
				kind: "worker" as const,
				soft: false,
				rule: "workers.stallMin",
				detail: `${key}'s worker record names pid ${rec.pid}, which is not running`,
				holder: key,
				since: rec.startedAt,
			},
		];
	});
}

/**
 * The stall the run is in at `now`, or null when it is moving: a child is ready and nothing
 * was dispatched, landed or gated for `stall.afterMinutes`, or a job is busy past
 * `stall.jobMinutes`.
 */
export function diagnoseStall(run: StallRun, now: number): Stall | null {
	const { plan, rows, profile } = run;
	const moved = rows[lastMoveIndex(rows)];
	if (!moved) return null;
	const since = Date.parse(moved.at);
	const busy = run.busy ?? [];
	const late = busy.filter(
		(j) => now - j.since >= profile.stall.jobMinutes * 60_000,
	);
	const jobs: Hold[] = late.map((j) => ({
		kind: "job",
		soft: false,
		rule: "stall.jobMinutes",
		detail: `the ${j.kind} job of ${j.child} is busy past its deadline`,
		holder: j.child,
		since: iso(j.since),
	}));
	const quiet = now - since >= profile.stall.afterMinutes * 60_000;
	if (!quiet && !jobs.length) return null;

	const schedule = scheduleOf(profile);
	const states = deriveStates(plan, rows, schedule);
	const ungated = deriveStates(plan, rows, { ...schedule, waveGate: false });
	const runningKeys = [...states].flatMap(([k, s]) =>
		s === "running" ? [k] : [],
	);
	const dead = deadWorkers(run, runningKeys);
	const slotFree = runningKeys.length < profile.waveCap || dead.length > 0;
	const isBusy = new Set(busy.map((j) => j.child));
	// Ready: dispatchable with a slot to take, landable, or waiting only on a wave gate.
	const ready = [...plan.children]
		.sort((a, b) => a.wave - b.wave)
		.filter((c) => !isBusy.has(c.key))
		.map((c) => {
			const state = states.get(c.key);
			if (state === "ready") return slotFree ? { c, why: "dispatch" } : null;
			if (state === "done")
				return c.wave !== 0 || specsSignoff(rows, c.key)?.signed === "approved"
					? { c, why: "land" }
					: null;
			if (state === "pending" && ungated.get(c.key) === "ready")
				return { c, why: "gate" };
			return null;
		})
		.find((r) => r !== null);
	const top = quiet ? ready : undefined;
	const child = top?.c.key ?? late[0]?.child;
	if (!child) return null;

	const holds: Hold[] = [...jobs];
	if (top) {
		holds.push(...lockHolds(run.dir, since), ...dead);
		if (top.why === "dispatch" && profile.workers.mode === "detached") {
			const limited = allLimited(accountsOf(profile.workers));
			if (limited)
				holds.push({
					kind: "usage-limit",
					soft: false,
					rule: "workers.accounts",
					detail: limited,
				});
		}
		if (top.why === "gate")
			for (const w of [
				...new Set(
					plan.children.filter((o) => o.wave < top.c.wave).map((o) => o.wave),
				),
			]) {
				if (wavePassed(rows, w)) continue;
				const last = rows
					.filter((r) => r.stage === "wave-gate" && r.data?.wave === w)
					.at(-1);
				holds.push(
					last?.status === "fail"
						? {
								kind: "gate",
								soft: false,
								rule: "waveGate",
								detail: `the wave ${w} gate failed`,
								since: last.at,
							}
						: {
								kind: "wave",
								soft: false,
								rule: "waveGate",
								detail: `the wave ${w} gate has not run`,
							},
				);
			}
	}
	return { child, since: moved.at, holds, released: [] };
}

/**
 * Relaxes `stall`'s soft holds, once, for its child, and adds each one released to
 * `stall.released`; hard holds are left as they are. A stale lock is taken over and released
 * through the lock itself, so a holder that took it in the meantime keeps it.
 */
export function releaseSoftHolds(_run: StallRun, stall: Stall): void {
	for (const h of stall.holds) {
		if (!h.soft || h.kind !== "lock") continue;
		try {
			withLockSync(dirname(h.detail), () => undefined, {
				name: basename(h.detail),
				timeoutMs: 0,
			});
			stall.released.push(h);
		} catch {}
	}
}

/**
 * The sentinel, once per drive loop: diagnoses a stall, releases its soft holds and records
 * it as one `stall` row. A stall already recorded since the run last moved is not recorded,
 * nor released, again. Returns the stall it recorded.
 */
export function recordStall(run: StallRun, now: number): Stall | undefined {
	if (currentStall(run.rows)) return undefined;
	const stall = diagnoseStall(run, now);
	if (!stall) return undefined;
	releaseSoftHolds(run, stall);
	appendRow(run.dir, {
		child: run.plan.key,
		attempt: 0,
		stage: STALL_STAGE,
		status: stall.released.length ? "released" : "held",
		data: { ...stall },
	});
	return stall;
}
