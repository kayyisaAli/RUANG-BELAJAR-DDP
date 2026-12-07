import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { extractAttachmentInputForAi, extractDocumentBufferForAi } from './documentExtractor.ts';
import { buildPedagogicalSystemPrompt } from './pedagogy.ts';
import { AiConversationStore } from './conversationStore.ts';

function buildMinimalZip(entries: Array<{ name: string; content: string | Buffer }>): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const rawBuf = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(entry.content, 'utf8');
    const deflated = zlib.deflateRawSync(rawBuf);

    // Local file header (30 bytes + filename)
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0, 6);
    lh.writeUInt16LE(8, 8); // deflate
    lh.writeUInt16LE(0, 10);
    lh.writeUInt16LE(0, 12);
    lh.writeUInt32LE(0, 14);
    lh.writeUInt32LE(deflated.length, 18);
    lh.writeUInt32LE(rawBuf.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);

    localChunks.push(lh, nameBuf, deflated);

    // Central directory header (46 bytes + filename)
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0, 8);
    ch.writeUInt16LE(8, 10); // deflate
    ch.writeUInt16LE(0, 12);
    ch.writeUInt16LE(0, 14);
    ch.writeUInt32LE(0, 16);
    ch.writeUInt32LE(deflated.length, 20);
    ch.writeUInt32LE(rawBuf.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34);
    ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(0, 38);
    ch.writeUInt32LE(offset, 42);

    centralChunks.push(ch, nameBuf);
    offset += lh.length + nameBuf.length + deflated.length;
  }

  const centralSize = centralChunks.reduce((acc, b) => acc + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, ...centralChunks, eocd]);
}

describe('Universal Document Extractor for AI Chatbots', () => {
  it('extracts text cleanly from DOCX OpenXML packages', () => {
    const docxZip = buildMinimalZip([
      {
        name: 'word/document.xml',
        content:
          '<?xml version="1.0"?><w:document><w:body><w:p><w:r><w:t>Ringkasan Algoritma Dijkstra &amp; Bellman-Ford</w:t></w:r></w:p><w:p><w:r><w:t>Kompleksitas O((V+E) log V)</w:t></w:r></w:p></w:body></w:document>',
      },
    ]);

    const extracted = extractDocumentBufferForAi({
      fileName: 'Catatan_SDA.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      buffer: docxZip,
    });

    assert.equal(extracted.requiresMultimodal, false);
    assert.equal(extracted.meta.processingMode, 'extracted_text');
    assert.ok(extracted.documentContext);
    assert.match(extracted.documentContext.extractedText, /Algoritma Dijkstra & Bellman-Ford/);
    assert.match(extracted.documentContext.extractedText, /O\(\(V\+E\) log V\)/);
  });

  it('extracts slides and speaker notes from PPTX OpenXML packages', () => {
    const pptxZip = buildMinimalZip([
      {
        name: 'ppt/slides/slide1.xml',
        content:
          '<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Normalisasi Basis Data</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>',
      },
      {
        name: 'ppt/notesSlides/notesSlide1.xml',
        content: '<p:notes><a:p><a:r><a:t>Tekankan BCNF dan functional dependency.</a:t></a:r></a:p></p:notes>',
      },
    ]);

    const extracted = extractDocumentBufferForAi({
      fileName: 'Slide_Basdat.pptx',
      mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      buffer: pptxZip,
    });

    assert.equal(extracted.requiresMultimodal, false);
    assert.match(extracted.documentContext?.extractedText || '', /Slide 1/);
    assert.match(extracted.documentContext?.extractedText || '', /Normalisasi Basis Data/);
    assert.match(extracted.documentContext?.extractedText || '', /BCNF/);
  });

  it('extracts sharedStrings and worksheet rows from XLSX OpenXML packages', () => {
    const xlsxZip = buildMinimalZip([
      {
        name: 'xl/sharedStrings.xml',
        content: '<sst><si><t>Algoritma</t></si><si><t>Kompleksitas</t></si><si><t>MergeSort</t></si></sst>',
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        content:
          '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2" t="inlineStr"><is><t>O(n log n)</t></is></c></row></sheetData></worksheet>',
      },
    ]);

    const extracted = extractDocumentBufferForAi({
      fileName: 'Tabel_Kompleksitas.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer: xlsxZip,
    });

    assert.equal(extracted.requiresMultimodal, false);
    assert.match(extracted.documentContext?.extractedText || '', /Algoritma \| Kompleksitas/);
    assert.match(extracted.documentContext?.extractedText || '', /MergeSort \| O\(n log n\)/);
  });

  it('extracts Jupyter Notebook (.ipynb) markdown and code cells with outputs', () => {
    const notebook = JSON.stringify({
      cells: [
        { cell_type: 'markdown', source: ['# Analisis Regresi Linear'] },
        {
          cell_type: 'code',
          source: ['def mse(y, yhat):\n', '    return sum((a-b)**2 for a,b in zip(y,yhat))/len(y)'],
          outputs: [{ text: ['MSE = 0.014'] }],
        },
      ],
    });

    const extracted = extractAttachmentInputForAi({
      fileName: 'Lab_ML.ipynb',
      mimeType: 'application/json',
      base64Data: Buffer.from(notebook, 'utf8').toString('base64'),
    });

    assert.equal(extracted.requiresMultimodal, false);
    assert.match(extracted.documentContext?.extractedText || '', /Analisis Regresi Linear/);
    assert.match(extracted.documentContext?.extractedText || '', /def mse/);
    assert.match(extracted.documentContext?.extractedText || '', /MSE = 0\.014/);
  });

  it('extracts readable files inside ZIP archives and handles code/text files', () => {
    const zipBuf = buildMinimalZip([
      { name: 'src/main.py', content: 'def binary_search(arr, target):\n    return 0' },
      { name: 'README.md', content: 'Panduan Tugas Pemrograman 2 SDA' },
    ]);

    const extracted = extractDocumentBufferForAi({
      fileName: 'Tugas_SDA.zip',
      mimeType: 'application/zip',
      buffer: zipBuf,
    });

    assert.equal(extracted.meta.processingMode, 'archive_extracted');
    assert.match(extracted.documentContext?.extractedText || '', /src\/main\.py/);
    assert.match(extracted.documentContext?.extractedText || '', /def binary_search/);
    assert.match(extracted.documentContext?.extractedText || '', /Panduan Tugas Pemrograman 2 SDA/);
  });

  it('extracts fallback text from PDF while retaining inline attachment for multimodal Gemini', () => {
    const streamBody = Buffer.from(
      'BT /F1 12 Tf 72 720 Td (Materi Sistem Operasi: Deadlock Banker Algorithm, Semaphores, Mutual Exclusion, dan Virtual Memory Paging lengkap untuk mahasiswa Fasilkom UI.) Tj ET',
      'latin1'
    );
    const compressed = zlib.deflateSync(streamBody);
    const pdfBuf = Buffer.concat([
      Buffer.from('%PDF-1.4\n1 0 obj\n<< /Length ' + compressed.length + ' /Filter /FlateDecode >>\nstream\n', 'latin1'),
      compressed,
      Buffer.from('\nendstream\nendobj\n%%EOF', 'latin1'),
    ]);

    const extracted = extractDocumentBufferForAi({
      fileName: 'Slide_OS.pdf',
      mimeType: 'application/pdf',
      buffer: pdfBuf,
    });

    assert.ok(extracted.inlineAttachment);
    assert.equal(extracted.inlineAttachment?.mimeType, 'application/pdf');
    assert.equal(extracted.requiresMultimodal, false);
    assert.match(extracted.documentContext?.extractedText || '', /Deadlock Banker Algorithm/);
  });

  it('keeps raster images as multimodal inlineAttachment', () => {
    const fakePng = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    const extracted = extractDocumentBufferForAi({
      fileName: 'Papan_Tulis.png',
      mimeType: 'image/png',
      buffer: fakePng,
    });

    assert.equal(extracted.requiresMultimodal, true);
    assert.equal(extracted.meta.processingMode, 'multimodal');
    assert.equal(extracted.inlineAttachment?.mimeType, 'image/png');
  });

  it('persists conversation document context in AiConversationStore and injects it into pedagogical prompt', () => {
    const store = new AiConversationStore({ persistToDisk: false });
    const conv = store.createConversation({
      userId: 'u-doc-1',
      courseKode: 'CSGE602040',
      courseNama: 'Struktur Data & Algoritma',
    });

    const docxExtracted = extractDocumentBufferForAi({
      fileName: 'Materi_AVL.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('AVL Tree menjaga balance factor setiap node antara -1, 0, dan 1.', 'utf8'),
    });
    assert.ok(docxExtracted.documentContext);

    const updated = store.attachDocumentsToConversation('u-doc-1', conv.id, [
      docxExtracted.documentContext,
    ]);
    assert.equal(updated.documents?.length, 1);

    const prompt = buildPedagogicalSystemPrompt({
      mode: 'EXPLAIN',
      language: 'id',
      courseKode: updated.courseKode,
      courseNama: updated.courseNama,
      attachedDocuments: updated.documents,
    });
    assert.match(prompt, /Materi_AVL\.txt/);
    assert.match(prompt, /balance factor/);

    const detached = store.removeDocumentFromConversation(
      'u-doc-1',
      conv.id,
      docxExtracted.documentContext.id
    );
    assert.equal(detached.documents?.length, 0);
  });
});
