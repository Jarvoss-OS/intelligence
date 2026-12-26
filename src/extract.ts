// Deterministic extraction of what a page is about: main text without navigation and advertisements, tables, metadata and structured data. No model is involved.
import * as cheerio from "cheerio";

const CHROME = "script, style, noscript, template, svg, iframe, form, nav, aside, footer, [role=navigation], [role=banner], [role=contentinfo], [role=complementary], [aria-hidden=true], [hidden]";
const AD = /^(ad|ads|adsbygoogle|advert|advertisement|ad-(slot|banner|container|unit|wrapper)|cookie-(banner|consent|notice)|sidebar|newsletter-signup|breadcrumbs?)$/i;
const BLOCK = "p, div, section, article, li, tr, h1, h2, h3, h4, h5, h6, br, pre, blockquote";
const clip = (v: unknown, n: number) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, n);

export type Extracted = { content: string; tables: string[][][]; metadata: Record<string, string>; structured_data: unknown[] };

export function extractContent(html: string, baseUrl = "", maxChars = 60_000): Extracted {
  const $ = cheerio.load(html || "");

  const structured_data: unknown[] = [];
  let budget = 100_000;
  $('script[type="application/ld+json"]').each((_, el) => {
    const raw = $(el).text();
    if (structured_data.length >= 20 || raw.length > budget) return;
    try { structured_data.push(JSON.parse(raw)); budget -= raw.length; } catch { /* a broken block is skipped */ }
  });

  const meta = (selector: string) => clip($(selector).first().attr("content"), 1000);
  let canonical = "";
  try { const href = $('link[rel="canonical"]').attr("href"); if (href) canonical = new URL(href, baseUrl || undefined).href; } catch { /* unusable */ }
  const metadata = Object.fromEntries(Object.entries({
    title: clip($("title").first().text(), 300) || meta('meta[property="og:title"]'),
    description: meta('meta[name="description"]') || meta('meta[property="og:description"]'),
    canonical_url: canonical.slice(0, 1000),
    language: clip($("html").attr("lang"), 20),
    site_name: meta('meta[property="og:site_name"]'),
    author: meta('meta[name="author"]'),
    published: meta('meta[property="article:published_time"]'),
    image: meta('meta[property="og:image"]'),
  }).filter(([, v]) => v));

  $(CHROME).remove();
  $("header").filter((_, el) => !$(el).closest("main, article").length).remove();
  $("[class], [id]").filter((_, el) => !$(el).is("html, body, main, article") && [...String($(el).attr("class") ?? "").split(/\s+/), $(el).attr("id") ?? ""].some((t) => AD.test(t))).remove();

  const tables: string[][][] = [];
  $("table").slice(0, 20).each((_, t) => {
    const rows = $(t).find("tr").slice(0, 200).toArray()
      .filter((r) => $(r).closest("table")[0] === t)
      .map((r) => $(r).children("th, td").slice(0, 30).toArray().map((c) => clip($(c).text(), 500)));
    if (rows.some((r) => r.some(Boolean))) tables.push(rows);
  });

  $(BLOCK).after("\n");
  const main = $("main, [role=main]").first(), articles = $("article");
  const lines = (s: string) => s.replace(/[^\S\n]+/g, " ").replace(/ ?\n\s*/g, "\n").trim();
  let content = lines((main.length ? main : articles.length === 1 ? articles : $("body")).text());
  if (!content) content = lines($("body").text());
  return { content: content.slice(0, maxChars), tables, metadata, structured_data };
}
