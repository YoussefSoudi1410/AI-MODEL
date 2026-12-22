# Generative Art Studio — Native Windows Desktop App (C# WPF .NET 8 + Python ONNX)

تطبيق ويندوز أصلي (100% Local — بدون متصفح أو Electron أو أي API خارجي) مُحسّن لجهاز:
- **CPU:** Intel Core i7-7500U
- **RAM:** 8GB (سقف المحرك ≤ 3–4 GB)
- **GPU:** غير مطلوب (ONNX Runtime CPU + OpenCV + NumPy)

## هيكل المشروع
- `GenerativeArtStudio.sln` — ملف الـ Solution لـ Visual Studio / .NET 8
- `DesktopApp/` — واجهة Windows أصلية داكنة (C# WPF / .NET 8) تشغّل وتغلق سيرفر Python تلقائياً بدون نافذة سوداء
- `AiEngine/` — سيرفر Python FastAPI على `127.0.0.1:8765` مع Caching ذكي لنتائج الـ Mask و Depth Map و Edge Map

## 1. إعداد محرك Python (`AiEngine`)
تأكد من تثبيت **Python 3.13** (أو 3.11+) ثم نفّذ داخل مجلد المشروع:

```powershell
cd AiEngine
py -3.13 -m venv .venv
.\.venv\Scripts\activate
python -m pip install --upgrade pip
pip install -r requirements.txt
```

> تم ضبط `requirements.txt` ليعمل مباشرة مع **Python 3.13** بدون الحاجة لـ `rembg` (الذي قد يسبب مشاكل بناء مع `numba` على 3.13)، حيث يعمل `IS-Net` و `Depth Anything V2` مباشرة عبر `onnxruntime`.

### (اختياري) تحميل موديلات ONNX للعمل 100% بدون إنترنت
يمكنك تشغيل البرنامج مباشرة بدونه (يوجد fallback محلي بـ OpenCV/GrabCut)، أو تحميل الموديلات التالية لتحقيق أعلى جودة عزل وعمق:

```powershell
python download_models.py --isnet --depth
```

كما يمكنك وضع ملف `pidinet.onnx` أو `dexined.onnx` داخل `AiEngine/models/` لاستخدامه تلقائياً في استخراج الحواف الفنية.

## 2. تشغيل أو بناء تطبيق الويندوز (`DesktopApp`)
تأكد من تثبيت **.NET 8 SDK** ثم من المجلد الرئيسي للمشروع:

```powershell
# تشغيل مباشر للتجربة
dotnet run --project DesktopApp

# أو بناء ملف EXE نهائي (Release)
dotnet publish DesktopApp -c Release -r win-x64 --self-contained false -o ./publish
```

> ملاحظة: يبحث برنامج C# تلقائياً عن `AiEngine/.venv/Scripts/python.exe` ويشغّل `AiEngine/main.py` في الخلفية بدون نافذة cmd (`CreateNoWindow = true`) ويغلقه تماماً عند إغلاق النافذة لتفريغ الرامات.

## 3. اختصارات الكيبورد
- `Ctrl + O`: فتح صورة (أو اسحب وأفلت الصورة مباشرة على مساحة العمل)
- `Ctrl + R`: إعادة الرسم / توليد الفيديو ثلاثي الأبعاد
- `Ctrl + S`: حفظ النتيجة (PNG / MP4 / GIF)
