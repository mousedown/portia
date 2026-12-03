import type { Profile } from "../core/config";

/**
 * Why an epic of `children` children is too small to gain from a run, under the
 * profile's `minChildren`; undefined when it is not, or no threshold is set.
 */
export function tooSmall(
	key: string,
	children: number,
	profile: Pick<Profile, "minChildren">,
): string | undefined {
	const min = profile.minChildren;
	if (min === undefined || children >= min) return undefined;
	return `${key} has ${children} ${children === 1 ? "child" : "children"}, below the profile's minChildren of ${min}: it is small enough to run without Portia. Pass --force to plan it anyway.`;
}
