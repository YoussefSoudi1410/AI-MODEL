using System.Diagnostics;
using System.IO;
using System.Net.Http;
using System.Net.Http.Json;
using System.Text.Json;
using DesktopApp.Models;

namespace DesktopApp.Services;

/// <summary>
/// Manages the background local Python FastAPI engine (CreateNoWindow = true on 127.0.0.1:8765)
/// and automatically terminates the entire process tree when the WPF window closes.
/// </summary>
public sealed class PythonEngineService : IDisposable
{
    public const string BaseUrl = "http://127.0.0.1:8765";

    private readonly HttpClient _http;
    private Process? _pythonProcess;
    private bool _disposed;

    public bool IsRunning { get; private set; }
    public string? LastError { get; private set; }

    public PythonEngineService()
    {
        _http = new HttpClient
        {
            BaseAddress = new Uri(BaseUrl),
            Timeout = TimeSpan.FromMinutes(3)
        };
    }

    public async Task<bool> StartOrAttachAsync(CancellationToken ct = default)
    {
        // Attach if a local engine instance is already healthy on port 8765
        if (await CheckHealthAsync(ct) is not null)
        {
            IsRunning = true;
            return true;
        }

        string? engineDir = LocateAiEngineDir();
        if (engineDir is null)
        {
            LastError = "AiEngine folder not found next to the application.";
            return false;
        }

        string pythonExe = LocatePythonExecutable(engineDir);
        string mainPy = Path.Combine(engineDir, "main.py");
        if (!File.Exists(mainPy))
        {
            LastError = $"Missing engine script: {mainPy}";
            return false;
        }

        var psi = new ProcessStartInfo
        {
            FileName = pythonExe,
            Arguments = $"\"{mainPy}\"",
            WorkingDirectory = engineDir,
            UseShellExecute = false,
            CreateNoWindow = true,
            WindowStyle = ProcessWindowStyle.Hidden,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        };
        psi.Environment["PYTHONUTF8"] = "1";
        psi.Environment["OMP_NUM_THREADS"] = "2";
        psi.Environment["OPENBLAS_NUM_THREADS"] = "2";

        try
        {
            _pythonProcess = Process.Start(psi);
            if (_pythonProcess is null)
            {
                LastError = "Failed starting Python process.";
                return false;
            }
            _pythonProcess.BeginOutputReadLine();
            _pythonProcess.BeginErrorReadLine();
        }
        catch (Exception ex)
        {
            LastError = $"Could not launch Python ({pythonExe}): {ex.Message}";
            return false;
        }

        // Poll /health for up to 18 seconds while FastAPI/OpenCV boots
        for (int attempt = 0; attempt < 36; attempt++)
        {
            ct.ThrowIfCancellationRequested();
            if (_pythonProcess.HasExited)
            {
                LastError = $"Python engine exited early (code {_pythonProcess.ExitCode}).";
                return false;
            }

            if (await CheckHealthAsync(ct) is not null)
            {
                IsRunning = true;
                LastError = null;
                return true;
            }
            await Task.Delay(500, ct);
        }

        LastError = "Timed out waiting for local Python engine on 127.0.0.1:8765.";
        return false;
    }

    public async Task<HealthResponse?> CheckHealthAsync(CancellationToken ct = default)
    {
        try
        {
            using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            cts.CancelAfter(TimeSpan.FromSeconds(2));
            return await _http.GetFromJsonAsync<HealthResponse>("/health", cts.Token);
        }
        catch
        {
            return null;
        }
    }

    public async Task<AnalyzeResponse> AnalyzeImageAsync(
        string filePath,
        bool removeBackground,
        bool estimateDepth,
        bool detectEdges,
        CancellationToken ct = default)
    {
        using var form = new MultipartFormDataContent();
        await using var fs = File.OpenRead(filePath);
        using var fileContent = new StreamContent(fs);
        form.Add(fileContent, "file", Path.GetFileName(filePath));
        form.Add(new StringContent(removeBackground ? "true" : "false"), "remove_background");
        form.Add(new StringContent(estimateDepth ? "true" : "false"), "estimate_depth");
        form.Add(new StringContent(detectEdges ? "true" : "false"), "detect_edges");

        using var resp = await _http.PostAsync("/analyze", form, ct);
        resp.EnsureSuccessStatusCode();
        var data = await resp.Content.ReadFromJsonAsync<AnalyzeResponse>(cancellationToken: ct);
        return data ?? throw new InvalidOperationException("Empty response from /analyze.");
    }

    public async Task<StaticRenderResponse> RenderStaticAsync(
        StaticRenderRequest req,
        CancellationToken ct = default)
    {
        using var resp = await _http.PostAsJsonAsync("/render/static", req, ct);
        resp.EnsureSuccessStatusCode();
        var data = await resp.Content.ReadFromJsonAsync<StaticRenderResponse>(cancellationToken: ct);
        return data ?? throw new InvalidOperationException("Empty response from /render/static.");
    }

    public async Task<AnimatedRenderResponse> RenderAnimatedAsync(
        AnimatedRenderRequest req,
        CancellationToken ct = default)
    {
        using var resp = await _http.PostAsJsonAsync("/render/animated", req, ct);
        resp.EnsureSuccessStatusCode();
        var data = await resp.Content.ReadFromJsonAsync<AnimatedRenderResponse>(cancellationToken: ct);
        return data ?? throw new InvalidOperationException("Empty response from /render/animated.");
    }

    public async Task DownloadOutputFileAsync(string relativeUrl, string destinationPath, CancellationToken ct = default)
    {
        using var resp = await _http.GetAsync(relativeUrl, HttpCompletionOption.ResponseHeadersRead, ct);
        resp.EnsureSuccessStatusCode();
        await using var target = File.Create(destinationPath);
        await resp.Content.CopyToAsync(target, ct);
    }

    public async Task ClearCacheAsync()
    {
        try
        {
            await _http.PostAsync("/cache/clear", null);
        }
        catch
        {
            // Ignore errors during teardown
        }
    }

    private static string? LocateAiEngineDir()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        for (int i = 0; i < 6 && dir is not null; i++)
        {
            string candidate = Path.Combine(dir.FullName, "AiEngine");
            if (Directory.Exists(candidate) && File.Exists(Path.Combine(candidate, "main.py")))
            {
                return candidate;
            }
            dir = dir.Parent;
        }
        return null;
    }

    private static string LocatePythonExecutable(string engineDir)
    {
        string venvPy = Path.Combine(engineDir, ".venv", "Scripts", "python.exe");
        if (File.Exists(venvPy))
        {
            return venvPy;
        }
        string venvPyAlt = Path.Combine(engineDir, "venv", "Scripts", "python.exe");
        if (File.Exists(venvPyAlt))
        {
            return venvPyAlt;
        }
        return "python";
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;

        try
        {
            // Signal graceful exit first
            using var cts = new CancellationTokenSource(TimeSpan.FromMilliseconds(450));
            _http.PostAsync("/shutdown", null, cts.Token).GetAwaiter().GetResult();
        }
        catch
        {
            // Proceed to forced termination if busy
        }

        try
        {
            if (_pythonProcess is not null && !_pythonProcess.HasExited)
            {
                _pythonProcess.Kill(entireProcessTree: true);
                _pythonProcess.WaitForExit(1500);
            }
        }
        catch
        {
            // Ignore process race during shutdown
        }
        finally
        {
            _pythonProcess?.Dispose();
            _http.Dispose();
        }
    }
}
