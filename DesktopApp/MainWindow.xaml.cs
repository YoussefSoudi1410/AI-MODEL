using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using DesktopApp.Models;
using DesktopApp.Services;
using Microsoft.Win32;

namespace DesktopApp;

public partial class MainWindow : Window
{
    private readonly PythonEngineService _engine = new();
    private readonly HistoryService _history = new();
    private CancellationTokenSource? _renderCts;
    private CancellationTokenSource? _historyQueryCts;

    private string? _sourceFilePath;
    private string? _cachedImageHash;
    private byte[]? _lastPngBytes;
    private string? _lastSvgContent;
    private AnimatedRenderResponse? _lastAnimation;
    private long? _lastSavedStaticHistoryId;
    private long? _lastSavedAnimatedHistoryId;
    private bool _isUiReady;
    private bool _isHistoryOpen;

    private static readonly JsonSerializerOptions SnapshotJsonOptions = new()
    {
        WriteIndented = false,
        PropertyNameCaseInsensitive = true
    };

    public MainWindow()
    {
        InitializeComponent();

        // Dynamically fit initial window size to ~90% of current WorkArea (laptop-friendly)
        var workArea = SystemParameters.WorkArea;
        double targetW = Math.Max(MinWidth, Math.Min(Math.Round(workArea.Width * 0.90), 1440));
        double targetH = Math.Max(MinHeight, Math.Min(Math.Round(workArea.Height * 0.90), 900));
        if (targetW > workArea.Width) targetW = workArea.Width;
        if (targetH > workArea.Height) targetH = workArea.Height;
        Width = targetW;
        Height = targetH;

        _isUiReady = true;
    }

    // ------------------------------------------------------------------
    // Win32 WM_GETMINMAXINFO Hook (Multi-monitor & DPI-safe Maximize)
    // ------------------------------------------------------------------
    private const int WM_GETMINMAXINFO = 0x0024;
    private const uint MONITOR_DEFAULTTONEAREST = 0x00000002;

    protected override void OnSourceInitialized(EventArgs e)
    {
        base.OnSourceInitialized(e);
        var handle = new WindowInteropHelper(this).Handle;
        HwndSource.FromHwnd(handle)?.AddHook(WndProc);
    }

    private IntPtr WndProc(IntPtr hwnd, int msg, IntPtr wParam, IntPtr lParam, ref bool handled)
    {
        if (msg == WM_GETMINMAXINFO)
        {
            WmGetMinMaxInfo(hwnd, lParam);
            handled = true;
        }
        return IntPtr.Zero;
    }

    private void WmGetMinMaxInfo(IntPtr hwnd, IntPtr lParam)
    {
        var mmi = Marshal.PtrToStructure<MINMAXINFO>(lParam);
        var monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);

        if (monitor != IntPtr.Zero)
        {
            var monitorInfo = new MONITORINFO { cbSize = Marshal.SizeOf<MONITORINFO>() };
            if (GetMonitorInfo(monitor, ref monitorInfo))
            {
                var rcWork = monitorInfo.rcWork;
                var rcMonitor = monitorInfo.rcMonitor;

                mmi.ptMaxPosition.X = Math.Abs(rcWork.Left - rcMonitor.Left);
                mmi.ptMaxPosition.Y = Math.Abs(rcWork.Top - rcMonitor.Top);
                mmi.ptMaxSize.X = Math.Abs(rcWork.Right - rcWork.Left);
                mmi.ptMaxSize.Y = Math.Abs(rcWork.Bottom - rcWork.Top);

                var source = PresentationSource.FromVisual(this);
                double scaleX = source?.CompositionTarget?.TransformToDevice.M11 ?? 1.0;
                double scaleY = source?.CompositionTarget?.TransformToDevice.M22 ?? 1.0;
                mmi.ptMinTrackSize.X = (int)Math.Ceiling(MinWidth * scaleX);
                mmi.ptMinTrackSize.Y = (int)Math.Ceiling(MinHeight * scaleY);
            }
        }

        Marshal.StructureToPtr(mmi, lParam, true);
    }

    [DllImport("user32.dll")]
    private static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint dwFlags);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFO lpmi);

    [StructLayout(LayoutKind.Sequential)]
    private struct POINT
    {
        public int X;
        public int Y;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MINMAXINFO
    {
        public POINT ptReserved;
        public POINT ptMaxSize;
        public POINT ptMaxPosition;
        public POINT ptMinTrackSize;
        public POINT ptMaxTrackSize;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MONITORINFO
    {
        public int cbSize;
        public RECT rcMonitor;
        public RECT rcWork;
        public uint dwFlags;
    }

    // ------------------------------------------------------------------
    // Window Lifecycle
    // ------------------------------------------------------------------
    private async void Window_Loaded(object sender, RoutedEventArgs e)
    {
        UpdateWindowChromeState();

        // Initialize local SQLite History store in parallel with Python boot
        var historyInitTask = InitializeHistoryQuietlyAsync();

        // Attach shared services & events to Pygame Runner and Portrait Studio views
        PygameView.AttachServices(_engine, _history);
        PygameView.StatusChanged += msg => Dispatcher.Invoke(() => OverlayStatusText.Text = msg);
        PygameView.HistorySaved += RefreshHistoryAsync;

        PortraitView.AttachServices(_engine, _history);
        PortraitView.StatusChanged += msg => Dispatcher.Invoke(() => OverlayStatusText.Text = msg);
        PortraitView.HistorySaved += RefreshHistoryAsync;
        PortraitView.SendToArtStudioRequested += HandlePortraitSentToArtStudioAsync;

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
            _ = PortraitView.RefreshHairstylePresetsAsync();
        }
        else
        {
            UpdateStatus(_engine.LastError ?? "Python Engine Offline", StatusBrush("StatusError"));
        }

        await historyInitTask;
    }

    private async void WorkspaceNav_Changed(object sender, RoutedEventArgs e)
    {
        if (!_isUiReady) return;
        bool isArt = NavArtStudio.IsChecked == true;
        bool isPygame = NavPygameRunner.IsChecked == true;
        bool isPortrait = NavPortraitStudio.IsChecked == true;

        // Collapse toolbar row cleanly when Pygame Runner or Portrait Studio fills the workspace
        var toolbarRow = ((Grid)RootBorder.Child).RowDefinitions[1];
        toolbarRow.Height = isArt ? new GridLength(46) : new GridLength(0);
        ArtStudioToolbar.Visibility = isArt ? Visibility.Visible : Visibility.Collapsed;

        PygameView.Visibility = isPygame ? Visibility.Visible : Visibility.Collapsed;
        PortraitView.Visibility = isPortrait ? Visibility.Visible : Visibility.Collapsed;

        if (isPygame && _engine.IsRunning)
        {
            await PygameView.EnsureSampleLoadedIfEmptyAsync();
        }
        if (isPortrait && _engine.IsRunning)
        {
            await PortraitView.RefreshHairstylePresetsAsync();
        }
    }

    private async Task HandlePortraitSentToArtStudioAsync(string handoffPngPath)
    {
        NavArtStudio.IsChecked = true;
        ModeStaticBtn.IsChecked = true;
        await LoadSourceImageAsync(handoffPngPath, autoRenderStatic: true);
        UpdateStatus("Imported retouched portrait into Art Studio", StatusBrush("StatusGood"));
    }

    private async Task InitializeHistoryQuietlyAsync()
    {
        try
        {
            await _history.InitializeAsync();
            await RefreshHistoryAsync();
        }
        catch (Exception ex)
        {
            OverlayStatusText.Text = $"History unavailable: {ex.Message}";
        }
    }

    private void Window_Closing(object? sender, System.ComponentModel.CancelEventArgs e)
    {
        _renderCts?.Cancel();
        _historyQueryCts?.Cancel();
        PygameView.StopPlaybackAndJobs();
        RevealPlayer.Stop();
        RevealPlayer.Source = null;
        _engine.Dispose();
    }

    private void Window_StateChanged(object? sender, EventArgs e)
    {
        UpdateWindowChromeState();
    }

    private void UpdateWindowChromeState()
    {
        if (!_isUiReady) return;
        if (WindowState == WindowState.Maximized)
        {
            // Compensate borderless WindowChrome resize border so top bar & buttons never clip
            RootBorder.Margin = new Thickness(6);
            RootBorder.BorderThickness = new Thickness(0);
            BtnMaxRestore.Content = "❐";
        }
        else
        {
            RootBorder.Margin = new Thickness(0);
            RootBorder.BorderThickness = new Thickness(1);
            BtnMaxRestore.Content = "□";
        }
    }

    // ------------------------------------------------------------------
    // Custom Titlebar Controls
    // ------------------------------------------------------------------
    private void Minimize_Click(object sender, RoutedEventArgs e) => WindowState = WindowState.Minimized;

    private void MaxRestore_Click(object sender, RoutedEventArgs e)
    {
        WindowState = WindowState == WindowState.Maximized ? WindowState.Normal : WindowState.Maximized;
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
            else if (e.Key == Key.H) { ToggleHistoryDrawer(); e.Handled = true; }
        }
        else if (e.Key == Key.Escape && _isHistoryOpen)
        {
            SetHistoryDrawerOpen(false);
            e.Handled = true;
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

    private async Task<bool> LoadSourceImageAsync(string filePath, bool autoRenderStatic = true)
    {
        if (!File.Exists(filePath)) return false;

        _sourceFilePath = filePath;
        _lastSavedStaticHistoryId = null;
        _lastSavedAnimatedHistoryId = null;

        ActiveFileLabel.Text = Path.GetFileName(filePath);
        ActiveFileLabel.ToolTip = filePath;
        OriginalImageView.Source = LoadBitmapNoLock(filePath);
        DropHintPanel.Visibility = Visibility.Collapsed;
        StaticCanvasHost.Visibility = ModeStaticBtn.IsChecked == true ? Visibility.Visible : Visibility.Collapsed;
        VideoPlayerHost.Visibility = ModeStaticBtn.IsChecked == true ? Visibility.Collapsed : Visibility.Visible;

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

            if (autoRenderStatic && ModeStaticBtn.IsChecked == true)
            {
                await ExecuteStaticRenderAsync(fullRes: false, autoSave: true);
            }
            return true;
        }
        catch (Exception ex)
        {
            UpdateStatus($"Analyze failed: {ex.Message}", StatusBrush("StatusError"));
            return false;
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
            await ExecuteStaticRenderAsync(fullRes: false, autoSave: true);
        }
        else
        {
            await ExecuteAnimatedRenderAsync(autoSave: true);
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

    private async Task ExecuteStaticRenderAsync(bool fullRes, bool autoSave = true)
    {
        _renderCts?.Cancel();
        _renderCts = new CancellationTokenSource();
        var ct = _renderCts.Token;

        SetBusy(true, fullRes ? "Rendering full-resolution export..." : "Rendering artwork from vision cache...");
        try
        {
            var snapshot = CaptureSnapshot();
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

            if (autoSave && !fullRes && ChkAutoSaveHistory.IsChecked == true && !string.IsNullOrEmpty(_sourceFilePath))
            {
                await SaveStaticHistoryAsync(snapshot, _lastPngBytes, res.ElapsedMs, outputPath: null);
            }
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

    private async Task ExecuteAnimatedRenderAsync(bool autoSave = true)
    {
        _renderCts?.Cancel();
        _renderCts = new CancellationTokenSource();
        var ct = _renderCts.Token;

        SetBusy(true, "Generating 3D Point Cloud reveal animation...");
        try
        {
            var snapshot = CaptureSnapshot();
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
            UpdateStatus("Python AI Engine Ready (CPU)", StatusBrush("StatusGood"));

            if (autoSave && ChkAutoSaveHistory.IsChecked == true && !string.IsNullOrEmpty(_sourceFilePath))
            {
                await SaveAnimatedHistoryAsync(snapshot, req.Shader, res.ElapsedMs, res.FilePath);
            }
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

        var snapshot = CaptureSnapshot();
        var sw = Stopwatch.StartNew();
        await ExecuteStaticRenderAsync(fullRes: true, autoSave: false);
        sw.Stop();

        if (_lastPngBytes is not null)
        {
            await File.WriteAllBytesAsync(dlg.FileName, _lastPngBytes);
            OverlayStatusText.Text = $"Saved {Path.GetFileName(dlg.FileName)}";

            if (ChkAutoSaveHistory.IsChecked == true && !string.IsNullOrEmpty(_sourceFilePath))
            {
                if (_lastSavedStaticHistoryId is > 0)
                {
                    await _history.UpdateOutputPathAsync(_lastSavedStaticHistoryId.Value, dlg.FileName);
                    await RefreshHistoryAsync();
                }
                else
                {
                    await SaveStaticHistoryAsync(snapshot, _lastPngBytes, (int)sw.ElapsedMilliseconds, dlg.FileName);
                }
            }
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

        if (ChkAutoSaveHistory.IsChecked == true && _lastSavedStaticHistoryId is > 0)
        {
            await _history.UpdateOutputPathAsync(_lastSavedStaticHistoryId.Value, dlg.FileName);
            await RefreshHistoryAsync();
        }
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

            if (ChkAutoSaveHistory.IsChecked == true)
            {
                if (_lastSavedAnimatedHistoryId is > 0)
                {
                    await _history.UpdateOutputPathAsync(_lastSavedAnimatedHistoryId.Value, dlg.FileName);
                    await RefreshHistoryAsync();
                }
                else if (!string.IsNullOrEmpty(_sourceFilePath))
                {
                    var snapshot = CaptureSnapshot();
                    await SaveAnimatedHistoryAsync(snapshot, snapshot.Shader3D, _lastAnimation.ElapsedMs, dlg.FileName);
                }
            }
        }
        finally
        {
            SetBusy(false);
        }
    }

    // ------------------------------------------------------------------
    // SQLite History System
    // ------------------------------------------------------------------
    private void ToggleHistory_Click(object sender, RoutedEventArgs e) => ToggleHistoryDrawer();

    private void ToggleHistoryDrawer() => SetHistoryDrawerOpen(!_isHistoryOpen);

    private async void SetHistoryDrawerOpen(bool open)
    {
        _isHistoryOpen = open;
        HistoryDrawer.Visibility = open ? Visibility.Visible : Visibility.Collapsed;
        BtnToggleHistory.Background = open
            ? StatusBrush("AccentCobalt")
            : StatusBrush("BgCard");
        BtnToggleHistory.BorderBrush = open
            ? StatusBrush("AccentCobalt")
            : StatusBrush("BorderStrong");

        if (open)
        {
            await RefreshHistoryAsync();
        }
    }

    private async Task SaveStaticHistoryAsync(StudioParametersSnapshot snapshot, byte[] pngBytes, int renderTimeMs, string? outputPath)
    {
        try
        {
            var thumbPath = await _history.SaveThumbnailFromBytesAsync(pngBytes, decodeWidth: 200);
            var title = Path.GetFileNameWithoutExtension(_sourceFilePath ?? "artwork");
            var item = new HistoryItem
            {
                Title = title,
                CreatedAt = DateTimeOffset.UtcNow.ToString("O"),
                Mode = "Static & Vector",
                StyleName = snapshot.Style,
                ColorTheme = snapshot.ColorTheme,
                SourceImagePath = _sourceFilePath ?? string.Empty,
                OutputPath = outputPath,
                ThumbnailPath = thumbPath,
                ParametersJson = JsonSerializer.Serialize(snapshot, SnapshotJsonOptions),
                RenderTimeMs = renderTimeMs,
                IsFavorite = false
            };

            _lastSavedStaticHistoryId = await _history.AddItemAsync(item);
            await RefreshHistoryAsync();
        }
        catch (Exception ex)
        {
            OverlayStatusText.Text = $"History save skipped: {ex.Message}";
        }
    }

    private async Task SaveAnimatedHistoryAsync(StudioParametersSnapshot snapshot, string shader, int renderTimeMs, string? outputPath)
    {
        try
        {
            var thumbPath = await _history.SaveThumbnailFromFileAsync(_sourceFilePath ?? string.Empty, decodeWidth: 200);
            var title = Path.GetFileNameWithoutExtension(_sourceFilePath ?? "reveal_3d");
            var item = new HistoryItem
            {
                Title = title,
                CreatedAt = DateTimeOffset.UtcNow.ToString("O"),
                Mode = "3D Animated Reveal",
                StyleName = shader,
                ColorTheme = snapshot.ColorTheme,
                SourceImagePath = _sourceFilePath ?? string.Empty,
                OutputPath = string.IsNullOrWhiteSpace(outputPath) ? null : outputPath,
                ThumbnailPath = thumbPath,
                ParametersJson = JsonSerializer.Serialize(snapshot, SnapshotJsonOptions),
                RenderTimeMs = renderTimeMs,
                IsFavorite = false
            };

            _lastSavedAnimatedHistoryId = await _history.AddItemAsync(item);
            await RefreshHistoryAsync();
        }
        catch (Exception ex)
        {
            OverlayStatusText.Text = $"History save skipped: {ex.Message}";
        }
    }

    private async Task RefreshHistoryAsync()
    {
        if (!_isUiReady) return;

        _historyQueryCts?.Cancel();
        _historyQueryCts = new CancellationTokenSource();
        var ct = _historyQueryCts.Token;

        try
        {
            var filter = new HistoryFilterOptions
            {
                SearchQuery = TxtHistorySearch.Text ?? string.Empty,
                Category = GetActiveHistoryCategory(),
                StyleFilter = GetComboTag(CmbHistoryStyleFilter, "all")
            };

            var items = await _history.QueryItemsAsync(filter);
            if (ct.IsCancellationRequested) return;

            HistoryList.ItemsSource = items;
            HistoryCountLabel.Text = $" ({items.Count})";
            HistoryEmptyState.Visibility = items.Count == 0 ? Visibility.Visible : Visibility.Collapsed;
        }
        catch (Exception ex)
        {
            OverlayStatusText.Text = $"History load error: {ex.Message}";
        }
    }

    private string GetActiveHistoryCategory()
    {
        if (FilterFav.IsChecked == true) return "favorites";
        if (FilterStatic.IsChecked == true) return "static";
        if (Filter3D.IsChecked == true) return "3d";
        if (FilterPygame.IsChecked == true) return "pygame";
        if (FilterPortrait.IsChecked == true) return "portrait";
        return "all";
    }

    private async void HistoryFilter_Changed(object sender, RoutedEventArgs e)
    {
        if (!_isUiReady) return;
        await RefreshHistoryAsync();
    }

    private async void HistoryCategory_Changed(object sender, RoutedEventArgs e)
    {
        if (!_isUiReady) return;
        await RefreshHistoryAsync();
    }

    private async void HistoryCard_MouseLeftButtonUp(object sender, MouseButtonEventArgs e)
    {
        if (sender is FrameworkElement fe && fe.Tag is HistoryItem item)
        {
            await RestoreHistoryItemAsync(item);
        }
    }

    private async void HistoryRestore_Click(object sender, RoutedEventArgs e)
    {
        if (sender is FrameworkElement fe && fe.Tag is HistoryItem item)
        {
            await RestoreHistoryItemAsync(item);
        }
    }

    private async void HistoryApplyStyle_Click(object sender, RoutedEventArgs e)
    {
        if (sender is not FrameworkElement fe || fe.Tag is not HistoryItem item) return;

        var snapshot = DeserializeSnapshot(item.ParametersJson);
        ApplySnapshot(snapshot, switchMode: true);
        SetHistoryDrawerOpen(false);

        if (!string.IsNullOrEmpty(_cachedImageHash))
        {
            if (ModeStaticBtn.IsChecked == true)
                await ExecuteStaticRenderAsync(fullRes: false, autoSave: true);
            else
                await ExecuteAnimatedRenderAsync(autoSave: true);
        }
        else
        {
            UpdateStatus($"Applied '{item.StyleDisplayName}' style — open an image to render.", StatusBrush("StatusWarn"));
        }
    }

    private async Task RestoreHistoryItemAsync(HistoryItem item)
    {
        if (string.Equals(item.Mode, "Pygame Animation", StringComparison.OrdinalIgnoreCase))
        {
            NavPygameRunner.IsChecked = true;
            PygameView.RestoreFromSnapshot(item.ParametersJson);
            SetHistoryDrawerOpen(false);
            OverlayStatusText.Text = $"Restored Pygame script: {item.Title}";
            return;
        }

        if (string.Equals(item.Mode, "Portrait Retouch", StringComparison.OrdinalIgnoreCase))
        {
            NavPortraitStudio.IsChecked = true;
            SetHistoryDrawerOpen(false);
            await PortraitView.RestoreFromHistoryAsync(item);
            OverlayStatusText.Text = $"Restored Portrait look: {item.Title}";
            return;
        }

        if (string.IsNullOrWhiteSpace(item.SourceImagePath) || !File.Exists(item.SourceImagePath))
        {
            MessageBox.Show(
                this,
                $"The original source image could not be found:\n{item.SourceImagePath}\n\nIt may have been moved or deleted.\nYou can still click \"Apply Style\" to reuse these settings on another image.",
                "Source Image Missing",
                MessageBoxButton.OK,
                MessageBoxImage.Information);
            return;
        }

        NavArtStudio.IsChecked = true;
        var snapshot = DeserializeSnapshot(item.ParametersJson);
        ApplySnapshot(snapshot, switchMode: true);
        SetHistoryDrawerOpen(false);

        bool loaded = await LoadSourceImageAsync(item.SourceImagePath, autoRenderStatic: false);
        if (!loaded) return;

        if (ModeStaticBtn.IsChecked == true)
        {
            await ExecuteStaticRenderAsync(fullRes: false, autoSave: false);
        }
        else
        {
            await ExecuteAnimatedRenderAsync(autoSave: false);
        }

        OverlayStatusText.Text = $"Restored: {item.Title} ({item.StyleDisplayName})";
    }

    private async void HistoryStar_Click(object sender, RoutedEventArgs e)
    {
        if (sender is not FrameworkElement fe || fe.Tag is not HistoryItem item) return;
        e.Handled = true;

        bool newFav = !item.IsFavorite;
        await _history.ToggleFavoriteAsync(item.Id, newFav);
        await RefreshHistoryAsync();
    }

    private void HistoryOpenFolder_Click(object sender, RoutedEventArgs e)
    {
        if (sender is not FrameworkElement fe || fe.Tag is not HistoryItem item) return;

        string? target = null;
        if (!string.IsNullOrWhiteSpace(item.OutputPath) && File.Exists(item.OutputPath))
            target = item.OutputPath;
        else if (!string.IsNullOrWhiteSpace(item.SourceImagePath) && File.Exists(item.SourceImagePath))
            target = item.SourceImagePath;
        else if (!string.IsNullOrWhiteSpace(item.ThumbnailPath) && File.Exists(item.ThumbnailPath))
            target = item.ThumbnailPath;

        if (string.IsNullOrWhiteSpace(target))
        {
            MessageBox.Show(
                this,
                "No associated file currently exists on disk for this history entry.",
                "File Not Found",
                MessageBoxButton.OK,
                MessageBoxImage.Information);
            return;
        }

        try
        {
            Process.Start(new ProcessStartInfo
            {
                FileName = "explorer.exe",
                Arguments = $"/select,\"{target}\"",
                UseShellExecute = true
            });
        }
        catch (Exception ex)
        {
            UpdateStatus($"Could not open Explorer: {ex.Message}", StatusBrush("StatusError"));
        }
    }

    private async void HistoryDelete_Click(object sender, RoutedEventArgs e)
    {
        if (sender is not FrameworkElement fe || fe.Tag is not HistoryItem item) return;

        await _history.DeleteItemAsync(item.Id);
        if (_lastSavedStaticHistoryId == item.Id) _lastSavedStaticHistoryId = null;
        if (_lastSavedAnimatedHistoryId == item.Id) _lastSavedAnimatedHistoryId = null;
        await RefreshHistoryAsync();
    }

    private async void HistoryClear_Click(object sender, RoutedEventArgs e)
    {
        var confirm = MessageBox.Show(
            this,
            "Delete all non-favorite entries from History?\n\nPinned favorites (★) will be kept.",
            "Clear History",
            MessageBoxButton.YesNo,
            MessageBoxImage.Question);

        if (confirm != MessageBoxResult.Yes) return;

        int removed = await _history.ClearNonFavoritesAsync();
        _lastSavedStaticHistoryId = null;
        _lastSavedAnimatedHistoryId = null;
        await RefreshHistoryAsync();
        OverlayStatusText.Text = $"Cleared {removed} history item(s) · Favorites kept";
    }

    private StudioParametersSnapshot CaptureSnapshot() => new()
    {
        Mode = ModeStaticBtn.IsChecked == true ? "static" : "3d",
        RemoveBackground = ChkRemoveBg.IsChecked == true,
        UseDepth = ChkUseDepth.IsChecked == true,
        UseEdges = ChkUseEdges.IsChecked == true,
        Style = GetComboTag(CmbStaticStyle, "flow_field"),
        ColorTheme = GetComboTag(CmbColorTheme, "charcoal_ivory"),
        Density = SldDensity.Value,
        Detail = SldDetail.Value,
        DepthWarp = SldDepthWarp.Value,
        AsciiMode = GetComboTag(CmbAsciiMode, "binary"),
        AsciiGridSize = SldAsciiSize.Value,
        AsciiTokens = TxtAsciiTokens.Text,
        StippleMethod = GetComboTag(CmbStippleMethod, "voronoi"),
        PixelSize = SldPixelSize.Value,
        PixelPalette = GetComboTag(CmbPixelPalette, "pico8"),
        PixelDither = GetComboTag(CmbPixelDither, "bayer"),
        PixelGridLines = ChkPixelGrid.IsChecked == true,
        PixelTransparent = ChkPixelTransparent.IsChecked == true,
        Shader3D = GetComboTag(Cmb3DShader, "particles"),
        AddButterfly = ChkButterfly.IsChecked == true,
        AddDustTrail = ChkDustTrail.IsChecked == true,
        DurationSec = SldDuration.Value,
        Fps = SldFps.Value,
        RotationDeg = SldRotation.Value,
        Tokens3D = Txt3DTokens.Text,
        VideoFormat = GetComboTag(CmbVideoFormat, "mp4")
    };

    private void ApplySnapshot(StudioParametersSnapshot s, bool switchMode)
    {
        if (switchMode)
        {
            if (string.Equals(s.Mode, "3d", StringComparison.OrdinalIgnoreCase))
                Mode3DBtn.IsChecked = true;
            else
                ModeStaticBtn.IsChecked = true;
        }

        ChkRemoveBg.IsChecked = s.RemoveBackground;
        ChkUseDepth.IsChecked = s.UseDepth;
        ChkUseEdges.IsChecked = s.UseEdges;

        SelectComboByTag(CmbStaticStyle, s.Style);
        SelectComboByTag(CmbColorTheme, s.ColorTheme);
        SldDensity.Value = s.Density;
        SldDetail.Value = s.Detail;
        SldDepthWarp.Value = s.DepthWarp;

        SelectComboByTag(CmbAsciiMode, s.AsciiMode);
        SldAsciiSize.Value = s.AsciiGridSize;
        TxtAsciiTokens.Text = s.AsciiTokens ?? string.Empty;

        SelectComboByTag(CmbStippleMethod, s.StippleMethod);

        SldPixelSize.Value = s.PixelSize;
        SelectComboByTag(CmbPixelPalette, s.PixelPalette);
        SelectComboByTag(CmbPixelDither, s.PixelDither);
        ChkPixelGrid.IsChecked = s.PixelGridLines;
        ChkPixelTransparent.IsChecked = s.PixelTransparent;

        SelectComboByTag(Cmb3DShader, s.Shader3D);
        ChkButterfly.IsChecked = s.AddButterfly;
        ChkDustTrail.IsChecked = s.AddDustTrail;
        SldDuration.Value = s.DurationSec;
        SldFps.Value = s.Fps;
        SldRotation.Value = s.RotationDeg;
        Txt3DTokens.Text = s.Tokens3D ?? string.Empty;
        SelectComboByTag(CmbVideoFormat, s.VideoFormat);

        // Force visibility sync for sub-panels and slider labels
        StaticControl_Changed(CmbStaticStyle, null!);
    }

    private static StudioParametersSnapshot DeserializeSnapshot(string json)
    {
        if (string.IsNullOrWhiteSpace(json)) return new StudioParametersSnapshot();
        try
        {
            return JsonSerializer.Deserialize<StudioParametersSnapshot>(json, SnapshotJsonOptions)
                   ?? new StudioParametersSnapshot();
        }
        catch
        {
            return new StudioParametersSnapshot();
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

    private static void SelectComboByTag(ComboBox box, string? tag)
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
