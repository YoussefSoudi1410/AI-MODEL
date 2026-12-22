# تشغيل وبناء Generative Art Studio على الويندوز

يمكنك تشغيل البرنامج على الويندوز بطريقتين:

## 1) التثبيت الفوري بدون برمجة (PWA)
1. افتح رابط التطبيق في **Microsoft Edge** أو **Google Chrome**.
2. اضغط على زر **Install App** في الشريط العلوي (أو أيقونة التثبيت يمين شريط العنوان).
3. سيعمل البرنامج كنافذة ويندوز مستقلة بأيقونة على سطح المكتب وقائمة ابدأ ويعمل **بدون إنترنت**.

## 2) بناء ملف تنفيذي حقيقي `.exe` (NSIS Installer + Portable)
بعد تحميل المشروع أو مزامنته على GitHub، افتح Terminal داخل مجلد المشروع على جهاز الويندوز (يحتاج Node.js 18+):

```bash
npm install
npm install -D electron electron-builder
npm run desktop:build:win
```

ستجد الملفات الجاهزة داخل مجلد `release/`:
- `Generative Art Studio Setup x.x.x.exe` (برنامج تثبيت كامل بأيقونة على سطح المكتب)
- `Generative Art Studio-Portable-x.x.x.exe` (نسخة محمولة تعمل مباشرة بدون تثبيت)

> ملاحظة: يستخدم الغلاف الداخلي `electron/main.cjs` خادماً محلياً على `127.0.0.1` لتشغيل **Web Worker** و **OffscreenCanvas** و **IndexedDB** بكامل الكفاءة وبشكل آمن تماماً (`contextIsolation: true`, `nodeIntegration: false`).

### للتجربة السريعة كنافذة سطح مكتب أثناء التطوير
```bash
npm run desktop:dev
```
