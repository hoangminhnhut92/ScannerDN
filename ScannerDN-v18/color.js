"use strict";
// Màu "Tài liệu": làm phẳng nền → levels mềm → làm nét nhẹ (một lượt duyệt).
const COLOR_PRESETS = {
  print: { black: 0.10, white: 0.90, sharp: 0.45 },
  notebook: { black: 0.04, white: 0.97, sharp: 0.25 }, // tránh lộ chữ mặt sau
};

// Ước lượng nền trên ảnh thu nhỏ, đồng thời đoán loại trang cho chế độ tự động.
function estimateBackground(rgb, keep) {
  const scale = Math.min(1, 600 / Math.max(rgb.cols, rgb.rows));
  const small = keep(new cv.Mat());
  cv.resize(rgb, small, new cv.Size(Math.max(1, Math.round(rgb.cols * scale)),
    Math.max(1, Math.round(rgb.rows * scale))), 0, 0, cv.INTER_AREA);
  cv.cvtColor(small, small, cv.COLOR_RGBA2RGB);
  const odd = (ratio) => Math.max(3, Math.round(small.cols * ratio) | 1);
  const kernel = keep(cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(odd(0.03), odd(0.03))));
  const bg = keep(new cv.Mat());
  cv.morphologyEx(small, bg, cv.MORPH_CLOSE, kernel, new cv.Point(-1, -1), 1, cv.BORDER_REPLICATE);

  // Sàn cho nền: mảng màu đậm lớn (logo, khung) không bị coi là nền rồi tẩy trắng.
  for (let c = 0; c < 3; c++) {
    const values = new Uint8Array(bg.cols * bg.rows);
    for (let i = 0; i < values.length; i++) values[i] = bg.data[i * 3 + c];
    const floor = values.slice().sort()[Math.floor(values.length * 0.9)] * 0.6;
    for (let i = 0; i < values.length; i++) bg.data[i * 3 + c] = Math.max(values[i], floor);
  }
  cv.GaussianBlur(bg, bg, new cv.Size(odd(0.07), odd(0.07)), 0, 0, cv.BORDER_REPLICATE);

  let ink = 0;
  let faint = 0;
  const total = small.cols * small.rows;
  for (let i = 0; i < total; i++) {
    const v = small.data[i * 3 + 1] / Math.max(1, bg.data[i * 3 + 1]);
    if (v < 0.72) ink++;
    else if (v < 0.9) faint++;
  }
  const dense = ink / total > 0.18 || faint / total > 0.09;

  const full = keep(new cv.Mat());
  cv.resize(bg, full, new cv.Size(rgb.cols, rgb.rows), 0, 0, cv.INTER_LINEAR);
  return { full, dense };
}

function enhanceDocument(canvas, { strength, texture, mode }) {
  const mats = [];
  const keep = (mat) => { mats.push(mat); return mat; };
  try {
    const src = keep(cv.imread(canvas));
    const { full, dense } = estimateBackground(src, keep);
    const preset = COLOR_PRESETS[mode === "auto" ? (dense ? "notebook" : "print") : mode];
    const white = Math.min(1, preset.white + (texture ? 0.05 : 0));
    const lut = new Uint8ClampedArray(512);
    for (let i = 0; i < 512; i++) {
      const t = Math.min(1, Math.max(0, (i / 255 - preset.black) / (white - preset.black)));
      lut[i] = 255 * (0.75 * t + 0.25 * t * t * (3 - 2 * t));
    }

    const { cols, rows } = src;
    const data = new Uint8ClampedArray(src.data.buffer, src.data.byteOffset, src.data.length);
    const back = full.data;
    const green = new Uint8Array(cols * rows); // bản sao để làm nét
    for (let i = 0; i < green.length; i++) green[i] = data[i * 4 + 1];
    for (let i = 0, y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++, i++) {
        let detail = 0;
        if (x && y && x < cols - 1 && y < rows - 1) {
          detail = green[i] - (green[i - 1] + green[i + 1] + green[i - cols] + green[i + cols]) / 4;
        }
        const boost = detail > 5 || detail < -5 ? preset.sharp * detail : 0;
        for (let c = 0; c < 3; c++) {
          const value = data[i * 4 + c];
          const flat = lut[Math.min(511, (value * 255 / (back[i * 3 + c] || 1)) | 0)] + boost;
          data[i * 4 + c] = value + (flat - value) * strength; // mảng kẹp tự giới hạn 0..255
        }
      }
    }
    const result = document.createElement("canvas");
    cv.imshow(result, src);
    return result;
  } finally {
    mats.forEach((mat) => mat.delete());
  }
}
