/**
 * The dials (200x100), drawn like the keys (key-image.ts): picture on the left behind the slanted cut, then three
 * levels at most: small label, one big line, one or two details. A bar only for real progress.
 *
 * The actions keep describing what to show as named fields; one view per dial places them. The whole drawing goes
 * into the single picture of layouts/canvas.json, so that font, colours and cut are the same as on the keys.
 */
import { BG, KEY, SIDE_GREY, TRACK, image, svgUri, textAt, widthOf } from "./key-image";

type Field = string | { value?: string | number; color?: string; bar_fill_c?: string };
export type DialFields = Record<string, Field>;

const W = 200, H = 100;
/** Smallest text: a dial pixel is a little larger than one of a key (drawn on 144). */
const MIN = 13;

const text = (f: Field | undefined): string => String((typeof f === "object" ? f.value : f) ?? "").replace(/[^\p{L}\p{N}\p{P}\p{Zs}+<>=±^|]/gu, "").trim();

/** The colours the actions use for the details, brought down to the five of the keys. */
const TONES: Record<string, string> = {
	"#2ECC71": KEY.good, "#E74C3C": KEY.bad, "#E67E22": KEY.caution, "#FF9F2E": KEY.caution,
	"#F1C40F": KEY.even, "#FFD700": KEY.even, "#FFFFFF": KEY.even,
};
const KEYS = new Set<string>(Object.values(KEY));
function tone(f: Field | undefined, otherwise: string): string {
	const c = typeof f === "object" ? (f.color ?? f.bar_fill_c) : undefined;
	return !c ? otherwise : KEYS.has(c) ? c : TONES[c.toUpperCase()] ?? otherwise;
}

interface Line {
	text: string;
	color?: string;
}

interface Dial {
	art?: string;
	kind?: "face" | "rune" | "emblem";
	dim?: boolean;
	label: Line;
	/** Right end of the label line */
	corner?: Line;
	main: Line;
	/** Right end of the big line */
	aside?: Line;
	details?: (Line | null)[];
	/** Small pictures at the bottom right */
	small?: string[];
	bar?: { value: number; color: string };
	/** Filled strip at the bottom, instead of details and small pictures: something was done */
	done?: Line;
	/** Colour of the cut: the state */
	color: string;
}

function draw(d: Dial): string {
	const x = d.art ? 92 : 12;
	const width = W - x - 8;
	let out = "";
	if (d.art) {
		const [ix, iy, size] = d.kind === "rune" ? [-14, -8, 116] : d.kind === "emblem" ? [2, 17, 66] : [-12, 0, 100];
		out += image(d.art, ix, iy, size, d.dim);
		if (d.kind !== "emblem") out += `<path d="M88 0H${W}V${H}H60z" fill="${BG}"/>`;
		out += `<path d="M79 0h5L56 ${H}h-5z" fill="${d.color}"/>`;
	} else {
		out += `<path d="M14 8h4l-4 15h-4z" fill="${d.color}"/>`;
	}
	const row = (left: Line, right: Line | undefined, y: number, max: number, from: number, room: number, color: string): void => {
		const taken = right?.text ? Math.min(widthOf(right.text) * max + 1, room * 0.5) : 0;
		if (left.text) out += textAt(left.text, from, y, max, room - (taken ? taken + 6 : 0), left.color ?? color, "start", MIN);
		if (right?.text) out += textAt(right.text, W - 8, y, max, taken, right.color ?? color, "end", MIN);
	};
	const labelX = d.art ? x : 24;
	row(d.label, d.corner, 21, 16, labelX, W - labelX - 8, KEY.quiet);
	const details = (d.details ?? []).filter((l): l is Line => !!l?.text).slice(0, 2);
	const few = details.length < 2 && !d.small?.length;
	row(d.main, d.aside, few ? 54 : 49, 30, x, width, KEY.even);
	if (d.done) {
		out += `<rect x="${x}" y="62" width="${width}" height="28" fill="${d.done.color}"/><path d="M${x + 8} 76l5 6 10-12" fill="none" stroke="${BG}" stroke-width="4"/>` +
			textAt(d.done.text, x + 30, 83, 20, width - 34, BG, "start", MIN);
		return svgUri(out, W, H);
	}
	const small = (d.small ?? []).filter(Boolean).slice(0, 2);
	details.forEach((l, i) => {
		const y = few ? 77 : d.bar ? 67 + i * 16 : 70 + i * 20;
		out += textAt(l.text, x, y, 16, d.bar && small.length ? width - 30 : width, l.color ?? SIDE_GREY, "start", MIN);
	});
	out += small.map((p, i) => image(p, W - 8 - (small.length - i) * 24, d.bar ? 60 : 75, 22)).join("");
	if (d.bar) {
		const done = (width * Math.max(0, Math.min(100, d.bar.value))) / 100;
		out += `<rect x="${x}" y="89" width="${width}" height="5" fill="${TRACK}"/><rect x="${x}" y="89" width="${done.toFixed(1)}" height="5" fill="${d.bar.color}"/>`;
	}
	return svgUri(out, W, H);
}

const line = (f: Field | undefined, otherwise: string = SIDE_GREY): Line => ({ text: text(f), color: tone(f, otherwise) });
const percent = (f: Field | undefined): number => Number((typeof f === "object" ? f.value : f) ?? 0);

/** Three champions side by side: picture, name, figure. */
function three(f: DialFields): string {
	const icons = [1, 2, 3].map((n) => text0(f[`champ${n}_icon`]));
	if (icons.every((i) => !i)) return draw({ label: line(f.title, KEY.quiet), main: { text: text(f.champ2_name) }, color: KEY.quiet });
	const ban = /^BAN/.test(text(f.title));
	const col = 64;
	let pictures = "", words = "";
	[1, 2, 3].forEach((n, i) => {
		const name = text(f[`champ${n}_name`]);
		if (!name) return;
		const x = 4 + i * col;
		const color = tone(f[`champ${n}_wr`], KEY.quiet);
		if (icons[i]) pictures += image(icons[i], x, 10, col);
		// "TRY 57%": the word says more than the figure. "49%·4.0%": your win rate, then how often you meet it
		const [first, second] = text(f[`champ${n}_wr`]).split("·");
		words += textAt(name, x + 4, 78, 17, col - 6, KEY.even, "start", 12);
		words += textAt(first, x + 4, 95, 16, second ? 27 : col - 7, color, "start", MIN);
		if (second) words += textAt(second, x + col - 5, 95, 14, 28, KEY.quiet, "end", 10);
	});
	const cuts = [1, 2].map((i) => `<path d="M${8 + i * col} 24h5l-10 38h-5z" fill="${BG}"/>`).join("");
	return svgUri(`${pictures}<rect width="${W}" height="24" fill="${BG}"/><rect y="62" width="${W}" height="38" fill="${BG}"/>${cuts}` +
		`<path d="M9 5h4l-4 14h-4z" fill="${ban ? KEY.bad : KEY.good}"/>${textAt(text(f.title), 18, 18, 16, 176, KEY.quiet, "start", MIN)}${words}`, W, H);
}
/** A picture is passed on as it is. */
const text0 = (f: Field | undefined): string => (typeof f === "string" ? f : "");

const VIEWS = {
	"smart-pick": three,
	"auto-rune": (f) => {
		const applied = tone(f.rune_name, KEY.even) === KEY.good;
		// ▲ the gain over the usual page is real, ≈ within the margin of error
		const sign = typeof f.status_text === "object" ? f.status_text.value : f.status_text;
		const status = sign === "▲" ? "BETTER" : sign === "≈" ? "SAME" : text(f.status_text).toUpperCase();
		// The runes are in, the client refused the summoner spells: yellow on the action's side
		const complete = tone(f.status_text, KEY.good) === KEY.good;
		const done = applied ? { text: complete ? "APPLIED" : "RUNES ONLY", color: complete ? KEY.good : KEY.caution } : undefined;
		return draw({
			art: text0(f.keystone_icon), kind: "rune", dim: !applied, done, color: done ? done.color : tone(f.status_text, KEY.quiet),
			label: { text: text(f.title).split("·").reverse().join(" · ") }, corner: applied ? undefined : { text: status, color: tone(f.status_text, KEY.quiet) },
			main: { text: text(f.rune_name) }, details: [line(f.rune_info)], small: [text0(f.spell1_icon), text0(f.spell2_icon)],
		});
	},
	"best-item": (f) => {
		const status = text(f.status_text);
		const [price] = text(f.cost_text).split(" | ");
		const part = text0(f.part_icon);
		const color = /^BUY|^Owned|^Full/.test(status) || part ? KEY.good : KEY.quiet;
		return draw({
			art: text0(f.item_icon), dim: /^Need/.test(status), color, main: { text: text(f.item_name) },
			label: { text: text(f.title), color: tone(f.title, KEY.quiet) === KEY.caution ? KEY.caution : KEY.quiet },
			details: [part ? { text: `Part ${status.split(" ").pop()}`, color } : /^BUY/.test(status) ? { text: `BUY ${price}`, color } : { text: status || text(f.cost_text) }],
			small: part ? [part] : [], bar: text0(f.item_icon) ? { value: percent(f.gold_bar), color } : undefined,
		});
	},
	"skill-order": (f) => draw({ label: { text: text(f.title) }, main: { text: text(f.skill_order).replace(/ > /g, "  ") }, details: [line(f.skill_info)], color: KEY.even }),
	"lane-intel": (f) => {
		const spike = line(f.spike_text);
		const stats = line(f.items_text);
		return draw({
			art: text0(f.champ_icon), label: { text: text(f.title) }, main: { text: text(f.level_text) }, details: [stats, spike],
			color: spike.color === KEY.good || spike.color === KEY.bad ? spike.color : stats.color === SIDE_GREY ? KEY.quiet : stats.color ?? KEY.quiet,
		});
	},
	"lobby-scanner": (f) => {
		const [winRate, games] = text(f.wr_text).split(" · ");
		return draw({
			art: text0(f.champ_icon), label: { text: text(f.title) }, main: { text: text(f.champion) }, color: KEY.quiet,
			details: [{ text: [text(f.rank), winRate.replace(" WR", ""), games].filter(Boolean).join(" · ") }, text(f.form_text) ? line(f.form_text) : line(f.mastery_text)],
		});
	},
	"comp-check": (f) => {
		const advice = text(f.advice_text).replace(/^→ ?|^> ?/, "");
		if (!text(f.enemy_text)) return draw({ label: { text: "TEAMS" }, main: { text: text(f.ally_text) }, color: KEY.quiet });
		return draw({
			label: { text: "TEAMS" }, main: advice ? { text: advice } : { text: text(f.enemy_text) }, color: advice ? KEY.caution : KEY.quiet,
			details: advice ? [{ text: `${text(f.enemy_text)}   ${text(f.ally_text)}` }] : [{ text: text(f.ally_text) }],
		});
	},
	"coach-insights": (f) => {
		const color = tone(f.insight_value, KEY.quiet);
		return draw({ label: { text: text(f.insight_label) || "COACH" }, corner: { text: text(f.page_text) }, main: { text: text(f.insight_value) }, details: [line(f.insight_detail)], color });
	},
	"data-status": (f) => {
		const color = tone(f.patch, KEY.quiet);
		return draw({ label: { text: "DATA" }, main: { text: text(f.patch) }, aside: { text: text(f.status), color }, details: [line(f.detail)], bar: { value: percent(f.bar), color }, color });
	},
	"kda-tracker": (f) => {
		const cs = line(f.cs_line);
		return draw({ art: text0(f.champ_icon), label: { text: text(f.ratio_text) || "KDA" }, main: { text: text(f.kda_line) }, details: [cs, line(f.gold_text)], color: cs.color === SIDE_GREY ? KEY.quiet : cs.color ?? KEY.quiet });
	},
	"lp-tracker": (f) => {
		const color = tone(f.delta_text, KEY.quiet);
		return draw({
			art: text0(f.rank_icon), kind: "emblem", label: { text: text(f.queue_text) || "RANKED" }, main: { text: text(f.rank_text) }, color,
			details: [{ text: [text(f.lp_text), text(f.delta_text).replace(" LP", "")].filter(Boolean).join("  "), color: color === KEY.quiet ? undefined : color }, line(f.winrate_text)],
			bar: text0(f.rank_icon) ? { value: percent(f.lp_bar), color: KEY.quiet } : undefined,
		});
	},
	"session-stats": (f) => {
		const lp = text(f.lp_text);
		const color = /^\+/.test(lp) ? KEY.good : /^-/.test(lp) ? KEY.bad : KEY.quiet;
		const tilted = /break/i.test(text(f.champ_text));
		return draw({
			art: text0(f.rank_icon), kind: "emblem", label: { text: tilted ? "TAKE A BREAK?" : "SESSION", color: tilted ? KEY.caution : undefined }, main: { text: lp }, color: tilted ? KEY.caution : color,
			details: [{ text: [text(f.record_text), text(f.streak_text)].filter(Boolean).join(" · ") }, tilted ? null : line(f.champ_text)],
		});
	},
	"death-timer": (f) => {
		const dead = percent(f.respawn_bar) > 0 && tone({ color: typeof f.respawn_bar === "object" ? f.respawn_bar.bar_fill_c : "" }, KEY.quiet) === KEY.bad;
		const shop = typeof f.status_text === "object";
		return draw({
			art: text0(f.champ_icon), dim: dead, label: { text: dead ? "DEAD" : text(f.status_text), color: shop ? KEY.caution : undefined }, main: { text: text(f.timer_text) },
			details: shop ? [{ text: `Shop ${text(f.status_text)}`, color: KEY.caution }] : [], bar: dead ? { value: percent(f.respawn_bar), color: shop ? KEY.caution : KEY.quiet } : undefined,
			color: shop ? KEY.caution : KEY.quiet,
		});
	},
} satisfies Record<string, (f: DialFields) => string>;

export type DialView = keyof typeof VIEWS;

/** The picture of a dial for these fields. */
export const dialImage = (view: DialView, fields: DialFields): string => VIEWS[view](fields);

interface DialSurface {
	id: string;
	setFeedback(feedback: { canvas: string }): Promise<void>;
}

/** What each dial shows: an update may name some of the fields only. */
const shown = new Map<string, DialFields>();

/** A dial appears: forget what it showed before. */
export function openDial(a: { id: string }): void {
	shown.delete(a.id);
}

export async function showDial(a: DialSurface, view: DialView, fields: DialFields): Promise<void> {
	const all = { ...shown.get(a.id), ...fields };
	shown.set(a.id, all);
	await a.setFeedback({ canvas: dialImage(view, all) });
}
