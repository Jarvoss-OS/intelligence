import * as cheerio from "cheerio";
import { sha256 } from "./hash";
import { isEmail } from "./validate";
import { hostOf, WebError, type WebClient } from "./web";

const fold = (value: string) => value.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
const words = (value: string) => ` ${fold(value).replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
const publicSourceErrors = new Set(["robots", "bot_wall", "http", "transient", "blocked_host", "unavailable", "too_large"]);
type Contact = { name: string; role: string; email: string | null; source_url: string; verification: "published" | "unresolved" };
const contactKey = (contact: Contact) => contact.email ?? fold(`${contact.name} ${contact.role}`);

export type ResearchRequest = {
  url: string; name: string; identity_url?: string; region?: string; activity?: string;
  discover?: { terms: readonly string[]; region: string };
  contact_role?: string; contact_roles?: readonly string[]; allow_company_contact?: boolean; contact_url?: string; opportunity_evidence?: string; lead_id?: string;
};
type Page = Awaited<ReturnType<WebClient["fetchPage"]>>;

function publishedContacts(page: Page, role: string): Contact[] {
  const $ = cheerio.load(page.html);
  const contacts: Contact[] = [];
  function addContact(name: unknown, job: unknown, address: unknown) {
    if (contacts.length >= 10 || typeof name !== "string" || !name.trim() || typeof job !== "string" || !fold(job).includes(fold(role))) return;
    const value = typeof address === "string" ? address.replace(/^mailto:/i, "").trim().toLowerCase() : "";
    const email = isEmail(value) ? value : null;
    contacts.push({ name: name.trim().slice(0, 100), role: job.trim().slice(0, 100), email, source_url: page.url, verification: email ? "published" : "unresolved" });
  }
  function inspect(value: unknown, depth = 0) {
    if (!value || typeof value !== "object" || depth > 6 || contacts.length >= 10) return;
    if (Array.isArray(value)) {
      for (const item of value.slice(0, 100)) inspect(item, depth + 1);
      return;
    }
    const item = value as Record<string, unknown>;
    if ([item["@type"]].flat().includes("Person")) addContact(item.name, item.jobTitle, item.email);
    for (const key of ["@graph", "employee", "member", "mainEntity"]) inspect(item[key], depth + 1);
  }
  for (const script of $('script[type="application/ld+json"]').slice(0, 20)) {
    try { inspect(JSON.parse($(script).text())); } catch { continue; }
  }
  for (const element of $('[itemscope][itemtype="https://schema.org/Person"], [itemscope][itemtype="http://schema.org/Person"]').slice(0, 20)) {
    const field = (key: string) => $(element).find(`[itemprop="${key}"]`).first();
    const address = field("email");
    addContact(field("name").text(), field("jobTitle").text(), address.attr("href") ?? address.text());
  }
  for (const link of $('a[href^="mailto:" i]').slice(0, 30)) {
    const card = $(link).closest('article, li, .team-member, .contact-card');
    if (!card.length || card.find('a[href^="mailto:" i]').length !== 1) continue;
    const name = card.find('.name, h2, h3, h4').first().text();
    const jobs = card.find('.role, .job-title, p').toArray().map((item) => $(item).text().trim())
      .filter((job) => job.length <= 100 && !job.includes("@") && fold(job).includes(fold(role)));
    if (jobs.length === 1) addContact(name, jobs[0], $(link).attr("href")?.split("?")[0]);
  }
  return [...new Map(contacts.map((c) => [contactKey(c), c])).values()];
}

/** Use the provider's fetched page as the source of facts. Search result titles and snippets are only discovery hints. */
function publishedBusinessName(page: Page) {
  const $ = cheerio.load(page.html);
  const siteName = $('meta[property="og:site_name"]').first().attr("content")?.trim();
  if (siteName && siteName.length <= 300) return siteName;
  function organisation(value: unknown, depth = 0): string | undefined {
    if (!value || typeof value !== "object" || depth > 4) return;
    if (Array.isArray(value)) {
      for (const entry of value.slice(0, 30)) {
        const name = organisation(entry, depth + 1);
        if (name) return name;
      }
      return;
    }
    const entry = value as Record<string, unknown>;
    if ([entry["@type"]].flat().some((type) => typeof type === "string" && /(?:Organization|LocalBusiness|ProfessionalService)$/i.test(type)) &&
        typeof entry.name === "string" && entry.name.trim() && entry.name.trim().length <= 300) return entry.name.trim();
    return organisation(entry["@graph"], depth + 1);
  }
  for (const script of $('script[type="application/ld+json"]').slice(0, 20)) {
    try {
      const name = organisation(JSON.parse($(script).text()));
      if (name) return name;
    } catch { continue; }
  }
}

function publishedPhrase(page: Page, phrases: readonly string[]) {
  const text = `${page.title} ${page.text}`.replace(/\s+/g, " ");
  for (const phrase of phrases) {
    if (!phrase.trim()) continue;
    const literal = phrase.trim().replace(/[.*+?^$${}()|[\]\\]/g, "\\$&").replace(/\s+/g, " ");
    const match = new RegExp(`(?<![\\p{L}\\p{N}])${literal}(?![\\p{L}\\p{N}])`, "iu").exec(text);
    if (match) return match[0];
  }
}

export async function inspectLead(web: WebClient, input: ResearchRequest) {
  const failures: { url: string; reason: string }[] = [];
  const fetched = new Map<string, Page | null>();
  async function fetchSource(url: string) {
    const previous = fetched.get(url);
    if (previous !== undefined) return previous;
    let page = null;
    try { page = await web.fetchPage(url, { strictRobots: true }); }
    catch (error) {
      if (!(error instanceof WebError) || !publicSourceErrors.has(error.kind)) throw error;
      failures.push({ url, reason: error.kind });
    }
    fetched.set(url, page);
    return page;
  }
  const source = await fetchSource(input.url);
  const identity = input.identity_url ? await fetchSource(input.identity_url) : source;
  const companyName = input.discover && identity ? publishedBusinessName(identity) : input.name;
  const activity = input.discover && identity ? publishedPhrase(identity, input.discover.terms) : input.activity;
  let region = input.discover && identity ? publishedPhrase(identity, [input.discover.region]) : undefined;
  let regionSource = region ? identity!.url : null;
  const matched = (page: Page | null, value: string | undefined) => Boolean(page && value?.trim() && fold(`${page.title} ${page.text}`).includes(fold(value)));
  const names = (page: Page | null) => Boolean(page && companyName && /[\p{L}\p{N}]/u.test(companyName) &&
    (input.discover && page === identity || words(`${page.title} ${page.text}`).includes(words(companyName))));
  const identityVerified = names(identity);
  const activityVerified = Boolean(activity?.trim()) && matched(identity, activity);
  const canonical = identityVerified ? identity!.url : source?.url ?? input.url;
  const canLinkIdentity = !input.identity_url || input.url === input.identity_url ||
    (names(source) && source && (hostOf(source.url) === hostOf(canonical) ||
      source.links.some((link) => link.url === canonical)));
  const linked = identityVerified && Boolean(canLinkIdentity);
  let contacts: Contact[] = [];
  const roles = input.contact_roles ?? (input.contact_role?.trim() ? [input.contact_role] : []);
  if (linked && roles.length) {
    const url = input.contact_url ?? identity!.links.find((link) =>
      hostOf(link.url) === hostOf(canonical) && /\b(contact|team|people)\b/i.test(link.text))?.url;
    const contactPage = url && hostOf(url) === hostOf(canonical) ? await fetchSource(url) : null;
    const pages = contactPage && hostOf(contactPage.url) === hostOf(canonical) ? [identity!, contactPage] : [identity!];
    if (input.discover && !region && pages.length > 1) {
      region = publishedPhrase(pages[1], [input.discover.region]);
      if (region) regionSource = pages[1].url;
    }
    contacts = [...new Map(roles.flatMap((role) => pages.flatMap((page) => publishedContacts(page, role))).map((c) => [contactKey(c), c])).values()];
    if (input.discover) {
      const domain = hostOf(canonical)?.replace(/^www\./, "");
      contacts = contacts.filter((contact) => contact.email?.split("@")[1] === domain);
    }
    if (input.allow_company_contact && !contacts.some((contact) => contact.email)) {
      for (const page of pages) {
        const $ = cheerio.load(page.html);
        const email = $('a[href^="mailto:" i]').toArray().map((link) =>
          ($(link).attr("href") ?? "").slice(7).split("?")[0].trim().toLowerCase())
          .find((address) => isEmail(address) && address.split("@")[1] === hostOf(canonical)?.replace(/^www\./, "")
            && /^(hello|info|contact|office|enquiries|admin|team)@/.test(address));
        if (!email) continue;
        contacts.push({ name: "", role: "Business contact", email, source_url: page.url, verification: "published" });
        break;
      }
    }
  }
  const opportunity = [source, identity].find((page) => matched(page, input.opportunity_evidence));
  const evidence = {
    source_url: source?.url ?? input.url, identity_url: linked ? identity!.url : null,
    verification: !source || !identity ? "source_unavailable" : linked && activityVerified ? "verified" : "discovered",
    activity_evidence: linked && activityVerified ? activity : null,
    ...(input.discover ? { region_evidence: region ?? null, region_source: regionSource } : {}),
    opportunity: linked && opportunity ? { status: "confirmed", source_url: opportunity.url, published_text: input.opportunity_evidence } : { status: "potential" },
    contacts, contact_status: roles.length
      ? contacts.some((c) => c.email) ? contacts.some((c) => !c.email) ? "partial" : "verified" : "unresolved"
      : null,
    contact_role: input.contact_role ?? null, failures,
    source_hash: source?.hash ?? null, identity_hash: identity?.hash ?? null,
  };
  const { source_hash: _sourceHash, identity_hash: _identityHash, ...decision } = evidence;
  return { companyName, canonical: linked ? canonical : source?.url ?? input.url, evidence, hash: sha256(JSON.stringify(decision)) };
}
