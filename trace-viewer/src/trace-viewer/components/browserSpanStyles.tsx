import {
	Braces,
	Brush,
	Code,
	File,
	FileText,
	Film,
	Image,
	PanelTop,
	Type,
} from "./icons";

import type { JSX } from "@solidjs/web";
import type { ResourceType } from "./browserResourceStyles";

export {
	getResourceColor,
	getResourceDisplayName,
	getResourceType,
	type ResourceType,
} from "./browserResourceStyles";

export function getResourceIcon(
	resourceType: ResourceType,
	size = 14,
): JSX.Element {
	const iconProps = { size, class: "flex-shrink-0" };
	switch (resourceType) {
		case "page":
		case "route":
			return <PanelTop {...iconProps} />;
		case "document":
			return <FileText {...iconProps} />;
		case "stylesheet":
			return <Brush {...iconProps} />;
		case "image":
			return <Image {...iconProps} />;
		case "script":
			return <Code {...iconProps} />;
		case "fetch":
			return <Braces {...iconProps} />;
		case "font":
			return <Type {...iconProps} />;
		case "media":
			return <Film {...iconProps} />;
		case "other":
			return <File {...iconProps} />;
	}
}
