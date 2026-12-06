import { spawnSync } from "node:child_process";

/**
 * A `sleep` duration no other process on the machine runs: 30 seconds and a random
 * fraction. Its text in a process's command marks that process as one the test started.
 */
export const markedSleep = () =>
	`30.${String(Math.floor(Math.random() * 1e9)).padStart(9, "0")}`;

/**
 * The live processes of one `ps -A -o pgid=,stat=,pid=,command=` listing that are in
 * `group` and whose command carries `marker`. Matching on the marker as well as the group
 * keeps out another run's `sleep 30`, even one whose group took a recycled pid that equals
 * ours. Zombies are left out: a CI runner's init may never reap them.
 */
export function survivors(listing: string, group: number, marker: string) {
	return listing
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean)
		.map((l) => {
			const [pgid, stat, pid, ...command] = l.split(/\s+/);
			return { pgid: Number(pgid), stat, pid, command: command.join(" ") };
		})
		.filter(
			(p) =>
				p.pgid === group &&
				!p.stat?.startsWith("Z") &&
				p.command.includes(marker),
		)
		.map((p) => `${p.pgid} ${p.stat} ${p.pid} ${p.command}`);
}

/** {@link survivors} on the machine's process list now. */
export const runningSurvivors = (group: number, marker: string) =>
	survivors(
		spawnSync("ps", ["-A", "-o", "pgid=,stat=,pid=,command="], {
			encoding: "utf8",
		}).stdout,
		group,
		marker,
	);
