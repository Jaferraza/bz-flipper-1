/**
 * Display-name derivation, extracted from `bazaar-adapter.ts` so that
 * `store.ts` can use it without importing the adapter (which imports
 * `numeric.ts` and `profit.ts`, and would otherwise form a cycle).
 *
 * Port of `app.bazaar_adapter.derive_display_name`.
 */

/**
 * Python `str.capitalize()`: first character upper-cased, every other character
 * lower-cased. `str.title()` would upper-case after every non-letter, which is a
 * different (wrong) result for ids like `with-hyphen`.
 */
function capitalizeWord(word: string): string {
  if (word.length === 0) return '';
  return word[0]!.toUpperCase() + word.slice(1).toLowerCase();
}

/**
 * Underscores become spaces, then each word is capitalized. Split on runs of
 * whitespace and drop empties, matching Python's argument-less `str.split()`
 * followed by a `" ".join`.
 *
 * Display only: never feeds back into an item id.
 */
export function deriveDisplayName(itemId: string): string {
  if (!itemId) return '';
  const words = itemId.replace(/_/g, ' ').split(/\s+/).filter((word) => word.length > 0);
  return words.map(capitalizeWord).join(' ');
}
