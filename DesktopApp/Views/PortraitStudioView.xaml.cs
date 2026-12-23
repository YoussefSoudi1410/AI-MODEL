using System.Globalization;
using System.IO;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using DesktopApp.Models;
using DesktopApp.Services;
using Microsoft.Win32;

namespace DesktopApp.Views;

public partial class PortraitStudioView : UserControl
{
    private PythonEngineService? _engine;
    private HistoryService? _history;
    private CancellationTokenSource? _renderCts;
    private CancellationTokenSource? _debounceCts;

    private string? _sourceFilePath;
    private string? _cachedImageHash;
    private string _customHairstylePngPath = string.Empty;
    private byte[]? _lastPreviewPngBytes;
    private readonly List<SpotHealPointDto> _manualSpots = new();

    private bool _isUiReady;
    private bool _suppressRender;
    private bool _isPanning;
    private Point _panLastPt;

    public event Action<string>? StatusChanged;
    public event Func<Task>? HistorySaved;
    public event Func<string, Task>? SendToArtStudioRequested;

    public PortraitStudioView()
    {
        InitializeComponent();
        _isUiReady = true;
    }

    public void AttachServices(PythonEngineService engine, HistoryService history)
    {
        _engine = engine;
        _history = history;
    }

    public async Task RefreshHairstylePresetsAsync()
    {
        if (_engine is null) return;
        try
        {
            var resp = await _engine.GetHairstylePresetsAsync();
            if (resp.Presets.Count == 0) return;

            _suppressRender = true;
            CmbHairstylePreset.Items.Clear();
            foreach (var p in resp.Presets)
            {
                CmbHairstylePreset.Items.Add(new ComboBoxItem { Tag = p.Id, Content = p.Name });
            }
            if (CmbHairstylePreset.Items.Count > 0) CmbHairstylePreset.SelectedIndex = 0;
            _suppressRender = false;
        }
        catch
        {
            _suppressRender = false;
        }
    }

    public async Task RestoreFromHistoryAsync(HistoryItem item)
    {
        if (string.IsNullOrWhiteSpace(item.SourceImagePath) || !File.Exists(item.SourceImagePath))
        {
            MessageBox.Show(
                Window.GetWindow(this),
                $"The original portrait image could not be found:\n{item.SourceImagePath}",
                "Source Image Missing",
                MessageBoxButton.OK,
                MessageBoxImage.Information);
            return;
        }

        PortraitRenderRequest? saved = null;
        try
        {
            saved = JsonSerializer.Deserialize<PortraitRenderRequest>(item.ParametersJson);
        }
        catch
        {
            saved = null;
        }

        bool ok = await LoadPortraitAsync(item.SourceImagePath, triggerInitialRender: false);
        if (!ok) return;

        if (saved is not null)
        {
            ApplyRequestToControls(saved);
        }
        await ExecuteRenderAsync();
    }

    // ------------------------------------------------------------------
    // Loading & Mask Analysis
    // ------------------------------------------------------------------
    private void Root_DragOver(object sender, DragEventArgs e)
    {
        e.Effects = e.Data.GetDataPresent(DataFormats.FileDrop) ? DragDropEffects.Copy : DragDropEffects.None;
        e.Handled = true;
    }

    private async void Root_Drop(object sender, DragEventArgs e)
    {
        if (e.Data.GetData(DataFormats.FileDrop) is string[] files && files.Length > 0)
        {
            await LoadPortraitAsync(files[0]);
        }
    }

    private async void OpenPortrait_Click(object sender, RoutedEventArgs e)
    {
        var dlg = new OpenFileDialog
        {
            Title = "Open Portrait Image",
            Filter = "Image Files (*.png;*.jpg;*.jpeg;*.webp)|*.png;*.jpg;*.jpeg;*.webp|All Files (*.*)|*.*"
        };
        if (dlg.ShowDialog(Window.GetWindow(this)) == true)
        {
            await LoadPortraitAsync(dlg.FileName);
        }
    }

    private async Task<bool> LoadPortraitAsync(string filePath, bool triggerInitialRender = true)
    {
        if (_engine is null || !File.Exists(filePath)) return false;

        _sourceFilePath = filePath;
        _manualSpots.Clear();
        UpdateSpotCountLabel();

        SetBusy(true, "Extracting Face, Hair, Skin & Iris masks locally...");
        try
        {
            var res = await _engine.AnalyzePortraitAsync(filePath);
            _cachedImageHash = res.ImageHash;

            if (!string.IsNullOrEmpty(res.OriginalPreviewB64))
            {
                var origBmp = DecodeBase64(res.OriginalPreviewB64);
                ImgOriginal.Source = origBmp;
                ImgEdited.Source = origBmp;
                _lastPreviewPngBytes = Convert.FromBase64String(res.OriginalPreviewB64);
            }

            MaskHairImg.Source = DecodeBase64(res.HairMaskB64);
            MaskSkinImg.Source = DecodeBase64(res.SkinMaskB64);
            MaskEyesImg.Source = DecodeBase64(res.EyesMaskB64);
            MaskLipsImg.Source = DecodeBase64(res.LipsMaskB64);

            DropHintPanel.Visibility = Visibility.Collapsed;
            CanvasViewport.Visibility = Visibility.Visible;
            BtnExportPortrait.IsEnabled = true;
            BtnSendToArt.IsEnabled = true;
            BtnSavePortraitHistory.IsEnabled = true;

            PortraitDimsLabel.Text = $"{res.Width} × {res.Height}";
            PortraitTimingLabel.Text = $"Analyze: {res.ElapsedMs} ms";

            string lm = res.Backends is not null && res.Backends.TryGetValue("landmarks", out var lv) ? lv : "fallback";
            string seg = res.Backends is not null && res.Backends.TryGetValue("segmentation", out var sv) ? sv : "opencv";
            BackendStatusLabel.Text = $"{Path.GetFileName(filePath)}  ·  {lm} / {seg}";

            ResetZoomInternal();
            UpdateSplitClip();

            if (triggerInitialRender)
            {
                await ExecuteRenderAsync();
            }
            return true;
        }
        catch (Exception ex)
        {
            StatusChanged?.Invoke($"Portrait analyze failed: {ex.Message}");
            return false;
        }
        finally
        {
            SetBusy(false);
        }
    }

    // ------------------------------------------------------------------
    // Debounced Render Pipeline (150ms + CancellationTokenSource)
    // ------------------------------------------------------------------
    private void ControlDebounced_Changed(object sender, RoutedEventArgs e)
    {
        if (!_isUiReady || _suppressRender) return;
        OmbreTipRow.Visibility = ChkHairOmbre.IsChecked == true ? Visibility.Visible : Visibility.Collapsed;
        ScheduleDebouncedRender();
    }

    private void SliderDebounced_Changed(object sender, RoutedPropertyChangedEventArgs<double> e)
    {
        if (!_isUiReady) return;
        SyncLabels();
        if (_suppressRender) return;
        ScheduleDebouncedRender();
    }

    private void HairstylePreset_Changed(object sender, SelectionChangedEventArgs e)
    {
        if (!_isUiReady || _suppressRender) return;
        _customHairstylePngPath = string.Empty;
        ScheduleDebouncedRender();
    }

    private void ScheduleDebouncedRender()
    {
        if (string.IsNullOrEmpty(_cachedImageHash)) return;
        _debounceCts?.Cancel();
        _debounceCts?.Dispose();
        _debounceCts = new CancellationTokenSource();
        var ct = _debounceCts.Token;

        _ = Task.Run(async () =>
        {
            try
            {
                await Task.Delay(150, ct);
                if (!ct.IsCancellationRequested)
                {
                    await Dispatcher.InvokeAsync(async () => await ExecuteRenderAsync());
                }
            }
            catch (OperationCanceledException) { }
        }, ct);
    }

    private async Task ExecuteRenderAsync()
    {
        if (_engine is null || string.IsNullOrEmpty(_cachedImageHash)) return;

        _renderCts?.Cancel();
        _renderCts?.Dispose();
        _renderCts = new CancellationTokenSource();
        var ct = _renderCts.Token;

        try
        {
            var req = BuildRenderRequest();
            var res = await _engine.RenderPortraitAsync(req, ct);
            if (ct.IsCancellationRequested) return;

            _lastPreviewPngBytes = Convert.FromBase64String(res.ImageB64);
            ImgEdited.Source = LoadBitmapBytes(_lastPreviewPngBytes);
            PortraitTimingLabel.Text = $"Render: {res.ElapsedMs} ms";
            UpdateSplitClip();
        }
        catch (OperationCanceledException) { }
        catch (Exception ex)
        {
            StatusChanged?.Invoke($"Portrait render error: {ex.Message}");
        }
    }

    private PortraitRenderRequest BuildRenderRequest(string exportFmt = "png") => new()
    {
        ImageHash = _cachedImageHash,
        HairColor = TxtHairColor.Text.Trim(),
        HairOmbreEnabled = ChkHairOmbre.IsChecked == true,
        HairOmbreTipColor = TxtHairOmbreTip.Text.Trim(),
        HairStrength = SldHairStrength.Value,
        HairBrightness = SldHairBright.Value,
        HairSaturation = SldHairSat.Value,
        HairGloss = SldHairGloss.Value,
        HairFeather = SldHairFeather.Value,
        HairstylePreset = GetComboTag(CmbHairstylePreset, "none"),
        HairstyleCustomPng = _customHairstylePngPath,
        HairstyleVolume = SldHairVolume.Value,
        HairstyleOpacity = 0.90,
        EyeColor = TxtEyeColor.Text.Trim(),
        EyeIntensity = SldEyeIntensity.Value,
        EyeIrisScale = SldIrisScale.Value,
        EyeLimbalRing = SldLimbal.Value,
        EyeScleraWhitening = SldSclera.Value,
        EyeCatchlightBoost = SldCatchlight.Value,
        SkinLightness = SldSkinLight.Value,
        SkinWarmth = SldSkinWarmth.Value,
        SkinSaturation = SldSkinSat.Value,
        SkinRednessReduction = SldRedness.Value,
        AutoBlemishEnabled = ChkAutoBlemish.IsChecked == true,
        BlemishSensitivity = SldBlemishSens.Value,
        PreserveMoles = ChkPreserveMoles.IsChecked == true,
        ManualSpots = _manualSpots.ToList(),
        SkinSmoothing = SldSmooth.Value,
        TexturePreserve = SldTexture.Value,
        OilControl = SldOil.Value,
        UnderEyeLift = SldUnderEye.Value,
        LipColor = TxtLipColor.Text.Trim(),
        LipOpacity = SldLipOpacity.Value,
        LipGloss = SldLipGloss.Value,
        BrowColor = TxtBrowColor.Text.Trim(),
        BrowStrength = SldBrowStrength.Value,
        TeethWhitening = SldTeeth.Value,
        ExportFormat = exportFmt,
        JpegQuality = 92
    };

    private void ApplyRequestToControls(PortraitRenderRequest r)
    {
        _suppressRender = true;
        TxtHairColor.Text = r.HairColor;
        ChkHairOmbre.IsChecked = r.HairOmbreEnabled;
        TxtHairOmbreTip.Text = r.HairOmbreTipColor;
        OmbreTipRow.Visibility = r.HairOmbreEnabled ? Visibility.Visible : Visibility.Collapsed;
        SldHairStrength.Value = r.HairStrength;
        SldHairBright.Value = r.HairBrightness;
        SldHairSat.Value = r.HairSaturation;
        SldHairGloss.Value = r.HairGloss;
        SldHairFeather.Value = r.HairFeather;
        SelectComboTag(CmbHairstylePreset, r.HairstylePreset);
        _customHairstylePngPath = r.HairstyleCustomPng ?? string.Empty;
        SldHairVolume.Value = r.HairstyleVolume;

        TxtEyeColor.Text = r.EyeColor;
        SldEyeIntensity.Value = r.EyeIntensity;
        SldIrisScale.Value = r.EyeIrisScale;
        SldLimbal.Value = r.EyeLimbalRing;
        SldSclera.Value = r.EyeScleraWhitening;
        SldCatchlight.Value = r.EyeCatchlightBoost;

        SldSkinLight.Value = r.SkinLightness;
        SldSkinWarmth.Value = r.SkinWarmth;
        SldSkinSat.Value = r.SkinSaturation;
        SldRedness.Value = r.SkinRednessReduction;

        ChkAutoBlemish.IsChecked = r.AutoBlemishEnabled;
        SldBlemishSens.Value = r.BlemishSensitivity;
        ChkPreserveMoles.IsChecked = r.PreserveMoles;
        _manualSpots.Clear();
        if (r.ManualSpots is not null) _manualSpots.AddRange(r.ManualSpots);
        UpdateSpotCountLabel();

        SldSmooth.Value = r.SkinSmoothing;
        SldTexture.Value = r.TexturePreserve;
        SldOil.Value = r.OilControl;
        SldUnderEye.Value = r.UnderEyeLift;

        TxtLipColor.Text = r.LipColor;
        SldLipOpacity.Value = r.LipOpacity;
        SldLipGloss.Value = r.LipGloss;
        TxtBrowColor.Text = r.BrowColor;
        SldBrowStrength.Value = r.BrowStrength;
        SldTeeth.Value = r.TeethWhitening;
        _suppressRender = false;
        SyncLabels();
    }

    // ------------------------------------------------------------------
    // Presets & Section Resets
    // ------------------------------------------------------------------
    private void HairSwatch_Click(object sender, RoutedEventArgs e)
    {
        if (sender is Button b && b.Tag is string hex)
        {
            TxtHairColor.Text = hex;
            if (SldHairStrength.Value < 0.25) SldHairStrength.Value = 0.65;
        }
    }

    private void EyePreset_Click(object sender, RoutedEventArgs e)
    {
        if (sender is Button b && b.Tag is string hex)
        {
            TxtEyeColor.Text = hex;
            if (SldEyeIntensity.Value < 0.25) SldEyeIntensity.Value = 0.68;
        }
    }

    private void SkinPreset_Click(object sender, RoutedEventArgs e)
    {
        if (sender is not Button b || b.Tag is not string raw) return;
        var p = raw.Split(',');
        if (p.Length != 4) return;
        _suppressRender = true;
        SldSkinLight.Value = double.Parse(p[0], CultureInfo.InvariantCulture);
        SldSkinWarmth.Value = double.Parse(p[1], CultureInfo.InvariantCulture);
        SldSkinSat.Value = double.Parse(p[2], CultureInfo.InvariantCulture);
        SldRedness.Value = double.Parse(p[3], CultureInfo.InvariantCulture);
        _suppressRender = false;
        SyncLabels();
        ScheduleDebouncedRender();
    }

    private void LipSwatch_Click(object sender, RoutedEventArgs e)
    {
        if (sender is Button b && b.Tag is string hex)
        {
            TxtLipColor.Text = hex;
            if (SldLipOpacity.Value < 0.2) SldLipOpacity.Value = 0.45;
        }
    }

    private void ImportHairstylePng_Click(object sender, RoutedEventArgs e)
    {
        var dlg = new OpenFileDialog
        {
            Title = "Import Transparent Hairstyle PNG",
            Filter = "PNG Image (*.png)|*.png"
        };
        if (dlg.ShowDialog(Window.GetWindow(this)) == true)
        {
            _customHairstylePngPath = dlg.FileName;
            StatusChanged?.Invoke($"Loaded custom hairstyle: {Path.GetFileName(dlg.FileName)}");
            ScheduleDebouncedRender();
        }
    }

    private void ResetHair_Click(object sender, RoutedEventArgs e)
    {
        _suppressRender = true;
        SldHairStrength.Value = 0;
        SldHairBright.Value = 0;
        SldHairSat.Value = 0;
        SldHairGloss.Value = 0;
        SldHairFeather.Value = 3;
        ChkHairOmbre.IsChecked = false;
        OmbreTipRow.Visibility = Visibility.Collapsed;
        _customHairstylePngPath = string.Empty;
        CmbHairstylePreset.SelectedIndex = 0;
        SldHairVolume.Value = 1.0;
        _suppressRender = false;
        SyncLabels();
        ScheduleDebouncedRender();
    }

    private void ResetEyes_Click(object sender, RoutedEventArgs e)
    {
        _suppressRender = true;
        SldEyeIntensity.Value = 0;
        SldIrisScale.Value = 1.0;
        SldLimbal.Value = 0;
        SldSclera.Value = 0;
        SldCatchlight.Value = 0;
        _suppressRender = false;
        SyncLabels();
        ScheduleDebouncedRender();
    }

    private void ResetSkinTone_Click(object sender, RoutedEventArgs e)
    {
        _suppressRender = true;
        SldSkinLight.Value = 0;
        SldSkinWarmth.Value = 0;
        SldSkinSat.Value = 0;
        SldRedness.Value = 0;
        _suppressRender = false;
        SyncLabels();
        ScheduleDebouncedRender();
    }

    private void ResetRetouch_Click(object sender, RoutedEventArgs e)
    {
        _suppressRender = true;
        ChkAutoBlemish.IsChecked = false;
        ChkPreserveMoles.IsChecked = true;
        SldBlemishSens.Value = 0.55;
        SldSmooth.Value = 0;
        SldTexture.Value = 0.65;
        SldOil.Value = 0;
        SldUnderEye.Value = 0;
        _manualSpots.Clear();
        UpdateSpotCountLabel();
        _suppressRender = false;
        SyncLabels();
        ScheduleDebouncedRender();
    }

    private void ResetLipsBrows_Click(object sender, RoutedEventArgs e)
    {
        _suppressRender = true;
        SldLipOpacity.Value = 0;
        SldLipGloss.Value = 0;
        SldBrowStrength.Value = 0;
        SldTeeth.Value = 0;
        _suppressRender = false;
        SyncLabels();
        ScheduleDebouncedRender();
    }

    // ------------------------------------------------------------------
    // Before/After Split, Zoom/Pan, & Interactive Spot Heal Brush
    // ------------------------------------------------------------------
    private void ViewMode_Changed(object sender, RoutedEventArgs e)
    {
        if (!_isUiReady) return;
        UpdateSplitClip();
    }

    private void SplitSlider_ValueChanged(object sender, RoutedPropertyChangedEventArgs<double> e) => UpdateSplitClip();
    private void CanvasViewport_SizeChanged(object sender, SizeChangedEventArgs e) => UpdateSplitClip();

    private void UpdateSplitClip()
    {
        if (!_isUiReady) return;
        bool split = BtnViewSplit.IsChecked == true;
        bool after = BtnViewAfter.IsChecked == true;
        bool before = BtnViewBefore.IsChecked == true;

        ImgOriginal.Visibility = (split || before) ? Visibility.Visible : Visibility.Collapsed;
        ImgEdited.Visibility = (split || after) ? Visibility.Visible : Visibility.Collapsed;
        SplitSlider.Visibility = split ? Visibility.Visible : Visibility.Collapsed;
        SplitDivider.Visibility = split ? Visibility.Visible : Visibility.Collapsed;

        if (split && CanvasViewport.ActualWidth > 10 && CanvasViewport.ActualHeight > 10)
        {
            double splitX = CanvasViewport.ActualWidth * SplitSlider.Value;
            // Convert viewport splitX into ImgEdited local coordinates accounting for zoom/pan
            var topLeft = CanvasViewport.TranslatePoint(new Point(splitX, 0), ImgEdited);
            double clipX = Math.Clamp(topLeft.X, 0, Math.Max(0, ImgEdited.ActualWidth));
            ImgEdited.Clip = new RectangleGeometry(new Rect(clipX, 0, Math.Max(0, ImgEdited.ActualWidth - clipX), Math.Max(0, ImgEdited.ActualHeight)));
            SplitDivider.Margin = new Thickness(splitX - 1, 0, 0, 0);
        }
        else
        {
            ImgEdited.Clip = null;
        }
    }

    private void CanvasViewport_MouseWheel(object sender, MouseWheelEventArgs e)
    {
        double factor = e.Delta > 0 ? 1.15 : 0.87;
        double next = Math.Clamp(CanvasScale.ScaleX * factor, 0.75, 4.5);
        CanvasScale.ScaleX = next;
        CanvasScale.ScaleY = next;
        UpdateSpotCountLabel();
        UpdateSplitClip();
    }

    private void CanvasViewport_PanStart(object sender, MouseButtonEventArgs e)
    {
        _isPanning = true;
        _panLastPt = e.GetPosition(CanvasViewport);
        CanvasViewport.CaptureMouse();
    }

    private void CanvasViewport_PanEnd(object sender, MouseButtonEventArgs e)
    {
        _isPanning = false;
        CanvasViewport.ReleaseMouseCapture();
    }

    private void CanvasViewport_MouseMove(object sender, MouseEventArgs e)
    {
        var pos = e.GetPosition(CanvasViewport);

        if (_isPanning)
        {
            CanvasPan.X += pos.X - _panLastPt.X;
            CanvasPan.Y += pos.Y - _panLastPt.Y;
            _panLastPt = pos;
            UpdateSplitClip();
        }

        if (ChkSpotBrush.IsChecked == true)
        {
            double d = SldBrushSize.Value;
            BrushCursorCircle.Width = d;
            BrushCursorCircle.Height = d;
            Canvas.SetLeft(BrushCursorCircle, pos.X - d * 0.5);
            Canvas.SetTop(BrushCursorCircle, pos.Y - d * 0.5);
            BrushCursorCircle.Visibility = Visibility.Visible;
        }
        else
        {
            BrushCursorCircle.Visibility = Visibility.Collapsed;
        }
    }

    private void CanvasViewport_MouseLeave(object sender, MouseEventArgs e)
    {
        BrushCursorCircle.Visibility = Visibility.Collapsed;
    }

    private void SpotBrush_Changed(object sender, RoutedEventArgs e)
    {
        if (!_isUiReady) return;
        CanvasViewport.Cursor = ChkSpotBrush.IsChecked == true ? Cursors.None : Cursors.Arrow;
        if (ChkSpotBrush.IsChecked != true) BrushCursorCircle.Visibility = Visibility.Collapsed;
    }

    private void BrushSize_Changed(object sender, RoutedPropertyChangedEventArgs<double> e)
    {
        if (!_isUiReady) return;
        LblBrushSize.Text = $"{Math.Round(SldBrushSize.Value)}px";
    }

    private async void Image_SpotClick(object sender, MouseButtonEventArgs e)
    {
        if (ChkSpotBrush.IsChecked != true || string.IsNullOrEmpty(_cachedImageHash)) return;
        if (sender is not Image img || img.ActualWidth < 4 || img.ActualHeight < 4) return;

        var pt = e.GetPosition(img);
        double nx = Math.Clamp(pt.X / img.ActualWidth, 0.0, 1.0);
        double ny = Math.Clamp(pt.Y / img.ActualHeight, 0.0, 1.0);
        double nr = Math.Clamp((SldBrushSize.Value * 0.5) / Math.Max(img.ActualWidth, img.ActualHeight), 0.006, 0.06);

        _manualSpots.Add(new SpotHealPointDto { X = nx, Y = ny, Radius = nr });
        UpdateSpotCountLabel();
        await ExecuteRenderAsync();
    }

    private async void UndoSpot_Click(object sender, RoutedEventArgs e)
    {
        if (_manualSpots.Count == 0) return;
        _manualSpots.RemoveAt(_manualSpots.Count - 1);
        UpdateSpotCountLabel();
        await ExecuteRenderAsync();
    }

    private async void ClearSpots_Click(object sender, RoutedEventArgs e)
    {
        if (_manualSpots.Count == 0) return;
        _manualSpots.Clear();
        UpdateSpotCountLabel();
        await ExecuteRenderAsync();
    }

    private void ResetZoom_Click(object sender, RoutedEventArgs e) => ResetZoomInternal();

    private void ResetZoomInternal()
    {
        CanvasScale.ScaleX = 1;
        CanvasScale.ScaleY = 1;
        CanvasPan.X = 0;
        CanvasPan.Y = 0;
        UpdateSpotCountLabel();
        UpdateSplitClip();
    }

    private void UpdateSpotCountLabel()
    {
        LblSpotCount.Text = $"{_manualSpots.Count} spot(s)";
        SpotBadgeLabel.Text = $"  ·  Zoom: {Math.Round(CanvasScale.ScaleX * 100)}%";
    }

    // ------------------------------------------------------------------
    // Export, History, & Send to Art Studio
    // ------------------------------------------------------------------
    private async void SaveHistory_Click(object sender, RoutedEventArgs e)
    {
        if (_history is null || string.IsNullOrEmpty(_cachedImageHash) || _lastPreviewPngBytes is null) return;
        try
        {
            var thumbPath = await _history.SaveThumbnailFromBytesAsync(_lastPreviewPngBytes, decodeWidth: 200);
            var req = BuildRenderRequest();
            var item = new HistoryItem
            {
                Title = Path.GetFileNameWithoutExtension(_sourceFilePath ?? "portrait"),
                CreatedAt = DateTimeOffset.UtcNow.ToString("O"),
                Mode = "Portrait Retouch",
                StyleName = "portrait_retouch",
                ColorTheme = req.HairstylePreset != "none" ? req.HairstylePreset : "Retouch",
                SourceImagePath = _sourceFilePath ?? string.Empty,
                OutputPath = null,
                ThumbnailPath = thumbPath,
                ParametersJson = JsonSerializer.Serialize(req),
                RenderTimeMs = 0,
                IsFavorite = false
            };

            await _history.AddItemAsync(item);
            if (HistorySaved is not null) await HistorySaved.Invoke();
            StatusChanged?.Invoke("Saved Portrait Retouch look to History.");
        }
        catch (Exception ex)
        {
            StatusChanged?.Invoke($"Could not save look: {ex.Message}");
        }
    }

    private async void ExportPortrait_Click(object sender, RoutedEventArgs e)
    {
        if (_engine is null || string.IsNullOrEmpty(_cachedImageHash)) return;

        var dlg = new SaveFileDialog
        {
            Title = "Export Retouched Portrait",
            Filter = "PNG Image (*.png)|*.png|JPEG Image (*.jpg)|*.jpg",
            FileName = $"{Path.GetFileNameWithoutExtension(_sourceFilePath ?? "portrait")}_retouched.png"
        };
        if (dlg.ShowDialog(Window.GetWindow(this)) != true) return;

        string fmt = dlg.FileName.EndsWith(".jpg", StringComparison.OrdinalIgnoreCase) ||
                     dlg.FileName.EndsWith(".jpeg", StringComparison.OrdinalIgnoreCase)
            ? "jpg"
            : "png";

        SetBusy(true, "Exporting full-resolution portrait...");
        try
        {
            var res = await _engine.ExportPortraitAsync(BuildRenderRequest(fmt));
            var bytes = Convert.FromBase64String(res.ImageB64);
            await File.WriteAllBytesAsync(dlg.FileName, bytes);
            StatusChanged?.Invoke($"Saved {Path.GetFileName(dlg.FileName)} ({res.Width}×{res.Height})");
        }
        catch (Exception ex)
        {
            StatusChanged?.Invoke($"Export failed: {ex.Message}");
        }
        finally
        {
            SetBusy(false);
        }
    }

    private async void SendToArtStudio_Click(object sender, RoutedEventArgs e)
    {
        if (_engine is null || string.IsNullOrEmpty(_cachedImageHash) || SendToArtStudioRequested is null) return;

        SetBusy(true, "Sending retouched portrait to Art Studio...");
        try
        {
            var res = await _engine.ExportPortraitAsync(BuildRenderRequest("png"));
            var bytes = Convert.FromBase64String(res.ImageB64);
            string tempDir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "GenerativeArtStudio",
                "handoff");
            Directory.CreateDirectory(tempDir);
            string outPath = Path.Combine(tempDir, $"portrait_handoff_{DateTime.UtcNow:yyyyMMdd_HHmmss}.png");
            await File.WriteAllBytesAsync(outPath, bytes);
            await SendToArtStudioRequested.Invoke(outPath);
        }
        catch (Exception ex)
        {
            StatusChanged?.Invoke($"Send to Art Studio failed: {ex.Message}");
        }
        finally
        {
            SetBusy(false);
        }
    }

    // ------------------------------------------------------------------
    // Helpers
    // ------------------------------------------------------------------
    private void SyncLabels()
    {
        LblHairStrength.Text = $"{Math.Round(SldHairStrength.Value * 100)}%";
        LblHairBright.Text = $"{Math.Round(SldHairBright.Value * 100)}%";
        LblHairSat.Text = $"{Math.Round(SldHairSat.Value * 100)}%";
        LblHairGloss.Text = $"{Math.Round(SldHairGloss.Value * 100)}%";
        LblHairFeather.Text = $"{Math.Round(SldHairFeather.Value)}px";
        LblHairVolume.Text = $"{Math.Round(SldHairVolume.Value * 100)}%";

        LblEyeIntensity.Text = $"{Math.Round(SldEyeIntensity.Value * 100)}%";
        LblIrisScale.Text = $"{Math.Round(SldIrisScale.Value * 100)}%";
        LblLimbal.Text = $"{Math.Round(SldLimbal.Value * 100)}%";
        LblSclera.Text = $"{Math.Round(SldSclera.Value * 100)}%";
        LblCatchlight.Text = $"{Math.Round(SldCatchlight.Value * 100)}%";

        LblSkinLight.Text = $"{Math.Round(SldSkinLight.Value * 100)}%";
        LblSkinWarmth.Text = $"{Math.Round(SldSkinWarmth.Value * 100)}%";
        LblSkinSat.Text = $"{Math.Round(SldSkinSat.Value * 100)}%";
        LblRedness.Text = $"{Math.Round(SldRedness.Value * 100)}%";

        LblBlemishSens.Text = $"{Math.Round(SldBlemishSens.Value * 100)}%";
        LblSmooth.Text = $"{Math.Round(SldSmooth.Value * 100)}%";
        LblTexture.Text = $"{Math.Round(SldTexture.Value * 100)}%";
        LblOil.Text = $"{Math.Round(SldOil.Value * 100)}%";
        LblUnderEye.Text = $"{Math.Round(SldUnderEye.Value * 100)}%";

        LblLipOpacity.Text = $"{Math.Round(SldLipOpacity.Value * 100)}%";
        LblLipGloss.Text = $"{Math.Round(SldLipGloss.Value * 100)}%";
        LblBrowStrength.Text = $"{Math.Round(SldBrowStrength.Value * 100)}%";
        LblTeeth.Text = $"{Math.Round(SldTeeth.Value * 100)}%";
    }

    private void SetBusy(bool busy, string msg = "Processing...")
    {
        BusyOverlay.Visibility = busy ? Visibility.Visible : Visibility.Collapsed;
        BusyLabel.Text = msg;
    }

    private static BitmapImage? DecodeBase64(string? b64)
    {
        if (string.IsNullOrEmpty(b64)) return null;
        return LoadBitmapBytes(Convert.FromBase64String(b64));
    }

    private static BitmapImage LoadBitmapBytes(byte[] bytes)
    {
        using var ms = new MemoryStream(bytes);
        var bmp = new BitmapImage();
        bmp.BeginInit();
        bmp.CacheOption = BitmapCacheOption.OnLoad;
        bmp.StreamSource = ms;
        bmp.EndInit();
        bmp.Freeze();
        return bmp;
    }

    private static string GetComboTag(ComboBox box, string fallback)
        => (box.SelectedItem as ComboBoxItem)?.Tag?.ToString() ?? fallback;

    private static void SelectComboTag(ComboBox box, string? tag)
    {
        if (string.IsNullOrWhiteSpace(tag)) return;
        foreach (var obj in box.Items)
        {
            if (obj is ComboBoxItem item &&
                string.Equals(item.Tag?.ToString(), tag, StringComparison.OrdinalIgnoreCase))
            {
                box.SelectedItem = item;
                return;
            }
        }
    }
}
