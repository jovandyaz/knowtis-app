/**
 * `value` as JSON whose strings and keys Postgres accepts in `text` and `jsonb`: without NUL, and with
 * each unpaired surrogate replaced by U+FFFD. A key that repeats a clean one once cleaned is dropped,
 * so what is stored under a clean key is what was read under it. Clean text is unchanged.
 */
export function toStorableText<T>(value: T): T {
  return JSON.parse(JSON.stringify(value, storableEntry));
}

function storableEntry(_key: string, value: unknown): unknown {
  if (typeof value === 'string') {
    return storableString(value);
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, entry]) => {
      const storable = storableString(key);
      return storable !== key && Object.hasOwn(value, storable)
        ? []
        : [[storable, entry]];
    })
  );
}

function storableString(text: string): string {
  return text.replaceAll('\0', '').toWellFormed();
}
