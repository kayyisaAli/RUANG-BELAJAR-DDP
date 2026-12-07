import crypto from 'node:crypto';
import path from 'node:path';
import zlib from 'node:zlib';
import type {
  AiAttachmentInput,
  AiConversationDocumentContext,
  AiMessageAttachmentMeta,
} from '../../src/types/ai.ts';
import { detectFileCategory, sanitizeDownloadFilename } from '../../src/utils/studyLogic.ts';

export const MAX_CHAT_UPLOAD_BYTES = 15 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_MESSAGE = 5;
const MAX_EXTRACTED_CHARS_PER_DOC = 24_000;
const MAX_ZIP_ENTRY_BYTES = 12 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 120;

export interface ExtractedChatAttachment {
  meta: AiMessageAttachmentMeta;
  documentContext?: AiConversationDocumentContext;
  inlineAttachment?: {
    mimeType: string;
    base64Data: string;
  };
  requiresMultimodal: boolean;
}

interface ZipEntryRecord {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
    });
}

function normalizeExtractedWhitespace(text: string, maxChars = MAX_EXTRACTED_CHARS_PER_DOC): string {
  const cleaned = text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars)}\n\n[... sebagian isi dokumen dipotong karena batas panjang konteks ...]`;
}

function parseZipEntries(buf: Buffer): ZipEntryRecord[] {
  if (buf.length < 22) return [];

  // Locate End of Central Directory (0x06054b50)
  const minOffset = Math.max(0, buf.length - 65_557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) return [];

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (cdOffset >= buf.length) return [];

  const entries: ZipEntryRecord[] = [];
  let pos = cdOffset;
  const count = Math.min(totalEntries, MAX_ZIP_ENTRIES);

  for (let idx = 0; idx < count && pos + 46 <= buf.length; idx += 1) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const compressionMethod = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const uncompressedSize = buf.readUInt32LE(pos + 24);
    const fileNameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);

    const nameEnd = pos + 46 + fileNameLen;
    if (nameEnd > buf.length) break;
    const name = buf.subarray(pos + 46, nameEnd).toString('utf8');

    entries.push({
      name,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });

    pos = nameEnd + extraLen + commentLen;
  }

  return entries;
}

function readZipEntryBuffer(buf: Buffer, entry: ZipEntryRecord): Buffer | null {
  if (entry.uncompressedSize > MAX_ZIP_ENTRY_BYTES || entry.compressedSize > MAX_ZIP_ENTRY_BYTES) {
    return null;
  }
  const lh = entry.localHeaderOffset;
  if (lh < 0 || lh + 30 > buf.length) return null;
  if (buf.readUInt32LE(lh) !== 0x04034b50) return null;

  const fileNameLen = buf.readUInt16LE(lh + 26);
  const extraLen = buf.readUInt16LE(lh + 28);
  const dataStart = lh + 30 + fileNameLen + extraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > buf.length || dataEnd < dataStart) return null;

  const slice = buf.subarray(dataStart, dataEnd);
  if (entry.compressionMethod === 0) {
    return slice;
  }
  if (entry.compressionMethod === 8) {
    try {
      return zlib.inflateRawSync(slice, { maxOutputLength: MAX_ZIP_ENTRY_BYTES });
    } catch {
      return null;
    }
  }
  return null;
}

function extractDocxFromZip(buf: Buffer, entries: ZipEntryRecord[]): string {
  const targetNames = entries
    .map((e) => e.name)
    .filter(
      (n) =>
        /^word\/document\.xml$/i.test(n) ||
        /^word\/header\d*\.xml$/i.test(n) ||
        /^word\/footer\d*\.xml$/i.test(n) ||
        /^word\/footnotes\.xml$/i.test(n)
    )
    .sort((a, b) => (a === 'word/document.xml' ? -1 : b === 'word/document.xml' ? 1 : a.localeCompare(b)));

  const sections: string[] = [];
  for (const name of targetNames) {
    const entry = entries.find((e) => e.name === name);
    if (!entry) continue;
    const raw = readZipEntryBuffer(buf, entry);
    if (!raw) continue;
    const xml = raw.toString('utf8');
    const text = decodeXmlEntities(
      xml
        .replace(/<w:tab[^>]*\/>/g, '\t')
        .replace(/<w:br[^>]*\/>/g, '\n')
        .replace(/<\/w:tc>/g, ' | ')
        .replace(/<\/w:p>/g, '\n')
        .replace(/<\/w:tr>/g, '\n')
        .replace(/<[^>]+>/g, '')
    );
    if (text.trim()) {
      sections.push(text.trim());
    }
  }
  return normalizeExtractedWhitespace(sections.join('\n\n'));
}

function extractPptxFromZip(buf: Buffer, entries: ZipEntryRecord[]): string {
  const slideEntries = entries
    .filter((e) => /^ppt\/slides\/slide(\d+)\.xml$/i.test(e.name))
    .sort((a, b) => {
      const numA = Number(a.name.match(/slide(\d+)\.xml/i)?.[1] || 0);
      const numB = Number(b.name.match(/slide(\d+)\.xml/i)?.[1] || 0);
      return numA - numB;
    });

  const sections: string[] = [];
  for (const entry of slideEntries) {
    const slideNum = entry.name.match(/slide(\d+)\.xml/i)?.[1] || '?';
    const raw = readZipEntryBuffer(buf, entry);
    if (!raw) continue;
    const xml = raw.toString('utf8');
    const slideText = decodeXmlEntities(
      xml
        .replace(/<a:br[^>]*\/>/g, '\n')
        .replace(/<\/a:p>/g, '\n')
        .replace(/<\/p:sp>/g, '\n')
        .replace(/<\/a:tc>/g, ' | ')
        .replace(/<\/a:tr>/g, '\n')
        .replace(/<[^>]+>/g, '')
    )
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .join('\n');

    if (slideText) {
      sections.push(`--- Slide ${slideNum} ---\n${slideText}`);
    }

    const notesEntry = entries.find(
      (e) => e.name.toLowerCase() === `ppt/notesSlides/notesslide${slideNum}.xml`.toLowerCase()
    );
    if (notesEntry) {
      const notesRaw = readZipEntryBuffer(buf, notesEntry);
      if (notesRaw) {
        const notesText = decodeXmlEntities(
          notesRaw
            .toString('utf8')
            .replace(/<\/a:p>/g, '\n')
            .replace(/<[^>]+>/g, '')
        ).trim();
        if (notesText) {
          sections.push(`[Catatan Pembicara Slide ${slideNum}]: ${notesText}`);
        }
      }
    }
  }
  return normalizeExtractedWhitespace(sections.join('\n\n'));
}

function extractXlsxFromZip(buf: Buffer, entries: ZipEntryRecord[]): string {
  const sharedStrings: string[] = [];
  const ssEntry = entries.find((e) => /^xl\/sharedStrings\.xml$/i.test(e.name));
  if (ssEntry) {
    const ssRaw = readZipEntryBuffer(buf, ssEntry);
    if (ssRaw) {
      const ssXml = ssRaw.toString('utf8');
      const siMatches = ssXml.match(/<si\b[^>]*>[\s\S]*?<\/si>/g) || [];
      for (const si of siMatches) {
        const clean = decodeXmlEntities(si.replace(/<[^>]+>/g, '')).trim();
        sharedStrings.push(clean);
      }
    }
  }

  const sheetEntries = entries
    .filter((e) => /^xl\/worksheets\/sheet(\d+)\.xml$/i.test(e.name))
    .sort((a, b) => {
      const numA = Number(a.name.match(/sheet(\d+)\.xml/i)?.[1] || 0);
      const numB = Number(b.name.match(/sheet(\d+)\.xml/i)?.[1] || 0);
      return numA - numB;
    });

  const sections: string[] = [];
  for (const sheet of sheetEntries.slice(0, 10)) {
    const sheetNum = sheet.name.match(/sheet(\d+)\.xml/i)?.[1] || '?';
    const raw = readZipEntryBuffer(buf, sheet);
    if (!raw) continue;
    const xml = raw.toString('utf8');
    const rowMatches = xml.match(/<row\b[^>]*>[\s\S]*?<\/row>/g) || [];
    const lines: string[] = [];

    for (const rowXml of rowMatches.slice(0, 250)) {
      const cellMatches = rowXml.match(/<c\b[^>]*>[\s\S]*?<\/c>/g) || [];
      const rowVals: string[] = [];
      for (const cellXml of cellMatches) {
        const typeMatch = cellXml.match(/\bt="([^"]+)"/);
        const cellType = typeMatch?.[1] || '';
        let val = '';
        if (cellType === 'inlineStr') {
          val = decodeXmlEntities(cellXml.replace(/<[^>]+>/g, '')).trim();
        } else {
          const vMatch = cellXml.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
          const rawVal = vMatch?.[1]?.trim() || '';
          if (cellType === 's') {
            const idx = Number(rawVal);
            val = Number.isFinite(idx) && sharedStrings[idx] !== undefined ? sharedStrings[idx] : rawVal;
          } else {
            val = decodeXmlEntities(rawVal);
          }
        }
        if (val) rowVals.push(val);
      }
      if (rowVals.length > 0) {
        lines.push(rowVals.join(' | '));
      }
    }

    if (lines.length > 0) {
      sections.push(`--- Sheet ${sheetNum} ---\n${lines.join('\n')}`);
    }
  }

  return normalizeExtractedWhitespace(sections.join('\n\n'));
}

function extractOpenDocumentFromZip(buf: Buffer, entries: ZipEntryRecord[]): string {
  const contentEntry = entries.find((e) => e.name.toLowerCase() === 'content.xml');
  if (!contentEntry) return '';
  const raw = readZipEntryBuffer(buf, contentEntry);
  if (!raw) return '';
  const xml = raw.toString('utf8');
  return normalizeExtractedWhitespace(
    decodeXmlEntities(
      xml
        .replace(/<\/text:p>/g, '\n')
        .replace(/<\/text:h>/g, '\n')
        .replace(/<\/table:table-cell>/g, ' | ')
        .replace(/<\/table:table-row>/g, '\n')
        .replace(/<[^>]+>/g, '')
    )
  );
}

function extractIpynbText(rawText: string): string {
  try {
    const parsed = JSON.parse(rawText) as {
      cells?: Array<{
        cell_type?: string;
        source?: string | string[];
        outputs?: Array<{ text?: string | string[]; data?: Record<string, string | string[]> }>;
      }>;
    };
    if (!Array.isArray(parsed.cells)) return normalizeExtractedWhitespace(rawText);

    const blocks: string[] = [];
    parsed.cells.forEach((cell, idx) => {
      const src = Array.isArray(cell.source) ? cell.source.join('') : String(cell.source || '');
      if (!src.trim()) return;
      if (cell.cell_type === 'code') {
        blocks.push(`[Cell ${idx + 1} - Code]\n\`\`\`python\n${src.trim()}\n\`\`\``);
        const outText = (cell.outputs || [])
          .map((o) => {
            if (o.text) return Array.isArray(o.text) ? o.text.join('') : String(o.text);
            if (o.data?.['text/plain']) {
              const tp = o.data['text/plain'];
              return Array.isArray(tp) ? tp.join('') : String(tp);
            }
            return '';
          })
          .filter(Boolean)
          .join('\n')
          .slice(0, 600);
        if (outText.trim()) {
          blocks.push(`Output:\n${outText.trim()}`);
        }
      } else {
        blocks.push(`[Cell ${idx + 1} - Markdown]\n${src.trim()}`);
      }
    });
    return normalizeExtractedWhitespace(blocks.join('\n\n'));
  } catch {
    return normalizeExtractedWhitespace(rawText);
  }
}

function extractRtfText(rawText: string): string {
  const cleaned = rawText
    .replace(/\{\\\*\\[^}]*\}/g, ' ')
    .replace(/\\par\b|\\line\b/g, '\n')
    .replace(/\\tab\b/g, '\t')
    .replace(/\\'([0-9a-fA-F]{2})/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\[a-zA-Z]+-?\d* ?/g, '')
    .replace(/[{}]/g, '');
  return normalizeExtractedWhitespace(cleaned);
}

function extractPdfFallbackText(buf: Buffer): string {
  const latin = buf.toString('latin1');
  const collected: string[] = [];

  const pushPdfStringLiterals = (segment: string) => {
    const matches = segment.match(/\((?:\\.|[^\\()]){2,250}\)/g) || [];
    for (const m of matches) {
      const inner = m
        .slice(1, -1)
        .replace(/\\n/g, '\n')
        .replace(/\\r/g, '')
        .replace(/\\t/g, ' ')
        .replace(/\\\(/g, '(')
        .replace(/\\\)/g, ')')
        .replace(/\\\\/g, '\\');
      if (/[a-zA-Z0-9]{2,}/.test(inner)) {
        collected.push(inner);
      }
    }
  };

  let cursor = 0;
  let inspectedStreams = 0;
  while (cursor < latin.length && inspectedStreams < 120) {
    const streamIdx = latin.indexOf('stream', cursor);
    if (streamIdx === -1) break;
    const endIdx = latin.indexOf('endstream', streamIdx + 6);
    if (endIdx === -1) break;
    inspectedStreams += 1;

    let bodyStart = streamIdx + 6;
    if (latin[bodyStart] === '\r' && latin[bodyStart + 1] === '\n') bodyStart += 2;
    else if (latin[bodyStart] === '\n' || latin[bodyStart] === '\r') bodyStart += 1;

    const rawStream = buf.subarray(bodyStart, endIdx);
    const headerSlice = latin.slice(Math.max(0, streamIdx - 250), streamIdx);
    let decodedText = '';
    if (headerSlice.includes('FlateDecode')) {
      try {
        decodedText = zlib.inflateSync(rawStream, { maxOutputLength: 2 * 1024 * 1024 }).toString('latin1');
      } catch {
        decodedText = '';
      }
    } else {
      decodedText = rawStream.toString('latin1');
    }

    if (decodedText && (decodedText.includes('Tj') || decodedText.includes('TJ'))) {
      pushPdfStringLiterals(decodedText);
    }

    cursor = endIdx + 9;
    if (collected.join(' ').length > MAX_EXTRACTED_CHARS_PER_DOC) break;
  }

  return normalizeExtractedWhitespace(collected.join(' '));
}

function extractLegacyBinaryReadableText(buf: Buffer): string {
  const chunks: string[] = [];
  // UTF-16LE sequences common in legacy .doc / .ppt
  const utf16 = buf.toString('utf16le');
  const utf16Runs = utf16.match(/[A-Za-z0-9À-ÿ.,;:!?()[\]{}\-_/+=@#$%^&*'" \n\t]{12,}/g) || [];
  for (const run of utf16Runs) {
    const trimmed = run.trim();
    if (trimmed.length >= 12 && !/^[\W_]+$/.test(trimmed)) {
      chunks.push(trimmed);
    }
    if (chunks.join('\n').length > MAX_EXTRACTED_CHARS_PER_DOC) break;
  }

  if (chunks.join('\n').length < 120) {
    const ascii = buf.toString('latin1');
    const asciiRuns = ascii.match(/[A-Za-z0-9.,;:!?()[\]{}\-_/+=@#$%^&*'" \n\t]{16,}/g) || [];
    for (const run of asciiRuns) {
      const trimmed = run.trim();
      if (trimmed.length >= 16 && /[a-zA-Z]{3,}/.test(trimmed)) {
        chunks.push(trimmed);
      }
      if (chunks.join('\n').length > MAX_EXTRACTED_CHARS_PER_DOC) break;
    }
  }

  return normalizeExtractedWhitespace(chunks.join('\n'));
}

function looksLikeUtf8Text(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  if (sample.includes(0)) return false;
  let controlCount = 0;
  for (let i = 0; i < sample.length; i += 1) {
    const b = sample[i];
    if (b < 32 && b !== 9 && b !== 10 && b !== 13) {
      controlCount += 1;
    }
  }
  return controlCount / Math.max(1, sample.length) < 0.05;
}

function extractZipArchiveSummary(buf: Buffer): string {
  const entries = parseZipEntries(buf);
  if (entries.length === 0) return '';

  const listing = entries
    .filter((e) => !e.name.endsWith('/'))
    .slice(0, 60)
    .map((e) => `- ${e.name} (${e.uncompressedSize} B)`)
    .join('\n');

  const extractedParts: string[] = [`Daftar isi arsip ZIP:\n${listing}`];
  let usedChars = extractedParts[0].length;

  for (const entry of entries) {
    if (entry.name.endsWith('/')) continue;
    if (usedChars >= MAX_EXTRACTED_CHARS_PER_DOC) break;
    const ext = path.extname(entry.name).toLowerCase();
    if (
      ext === '.png' ||
      ext === '.jpg' ||
      ext === '.jpeg' ||
      ext === '.webp' ||
      ext === '.gif' ||
      ext === '.pdf' ||
      ext === '.exe' ||
      ext === '.dll' ||
      ext === '.class' ||
      ext === '.jar' ||
      ext === '.pyc'
    ) {
      continue;
    }

    const entryBuf = readZipEntryBuffer(buf, entry);
    if (!entryBuf || entryBuf.length === 0) continue;

    let entryText = '';
    if (ext === '.docx' || ext === '.pptx' || ext === '.xlsx') {
      const subEntries = parseZipEntries(entryBuf);
      if (ext === '.docx') entryText = extractDocxFromZip(entryBuf, subEntries);
      else if (ext === '.pptx') entryText = extractPptxFromZip(entryBuf, subEntries);
      else entryText = extractXlsxFromZip(entryBuf, subEntries);
    } else if (ext === '.ipynb') {
      entryText = extractIpynbText(entryBuf.toString('utf8'));
    } else if (looksLikeUtf8Text(entryBuf)) {
      entryText = normalizeExtractedWhitespace(entryBuf.toString('utf8'), 4000);
    }

    if (entryText.trim()) {
      const block = `\n--- Isi File: ${entry.name} ---\n${entryText.trim()}`;
      extractedParts.push(block);
      usedChars += block.length;
    }
  }

  return normalizeExtractedWhitespace(extractedParts.join('\n'));
}

export function extractDocumentBufferForAi(params: {
  fileName: string;
  mimeType: string;
  buffer: Buffer;
  base64Data?: string;
}): ExtractedChatAttachment {
  const safeName = sanitizeDownloadFilename(params.fileName || 'dokumen');
  const ext = path.extname(safeName).toLowerCase();
  const mime = (params.mimeType || 'application/octet-stream').toLowerCase();
  const detected = detectFileCategory(safeName, mime);
  const id = `doc-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const uploadedAt = new Date().toISOString();
  const fileSizeBytes = params.buffer.length;
  const base64Data = params.base64Data || params.buffer.toString('base64');

  // 1. Raster Images -> Native Gemini Multimodal inlineData
  if (
    (mime.startsWith('image/') && !mime.includes('svg')) ||
    ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'].includes(ext)
  ) {
    const resolvedMime = mime.startsWith('image/')
      ? mime
      : ext === '.png'
      ? 'image/png'
      : ext === '.webp'
      ? 'image/webp'
      : ext === '.gif'
      ? 'image/gif'
      : 'image/jpeg';
    return {
      meta: {
        id,
        fileName: safeName,
        mimeType: resolvedMime,
        fileSizeBytes,
        categoryLabel: detected.label,
        processingMode: 'multimodal',
      },
      inlineAttachment: {
        mimeType: resolvedMime,
        base64Data,
      },
      requiresMultimodal: true,
    };
  }

  // 2. Audio lectures -> Native Gemini Multimodal inlineData
  if (mime.startsWith('audio/') || ['.mp3', '.wav', '.m4a', '.ogg'].includes(ext)) {
    const resolvedMime = mime.startsWith('audio/') ? mime : 'audio/mpeg';
    return {
      meta: {
        id,
        fileName: safeName,
        mimeType: resolvedMime,
        fileSizeBytes,
        categoryLabel: 'Audio Materi',
        processingMode: 'multimodal',
      },
      inlineAttachment: {
        mimeType: resolvedMime,
        base64Data,
      },
      requiresMultimodal: true,
    };
  }

  // 3. PDF -> Native Gemini Multimodal + Fallback Text Extraction for failover providers
  if (ext === '.pdf' || mime === 'application/pdf') {
    const fallbackText = extractPdfFallbackText(params.buffer);
    return {
      meta: {
        id,
        fileName: safeName,
        mimeType: 'application/pdf',
        fileSizeBytes,
        categoryLabel: 'PDF',
        processingMode: 'multimodal',
        charCount: fallbackText.length || undefined,
      },
      documentContext: fallbackText
        ? {
            id,
            fileName: safeName,
            mimeType: 'application/pdf',
            fileSizeBytes,
            categoryLabel: 'PDF',
            extractedText: fallbackText,
            uploadedAt,
          }
        : undefined,
      inlineAttachment: {
        mimeType: 'application/pdf',
        base64Data,
      },
      // Allow failover to text providers when meaningful text was extracted from PDF
      requiresMultimodal: fallbackText.length < 80,
    };
  }

  // 4. Office OpenXML & OpenDocument & ZIP archives
  let extractedText = '';
  let processingMode: AiMessageAttachmentMeta['processingMode'] = 'extracted_text';

  if (
    ext === '.docx' ||
    ext === '.pptx' ||
    ext === '.xlsx' ||
    ext === '.odt' ||
    ext === '.ods' ||
    ext === '.odp' ||
    ext === '.epub' ||
    mime.includes('wordprocessingml') ||
    mime.includes('presentationml') ||
    mime.includes('spreadsheetml') ||
    mime.includes('opendocument')
  ) {
    const entries = parseZipEntries(params.buffer);
    if (ext === '.docx' || mime.includes('wordprocessingml')) {
      extractedText = extractDocxFromZip(params.buffer, entries);
    } else if (ext === '.pptx' || mime.includes('presentationml')) {
      extractedText = extractPptxFromZip(params.buffer, entries);
    } else if (ext === '.xlsx' || mime.includes('spreadsheetml')) {
      extractedText = extractXlsxFromZip(params.buffer, entries);
    } else if (ext === '.odt' || ext === '.ods' || ext === '.odp' || mime.includes('opendocument')) {
      extractedText = extractOpenDocumentFromZip(params.buffer, entries);
    } else if (ext === '.epub') {
      const htmlEntries = entries.filter((e) => /\.(x?html?|xml)$/i.test(e.name));
      const parts: string[] = [];
      for (const h of htmlEntries.slice(0, 30)) {
        const raw = readZipEntryBuffer(params.buffer, h);
        if (raw) {
          parts.push(
            decodeXmlEntities(
              raw
                .toString('utf8')
                .replace(/<script[\s\S]*?<\/script>/gi, '')
                .replace(/<style[\s\S]*?<\/style>/gi, '')
                .replace(/<[^>]+>/g, ' ')
            )
          );
        }
      }
      extractedText = normalizeExtractedWhitespace(parts.join('\n\n'));
    }
  } else if (ext === '.zip' || mime === 'application/zip' || mime === 'application/x-zip-compressed') {
    extractedText = extractZipArchiveSummary(params.buffer);
    processingMode = 'archive_extracted';
  } else if (ext === '.ipynb') {
    extractedText = extractIpynbText(params.buffer.toString('utf8'));
  } else if (ext === '.rtf' || mime === 'application/rtf' || mime === 'text/rtf') {
    extractedText = extractRtfText(params.buffer.toString('utf8'));
  } else if (ext === '.doc' || ext === '.ppt' || ext === '.xls') {
    extractedText = extractLegacyBinaryReadableText(params.buffer);
  } else if (
    mime.startsWith('text/') ||
    mime.includes('json') ||
    mime.includes('xml') ||
    mime.includes('yaml') ||
    mime.includes('javascript') ||
    mime.includes('typescript') ||
    mime.includes('sql') ||
    mime.includes('svg') ||
    looksLikeUtf8Text(params.buffer)
  ) {
    extractedText = normalizeExtractedWhitespace(params.buffer.toString('utf8'));
  } else {
    // Attempt readable text extraction for any other binary document format
    extractedText = extractLegacyBinaryReadableText(params.buffer);
    if (!extractedText) {
      processingMode = 'metadata_only';
    }
  }

  if (!extractedText.trim()) {
    extractedText = `[Dokumen "${safeName}" (${detected.label}, ${fileSizeBytes} bytes) dilampirkan. Format biner ini tidak memuat teks polos yang dapat diekstrak otomatis.]`;
    processingMode = 'metadata_only';
  }

  return {
    meta: {
      id,
      fileName: safeName,
      mimeType: mime,
      fileSizeBytes,
      categoryLabel: detected.label,
      processingMode,
      charCount: extractedText.length,
    },
    documentContext: {
      id,
      fileName: safeName,
      mimeType: mime,
      fileSizeBytes,
      categoryLabel: detected.label,
      extractedText,
      uploadedAt,
    },
    requiresMultimodal: false,
  };
}

export function extractAttachmentInputForAi(input: AiAttachmentInput): ExtractedChatAttachment {
  const rawBase64 = String(input.base64Data || '').trim();
  const cleanBase64 = rawBase64.includes(',') ? rawBase64.split(',')[1] : rawBase64;
  const buffer = Buffer.from(cleanBase64, 'base64');
  if (!buffer.length || buffer.length > MAX_CHAT_UPLOAD_BYTES) {
    throw new Error(`Ukuran dokumen "${input.fileName}" tidak valid atau melebihi 15 MB.`);
  }
  return extractDocumentBufferForAi({
    fileName: input.fileName,
    mimeType: input.mimeType || 'application/octet-stream',
    buffer,
    base64Data: cleanBase64,
  });
}
