// Whether a mail's text also holds an earlier mail, quoted or forwarded
// (NOTES 192). Mail tools often give no headers that say so, and then an
// answer could name an agent that somebody else wrote about. This only ever
// takes a mail out, so it is wide on purpose: a mail it wrongly takes for an
// answer names nobody, as before.

/** Longer texts count as holding one. */
const CHECK_MAX = 300_000;

/** "Re:", "AW: ", "Fwd:", "回复：", "RE[2]:": one short word and a colon. So "Offer: …" counts too. */
const ANSWER = /^\s*(?:\[[^\]]{0,60}\]\s*)?[\p{L}\p{M}.]{1,15}\s?(?:[[(]\d{1,3}[\])])?\s?[:：]/u;
export const isAnswerSubject = (subject: string): boolean => ANSWER.test(subject.replace(/\p{Cf}/gu, ''));

const HTML = /<\/?(?:html|body|p|div|br|span|table|td|blockquote)\b/i;
/** How mail programs mark the earlier mail in HTML. */
const HTML_QUOTE = /<blockquote|gmail_(?:quote|attr)|divRplyFwdMsg|appendonsend|(?:yahoo|zmail|protonmail|tutanota)_(?:quoted|quote|extra)|moz-(?:cite-prefix|forward-container|email-headers)|OutlookMessageHeader|OLK_SRC_BODY_SECTION|mail-editor-reference|border-top:\s*solid\s*#(?:E1E1E1|B5C4DF)/i;
const ENTITY: Record<string, string> = { lt: '<', gt: '>', nbsp: ' ', amp: '&', quot: '"', '#60': '<', '#62': '>', '#160': ' ' };

const DAY = /\b\d{4}\b|\d{1,2}[./-]\s?\d{1,2}|\p{L}{3,}\.?,? \d{1,2}\b|\b\d{1,2}\.? \p{L}{3}|\d[년年]/u;
const TIME = /\d{1,2}[:.h]\d{2}/;
/** "Subject" as the programs write it above a forwarded mail. */
const SUBJECT = /^\W{0,4}(?:subject|betreff|objet|asunto|oggetto|assunto|onderwerp|ämne|emne|aihe|temat|předmět|predmet|tárgy|subiect|konu|тема|נושא|الموضوع|主题|主旨|件名|제목)\W{0,4}[:：]/iu;
const WROTE = /(?:wrote|schrieb|écrit|escribió|escreveu|scritto|schreef|skrev|kirjoitti|napisał(?:\(a\))?|napsal(?:\(a\))?|írta|scris|yazdı|пишет|написал|כתב|كتب|写道|寫道|작성)[^\p{L}\n]{0,4}[:：]/iu;
const WORDS = /(?:original|forwarded|weitergeleitete|ursprüngliche)\s(?:message|nachricht|mail)|message (?:transféré|d'origine)|mensaje (?:reenviado|original)|mensagem (?:encaminhada|original)|messaggio (?:inoltrato|originale)/i;
const LABEL = /^\W{0,4}\p{L}[\p{L} ]{0,20}\W{0,4}[:：]\s?\S/u;

function plain(html: string): string {
  return html
    .replace(/<(?:style|script)\b[^>]*>[\s\S]*?<\/(?:style|script)>/gi, ' ')
    .replace(/<\/?(?:p|div|br|tr|td|table|li|h\d|hr)\b[^<>]*>/gi, '\n')
    .replace(/<[^<>]*>/g, '')
    .replace(/&(#?\w{2,6});/g, (all, name: string) => ENTITY[name.toLowerCase()] ?? all);
}

/** Whether a mail's text shows any sign of an earlier mail in it. */
export function holdsEarlierMail(text: string): boolean {
  if (text.length > CHECK_MAX) return true;
  let t = text;
  if (HTML.test(t)) {
    if (HTML_QUOTE.test(t)) return true;
    t = plain(t);
  }
  t = t.replace(/\p{Cf}/gu, '');
  if (WORDS.test(t) || WROTE.test(t)) return true;
  const lines = t.split(/\r?\n|\r/).map((l) => l.trim());
  let labels = 0;
  let dated = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.startsWith('>') || SUBJECT.test(l)) return true;
    // "-----Original Message-----" in any language, and Outlook's long line.
    if (l.length < 120 && (/^[-_=*]{2,}\s*\p{L}.*[-_=*]{2,}$/u.test(l) || /^_{10,}$/.test(l))) return true;
    // From, Sent, To: three such lines in a row with a date and a time.
    if (l) {
      const label = l.length < 400 && LABEL.test(l);
      labels = label ? labels + 1 : 0;
      dated = label && (dated || (DAY.test(l) && TIME.test(l)));
      if (labels >= 3 && dated) return true;
    }
    // "On 3 Jan 2027 at 10:00, Alex wrote:", also broken over up to three lines.
    if (/[:：]$/.test(l)) {
      const said = lines.slice(Math.max(0, i - 2), i + 1).join(' ').slice(-400);
      if (DAY.test(said) && TIME.test(said)) return true;
    }
  }
  // An address in <> next to a date, as in the line above a quote that lost its line breaks.
  for (const m of t.matchAll(/<(?:mailto:)?[^<>\s@]{1,100}@[^<>\s]{1,100}>/g)) {
    const near = t.slice(Math.max(0, m.index - 160), m.index + m[0].length + 120);
    if (DAY.test(near) && TIME.test(near)) return true;
  }
  return false;
}
