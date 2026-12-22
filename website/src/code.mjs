// Code blocks, with just enough colouring to separate comments, strings and prompts.

export const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const RULES = {
  sh: /(?<c>(?<=^|\s)#.*$)|(?<s>"[^"\n]*"|'[^']*')|(?<k>^(?:npx|npm|tofugraph|tofu|terraform|export|chmod|curl)\b)/gm,
  hcl: /(?<c>#.*$)|(?<s>"[^"\n]*")|(?<k>^\s*(?:terraform|backend|resource|variable|provider)\b)/gm,
  yaml: /(?<c>(?<=^|\s)#.*$)|(?<s>"[^"\n]*"|'[^'\n]*')|(?<k>^[\s-]*[\w_]+(?=:))/gm,
  console: /(?<k>^\$ (?:.*(?:\\|&&)\n)*.*)|(?<c>^\s*# .*$)/gm,
};

export function highlight(text, lang) {
  const rule = RULES[lang];
  if (!rule) return esc(text);
  let out = "";
  let end = 0;
  for (const m of text.matchAll(rule)) {
    const [name] = Object.entries(m.groups).find(([, v]) => v !== undefined);
    out += `${esc(text.slice(end, m.index))}<span class="t-${name}">${esc(m[0])}</span>`;
    end = m.index + m[0].length;
  }
  return out + esc(text.slice(end));
}

/** A code block that scrolls sideways, and can be scrolled with the keyboard. */
export function code(text, lang = "", id = "") {
  const body = text.replace(/\s+$/, "");
  return `<pre tabindex="0"${lang ? ` class="lang-${lang}"` : ""}><code${id ? ` id="${id}"` : ""}>${highlight(body, lang)}</code></pre>`;
}

const ICON = `<svg viewBox="0 0 20 20" aria-hidden="true"><path class="i-copy" d="M7 7V3.500h9.500V13H13M3.500 7H13v9.500H3.500z"/><path class="i-done" d="m4 10.500 4 4 8-9"/></svg>`;

export function copyBlock(id, text, lang, label) {
  return `<div class="copyable">${code(text, lang, id)}<span class="copy"><button type="button" data-copy="${id}" aria-label="${esc(label)}">${ICON}</button><span class="tip" role="status"></span></span></div>`;
}
