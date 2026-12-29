// AIMoney lead collector (worker, 2026-10-16). Fetches public listings of
// paid work for Victor to review: expert and AI-training roles (Mercor,
// Alignerr), paid studies (User Interviews), cash bounties (GitHub/Algora)
// and Norwegian consulting (Kons, Finn). A plain keyword fit (no AI call)
// keeps leads with fit >= 6, and the best 30 per source go to D1 through the
// shared upsert, which never touches a human's status or notes. Every pass
// logs one agent_runs row (agent 'leads-v1') naming each source's outcome.
//
// Free-plan limits: 10 ms CPU and 50 subrequests per invocation. Each cron
// expression therefore runs one small group (CRON_GROUPS), and a pass makes
// at most MAX_FETCHES external requests, six at a time, leaving room for its
// handful of D1 calls.
import { LEAD_UPSERT_SQL, leadScore, leadUpsertArgs, normalizeLead, parseAmount, slugify } from "./lib.js";

export const LEADS_AGENT = "leads-v1";
export const MIN_FIT = 6;
export const MAX_PER_SOURCE = 30;
export const EXPIRE_DAYS = 14;
const MAX_FETCHES = 40;
const MAX_PARALLEL = 6; // Workers keep at most six connections open at once
const MAX_DETAIL_FETCHES = 10; // GitHub comment pages or Kons pages per run
const FETCH_TIMEOUT_MS = 8000;
const STUCK_RUN_MINUTES = 30;
const LEAD_UA = "aimoney-lab/0.2 lead-collector (private job search; read-only, a few requests a day)";

// One group per cron expression (UTC). worker/wrangler.toml and the deploy
// pins in deploy/worker-delivery.json and .mjs list the same expressions.
export const CRON_GROUPS = {
  "13 */6 * * *": ["alignerr", "userinterviews", "github", "finn"],
  "33 */6 * * *": ["mercor"], // alone: its 1.2 MB response is the heaviest parse
  "53 5,17 * * *": ["kons"],
};
export const cronSources = (cron) => (Object.hasOwn(CRON_GROUPS, String(cron)) ? CRON_GROUPS[String(cron)] : null);

const listOf = (v) => (Array.isArray(v) ? v : []);
const oneLine = (v, max = 300) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, max);

// Deadlines are Oslo dates: Kons stores "21 Oct" as 2026-10-20T22:00Z.
const OSLO_DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Oslo", year: "numeric", month: "2-digit", day: "2-digit" });
function osloDate(v) {
  const t = typeof v === "number" ? v : Date.parse(String(v || ""));
  if (!Number.isFinite(t)) return "";
  const p = Object.fromEntries(OSLO_DAY.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

// ---- Fit ----
// How well a lead matches Victor: Oslo, Norway (EEA), remote; native
// Norwegian, fluent English and Russian; Python automation, scraping, data
// pipelines and LLM work, Power BI, Cloudflare and JavaScript. Plain keyword
// rules, so every score has a reason a human can read in fit_note.
const BASE_FIT = { labeling: 5, study: 6, bounty: 5, consulting: 4, gig: 4 };

// Whole words in lowercased text. \b alone misses words next to æ, ø and å;
// a Latin and Cyrillic letter range does not, at half the cost of \p{L}
// (the fit runs ~300 times per Mercor pass inside a 10 ms CPU budget).
const LETTER = "a-z0-9\\u00c0-\\u024f\\u0400-\\u04ff";
const words = (alts) => new RegExp(`(?<![${LETTER}])(?:${alts})(?![${LETTER}])`);
const COUNTRY = "us|u\\.s\\.a?\\.?|usa|united states|america|american|uk|u\\.k\\.|united kingdom|britain|british|canada|canadian|australia|australian|india|indian|brazil|brazilian|mexico|mexican|germany|france|spain|italy|japan|philippines|nigeria|south africa|latam|latin america|north america";
const ABROAD_PLACE = words(`(${COUNTRY}|bay area|california|new york|texas|london|toronto|san francisco|seattle|boston|chicago)`);
const OPEN_PLACE = words("norway|norge|europe|eea|nordic|nordics|scandinavia|worldwide|global|anywhere|international|emea");
// "US-based" is left out on purpose: it mostly describes the client company.
const RESTRICTED = new RegExp(`(?<![${LETTER}])(?:(${COUNTRY})[- ](?:only|residents?|citizens?)|(?:only|residents?) (?:in|of|from) (?:the )?(${COUNTRY}))(?![${LETTER}])|[[(](?:remote[ ,-]*)?(${COUNTRY})(?: region| only)?[\\])]`);
const OSLO_AREA = words("oslo|bærum|baerum|fornebu|lysaker|sandvika|asker|lillestrøm|kjeller|skedsmo|lørenskog|strømmen|nittedal|ski|skøyen|nydalen|helsfyr|bjørvika|majorstuen|ullern|ullevål");
const FULL_REMOTE = words("remote|fjernarbeid|hjemmekontor|work from home");
const IN_PERSON = words("in[- ]person|in[- ]store|on[- ]?site|store locations?|local stores?|in[- ]home");

const NORWEGIAN = words("norwegian|norsk|bokmål|bokmal|nynorsk");
const RUSSIAN = words("russian|russisk|русский|русского|русском");
const OTHER_LANGUAGE = words("german|spanish|french|italian|portuguese|dutch|flemish|polish|czech|slovak|slovenian|hungarian|romanian|bulgarian|serbian|croatian|bosnian|albanian|greek|turkish|ukrainian|belarusian|lithuanian|latvian|estonian|finnish|swedish|danish|icelandic|hebrew|arabic|persian|farsi|urdu|hindi|bengali|bangla|punjabi|gujarati|marathi|tamil|telugu|kannada|malayalam|odia|odiya|oriya|assamese|nepali|sinhala|mandarin|chinese|cantonese|japanese|korean|thai|vietnamese|indonesian|malay|tagalog|filipino|swahili|amharic|yoruba|igbo|hausa|zulu|afrikaans|kazakh|uzbek|georgian|armenian|azerbaijani|mongolian|khmer|burmese");

// Skills add up to +4 at most, so a lead that names every tool cannot outrank
// a Norwegian-language role on keywords alone.
const SKILLS = [
  [words("python|django|fastapi|flask|pandas|pytest|web ?scraping|scraping|scrapers?|automation|automatisering|rpa|etl"), 3, "Python and automation"],
  [words("ai safety|ai training|ai trainers?|ai tutors?|red[- ]?team(?:er|ers|ing)?|rlhf|prompt engineer(?:ing)?|model evaluation|ai evaluat\\w*|llm evaluat\\w*|evaluations? role|annotat\\w*|data labell?ing"), 3, "AI training and evaluation"],
  [words("llms?|ai integration|ai agents?|agentic|chatbots?|rag|langchain|openai|generative ai"), 2, "LLM integration"],
  [words("power ?bi|business intelligence|bi[- ](?:developer|utvikler|analyst|analytiker|consultant|konsulent)|dashboards?|sql|data ?engineer(?:ing)?|dataingeniør|data ?analy(?:st|sts|sis|tics)|dataanalyti\\w*|data ?pipelines?|data ?warehouse|datavarehus|dataplattform|data ?platform|analytics|tableau"), 2, "data and BI"],
  [words("software|coding|code review|programming|programmers?|developers?|utviklere?|systemutviklere?|backend|back-end|frontend|front-end|full[- ]?stack|javascript|typescript|node(?:\\.js)?|npm|react|cloudflare|web ?development"), 2, "software and coding"],
  [words("integrations?|integrasjon(?:er)?|ehf|peppol|e-?faktura|apis?"), 2, "integration and EHF"],
  [words("machine learning|deep learning|ml|nlp"), 1, "machine learning"], // next to his LLM work, not his core
];
// Specialist software work outside his stack.
const SPECIALTY = words("sikkerhetsarkitekt\\w*|sikkerhetsrådgiv\\w*|cybersecurity|cyber security|offensive security|security research\\w*|penetration test\\w*|pentest\\w*|vulnerabilit\\w*|malware|reverse engineer\\w*|soc|firmware|hardware|embedded|fpga|asic|semiconductors?|android|ios|game dev\\w*|unity|unreal|autocad|solidworks");
// Credential roles cap the fit, whatever else they mention.
const CREDENTIALS = [
  [words("md|m\\.d\\.|physicians?|doctors?|nurses?|nursing|medical|medicine|clinical|clinicians?|pharmacists?|pharmacy|dentists?|dental|radiolog\\w*|oncolog\\w*|urolog\\w*|cardiolog\\w*|pediatric\\w*|paediatric\\w*|psychiatr\\w*|surgeons?|surgery|veterinar\\w*|lege|sykepleiere?"), 2, "needs a medical credential"],
  [words("lawyers?|attorneys?|litigat\\w*|legal|law|paralegals?|jd|juris doctor|advokat\\w*|jurist\\w*"), 2, "needs a legal credential"],
  [words("finance|financial|accountants?|accounting|cpa|cfa|actuar\\w*|auditors?|investment banking|private equity|equity research|tax|revisor\\w*|regnskap\\w*"), 3, "needs a finance background"],
  [words("ph\\.?d|physicists?|physics|chemists?|chemistry|biolog\\w*|biochem\\w*|neuroscien\\w*|genetic\\w*|ecolog\\w*|astronom\\w*|geolog\\w*|mathematicians?|materials science|stem|research scientists?|life, physical, and social science"), 3, "needs a science degree"],
];
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Trades outside software, data, automation and language work. Kept identical
// to OTHER_PROFESSION_ALLOW / OTHER_PROFESSION_TERMS in scripts/push_cockpit.py.
export const OTHER_PROFESSION_ALLOW = [
  "software architect", "data architect", "solution architect", "solutions architect",
  "cloud architect", "systems architect", "system architect", "enterprise architect",
  "platform architect", "technical architect", "network architect", "application architect",
  "integration architect", "ai architect", "ml architect", "it architect",
];
export const OTHER_PROFESSION_TERMS = [
  "dermatologist", "dermatology", "physician", "physicians", "doctor", "doctors",
  "nurse", "nurses", "nursing", "clinician", "clinicians", "clinical", "medical",
  "medicine", "mental health", "therapist", "therapists", "therapy", "psychologist",
  "psychologists", "psychiatrist", "psychiatrists", "psychiatry", "pharmacist",
  "pharmacists", "pharmacy", "dentist", "dentists", "dental", "orthodontist",
  "optometrist", "radiologist", "radiology", "oncologist", "oncology", "cardiologist",
  "cardiology", "neurologist", "neurology", "pediatrician", "pediatricians",
  "pediatric", "paediatric", "surgeon", "surgeons", "surgery", "anesthesiologist",
  "gynecologist", "obstetrician", "midwife", "paramedic", "paramedics", "veterinarian",
  "veterinarians", "veterinary", "dietitian", "nutritionist", "physiotherapist",
  "physical therapist", "chiropractor", "pathologist", "urologist", "ophthalmologist",
  "endocrinologist", "podiatrist", "audiologist", "speech pathologist",
  "healthcare provider", "healthcare worker", "healthcare clinician",
  "lege", "sykepleier", "sykepleiere", "tannlege",
  "caregiver", "caregivers", "social worker", "social workers", "childcare",
  "eldercare", "home care", "counselor", "counselors", "counsellor", "counsellors",
  "caseworker", "hospice", "personal care", "foster care",
  "lawyer", "lawyers", "attorney", "attorneys", "paralegal", "paralegals",
  "litigator", "litigation", "legal", "law", "juris doctor", "barrister", "solicitor",
  "notary", "judge", "magistrate", "advokat", "jurist", "patent attorney", "patent agent",
  "accounting", "accountant", "accountants", "bookkeeper", "bookkeepers", "bookkeeping",
  "quickbooks", "xero", "cpa", "cfa", "actuary", "actuarial", "auditor", "auditors",
  "tax preparer", "tax specialist", "tax advisor", "tax accountant", "taxation",
  "investment banking", "private equity", "equity research", "wealth management",
  "financial advisor", "financial planner", "mortgage", "underwriter",
  "claims adjuster", "revisor", "regnskapsfører", "regnskap",
  "teacher", "teachers", "teaching", "professor", "professors", "lecturer", "lecturers",
  "kindergarten", "elementary school", "high school", "middle school", "k-12",
  "school counselor", "special education", "curriculum developer", "curriculum designer",
  "classroom", "educator", "educators", "lærer",
  "salon", "barber", "hairstylist", "hairdresser", "esthetician", "aesthetician",
  "cosmetologist", "cosmetology", "makeup artist", "manicurist", "nail technician",
  "massage therapist", "spa manager", "spa therapist", "front-desk", "front desk",
  "receptionist", "concierge", "hotel manager", "housekeeper", "housekeeping",
  "bartender", "barista", "waiter", "waitress", "sommelier", "flight attendant",
  "travel agent", "event planner", "wedding planner", "florist", "frisør",
  "chef", "chefs", "line cook", "prep cook", "sous chef", "head cook", "culinary",
  "baker", "bakery", "pastry", "butcher", "restaurant manager", "restaurant server",
  "restaurant staff", "food service", "catering", "caterer", "kitchen manager",
  "food safety", "food scientist", "kokk",
  "architect", "architectural", "building architecture", "interior architecture",
  "landscape architecture", "interior visualization", "interior design",
  "interior designer", "urban planner", "urban planning", "civil engineer",
  "civil engineering", "structural engineer", "structural engineering",
  "construction", "carpenter", "carpentry", "plumber", "plumbing", "electrician",
  "bricklayer", "masonry", "roofer", "roofing", "welder", "welding", "hvac",
  "machinist", "millwright", "surveyor", "surveying", "real estate", "realtor",
  "property manager", "quantity surveyor", "site superintendent", "tømrer",
  "rørlegger", "elektriker", "snekker", "byggeleder", "bygningsarkitekt",
  "landskapsarkitekt", "interiørarkitekt",
  "mechanic", "mechanics", "mechanical engineer", "mechanical engineering",
  "automotive", "crash testing", "cfd", "meshing", "finite element", "fea",
  "aerospace", "aeronautical", "avionics", "chemical engineer", "chemical engineering",
  "petroleum engineer", "mining engineer", "nuclear engineer", "biomedical engineer",
  "marine engineer", "metallurgy", "metallurgist", "geotechnical", "industrial engineer",
  "manufacturing engineer", "cnc", "robotics hardware", "electromechanical",
  "mechatronics", "mekaniker", "bilmekaniker",
  "ic design", "rtl design", "rtl verification", "rtl & verification", "asic", "fpga",
  "verilog", "systemverilog", "vhdl", "vlsi", "semiconductor", "semiconductors",
  "pcb", "printed circuit", "embedded hardware", "analog design", "mixed-signal",
  "rf engineer", "silicon verification", "microelectronics", "chip design",
  "cobol", "fortran", "mainframe",
  "3d artist", "3d product", "3d modeling", "3d modeler", "3d animation",
  "visualization artist", "visualization specialist", "blender", "cad", "autocad",
  "solidworks", "maya", "cinema 4d", "houdini", "editorial", "document designer",
  "deck designer", "graphic designer", "graphic design", "visual designer",
  "brand designer", "motion designer", "motion graphics", "illustrator",
  "graphic illustration", "book illustration", "animator", "character animation",
  "2d animation", "video editor", "video editing", "videographer", "photographer",
  "photography", "photo editor", "art director", "creative director", "copywriter",
  "copywriting", "journalist", "journalism", "screenwriter", "filmmaker", "film editor",
  "fashion designer", "fashion design", "industrial designer", "packaging designer",
  "instructional designer", "lighting designer", "jewelry designer", "floral designer",
  "presentation designer", "sound designer", "voice actor", "voiceover", "voice-over",
  "music", "music production", "musician", "musicians", "composer", "songwriter",
  "audio engineer", "mixing engineer", "mastering engineer", "music producer",
  "music theory", "vocalist", "singer", "dj", "orchestra", "pianist", "guitarist",
  "violinist", "drummer",
  "salesperson", "sales rep", "sales representative", "sales manager", "sales associate",
  "sales executive", "sales specialist", "account executive", "business development rep",
  "sdr", "bdr", "cold caller", "telemarketer", "marketer", "marketers",
  "digital marketer", "marketing manager", "marketing specialist", "marketing coordinator",
  "content marketer", "growth marketer", "email marketer", "brand manager",
  "social media manager", "seo specialist", "media buyer", "recruiter", "recruiting",
  "talent acquisition", "human resources", "hr manager", "hr generalist",
  "customer support", "customer service", "call center", "retail sales",
  "retail associate", "retail manager", "retail clerk", "cashier", "store manager",
  "merchandiser", "warehouse worker", "warehouse associate", "warehouse manager",
  "warehouse operator", "forklift", "truck driver", "delivery driver", "courier",
  "salgsleder", "salgskonsulent", "selger", "selgere",
  "intern", "internship", "internships", "apprentice", "apprenticeship",
  "australian english", "british english", "canadian english", "indian english",
  "irish english", "new zealand english", "south african english",
  "singaporean english", "scottish english",
];
export const OWN_WORK_TERMS = [
  "software engineer", "software engineers", "software developer", "software developers",
  "web developer", "web developers", "app developer", "app developers",
  "data scientist", "data scientists", "data engineer", "data engineers",
  "data analyst", "data analysts", "analytics engineer", "analytics engineers",
  "machine learning engineer", "machine learning engineers",
  "ml engineer", "ml engineers", "ai engineer", "ai engineers",
  "backend", "back-end", "frontend", "front-end",
  "full-stack", "full stack", "fullstack", "devops",
  "python", "typescript", "javascript",
  "utvikler", "utviklere", "systemutvikler", "dataingeniør", "dataanalytiker",
];
const ENTRY_LEVEL_RE = words("intern|internship|internships|apprentice|apprenticeship");
const OWN_WORK_RE = words(OWN_WORK_TERMS.map(escapeRegex).join("|"));
const OTHER_PROFESSION_ALLOW_RE = new RegExp(`(?<![${LETTER}])(?:${OTHER_PROFESSION_ALLOW.map(escapeRegex).join("|")})(?![${LETTER}])`, "g");
const OTHER_PROFESSION_RE = words(OTHER_PROFESSION_TERMS.map(escapeRegex).join("|"));
export function isOtherProfession(text) {
  const low = String(text || "").toLowerCase();
  if (ENTRY_LEVEL_RE.test(low)) return true;
  if (OWN_WORK_RE.test(low)) return false;
  const clean = low.replace(OTHER_PROFESSION_ALLOW_RE, " ");
  return OTHER_PROFESSION_RE.test(clean);
}

const FIELD = words("electrical|elektro\\w*|elkraft|mechanical|mekanisk\\w*|mekatronikk|hvac|cnc|welding|sveis\\w*|offshore|subsea|pipeline engineers?|plumb\\w*|warehouse|lager\\w*|logistikk|logistics|forklift|montør\\w*|energimontør\\w*|maskinarbeider\\w*|salg\\w*|selgere?|sales|instrument\\w*|inspection|inspeksjon\\w*|telecom engineers?");
const CLEARANCE = words("sikkerhetsklarer\\w*|klarer(?:ing|es) til|security clearance|nato secret|hemmelig|clearance");
const SENIOR = words("senior|principal|lead|leder|sjef|head of|director|direktør|manager|prosjektleder|delprosjektleder|arkitekt|architect");
const MANAGEMENT = words("(?:avdelings)?direktør|directors?|head of|chief|ceo|cto|cfo|avdelingsledere?|department managers?");
const HARDWARE_REQUIREMENT = words("macbook|macos|apple silicon|vmware fusion");
const TALENT_POOL = words("talent network|talent pool|future opportunities|expression of interest");
const FOREIGN_TARGET = /(?:^|[.!?]\s+)(Austin|Singapore|São Paulo|Amsterdam|Berlin|Sydney|Toronto|Bangalore|London|New York|Boston)(?:[’']s|[- ]based)|engineers in (New York|Austin|London|Singapore) wanted/i;
const STUDY_AUDIENCE = words("moms?|mothers?|parents? of|your (?:teen|teens|child|children|kids?)|teens?|teenagers?|teachers?|educators?|nurses?|physicians?|doctors?|clinicians?|pharmacists?|(?<!/)hr|human resources|audit\\w*|accountants?|fraud investigators?|investigators?|construction|home improvement|contractors?|repair shops?|automotive repair|mechanics?|higher ed|campus|administrators?|voters?|contact center|patients?|caregivers?|pregnant|veterans?|retirees?|farmers?|truck drivers?|legal|lawyers?|attorneys?|decision[- ]makers?|sustainability|workforce");
const STUDY_TECH = words("developers?|engineers?|software|it professionals?|data|analytics|ai tools?|chatgpt|llms?|automation|saas|programmers?");
const OTHER_STACK = words("rust|cargo|golang|c\\+\\+|cpp|haskell|scala|solidity|zig|elixir|erlang|ocaml|kotlin|swift|objective-c|dart|flutter|c#|\\.net|java|php|ruby|perl|lua|julia|fortran|cobol|verilog|vhdl");

const capFirst = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
const sentence = (parts) => capFirst(parts.filter(Boolean).join(", ")) + ".";
function countryName(raw) {
  const c = String(raw || "").replace(/\./g, "");
  if (/^(us|usa|united states|america|american)$/.test(c)) return "the US";
  if (/^(uk|united kingdom|britain|british)$/.test(c)) return "the UK";
  return c.split(" ").map(capFirst).join(" ");
}

// facts: { kind, text (all the source says), role (title and domain: where
// credentials, field and seniority are read, so a passing word in a
// description cannot sink a role), place, onsite, remote, onlyIn (eligible
// country codes without NOR), notNorway, adjust: [[delta, why], ...] }.
// Returns { fit 1-10, fit_note }: one short sentence saying why.
export function leadFit(facts) {
  const f = facts && typeof facts === "object" ? facts : {};
  const kind = Object.hasOwn(BASE_FIT, f.kind) ? f.kind : "gig";
  const text = String(f.text || "").toLowerCase();
  const role = f.role ? String(f.role).toLowerCase() : text;
  const placeLow = oneLine(f.place, 120).toLowerCase();
  const full = oneLine(f.place, 120);
  const place = full.length > 40 ? `${full.slice(0, 40).replace(/[\s,;–-]+\S*$/, "")}…` : full;
  const stop = (fit, why) => ({ fit, fit_note: sentence([why]) });

  // Where he cannot work ends the check.
  if (listOf(f.onlyIn).length) {
    const list = listOf(f.onlyIn);
    return stop(1, `open only to ${list.slice(0, 3).join(", ")}${list.length > 3 ? " and more" : ""}`);
  }
  if (f.notNorway) return stop(1, "not open to Norway");
  if (f.onsite && !f.remote && !OSLO_AREA.test(placeLow)) {
    const where = kind === "study" ? "in person" : "on site";
    return stop(kind === "study" ? 1 : 2, place ? `${where} in ${place}` : where);
  }
  let soft = "";
  const abroad = place && !OPEN_PLACE.test(placeLow) ? ABROAD_PLACE.exec(placeLow) : null;
  if (abroad) {
    if (!/prefer/.test(placeLow)) return stop(1, `restricted to ${countryName(abroad[1])}`);
    soft = `prefers ${countryName(abroad[1])}`;
  }
  const restricted = RESTRICTED.exec(text);
  if (restricted) return stop(1, `restricted to ${countryName(restricted[1] || restricted[2] || restricted[3])}`);
  if (kind === "study" && IN_PERSON.test(text)) return stop(1, "in person");

  let fit = BASE_FIT[kind];
  let cap = 10;
  let capWhy = "";
  const pos = [];
  const neg = [];
  for (const [d, why] of listOf(f.adjust)) {
    fit += d;
    (d >= 0 ? pos : neg).push(why);
  }
  if (kind === "labeling" || kind === "consulting" || kind === "gig") {
    for (const [re, max, why] of CREDENTIALS) if (max < cap && re.test(role)) { cap = max; capWhy = why; }
    if (3 < cap && isOtherProfession(role)) { cap = 3; capWhy = "needs another profession"; }
  }
  if (kind === "consulting" && MANAGEMENT.test(role)) { cap = 3; capWhy = "requires a management background"; }
  if (kind === "labeling" && HARDWARE_REQUIREMENT.test(role)) { cap = 4; capWhy = "requires Mac hardware or macOS experience"; }
  if (kind === "labeling" && TALENT_POOL.test(role)) { cap = 5; capWhy = "talent pool, no current paid assignment confirmed"; }
  if (kind === "study") {
    const aud = STUDY_AUDIENCE.exec(text);
    if (aud) { cap = 3; capWhy = `aimed at ${aud[0] === "hr" ? "HR" : aud[0]}`; }
  }
  // A language bonus only where the work is in that language: a consulting
  // brief that asks for Norwegian is the norm here, not a special fit. A role
  // in another language is closed to him however well the rest matches.
  if (kind === "labeling" || kind === "study") {
    if (NORWEGIAN.test(text)) { fit += 4; pos.push("Norwegian language"); }
    else if (RUSSIAN.test(text)) { fit += 4; pos.push("Russian language"); }
    else {
      const lang = OTHER_LANGUAGE.exec(text);
      if (lang && cap > 3) { cap = 3; capWhy = `needs ${capFirst(lang[0])}`; }
    }
  }
  if (kind === "study") {
    if (STUDY_TECH.test(text)) { fit += 1; pos.push("tech audience"); }
  } else {
    let add = 0;
    for (const [re, w, why] of SKILLS) if (re.test(text)) { add += w; pos.push(why); }
    fit += Math.min(4, add);
    if (FIELD.test(role)) { fit -= 3; neg.push("outside his field"); }
    if (SPECIALTY.test(role)) { fit -= 2; neg.push("specialist work outside his stack"); }
  }
  if (kind === "consulting" || kind === "gig") {
    if (CLEARANCE.test(text)) { fit -= 2; neg.push("needs security clearance"); }
    if (f.onsite && !f.remote && SENIOR.test(role)) { fit -= 1; neg.push("senior on-site role"); }
  }
  if (soft) { fit -= 2; neg.push(soft); }
  const natural = Math.max(1, Math.min(10, Math.round(fit)));
  if (natural > cap) return stop(cap, capWhy);
  const parts = [...pos.slice(0, 2), ...neg.slice(0, 2)];
  if (kind === "study") {
    return { fit: Math.min(5, natural), fit_note: sentence(["online study", ...parts, "Norway and participant eligibility unverified"]) };
  }
  const tail = kind === "bounty" ? "" : f.remote ? "remote" : place ? `on site in ${place}` : "";
  return { fit: natural, fit_note: sentence([...(parts.length ? parts : ["no skill match"]), tail]) };
}

// ---- Parsers: one pure function per source, response -> raw leads ----

// Mercor: ~300 listings in one 1.2 MB response, two thirds of it
// descriptions. The fit reads only title and domain: the titles name every
// language role, and running the rules over descriptions cost most of the
// 10 ms CPU budget while adding noise ("train and evaluate AI agents").
const MONTHS = "january february march april may june july august september october november december".split(" ");
function applicationDeadline(description) {
  const text = String(description || "").replace(/[*_]/g, "");
  const m = /applications?\s+(?:close|deadline)(?:\s+(?:on|is))?\s*[:–-]?\s*(?:[a-z]+,\s*)?(january|february|march|april|may|june|july|august|september|october|november|december)\s+(\d{1,2}),?\s+(\d{4})/i.exec(text);
  if (!m) return "";
  const day = `${m[3]}-${String(MONTHS.indexOf(m[1].toLowerCase()) + 1).padStart(2, "0")}-${m[2].padStart(2, "0")}`;
  return Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day ? day : "";
}

export function parseMercor(json) {
  const out = [];
  for (const l of listOf(json && json.listings)) {
    if (!l || typeof l !== "object" || !l.title) continue;
    const id = String(l.listingId || "");
    if (!/^[\w-]{6,80}$/.test(id)) continue;
    if ((l.status && l.status !== "active") || l.isPrivate || l.disableApplications || l.deletedAt) continue;
    const eligible = [l.eligibleLocation, l.eligibleResidenceLocation].filter((x) => listOf(x).length);
    const remote = l.workArrangement === "remote";
    let fit = leadFit({
      kind: "labeling",
      text: `${l.title} | ${l.listingDomain || ""}`,
      place: l.location || "",
      onsite: Boolean(l.workArrangement) && !remote,
      remote,
      onlyIn: eligible.find((x) => !x.includes("NOR")) || null,
      notNorway: [l.ineligibleLocation, l.ineligibleResidenceLocation].some((x) => listOf(x).includes("NOR")),
    });
    if (fit.fit >= MIN_FIT) {
      const description = String(l.description || "").replace(/[*_]/g, "");
      if (/standing listing|not a specific job opening|this listing does not accept or reject candidates/i.test(description))
        fit = { fit: 5, fit_note: "Standing talent pool, no current paid assignment confirmed." };
      else if (/full[- ]time engagement|must be able to commit to full[- ]time/i.test(description))
        fit = { fit: 5, fit_note: "Requires full-time engagement, not flexible side work." };
      else if (/complex (?:physical products|real-world hardware)|hardware and electromechanical|database-engine internals|database-systems PhD/i.test(description))
        fit = { fit: 3, fit_note: "Requires specialist hardware or database-engine experience." };
      const restricted = RESTRICTED.exec(description.toLowerCase());
      if (restricted) fit = { fit: 1, fit_note: sentence([`restricted to ${countryName(restricted[1] || restricted[2] || restricted[3])}`]) };
    }
    out.push({ source: "mercor", kind: "labeling", external_id: id, title: l.title,
      url: `https://work.mercor.com/jobs/${id}`, deadline: applicationDeadline(l.description), ...mercorPay(l.rateMin, l.rateMax, l.payRateFrequency), ...fit });
  }
  return out;
}

const dollars = (n) => (n >= 10000 && n % 1000 === 0 ? `${n / 1000}k` : String(Math.round(n * 100) / 100));
// Preserve advertised pay units. Annual-to-hourly conversion is an estimate
// owned by ranking, never an advertised hourly rate.
function mercorPay(rateMin, rateMax, freq) {
  const lo = Math.max(0, Number(rateMin) || 0);
  const hi = Math.max(lo, Number(rateMax) || 0);
  if (!lo) return { pay_text: "" };
  const range = hi > lo ? `$${dollars(lo)}-${dollars(hi)}` : `$${dollars(lo)}`;
  const mid = (lo + hi) / 2;
  if (freq === "hourly") return { pay_text: `${range}/hr`, hourly_usd: Math.round(mid) };
  if (freq === "yearly") return { pay_text: `${range} per year` };
  if (freq === "per-task") return { pay_text: `${range} per task` };
  if (freq === "one-time") return { pay_text: `${range} one-time` };
  return { pay_text: range };
}

// Alignerr repeats roles by country. Key on title and prefer a generic or
// Norway-compatible variant rather than the first foreign landing page.
export function parseAlignerr(json) {
  const best = new Map();
  for (const x of listOf(json && json.jobs)) {
    if (!x || !x.title) continue;
    const id = String(x.id || "");
    const key = slugify(x.title);
    if (!key || !/^[\w-]{6,80}$/.test(id)) continue;
    const place = oneLine(x.location, 80);
    const category = x.originalCategory || x.category || "";
    const targeted = FOREIGN_TARGET.exec(String(x.description || ""));
    const fit = targeted ? { fit: 1, fit_note: sentence([`targets applicants in ${targeted[1] || targeted[2]}`]) } :
      leadFit({ kind: "labeling", text: `${x.title} | ${category} | ${x.description || ""}`,
        role: `${x.title} | ${category}`, place, remote: /remote/i.test(place) });
    const lead = { source: "alignerr", kind: "labeling", external_id: key, title: x.title,
      url: `https://www.alignerr.com/jobs/${id}`, pay_text: oneLine(x.pay, 120), ...fit };
    // Country landing pages share titles. Prefer a non-restricted variant.
    if (!best.has(key) || fit.fit > best.get(key).fit) best.set(key, lead);
  }
  return [...best.values()];
}

// Search cards say Remote even when the actual posting targets another
// country. Its public Next data carries the authoritative location fields.
export function parseAlignerrDetail(html, candidate) {
  const match = /<script[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(String(html || ""));
  let job;
  try { job = JSON.parse(match && match[1]).props.pageProps.job; } catch { return null; }
  if (!job || !job.id || !job.name || !candidate || !candidate.url.endsWith(String(job.id))) return null;
  const place = oneLine(job.location, 100);
  const code = String(job.countryCode || "").toUpperCase();
  const countryOK = !code || ["NO", "NOR"].includes(code);
  const placeOK = /\b(?:norway|norge|worldwide|global|anywhere|international|europe|eea|emea|remote)\b/i.test(place);
  let fit;
  if (job.isActive === false) fit = { fit: 1, fit_note: "Posting is no longer active." };
  else if (!countryOK || !placeOK) fit = { fit: 4, fit_note: sentence([`posting location ${place || code || "unspecified"}, Norway eligibility unverified`]) };
  else fit = leadFit({ kind: "labeling", text: `${job.name} | ${job.shortDescription || ""} | ${job.longDescription || ""}`, role: job.name, place, remote: true });
  return { ...candidate, title: job.name, ...fit };
}

// "10 minutes", "2 hours", "9 days" -> hours. A multi-day study counts one
// hour a day, a cautious guess so its pay is not read as one hour's work.
function durationHours(s) {
  const m = /(\d+(?:[.,]\d+)?)\s*(minutes?|mins?|hours?|hrs?|days?)/i.exec(String(s || ""));
  if (!m) return 0;
  const n = Number(m[1].replace(",", "."));
  return /^m/i.test(m[2]) ? n / 60 : n;
}

// User Interviews listings do not prove Norway or screener eligibility.
// Unknown eligibility stays below actionable fit even for a relevant title.
export function parseUserInterviews(json) {
  const out = [];
  for (const d of listOf(json && json.data)) {
    const a = d && d.attributes;
    if (!a || !d.id || !a.publicTitle) continue;
    const path = String(a.applyUrl || "");
    if (!/^\/projects\/[\w-]+\/apply$/.test(path)) continue;
    const online = a.interviewTypeName === "Online";
    const place = oneLine(a.locationShortString, 80);
    const fit = leadFit({ kind: "study", text: `${a.publicTitle} | ${a.publicDescription || ""}`, place,
      onsite: !online || Boolean(place), remote: online && !place });
    const pay = oneLine(a.incentive, 160) || (a.participantCompensationAmount ? `${a.compensationCurrency || "USD"} ${a.participantCompensationAmount}` : "");
    out.push({ source: "userinterviews", kind: "study", external_id: String(d.id), title: a.publicTitle,
      url: `https://www.userinterviews.com${path}`, pay_text: [pay, oneLine(a.estimatedTime, 40)].filter(Boolean).join(" · "),
      hours: durationHours(a.estimatedTime), deadline: osloDate(a.applicationDeadlineAt), ...fit });
  }
  return out;
}

// GitHub bounty search -> candidate issues. Whether money stands behind the
// label is decided by parseGithubBounty from the issue's comments.
export function parseGithubSearch(json) {
  const out = [];
  for (const it of listOf(json && json.items)) {
    const m = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)$/.exec(String((it && it.html_url) || ""));
    if (!m || it.pull_request || (it.state && it.state !== "open")) continue;
    const labels = listOf(it.labels).map((l) => String((l && l.name) || ""));
    if (labels.some((n) => /rewarded/i.test(n))) continue;
    out.push({ external_id: it.html_url, repo: m[1], number: Number(m[2]), title: oneLine(it.title, 250),
      body: String(it.body || "").slice(0, 3000), labels, comments: Number(it.comments) || 0,
      assigned: Boolean(it.assignee) || listOf(it.assignees).length > 0,
      author_association: String(it.author_association || "") });
  }
  return out;
}

// Spam repos copy the bounty label, so a lead needs real evidence: Algora's
// bot comment ("## 💎 $250 bounty ...", the latest one wins) or a
// "/bounty $N" command from a maintainer, who alone can fund one.
const ALGORA_BOT = "algora-pbc[bot]";
const BOT_AMOUNT = /💎\s*\$\s?(\d[\d,]*(?:\.\d+)?)\s*([kK])?\s+bounty/u;
const BOUNTY_COMMAND = /^\s*\/bounty\s+\$\s?(\d[\d,]*(?:\.\d+)?)\s*([kK])?(?![\w.])/im;
const MAINTAINERS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
export function parseGithubBounty(issue, comments) {
  if (!issue || !issue.external_id) return null;
  let amount = 0;
  let via = "";
  let withdrawn = false;
  for (const c of listOf(comments)) {
    if (!c || !c.user || c.user.login !== ALGORA_BOT) continue;
    const body = String(c.body || "");
    const m = BOT_AMOUNT.exec(body.split("\n", 1)[0]);
    if (m) { amount = parseAmount(m[1], m[2]); via = "Algora bounty"; withdrawn = false; }
    else if (/bounty.{0,40}(?:cancell?ed|removed|withdrawn|rewarded|paid)/i.test(body)) { withdrawn = true; }
  }
  if (withdrawn) return null;
  if (!(amount > 0)) {
    const own = listOf(comments).filter((c) => c && MAINTAINERS.has(c.author_association)).map((c) => c.body);
    if (MAINTAINERS.has(issue.author_association)) own.unshift(issue.body);
    for (const body of own) {
      const m = BOUNTY_COMMAND.exec(String(body || ""));
      if (m) { amount = parseAmount(m[1], m[2]); via = "maintainer /bounty"; }
    }
  }
  if (!(amount > 0)) return null;
  const text = `${issue.title} | ${listOf(issue.labels).join(" ")} | ${String(issue.body || "").slice(0, 1500)}`;
  const n = Number(issue.comments) || 0;
  const title = `${issue.repo}#${issue.number}: ${issue.title}`;
  const lead = { source: "github-bounty", kind: "bounty", external_id: issue.external_id, title, url: issue.external_id,
    pay_text: `$${Math.round(amount)} bounty` };
  // Hundreds of comments mean a crowd of claimants: not worth his hours.
  if (n >= 100) return { ...lead, fit: 2, fit_note: `${n} comments already, crowded.` };
  // A platform bot verifies an advertised bounty, not payment or a guaranteed
  // award. A bare command is only the maintainer's stated offer.
  const adjust = [via === "Algora bounty" ? [1, via] : [-1, `${via}, platform listing unverified`]];
  if (issue.assigned) adjust.push([-2, "already assigned"]);
  if (n >= 30) adjust.push([-2, `${n} comments, crowded`]);
  else if (n >= 10) adjust.push([-1, `${n} comments`]);
  const stack = OTHER_STACK.exec(text.toLowerCase());
  if (stack) adjust.push([-2, `${stack[0]} work`]);
  return { ...lead, ...leadFit({ kind: "bounty", text, role: `${issue.title} | ${listOf(issue.labels).join(" ")}`, adjust }) };
}

// Kons sitemap -> open assignments, newest first. Kons marks open ones with
// priority 0.7 and closed ones 0.5 (their validThrough agreed on 16 Oct
// 2026); should that stop, anything changed in the last 14 days is checked.
export function parseKonsSitemap(xml, now = Date.now()) {
  const entries = [];
  for (const m of String(xml || "").matchAll(/<url>([\s\S]*?)<\/url>/g)) {
    const loc = /<loc>\s*https:\/\/(?:www\.)?kons\.no\/assignment\/([A-Za-z0-9]{15,18})\s*<\/loc>/.exec(m[1]);
    if (!loc) continue;
    const lastmod = (/<lastmod>\s*([^<\s]+)\s*<\/lastmod>/.exec(m[1]) || [])[1] || "";
    const priority = Number((/<priority>\s*([\d.]+)\s*<\/priority>/.exec(m[1]) || [])[1]) || 0;
    entries.push({ id: loc[1], lastmod, priority });
  }
  entries.sort((a, b) => (a.lastmod < b.lastmod ? 1 : a.lastmod > b.lastmod ? -1 : 0));
  const open = entries.filter((e) => e.priority > 0.5);
  const since = new Date(now - EXPIRE_DAYS * 864e5).toISOString();
  return (open.length ? open : entries.filter((e) => e.lastmod >= since)).slice(0, 50);
}

// The page's JSON-LD blocks, found with indexOf: a regex over a 68 KB page
// of script tags cost a quarter of a millisecond per page.
function jsonLd(html, type) {
  const s = String(html || "");
  for (let at = s.indexOf("application/ld+json"); at >= 0; at = s.indexOf("application/ld+json", at + 1)) {
    const start = s.indexOf(">", at) + 1;
    const end = s.indexOf("</script>", start);
    if (!start || end < 0) return null;
    let v;
    try { v = JSON.parse(s.slice(start, end)); } catch { continue; }
    for (const x of Array.isArray(v) ? v : [v]) if (x && x["@type"] === type) return x;
  }
  return null;
}

// One Kons assignment page -> raw lead, from its JobPosting structured data.
// Kons states no rate, so pay stays unknown.
export function parseKonsAssignment(html, id) {
  const p = jsonLd(html, "JobPosting");
  if (!p || !p.title || !/^[A-Za-z0-9]{15,18}$/.test(String(id || ""))) return null;
  const title = oneLine(p.title, 200);
  const client = oneLine(p.hiringOrganization && p.hiringOrganization.name, 120);
  const place = oneLine(p.jobLocation && p.jobLocation.address && p.jobLocation.address.addressLocality, 120);
  const remote = FULL_REMOTE.test(place.toLowerCase()) && !/hybrid|fysisk|oppmøte|\bdager?\b|\bdays?\b/i.test(place);
  const desc = oneLine(String(p.description || "").replace(/<[^>]+>/g, " "), 4000);
  const fit = leadFit({ kind: "consulting", text: `${title} | ${desc}`, role: title, place, onsite: !remote, remote });
  return { source: "kons", kind: "consulting", external_id: id,
    title: client && !title.toLowerCase().includes(client.toLowerCase()) ? `${title} – ${client}` : title,
    url: `https://kons.no/assignment/${id}`, pay_text: "", deadline: osloDate(p.validThrough), ...fit };
}

// Finn project jobs (job_duration 8099 = Prosjekt): no pay, and nearly all
// on site, so the place decides most fits. Filed as consulting: Norwegian
// project work, ranked at the consulting rate until a real rate is known.
export function parseFinn(json) {
  const out = [];
  const seen = new Set();
  for (const d of listOf(json && json.docs)) {
    if (!d || (d.type && d.type !== "job") || !d.id || seen.has(String(d.id))) continue;
    const url = String(d.canonical_url || "");
    if (!/^https:\/\/www\.finn\.no\//.test(url)) continue;
    seen.add(String(d.id));
    const place = oneLine(d.location, 80);
    const role = oneLine(d.job_title || d.heading, 150);
    const fit = leadFit({ kind: "consulting", text: `${d.heading || ""} | ${d.job_title || ""}`, place, onsite: true });
    out.push({ source: "finn", kind: "consulting", external_id: String(d.id),
      title: [role, oneLine(d.company_name, 80)].filter(Boolean).join(" – "), url, pay_text: "",
      deadline: d.deadline ? osloDate(Number(d.deadline)) : "", ...fit });
  }
  return out;
}

// ---- Fetching ----

// A named failure, so the run log says "HTTP_403" or "timeout" per source.
export class SourceError extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

// The timeout covers the body read too, like timedJson in index.js: a source
// that sends headers and then trickles the body must not hold the pass.
async function timedFetch(url, headers, asText) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    let r;
    try {
      r = await fetch(url, { headers: { "user-agent": LEAD_UA, accept: asText ? "text/html,application/xml;q=0.9,*/*;q=0.8" : "application/json", ...headers },
        signal: ctrl.signal, redirect: "follow" });
    } catch {
      throw new SourceError(ctrl.signal.aborted ? "timeout" : "network");
    }
    if (!r.ok) {
      try { await r.body?.cancel(); } catch { /* the status is the news */ }
      throw new SourceError(`HTTP_${r.status}`);
    }
    let body;
    try { body = await r.text(); } catch { throw new SourceError(ctrl.signal.aborted ? "timeout" : "network"); }
    if (asText) return body;
    try { return JSON.parse(body); } catch { throw new SourceError("bad_json"); }
  } finally {
    clearTimeout(timer);
  }
}

// Per-pass fetch budget and a six-slot queue. A request's timer starts when
// it gets a slot, so waiting in the queue never counts as a timeout.
function makeIo(env, opts) {
  let left = Number.isInteger(opts.maxFetches) ? opts.maxFetches : MAX_FETCHES;
  let active = 0;
  const waiting = [];
  const slot = () => new Promise((resolve) => { if (active < MAX_PARALLEL) { active++; resolve(); } else waiting.push(resolve); });
  const free = () => { const next = waiting.shift(); if (next) next(); else active--; };
  return {
    env,
    now: Number.isFinite(opts.now) ? opts.now : Date.now(),
    async get(url, { headers = {}, text = false } = {}) {
      if (left <= 0) throw new SourceError("budget");
      left--;
      await slot();
      try { return await timedFetch(url, headers, text); } finally { free(); }
    },
  };
}

async function settle(promises) {
  const ok = [];
  let failed = "";
  for (const s of await Promise.allSettled(promises)) {
    if (s.status === "fulfilled") ok.push(s.value);
    else if (!failed) failed = s.reason instanceof SourceError ? s.reason.reason : "error";
  }
  return { ok, failed };
}

function requireArray(value, key) {
  if (!value || !Array.isArray(value[key])) throw new SourceError("bad_shape");
  return value;
}

// ---- Sources ----
const MERCOR_URL = "https://aws.api.mercor.com/work/listings-explore-page";
const ALIGNERR_TERMS = ["norwegian", "russian", "python"];
const USER_INTERVIEWS_URL = "https://www.userinterviews.com/api/project_listings?page%5Bnumber%5D=1&page%5Bsize%5D=50";
const GITHUB_SEARCH_URL = "https://api.github.com/search/issues?q=label:%22%F0%9F%92%8E%20Bounty%22+-label:%22%F0%9F%92%B0%20Rewarded%22+state:open+is:issue&sort=created&order=desc&per_page=30";
const KONS_SITEMAP_URL = "https://kons.no/sitemap.xml";
const FINN_TERMS = ["utvikler", "python", "power bi", "data"];

async function collectMercor(io) {
  const json = await io.get(MERCOR_URL);
  requireArray(json, "listings");
  return { seen: listOf(json && json.listings).length, leads: parseMercor(json) };
}

async function collectAlignerr(io) {
  const pages = await settle(ALIGNERR_TERMS.map(async (t) => requireArray(await io.get(`https://www.alignerr.com/api/jobs?limit=60&offset=0&search=${encodeURIComponent(t)}`), "jobs")));
  if (!pages.ok.length) throw new SourceError(pages.failed);
  const jobs = pages.ok.flatMap((j) => listOf(j && j.jobs));
  const candidates = parseAlignerr({ jobs });
  const toCheck = candidates.filter((l) => l.fit >= MIN_FIT).slice(0, MAX_DETAIL_FETCHES);
  const checked = new Map();
  let detailsFailed = 0;
  await Promise.all(toCheck.map(async (candidate) => {
    try {
      const lead = parseAlignerrDetail(await io.get(candidate.url, { text: true }), candidate);
      if (!lead) throw new SourceError("bad_shape");
      checked.set(candidate.external_id, lead);
    } catch { detailsFailed++; }
  }));
  const leads = candidates.map((l) => l.fit < MIN_FIT ? l : checked.get(l.external_id) ||
    { ...l, fit: 4, fit_note: "Posting country not verified; eligibility for Norway needs review." });
  return { seen: jobs.length, leads, failed: pages.failed, detailsFailed };
}

async function collectUserInterviews(io) {
  const json = await io.get(USER_INTERVIEWS_URL);
  requireArray(json, "data");
  return { seen: listOf(json && json.data).length, leads: parseUserInterviews(json) };
}

// Unauthenticated, GitHub allows 10 searches a minute and 60 other requests
// an hour per IP, and Cloudflare shares egress IPs, so 403/429 is normal
// without the optional GITHUB_TOKEN secret.
function githubHeaders(env) {
  const token = String((env && env.GITHUB_TOKEN) || "").trim();
  return { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", ...(token ? { authorization: `Bearer ${token}` } : {}) };
}

async function collectGithub(io) {
  const headers = githubHeaders(io.env);
  const search = requireArray(await io.get(GITHUB_SEARCH_URL, { headers }), "items");
  const issues = parseGithubSearch(search);
  // Revalidate current terms even for stored issues, at most three per
  // repo so one busy repo cannot take every check of the run.
  const picked = [];
  const perRepo = new Map();
  let checks = 0;
  for (const i of issues) {
    const n = perRepo.get(i.repo) || 0;
    if (n >= 3 || i.comments >= 100 || (i.comments > 0 && checks >= MAX_DETAIL_FETCHES)) continue;
    perRepo.set(i.repo, n + 1);
    if (i.comments > 0) checks++; // an issue without comments is judged on its body alone
    picked.push(i);
  }
  let detailsFailed = 0;
  const leads = await Promise.all(picked.map(async (issue) => {
    let comments = [];
    if (issue.comments > 0) {
      try {
        // Recheck the whole bounded thread, including changed terms after
        // the first ten comments. Crowded threads are excluded above.
        comments = await io.get(`https://api.github.com/repos/${issue.repo}/issues/${issue.number}/comments?per_page=100`, { headers });
        if (!Array.isArray(comments)) throw new SourceError("bad_shape");
      } catch {
        detailsFailed++;
        return null;
      }
    }
    return parseGithubBounty(issue, comments) || { source: "github-bounty", kind: "bounty", external_id: issue.external_id,
      title: `${issue.repo}#${issue.number}: ${issue.title}`, url: issue.external_id,
      fit: 1, fit_note: "No active platform bounty verified.", pay_text: "" };
  }));
  return { seen: listOf(search.items).length, leads: leads.filter(Boolean), detailsFailed };
}

async function collectKons(io) {
  const sitemap = await io.get(KONS_SITEMAP_URL, { text: true });
  if (!/<urlset\b/.test(sitemap)) throw new SourceError("bad_shape");
  const open = parseKonsSitemap(sitemap, io.now);
  let detailsFailed = 0;
  const leads = await Promise.all(open.slice(0, MAX_DETAIL_FETCHES).map(async (e) => {
    try {
      const lead = parseKonsAssignment(await io.get(`https://kons.no/assignment/${e.id}`, { text: true }), e.id);
      if (!lead) throw new SourceError("bad_shape");
      return lead;
    } catch {
      detailsFailed++;
      return null;
    }
  }));
  return { seen: open.length, leads: leads.filter(Boolean), detailsFailed };
}

async function collectFinn(io) {
  const pages = await settle(FINN_TERMS.map(async (q) => requireArray(await io.get(`https://www.finn.no/job/job-search-page/api/search/SEARCH_ID_JOB_FULLTIME?q=${encodeURIComponent(q)}&job_duration=8099`), "docs")));
  if (!pages.ok.length) throw new SourceError(pages.failed);
  const docs = pages.ok.flatMap((j) => listOf(j && j.docs));
  return { seen: docs.length, leads: parseFinn({ docs }), failed: pages.failed };
}

// Collector name (run-log marker, POST /run?source=) -> D1 leads.source.
export const LEAD_SOURCES = {
  mercor: { source: "mercor", collect: collectMercor },
  alignerr: { source: "alignerr", collect: collectAlignerr },
  userinterviews: { source: "userinterviews", collect: collectUserInterviews },
  github: { source: "github-bounty", collect: collectGithub },
  kons: { source: "kons", collect: collectKons },
  finn: { source: "finn", collect: collectFinn },
};

// ---- The pass ----
const NOW_SQL = "strftime('%Y-%m-%dT%H:%M:%SZ','now')";
// Reassess already-stored rows even when they no longer pass fit/deadline
// rules. This corrects old unsuitable studies and regional duplicates without
// inserting hundreds of rejected listings or changing human status/notes.
const REASSESS_SQL = `UPDATE leads SET
  fit = CASE WHEN kind = 'study' AND notes LIKE '%[eligibility:confirmed]%' AND ? = 5 THEN fit ELSE ? END,
  fit_note = CASE WHEN kind = 'study' AND notes LIKE '%[eligibility:confirmed]%' AND ? = 5 THEN fit_note ELSE ? END, deadline = ?,
  pay_text = ?, pay_usd = ?, hourly_usd = ?, hours = ?, seen_at = ${NOW_SQL}, updated_at = ${NOW_SQL}
  WHERE source = ? AND external_id = ?`;
// Unseen for 14 days, or past its own deadline (Oslo date): either way the
// work is gone, so it leaves the Today list instead of lingering.
const EXPIRE_SQL = `UPDATE leads SET status = 'expired', updated_at = ${NOW_SQL}
  WHERE source = ? AND status = 'new'
  AND (seen_at < strftime('%Y-%m-%dT%H:%M:%SZ','now', ?) OR (deadline != '' AND deadline < ?))`;
// Leads pushed from outside LEAD_SOURCES have no collector pass of their own,
// so every pass expires their stale new rows while leaving collector sources alone.
const COLLECTED_SOURCES = Object.values(LEAD_SOURCES).map((s) => s.source);
const EXPIRE_UNCOLLECTED_SQL = `UPDATE leads SET status = 'expired', updated_at = ${NOW_SQL}
  WHERE source NOT IN (${COLLECTED_SOURCES.map(() => "?").join(",")}) AND status = 'new'
  AND (seen_at < strftime('%Y-%m-%dT%H:%M:%SZ','now', ?) OR (deadline != '' AND deadline < ?))`;

// Fit >= 6, a deadline not yet passed, one row per external id, then the
// best 30 by the Today ranking (expected USD per hour times fit).
function keepBest(raw, source, today) {
  const best = new Map();
  for (const x of raw) {
    if (!x || !(Number(x.fit) >= MIN_FIT)) continue;
    const l = normalizeLead({ ...x, source });
    if (!l || (l.deadline && l.deadline < today)) continue;
    const score = leadScore(l);
    const prev = best.get(l.external_id);
    if (!prev || score > prev.score) best.set(l.external_id, { l, score });
  }
  return [...best.values()]
    .sort((a, b) => b.score - a.score || b.l.fit - a.l.fit || (a.l.external_id < b.l.external_id ? -1 : 1))
    .slice(0, MAX_PER_SOURCE).map((x) => x.l);
}

async function runSource(name, io) {
  const src = LEAD_SOURCES[name];
  try {
    const r = await src.collect(io);
    return { name, source: src.source, seen: r.seen || 0, leads: listOf(r.leads), touch: listOf(r.touch),
      failed: r.failed || "", answered: true, detailsFailed: r.detailsFailed || 0 };
  } catch (e) {
    const reason = e instanceof SourceError ? e.reason : "error";
    // Out of budget before its first request: the source never ran.
    return { name, source: src.source, seen: 0, leads: [], touch: [], failed: reason, answered: false, skipped: reason === "budget", detailsFailed: 0 };
  }
}

async function openRun(env, trigger) {
  const row = await env.DB.prepare("INSERT INTO agent_runs (agent, trigger) VALUES (?, ?) RETURNING id").bind(LEADS_AGENT, trigger).first();
  if (row && row.id) return row.id;
  const last = await env.DB.prepare("SELECT id FROM agent_runs WHERE agent = ? ORDER BY id DESC LIMIT 1").bind(LEADS_AGENT).first();
  return last ? last.id : null;
}

// One pass over the named collectors (CRON_GROUPS or a manual list). One
// failing source never fails the others; a source's stale leads expire only
// when that source answered completely this run. The run row's error field carries one
// marker per source: "mercor:ok:12" (leads kept), "github:fail:HTTP_403",
// "kons:skipped" (budget spent first), plus "<name>:details_failed:N",
// "seen:mercor=298,...", "expired:N" and "crash:..." when the pass broke. Status is ok when at
// least one source answered. Throws only when D1 cannot open the run row.
export async function collectLeads(env, trigger, sources, opts = {}) {
  const how = trigger === "cron" ? "cron" : "manual";
  const names = [...new Set(listOf(sources))].filter((n) => Object.hasOwn(LEAD_SOURCES, n));
  // Reap runs a killed worker left "running": a live pass takes seconds.
  await env.DB.prepare(`UPDATE agent_runs SET status = 'error', finished_at = ${NOW_SQL},
    error = 'worker killed mid-run (wall clock); reaped by next run'
    WHERE agent = ? AND status = 'running' AND started_at < strftime('%Y-%m-%dT%H:%M:%SZ','now', ?)`)
    .bind(LEADS_AGENT, `-${STUCK_RUN_MINUTES} minutes`).run().catch(() => null);
  const runId = await openRun(env, how);
  const out = { status: "error", seen: 0, added: 0, updated: 0, expired: 0, error: "", source_stats: [] };
  const markers = [];
  try {
    if (!names.length) throw new Error(`no known source in [${listOf(sources).join(",")}]`);
    const io = makeIo(env, opts);
    const results = await Promise.all(names.map((n) => runSource(n, io)));
    const today = osloDate(io.now);
    const upserts = [];
    for (const r of results) {
      r.kept = keepBest(r.leads, r.source, today);
      upserts.push(...r.kept);
      out.seen += r.seen;
      const partial = r.answered && (r.failed || r.detailsFailed);
      const state = r.skipped ? "skipped" : !r.answered ? "fail" : partial ? "partial" : "ok";
      markers.push(r.skipped ? `${r.name}:skipped` : !r.answered ? `${r.name}:fail:${r.failed}` : `${r.name}:${state}:${r.kept.length}`);
      if (r.answered && r.failed) markers.push(`${r.name}:reason:${r.failed}`);
      out.source_stats.push({ source: r.name, status: state, seen: r.seen, kept: r.kept.length, filtered: r.leads.length - r.kept.length, detail_failures: r.detailsFailed, error: r.failed });
      if (r.detailsFailed) markers.push(`${r.name}:details_failed:${r.detailsFailed}`);
    }
    // One batch: count, suitable upserts, reassessment of existing rejected
    // rows, expiry for complete sources, count again. Source-local failure
    // must never turn an outage into an authoritative expiry decision.
    const sourceNames = [...new Set(results.map((r) => r.source))];
    const count = () => env.DB.prepare(`SELECT COUNT(*) AS n FROM leads WHERE source IN (${sourceNames.map(() => "?").join(",")})`).bind(...sourceNames);
    const writes = upserts.map((l) => env.DB.prepare(LEAD_UPSERT_SQL).bind(...leadUpsertArgs(l)));
    const known = await env.DB.prepare(`SELECT source, external_id FROM leads WHERE source IN (${sourceNames.map(() => "?").join(",")})`)
      .bind(...sourceNames).all().then((r) => new Set(listOf(r.results).map((l) => `${l.source}|${l.external_id}`)))
      .catch((e) => { throw new Error(`nothing written (${e && e.message ? e.message : e})`); });
    const reassess = [];
    for (const r of results) {
      const keptIds = new Set(r.kept.map((l) => l.external_id));
      const done = new Set();
      for (const raw of r.leads) {
        const id = String(raw && raw.external_id || "");
        if (!known.has(`${r.source}|${id}`) || keptIds.has(id) || done.has(id)) continue;
        const l = normalizeLead({ ...raw, source: r.source });
        if (!l) continue;
        done.add(id);
        reassess.push(env.DB.prepare(REASSESS_SQL).bind(l.fit, l.fit, l.fit, l.fit_note, l.deadline, l.pay_text, l.pay_usd, l.hourly_usd, l.hours, l.source, l.external_id));
      }
    }
    const expiries = [
      ...results.filter((r) => r.answered && !r.failed && !r.detailsFailed).map((r) => env.DB.prepare(EXPIRE_SQL).bind(r.source, `-${EXPIRE_DAYS} days`, today)),
      env.DB.prepare(EXPIRE_UNCOLLECTED_SQL).bind(...COLLECTED_SOURCES, `-${EXPIRE_DAYS} days`, today),
    ];
    if (writes.length || reassess.length || expiries.length) {
      // A batch is all or nothing, so a failure means no lead was written.
      const res = await env.DB.batch([count(), ...writes, ...reassess, ...expiries, count()])
        .catch((e) => { throw new Error(`nothing written (${e && e.message ? e.message : e})`); });
      const rows = (i) => Number(res[i] && res[i].results && res[i].results[0] && res[i].results[0].n) || 0;
      const changes = (from, n) => res.slice(from, from + n).reduce((s, x) => s + (Number(x && x.meta && x.meta.changes) || 0), 0);
      out.added = Math.max(0, rows(res.length - 1) - rows(0));
      out.updated = Math.max(0, writes.length - out.added) + changes(1 + writes.length, reassess.length);
      out.expired = changes(1 + writes.length + reassess.length, expiries.length);
      if (out.expired) markers.push(`expired:${out.expired}`);
    }
    out.status = results.some((r) => r.answered && (!r.detailsFailed || r.leads.length)) ? "ok" : "error";
    // Every run durably distinguishes an empty feed from a filtering result.
    markers.push(`seen:${results.map((r) => `${r.name}=${r.seen}`).join(",")}`);
    out.error = markers.join(" ");
  } catch (e) {
    out.status = "error";
    out.error = `${markers.join(" ")} crash:${oneLine(e && e.message ? e.message : e, 300)}`.trim();
  }
  const closed = runId != null && await env.DB.prepare(`UPDATE agent_runs SET finished_at = ${NOW_SQL}, status = ?,
    signals_seen = ?, added = ?, updated = ?, error = ? WHERE id = ?`)
    .bind(out.status, out.seen, out.added, out.updated, out.error.slice(0, 1000), runId).run().then(() => true, () => false);
  // Worker tail is the only surface left when D1 dies mid-pass.
  if (!closed) console.error("cron-failed", `leads-v1 run ${runId} could not be closed: ${out.error}`.slice(0, 300));
  return out;
}

// A cron expression with no group runs nothing; its run row says so.
export async function recordUnknownCron(env, cron) {
  const note = `cron:unknown:${oneLine(cron, 40).replace(/ /g, "_") || "none"} nothing ran`;
  await env.DB.prepare(`INSERT INTO agent_runs (agent, trigger, status, finished_at, error) VALUES (?, 'cron', 'error', ${NOW_SQL}, ?)`)
    .bind(LEADS_AGENT, note).run();
}
