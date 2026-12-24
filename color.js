"use strict";
// Màu "Tài liệu": làm phẳng nền → levels mềm → CLAHE + làm nét trên kênh L.
const COLOR_PRESETS = {
  print: { black: 0.10, white: 0.90, clahe: 0.35, sharp: 0.45 },
  notebook: { black: 0.04, white: 0.97, clahe: 0.15, sharp: 0.25 }, // tránh lộ chữ mặt sau
};

// Ước lượng nền trên ảnh thu nhỏ, đồng thời đoán loại trang cho chế độ tự động.
function estimateBackground(rgb, keep) {
  const scale = Math.min(1, 600 / Math.max(rgb.cols, rgb.rows));
  const small = keep(new cv.Mat());
  cv.resize(rgb, small, new cv.Size(Math.max(1, Math.round(rgb.cols * scale)),
    Math.max(1, Math.round(rgb.rows * scale))), 0, 0, cv.INTER_AREA);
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
    const rgb = keep(new cv.Mat());
    cv.cvtColor(src, rgb, cv.COLOR_RGBA2RGB);
    const { full, dense } = estimateBackground(rgb, keep);
    const preset = COLOR_PRESETS[mode === "auto" ? (dense ? "notebook" : "print") : mode];
    const white = Math.min(1, preset.white + (texture ? 0.05 : 0));

    // Bảng tra cho tỷ lệ ảnh/nền (chia theo từng kênh nên cũng cân bằng trắng).
    const lut = new Uint8ClampedArray(512);
    for (let i = 0; i < 512; i++) {
      const t = Math.min(1, Math.max(0, (i / 255 - preset.black) / (white - preset.black)));
      lut[i] = 255 * (0.75 * t + 0.25 * t * t * (3 - 2 * t));
    }
    const data = rgb.data;
    const back = full.data;
    for (let i = 0; i < data.length; i++) {
      data[i] = lut[Math.min(511, (data[i] * 255 / Math.max(1, back[i])) | 0)];
    }

    const lab = keep(new cv.Mat());
    cv.cvtColor(rgb, lab, cv.COLOR_RGB2Lab);
    const planes = keep(new cv.MatVector());
    cv.split(lab, planes);
    const light = keep(planes.get(0));
    const local = keep(new cv.Mat());
    const clahe = new cv.CLAHE(1.5, new cv.Size(8, 8));
    try { clahe.apply(light, local); } finally { clahe.delete(); }
    const blur = keep(new cv.Mat());
    cv.GaussianBlur(light, blur, new cv.Size(0, 0), 1);
    const L = light.data;
    for (let i = 0; i < L.length; i++) {
      const value = L[i];
      const detail = value - blur.data[i];
      let out = value;
      if (value < 225) out += preset.clahe * (local.data[i] - value); // chỉ tác động vùng mực
      if (Math.abs(detail) > 4) out += preset.sharp * detail; // không khuếch đại nhiễu giấy
      lab.data[i * 3] = Math.min(255, Math.max(0, Math.round(out)));
    }
    cv.cvtColor(lab, rgb, cv.COLOR_Lab2RGB);

    // Trộn với ảnh gốc theo cường độ.
    const pixels = src.data;
    for (let i = 0, j = 0; i < pixels.length; i += 4, j += 3) {
      for (let c = 0; c < 3; c++) pixels[i + c] += Math.round((rgb.data[j + c] - pixels[i + c]) * strength);
    }
    const result = document.createElement("canvas");
    cv.imshow(result, src);
    return result;
  } finally {
    mats.forEach((mat) => mat.delete());
  }
}
