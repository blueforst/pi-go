/** Some Windows IMEs and WebKit emit keyCode 229 on the same keystroke
 * that ends composition, after isComposing has already been reset. */
export function isImeKey(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229;
}
