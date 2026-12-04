import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import rasterizer from '../modules/services/pdfRasterizer.js';
import pdfService from '../modules/services/pdfAttachmentService.js';

function blankPdf(pageCount) {
    const objects = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        `<< /Type /Pages /Count ${pageCount} /Kids [${Array.from({ length: pageCount }, (_, i) => `${i + 3} 0 R`).join(' ')}] >>`,
        ...Array.from({ length: pageCount }, () => '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 72 72] /Resources << >> >>'),
    ];
    let pdf = '%PDF-1.4\n';
    const offsets = objects.map((object, index) => {
        const offset = pdf.length;
        pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
        return offset;
    });
    const xref = pdf.length;
    pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
    return `${pdf}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

test('Poppler only emits requested pages; count and attachment metadata describe the whole PDF', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-pdf-range-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'input with spaces.pdf');
    await fs.writeFile(file, blankPdf(12));
    const { rasterizePdf, readPdfPageCount } = rasterizer;
    assert.equal(await readPdfPageCount(file), 12);
    const prefix = await rasterizePdf(file, dir, 'bounded', { maxPages: 2 });
    const legacy = await rasterizePdf(file, dir, 'full');
    assert.equal(legacy.length, 12);
    assert.equal(prefix.length, 2);
    assert.equal((await fs.readdir(dir)).filter(name => name.startsWith('bounded-')).length, 2);
    for (let i = 0; i < prefix.length; i++) {
        assert.deepEqual(await fs.readFile(path.join(dir, prefix[i])), await fs.readFile(path.join(dir, legacy[i])));
    }
    const result = await pdfService.processPdfAttachment(file, 'scan.pdf');
    assert.equal(result.pdfMeta.totalPages, 12);
    assert.equal(result.pdfMeta.convertedPages, 10);
    assert.equal(result.imageFrames.length, 10);
    await assert.rejects(rasterizePdf(file, dir, 'invalid', { maxPages: 0 }), RangeError);
});
