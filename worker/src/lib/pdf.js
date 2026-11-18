// 把一張 JPEG 照片包成單頁 PDF（不需要任何套件）：頁面大小就是照片的長寬比，照片鋪滿整頁。
// 照片一律由網頁端先轉成 JPEG（同時處理手機照片的旋轉資訊），所以這裡只吃 JPEG（DCTDecode）。

/** 讀 JPEG 檔頭：寬、高、色彩通道數（1 灰階／3 彩色／4 CMYK）；不是 JPEG 回 null */
export function jpegInfo(bytes) {
  if (!(bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8)) return null;
  let i = 2;
  while (i + 9 < bytes.length) {
    if (bytes[i] !== 0xff) { i += 1; continue; }
    const marker = bytes[i + 1];
    if (marker === 0xff) { i += 1; continue; }
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: (bytes[i + 5] << 8) | bytes[i + 6], width: (bytes[i + 7] << 8) | bytes[i + 8], components: bytes[i + 9] };
    }
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { i += 2; continue; }
    i += 2 + ((bytes[i + 2] << 8) | bytes[i + 3]);
  }
  return null;
}

const ascii = (s) => new TextEncoder().encode(s);

export function jpegToPdf(jpeg, title = 'InBody') {
  const info = jpegInfo(jpeg);
  if (!info || !info.width || !info.height) throw new Error('照片不是 JPEG，無法轉成 PDF');
  const W = 595; // A4 寬度（點）
  const H = Math.round((W * info.height) / info.width * 100) / 100;
  const space = info.components === 1 ? '/DeviceGray' : info.components === 4 ? '/DeviceCMYK' : '/DeviceRGB';
  const decode = info.components === 4 ? ' /Decode [1 0 1 0 1 0 1 0]' : '';
  const content = ascii(`q ${W} 0 0 ${H} 0 0 cm /Im0 Do Q`);
  const safeTitle = title.replace(/[^\x20-\x7e]/g, '').replace(/[()\\]/g, '') || 'InBody';

  const parts = [];
  const offsets = [];
  let size = 0;
  const push = (chunk) => { parts.push(chunk); size += chunk.length; };
  const obj = (n, head, stream) => {
    offsets[n] = size;
    push(ascii(`${n} 0 obj\n${head}\n`));
    if (stream) { push(ascii('stream\n')); push(stream); push(ascii('\nendstream\n')); }
    push(ascii('endobj\n'));
  };

  push(ascii('%PDF-1.4\n'));
  obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  obj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  obj(3, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>`);
  obj(4, `<< /Type /XObject /Subtype /Image /Width ${info.width} /Height ${info.height} /ColorSpace ${space} /BitsPerComponent 8 /Filter /DCTDecode${decode} /Length ${jpeg.length} >>`, jpeg);
  obj(5, `<< /Length ${content.length} >>`, content);
  obj(6, `<< /Title (${safeTitle}) /Producer (Ultra Fitness CRM) >>`);
  const xref = size;
  let table = 'xref\n0 7\n0000000000 65535 f \n';
  for (let n = 1; n <= 6; n += 1) table += `${String(offsets[n]).padStart(10, '0')} 00000 n \n`;
  push(ascii(`${table}trailer\n<< /Size 7 /Root 1 0 R /Info 6 0 R >>\nstartxref\n${xref}\n%%EOF\n`));

  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
