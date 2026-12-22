using System.IO;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using DesktopApp.Models;
using DesktopApp.Services;
using Microsoft.Win32;

namespace DesktopApp;

public partial class MainWindow : Window
{
    private readonly PythonEngineService _engine = new();
    private CancellationTokenSource? _renderCts;

    private string? _sourceFilePath;
    private string? _cachedImageHash;
    private byte[]? _lastPngBytes;
    private string? _lastSvgContent;
    private AnimatedRenderResponse? _lastAnimation;
    private bool _isUiReady;

    public MainWindow()
    {
        InitializeComponent();
        _isUiReady = true;
    }

    private async void Window_Loaded(object sender, RoutedEventArgs e)
    {
        UpdateStatus("Booting local Python engine on 127.0.0.1:8765...", StatusBrush("StatusWarn"));
        bool ok = await _engine.StartOrAttachAsync();
        if (ok)
        {
            var health = await _engine.CheckHealthAsync();
            UpdateStatus("Python AI Engine Ready (CPU)", StatusBrush("StatusGood"));
            if (health is not null)
            {
                StatusRam.Text = $"RAM: {health.RamMb:0.0} MB";
            }
        }
        else
        {
            UpdateStatus(_engine.LastError ?? "Python Engine Offline", StatusBrush("StatusError"));
        }
    }

    private void Window_Closing(object? sender, System.ComponentModel.CancelEventArgs e)
    {
        _renderCts?.Cancel();
        RevealPlayer.Stop();
        RevealPlayer.Source = null;
        _engine.Dispose();
    }

    // ------------------------------------------------------------------
    // Custom Titlebar Controls
    // ------------------------------------------------------------------
    private void Minimize_Click(object sender, RoutedEventArgs e) => WindowState = WindowState.Minimized;

    private void MaxRestore_Click(object sender, RoutedEventArgs e)
    {
        WindowState = WindowState == WindowState.Maximized ? WindowState.Normal : WindowState.Maximized;
        BtnMaxRestore.Content = WindowState == WindowState.Maximized ? "❐" : "□";
    }

    private void Close_Click(object sender, RoutedEventArgs e) => Close();

    // ------------------------------------------------------------------
    // Keyboard Shortcuts & Drag/Drop
    // ------------------------------------------------------------------
    private void Window_KeyDown(object sender, KeyEventArgs e)
    {
        if (Keyboard.Modifiers == ModifierKeys.Control)
        {
            if (e.Key == Key.O) { OpenImage_Click(sender, e); e.Handled = true; }
            else if (e.Key == Key.S) { SaveActiveResult(); e.Handled = true; }
            else if (e.Key == Key.R) { Render_Click(sender, e); e.Handled = true; }
        }
    }

    private void Window_DragOver(object sender, DragEventArgs e)
    {
        e.Effects = e.Data.GetDataPresent(DataFormats.FileDrop) ? DragDropEffects.Copy : DragDropEffects.None;
        e.Handled = true;
    }

    private async void Window_Drop(object sender, DragEventArgs e)
    {
        if (e.Data.GetData(DataFormats.FileDrop) is string[] files && files.Length > 0)
        {
            await LoadSourceImageAsync(files[0]);
        }
    }

    private async void OpenImage_Click(object sender, RoutedEventArgs e)
    {
        var dlg = new OpenFileDialog
        {
            Title = "Open Source Image",
            Filter = "Image Files (*.png;*.jpg;*.jpeg;*.webp)|*.png;*.jpg;*.jpeg;*.webp|All Files (*.*)|*.*"
        };
        if (dlg.ShowDialog(this) == true)
        {
            await LoadSourceImageAsync(dlg.FileName);
        }
    }

    private async void Reanalyze_Click(object sender, RoutedEventArgs e)
    {
        if (!string.IsNullOrEmpty(_sourceFilePath))
        {
            await LoadSourceImageAsync(_sourceFilePath);
        }
    }

    private async Task LoadSourceImageAsync(string filePath)
    {
        if (!File.Exists(filePath)) return;
        _sourceFilePath = filePath;
        ActiveFileLabel.Text = Path.GetFileName(filePath);
        OriginalImageView.Source = LoadBitmapNoLock(filePath);
        DropHintPanel.Visibility = Visibility.Collapsed;
        StaticCanvasHost.Visibility = Visibility.Visible;
        VideoPlayerHost.Visibility = Visibility.Collapsed;

        SetBusy(true, "Analyzing Mask, Depth & Edge maps locally...");
        try
        {
            var res = await _engine.AnalyzeImageAsync(
                filePath,
                removeBackground: ChkRemoveBg.IsChecked == true,
                estimateDepth: ChkUseDepth.IsChecked == true,
                detectEdges: ChkUseEdges.IsChecked == true);

            _cachedImageHash = res.ImageHash;
            MaskPreviewImg.Source = DecodeBase64Image(res.MaskPreviewB64);
            DepthPreviewImg.Source = DecodeBase64Image(res.DepthPreviewB64);
            EdgePreviewImg.Source = DecodeBase64Image(res.EdgePreviewB64);

            StatusDims.Text = $"{res.Width} × {res.Height}";
            StatusRam.Text = $"RAM: {res.RamMb:0.0} MB";
            StatusTime.Text = $"Vision: {res.ElapsedMs} ms";
            OverlayStatusText.Text = res.CacheHit ? "Vision cache hit" : "Vision maps cached";

            if (ModeStaticBtn.IsChecked == true)
            {
                await ExecuteStaticRenderAsync(fullRes: false);
            }
        }
        catch (Exception ex)
        {
            UpdateStatus($"Analyze failed: {ex.Message}", StatusBrush("StatusError"));
        }
        finally
        {
            SetBusy(false);
        }
    }

    // ------------------------------------------------------------------
    // Mode & Control Handlers
    // ------------------------------------------------------------------
    private void Mode_Changed(object sender, RoutedEventArgs e)
    {
        if (!_isUiReady) return;
        bool isStatic = ModeStaticBtn.IsChecked == true;
        StaticControlsPanel.Visibility = isStatic ? Visibility.Visible : Visibility.Collapsed;
        AnimatedControlsPanel.Visibility = isStatic ? Visibility.Collapsed : Visibility.Visible;
        BtnExportPng.Visibility = isStatic ? Visibility.Visible : Visibility.Collapsed;
        BtnExportSvg.Visibility = isStatic ? Visibility.Visible : Visibility.Collapsed;
        BtnExportVideo.Visibility = isStatic ? Visibility.Collapsed : Visibility.Visible;

        if (!string.IsNullOrEmpty(_cachedImageHash))
        {
            StaticCanvasHost.Visibility = isStatic ? Visibility.Visible : Visibility.Collapsed;
            VideoPlayerHost.Visibility = isStatic ? Visibility.Collapsed : Visibility.Visible;
        }
        BtnRender.Content = isStatic ? "Render Preview (Ctrl+R)" : "Render 3D Reveal (Ctrl+R)";
    }

    private void VisionOption_Changed(object sender, RoutedEventArgs e)
    {
        if (!_isUiReady || string.IsNullOrEmpty(_cachedImageHash)) return;
        OverlayStatusText.Text = "Click Re-analyze to update cached maps";
    }

    private void StaticControl_Changed(object sender, SelectionChangedEventArgs e)
    {
        if (!_isUiReady) return;
        string style = GetComboTag(CmbStaticStyle, "flow_field");
        AsciiOptionsPanel.Visibility = style == "ascii_art" ? Visibility.Visible : Visibility.Collapsed;
        StippleOptionsPanel.Visibility = style == "voronoi_stipple" ? Visibility.Visible : Visibility.Collapsed;
        PixelOptionsPanel.Visibility = style == "pixel_art" ? Visibility.Visible : Visibility.Collapsed;
        RenderOptions.SetBitmapScalingMode(
            ResultImageView,
            style == "pixel_art" ? BitmapScalingMode.NearestNeighbor : BitmapScalingMode.HighQuality);
    }

    private void SliderLabel_Changed(object sender, RoutedPropertyChangedEventArgs<double> e)
    {
        if (!_isUiReady) return;
        LblDensity.Text = $"{Math.Round(SldDensity.Value)}";
        LblDetail.Text = $"{Math.Round(SldDetail.Value)}";
        LblDepthWarp.Text = $"{Math.Round(SldDepthWarp.Value * 100)}%";
        LblAsciiSize.Text = $"{Math.Round(SldAsciiSize.Value)}px";
        LblPixelSize.Text = $"{Math.Round(SldPixelSize.Value)}px";
        LblDuration.Text = $"{SldDuration.Value:0.0}s";
        LblFps.Text = $"{Math.Round(SldFps.Value)}";
        LblRotation.Text = $"{Math.Round(SldRotation.Value)}°";
    }

    private void ViewTab_Changed(object sender, RoutedEventArgs e)
    {
        if (!_isUiReady) return;
        UpdateCanvasView();
    }

    private void StaticCanvasHost_SizeChanged(object sender, SizeChangedEventArgs e) => UpdateCanvasView();
    private void SplitRatioSlider_ValueChanged(object sender, RoutedPropertyChangedEventArgs<double> e) => UpdateCanvasView();

    private void UpdateCanvasView()
    {
        if (!_isUiReady) return;
        bool split = ViewSplit.IsChecked == true;
        bool gen = ViewResult.IsChecked == true;

        SplitRatioSlider.Visibility = split && _lastPngBytes is not null ? Visibility.Visible : Visibility.Collapsed;
        SplitDividerLine.Visibility = split && _lastPngBytes is not null ? Visibility.Visible : Visibility.Collapsed;

        OriginalImageView.Visibility = (split || ViewOriginal.IsChecked == true) ? Visibility.Visible : Visibility.Collapsed;
        ResultImageView.Visibility = (split || gen) ? Visibility.Visible : Visibility.Collapsed;

        if (split && StaticCanvasHost.ActualWidth > 10 && StaticCanvasHost.ActualHeight > 10)
        {
            double splitX = StaticCanvasHost.ActualWidth * SplitRatioSlider.Value;
            ResultImageView.Clip = new RectangleGeometry(
                new Rect(splitX, 0, Math.Max(0, StaticCanvasHost.ActualWidth - splitX), StaticCanvasHost.ActualHeight));
            SplitDividerLine.Margin = new Thickness(splitX - 1, 0, 0, 0);
        }
        else
        {
            ResultImageView.Clip = null;
        }
    }

    // ------------------------------------------------------------------
    // Rendering
    // ------------------------------------------------------------------
    private async void Render_Click(object sender, RoutedEventArgs e)
    {
        if (string.IsNullOrEmpty(_cachedImageHash))
        {
            UpdateStatus("Open an image first (Ctrl+O).", StatusBrush("StatusWarn"));
            return;
        }

        if (ModeStaticBtn.IsChecked == true)
        {
            await ExecuteStaticRenderAsync(fullRes: false);
        }
        else
        {
            await ExecuteAnimatedRenderAsync();
        }
    }

    private StaticRenderRequest BuildStaticRequest(bool fullRes) => new()
    {
        ImageHash = _cachedImageHash,
        Style = GetComboTag(CmbStaticStyle, "flow_field"),
        ColorTheme = GetComboTag(CmbColorTheme, "charcoal_ivory"),
        FullResolution = fullRes,
        IncludeSvg = true,
        Density = SldDensity.Value,
        Detail = SldDetail.Value,
        DepthWarp = SldDepthWarp.Value,
        UseMask = ChkRemoveBg.IsChecked == true,
        UseDepth = ChkUseDepth.IsChecked == true,
        EdgeOverlay = ChkUseEdges.IsChecked == true,
        StippleMethod = GetComboTag(CmbStippleMethod, "voronoi"),
        AsciiMode = GetComboTag(CmbAsciiMode, "binary"),
        AsciiGridSize = (int)Math.Round(SldAsciiSize.Value),
        CodeTokens = TxtAsciiTokens.Text,
        PixelSize = (int)Math.Round(SldPixelSize.Value),
        PixelPalette = GetComboTag(CmbPixelPalette, "pico8"),
        PixelDithering = GetComboTag(CmbPixelDither, "bayer"),
        PixelGridLines = ChkPixelGrid.IsChecked == true,
        PixelBgMode = ChkPixelTransparent.IsChecked == true ? "transparent" : "solid",
    };

    private async Task ExecuteStaticRenderAsync(bool fullRes)
    {
        _renderCts?.Cancel();
        _renderCts = new CancellationTokenSource();
        var ct = _renderCts.Token;

        SetBusy(true, fullRes ? "Rendering full-resolution export..." : "Rendering artwork from vision cache...");
        try
        {
            var res = await _engine.RenderStaticAsync(BuildStaticRequest(fullRes), ct);
            _lastPngBytes = Convert.FromBase64String(res.ImageB64);
            _lastSvgContent = res.SvgContent;

            ResultImageView.Source = LoadBitmapFromBytes(_lastPngBytes);
            StaticCanvasHost.Visibility = Visibility.Visible;
            VideoPlayerHost.Visibility = Visibility.Collapsed;
            BtnExportPng.IsEnabled = true;
            BtnExportSvg.IsEnabled = !string.IsNullOrEmpty(_lastSvgContent);
            UpdateCanvasView();

            StatusDims.Text = $"{res.Width} × {res.Height}";
            StatusRam.Text = $"RAM: {res.RamMb:0.0} MB";
            StatusTime.Text = $"Render: {res.ElapsedMs} ms";
            OverlayStatusText.Text = $"{res.PrimitivesCount:N0} vector elements";
            UpdateStatus("Python AI Engine Ready (CPU)", StatusBrush("StatusGood"));
        }
        catch (OperationCanceledException) { }
        catch (Exception ex)
        {
            UpdateStatus($"Render failed: {ex.Message}", StatusBrush("StatusError"));
        }
        finally
        {
            SetBusy(false);
        }
    }

    private async Task ExecuteAnimatedRenderAsync()
    {
        _renderCts?.Cancel();
        _renderCts = new CancellationTokenSource();
        var ct = _renderCts.Token;

        SetBusy(true, "Generating 3D Point Cloud reveal animation...");
        try
        {
            var req = new AnimatedRenderRequest
            {
                ImageHash = _cachedImageHash,
                Format = GetComboTag(CmbVideoFormat, "mp4"),
                Shader = GetComboTag(Cmb3DShader, "particles"),
                DurationSec = SldDuration.Value,
                Fps = (int)Math.Round(SldFps.Value),
                RotationDeg = SldRotation.Value,
                AddButterfly = ChkButterfly.IsChecked == true,
                AddDustTrail = ChkDustTrail.IsChecked == true,
                UseMask = ChkRemoveBg.IsChecked == true,
                UseDepth = ChkUseDepth.IsChecked == true,
                CodeTokens = Txt3DTokens.Text
            };

            var res = await _engine.RenderAnimatedAsync(req, ct);
            _lastAnimation = res;
            BtnExportVideo.IsEnabled = true;

            StaticCanvasHost.Visibility = Visibility.Collapsed;
            VideoPlayerHost.Visibility = Visibility.Visible;
            RevealPlayer.Stop();
            RevealPlayer.Source = new Uri($"{PythonEngineService.BaseUrl}{res.DownloadUrl}");
            RevealPlayer.Play();

            StatusDims.Text = $"{res.Width} × {res.Height} @ {res.Fps}fps";
            StatusRam.Text = $"RAM: {res.RamMb:0.0} MB";
            StatusTime.Text = $"3D Render: {res.ElapsedMs} ms";
            OverlayStatusText.Text = $"{res.PointsCount:N0} pts · {res.Frames} frames ({res.Encoder})";
        }
        catch (OperationCanceledException) { }
        catch (Exception ex)
        {
            UpdateStatus($"3D render failed: {ex.Message}", StatusBrush("StatusError"));
        }
        finally
        {
            SetBusy(false);
        }
    }

    private void VideoPlay_Click(object sender, RoutedEventArgs e) => RevealPlayer.Play();
    private void VideoPause_Click(object sender, RoutedEventArgs e) => RevealPlayer.Pause();
    private void VideoReplay_Click(object sender, RoutedEventArgs e)
    {
        RevealPlayer.Position = TimeSpan.Zero;
        RevealPlayer.Play();
    }

    private void RevealPlayer_MediaEnded(object sender, RoutedEventArgs e)
    {
        RevealPlayer.Position = TimeSpan.Zero;
        RevealPlayer.Play();
    }

    // ------------------------------------------------------------------
    // Native SaveFileDialog Exports
    // ------------------------------------------------------------------
    private void SaveActiveResult()
    {
        if (ModeStaticBtn.IsChecked == true)
            ExportPng_Click(this, new RoutedEventArgs());
        else
            ExportVideo_Click(this, new RoutedEventArgs());
    }

    private async void ExportPng_Click(object sender, RoutedEventArgs e)
    {
        if (string.IsNullOrEmpty(_cachedImageHash)) return;
        var dlg = new SaveFileDialog
        {
            Title = "Export High-Resolution PNG",
            Filter = "PNG Image (*.png)|*.png",
            FileName = "generative_artwork.png"
        };
        if (dlg.ShowDialog(this) != true) return;

        await ExecuteStaticRenderAsync(fullRes: true);
        if (_lastPngBytes is not null)
        {
            await File.WriteAllBytesAsync(dlg.FileName, _lastPngBytes);
            OverlayStatusText.Text = $"Saved {Path.GetFileName(dlg.FileName)}";
        }
    }

    private async void ExportSvg_Click(object sender, RoutedEventArgs e)
    {
        if (string.IsNullOrEmpty(_lastSvgContent)) return;
        var dlg = new SaveFileDialog
        {
            Title = "Export Clean Vector SVG",
            Filter = "SVG Vector (*.svg)|*.svg",
            FileName = "generative_artwork.svg"
        };
        if (dlg.ShowDialog(this) != true) return;

        await File.WriteAllTextAsync(dlg.FileName, _lastSvgContent);
        OverlayStatusText.Text = $"Saved {Path.GetFileName(dlg.FileName)}";
    }

    private async void ExportVideo_Click(object sender, RoutedEventArgs e)
    {
        if (_lastAnimation is null) return;
        string ext = _lastAnimation.Format == "gif" ? "gif" : "mp4";
        var dlg = new SaveFileDialog
        {
            Title = "Export 3D Reveal Animation",
            Filter = ext == "gif" ? "Animated GIF (*.gif)|*.gif" : "MP4 Video (*.mp4)|*.mp4",
            FileName = $"reveal_3d.{ext}"
        };
        if (dlg.ShowDialog(this) != true) return;

        SetBusy(true, $"Saving {ext.ToUpperInvariant()}...");
        try
        {
            await _engine.DownloadOutputFileAsync(_lastAnimation.DownloadUrl, dlg.FileName);
            OverlayStatusText.Text = $"Saved {Path.GetFileName(dlg.FileName)}";
        }
        finally
        {
            SetBusy(false);
        }
    }

    // ------------------------------------------------------------------
    // Helpers
    // ------------------------------------------------------------------
    private void SetBusy(bool busy, string message = "Processing...")
    {
        BusyOverlay.Visibility = busy ? Visibility.Visible : Visibility.Collapsed;
        BusyLabel.Text = message;
        BtnRender.IsEnabled = !busy;
    }

    private void UpdateStatus(string text, Brush dotBrush)
    {
        EngineStatusText.Text = text;
        EngineDot.Fill = dotBrush;
    }

    private Brush StatusBrush(string key) => (Brush)FindResource(key);

    private static string GetComboTag(ComboBox box, string fallback)
        => (box.SelectedItem as ComboBoxItem)?.Tag?.ToString() ?? fallback;

    private static BitmapImage? DecodeBase64Image(string? b64)
    {
        if (string.IsNullOrEmpty(b64)) return null;
        return LoadBitmapFromBytes(Convert.FromBase64String(b64));
    }

    private static BitmapImage LoadBitmapFromBytes(byte[] bytes)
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

    private static BitmapImage LoadBitmapNoLock(string filePath)
    {
        var bmp = new BitmapImage();
        bmp.BeginInit();
        bmp.CacheOption = BitmapCacheOption.OnLoad;
        bmp.UriSource = new Uri(filePath);
        bmp.EndInit();
        bmp.Freeze();
        return bmp;
    }
}
