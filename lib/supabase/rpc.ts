/**
 * A nullable argument for a SQL function. The generated `Args` types
 * (lib/database.types.ts) have no nulls in them, but the functions take
 * them: no page token, no winner yet, no runner-up.
 */
export function nullable<T>(value: T | null): T {
  return value as T;
}
