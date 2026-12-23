using System.IO;
using System.Text;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Threading;
using DesktopApp.Models;
using DesktopApp.Services;
using Microsoft.Win32;

namespace DesktopApp.Views;

public partial class PygameRunnerView : UserControl
{
    private PythonEngineService? _engine;
    private HistoryService? _history;
    private CancellationTokenSource? _pollCts;
    private readonly DispatcherTimer _seekTimer;

    private string? _activeJobId;
    private string? _activeMp4Url;
    private string? _activeGifUrl;
    private string? _currentScriptPath;
    private bool _isDraggingSeek;
    private bool _isUiReady;
    private int _lastLogCount;
    private string _lastLogTail = string.Empty;

    public event Action<string>? StatusChanged;
    public event Func<Task>? HistorySaved;

    public PygameRunnerView()
    {
        InitializeComponent();

        _seekTimer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(200) };
        _seekTimer.Tick += SeekTimer_Tick;

        _isUiReady = true;
        UpdateLineNumbers();
    }

    public void AttachServices(PythonEngineService engine, HistoryService history)
    {
        _engine = engine;
        _history = history;
    }

    public async Task EnsureSampleLoadedIfEmptyAsync()
    {
        if (string.IsNullOrWhiteSpace(TxtCode.Text))
        {
            await LoadSampleAsync();
        }
    }

    public void RestoreFromSnapshot(string parametersJson)
    {
        try
        {
            using var doc = JsonDocument.Parse(parametersJson);
            var root = doc.RootElement;
            if (root.TryGetProperty("pygame_code", out var codeEl))
                TxtCode.Text = codeEl.GetString() ?? string.Empty;
            if (root.TryGetProperty("pygame_fps", out var fpsEl))
                SelectComboTag(CmbFps, fpsEl.GetInt32().ToString());
            if (root.TryGetProperty("pygame_duration", out var durEl))
                SldDuration.Value = Math.Clamp(durEl.GetDouble(), 1, 60);
            if (root.TryGetProperty("pygame_resolution", out var resEl))
                SelectComboTag(CmbResolution, resEl.GetString());
            if (root.TryGetProperty("pygame_format", out var fmtEl))
                SelectComboTag(CmbFormat, fmtEl.GetString());
            if (root.TryGetProperty("pygame_deterministic", out var detEl))
                ChkDeterministic.IsChecked = detEl.GetBoolean();
            UpdateLineNumbers();
        }
        catch
        {
            // Ignore malformed history JSON
        }
    }

    // ------------------------------------------------------------------
    // Editor helpers
    // ------------------------------------------------------------------
    private void Root_DragOver(object sender, DragEventArgs e)
    {
        e.Effects = e.Data.GetDataPresent(DataFormats.FileDrop) ? DragDropEffects.Copy : DragDropEffects.None;
        e.Handled = true;
    }

    private async void Root_Drop(object sender, DragEventArgs e)
    {
        if (e.Data.GetData(DataFormats.FileDrop) is string[] files && files.Length > 0 &&
            files[0].EndsWith(".py", StringComparison.OrdinalIgnoreCase))
        {
            await LoadPyFileAsync(files[0]);
        }
    }

    private async void OpenPyFile_Click(object sender, RoutedEventArgs e)
    {
        var dlg = new OpenFileDialog
        {
            Title = "Open Pygame Script",
            Filter = "Python Scripts (*.py)|*.py|All Files (*.*)|*.*"
        };
        if (dlg.ShowDialog(Window.GetWindow(this)) == true)
        {
            await LoadPyFileAsync(dlg.FileName);
        }
    }

    private async Task LoadPyFileAsync(string path)
    {
        try
        {
            TxtCode.Text = await File.ReadAllTextAsync(path, Encoding.UTF8);
            _currentScriptPath = path;
            ScriptNameLabel.Text = Path.GetFileName(path);
            UpdateLineNumbers();
        }
        catch (Exception ex)
        {
            StatusChanged?.Invoke($"Could not open script: {ex.Message}");
        }
    }

    private async void LoadSample_Click(object sender, RoutedEventArgs e) => await LoadSampleAsync();

    private async Task LoadSampleAsync()
    {
        if (_engine is null) return;
        try
        {
            var sample = await _engine.GetPygameSampleAsync();
            TxtCode.Text = sample.Code;
            _currentScriptPath = null;
            ScriptNameLabel.Text = "sample_bloom.py";
            UpdateLineNumbers();
            StatusChanged?.Invoke("Loaded sample Pygame script.");
        }
        catch (Exception ex)
        {
            StatusChanged?.Invoke($"Could not load sample: {ex.Message}");
        }
    }

    private void ClearCode_Click(object sender, RoutedEventArgs e)
    {
        TxtCode.Clear();
        _currentScriptPath = null;
        ScriptNameLabel.Text = "untitled.py";
        UpdateLineNumbers();
    }

    private void TxtCode_PreviewKeyDown(object sender, KeyEventArgs e)
    {
        if (e.Key == Key.Tab)
        {
            int caret = TxtCode.CaretIndex;
            TxtCode.Text = TxtCode.Text.Insert(caret, "    ");
            TxtCode.CaretIndex = caret + 4;
            e.Handled = true;
        }
    }

    private void TxtCode_TextChanged(object sender, TextChangedEventArgs e) => UpdateLineNumbers();

    private void TxtCode_ScrollChanged(object sender, ScrollChangedEventArgs e)
    {
        LineNumbersText.Margin = new Thickness(0, -e.VerticalOffset, 0, 0);
    }

    private void UpdateLineNumbers()
    {
        if (!_isUiReady) return;
        int lines = Math.Max(1, TxtCode.LineCount);
        var sb = new StringBuilder(lines * 4);
        for (int i = 1; i <= lines; i++)
        {
            if (i > 1) sb.Append('\n');
            sb.Append(i);
        }
        LineNumbersText.Text = sb.ToString();
    }

    private void SldDuration_ValueChanged(object sender, RoutedPropertyChangedEventArgs<double> e)
    {
        if (!_isUiReady) return;
        LblDuration.Text = $"{Math.Round(SldDuration.Value)}s";
    }

    // ------------------------------------------------------------------
    // Render & Poll Loop
    // ------------------------------------------------------------------
    private async void Render_Click(object sender, RoutedEventArgs e)
    {
        if (_engine is null) return;
        if (string.IsNullOrWhiteSpace(TxtCode.Text))
        {
            StatusChanged?.Invoke("Paste or load a Pygame script first.");
            return;
        }

        StopPolling();
        _pollCts = new CancellationTokenSource();
        var ct = _pollCts.Token;

        var gifSpec = GetComboTag(CmbGifQuality, "480:15").Split(':');
        int gifScale = gifSpec.Length >= 1 && int.TryParse(gifSpec[0], out var gw) ? gw : 480;
        int gifFps = gifSpec.Length >= 2 && int.TryParse(gifSpec[1], out var gf) ? gf : 15;

        var req = new PygameRenderRequest
        {
            Code = TxtCode.Text,
            Fps = int.TryParse(GetComboTag(CmbFps, "30"), out var fps) ? fps : 30,
            DurationSec = Math.Round(SldDuration.Value),
            Resolution = GetComboTag(CmbResolution, "native"),
            OutputFormat = GetComboTag(CmbFormat, "mp4"),
            Deterministic = ChkDeterministic.IsChecked == true,
            GifScaleWidth = gifScale,
            GifFps = gifFps,
        };

        BtnRenderPygame.IsEnabled = false;
        BtnStopPygame.IsEnabled = true;
        BtnSaveMp4.IsEnabled = false;
        BtnSaveGif.IsEnabled = false;
        RenderProgressBar.Value = 0;
        ProgressLabel.Text = "Starting headless Pygame runner...";
        TimingLabel.Text = "Elapsed: 0.0s  ·  ETA: —";
        ConsoleLogList.ItemsSource = null;
        _lastLogCount = 0;
        _lastLogTail = string.Empty;

        try
        {
            var initial = await _engine.StartPygameRenderAsync(req, ct);
            _activeJobId = initial.JobId;
            _activeMp4Url = null;
            _activeGifUrl = null;

            while (!ct.IsCancellationRequested)
            {
                await Task.Delay(350, ct);
                var status = await _engine.GetPygameStatusAsync(_activeJobId, ct);

                ApplyStatusToUi(status);

                if (status.IsFinished)
                {
                    if (status.Status == "completed")
                    {
                        _activeMp4Url = status.Mp4Url;
                        _activeGifUrl = status.GifUrl;
                        BtnSaveMp4.IsEnabled = status.HasMp4;
                        BtnSaveGif.IsEnabled = status.HasGif;

                        // Pick appropriate preview tab
                        if (status.HasMp4)
                            TabPreviewMp4.IsChecked = true;
                        else if (status.HasGif)
                            TabPreviewGif.IsChecked = true;

                        LoadActivePreviewSource();
                        await SaveToHistoryAsync(req, status);
                        StatusChanged?.Invoke($"Pygame render done: {status.Frame} frames ({status.ElapsedSec:0.0}s)");
                    }
                    else if (status.Status == "failed")
                    {
                        ConsoleExpander.IsExpanded = true;
                        StatusChanged?.Invoke($"Pygame render failed: {status.Error}");
                    }
                    else if (status.Status == "cancelled")
                    {
                        StatusChanged?.Invoke("Pygame render cancelled.");
                    }
                    break;
                }
            }
        }
        catch (OperationCanceledException)
        {
            // Handled by Cancel_Click
        }
        catch (Exception ex)
        {
            ProgressLabel.Text = $"Error: {ex.Message}";
            ConsoleExpander.IsExpanded = true;
            ConsoleLogList.ItemsSource = new List<PygameLogEntry>
            {
                new() { Stream = "stderr", Text = ex.Message }
            };
            StatusChanged?.Invoke($"Pygame error: {ex.Message}");
        }
        finally
        {
            BtnRenderPygame.IsEnabled = true;
            BtnStopPygame.IsEnabled = false;
        }
    }

    private void ApplyStatusToUi(PygameJobStatus st)
    {
        RenderProgressBar.Value = Math.Clamp(st.ProgressPct, 0, 100);
        ProgressLabel.Text = st.Status is "encoding_gif" or "finalizing"
            ? st.Message
            : $"{st.Message}  ({st.ProgressPct:0.0}%)";

        TimingLabel.Text = $"Elapsed: {st.ElapsedSec:0.0}s  ·  ETA: {(st.EtaSec > 0 ? $"{st.EtaSec:0.0}s" : "—")}";
        if (st.Width > 0 && st.Height > 0)
        {
            PreviewMetaLabel.Text = $"{st.Width}×{st.Height} @ {st.Fps}fps · {st.Encoder}";
        }

        string tail = st.Logs.Count > 0 ? st.Logs[^1].Text : string.Empty;
        if (st.Logs.Count != _lastLogCount || !string.Equals(tail, _lastLogTail, StringComparison.Ordinal))
        {
            _lastLogCount = st.Logs.Count;
            _lastLogTail = tail;
            ConsoleLogList.ItemsSource = st.Logs;
            ConsoleScroller.ScrollToBottom();
        }
    }

    private async void Cancel_Click(object sender, RoutedEventArgs e)
    {
        StopPolling();
        if (_engine is not null && !string.IsNullOrEmpty(_activeJobId))
        {
            await _engine.CancelPygameJobAsync(_activeJobId);
        }
        BtnStopPygame.IsEnabled = false;
        BtnRenderPygame.IsEnabled = true;
        ProgressLabel.Text = "Cancelled by user.";
    }

    private void StopPolling()
    {
        _pollCts?.Cancel();
        _pollCts?.Dispose();
        _pollCts = null;
    }

    // ------------------------------------------------------------------
    // Preview Player & Exports
    // ------------------------------------------------------------------
    private void PreviewMode_Changed(object sender, RoutedEventArgs e)
    {
        if (!_isUiReady) return;
        LoadActivePreviewSource();
    }

    private void LoadActivePreviewSource()
    {
        string? url = TabPreviewMp4.IsChecked == true ? _activeMp4Url : _activeGifUrl;
        if (string.IsNullOrEmpty(url))
        {
            // Fallback to whichever output exists
            url = _activeMp4Url ?? _activeGifUrl;
        }
        if (string.IsNullOrEmpty(url)) return;

        EmptyPreviewPanel.Visibility = Visibility.Collapsed;
        PlayerContainer.Visibility = Visibility.Visible;

        _seekTimer.Stop();
        PygamePlayer.Stop();
        PygamePlayer.Source = new Uri($"{PythonEngineService.BaseUrl}{url}");
        PygamePlayer.Play();
        _seekTimer.Start();
    }

    private void PygamePlayer_MediaOpened(object sender, RoutedEventArgs e)
    {
        if (PygamePlayer.NaturalDuration.HasTimeSpan)
        {
            SeekSlider.Maximum = Math.Max(0.1, PygamePlayer.NaturalDuration.TimeSpan.TotalSeconds);
            UpdateTimecode();
        }
    }

    private void PygamePlayer_MediaEnded(object sender, RoutedEventArgs e)
    {
        if (ChkLoop.IsChecked == true)
        {
            PygamePlayer.Position = TimeSpan.Zero;
            PygamePlayer.Play();
        }
    }

    private void Play_Click(object sender, RoutedEventArgs e)
    {
        PygamePlayer.Play();
        _seekTimer.Start();
    }

    private void Pause_Click(object sender, RoutedEventArgs e)
    {
        PygamePlayer.Pause();
    }

    private void SeekTimer_Tick(object? sender, EventArgs e)
    {
        if (_isDraggingSeek || !PygamePlayer.NaturalDuration.HasTimeSpan) return;
        SeekSlider.Value = PygamePlayer.Position.TotalSeconds;
        UpdateTimecode();
    }

    private void SeekSlider_PreviewMouseDown(object sender, MouseButtonEventArgs e) => _isDraggingSeek = true;

    private void SeekSlider_PreviewMouseUp(object sender, MouseButtonEventArgs e)
    {
        _isDraggingSeek = false;
        PygamePlayer.Position = TimeSpan.FromSeconds(SeekSlider.Value);
        UpdateTimecode();
    }

    private void SeekSlider_ValueChanged(object sender, RoutedPropertyChangedEventArgs<double> e)
    {
        if (_isDraggingSeek) UpdateTimecode();
    }

    private void UpdateTimecode()
    {
        var cur = PygamePlayer.Position;
        var total = PygamePlayer.NaturalDuration.HasTimeSpan ? PygamePlayer.NaturalDuration.TimeSpan : TimeSpan.Zero;
        TimecodeLabel.Text = $"{cur:mm\\:ss} / {total:mm\\:ss}";
    }

    private async void SaveMp4_Click(object sender, RoutedEventArgs e)
    {
        if (_engine is null || string.IsNullOrEmpty(_activeMp4Url)) return;
        var dlg = new SaveFileDialog
        {
            Title = "Save Pygame MP4 Video",
            Filter = "MP4 Video (*.mp4)|*.mp4",
            FileName = $"{Path.GetFileNameWithoutExtension(ScriptNameLabel.Text)}.mp4"
        };
        if (dlg.ShowDialog(Window.GetWindow(this)) != true) return;
        await _engine.DownloadOutputFileAsync(_activeMp4Url, dlg.FileName);
        StatusChanged?.Invoke($"Saved {Path.GetFileName(dlg.FileName)}");
    }

    private async void SaveGif_Click(object sender, RoutedEventArgs e)
    {
        if (_engine is null || string.IsNullOrEmpty(_activeGifUrl)) return;
        var dlg = new SaveFileDialog
        {
            Title = "Save Pygame Animated GIF",
            Filter = "Animated GIF (*.gif)|*.gif",
            FileName = $"{Path.GetFileNameWithoutExtension(ScriptNameLabel.Text)}.gif"
        };
        if (dlg.ShowDialog(Window.GetWindow(this)) != true) return;
        await _engine.DownloadOutputFileAsync(_activeGifUrl, dlg.FileName);
        StatusChanged?.Invoke($"Saved {Path.GetFileName(dlg.FileName)}");
    }

    private async Task SaveToHistoryAsync(PygameRenderRequest req, PygameJobStatus status)
    {
        if (_history is null) return;
        try
        {
            var payload = new
            {
                mode = "pygame",
                pygame_code = req.Code,
                pygame_fps = req.Fps,
                pygame_duration = req.DurationSec,
                pygame_resolution = req.Resolution,
                pygame_format = req.OutputFormat,
                pygame_deterministic = req.Deterministic
            };

            var item = new HistoryItem
            {
                Title = Path.GetFileNameWithoutExtension(ScriptNameLabel.Text),
                CreatedAt = DateTimeOffset.UtcNow.ToString("O"),
                Mode = "Pygame Animation",
                StyleName = "pygame_animation",
                ColorTheme = req.OutputFormat.ToUpperInvariant(),
                SourceImagePath = _currentScriptPath ?? string.Empty,
                OutputPath = null,
                ThumbnailPath = string.Empty,
                ParametersJson = JsonSerializer.Serialize(payload),
                RenderTimeMs = (int)Math.Round(status.ElapsedSec * 1000.0),
                IsFavorite = false
            };

            await _history.AddItemAsync(item);
            if (HistorySaved is not null) await HistorySaved.Invoke();
        }
        catch
        {
            // History errors must not block preview
        }
    }

    public void StopPlaybackAndJobs()
    {
        StopPolling();
        _seekTimer.Stop();
        PygamePlayer.Stop();
        PygamePlayer.Source = null;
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
