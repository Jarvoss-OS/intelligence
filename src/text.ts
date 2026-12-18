const ENTITIES: [RegExp, string][] = [[/&nbsp;/g, " "], [/&lt;/g, "<"], [/&gt;/g, ">"], [/&quot;/g, '"'], [/&#39;/g, "'"], [/&amp;/g, "&"]];   // &amp; last, so "&amp;lt;" stays "&lt;"

/** Readable text from HTML: script and style removed, block ends become line breaks, tags dropped, common entities decoded, whitespace tidied. */
export function htmlToText(html: unknown, max = Infinity): string {
  let t = String(html ?? "")
    .replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<br\s*\/?>|<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  for (const [re, to] of ENTITIES) t = t.replace(re, to);
  return t.replace(/[ \t]+/g, " ").replace(/ ?\n\s*/g, "\n").trim().slice(0, max);
}
