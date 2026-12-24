"use strict";
// Xuất file ngay trên thiết bị: ảnh JPG/PNG rời và PDF nhiều trang.
let exportOpen = false;
let exporting = false;

function renderExportBar() {
  $("export").hidden = !selected || !!editor;
  $("export").setAttribute("aria-expanded", exportOpen);
  $("exportbar").hidden = !(exportOpen && selected && !editor);
}

async function pageCanvas(page) {
  return toCanvas(await loadImage(page.resultUrl || page.url), OUTPUT_SIDE);
}

async function imageBlob(page, type) {
  if (type === "image/jpeg" && page.resultUrl) return (await fetch(page.resultUrl)).blob();
  const canvas = await pageCanvas(page);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, type, 0.92));
  freeCanvas(canvas);
  if (!blob) throw new Error("export");
  return blob;
}

// PDF tối giản: mỗi trang là một ảnh JPEG, cạnh ngắn bằng khổ A4 (595 pt).
async function buildPdf(list) {
  const encoder = new TextEncoder();
  const parts = [];
  const offsets = [];
  let length = 0;
  const push = (data) => {
    const bytes = typeof data === "string" ? encoder.encode(data) : data;
    parts.push(bytes);
    length += bytes.length;
  };
  const object = (id, head, stream) => {
    offsets[id] = length;
    push(`${id} 0 obj\n${head}\n`);
    if (stream) { push("stream\n"); push(stream); push("\nendstream\n"); }
    push("endobj\n");
  };

  push("%PDF-1.4\n");
  object(1, "<< /Type /Catalog /Pages 2 0 R >>");
  object(2, `<< /Type /Pages /Count ${list.length} /Kids [${list.map((_, i) => `${3 + i * 3} 0 R`).join(" ")}] >>`);
  for (const [i, page] of list.entries()) {
    const jpeg = new Uint8Array(await (await imageBlob(page, "image/jpeg")).arrayBuffer());
    const url = URL.createObjectURL(new Blob([jpeg], { type: "image/jpeg" }));
    const image = await loadImage(url);
    URL.revokeObjectURL(url);
    const w = image.naturalWidth;
    const h = image.naturalHeight;
    const scale = 595 / Math.min(w, h);
    const pw = (w * scale).toFixed(2);
    const ph = (h * scale).toFixed(2);
    const id = 3 + i * 3;
    const draw = `q ${pw} 0 0 ${ph} 0 0 cm /Im Do Q`;
    object(id, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pw} ${ph}] /Resources << /XObject << /Im ${id + 2} 0 R >> >> /Contents ${id + 1} 0 R >>`);
    object(id + 1, `<< /Length ${draw.length} >>`, draw);
    object(id + 2, `<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>`, jpeg);
  }
  const xref = length;
  const size = 3 + list.length * 3;
  push(`xref\n0 ${size}\n0000000000 65535 f \n`);
  for (let id = 1; id < size; id++) push(`${String(offsets[id]).padStart(10, "0")} 00000 n \n`);
  push(`trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`);
  return new Blob(parts, { type: "application/pdf" });
}

// Điện thoại: mở bảng Chia sẻ để lưu vào Ảnh/Tệp. Máy tính: tải xuống từng file.
async function deliver(files) {
  if (matchMedia("(pointer: coarse)").matches && navigator.canShare?.({ files })) {
    try {
      await navigator.share({ files });
      return;
    } catch (error) {
      if (error.name === "AbortError") return; // người dùng đóng bảng chia sẻ
    }
  }
  for (const file of files) {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(file);
    link.download = file.name;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

function exportAs(type, extension) {
  if (exporting) return;
  exporting = true;
  // Xếp sau các việc đang xử lý để file luôn là kết quả mới nhất.
  queue = queue.then(async () => {
    try {
      const all = type === "application/pdf" || $("scope").value === "all";
      const list = all ? [...pages] : [selected].filter(Boolean);
      if (!list.length) return;
      $("status").textContent = "Đang xuất file…";
      const now = new Date();
      const two = (n) => String(n).padStart(2, "0");
      const name = `ScannerDN_${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}_${two(now.getHours())}${two(now.getMinutes())}`;
      const files = [];
      if (type === "application/pdf") {
        files.push(new File([await buildPdf(list)], `${name}.pdf`, { type }));
      } else {
        for (const page of list) {
          files.push(new File([await imageBlob(page, type)], `${name}_trang${pages.indexOf(page) + 1}.${extension}`, { type }));
        }
      }
      await deliver(files);
      $("status").textContent = "Sẵn sàng";
    } catch (error) {
      console.error(error);
      $("status").textContent = "Chưa xuất được file, hãy thử lại";
    } finally {
      exporting = false;
    }
  });
}

$("export").addEventListener("click", () => { exportOpen = !exportOpen; render(); });
$("export-jpg").addEventListener("click", () => exportAs("image/jpeg", "jpg"));
$("export-png").addEventListener("click", () => exportAs("image/png", "png"));
$("export-pdf").addEventListener("click", () => exportAs("application/pdf", "pdf"));
