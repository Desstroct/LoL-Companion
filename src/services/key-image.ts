/**
 * One look for every key: a picture on top, a solid band below, two lines, a frame.
 * Text is never drawn on a face, and nothing is written smaller than 17 px (of 144).
 */

/** One meaning per colour. */
export const KEY = {
	good: "#2ECC71",
	bad: "#FF5A4A",
	caution: "#FF9F2E",
	gold: "#FFD166",
	info: "#5AA9FF",
	even: "#FFFFFF",
	quiet: "#B8C1CC",
} as const;

const NAVY = "#0A1428";
const S = 144;
const FONT = `font-family="Segoe UI, Arial, sans-serif" text-anchor="middle"`;
const MIN_SIZE = 17;

const escapeXml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Rough width of a bold text at 1 px, on the generous side: the real font is not known here. */
function widthOf(text: string): number {
	let w = 0;
	for (const c of text) w += /[ iljI.,'|!:;·]/.test(c) ? 0.34 : /[frt()\-]/.test(c) ? 0.45 : /[mwMW@%]/.test(c) ? 0.98 : /[A-Z+±✓]/.test(c) ? 0.7 : /[a-z]/.test(c) ? 0.56 : 0.62;
	return w;
}

const fit = (text: string, max: number, width: number): number => Math.min(max, Math.floor(width / Math.max(0.1, widthOf(text))));

/** A name that stays readable on a key: "Nunu", "Twisted Fate", else its beginning. */
export function shortName(name: string, width = 126): string {
	let out = name.split(" & ")[0];
	if (fit(out, 99, width) >= MIN_SIZE) return out;
	const [first, second] = out.split(" ");
	if (second && fit(`${first} ${second[0]}.`, 99, width) >= MIN_SIZE) return `${first} ${second[0]}.`;
	while (out.length > 1 && fit(`${out}…`, 99, width) < MIN_SIZE) out = out.slice(0, -1);
	return `${out.trimEnd()}…`;
}

function line(text: string, y: number, max: number, width: number, color: string, weight: number): string {
	const t = shortName(text, width);
	return `<text x="${S / 2}" y="${y}" font-size="${fit(t, max, width)}" font-weight="${weight}" fill="${color}" ${FONT}>${escapeXml(t)}</text>`;
}

const frame = (color: string): string => `<rect x="2.5" y="2.5" width="139" height="139" rx="14" fill="none" stroke="${color}" stroke-width="5"/>`;

function toUri(content: string): string {
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${S}" height="${S}" viewBox="0 0 ${S} ${S}"><clipPath id="r"><rect width="${S}" height="${S}" rx="16"/></clipPath><g clip-path="url(#r)">${content}</g></svg>`;
	return `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
}

export interface PhotoKey {
	/** Pictures (data URIs), side by side when there are several. Without any, the top stays empty */
	art: (string | null | undefined)[];
	/** The whole picture above the band (rank emblem) instead of filling the key */
	whole?: boolean;
	/** Small coloured line: what to do, or the state */
	head: string;
	/** Big line: the name or the number */
	main: string;
	color: string;
	/** Short text in the top right corner */
	badge?: { text: string; color: string };
}

export function photoKey({ art, whole, head, main, color, badge }: PhotoKey): string {
	const pics = art.filter((p): p is string => !!p).slice(0, 3);
	const image = (href: string, x: number, y: number, size: number): string => `<image href="${href}" x="${x}" y="${y}" width="${size}" height="${size}"/>`;
	let top = "";
	if (pics.length === 1) top = whole ? image(pics[0], 12, -18, 120) : image(pics[0], 0, -22, S);
	else if (pics.length > 1) {
		const size = pics.length === 2 ? 60 : 42;
		const start = (S - pics.length * size - (pics.length - 1) * 4) / 2;
		top = pics.map((p, i) => image(p, start + i * (size + 4), 42 - size / 2, size)).join("");
	}
	let corner = "";
	if (badge) {
		const w = Math.ceil(widthOf(badge.text) * 22) + 10;
		corner = `<rect x="${S - w}" y="0" width="${w}" height="32" fill="${NAVY}"/><text x="${S - w / 2 - 1}" y="25" font-size="22" font-weight="800" fill="${badge.color}" ${FONT}>${escapeXml(badge.text)}</text>`;
	}
	return toUri(`<rect width="${S}" height="${S}" fill="${NAVY}"/>${top}<rect y="80" width="${S}" height="64" fill="${NAVY}"/><rect y="80" width="${S}" height="3" fill="${color}"/>${corner}${line(head, 102, 22, 126, color, 700)}${line(main, 130, 30, 119, "#FFFFFF", 800)}${frame(color)}`);
}

/** A key without a picture: small title, one big word or number, one detail. */
export function textKey({ head, main, sub, color, subColor }: { head: string; main: string; sub: string; color: string; subColor?: string }): string {
	return toUri(`<rect width="${S}" height="${S}" fill="${NAVY}"/>${line(head, 34, 22, 122, color, 700)}${line(main, main.length === 1 ? 91 : 88, main.length === 1 ? 62 : 44, 122, "#FFFFFF", 800)}${sub ? line(sub, 124, 24, 122, subColor ?? KEY.quiet, 600) : ""}${frame(color)}`);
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
