# Handnote 手写笔记工具

把文字或图片变成手写笔记的本地工具，字形在本机生成，数据不上传。

## 功能

- 粘贴文字生成手写风格笔记，支持横向思维导图 / 逐行笔记两种排版，横线纸 / 白纸两种纸张
- 从旧笔记照片识别文字（本地 OCR，PaddleOCR）
- 从照片建立自己的笔迹档案，生成更接近本人字迹的字形
- Windows x64 离线包，双击即可本地运行

## 结构

- `dist/` — 前端页面与字形数据（`index.html` 入口）
- `serve-local.cjs` / `start-local.cjs` — 本地服务启动
- `local-ocr.py` / `paddle-ocr.py` — 本地 OCR
- `mx-*.py` / `photo-*.py` — 笔迹字形提取与风格特征

## 运行

```bash
node start-local.cjs
```

然后按终端提示在浏览器打开本地地址。
