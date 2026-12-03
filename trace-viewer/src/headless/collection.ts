import {
	type CollectionItem,
	type CollectionOptions,
	ListCollection,
} from "@zag-js/collection";

export function createListCollection<T extends CollectionItem>(
	options: CollectionOptions<T>,
): ListCollection<T> {
	return new ListCollection(options);
}

export type { CollectionItem, CollectionOptions, ListCollection };
