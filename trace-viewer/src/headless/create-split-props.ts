type EnsureKeys<
	ExpectedKeys extends (keyof Target)[],
	Target,
> = keyof Target extends ExpectedKeys[number]
	? unknown
	: `Missing required keys: ${Exclude<keyof Target, ExpectedKeys[number]> & string}`;

export function createSplitProps<Target extends Record<never, never>>() {
	return <Keys extends (keyof Target)[], Props extends Target = Target>(
		props: Props,
		keys: Keys & EnsureKeys<Keys, Target>,
	) => {
		// Mirrors `splitProps` presence semantics: only keys the consumer actually
		// passed are picked. A default merged after the props spread (like a
		// generated `id`) must not be clobbered by an `undefined` value for an
		// absent prop.
		const picked = {} as Pick<Props, Keys[number]>;
		const rest = {} as Omit<Props, Keys[number]>;
		const keySet = new Set<string>(keys as readonly string[]);
		for (const key of Object.keys(props as object)) {
			Object.defineProperty(keySet.has(key) ? picked : rest, key, {
				enumerable: true,
				configurable: true,
				get: () => (props as Record<string, unknown>)[key],
			});
		}

		return [picked, rest] as const;
	};
}
