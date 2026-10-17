import streamDeck from "@elgato/streamdeck";

const logger = streamDeck.logger.createScope("Hold");

/** How long a key or dial must stay down before it counts as a long press. */
export const LONG_PRESS_MS = 500;

/**
 * Tells a short press from a long one, per physical control.
 *
 * The long action fires as soon as the threshold is reached while the control
 * is still held, so the user gets feedback immediately instead of having to
 * guess when to let go. Releasing earlier is a short press, which the caller
 * runs from its up handler:
 *
 *   onKeyDown → hold.down(id)
 *   onKeyUp   → if (hold.up(id)) { shortAction() }
 *
 * A release with no matching press (e.g. the plugin restarted while the key
 * was held) is ignored rather than treated as a tap.
 */
export class HoldDetector {
	private pending = new Map<string, { timer: ReturnType<typeof setTimeout>; fired: boolean }>();

	constructor(
		private readonly onLong: (id: string) => void | Promise<void>,
		private readonly thresholdMs = LONG_PRESS_MS,
	) {}

	/** Control went down: start timing. */
	down(id: string): void {
		this.cancel(id);
		const entry = {
			fired: false,
			timer: setTimeout(() => {
				entry.fired = true;
				Promise.resolve()
					.then(() => this.onLong(id))
					.catch((e) => logger.error(`Long press handler failed: ${e}`));
			}, this.thresholdMs),
		};
		this.pending.set(id, entry);
	}

	/** Control went up. True when it was a short press (the long action did not fire). */
	up(id: string): boolean {
		const entry = this.pending.get(id);
		if (!entry) return false;
		clearTimeout(entry.timer);
		this.pending.delete(id);
		return !entry.fired;
	}

	/** Drop any pending press, e.g. when the action leaves the page. */
	cancel(id: string): void {
		const entry = this.pending.get(id);
		if (entry) clearTimeout(entry.timer);
		this.pending.delete(id);
	}
}
