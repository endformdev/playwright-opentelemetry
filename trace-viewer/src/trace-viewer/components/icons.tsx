import type { JSX } from "@solidjs/web";
import { omit } from "solid-js";

/**
 * The Lucide icons the viewer uses (lucide-static 1.20.0, ISC licence), drawn
 * inline so the published components need no icon package or sprite file.
 */
export interface IconProps extends Omit<
	JSX.SvgSVGAttributes<SVGSVGElement>,
	"children"
> {
	size?: number;
	strokeWidth?: number;
}

function Icon(props: IconProps & { name: string; children: JSX.Element }) {
	const rest = omit(props, "size", "strokeWidth", "name", "class", "children");
	return (
		<svg
			xmlns="http://www.w3.org/2000/svg"
			width={props.size ?? 24}
			height={props.size ?? 24}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			stroke-width={props.strokeWidth ?? 2}
			stroke-linecap="round"
			stroke-linejoin="round"
			class={["lucide", `lucide-${props.name}`, props.class]}
			{...rest}
		>
			{props.children}
		</svg>
	);
}

export function ArrowUpFromDot(props: IconProps) {
	return (
		<Icon name="arrow-up-from-dot" {...props}>
			<path d="m5 9 7-7 7 7" />
			<path d="M12 16V2" />
			<circle cx="12" cy="21" r="1" />
		</Icon>
	);
}

export function Braces(props: IconProps) {
	return (
		<Icon name="braces" {...props}>
			<path d="M8 3H7a2 2 0 0 0-2 2v5a2 2 0 0 1-2 2 2 2 0 0 1 2 2v5c0 1.1.9 2 2 2h1" />
			<path d="M16 21h1a2 2 0 0 0 2-2v-5c0-1.1.9-2 2-2a2 2 0 0 1-2-2V5a2 2 0 0 0-2-2h-1" />
		</Icon>
	);
}

export function Brush(props: IconProps) {
	return (
		<Icon name="brush" {...props}>
			<path d="m11 10 3 3" />
			<path d="M6.5 21A3.5 3.5 0 1 0 3 17.5a2.62 2.62 0 0 1-.708 1.792A1 1 0 0 0 3 21z" />
			<path d="M9.969 17.031 21.378 5.624a1 1 0 0 0-3.002-3.002L6.967 14.031" />
		</Icon>
	);
}

export function Check(props: IconProps) {
	return (
		<Icon name="check" {...props}>
			<path d="M20 6 9 17l-5-5" />
		</Icon>
	);
}

export function ChevronLeft(props: IconProps) {
	return (
		<Icon name="chevron-left" {...props}>
			<path d="m15 18-6-6 6-6" />
		</Icon>
	);
}

export function ChevronRight(props: IconProps) {
	return (
		<Icon name="chevron-right" {...props}>
			<path d="m9 18 6-6-6-6" />
		</Icon>
	);
}

export function Circle(props: IconProps) {
	return (
		<Icon name="circle" {...props}>
			<circle cx="12" cy="12" r="10" />
		</Icon>
	);
}

export function CircleAlert(props: IconProps) {
	return (
		<Icon name="circle-alert" {...props}>
			<circle cx="12" cy="12" r="10" />
			<line x1="12" x2="12" y1="8" y2="12" />
			<line x1="12" x2="12.01" y1="16" y2="16" />
		</Icon>
	);
}

export function CircleCheck(props: IconProps) {
	return (
		<Icon name="circle-check" {...props}>
			<circle cx="12" cy="12" r="10" />
			<path d="m9 12 2 2 4-4" />
		</Icon>
	);
}

export function CircleX(props: IconProps) {
	return (
		<Icon name="circle-x" {...props}>
			<circle cx="12" cy="12" r="10" />
			<path d="m15 9-6 6" />
			<path d="m9 9 6 6" />
		</Icon>
	);
}

export function Code(props: IconProps) {
	return (
		<Icon name="code" {...props}>
			<path d="m16 18 6-6-6-6" />
			<path d="m8 6-6 6 6 6" />
		</Icon>
	);
}

export function Columns2(props: IconProps) {
	return (
		<Icon name="columns-2" {...props}>
			<rect width="18" height="18" x="3" y="3" rx="2" />
			<path d="M12 3v18" />
		</Icon>
	);
}

export function File(props: IconProps) {
	return (
		<Icon name="file" {...props}>
			<path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z" />
			<path d="M14 2v5a1 1 0 0 0 1 1h5" />
		</Icon>
	);
}

export function FileText(props: IconProps) {
	return (
		<Icon name="file-text" {...props}>
			<path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z" />
			<path d="M14 2v5a1 1 0 0 0 1 1h5" />
			<path d="M10 9H8" />
			<path d="M16 13H8" />
			<path d="M16 17H8" />
		</Icon>
	);
}

export function Film(props: IconProps) {
	return (
		<Icon name="film" {...props}>
			<rect width="18" height="18" x="3" y="3" rx="2" />
			<path d="M7 3v18" />
			<path d="M3 7.5h4" />
			<path d="M3 12h18" />
			<path d="M3 16.5h4" />
			<path d="M17 3v18" />
			<path d="M17 7.5h4" />
			<path d="M17 16.5h4" />
		</Icon>
	);
}

export function Image(props: IconProps) {
	return (
		<Icon name="image" {...props}>
			<rect width="18" height="18" x="3" y="3" rx="2" ry="2" />
			<circle cx="9" cy="9" r="2" />
			<path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
		</Icon>
	);
}

export function Maximize2(props: IconProps) {
	return (
		<Icon name="maximize-2" {...props}>
			<path d="M15 3h6v6" />
			<path d="m21 3-7 7" />
			<path d="m3 21 7-7" />
			<path d="M9 21H3v-6" />
		</Icon>
	);
}

export function Minus(props: IconProps) {
	return (
		<Icon name="minus" {...props}>
			<path d="M5 12h14" />
		</Icon>
	);
}

export function MousePointerClick(props: IconProps) {
	return (
		<Icon name="mouse-pointer-click" {...props}>
			<path d="M14 4.1 12 6" />
			<path d="m5.1 8-2.9-.8" />
			<path d="m6 12-1.9 2" />
			<path d="M7.2 2.2 8 5.1" />
			<path d="M9.037 9.69a.498.498 0 0 1 .653-.653l11 4.5a.5.5 0 0 1-.074.949l-4.349 1.041a1 1 0 0 0-.74.739l-1.04 4.35a.5.5 0 0 1-.95.074z" />
		</Icon>
	);
}

export function PanelTop(props: IconProps) {
	return (
		<Icon name="panel-top" {...props}>
			<rect width="18" height="18" x="3" y="3" rx="2" />
			<path d="M3 9h18" />
		</Icon>
	);
}

export function Pause(props: IconProps) {
	return (
		<Icon name="pause" {...props}>
			<rect x="14" y="3" width="5" height="18" rx="1" />
			<rect x="5" y="3" width="5" height="18" rx="1" />
		</Icon>
	);
}

export function Pin(props: IconProps) {
	return (
		<Icon name="pin" {...props}>
			<path d="M12 17v5" />
			<path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
		</Icon>
	);
}

export function Play(props: IconProps) {
	return (
		<Icon name="play" {...props}>
			<path d="M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z" />
		</Icon>
	);
}

export function RotateCcw(props: IconProps) {
	return (
		<Icon name="rotate-ccw" {...props}>
			<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
			<path d="M3 3v5h5" />
		</Icon>
	);
}

export function Search(props: IconProps) {
	return (
		<Icon name="search" {...props}>
			<path d="m21 21-4.34-4.34" />
			<circle cx="11" cy="11" r="8" />
		</Icon>
	);
}

export function Settings(props: IconProps) {
	return (
		<Icon name="settings" {...props}>
			<path d="M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915" />
			<circle cx="12" cy="12" r="3" />
		</Icon>
	);
}

export function Sparkles(props: IconProps) {
	return (
		<Icon name="sparkles" {...props}>
			<path d="M11.017 2.814a1 1 0 0 1 1.966 0l1.051 5.558a2 2 0 0 0 1.594 1.594l5.558 1.051a1 1 0 0 1 0 1.966l-5.558 1.051a2 2 0 0 0-1.594 1.594l-1.051 5.558a1 1 0 0 1-1.966 0l-1.051-5.558a2 2 0 0 0-1.594-1.594l-5.558-1.051a1 1 0 0 1 0-1.966l5.558-1.051a2 2 0 0 0 1.594-1.594z" />
			<path d="M20 2v4" />
			<path d="M22 4h-4" />
			<circle cx="4" cy="20" r="2" />
		</Icon>
	);
}

export function Timer(props: IconProps) {
	return (
		<Icon name="timer" {...props}>
			<line x1="10" x2="14" y1="2" y2="2" />
			<line x1="12" x2="15" y1="14" y2="11" />
			<circle cx="12" cy="14" r="8" />
		</Icon>
	);
}

export function TriangleAlert(props: IconProps) {
	return (
		<Icon name="triangle-alert" {...props}>
			<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3" />
			<path d="M12 9v4" />
			<path d="M12 17h.01" />
		</Icon>
	);
}

export function Type(props: IconProps) {
	return (
		<Icon name="type" {...props}>
			<path d="M12 4v16" />
			<path d="M4 7V5a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1v2" />
			<path d="M9 20h6" />
		</Icon>
	);
}

export function X(props: IconProps) {
	return (
		<Icon name="x" {...props}>
			<path d="M18 6 6 18" />
			<path d="m6 6 12 12" />
		</Icon>
	);
}
