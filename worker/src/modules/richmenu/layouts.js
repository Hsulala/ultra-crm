// 圖文選單版型：跟 LINE 官方後台一樣，是一組固定的格子。
// cells 以「格線」表示：[欄, 列, 跨幾欄, 跨幾列]，實際像素由格線平均切出來（不留縫隙）。
export const SIZES = {
  large: { width: 2500, height: 1686, label: '大型（2500×1686）' },
  compact: { width: 2500, height: 843, label: '小型（2500×843）' },
};

export const LAYOUTS = {
  large_6: { label: '6 格（3×2）', size: 'large', cols: 3, rows: 2, cells: [[0, 0, 1, 1], [1, 0, 1, 1], [2, 0, 1, 1], [0, 1, 1, 1], [1, 1, 1, 1], [2, 1, 1, 1]] },
  large_4: { label: '4 格（2×2）', size: 'large', cols: 2, rows: 2, cells: [[0, 0, 1, 1], [1, 0, 1, 1], [0, 1, 1, 1], [1, 1, 1, 1]] },
  large_1_3: { label: '上 1 下 3', size: 'large', cols: 3, rows: 2, cells: [[0, 0, 3, 1], [0, 1, 1, 1], [1, 1, 1, 1], [2, 1, 1, 1]] },
  large_1_2: { hidden: true, label: '上 1 下 2', size: 'large', cols: 2, rows: 2, cells: [[0, 0, 2, 1], [0, 1, 1, 1], [1, 1, 1, 1]] },
  large_2_1: { hidden: true, label: '上 2 下 1', size: 'large', cols: 2, rows: 2, cells: [[0, 0, 1, 1], [1, 0, 1, 1], [0, 1, 2, 1]] },
  large_l1_r2: { label: '左大右 2', size: 'large', cols: 3, rows: 2, cells: [[0, 0, 2, 2], [2, 0, 1, 1], [2, 1, 1, 1]] },
  large_l2_r1: { hidden: true, label: '左 2 右 1', size: 'large', cols: 2, rows: 2, cells: [[0, 0, 1, 1], [0, 1, 1, 1], [1, 0, 1, 2]] },
  large_3h: { hidden: true, label: '左中右 3 格', size: 'large', cols: 3, rows: 1, cells: [[0, 0, 1, 1], [1, 0, 1, 1], [2, 0, 1, 1]] },
  large_2h: { label: '左右 2 格', size: 'large', cols: 2, rows: 1, cells: [[0, 0, 1, 1], [1, 0, 1, 1]] },
  large_2v: { label: '上下 2 格', size: 'large', cols: 1, rows: 2, cells: [[0, 0, 1, 1], [0, 1, 1, 1]] },
  large_1: { label: '整張 1 格', size: 'large', cols: 1, rows: 1, cells: [[0, 0, 1, 1]] },
  compact_3: { label: '左中右 3 格', size: 'compact', cols: 3, rows: 1, cells: [[0, 0, 1, 1], [1, 0, 1, 1], [2, 0, 1, 1]] },
  compact_1_2: { label: '左 1 右 2（窄寬）', size: 'compact', cols: 3, rows: 1, cells: [[0, 0, 1, 1], [1, 0, 2, 1]] },
  compact_2_1: { label: '左 2 右 1（寬窄）', size: 'compact', cols: 3, rows: 1, cells: [[0, 0, 2, 1], [2, 0, 1, 1]] },
  compact_2: { label: '左右 2 格', size: 'compact', cols: 2, rows: 1, cells: [[0, 0, 1, 1], [1, 0, 1, 1]] },
  compact_l1_r2: { hidden: true, label: '左 1 右 2', size: 'compact', cols: 2, rows: 2, cells: [[0, 0, 1, 2], [1, 0, 1, 1], [1, 1, 1, 1]] },
  compact_1: { label: '整張 1 格', size: 'compact', cols: 1, rows: 1, cells: [[0, 0, 1, 1]] },
};

const edge = (k, n, total) => Math.round((k * total) / n);

/** 版型的每一格：像素範圍（給 LINE）與比例範圍（給後台畫面） */
export function layoutAreas(key) {
  const layout = LAYOUTS[key];
  if (!layout) return null;
  const { width, height } = SIZES[layout.size];
  return layout.cells.map(([c, r, cs, rs]) => {
    const x = edge(c, layout.cols, width);
    const y = edge(r, layout.rows, height);
    const w = edge(c + cs, layout.cols, width) - x;
    const h = edge(r + rs, layout.rows, height) - y;
    return { bounds: { x, y, width: w, height: h }, ratio: { x: x / width, y: y / height, w: w / width, h: h / height } };
  });
}

/** 給後台畫面用的版型清單（含比例） */
export function layoutsForClient() {
  return Object.entries(LAYOUTS).map(([key, l]) => ({
    key, label: l.label, hidden: !!l.hidden, size: l.size, width: SIZES[l.size].width, height: SIZES[l.size].height,
    cells: layoutAreas(key).map((a) => a.ratio),
  }));
}

// ---- 圖片檔頭：不解碼圖片，只讀出寬高（PNG / JPEG）----
export function imageInfo(bytes) {
  if (bytes.length > 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { type: 'image/png', width: dv.getUint32(16), height: dv.getUint32(20) };
  }
  if (bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let i = 2;
    while (i + 9 < bytes.length) {
      if (bytes[i] !== 0xff) { i += 1; continue; }
      const marker = bytes[i + 1];
      if (marker === 0xff) { i += 1; continue; }
      // SOF0~SOF15（扣掉 DHT=C4、JPG=C8、DAC=CC）：帶有高與寬
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { type: 'image/jpeg', height: (bytes[i + 5] << 8) | bytes[i + 6], width: (bytes[i + 7] << 8) | bytes[i + 8] };
      }
      if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { i += 2; continue; }
      i += 2 + ((bytes[i + 2] << 8) | bytes[i + 3]);
    }
  }
  return null;
}

export const MAX_IMAGE_BYTES = 1024 * 1024;
