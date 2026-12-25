/** Makes `%`, `_` and `\\` in user input match themselves inside a LIKE pattern. */
export function escapeLikePattern(input: string): string {
  return input.replace(/[\\%_]/g, '\\$&');
}
