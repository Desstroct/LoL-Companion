/**
 * One look for every key ("Slash"): the figure and the state on the left, the picture on the right behind one
 * slanted coloured cut, the name below. No frame, colour only on what says the state.
 *
 * The Stream Deck draws these with Qt's SVG module, not a browser (checked with its own Qt6Gui.dll): clip paths
 * are ignored and a list of fonts counts as one unknown name, replaced by a wide one. So the picture is covered
 * instead of clipped, and exactly one font is named.
 */

/** One meaning per colour. */
export const KEY = {
	/** Good for you, go */
	good: "#3DDC97",
	/** Against you, ban */
	bad: "#FF5C5C",
	/** Needs your attention */
	caution: "#FFB547",
	/** Neutral */
	even: "#FFFFFF",
	/** Nothing to do */
	quiet: "#97A1B0",
} as const;

const S = 144;
export const BG = "#08090C";
export const TRACK = "#2A2F38";
const MAC = process.platform === "darwin";
/** Narrow fonts that come with the system. Never a list, see above. */
const FONT = `font-family="${MAC ? "Arial Narrow" : "Bahnschrift Condensed"}" font-weight="600"`;
/** Details next to a white line. */
export const SIDE_GREY = "#D5DAE2";
const MIN_SIZE = 17;

/** Widths of the characters, in hundredths of the size, measured in a browser. Qt draws Bahnschrift narrower. */
const WIDTHS: Record<string, number> = {"0":48,"1":30,"2":46,"3":46,"4":50,"5":48,"6":45,"7":44,"8":49,"9":45," ":24,"!":23,"\"":33,"#":55,"$":50,"%":64,"&":58,"'":16,"(":28,")":28,"*":35,"+":43,",":20,"-":42,".":20,"/":32,":":20,";":20,"<":35,"=":37,">":35,"?":39,"@":79,"A":55,"B":53,"C":52,"D":54,"E":49,"F":46,"G":54,"H":55,"I":23,"J":43,"K":53,"L":47,"M":67,"N":57,"O":55,"P":53,"Q":56,"R":55,"S":52,"T":41,"U":53,"V":49,"W":71,"X":48,"Y":43,"Z":45,"[":25,"\\":32,"]":25,"^":43,"_":38,"`":24,"a":47,"b":47,"c":44,"d":47,"e":46,"f":29,"g":47,"h":49,"i":22,"j":24,"k":47,"l":26,"m":74,"n":49,"o":46,"p":47,"q":47,"r":37,"s":42,"t":29,"u":48,"v":44,"w":67,"x":46,"y":43,"z":42,"{":31,"|":23,"}":31,"~":42};

const escapeXml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Width of a text at 1 px. Arial Narrow is up to 10% wider on capitals than the measured font. */
export function widthOf(text: string): number {
	let w = 0;
	for (const c of text) w += WIDTHS[c] ?? 60;
	return (w / 100) * (MAC ? 1.1 : 0.88);
}

const fit = (text: string, max: number, width: number): number => Math.min(max, Math.floor((width / Math.max(0.1, widthOf(text))) * 2) / 2);

/** A name that stays readable on a key: "Nunu", "Twisted Fate", else its beginning. */
export function shortName(name: string, width = 126, min = MIN_SIZE): string {
	let out = name.split(" & ")[0];
	if (fit(out, 99, width) >= min) return out;
	const [first, second] = out.split(" ");
	if (second?.length > 3 && fit(`${first} ${second[0]}.`, 99, width) >= min) return `${first} ${second[0]}.`;
	while (out.length > 1 && fit(`${out}…`, 99, width) < min) out = out.slice(0, -1);
	return `${out.trimEnd()}…`;
}

export function textAt(text: string, x: number, y: number, max: number, width: number, color: string, anchor: "start" | "end" = "start", min = MIN_SIZE): string {
	const t = shortName(text, width, min);
	return `<text x="${x}" y="${y}" font-size="${fit(t, max, width)}" fill="${color}" text-anchor="${anchor}" ${FONT}>${escapeXml(t)}</text>`;
}

/** The big figure, its unit (% or g) smaller. */
function figure(text: string): string {
	const [, number, unit] = text.match(/^(.*?)([%g]?)$/) as RegExpMatchArray;
	const size = Math.min(38, Math.floor((64 / Math.max(0.1, widthOf(number) + widthOf(unit) * 0.62)) * 2) / 2);
	return `<text x="9" y="41" font-size="${size}" fill="#FFFFFF" ${FONT}>${escapeXml(number)}${unit ? `<tspan font-size="${(size * 0.62).toFixed(1)}">${unit}</tspan>` : ""}</text>`;
}

/** Signs in a 20x20 box, for the states without a figure. */
const SIGNS = {
	check: (c: string) => `<path d="M2 11l6 6L18 4" fill="none" stroke="${c}" stroke-width="3.6"/>`,
	ban: (c: string) => `<circle cx="10" cy="10" r="8" fill="none" stroke="${c}" stroke-width="3.2"/><path d="M4.4 4.4l11.2 11.2" stroke="${c}" stroke-width="3.2"/>`,
	tap: (c: string) => `<circle cx="10" cy="10" r="8" fill="none" stroke="${c}" stroke-width="2.8"/><circle cx="10" cy="10" r="3.4" fill="${c}"/>`,
};

export const image = (href: string, x: number, y: number, size: number, dim = false): string =>
	`<image href="${href}" x="${x}" y="${y}" width="${size}" height="${size}"${dim ? ' opacity="0.4"' : ""}/>`;

/** A drawing on the dark background, as the Stream Deck takes it. */
export function svgUri(content: string, width = S, height = S): string {
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="${width}" height="${height}" fill="${BG}"/>${content}</svg>`;
	return `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
}

type Art = string | null | undefined;

export interface PhotoKey {
	/** Picture behind the cut (data URI). Missing: the words stay */
	art: Art;
	/** face and item fill the cut, rune hides the frame of its tile, emblem is shown whole */
	kind?: "face" | "rune" | "emblem";
	/** Not ready, not bought, or dead */
	dim?: boolean;
	/** The figure, or a sign when there is none */
	big?: string;
	sign?: keyof typeof SIGNS;
	/** The state, in one short word */
	word: string;
	color: string;
	/** Colour of the word when it is only a label */
	wordColor?: string;
	/** Bottom line: a name, with an optional second part on the right... */
	name?: string;
	nameColor?: string;
	aside?: { text: string; color: string };
	/** ...or how much is paid (0-100), and the item it leads to */
	paid?: number;
	goal?: Art;
	/** ...or a few small pictures */
	small?: Art[];
}

export function photoKey(k: PhotoKey): string {
	const [x, y, size] = k.kind === "rune" ? [53, -10, 112] : k.kind === "emblem" ? [84, 22, 58] : [58, -6, 104];
	const cover = k.kind === "emblem" ? "" : `<path d="M0 0H101L75 92H0z" fill="${BG}"/><rect y="92" width="${S}" height="52" fill="${BG}"/>`;
	const picture = k.art ? image(k.art, x, y, size, k.dim) + cover : "";
	const sign = k.sign ? `<g transform="translate(11 13) scale(1.4)">${SIGNS[k.sign](k.color === KEY.quiet ? KEY.even : k.color)}</g>` : "";

	let foot = "";
	if (k.paid !== undefined) {
		const width = k.goal ? 82 : 124;
		foot = `<rect x="10" y="116" width="${width}" height="7" fill="${TRACK}"/><rect x="10" y="116" width="${((width * Math.max(0, Math.min(100, k.paid))) / 100).toFixed(1)}" height="7" fill="${k.color}"/>` + (k.goal ? image(k.goal, 100, 102, 34) : "");
	} else if (k.small) {
		foot = k.small.filter((p): p is string => !!p).slice(0, 3).map((p, i) => image(p, 10 + i * 40, 102, 34)).join("");
	} else if (k.name) {
		foot = textAt(k.name, 9, 129, k.aside ? 29 : 34, k.aside ? 78 : 126, k.nameColor ?? KEY.even) + (k.aside ? textAt(k.aside.text, 135, 129, 29, 42, k.aside.color, "end") : "");
	}
	return svgUri(`${picture}<path d="M92 0h5L71 92h-5z" fill="${k.color}"/>${k.big ? figure(k.big) : sign}${textAt(k.word, 10, 68, 21, 58.5, k.wordColor ?? k.color)}${foot}`);
}

/** A key without a picture: small title, one big word or number, one detail (or letters, one of them lit). */
export function textKey({ head, main, sub, color, subColor, letters }: { head: string; main: string; sub: string; color: string; subColor?: string; letters?: string[] }): string {
	const foot = letters ? letters.map((l, i) => textAt(l, 10 + i * 34, 129, 27, 30, l === main ? KEY.even : KEY.quiet)).join("")
		: sub ? textAt(sub, 10, 129, 27, 124, subColor ?? SIDE_GREY) : "";
	return svgUri(`<path d="M15 14h5l-5 18h-5z" fill="${color}"/>${textAt(head, 26, 31, 21, 108, KEY.quiet)}${textAt(main, 9, main.length === 1 ? 90 : 88, main.length === 1 ? 66 : 54, 126, KEY.even)}${foot}`);
}

interface KeySurface {
	setImage(image?: string): Promise<void>;
	setTitle(title?: string): Promise<void>;
}

/** Show a drawn key. The title is emptied: it would be written over the drawing. */
export async function showKey(a: KeySurface, image: string): Promise<void> {
	await a.setImage(image);
	await a.setTitle("");
}

/** Show a message on the default picture. A drawn key must not stay under it. */
export async function showText(a: KeySurface, title: string): Promise<void> {
	await a.setImage("");
	await a.setTitle(title);
}
