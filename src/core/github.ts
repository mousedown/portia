import {
	type Exec,
	type ExecResult,
	idempotentNet,
	NET_TIMEOUT_MS,
	spawnExec,
	useGithubLayer,
} from "./exec";
import { PortiaProblem } from "./exit";

/** The profile's `github` block. */
export interface GithubSpec {
	tokenCommand?: string[];
	reserve?: number;
}

type Resource = "core" | "graphql";
interface Limit {
	limit: number;
	remaining: number;
	/** Epoch seconds, as GitHub reports it. */
	reset: number;
}

const TOKEN_TTL_MS = 50 * 60_000;
const TOKEN_EARLY_MS = 5 * 60_000;
const TOKEN_TIMEOUT_MS = 60_000;
const RESET_SLACK_MS = 5_000;
const SECONDARY_WAIT_MS = 60_000;

const sleepFor = (ms: number) =>
	new Promise<void>((r) => setTimeout(r, Math.max(0, ms)));
const stderrLog = (s: string) => console.error(s);

/** `max(100, 10% of the limit)`, unless the profile names its own reserve. */
export const reserveOf = (limit: number, configured?: number) =>
	configured ?? Math.max(100, Math.ceil(limit * 0.1));

/** `gh api` on a REST path spends the core allowance; `gh pr`, `gh issue` and graphql spend GraphQL's. */
export const resourceOf = (args: string[]): Resource =>
	args[0] === "api" && args[1] !== "graphql" ? "core" : "graphql";

export const rateLimited = (r: ExecResult) =>
	r.code !== 0 && /rate limit/i.test(r.stderr);

const isRateLimitRead = (args: string[]) =>
	args[0] === "api" && args[1] === "rate_limit";

/**
 * The token `command` prints, run without a shell and kept until five minutes before the
 * `expiresAt` it reports as JSON (`{ "token", "expiresAt" }`), or for 50 minutes when it
 * prints the bare token.
 */
export function githubToken(
	command: string[],
	o: { run?: Exec; now?: () => number } = {},
): () => Promise<string> {
	const run = o.run ?? spawnExec;
	const now = o.now ?? Date.now;
	const named = `github.tokenCommand \`${command.join(" ")}\``;
	let cached: { token: string; refreshAt: number } | undefined;
	let pending: Promise<string> | undefined;
	const fetch = async () => {
		const [cmd, ...args] = command;
		if (!cmd) throw new PortiaProblem(`${named} is empty`);
		let r: ExecResult;
		try {
			r = await run(cmd, args, { timeoutMs: TOKEN_TIMEOUT_MS });
		} catch (e) {
			throw new PortiaProblem(
				`${named} could not run: ${e instanceof Error ? e.message : String(e)}`,
			);
		}
		if (r.code !== 0)
			throw new PortiaProblem(
				`${named} failed (${r.code})${r.stderr.trim() ? `: ${r.stderr.trim().slice(-300)}` : ""}`,
			);
		const out = r.stdout.trim();
		let token = out;
		let refreshAt = now() + TOKEN_TTL_MS;
		if (out.startsWith("{")) {
			let j: { token?: unknown; expiresAt?: unknown };
			try {
				j = JSON.parse(out);
			} catch {
				throw new PortiaProblem(`${named} printed JSON that does not parse`);
			}
			token = typeof j.token === "string" ? j.token.trim() : "";
			const expires =
				typeof j.expiresAt === "string" ? Date.parse(j.expiresAt) : Number.NaN;
			if (Number.isFinite(expires)) refreshAt = expires - TOKEN_EARLY_MS;
		}
		if (!token) throw new PortiaProblem(`${named} printed no token`);
		cached = { token, refreshAt };
		return token;
	};
	return () => {
		if (cached && now() < cached.refreshAt)
			return Promise.resolve(cached.token);
		pending ??= fetch().finally(() => {
			pending = undefined;
		});
		return pending;
	};
}

/** Every `gh` call carries `token()` as GH_TOKEN; other commands pass through. */
export function withGithubToken(
	inner: Exec,
	token: () => Promise<string>,
): Exec {
	return async (cmd, args, opts = {}) =>
		cmd === "gh"
			? inner(cmd, args, {
					...opts,
					env: { ...opts.env, GH_TOKEN: await token() },
				})
			: inner(cmd, args, opts);
}

export interface BudgetOpts {
	/** Calls kept back; `max(100, 10% of the limit)` when unset. */
	reserve?: number;
	/** `gh` calls between two reads of `gh api rate_limit`. */
	every?: number;
	/** Rate-limit failures of one read waited out before it is returned as failed. */
	maxWaits?: number;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
	log?: (s: string) => void;
}

/**
 * The GitHub allowance as the server reports it, read with `gh api rate_limit` (which costs
 * nothing) at the first `gh` call, every `every` calls after, and after any rate-limit
 * failure. Every Portia process and every other client of the login spend the same
 * allowance, so the local count only decides when to read it again. A call that would go
 * below the reserve waits for the reset. A read failing on the rate limit waits and runs
 * again; a write is never run again.
 */
export function githubBudget(o: BudgetOpts = {}): { wrap(inner: Exec): Exec } {
	const every = o.every ?? 50;
	const maxWaits = o.maxWaits ?? 3;
	const now = o.now ?? Date.now;
	const sleep = o.sleep ?? sleepFor;
	const log = o.log ?? stderrLog;
	let limits: Partial<Record<Resource, Limit>> = {};
	let read = false;
	let stale = false;
	let calls = 0;
	let pending: Promise<void> | undefined;

	const refresh = (inner: Exec) => {
		pending ??= (async () => {
			const r = await inner("gh", ["api", "rate_limit"], {
				timeoutMs: NET_TIMEOUT_MS.gh,
			});
			read = true;
			stale = false;
			calls = 0;
			limits = {};
			if (r.code !== 0) return;
			try {
				const res = JSON.parse(r.stdout).resources ?? {};
				for (const k of ["core", "graphql"] as const) {
					const l = res[k];
					if (
						typeof l?.limit === "number" &&
						typeof l.remaining === "number" &&
						typeof l.reset === "number"
					)
						limits[k] = {
							limit: l.limit,
							remaining: l.remaining,
							reset: l.reset,
						};
				}
			} catch {}
		})().finally(() => {
			pending = undefined;
		});
		return pending;
	};
	const low = (l: Limit | undefined): l is Limit =>
		l !== undefined && l.remaining <= reserveOf(l.limit, o.reserve);
	const waitUntil = async (until: number, why: string) => {
		log(`${why}; waiting until ${new Date(until).toISOString()}`);
		await sleep(until - now());
	};
	const waitForReset = async (inner: Exec, res: Resource) => {
		let l = limits[res];
		while (low(l) && l.reset * 1000 > now()) {
			await waitUntil(
				l.reset * 1000 + RESET_SLACK_MS,
				`GitHub ${res} allowance at ${l.remaining} of ${l.limit}, the reserve is ${reserveOf(l.limit, o.reserve)}`,
			);
			await refresh(inner);
			l = limits[res];
		}
	};
	const before = async (inner: Exec, res: Resource) => {
		let fresh = false;
		if (!read || stale || calls >= every) {
			await refresh(inner);
			fresh = true;
		}
		if (low(limits[res])) {
			if (!fresh) await refresh(inner);
			await waitForReset(inner, res);
		}
		calls++;
		const l = limits[res];
		if (l) l.remaining--;
	};
	return {
		wrap: (inner) => async (cmd, args, opts) => {
			if (cmd !== "gh" || isRateLimitRead(args)) return inner(cmd, args, opts);
			const res = resourceOf(args);
			await before(inner, res);
			let r = await inner(cmd, args, opts);
			if (!rateLimited(r)) return r;
			stale = true;
			if (!idempotentNet(cmd, args)) return r;
			for (let n = 0; n < maxWaits && rateLimited(r); n++) {
				await refresh(inner);
				const l = limits[res];
				if (low(l) && l.reset * 1000 > now()) await waitForReset(inner, res);
				else
					await waitUntil(
						now() + SECONDARY_WAIT_MS,
						`gh ${args.slice(0, 2).join(" ")} hit a GitHub rate limit`,
					);
				calls++;
				r = await inner(cmd, args, opts);
				if (rateLimited(r)) stale = true;
			}
			return r;
		},
	};
}

let current:
	| { key: string; token?: () => Promise<string>; restore: () => void }
	| undefined;

/**
 * Puts the profile's GitHub identity and allowance under `realExec`: its token on every
 * `gh` call, and the budget around them. Installing the same spec again keeps the cached
 * token and the allowance read so far. Returns a function that removes it.
 */
export function useGithub(
	spec: GithubSpec | undefined,
	o: { run?: Exec } & Omit<BudgetOpts, "reserve"> = {},
): () => void {
	const key = JSON.stringify(spec ?? {});
	const remove = () => {
		current?.restore();
		current = undefined;
	};
	if (current?.key === key) return remove;
	current?.restore();
	const token = spec?.tokenCommand
		? githubToken(spec.tokenCommand, { run: o.run, now: o.now })
		: undefined;
	const budget = githubBudget({ ...o, reserve: spec?.reserve });
	current = {
		key,
		token,
		restore: useGithubLayer((e) =>
			budget.wrap(token ? withGithubToken(e, token) : e),
		),
	};
	return remove;
}

/** The profile's GitHub token for a worker's environment, or undefined when it names none. */
export const workerGithubToken = (): Promise<string | undefined> =>
	current?.token ? current.token() : Promise.resolve(undefined);
