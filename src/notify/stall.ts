import { type Stall, stallText } from "../drive/stall";
import { type NotifyCtx, notifyPark } from "./park";

/**
 * Announces a stall the way a park is announced, through the same notifier. Drive calls it
 * when it records the stall, so the person hears of each stall once. Best effort.
 */
export const notifyStall = (
	parent: string,
	stall: Stall,
	ctx: NotifyCtx,
): Promise<boolean> =>
	notifyPark(
		{ parent, child: stall.child, question: stallText(stall), attempt: 0 },
		ctx,
	);
