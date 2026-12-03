import { For } from "solid-js";
import { Menu } from "../../headless/menu";
import { Portal } from "../../headless/portal";
import { Check, Circle, Settings } from "./icons";
import {
	PLAYER_SCREEN_LABELS,
	PLAYER_SCREENS,
	type SetViewerSetting,
	VIEWER_SETTING_LABELS,
	type ViewerSectionKey,
	type ViewerSettings,
} from "../viewerSettings";

export interface SettingsMenuProps {
	settings: ViewerSettings;
	onSettingChange: SetViewerSetting;
	/** Why a section can't be shown, for those with no data in this trace */
	emptySections: Partial<Record<ViewerSectionKey, string>>;
}

const SETTING_KEYS = Object.keys(VIEWER_SETTING_LABELS) as ViewerSectionKey[];

const ITEM_CLASS =
	"mx-1 flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-sm text-ink-secondary data-highlighted:bg-surface-strong data-disabled:cursor-not-allowed data-disabled:text-ink-muted";
const GROUP_LABEL_CLASS = "eyebrow px-3 py-1.5 text-ink-muted";

export function SettingsMenu(props: SettingsMenuProps) {
	return (
		<Menu.Root
			positioning={{ placement: "bottom-end", gutter: 4, overflowPadding: 8 }}
			loopFocus={true}
		>
			<Menu.Trigger
				type="button"
				class="inline-flex h-8 w-8 items-center justify-center rounded-md border border-hairline bg-surface text-ink-muted transition-colors hover:bg-surface-strong hover:text-ink"
				aria-label="Viewer settings"
				title="Viewer settings"
			>
				<Settings size={15} strokeWidth={2.2} aria-hidden="true" />
			</Menu.Trigger>

			<Portal>
				<Menu.Positioner>
					<Menu.Content class="mt-1 w-56 rounded-lg border border-hairline-strong bg-surface py-1 shadow-lg outline-none z-50">
						<Menu.ItemGroup id="viewer-sections">
							<Menu.ItemGroupLabel class={GROUP_LABEL_CLASS}>
								Show
							</Menu.ItemGroupLabel>
							<For each={SETTING_KEYS}>
								{(key) => (
									<Menu.CheckboxItem
										value={key}
										checked={props.settings[key]}
										onCheckedChange={(checked: boolean) =>
											props.onSettingChange(key, checked)
										}
										closeOnSelect={false}
										disabled={!!props.emptySections[key]}
										title={props.emptySections[key]}
										class={ITEM_CLASS}
									>
										<span class="flex h-4 w-4 items-center justify-center">
											<Menu.ItemIndicator>
												<Check size={14} strokeWidth={2.4} aria-hidden="true" />
											</Menu.ItemIndicator>
										</span>
										<Menu.ItemText>{VIEWER_SETTING_LABELS[key]}</Menu.ItemText>
									</Menu.CheckboxItem>
								)}
							</For>
						</Menu.ItemGroup>
						<Menu.Separator class="my-1 border-hairline" />
						<Menu.RadioItemGroup
							id="player-screen"
							value={props.settings.playerScreen}
							onValueChange={(details: { value: string }) => {
								const screen = PLAYER_SCREENS.find(
									(candidate) => candidate === details.value,
								);
								if (screen) props.onSettingChange("playerScreen", screen);
							}}
						>
							<Menu.ItemGroupLabel class={GROUP_LABEL_CLASS}>
								Step viewer shows
							</Menu.ItemGroupLabel>
							<For each={PLAYER_SCREENS}>
								{(screen) => (
									<Menu.RadioItem
										value={screen}
										closeOnSelect={false}
										disabled={!!props.emptySections.stepViewer}
										class={ITEM_CLASS}
									>
										<span class="flex h-4 w-4 items-center justify-center">
											<Menu.ItemIndicator>
												<Circle
													size={8}
													fill="currentColor"
													aria-hidden="true"
												/>
											</Menu.ItemIndicator>
										</span>
										<Menu.ItemText>
											{PLAYER_SCREEN_LABELS[screen]}
										</Menu.ItemText>
									</Menu.RadioItem>
								)}
							</For>
						</Menu.RadioItemGroup>
					</Menu.Content>
				</Menu.Positioner>
			</Portal>
		</Menu.Root>
	);
}
