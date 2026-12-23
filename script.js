"use strict";

// Mọi dữ liệu chỉ nằm trong RAM, không ghi vào bộ nhớ lâu dài.
const pages = []; // { file, url, thumbUrl }
let selected = null;
let queue = Promise.resolve();

const $ = (id) => document.getElementById(id);
const list = $("pages");
const preview = $("preview");

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = url;
  });
}

// Ảnh thu nhỏ giúp danh sách nhiều trang không tốn RAM.
async function createPage(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await loadImage(url);
    const scale = Math.min(1, 280 / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.8));
    canvas.width = canvas.height = 0;
    if (!blob) throw new Error("thumbnail");
    return { file, url, thumbUrl: URL.createObjectURL(blob) };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

async function addFiles(files) {
  const failed = [];
  for (const [i, file] of files.entries()) {
    $("status").textContent = `Đang tải ảnh ${i + 1}/${files.length}…`;
    try {
      const page = await createPage(file);
      pages.push(page);
      selected = selected || page;
      render();
    } catch {
      failed.push(file.name);
    }
  }
  $("status").textContent = failed.length
    ? `Không mở được: ${failed.join(", ")}. Hãy dùng ảnh JPG hoặc PNG.`
    : "";
}

function button(text, label, onClick, disabled) {
  const el = document.createElement("button");
  el.type = "button";
  el.textContent = text;
  el.title = label;
  el.setAttribute("aria-label", label);
  el.disabled = disabled;
  el.addEventListener("click", onClick);
  return el;
}

function move(index, step) {
  [pages[index], pages[index + step]] = [pages[index + step], pages[index]];
  render();
}

function remove(index) {
  const [page] = pages.splice(index, 1);
  URL.revokeObjectURL(page.url);
  URL.revokeObjectURL(page.thumbUrl);
  if (selected === page) selected = pages[index] || pages[index - 1] || null;
  render();
}

function render() {
  list.replaceChildren(...pages.map((page, i) => {
    const thumb = button("", `Xem trang ${i + 1}`, () => { selected = page; render(); }, false);
    thumb.className = "image-container" + (page === selected ? " selected" : "");
    const img = document.createElement("img");
    img.src = page.thumbUrl;
    img.alt = "";
    thumb.append(img);

    const number = document.createElement("span");
    number.textContent = `Trang ${i + 1}`;
    const actions = document.createElement("div");
    actions.className = "actions";
    actions.append(
      number,
      button("↑", "Đưa lên trước", () => move(i, -1), i === 0),
      button("↓", "Đưa ra sau", () => move(i, 1), i === pages.length - 1),
      button("✕", "Xóa trang", () => remove(i), false),
    );

    const item = document.createElement("li");
    item.append(thumb, actions);
    return item;
  }));

  $("empty").hidden = !!selected;
  preview.hidden = !selected;
  if (selected) preview.src = selected.url;
  else preview.removeAttribute("src");
}

$("file-input").addEventListener("change", (event) => {
  const files = [...event.target.files];
  event.target.value = ""; // cho phép chọn lại cùng một ảnh
  queue = queue.then(() => addFiles(files));
});
