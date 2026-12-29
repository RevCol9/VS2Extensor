/**
 * Choose only developer-authored literals, before the Webview sees any data.
 * JSON quoting and escaping "<" keep text inside one inline script on both locales.
 * @param {(t: (zh: string, en: string) => string, english: boolean) => string} render
 */
export function localizedScript(render) {
  /** @param {string} value */
  const literal = value => JSON.stringify(value).replaceAll('<', '\\u003c');
  /** @type {string | undefined} */
  let chinese;
  /** @type {string | undefined} */
  let english;
  return (en = false) => {
    if (en) return english ??= render((_, text) => literal(text), true);
    return chinese ??= render(text => literal(text), false);
  };
}
