import type { Profile } from "../core/config";
import type { ParentPlan, RunRow } from "../core/types";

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

/**
 * The stall the run is in at `now`, or null when it is moving: a child is ready and nothing
 * was dispatched, landed or gated for `stall.afterMinutes`, or a job is busy past
 * `stall.jobMinutes`.
 */
export function diagnoseStall(_run: StallRun, _now: number): Stall | null {
	return null;
}

/** Relaxes `stall`'s soft holds, once, for its child; hard holds are left as they are. */
export function releaseSoftHolds(_run: StallRun, _stall: Stall): void {}
