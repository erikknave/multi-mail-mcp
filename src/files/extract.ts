import JSZip from 'jszip';
import mammoth from 'mammoth';

/**
 * Text out of the office formats an ordinary drive is full of, so read_drive_file
 * can answer for a .docx in OneDrive (or one uploaded to Google Drive) the way
 * it already does for a Google Doc.
 *
 * Deliberately text, not layout: headings, paragraphs and table cells in
 * reading order are what an agent needs; fonts and positions are not.
 */

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const PDF = 'application/pdf';

export type ExtractableKind = 'docx' | 'xlsx' | 'pptx' | 'pdf';

/** Which extractor a file needs, by content type first and file name second. */
export function extractableKind(contentType: string, name: string): ExtractableKind | null {
  const lower = name.toLowerCase();
  if (contentType === DOCX || lower.endsWith('.docx')) return 'docx';
  if (contentType === XLSX || lower.endsWith('.xlsx') || lower.endsWith('.xlsm')) return 'xlsx';
  if (contentType === PPTX || lower.endsWith('.pptx')) return 'pptx';
  if (contentType === PDF || lower.endsWith('.pdf')) return 'pdf';
  return null;
}

export async function extractText(
  kind: ExtractableKind,
  data: Buffer,
): Promise<{ text: string; contentType: string; note?: string }> {
  switch (kind) {
    case 'docx':
      return { text: (await mammoth.extractRawText({ buffer: data })).value.trim(), contentType: 'text/plain' };
    case 'xlsx':
      return { text: await xlsxToCsv(data), contentType: 'text/csv' };
    case 'pptx':
      return { text: await pptxToText(data), contentType: 'text/plain' };
    case 'pdf': {
      const text = await pdfToText(data);
      return {
        text,
        contentType: 'text/plain',
        ...(text.trim() ? {} : { note: 'The PDF has no text layer — it is probably a scan.' }),
      };
    }
  }
}

/* ------------------------------------------------------------------ *
 * XML helpers
 * ------------------------------------------------------------------ */

export function decodeXml(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&');
}

/** The text runs (<a:t>, <t>) inside a fragment, joined. */
function runs(xml: string, tag: string): string {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'g');
  let out = '';
  for (const m of xml.matchAll(re)) out += decodeXml(m[1] ?? '');
  return out;
}

/** Natural order, so slide10 comes after slide9. */
function byNumber(a: string, b: string): number {
  const n = (s: string) => Number(/(\d+)\.xml$/.exec(s)?.[1] ?? 0);
  return n(a) - n(b);
}

/* ------------------------------------------------------------------ *
 * PowerPoint
 * ------------------------------------------------------------------ */

export async function pptxToText(data: Buffer): Promise<string> {
  const zip = await JSZip.loadAsync(data);
  const slides = Object.keys(zip.files)
    .filter((f) => /^ppt\/slides\/slide\d+\.xml$/.test(f))
    .sort(byNumber);

  const parts: string[] = [];
  for (const [i, path] of slides.entries()) {
    const xml = await zip.file(path)!.async('string');
    const paragraphs = [...xml.matchAll(/<a:p>([\s\S]*?)<\/a:p>/g)]
      .map((m) => runs(m[1] ?? '', 'a:t').trim())
      .filter(Boolean);
    const notesPath = `ppt/notesSlides/notesSlide${/(\d+)\.xml$/.exec(path)?.[1]}.xml`;
    const notesXml = await zip.file(notesPath)?.async('string');
    const notes = notesXml
      ? [...notesXml.matchAll(/<a:p>([\s\S]*?)<\/a:p>/g)]
          .map((m) => runs(m[1] ?? '', 'a:t').trim())
          .filter((t) => t && !/^\d+$/.test(t))
      : [];
    parts.push(
      `--- Slide ${i + 1} ---\n${paragraphs.join('\n')}` +
        (notes.length ? `\n[notes] ${notes.join(' ')}` : ''),
    );
  }
  return parts.join('\n\n');
}

/* ------------------------------------------------------------------ *
 * Excel
 * ------------------------------------------------------------------ */

function csvCell(value: string): string {
  return /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/** "B3" → column index 1. */
function columnIndex(ref: string): number {
  const letters = /^[A-Z]+/.exec(ref)?.[0] ?? 'A';
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/**
 * Every sheet as CSV under its own heading. Values are what Excel last saved,
 * formulas included as their cached result — the server never recalculates.
 */
export async function xlsxToCsv(data: Buffer): Promise<string> {
  const zip = await JSZip.loadAsync(data);

  const sharedXml = (await zip.file('xl/sharedStrings.xml')?.async('string')) ?? '';
  const shared = [...sharedXml.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => runs(m[1] ?? '', 't'));

  // Sheet names live in workbook.xml, linked to files through the rels.
  const workbook = (await zip.file('xl/workbook.xml')?.async('string')) ?? '';
  const rels = (await zip.file('xl/_rels/workbook.xml.rels')?.async('string')) ?? '';
  const target = new Map(
    [...rels.matchAll(/<Relationship\b[^>]*>/g)].map((m) => [
      /Id="([^"]+)"/.exec(m[0])?.[1] ?? '',
      /Target="([^"]+)"/.exec(m[0])?.[1] ?? '',
    ]),
  );
  const sheets = [...workbook.matchAll(/<sheet\b[^>]*>/g)].map((m) => ({
    name: decodeXml(/name="([^"]*)"/.exec(m[0])?.[1] ?? 'Sheet'),
    path: `xl/${(target.get(/r:id="([^"]+)"/.exec(m[0])?.[1] ?? '') ?? '').replace(/^\/?xl\//, '')}`,
  }));

  const out: string[] = [];
  for (const sheet of sheets) {
    const xml = await zip.file(sheet.path)?.async('string');
    if (!xml) continue;
    const lines: string[] = [];
    for (const row of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells: string[] = [];
      for (const cell of (row[1] ?? '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = cell[1] ?? '';
        const inner = cell[2] ?? '';
        const ref = /r="([A-Z]+\d+)"/.exec(attrs)?.[1];
        const type = /t="([^"]+)"/.exec(attrs)?.[1];
        const raw = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1];
        let value = '';
        if (type === 's' && raw !== undefined) value = shared[Number(raw)] ?? '';
        else if (type === 'inlineStr') value = runs(inner, 't');
        else if (raw !== undefined) value = decodeXml(raw);
        const at = ref ? columnIndex(ref) : cells.length;
        while (cells.length < at) cells.push('');
        cells[at] = csvCell(value);
      }
      while (cells.length && cells[cells.length - 1] === '') cells.pop();
      lines.push(cells.join(','));
    }
    while (lines.length && lines[lines.length - 1] === '') lines.pop();
    out.push(`=== Sheet: ${sheet.name} ===\n${lines.join('\n')}`);
  }
  return out.join('\n\n');
}

/* ------------------------------------------------------------------ *
 * PDF
 * ------------------------------------------------------------------ */

export async function pdfToText(data: Buffer): Promise<string> {
  const { extractText: extractPdf, getDocumentProxy } = await import('unpdf');
  const pdf = await getDocumentProxy(new Uint8Array(data));
  const { text } = await extractPdf(pdf, { mergePages: false });
  return (text as string[])
    .map((page, i) => `--- Page ${i + 1} ---\n${page.trim()}`)
    .join('\n\n');
}
